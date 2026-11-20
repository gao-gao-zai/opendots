// SPDX-License-Identifier: GPL-3.0-or-later
// 审查（窗口覆盖马上生效，m5-spec 2.11、2.12）：Dot 空闲、最近的真实读数 92200（没覆盖时触发点 15 万，不压缩）。你只把窗口覆盖改成
// 10 万：新的触发点 80000、硬线 95000，读数已经过了触发点。下一条消息来时，运行时先关掉进程、照新覆盖 thread/resume（下发阈值 90000，
// 比现在的上下文还小），直接开新的一轮；OpenDots 没有先做自己的阈值压缩（先存记忆）。照 V4，Codex 会在这一轮开头自己压缩
// （第一层兜底，没存记忆），而第 2.12 节要的是"对方的阈值在 OpenDots 的触发点之上，让它少发生"。
// 假的只有 codex app-server（FakeCodexAppServer）；脚本照 V4 学 Codex：轮次之间越过下发的阈值，下一轮开头先压缩。
// 修法：重开之前先照新的上限看一次读数，到了就先在开着的进程上压缩（它的阈值还是旧的，存记忆那一轮不会让它先压缩），压完再重开。
// 驱动、运行时、/dot-mcp、核心都是真的。
import { afterEach, expect, test } from "vitest";
import { FakeCodexAppServer } from "../src/index.ts";
import { CODEX_RUNTIME_ID, codexDotScenario, tell, untilAll, type CodexDotScenario } from "./m5-a-codex-dot-helpers.ts";

let m: CodexDotScenario | null = null;
afterEach(async () => {
  await m?.sc.close();
  m?.fake.dispose();
  m = null;
});

const BRAIN = { kind: "codex", runtimeId: CODEX_RUNTIME_ID, model: null, effort: null, readOnlyCommandsAck: false } as const;

function autoCompactLimitOf(params: Record<string, unknown>): number | undefined {
  return (params.config as Record<string, unknown>).model_auto_compact_token_limit as number | undefined;
}

test("把窗口覆盖改到现在的读数以下：下一轮之前 OpenDots 该先做自己的阈值压缩（存记忆），不该让 Codex 在下一轮开头自己压缩", async () => {
  m = await codexDotScenario();
  const { sc, fake, dotId } = m;
  const tokens = 92_000;
  fake.script = async (t) => {
    if (!t.isFlush) {
      // 照 V4：轮次之间越过了这个线程下发的阈值，Codex 在下一轮开头（turn/started 之后、这一轮的输入之前）自己压缩。
      const params = t.thread.resumes.at(-1) ?? t.thread.startParams;
      const limit = autoCompactLimitOf(params);
      const usage = t.thread.lastUsage as { tokenUsage: { last: { totalTokens: number } } } | null;
      const last = usage?.tokenUsage.last.totalTokens ?? 0;
      if (limit !== undefined && last >= limit) t.compactNow(30_000);
    }
    FakeCodexAppServer.reply(t, "收到。", t.isFlush ? tokens + 200 : tokens);
  };

  await tell(m, "先看看项目");
  // 没覆盖：触发点 15 万，9 万多不压缩。
  expect(sc.find("dotCompactions", { dotId })).toEqual([]);

  // 只改窗口覆盖成 10 万：触发点 80000，现在的读数 92200 已经过了。
  await sc.run("user", { type: "dot.update", payload: { dotId, brain: { ...BRAIN, contextWindow: 100_000 } } });
  await untilAll(m, "改完窗口停下来", () => true);

  await tell(m, "接着看");
  const comps = sc.find("dotCompactions", { dotId }).sort((a, b) => a.startedAt.localeCompare(b.startedAt));
  // 应该是 OpenDots 先做阈值压缩（存记忆），而不是 Codex 在下一轮开头自己压缩、没存记忆。
  expect(comps.map((c) => ({ by: c.by, trigger: c.trigger, memoryFlush: c.memoryFlush }))[0]).toMatchObject({ by: "opendots", trigger: "threshold" });
});
