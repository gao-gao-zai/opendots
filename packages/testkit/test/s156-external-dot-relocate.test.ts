// SPDX-License-Identifier: GPL-3.0-or-later
// 场景 156（m5-spec 12.4，G2 跨块：E2 的数据目录搬家 × A、B 块的外部大脑）：外部大脑的 Dot 搬家。
// - 网页搬家（10.3）：静默、复制、核对、切换，在新数据目录上起新服务，善后（10.5）记 data_dir.moved。
// - Codex 大脑（10.5 第 6 点、2.10、3.10）：照常恢复同一个线程（thread/resume），cwd 是新数据目录里的 `work/`
//   （D-162 每次都重发）；app-server 是新起的进程（搬家像一次重启），起在新的 work/、TMPDIR 是新的 tmp/；不接替、不换会话。
// - Claude 大脑（10.5 第 6 点、2.12、4.10）：CLI 的会话记录按工作目录存，换了工作目录找不到，走第二层兜底接替：
//   旧会话开不了，跳过存记忆；一次性摘要；新会话（新的 Claude 会话编号，起在新的 work/）带开头内容，后面跟 pending 的投递。
// 假的只有大脑（假 app-server、假 Claude runner：会话记录按工作目录存，见 m5-g2-helpers.ts 的 claudeTranscriptsByCwd）；
// 数据目录服务、搬家、善后、驱动、运行时、/dot-mcp、核心都是真的。配置目录（指针、搬家记录）在场景根目录下。
import { existsSync } from "node:fs";
import { join, sep } from "node:path";
import { afterEach, expect, test, vi } from "vitest";
import { readPointer } from "../../server/src/runtime/data-dir/location.ts";
import { readRecord } from "../../server/src/runtime/data-dir/records.ts";
import { parseEnvelope } from "../../server/src/dot/compaction/envelope-items.ts";
import { FakeClaudeRunner, type Scenario } from "../src/index.ts";
import { claudeApp, claudeDotScenario, messagesOf, runnerSession, sessionOf, tell, textOf, untilAll, type ClaudeDotScenario } from "./m5-b-claude-dot-helpers.ts";
import { FakeDotAppServer, codexDotScenario, createCodexDot, currentSession, settleAll, type Frame } from "./m5-codex-dot-s2-harness.ts";
import { claudeTranscriptsByCwd, relocate, relocationContext, type Relocated, type RelocationContext } from "./m5-g2-helpers.ts";

vi.setConfig({ testTimeout: 120_000 });

const scenarios: Scenario[] = [];
afterEach(async () => {
  // 新服务（接手了临时目录）最后关。
  for (const x of scenarios.splice(0)) await x.close();
});

/** 外部大脑的 Dot 目录（2.13）。 */
function brainDir(dataDir: string, dotId: string, kind: "codex" | "claude", sub: "work" | "tmp" | "config"): string {
  return join(dataDir, "dots", dotId, kind, sub);
}

/** 搬家走完、新服务起来了：网页搬家的那些结果（10.3 第 7～9 步、10.5 第 3 点）。 */
function expectMoved(r: Relocated, rc: RelocationContext): void {
  const { sc } = r;
  expect(r.request.dataDir).toBe(r.to);
  expect(sc.dataDir).toBe(r.to);
  expect(sc.app.gate()).toBe("open");
  expect(readPointer(rc.ctx.configDir)).toMatchObject({ dataDir: r.to, moveId: r.moveId });
  expect(readRecord(rc.ctx.configDir, r.moveId)?.state).toBe("done");
  expect(sc.app.db.get<{ n: number }>("SELECT count(*) AS n FROM events WHERE event_type = 'data_dir.moved'")?.n).toBe(1);
  expect(sc.app.store.platformState("data_dir")).toMatchObject({ path: r.to, moveId: r.moveId });
  expect(rc.exits).toEqual([]);
}

function nonEphemeralStarts(h: FakeDotAppServer): Frame[] {
  return h.requests("thread/start").filter((f) => f.params?.ephemeral !== true);
}

