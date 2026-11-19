// SPDX-License-Identifier: GPL-3.0-or-later
// 场景 121（m5-spec 12.4，第 2.1、2.12、2.13、13.4 节）：
// - 换大脑 API → Codex：存记忆、摘要由旧的 API 大脑（pi，faux 模型）做，新会话跑在 Codex 上；下一批来时开新线程，第一批是接替的开头加 pending 的投递；
// - 换大脑 Codex → API：存记忆是 Codex 的一轮，摘要用临时线程（ephemeral、不挂 Dot 的 MCP、你的 MCP 服务全关、做完退订），新会话跑在 pi 上；
// - 空闲的大脑进程 30 分钟后停（退订线程、结束进程），下一批来时恢复原来的线程；
// - 老事件（没有 brain）重放成 API 大脑。
import { join } from "node:path";
import { expect, test, vi } from "vitest";
import { fauxSummary } from "../src/faux-dot.ts";
import { openDatabase } from "../../server/src/db/database.ts";
import { HANDOVER_SEED_INTRO } from "../../server/src/dot/external/content.ts";
import { PROJECTION_NAME, PROJECTION_SCHEMA_VERSION, projectionMeta } from "../../server/src/store/projector.ts";
import { CODEX_BRAIN, FakeDotAppServer, codexDotScenario, createCodexDot, currentSession, restartCodex, settleAll } from "./m5-codex-dot-s2-harness.ts";

vi.setConfig({ testTimeout: 120_000 });

const MIN = 60_000;
const FAUX = { provider: "faux", modelId: "faux-1" } as const;

test("121 换大脑 API → Codex：pi 存记忆、生成摘要，新会话在 Codex 上开新线程，第一批是接替的开头", async () => {
  const h = new FakeDotAppServer();
  const sc = await codexDotScenario(h, { dots: [{ name: "小点" }] });
  try {
    const dotId = sc.dotId;
    expect(sc.get("dots", dotId)).toMatchObject({ brain: { kind: "api" }, model: FAUX });
    await sc.tell("先记一下：发布前要跑 lint");
    await settleAll(sc, h);
    const old = currentSession(sc, dotId);
    expect(old.brain).toEqual({ kind: "api" });
    const requestsBefore = sc.model.requestsOf(dotId).length;

    sc.model.onSummary(fauxSummary({ extra: "- 记号：API 接替 121" }));
    const r = (await sc.run("user", { type: "dot.update", payload: { dotId, brain: { ...CODEX_BRAIN }, model: null } } as never)) as { compactionId: string };
    expect(r.compactionId).toBeTruthy();
    await settleAll(sc, h);

    // 存记忆、摘要是旧的 API 大脑做的（faux 模型多了两种请求）。
    const kinds = sc.model.payloadsOf("memory_flush", dotId).length + sc.model.payloadsOf("summary_serialized", dotId).length + sc.model.payloadsOf("summary_in_prefix", dotId).length;
    expect(kinds).toBeGreaterThanOrEqual(2);
    expect(sc.model.requestsOf(dotId).length).toBeGreaterThan(requestsBefore);
    const c = sc.get("dotCompactions", r.compactionId);
    expect(c).toMatchObject({ status: "completed", trigger: "manual", sessionId: old.id, memoryFlush: "done" });
    expect(c.summary).toContain("记号：API 接替 121");
    // 新会话跑在 Codex 上；API 模型清空；旧会话结束。
    const dot = sc.get("dots", dotId);
    expect(dot.brain).toMatchObject(CODEX_BRAIN);
    expect(dot.model).toBeNull();
    const fresh = currentSession(sc, dotId);
    expect(fresh.id).not.toBe(old.id);
    expect(fresh).toMatchObject({ brain: CODEX_BRAIN, parentSessionId: old.id, compactionId: c.id, nativeThreadId: null, seedCount: 1 });
    expect(c.newSessionId).toBe(fresh.id);
    expect(sc.get("dotSessions", old.id).endedAt).not.toBeNull();
    // 接替做完还没有新消息：不起进程。
    expect(h.procs).toHaveLength(0);

    // 下一批来了：开新线程（不是恢复），开发者指令是新会话的系统提示词，第一批是接替的开头加这次的投递。
    const piAfterSwap = sc.model.requestsOf(dotId).length;
    await sc.tell("接着来：现在帮我看看测试");
    await settleAll(sc, h);
    expect(h.procs).toHaveLength(1);
    const p1 = h.procs[0]!;
    expect(p1.requests("thread/resume")).toHaveLength(0);
    const start = p1.requests("thread/start")[0]!;
    expect(start.params!.developerInstructions).toBe(fresh.systemPrompt);
    expect(h.turns).toHaveLength(1);
    const first = h.turns[0]!.text;
    const d = sc.deliveries().at(-1)!;
    expect(first).toContain(HANDOVER_SEED_INTRO);
    expect(first).toContain("## Goal");
    expect(first).toContain("记号：API 接替 121");
    expect(first).toContain("先记一下：发布前要跑 lint");
    expect(first).toContain(`delivery=${d.id}`);
    expect(first.indexOf(HANDOVER_SEED_INTRO)).toBeLessThan(first.indexOf(`delivery=${d.id}`));
    expect(sc.get("deliveries", d.id).status).toBe("delivered");
    expect(currentSession(sc, dotId)).toMatchObject({ id: fresh.id, nativeThreadId: h.turns[0]!.threadId, brainGeneration: 1 });
    // 这一批发给 Codex，不再发给 pi。
    expect(sc.model.requestsOf(dotId).length).toBe(piAfterSwap);
    expect(sc.get("dots", dotId).status).toBe("idle");
  } finally {
    await sc.close();
  }
});

