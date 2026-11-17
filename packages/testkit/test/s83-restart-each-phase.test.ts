// SPDX-License-Identifier: GPL-3.0-or-later
// 场景 83（m3-spec 10.2；7.1、7.10、8.8）：压缩的每个阶段重启。
// 测试里用场景外壳真实的重启：sc.restart({ crash: true }) 不走正常退出（执行器中止在跑的动作、不提交结果、数据库直接关），
// 再对同一个数据目录起一个新服务。没做完的 dot.compact 动作在新服务上照 DotCompaction.status 接着做。
// - saving_memory 时重启：存记忆那一轮不重做（cut_short），不重复存记忆，旧会话以工具结果结尾也不自动 continue()。
// - summarizing 时重启：重新生成摘要，只换一次会话；摘要请求写到一半崩溃不会留下没排除的"请总结"。
// - swapping 时重启（换会话那条命令之前、之后各一次）：dot.session.compacted 只生效一次。
// - compacting 却没有动作（动作被手动改掉了）：重启对账记失败；之后同一个会话里再触发的压缩用新的命令编号。
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, expect, test } from "vitest";
import {
  StepGate,
  compactionsOf,
  effectsOf,
  hasItemKind,
  receiptsOf,
  replyAt,
  rowText,
  sessionRows,
  setTrigger,
} from "../src/compaction-f2b.ts";
import { Scenario, fauxAssistantMessage, fauxSummary, fauxToolCall, memoryGitLog, memoryRepoDir, memoryWritesOf, repoHistoryMismatch } from "../src/index.ts";

let s: Scenario | null = null;
/** 这个测试建的闸门：测试中途失败时放行，免得关服务时卡在停住的请求上。 */
const gates: StepGate[] = [];
function newGate(): StepGate {
  const g = new StepGate();
  gates.push(g);
  return g;
}
afterEach(async () => {
  for (const g of gates.splice(0)) g.open();
  await s?.close();
  s = null;
});

const TRIGGER = 40_000;

/** 存记忆那一轮里记一条（会改状态、会提交 git 的写入）。 */
const memoryCreate = () =>
  fauxAssistantMessage(
    fauxToolCall("memory_create", {
      type: "procedure",
      title: "部署流程",
      description: "怎么部署到测试环境",
      body: "先跑 pnpm build，再执行 ./deploy.sh staging。",
      origin: "user",
      reason: "压缩前存一下",
    }),
    { stopReason: "toolUse" },
  );

/** 起场景，聊一轮，再让第二轮的读数到触发点：一轮结束时自动压缩（resume=false）。返回旧会话。 */
async function startCompaction(sc: Scenario): Promise<string> {
  await setTrigger(sc, TRIGGER);
  const faux = sc.model.for(sc.dotId);
  faux.script(replyAt("在的", 3000));
  await sc.tell("在吗");
  await sc.settle();
  const old = sc.get("dots", sc.dotId).currentSessionId!;
  faux.script(replyAt("记下了", TRIGGER));
  await sc.tell("帮我记一下部署流程");
  return old;
}

/** 崩溃重启：先发起（执行器同步中止在跑的动作），再放行停在闸门上的请求（它这时发现已经中止），等新服务起来。 */
async function crashWhile(sc: Scenario, gate: StepGate): Promise<Scenario> {
  const next = sc.restart({ crash: true });
  gate.open();
  return next;
}

/**
 * DotCompaction 一推进到 status（dot_compaction.updated 事件发布时，在发布的回调里同步发起）就崩溃重启，返回新服务。
 * swapping：换会话那条命令还没提交；completed：dot.session.compacted 已经提交，dot.compact 动作还没结束。
 */
function crashOn(sc: Scenario, status: "swapping" | "completed"): Promise<Scenario> {
  return new Promise<Scenario>((resolve, reject) => {
    const off = sc.app.bus.subscribe((e) => {
      if (e.body.type !== "dot_compaction.updated" || (e.body.payload as { status: string }).status !== status) return;
      off();
      sc.restart({ crash: true }).then(resolve, reject);
    });
  });
}

