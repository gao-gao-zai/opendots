// SPDX-License-Identifier: GPL-3.0-or-later
// 审查（窗口覆盖马上生效，m5-spec 2.1、2.11）：你先只把窗口覆盖改成 10 万（不接替，会话里的大脑快照还是没覆盖），旧会话从此按
// 10 万跑（下一轮前恢复线程，下发 90000）。之后你只改强度（要接替），窗口覆盖原样留着 10 万。windowOverrideOf 对"要接替的旧会话"
// 一律照快照（没覆盖），于是旧会话在接替里存记忆时恢复线程，下发的阈值变回按对方上报窗口算的 232560：你早就生效的覆盖被悄悄撤掉了，
// 你什么也没改它。
// 修法：只改窗口不接替时 dot.update 把覆盖记进会话的大脑快照（快照一直是这个会话实际按什么跑，m5-spec 2.11 实现注）。
// 假的只有 codex app-server（FakeCodexAppServer）；驱动、运行时、/dot-mcp、核心都是真的。
import { afterEach, expect, test } from "vitest";
import { FakeCodexAppServer } from "../src/index.ts";
import { CODEX_RUNTIME_ID, codexDotScenario, restartCodexDot, sessionOf, tell, untilAll, type CodexDotScenario } from "./m5-a-codex-dot-helpers.ts";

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

test("先只改窗口覆盖（生效了），再只改强度（接替）：旧会话存记忆时恢复线程，下发的阈值不该丢掉还在的 10 万覆盖", async () => {
  m = await codexDotScenario();
  const { fake, dotId } = m;
  fake.script = async (t) => {
    FakeCodexAppServer.reply(t, "收到。", t.isFlush ? 21_200 : 21_000);
  };

  await tell(m, "先看看项目");
  const thread = fake.dotThreads()[0]!;
  expect(autoCompactLimitOf(thread.startParams)).toBe(232_560);
  const old = sessionOf(m);

  // 只改窗口覆盖：下一轮前恢复同一个线程，按 10 万下发 90000，旧会话从此按 10 万跑。
  await m.sc.run("user", { type: "dot.update", payload: { dotId, brain: { ...BRAIN, contextWindow: 100_000 } } });
  await untilAll(m, "改完窗口停下来", () => true);
  await tell(m, "接着看");
  expect(thread.resumes).toHaveLength(1);
  expect(autoCompactLimitOf(thread.resumes[0]!)).toBe(90_000);

  // 重启一次（进程没了，下次用时恢复线程）。
  m = await restartCodexDot(m, false);
  await untilAll(m, "重启后停下来", () => true);

  // 只改强度（要接替）：窗口覆盖原样留着 10 万。旧会话先存一次记忆：要恢复旧线程。
  const r = (await m.sc.run("user", { type: "dot.update", payload: { dotId, brain: { ...BRAIN, effort: "high", contextWindow: 100_000 } } })) as { compactionId?: string };
  expect(r.compactionId).toBeTruthy();
  await untilAll(m, "接替做完", () => sessionOf(m!).id !== old.id);
  // 旧线程在接替里又恢复了一次（存记忆、摘要用旧大脑）。
  expect(thread.resumes.length).toBeGreaterThanOrEqual(2);
  // 旧会话一直按 10 万的覆盖跑，你也没改覆盖：恢复时照样该下发 90000。
  expect(autoCompactLimitOf(thread.resumes[1]!)).toBe(90_000);
});
