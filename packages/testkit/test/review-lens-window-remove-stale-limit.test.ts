// SPDX-License-Identifier: GPL-3.0-or-later
// 审查（窗口覆盖马上生效，m5-spec 2.11）：Codex 的生效配置里没写 model_context_window（第 3.2 节"不知道窗口就用 Codex 默认"），
// 你先把窗口覆盖成 10 万（只改窗口不接替），再把覆盖去掉。去掉以后下一轮前照新的（没有）覆盖 thread/resume，Codex 那边不再下发
// model_auto_compact_token_limit（用它自己的默认），但会话上记的 autoCompactLimit 还是按旧覆盖算出的 90000（dot.session.usage 的
// null 不覆盖旧值），OpenDots 的实际上限一直是 min(窗口, 90000)，触发点 72000：去掉覆盖并没有"马上算数"，9 万就主动压缩了。
// 修法：去掉覆盖时 core 清掉会话记的阈值（恢复以后驱动照 config.toml 报），开着的旧进程报的旧阈值不再记回会话；驱动 open 报的窗口
// 是 Codex 自己的（config.toml 的），不是覆盖（m5-spec 2.11 实现注）。
// 假的只有 codex app-server（FakeCodexAppServer）；驱动、运行时、/dot-mcp、核心都是真的。
import { afterEach, expect, test } from "vitest";
import { FAKE_DOT_CODEX_CONFIG, FakeCodexAppServer } from "../src/index.ts";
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

test("Codex 配置里没写窗口：覆盖成 10 万再去掉，去掉以后 Codex 用默认阈值，OpenDots 也不再按旧覆盖的 90000 算触发点", async () => {
  const config: Record<string, unknown> = { ...FAKE_DOT_CODEX_CONFIG };
  delete config.model_context_window;
  m = await codexDotScenario({ fake: new FakeCodexAppServer({ config }) });
  const { sc, fake, dotId } = m;
  let tokens = 21_000;
  fake.script = async (t) => {
    FakeCodexAppServer.reply(t, "收到。", t.isFlush ? tokens + 200 : tokens);
  };

  // 没覆盖、配置里没窗口：不下发阈值（Codex 默认）。
  await tell(m, "先看看项目");
  const thread = fake.dotThreads()[0]!;
  expect(autoCompactLimitOf(thread.startParams)).toBeUndefined();

  // 只改窗口覆盖成 10 万：下一轮前恢复同一个线程，下发 90000。
  await sc.run("user", { type: "dot.update", payload: { dotId, brain: { ...BRAIN, contextWindow: 100_000 } } });
  await untilAll(m, "改完窗口停下来", () => true);
  await tell(m, "接着看");
  expect(autoCompactLimitOf(thread.resumes[0]!)).toBe(90_000);
  expect(sessionOf(m).autoCompactLimit).toBe(90_000);

  // 去掉覆盖：下一轮前照没有覆盖恢复，Codex 不再收到阈值（用它自己的默认）。
  await sc.run("user", { type: "dot.update", payload: { dotId, brain: { ...BRAIN, contextWindow: null } } });
  await untilAll(m, "去掉覆盖停下来", () => true);
  tokens = 90_000;
  await tell(m, "再看一个");
  expect(thread.resumes).toHaveLength(2);
  expect(autoCompactLimitOf(thread.resumes[1]!)).toBeUndefined();

  // 9 万没到没覆盖时的触发点（min(15 万, 0.8 × 对方上报的窗口 258400)），不该主动压缩。
  expect(sc.find("dotCompactions", { dotId }).map((c) => ({ trigger: c.trigger, tokensBefore: c.tokensBefore }))).toEqual([]);
  // 你已经没有覆盖了，Codex 也不再按 90000 压缩：OpenDots 不该还按 90000 算实际上限。
  expect(sessionOf(m).autoCompactLimit).not.toBe(90_000);
});