/** 重启之后：新服务上这个 Dot 的压缩记录、记忆写入只有一份；换会话只生效一次。 */
function expectOnce(sc: Scenario, compactionId: string): void {
  const dot = sc.dotId;
  expect(compactionsOf(sc, dot)).toHaveLength(1);
  expect(sc.find("memories", { dotId: dot })).toHaveLength(1);
  expect(memoryWritesOf(sc, dot)).toHaveLength(1);
  expect(memoryGitLog(memoryRepoDir(sc, dot))).toHaveLength(1);
  expect(repoHistoryMismatch(sc, dot)).toBeNull();
  expect(receiptsOf(sc, "dot.session.compacted").filter((r) => r.status === "accepted")).toHaveLength(1);
  expect(sc.find("dotSessions", { dotId: dot }).filter((x) => x.compactionId === compactionId)).toHaveLength(1);
  expect(sc.events("dot_session.started").filter((e) => (e.payload as { compactionId?: string | null }).compactionId === compactionId)).toHaveLength(1);
}

/** 重启摘要里写了"1 个 Dot 的压缩在重启后接着做。"（没有接着做的不写）。 */
function restartSummary(sc: Scenario): string {
  const n = sc.find("notifications", { kind: "restart_summary" });
  expect(n).toHaveLength(1);
  return n[0]!.body;
}

test("场景 83：saving_memory 时重启：存记忆那一轮不重做（cut_short），不重复存记忆；旧会话以工具结果结尾也不自动 continue()；接着做完，只换一次会话", async () => {
  s = await Scenario.create();
  const gate = newGate();
  const faux = s.model.for(s.dotId);
  // 存记忆那一轮：第一次请求记一条，第二次请求停在闸门上
  faux.onFlush(memoryCreate(), gate.step(fauxAssistantMessage("存好了")));
  faux.onSummary(fauxSummary({ extra: "- 重启记号：AFTER-FLUSH-RESTART" }));
  const old = await startCompaction(s);
  // 不能用 sc.until / settle 等：它们等压缩做完，而压缩停在闸门上
  await gate.entered;

  const [c] = compactionsOf(s, s.dotId);
  expect(c).toMatchObject({ status: "saving_memory", memoryFlush: "pending" });
  expect(c!.flushFromOrdinal).not.toBeNull();
  expect(s.find("memories", { dotId: s.dotId })).toHaveLength(1);
  const before = faux.payloads.length;

  s = await crashWhile(s, gate);
  const sc = s;
  await sc.settle();

  // 旧会话：存记忆那一轮被中止的回复排除了，最后一条（没排除的）是 memory_create 的结果
  const live = sessionRows(sc, old).filter((r) => !r.excluded);
  expect(live.at(-1)!.role).toBe("toolResult");
  expect((live.at(-1)!.message as { toolName?: string }).toolName).toBe("memory_create");
  // 重启后没有自动 continue()：新服务上发出的请求只有摘要请求，没有旧会话上的正式请求、存记忆的请求
  const after = faux.payloads.slice(before);
  expect(after.map((p) => p.kind)).toEqual(["summary_in_prefix"]);

  const done = sc.get("dotCompactions", c!.id);
  expect(done).toMatchObject({ status: "completed", memoryFlush: "cut_short", method: "in_prefix" });
  expectOnce(sc, c!.id);
  // 存记忆那一轮记 aborted（重启时还开着的轮次由对账结束）
  const flushTurns = sc.find("dotTurns", { sessionId: old, purpose: "memory_flush" });
  expect(flushTurns).toHaveLength(1);
  expect(flushTurns[0]!.errorKind).toBe("aborted");
  expect(done!.turnIds).toContain(flushTurns[0]!.id);
  // 换完会话：新会话以复制的原文结尾（不是 resume 的压缩），也不自动 continue()
  expect(sc.get("dots", sc.dotId)).toMatchObject({ status: "idle", compacting: false, currentSessionId: done!.newSessionId });
  expect(faux.payloadsOf("batch").filter((p) => p.options.sessionId === done!.newSessionId)).toHaveLength(0);
  expect(rowText(sessionRows(sc, done!.newSessionId!)[0]!)).toContain("AFTER-FLUSH-RESTART");
  expect(restartSummary(sc)).toContain("1 个 Dot 的压缩在重启后接着做。");
  // dot.compact 动作在新服务上又跑了一次（尝试次数 2），成功结束
  const [eff] = effectsOf(sc, "dot.compact");
  expect(eff).toMatchObject({ status: "succeeded", attempts: 2 });
});

