// SPDX-License-Identifier: GPL-3.0-or-later
// 场景 77（m3-spec 10.2、7.7、7.12、7.14）：压缩期间的投递、暂停、按钮。
// - 一轮正跑着时点"现在压缩"（网页 POST /dots/:id/compact）：这一轮跑完（工具调用后的下一次请求照发）才开始存记忆；
//   点之前已经塞进 pi 插话队列的那一批、点之后来的投递都没被拼进那一轮和存记忆那一轮，压缩期间是 pending，
//   换完会话后一起送进新会话的第一批；压缩期间"现在压缩""新开会话"返回 409。
// - 巡检：压缩期间看门狗不提交巡检；和压缩开始赛跑、已经提交的那一次，决策函数复核时跳过并记 timer.skipped（"正在压缩"）；
//   压缩做完后照常巡检。
// - 你暂停：存记忆那一轮截停在下一次请求前（cut_short），摘要请求不中止；压缩做完、Dot 仍是 paused、不唤醒；
//   压缩中途正式 Agent 没被拆；恢复后排着的投递送进新会话。
import { ids } from "@opendots/contracts";
import { afterEach, describe, expect, it, vi } from "vitest";
import { Scenario, fauxAssistantMessage, fauxSummary, fauxToolCall, requestBatches, textOf, webClient } from "../src/index.ts";
import { StepGate, compactionsOf, effectsOf, sessionRows } from "../src/scenario-compaction-f2a.ts";
import { MIN, holdCommand, openAllGates, patrols, quietM1Watchdog, spawn } from "./helpers/g3-board-patrol.ts";

vi.setConfig({ testTimeout: 120_000 });

let s: Scenario | null = null;
const stepGates: StepGate[] = [];
afterEach(async () => {
  // 测试失败时别让卡住的闸门拖住 close
  for (const g of stepGates.splice(0)) g.open();
  openAllGates();
  await s?.close();
  s = null;
});

function gate(): StepGate {
  const g = new StepGate();
  stepGates.push(g);
  return g;
}

/** 一次请求里有没有出现过这段文字（任何一条消息）。 */
function requestMentions(ctx: { messages: readonly unknown[] }, needle: string): boolean {
  return ctx.messages.some((m) => JSON.stringify(m).includes(needle));
}

/** 让出一次事件循环：微任务（看门狗没有要提交的检查、对齐）跑完。不等真实时间。 */
const tickOver = () => new Promise<void>((r) => setImmediate(r));