test("121 换大脑 Codex → API：Codex 存记忆一轮、临时线程生成摘要，新会话跑在 pi 上", async () => {
  const h = new FakeDotAppServer();
  const sc = await codexDotScenario(h);
  try {
    const dotId = await createCodexDot(sc);
    await sc.tell("先记一下：周五发版");
    await settleAll(sc, h);
    const old = currentSession(sc, dotId);
    const p1 = h.procs[0]!;
    const mainThread = old.nativeThreadId!;
    expect(h.turns).toHaveLength(1);
    const piBefore = sc.model.requestsOf(dotId).length;

    const r = (await sc.run("user", { type: "dot.update", payload: { dotId, brain: { kind: "api" }, model: FAUX } } as never)) as { compactionId: string };
    await settleAll(sc, h);

    // 存记忆：Codex 上开一轮（输入是存记忆的通知）。
    const flushTurn = h.turns[1]!;
    expect(flushTurn.threadId).toBe(mainThread);
    expect(flushTurn.text).toContain("kind=compaction_flush");
    // 摘要：临时线程，ephemeral，不挂 Dot 的 MCP，你的 MCP 服务关掉；只在临时线程上开一轮，做完退订。
    const starts = p1.requests("thread/start");
    const temp = starts.find((s) => s.params!.ephemeral === true)!;
    expect(temp).toBeTruthy();
    const tempServers = (temp.params!.config as { mcp_servers: Record<string, unknown> }).mcp_servers;
    expect(tempServers).not.toHaveProperty("opendots_dot");
    expect(tempServers).toMatchObject({ github: { enabled: false } });
    const tempTurn = h.turns.find((t) => t.threadId !== mainThread)!;
    expect(tempTurn.threadId).toMatch(/^thr-tmp-/);
    expect(p1.requests("turn/start").filter((t) => t.params!.threadId === tempTurn.threadId)).toHaveLength(1);
    const unsubs = p1.requests("thread/unsubscribe").map((u) => u.params!.threadId);
    expect(unsubs).toContain(tempTurn.threadId);
    // 换会话：新会话跑在 pi 上，摘要是临时线程的回复；旧会话的进程停掉（旧线程只退订，不删）。
    const c = sc.get("dotCompactions", r.compactionId);
    expect(c).toMatchObject({ status: "completed", method: "handover", sessionId: old.id, memoryFlush: "done" });
    expect(c.summary).toBe("（临时线程的摘要）");
    await h.until("旧进程结束", () => p1.exited);
    expect(p1.requests("thread/unsubscribe").map((u) => u.params!.threadId)).toEqual([tempTurn.threadId, mainThread]);
    const dot = sc.get("dots", dotId);
    expect(dot).toMatchObject({ brain: { kind: "api" }, model: FAUX, status: "idle" });
    const fresh = currentSession(sc, dotId);
    expect(fresh).toMatchObject({ brain: { kind: "api" }, parentSessionId: old.id, compactionId: c.id, nativeThreadId: null });
    expect(sc.get("dotSessions", old.id).endedAt).not.toBeNull();
    expect(sc.model.requestsOf(dotId).length).toBe(piBefore);

    // 下一条消息由 pi（faux 模型）回答，上下文里有接替的摘要；不再起 Codex 进程。
    await sc.tell("周五之前还要做什么？");
    await settleAll(sc, h);
    const reqs = sc.model.requestsOf(dotId);
    expect(reqs.length).toBe(piBefore + 1);
    expect(JSON.stringify(reqs.at(-1)!.messages)).toContain("（临时线程的摘要）");
    expect(sc.get("deliveries", sc.deliveries().at(-1)!.id).status).toBe("delivered");
    expect(h.procs).toHaveLength(1);
  } finally {
    await sc.close();
  }
});