test("场景 83：summarizing 时重启：重新生成摘要，只换一次会话，不重复存记忆；摘要请求写到一半崩溃不会留下没排除的\"请总结\"", async () => {
  s = await Scenario.create();
  const gate = newGate();
  const faux = s.model.for(s.dotId);
  faux.onFlush(memoryCreate(), fauxAssistantMessage("存好了"));
  // 第一次摘要请求停在闸门上；重启后的那次正常回复
  faux.onSummary(gate.step(fauxSummary({ extra: "- 不会用到" })), fauxSummary({ extra: "- 重启记号：REDO-SUMMARY" }));
  const old = await startCompaction(s);
  await gate.entered;
  const [c] = compactionsOf(s, s.dotId);
  expect(c).toMatchObject({ status: "summarizing", memoryFlush: "done" });

  s = await crashWhile(s, gate);
  const sc = s;
  await sc.settle();

  const done = sc.get("dotCompactions", c!.id)!;
  expect(done).toMatchObject({ status: "completed", memoryFlush: "done", method: "in_prefix" });
  expectOnce(sc, c!.id);
  expect(faux.payloadsOf("summary_in_prefix")).toHaveLength(2);
  expect(rowText(sessionRows(sc, done.newSessionId!)[0]!)).toContain("REDO-SUMMARY");
  expect(rowText(sessionRows(sc, done.newSessionId!)[0]!)).not.toContain("不会用到");
  // 旧会话里所有"请总结"（compaction_request）都是 excluded 的，包括崩溃时那一次
  const rows = sessionRows(sc, old);
  const requests = rows.filter((r) => hasItemKind(r, "compaction_request"));
  expect(requests.length).toBeGreaterThanOrEqual(1);
  for (const r of requests) expect(r.excluded).toBe(true);
  // 中止的摘要回复也没进上下文
  expect(rows.filter((r) => !r.excluded && r.role === "assistant" && rowText(r).includes("## Goal"))).toHaveLength(0);
  // 两个摘要轮次：崩溃时中止的那个记失败（摘要请求被中止），重启后的成功；都算进这次压缩
  const summaryTurns = sc.find("dotTurns", { sessionId: old, purpose: "compaction_summary" }).sort((a, b) => a.startedAt.localeCompare(b.startedAt));
  expect(summaryTurns).toHaveLength(2);
  expect(summaryTurns[0]!.errorKind).not.toBeNull();
  expect(summaryTurns[0]!.endedAt).not.toBeNull();
  expect(summaryTurns[1]!.errorKind).toBeNull();
  for (const t of summaryTurns) expect(done.turnIds).toContain(t.id);
  expect(restartSummary(sc)).toContain("1 个 Dot 的压缩在重启后接着做。");
  expect(sc.get("dots", sc.dotId)).toMatchObject({ status: "idle", compacting: false, currentSessionId: done.newSessionId });
});

test("场景 83：swapping 时重启（换会话的命令之前）：新服务上换一次会话，dot.session.compacted 只生效一次", async () => {
  s = await Scenario.create();
  const faux = s.model.for(s.dotId);
  faux.onFlush(memoryCreate(), fauxAssistantMessage("存好了"));
  faux.onSummary(fauxSummary({ extra: "- 重启记号：SWAP-BEFORE" }));
  const first = s;
  // DotCompaction 一推进到 swapping（事件发布时，换会话那条命令还没提交）就崩溃
  const crashing = crashOn(first, "swapping");
  const old = await startCompaction(first);
  s = await crashing;
  const sc = s;
  await sc.settle();

  const [c] = compactionsOf(sc, sc.dotId);
  expect(c).toMatchObject({ status: "completed", memoryFlush: "done", sessionId: old });
  expectOnce(sc, c!.id);
  // 换会话那条命令只在新服务上提交过一次（崩溃前没提交）
  expect(receiptsOf(sc, "dot.session.compacted")).toHaveLength(1);
  // 摘要没有重新生成
  expect(faux.payloadsOf("summary_in_prefix")).toHaveLength(1);
  expect(rowText(sessionRows(sc, c!.newSessionId!)[0]!)).toContain("SWAP-BEFORE");
  expect(restartSummary(sc)).toContain("1 个 Dot 的压缩在重启后接着做。");
  expect(sc.get("dots", sc.dotId)).toMatchObject({ status: "idle", compacting: false, currentSessionId: c!.newSessionId });
});

