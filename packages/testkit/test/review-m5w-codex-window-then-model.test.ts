// SPDX-License-Identifier: GPL-3.0-or-later
// 里程碑 5 Codex 大脑验收干跑（real-m5-codex-dot.ts）第 5、6 项的复现：先把窗口覆盖改得很小、再改模型。
// 干跑里第 5 项把窗口改到只比当时上下文大一点：Codex 一轮中途自己压缩，压缩保留了用户消息（里面有一大段填充），压完仍在它
// 自己的阈值之上；平台每次压缩后都插话补发，每次插话都让 Codex 采样完马上又压缩，一直循环到失控保护，Dot 暂停了；第 6 项改模型
// 发起的接替因为 Dot 暂停停在 summarizing，第 7 项也就跑不下去。现在：
// - 同一轮里只插话补发一次（m5-spec 3.9 实现注）：这一轮正常结束，Dot 没有暂停，剩下的补发进下一轮输入的第一项；
// - 接着改模型（窗口一起改回没覆盖）：接替照常做完（存记忆、旧大脑在临时线程里生成摘要、新会话新线程用新模型），
//   接替中的旧会话不会因为"窗口覆盖改了"被重开；新线程按没覆盖的默认阈值开。
// 假的只有 codex app-server（FakeCodexAppServer）；驱动、运行时、/dot-mcp、核心都是真的。
import { afterEach, expect, test } from "vitest";
import type { FakeCodexTurn } from "../src/index.ts";
import { CODEX_RUNTIME_ID, codexDotScenario, sessionOf, tell, untilAll, type CodexDotScenario } from "./m5-a-codex-dot-helpers.ts";

let m: CodexDotScenario | null = null;
afterEach(async () => {
  await m?.sc.close();
  m?.fake.dispose();
  m = null;
});

const BRAIN = { kind: "codex", runtimeId: CODEX_RUNTIME_ID, model: null, effort: null, readOnlyCommandsAck: false } as const;
const SUMMARY = "## Goal\n帮用户看项目。\n## Progress\n口令是 PASS-7Q。\n## Next Steps\n等用户的下一条消息。";
const FILL = "[填满]";

function autoCompactLimitOf(params: Record<string, unknown>): unknown {
  return (params.config as Record<string, unknown>).model_auto_compact_token_limit;
}

/** 等这一轮的下一次插话；ms 毫秒内没来就算不来了。 */
async function nextSteer(t: FakeCodexTurn, n: number, ms: number): Promise<boolean> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<false>((r) => (timer = setTimeout(() => r(false), ms)));
  try {
    return await Promise.race([t.waitSteer(n).then(() => true as const), late]);
  } finally {
    clearTimeout(timer);
  }
}