test("156 Codex Dot 搬家 → 恢复同一个线程，cwd 是新的 work/，不接替", async () => {
  const h = new FakeDotAppServer();
  const rc = relocationContext();
  const sc0 = await codexDotScenario(h, { app: { dataDirContext: rc.ctx } });
  scenarios.unshift(sc0);
  rc.bind(sc0);
  const dotId = await createCodexDot(sc0);

  // ======== 搬家前：第一批，开线程，起在旧数据目录的 work/ ========
  await sc0.tell("帮我看看项目");
  await settleAll(sc0, h);
  const s0 = currentSession(sc0, dotId);
  expect(s0.nativeThreadId).toBe("thr-1");
  const oldWork = brainDir(sc0.dataDir, dotId, "codex", "work");
  expect(nonEphemeralStarts(h).map((f) => f.params?.cwd)).toEqual([oldWork]);
  expect(h.lastProc.spec.cwd).toBe(oldWork);
  const procsBefore = h.procs.length;

  // ======== 网页搬家 ========
  const r = await relocate(sc0, rc, { dotBrains: h.overrides(sc0.clock!) });
  scenarios.unshift(r.sc);
  const sc = r.sc;
  expectMoved(r, rc);
  const newWork = brainDir(r.to, dotId, "codex", "work");
  const newTmp = brainDir(r.to, dotId, "codex", "tmp");
  expect(existsSync(newWork)).toBe(true);
  // 搬家时进程都停了；新服务不急着起进程（2.14：没有活）。还是同一个会话、同一个线程。
  expect(h.procs.slice(0, procsBefore).every((p) => p.exited)).toBe(true);
  await settleAll(sc, h);
  expect(h.procs.length).toBe(procsBefore);
  expect(currentSession(sc, dotId)).toMatchObject({ id: s0.id, nativeThreadId: "thr-1", status: "active" });

  // ======== 搬家后你发一句：新起 app-server（在新的 work/），thread/resume 同一个线程，cwd 是新的 work/ ========
  const d = (await sc.run("user", { type: "dot.message.send", payload: { dotId, text: "搬完了，接着看" } })) as { deliveryId: string };
  await settleAll(sc, h);
  expect(sc.get("deliveries", d.deliveryId).status).toBe("delivered");
  const resumes = h.requests("thread/resume");
  expect(resumes).toHaveLength(1);
  expect(resumes[0]!.params).toMatchObject({ threadId: "thr-1", cwd: newWork });
  // 没有开新线程（不是接替）。
  expect(nonEphemeralStarts(h)).toHaveLength(1);
  const proc = h.lastProc;
  expect(h.procs.length).toBe(procsBefore + 1);
  expect(proc.spec.cwd).toBe(newWork);
  expect(proc.spec.env.TMPDIR).toBe(newTmp);
  // 恢复的参数里不再有旧数据目录的路径。
  expect(JSON.stringify(resumes[0]!.params)).not.toContain(JSON.stringify(`${r.from}${sep}`).slice(1, -1));
  // 这一句进了恢复的线程。
  expect(h.turns.at(-1)!.threadId).toBe("thr-1");
  expect(h.turns.at(-1)!.text).toContain("搬完了，接着看");

  // ---- 不接替：同一个会话，没有压缩记录 ----
  expect(currentSession(sc, dotId)).toMatchObject({ id: s0.id, nativeThreadId: "thr-1", status: "active" });
  expect(sc.find("dotCompactions", { dotId })).toEqual([]);
  expect(sc.find("dotSessions", { dotId })).toHaveLength(1);
  expect(sc.get("dots", dotId)).toMatchObject({ status: "idle", currentSessionId: s0.id });
  expect(h.errors).toEqual([]);
});

const TOPICS = ["周报按项目分节写", "周三前交给产品组"];
const SUMMARY = "在办：这周的周报（按项目分节，周三前交给产品组）。下一步：等用户确认格式。";