test("场景 83：swapping 时重启（换会话的命令提交之后、动作结束之前）：重跑的动作不再换一次，dot.session.compacted 只生效一次", async () => {
  s = await Scenario.create();
  const faux = s.model.for(s.dotId);
  faux.onFlush(memoryCreate(), fauxAssistantMessage("存好了"));
  faux.onSummary(fauxSummary({ extra: "- 重启记号：SWAP-AFTER" }));
  const first = s;
  const crashing = crashOn(first, "completed");
  await startCompaction(first);
  s = await crashing;
  const sc = s;
  await sc.settle();

  const [c] = compactionsOf(sc, sc.dotId);
  expect(c).toMatchObject({ status: "completed", memoryFlush: "done" });
  expectOnce(sc, c!.id);
  // dot.compact 动作在新服务上重跑了（这次压缩已经结束，什么都不做）：没有第二次换会话的提交
  const [eff] = effectsOf(sc, "dot.compact");
  expect(eff).toMatchObject({ status: "succeeded", attempts: 2 });
  expect(receiptsOf(sc, "dot.session.compacted")).toHaveLength(1);
  expect(sc.get("dots", sc.dotId)).toMatchObject({ status: "idle", compacting: false, currentSessionId: c!.newSessionId });
  // 新会话照常能用
  faux.script(fauxAssistantMessage("新会话里答了"));
  await sc.tell("在吗");
  await sc.settle();
  expect(rowText(sessionRows(sc, c!.newSessionId!).at(-1)!)).toBe("新会话里答了");
});

test("场景 83：compacting 却没有动作（重启前动作被手动改掉）：对账记失败、在旧会话上继续；同一个会话里之后再触发的压缩用新的命令编号", async () => {
  s = await Scenario.create();
  const gate = newGate();
  const faux = s.model.for(s.dotId);
  faux.onSummary(gate.step(fauxSummary()));
  const old = await startCompaction(s);
  await gate.entered;
  const [c] = compactionsOf(s, s.dotId);
  expect(c).toMatchObject({ status: "summarizing" });
  const firstRequest = receiptsOf(s, "dot.compact");
  expect(firstRequest.map((r) => r.status)).toEqual(["accepted"]);

  // 崩溃后、启动前把 dot.compact 动作标成已取消（数据被手动改过）：Dot 还是 compacting，却没有进行中的动作
  const next = s.restart({
    crash: true,
    beforeStart: (dataDir) => {
      const db = new DatabaseSync(join(dataDir, "opendots.db"));
      try {
        const n = db.prepare("UPDATE effects SET status = 'cancelled', completed_at = updated_at WHERE effect_type = 'dot.compact' AND status IN ('pending', 'running')").run();
        expect(n.changes).toBe(1);
      } finally {
        db.close();
      }
    },
  });
  gate.open();
  s = await next;
  const sc = s;
  await sc.settle();

  expect(sc.get("dotCompactions", c!.id)).toMatchObject({ status: "failed", error: "重启时没有找到进行中的压缩", newSessionId: null });
  expect(sc.get("dots", sc.dotId)).toMatchObject({ status: "idle", compacting: false, currentSessionId: old });
  expect(sc.get("dotSessions", old).compactFailures).toBe(1);
  const failed = sc.find("notifications", { dotId: sc.dotId, kind: "compaction_failed" });
  expect(failed.map((n) => n.body)).toEqual(["小点 压缩失败：重启时没有找到进行中的压缩。它会在原来的会话上继续。"]);
  // 没有接着做的压缩：重启摘要里不写那一行
  expect(restartSummary(sc)).not.toContain("压缩在重启后接着做");
  // 旧会话里的"请总结"都是 excluded 的
  for (const r of sessionRows(sc, old).filter((x) => hasItemKind(x, "compaction_request"))) expect(r.excluded).toBe(true);

  // 同一个会话里再到触发点：新的命令编号（按旧会话最后一条消息的序号），被接受，这次做完
  faux.onSummary(fauxSummary({ extra: "- 第二次压缩" }));
  faux.script(replyAt("又记下了", TRIGGER));
  await sc.tell("再记一下");
  await sc.settle();
  const receipts = receiptsOf(sc, "dot.compact");
  expect(receipts.map((r) => r.status)).toEqual(["accepted", "accepted"]);
  expect(receipts[0]!.commandId).toBe(firstRequest[0]!.commandId);
  expect(receipts[1]!.commandId).not.toBe(receipts[0]!.commandId);
  expect(receipts[1]!.commandId).toMatch(new RegExp(`^cmd:dotcmp:req:${old}:\\d+$`));
  const all = compactionsOf(sc, sc.dotId);
  expect(all.map((x) => [x.sessionId, x.status])).toEqual([
    [old, "failed"],
    [old, "completed"],
  ]);
  // 第二次压缩各阶段的命令编号也是新的（cmd:dotcmp:<新编号>:<阶段>）
  const swap = receiptsOf(sc, "dot.session.compacted");
  expect(swap.map((r) => r.commandId)).toEqual([`cmd:dotcmp:${all[1]!.id}:swap`]);
  expect(sc.get("dots", sc.dotId)).toMatchObject({ status: "idle", currentSessionId: all[1]!.newSessionId });
});