test("121 空闲的大脑进程 30 分钟后停，下一批来时恢复原来的线程", async () => {
  const h = new FakeDotAppServer();
  const sc = await codexDotScenario(h);
  try {
    const dotId = await createCodexDot(sc);
    await sc.tell("第一条");
    await settleAll(sc, h);
    const s = currentSession(sc, dotId);
    const p1 = h.procs[0]!;
    // 29 分钟：进程还在。
    await sc.advance(29 * MIN);
    await settleAll(sc, h);
    expect(p1.exited).toBe(false);
    expect(p1.requests("thread/unsubscribe")).toHaveLength(0);
    // 满 30 分钟：退订线程、结束进程。Dot 照旧空闲（不是暂停）。
    await sc.advance(MIN);
    await settleAll(sc, h);
    await h.until("空闲进程结束", () => p1.exited);
    expect(p1.requests("thread/unsubscribe").map((u) => u.params!.threadId)).toEqual([s.nativeThreadId]);
    expect(sc.get("dots", dotId).status).toBe("idle");
    expect(h.procs).toHaveLength(1);
    // 下一批来了：起进程，恢复原来的线程（不开新线程），会话不变，大脑代数加一。
    await sc.tell("第二条");
    await settleAll(sc, h);
    expect(h.procs).toHaveLength(2);
    const p2 = h.procs[1]!;
    expect(p2.requests("thread/start")).toHaveLength(0);
    expect(p2.requests("thread/resume")[0]!.params).toMatchObject({ threadId: s.nativeThreadId, excludeTurns: true });
    const d = sc.deliveries().at(-1)!;
    expect(h.turns).toHaveLength(2);
    expect(h.turns[1]!.threadId).toBe(s.nativeThreadId);
    expect(h.turns[1]!.text).toContain(`delivery=${d.id}`);
    expect(sc.get("deliveries", d.id).status).toBe("delivered");
    expect(currentSession(sc, dotId)).toMatchObject({ id: s.id, nativeThreadId: s.nativeThreadId, brainGeneration: 2 });
  } finally {
    await sc.close();
  }
});

/** 把库里的 Dot、会话事件改成里程碑 5 之前的样子（没有 brain），读模型的版本退一位，启动时按事件重建。 */
function stripBrain(dataDir: string): void {
  const db = openDatabase(join(dataDir, "opendots.db"), { migrate: false });
  try {
    db.tx(() => {
      for (const type of ["dot.created", "dot.updated", "dot_session.started", "dot_session.ended", "dot_session.updated"]) {
        for (const r of db.all<{ sequence: number; payload_json: string }>("SELECT sequence, payload_json FROM events WHERE event_type = ?", type)) {
          const p = JSON.parse(r.payload_json) as Record<string, unknown>;
          delete p.brain;
          db.run("UPDATE events SET payload_json = ? WHERE sequence = ?", JSON.stringify(p), r.sequence);
        }
      }
      db.run("UPDATE projection_meta SET schema_version = ? WHERE name = ?", PROJECTION_SCHEMA_VERSION - 1, PROJECTION_NAME);
    });
    const left = db.all<{ n: number }>(
      "SELECT COUNT(*) AS n FROM events WHERE event_type IN ('dot.created', 'dot.updated', 'dot_session.started', 'dot_session.ended', 'dot_session.updated') AND json_extract(payload_json, '$.brain') IS NOT NULL",
    );
    expect(Number(left[0]!.n)).toBe(0);
  } finally {
    db.close();
  }
}

test("121 老事件（没有 brain）重放成 API 大脑，照常用 pi 回答", async () => {
  const h = new FakeDotAppServer();
  let sc = await codexDotScenario(h, { dots: [{ name: "小点" }] });
  try {
    const dotId = sc.dotId;
    await sc.tell("你好");
    await settleAll(sc, h);
    const s = currentSession(sc, dotId);
    const before = sc.model.requestsOf(dotId).length;
    expect(before).toBeGreaterThanOrEqual(1);

    sc = await restartCodex(sc, h, { crash: false, beforeStart: stripBrain });
    expect(projectionMeta(sc.app.db)?.schemaVersion).toBe(PROJECTION_SCHEMA_VERSION);
    // 重建后的读模型：Dot 和会话都补成 API 大脑，会话的大脑代数是 0。
    expect(sc.get("dots", dotId)).toMatchObject({ brain: { kind: "api" }, model: FAUX });
    expect(sc.get("dotSessions", s.id)).toMatchObject({ brain: { kind: "api" }, brainGeneration: 0, nativeThreadId: null });
    await sc.tell("还在吗");
    await settleAll(sc, h);
    expect(sc.model.requestsOf(dotId).length).toBe(before + 1);
    expect(sc.get("deliveries", sc.deliveries().at(-1)!.id).status).toBe("delivered");
    expect(currentSession(sc, dotId).id).toBe(s.id);
    expect(h.procs).toHaveLength(0);
  } finally {
    await sc.close();
  }
});
