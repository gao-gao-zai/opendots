// SPDX-License-Identifier: GPL-3.0-or-later
// 里程碑 5 验收发现（m5-spec 2.1、2.11）：Codex 大脑的 Dot 只改窗口覆盖（dot.update 只改 brain.contextWindow，不接替），
// 以前只改了 Dot.brain，会话里的大脑快照还是旧的，core 的触发点、驱动开线程（model_auto_compact_token_limit）都读快照，
// 暂停再恢复也不生效，要等下一次接替。现在：
// - 暂停、恢复后再开线程（thread/resume），下发的自动压缩阈值按 Dot 现在的覆盖算；
// - 进程开着的时候改了覆盖：不在一轮中途重开，下一轮开始前关掉进程、恢复同一个线程（开发者指令不变），新阈值生效；
// - 触发点马上按新窗口算：读数没到旧的触发点、到了新的，就主动压缩。
// 假的只有 codex app-server（FakeCodexAppServer）；驱动、运行时、/dot-mcp、核心都是真的。
import { afterEach, expect, test } from "vitest";
import { FakeCodexAppServer } from "../src/index.ts";
import { CODEX_RUNTIME_ID, codexDotScenario, sessionOf, tell, untilAll, type CodexDotScenario } from "./m5-a-codex-dot-helpers.ts";

let m: CodexDotScenario | null = null;
afterEach(async () => {
  await m?.sc.close();
  m?.fake.dispose();
  m = null;
});

const BRAIN = { kind: "codex", runtimeId: CODEX_RUNTIME_ID, model: null, effort: null, readOnlyCommandsAck: false } as const;

function autoCompactLimitOf(params: Record<string, unknown>): unknown {
  return (params.config as Record<string, unknown>).model_auto_compact_token_limit;
}

test("Codex 大脑只改窗口覆盖：不接替；暂停恢复后 thread/resume 带新阈值；进程开着时下一轮前重开；触发点马上按新窗口算", async () => {
  m = await codexDotScenario();
  const { sc, fake, dotId } = m;
  let tokens = 21_000;
  fake.script = async (t) => {
    // 存记忆那一轮只多一点（压缩前最后一条真实读数）。
    FakeCodexAppServer.reply(t, "收到。", t.isFlush ? tokens + 200 : tokens);
  };

  // ---- 第一轮：没覆盖，下发 floor(258400 × 0.9) ----
  await tell(m, "先看看项目");
  const thread = fake.dotThreads()[0]!;
  expect(autoCompactLimitOf(thread.startParams)).toBe(232_560);
  const session = sessionOf(m);

  // ---- 只改窗口覆盖：不接替（没有压缩记录、会话不变），会话里的大脑快照记下新覆盖，会话记的阈值换成新覆盖换算的 ----
  const r = await sc.run("user", { type: "dot.update", payload: { dotId, brain: { ...BRAIN, contextWindow: 100_000 } } });
  expect(r).toEqual({ dotId });
  await untilAll(m, "改完窗口停下来", () => true);
  expect(sc.find("dotCompactions", { dotId })).toHaveLength(0);
  expect(sessionOf(m)).toMatchObject({ id: session.id, brain: { contextWindow: 100_000 }, autoCompactLimit: 90_000 });
  expect(sc.get("dots", dotId).brain).toMatchObject({ contextWindow: 100_000 });

  // ---- 暂停（进程停掉）、恢复、再发一条：恢复同一个线程，阈值按新覆盖 floor(100000 × 0.9) ----
  await sc.run("user", { type: "dot.pause", payload: { dotId } });
  await untilAll(m, "暂停后进程停掉", () => !fake.processes[0]!.alive);
  await sc.run("user", { type: "dot.resume", payload: { dotId } });
  await tell(m, "接着看");
  expect(fake.processes).toHaveLength(2);
  expect(fake.processes[1]!.requests.map((x) => x.method)).toContain("thread/resume");
  expect(thread.resumes).toHaveLength(1);
  expect(thread.resumes[0]).toMatchObject({ threadId: thread.id, excludeTurns: true, developerInstructions: session.systemPrompt });
  expect(autoCompactLimitOf(thread.resumes[0]!)).toBe(90_000);
  expect(sessionOf(m)).toMatchObject({ id: session.id, autoCompactLimit: 90_000, brain: { contextWindow: 100_000 } });

  // ---- 进程开着、空闲时改成 12 万：不马上动进程；下一条来了先关掉旧进程、恢复同一个线程，阈值 108000 ----
  await sc.run("user", { type: "dot.update", payload: { dotId, brain: { ...BRAIN, contextWindow: 120_000 } } });
  await untilAll(m, "改完窗口停下来", () => true);
  expect(fake.processes[1]!.alive).toBe(true);
  expect(fake.processes).toHaveLength(2);
  // 这一轮读数 9 万：旧的触发点（15 万）没到；新的实际上限 min(12 万, 108000)，触发点 floor(108000 × 0.8) = 86400，到了。
  tokens = 90_000;
  await tell(m, "再看一个");
  expect(fake.processes[1]!.alive).toBe(false);
  expect(fake.processes).toHaveLength(3);
  expect(fake.dotThreads().filter((t) => !t.ephemeral)).toHaveLength(1);
  expect(thread.resumes).toHaveLength(2);
  expect(thread.resumes[1]).toMatchObject({ threadId: thread.id, developerInstructions: session.systemPrompt });
  expect(autoCompactLimitOf(thread.resumes[1]!)).toBe(108_000);
  // 发起了阈值压缩（不是接替），还在原来的会话上。
  await untilAll(m, "阈值压缩做完", () => sc.find("dotCompactions", { dotId }).some((c) => c.status === "completed"));
  const c = sc.find("dotCompactions", { dotId })[0]!;
  expect(c).toMatchObject({ trigger: "threshold", method: "native", sessionId: session.id });
  expect(c.tokensBefore).toBeGreaterThanOrEqual(90_000);
  expect(sessionOf(m).id).toBe(session.id);
  expect(fake.errors).toEqual([]);
});