test("156 Claude Dot 搬家 → 会话记录按旧工作目录存、找不到 → 第二层兜底接替：摘要、新会话起在新的 work/", async () => {
  const fake = new FakeClaudeRunner({
    dotScript: (s) => {
      s.text("收到。");
      s.usage({ contextTokens: 20_000 });
      s.endTurn("completed");
    },
    oneshot: () => ({ text: SUMMARY }),
  });
  claudeTranscriptsByCwd(fake);
  const rc = relocationContext();
  let m: ClaudeDotScenario = await claudeDotScenario({ fake, scenario: { app: { dataDirContext: rc.ctx } } });
  scenarios.unshift(m.sc);
  rc.bind(m.sc);
  const { dotId } = m;

  // ======== 搬家前：两批，Claude 会话起在旧数据目录的 work/ ========
  for (const t of TOPICS) expect(m.sc.get("deliveries", await tell(m, t)).status).toBe("delivered");
  const s0 = sessionOf(m);
  const rs0 = runnerSession(m);
  const thread0 = rs0.nativeThreadId;
  expect(s0.nativeThreadId).toBe(thread0);
  expect(rs0.params.cwd).toBe(brainDir(m.sc.dataDir, dotId, "claude", "work"));
  const sessionsBefore = fake.dotSessions.length;

  // ======== 网页搬家 ========
  const r = await relocate(m.sc, rc, claudeApp(fake, m.clock));
  scenarios.unshift(r.sc);
  m = { ...m, sc: r.sc };
  const { sc } = m;
  expectMoved(r, rc);
  const newWork = brainDir(r.to, dotId, "claude", "work");
  expect(existsSync(newWork)).toBe(true);

  // ======== 搬家后你发一句：恢复不了，走第二层兜底接替，你这句送进新会话 ========
  const d3 = await tell(m, "周报写到哪了？");
  await untilAll(m, "接替完成、你这句送进新会话", () => sc.get("deliveries", d3).status === "delivered");

  // ---- 压缩记录：接替（handover），旧会话开不了，跳过存记忆；摘要是一次性摘要生成的 ----
  const s1 = sessionOf(m);
  expect(s1.id).not.toBe(s0.id);
  const comps = sc.find("dotCompactions", { dotId });
  expect(comps).toHaveLength(1);
  const comp = comps[0]!;
  expect(comp).toMatchObject({ sessionId: s0.id, newSessionId: s1.id, method: "handover", status: "completed", memoryFlush: "skipped", summary: SUMMARY, error: null });
  expect(fake.oneshots).toHaveLength(1);
  for (const t of TOPICS) expect(fake.oneshots[0]!.params.prompt).toContain(t);

  // ---- 新会话：新的 Claude 会话（不是恢复），起在新的 work/；旧会话结束 ----
  expect(s1).toMatchObject({ status: "active", parentSessionId: s0.id, compactionId: comp.id, nonce: s0.nonce, brain: s0.brain });
  expect(sc.get("dotSessions", s0.id).status).toBe("ended");
  expect(sc.get("dots", dotId)).toMatchObject({ currentSessionId: s1.id, status: "idle", compacting: false });
  const rs1 = runnerSession(m);
  expect(rs1.params.resume).toBeNull();
  expect(rs1.nativeThreadId).not.toBe(thread0);
  expect(s1.nativeThreadId).toBe(rs1.nativeThreadId);
  expect(rs1.params.cwd).toBe(newWork);
  expect(rs1.params.tmpDir).toBe(brainDir(r.to, dotId, "claude", "tmp"));
  expect(rs1.params.configDir).toBe(brainDir(r.to, dotId, "claude", "config"));
  // 搬家后开出来的会话都在新的 work/。
  expect(fake.dotSessions.slice(sessionsBefore).every((x) => x.params.cwd === newWork)).toBe(true);

  // ---- 新会话的开头内容（摘要、你说过的话）在前，后面跟你这句 ----
  const seed = parseEnvelope(textOf(messagesOf(m, s1.id)[0]!), s0.nonce).items;
  expect(seed.some((i) => i.kind === "compaction_summary" && i.body === SUMMARY)).toBe(true);
  expect(seed.filter((i) => i.kind === "earlier_user_message").map((i) => i.body)).toEqual(TOPICS);
  expect(rs1.turns).toHaveLength(1);
  const first = parseEnvelope(rs1.turns[0]!.text, s0.nonce).items;
  expect(first.some((i) => i.kind === "compaction_summary" && i.body === SUMMARY)).toBe(true);
  expect(first.at(-1)).toMatchObject({ kind: "user_message", attrs: { delivery: d3 } });
  expect(sc.find("notifications", { kind: "dot_error" })).toHaveLength(0);
  expect(fake.errors).toEqual([]);
});