describe("场景 77：压缩期间的投递、暂停、按钮", () => {
  it("一轮正跑着时点「现在压缩」：这一轮跑完才存记忆；这一轮里新到的投递没被拼进去，压缩期间 pending，换完会话一起送进新会话；压缩期间两个按钮 409", async () => {
    s = await Scenario.create({ http: true });
    const sc = s;
    const d = sc.dotId;
    const q = sc.model.for(d);
    const web = await webClient(sc);

    q.say("在的");
    await sc.tell("你好");
    await sc.settle();
    const oldSid = sc.get("dots", d).currentSessionId!;

    // 这一轮：第一次请求卡在闸门上，回复里调一个工具；工具结果之后还有一次请求，才算跑完
    const g = gate();
    q.script(
      g.wrap(fauxAssistantMessage(fauxToolCall("work_order_open", { title: "正在做的单", description: "点压缩时这一轮正在做" }))),
      fauxAssistantMessage("单开好了。"),
    );
    await sc.tell("帮我开一张单");
    await g.entered;
    expect(sc.get("dots", d).status).toBe("running");

    // 这一轮正跑着时你又发来一句（塞进 pi 的插话队列）
    await sc.tell("消息甲：点压缩之前发的");
    const agent = sc.app.dots.inspect(d)!.agent!;
    const inQueue = () => agent.peekQueuedMessages().some((m) => JSON.stringify(m).includes("消息甲"));
    await tickOver();
    expect(inQueue()).toBe(true);
    // 你点"现在压缩"
    const r1 = await web.post(`/dots/${d}/compact`, {});
    expect(r1.status).toBe(200);
    const compactionId = (r1.body as { result: { compactionId: string } }).result.compactionId;
    expect(sc.get("dotCompactions", compactionId)).toMatchObject({ dotId: d, sessionId: oldSid, trigger: "manual", resume: false });
    expect(sc.get("dots", d).compacting).toBe(true);
    // 压缩期间你又发来一句
    await sc.tell("消息乙：点压缩之后发的");
    // 压缩期间再点"现在压缩""新开会话"：409
    const r2 = await web.post(`/dots/${d}/compact`, {});
    expect(r2).toEqual({ status: 409, body: { error: { code: "conflict", message: "已经在压缩了" } } });
    const r3 = await web.post(`/dots/${d}/sessions`, {});
    expect(r3).toEqual({ status: 409, body: { error: { code: "conflict", message: "正在压缩，等它做完再新开" } } });
    expect(compactionsOf(sc, d)).toHaveLength(1);
    expect(sc.get("dots", d).currentSessionId).toBe(oldSid);
    // 点压缩以后，插话队列里那一批被拿回来（投递留在库里）
    await tickOver();
    expect(inQueue()).toBe(false);
    expect(agent.hasQueuedMessages()).toBe(false);
    // 还没开始存记忆：这一轮还没跑完
    expect(sc.get("dotCompactions", compactionId)).toMatchObject({ status: "saving_memory", flushFromOrdinal: null });

    // 摘要请求时看两条投递的状态
    let during: string[] = [];
    q.onSummary(() => {
      during = sc.deliveries({ kind: "user_message" }).filter((x) => x.text.startsWith("消息")).map((x) => x.status);
      return fauxSummary();
    });
    g.open();
    await sc.settle();

    // ---- 这一轮跑完（工具之后的那次请求照发）才开始存记忆 ----
    expect(q.payloads.map((p) => p.kind)).toEqual(["batch", "batch", "batch", "memory_flush", "summary_in_prefix", "batch"]);
    const [, gated, followUp, flush, , fresh] = q.payloads;
    expect(followUp!.context.messages.at(-1)!.role).toBe("toolResult");
    expect(sc.find("workOrders", { title: "正在做的单" })).toHaveLength(1);
    const turns = sc.find("dotTurns", { sessionId: oldSid }).sort((a, b) => a.startedAt.localeCompare(b.startedAt));
    expect(turns.map((t) => [t.purpose, t.errorKind, t.modelRequests, t.toolCalls])).toEqual([
      ["batch", null, 1, 0],
      ["batch", null, 2, 1],
      ["memory_flush", null, 1, 0],
      ["compaction_summary", null, 1, 0],
    ]);
    expect(turns[1]!.endedAt! <= turns[2]!.startedAt).toBe(true);
    const c = sc.get("dotCompactions", compactionId);
    expect(c).toMatchObject({ status: "completed", memoryFlush: "done", method: "in_prefix" });
    // 存记忆那一批紧跟在这一轮的最后一条回复后面
    const oldRows = sessionRows(sc, oldSid);
    expect(textOf(oldRows[c.flushFromOrdinal! - 1]!.message)).toBe("单开好了。");

    // ---- 两条投递都没被拼进这一轮、存记忆那一轮，压缩期间 pending ----
    for (const [i, p] of [gated, followUp, flush].entries()) {
      expect(requestMentions(p!.context, "消息甲"), `请求 ${i}`).toBe(false);
      expect(requestMentions(p!.context, "消息乙"), `请求 ${i}`).toBe(false);
    }
    expect(oldRows.some((r) => JSON.stringify(r.message).includes("消息甲") || JSON.stringify(r.message).includes("消息乙"))).toBe(false);
    expect(during).toEqual(["pending", "pending"]);

    // ---- 换完会话后一起送进新会话的第一批 ----
    expect(effectsOf(sc, ids.dotCompactionSwap(compactionId))).toEqual([{ type: "dot.wake", payload: { dotId: d } }]);
    const both = sc.deliveries({ kind: "user_message" }).filter((x) => x.text.startsWith("消息"));
    expect(both.map((x) => [x.text, x.status, x.sessionId])).toEqual([
      ["消息甲：点压缩之前发的", "delivered", c.newSessionId],
      ["消息乙：点压缩之后发的", "delivered", c.newSessionId],
    ]);
    expect(both[0]!.deliveredAt).toBe(both[1]!.deliveredAt);
    const last = requestBatches(fresh!.context).at(-1)!;
    expect(last.items.filter((x) => x.kind === "user_message").map((x) => x.text)).toEqual(["消息甲：点压缩之前发的", "消息乙：点压缩之后发的"]);
    expect(fresh!.options.sessionId).toBe(c.newSessionId);
    expect(sc.get("dots", d)).toMatchObject({ status: "idle", compacting: false, currentSessionId: c.newSessionId });

    // 做完以后按钮照常
    const r4 = await web.post(`/dots/${d}/compact`, {});
    expect(r4.status).toBe(200);
    await sc.settle();
    expect(compactionsOf(sc, d)).toHaveLength(2);
  });

  it("巡检：压缩期间看门狗不提交巡检；和压缩开始赛跑的那一次被跳过，记 timer.skipped（正在压缩）；压缩做完后照常巡检", async () => {
    // Agent 的轮次一直不结束（脚本什么都不做）：一直是运行中的 Agent
    s = await Scenario.create({ script: () => {} });
    const sc = s;
    const d = sc.dotId;
    const q = sc.model.for(d);
    await quietM1Watchdog(sc);
    await sc.tell("你好");
    await sc.settle();
    const a = await spawn(sc, { title: "跑测试" });
    await sc.until("Agent 在跑", () => sc.get("agents", a).status === "running" && sc.codex.session(a)?.activeTurnId != null);

    const skipped = () =>
      sc
        .events("timer.skipped")
        .map((e) => e.payload as { commandType: string; objectId: string; reason: string })
        .filter((p) => p.commandType === "watchdog.fire" && p.objectId === d)
        .map((p) => p.reason);
    const fires = () => sc.events("watchdog.fired").filter((e) => (e.payload as { rule: string; objectId: string }).rule === "model_patrol").length;

    // 看门狗判断到点、提交 model_patrol 的那一刻卡住；这期间压缩开始了
    const fireGate = holdCommand(sc, (cmd) => cmd.body.type === "watchdog.fire" && cmd.body.payload.rule === "model_patrol");
    await sc.advanceBy(15 * MIN + 30_000);
    await fireGate.entered;
    const flushGate = gate();
    q.onFlush(flushGate.wrap(fauxAssistantMessage("没有要存的。")));
    await sc.run("user", { type: "dot.compact", payload: { dotId: d, trigger: "manual", resume: false, tokensEstimate: null, contextWindow: null } });
    await flushGate.entered;
    expect(sc.get("dots", d).compacting).toBe(true);
    fireGate.open();
    await sc.waitFor("巡检被跳过", () => skipped().length > 0);
    expect(skipped()).toEqual(["正在压缩"]);
    expect(fires()).toBe(0);
    expect(patrols(sc)).toHaveLength(0);
    // 复核不通过也推进 seq，lastAt 不动（m2-spec 5.2）
    expect(sc.get("dots", d).patrol).toEqual({ seq: 1, lastAt: null });

    // 压缩还在做：再推 3 分钟（每 30 秒看门狗检查一次），看门狗不再提交巡检（patrolDueAt 返回"正在压缩"）
    const receipts = () => (sc.app.db.raw.prepare("SELECT COUNT(*) AS n FROM command_receipts WHERE command_id LIKE ?").get(`cmd:wd:model_patrol:${d}:%`) as { n: number }).n;
    expect(receipts()).toBe(1);
    for (let i = 0; i < 6; i++) {
      sc.clock!.advance(30_000);
      await tickOver();
    }
    expect(receipts()).toBe(1);
    expect(skipped()).toEqual(["正在压缩"]);
    expect(patrols(sc)).toHaveLength(0);
    expect(sc.get("dots", d).compacting).toBe(true);

    // 压缩做完：下一次检查就巡检，巡检摘要送进新会话
    flushGate.open();
    await sc.settle();
    const c = compactionsOf(sc, d)[0]!;
    expect(c.status).toBe("completed");
    await sc.advance(30_000);
    expect(fires()).toBe(1);
    const [p] = patrols(sc);
    expect(p).toMatchObject({ status: "delivered", sessionId: c.newSessionId, attrs: { patrol: "1" } });
  });

  it("你在存记忆那一轮里暂停：那一轮截停在下一次请求前（cut_short），摘要照做；压缩做完 Dot 仍是 paused、不唤醒；中途正式 Agent 没被拆；恢复后排着的投递送进新会话", async () => {
    s = await Scenario.create();
    const sc = s;
    const d = sc.dotId;
    const q = sc.model.for(d);
    q.say("在的");
    await sc.tell("你好");
    await sc.settle();
    const oldSid = sc.get("dots", d).currentSessionId!;

    // 存记忆那一轮：第一次请求卡住，回复里存一条记忆（还要接着请求一次才算完）
    const flushGate = gate();
    q.onFlush(
      flushGate.wrap(
        fauxAssistantMessage(fauxToolCall("memory_create", { type: "fact", title: "部署在周五", description: "每周五部署", body: "每周五部署。", origin: "user", reason: "压缩前存下" })),
      ),
      fauxAssistantMessage("存好了。"),
    );
    const summaryGate = gate();
    q.onSummary(summaryGate.wrap(fauxSummary()));
    await sc.run("user", { type: "dot.compact", payload: { dotId: d, trigger: "manual", resume: false, tokensEstimate: null, contextWindow: null } });
    await flushGate.entered;
    const agent = sc.app.dots.inspect(d)!.agent;
    expect(agent).toBeTruthy();

    // 你暂停：照收，status 记成 paused
    await sc.run("user", { type: "dot.pause", payload: { dotId: d } });
    expect(sc.get("dots", d)).toMatchObject({ status: "paused", compacting: true });
    await sc.tell("暂停期间的一句话");
    flushGate.open();
    // 摘要请求开始：存记忆那一轮已经截停；暂停引起的对齐已经跑过（和压缩的步骤在同一个串行队列里），正式 Agent 还是原来那个
    await summaryGate.entered;
    expect(sc.app.dots.inspect(d)!.agent).toBe(agent);
    expect(sc.get("dotCompactions", compactionsOf(sc, d)[0]!.id)).toMatchObject({ status: "summarizing", memoryFlush: "cut_short" });
    summaryGate.open();
    await sc.settle();

    const c = compactionsOf(sc, d)[0]!;
    expect(c).toMatchObject({ trigger: "manual", status: "completed", memoryFlush: "cut_short", method: "in_prefix", error: null });
    // 截停之前那次回复里的记忆工具照样执行了；截停的是下一次请求（没发出去）
    expect(sc.one("memories", { dotId: d })).toMatchObject({ title: "部署在周五", status: "live" });
    expect(q.payloads.map((p) => p.kind)).toEqual(["batch", "memory_flush", "summary_in_prefix"]);
    const flushTurn = sc.find("dotTurns", { sessionId: oldSid }).find((t) => t.purpose === "memory_flush")!;
    expect(flushTurn).toMatchObject({ modelRequests: 1, toolCalls: 1 });
    expect(c.turnIds[0]).toBe(flushTurn.id);

    // 换完会话：Dot 仍是 paused，换会话的命令没有排唤醒，没有新请求；暂停的 Dot 拆掉正式 Agent
    expect(sc.get("dots", d)).toMatchObject({ status: "paused", compacting: false, currentSessionId: c.newSessionId });
    expect(effectsOf(sc, ids.dotCompactionSwap(c.id))).toEqual([]);
    const pending = sc.deliveries({ kind: "user_message" }).find((x) => x.text === "暂停期间的一句话")!;
    expect(pending.status).toBe("pending");
    expect(sc.app.dots.inspect(d)?.agent ?? null).toBeNull();

    // 恢复：排着的那句话送进新会话
    await sc.run("user", { type: "dot.resume", payload: { dotId: d } });
    await sc.settle();
    expect(sc.get("deliveries", pending.id)).toMatchObject({ status: "delivered", sessionId: c.newSessionId });
    const fresh = q.payloads.at(-1)!;
    expect(fresh.kind).toBe("batch");
    expect(fresh.options.sessionId).toBe(c.newSessionId);
    expect(requestBatches(fresh.context).at(-1)!.items.find((x) => x.kind === "user_message")?.text).toBe("暂停期间的一句话");
  });

  it("你在摘要请求进行中暂停：摘要请求不中止，压缩做完；Dot 仍是 paused、不唤醒；压缩中途正式 Agent 没被拆", async () => {
    s = await Scenario.create();
    const sc = s;
    const d = sc.dotId;
    const q = sc.model.for(d);
    q.say("在的");
    await sc.tell("你好");
    await sc.settle();

    let agentAtSwap: unknown = "没看到";
    const summaryGate = gate();
    q.onSummary(summaryGate.wrap(fauxSummary({ extra: "- 记号：暂停中的摘要" })));
    await sc.run("user", { type: "dot.compact", payload: { dotId: d, trigger: "manual", resume: false, tokensEstimate: null, contextWindow: null } });
    await summaryGate.entered;
    const agent = sc.app.dots.inspect(d)!.agent;
    expect(agent).toBeTruthy();
    // 换会话那一刻（压缩代码提交 dot.session.compacted 之前）看正式 Agent
    const swapGate = holdCommand(sc, (cmd) => cmd.body.type === "dot.session.compacted");
    await sc.run("user", { type: "dot.pause", payload: { dotId: d } });
    expect(sc.get("dots", d)).toMatchObject({ status: "paused", compacting: true });
    summaryGate.open();
    await swapGate.entered;
    agentAtSwap = sc.app.dots.inspect(d)?.agent ?? null;
    swapGate.open();
    await sc.settle();

    expect(agentAtSwap).toBe(agent);
    const c = compactionsOf(sc, d)[0]!;
    expect(c).toMatchObject({ status: "completed", memoryFlush: "done", error: null });
    expect(c.summary).toContain("记号：暂停中的摘要");
    const summaryTurn = sc.find("dotTurns", {}).find((t) => t.purpose === "compaction_summary")!;
    expect(summaryTurn).toMatchObject({ errorKind: null, modelRequests: 1 });
    expect(sc.get("dots", d)).toMatchObject({ status: "paused", compacting: false, currentSessionId: c.newSessionId });
    expect(effectsOf(sc, ids.dotCompactionSwap(c.id))).toEqual([]);
    expect(q.payloads.map((p) => p.kind)).toEqual(["batch", "memory_flush", "summary_in_prefix"]);
    expect(sc.app.dots.inspect(d)?.agent ?? null).toBeNull();
  });
});