test("先改小窗口：Codex 压完仍在阈值之上时同一轮只补发一次，这一轮正常结束；再改模型：接替照常做完，新线程用新模型", async () => {
  m = await codexDotScenario();
  const { sc, fake, dotId } = m;
  let compactionsInFillTurn = 0;
  fake.summary = () => SUMMARY;
  fake.script = async (t) => {
    if (t.isFlush) {
      t.say("没有新的要存。");
      t.usage(40_000);
      t.end();
      return;
    }
    if (!t.input.includes(FILL)) {
      t.say("收到。");
      t.usage(40_000);
      t.end();
      return;
    }
    // 照干跑里的 Codex：调完工具读数过了阈值（90000），压缩；压缩保留了用户消息，压完仍在阈值之上。
    // 平台每插一次话，采样完就有待处理的输入，又在阈值之上，接着压缩（最多 6 次，免得测试本身停不下来）。
    await t.callTool("dot_status");
    t.usage(95_000);
    for (let i = 1; i <= 6; i++) {
      t.compactNow(92_000);
      compactionsInFillTurn = i;
      if (!(await nextSteer(t, i, 1000))) break;
      t.usage(96_000);
    }
    t.say("看完了。");
    t.usage(60_000);
    t.end();
  };

  // ---- 第一轮：没覆盖 ----
  await tell(m, "你好，记住口令 PASS-7Q");
  const thread0 = fake.dotThreads()[0]!;
  expect(autoCompactLimitOf(thread0.startParams)).toBe(232_560);
  const s0 = sessionOf(m);

  // ---- 窗口改到 10 万（阈值 floor(100000 × 0.9) = 90000），暂停再恢复让它生效（干跑第 5 项的做法） ----
  await sc.run("user", { type: "dot.update", payload: { dotId, brain: { ...BRAIN, contextWindow: 100_000 } } });
  await sc.run("user", { type: "dot.pause", payload: { dotId, reason: "user" } });
  await untilAll(m, "暂停后进程停掉", () => !fake.processes[0]!.alive);
  await sc.run("user", { type: "dot.resume", payload: { dotId } });
  await tell(m, `${FILL} 看一下状态`);
  expect(thread0.resumes).toHaveLength(1);
  expect(autoCompactLimitOf(thread0.resumes[0]!)).toBe(90_000);

  // 只插话补发了一次：Codex 第二次压缩后没有新的插话，采样完就结束了这一轮。
  const fillTurn = thread0.turns.find((t) => t.input.includes(FILL))!;
  expect(compactionsInFillTurn).toBe(2);
  expect(fillTurn.steers).toHaveLength(1);
  expect(fillTurn.steers[0]).toContain("上下文刚压缩过");
  expect(fillTurn.status).toBe("completed");
  const brainComps = sc.find("dotCompactions", { dotId }).filter((c) => c.by === "brain");
  expect(brainComps.map((c) => [c.trigger, c.method, c.status, c.memoryFlush])).toEqual([
    ["emergency", "native", "completed", "skipped"],
    ["emergency", "native", "completed", "skipped"],
  ]);
  // 这一批的那一轮（这个会话上最近的 batch）正常结束。
  const fillBatch = sc
    .find("dotTurns", { sessionId: s0.id })
    .filter((t) => t.purpose === "batch")
    .sort((a, b) => (a.startedAt < b.startedAt ? -1 : 1))
    .at(-1);
  expect(fillBatch).toMatchObject({ errorKind: null, errorMessage: null });
  expect(fillBatch!.endedAt).not.toBeNull();
  expect(sc.get("dots", dotId)).toMatchObject({ status: "idle", pauseReason: null });
  // 第二次压缩的补发留着，随下一轮输入。
  expect(sessionOf(m).reseedPending).toBe(brainComps[1]!.id);

  // ---- 改模型，窗口一起改回没覆盖：走接替 ----
  const resumesBefore = thread0.resumes.length;
  const procsBefore = fake.processes.length;
  await sc.run("user", { type: "dot.update", payload: { dotId, brain: { ...BRAIN, model: "gpt-5.5", contextWindow: null } } });
  await untilAll(m, "接替做完", () => sc.find("dotCompactions", { dotId }).some((c) => c.method === "handover" && c.status === "completed"));
  const handover = sc.find("dotCompactions", { dotId }).find((c) => c.method === "handover")!;
  expect(handover).toMatchObject({ sessionId: s0.id, trigger: "manual", memoryFlush: "done", summary: SUMMARY, error: null });
  // 接替中的旧会话没有被重开：存记忆、摘要都在原来的进程上，旧线程没有再 thread/resume。
  expect(thread0.resumes).toHaveLength(resumesBefore);
  expect(fake.processes).toHaveLength(procsBefore);
  const temp = fake.summaryThreads()[0]!;
  expect(temp.turns[0]!.proc).toBe(fake.processes[procsBefore - 1]);
  expect(sc.find("dotTurns", { sessionId: s0.id }).filter((t) => t.purpose === "compaction_summary").map((t) => t.errorKind)).toEqual([null]);
  const s1 = sessionOf(m);
  expect(s1.id).not.toBe(s0.id);
  expect(s1.brain).toMatchObject({ kind: "codex", model: "gpt-5.5", contextWindow: null });

  // ---- 下一条消息：新线程按新模型、没覆盖的默认阈值开 ----
  await tell(m, "口令是什么？");
  const thread1 = fake.dotThreads()[1]!;
  expect(thread1.id).not.toBe(thread0.id);
  expect(thread1.startParams).toMatchObject({ model: "gpt-5.5", ephemeral: false });
  expect(autoCompactLimitOf(thread1.startParams)).toBe(232_560);
  expect(sessionOf(m)).toMatchObject({ id: s1.id, nativeThreadId: thread1.id });
  expect(fake.errors).toEqual([]);
});
