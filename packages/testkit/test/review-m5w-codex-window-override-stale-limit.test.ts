// SPDX-License-Identifier: GPL-3.0-or-later
// 审查（e44327c，m5-spec 2.11 的实现注"触发点、硬线马上按它算"）：Codex 驱动报回来的 autoCompactLimit（DotSession.autoCompactLimit）
// 是按开线程时的窗口覆盖换算的 floor(覆盖 × 0.9)，不是"对方自己的阈值"。externalUsageLimits 仍取 min(Dot 现在的覆盖, 这个旧阈值)：
// - 调大覆盖：下一轮重开之前，触发点、硬线还按旧覆盖换算的阈值算，开着的那一轮结束时照旧阈值发起压缩（读数够硬线还是紧急压缩，跳过存记忆）；
// - 去掉覆盖（你的 config.toml 没写 model_context_window，0.169.0 上 config/read 的默认）：重开后驱动报 autoCompactLimit null，
//   dot.session.usage 不拿 null 覆盖，会话里一直留着旧的 90000，触发点永远是 72000。
// 修法：只改窗口不接替时 core 把会话记的阈值换成新覆盖换算的（去掉覆盖时清空，恢复以后驱动照 config.toml 报），开着的旧进程报的
// 旧阈值不再记回会话（m5-spec 2.11 实现注）。
// 假的只有 codex app-server（FakeCodexAppServer）；驱动、运行时、/dot-mcp、核心都是真的。
import { externalUsageLimits } from "@opendots/core";
import { afterEach, expect, test } from "vitest";
import { FakeCodexAppServer } from "../src/index.ts";
import { CODEX_RUNTIME_ID, codexDotScenario, sessionOf, tell, tellAndHold, untilAll, type CodexDotScenario } from "./m5-a-codex-dot-helpers.ts";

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

test("去掉窗口覆盖（config.toml 没写 model_context_window）：会话里不再留着按旧覆盖换算的阈值，触发点按没覆盖的算，读数 8 万不压缩", async () => {
  // config/read 里没有 model_context_window（你没在 config.toml 里写，Codex 0.169.0 的默认，m5-checks V9：没写的项是 null）。
  const config = { model: "gpt-5.5", model_provider: "openai", mcp_servers: { github: { url: "https://github.invalid/mcp" } }, features: {} };
  m = await codexDotScenario({ fake: new FakeCodexAppServer({ config }) });
  const { sc, fake, dotId } = m;
  let tokens = 21_000;
  fake.script = async (t) => FakeCodexAppServer.reply(t, "收到。", t.isFlush ? tokens + 200 : tokens);

  // 开线程之前先覆盖成 10 万：线程下发 floor(100000 × 0.9) = 90000。
  await sc.run("user", { type: "dot.update", payload: { dotId, brain: { ...BRAIN, contextWindow: 100_000 } } });
  await tell(m, "先看看项目");
  const thread = fake.dotThreads()[0]!;
  expect(autoCompactLimitOf(thread.startParams)).toBe(90_000);
  expect(sessionOf(m).autoCompactLimit).toBe(90_000);

  // 去掉覆盖（不接替）。
  await sc.run("user", { type: "dot.update", payload: { dotId, brain: { ...BRAIN, contextWindow: null } } });
  await untilAll(m, "改完窗口停下来", () => true);

  // 下一轮：运行时先关掉进程、恢复同一个线程，这次不下发阈值（用 Codex 默认 244800）。
  tokens = 80_000;
  await tell(m, "接着看");
  expect(thread.resumes).toHaveLength(1);
  expect(autoCompactLimitOf(thread.resumes[0]!)).toBeUndefined();

  // 对方报的窗口 258400、Codex 用默认阈值：实际上限应该是 258400，触发点 min(15 万, 0.8 × 258400) = 15 万，8 万不该压缩。
  const s = sessionOf(m);
  const lim = externalUsageLimits(sc.app.store.settings(), s, sc.get("dots", dotId).brain);
  const compactions = sc.find("dotCompactions", { dotId }).map((c) => ({ trigger: c.trigger, tokensBefore: c.tokensBefore }));
  expect({ autoCompactLimit: s.autoCompactLimit, limit: lim.limit, trigger: lim.trigger, compactions }).toEqual({
    autoCompactLimit: null,
    limit: 258_400,
    trigger: 150_000,
    compactions: [],
  });
});

test("调大窗口覆盖（10 万 → 20 万）时一轮还开着：这一轮结束时触发点、硬线按新覆盖换算的阈值算，8.6 万不压缩", async () => {
  m = await codexDotScenario();
  const { sc, fake, dotId } = m;
  await sc.run("user", { type: "dot.update", payload: { dotId, brain: { ...BRAIN, contextWindow: 100_000 } } });
  // 让这一轮停在进行中。
  fake.script = null;
  const { turn } = await tellAndHold(m, "先看看项目");
  expect(autoCompactLimitOf(fake.dotThreads()[0]!.startParams)).toBe(90_000);

  // 一轮进行中把覆盖调大到 20 万：不接替，下一轮开始前才重开（新阈值 180000）。
  await sc.run("user", { type: "dot.update", payload: { dotId, brain: { ...BRAIN, contextWindow: 200_000 } } });
  await untilAll(m, "改完窗口停下来", () => true);

  // 这一轮读数 8.6 万后结束。新的覆盖下：实际上限 min(20 万, 180000) = 18 万，触发点 min(15 万, 144000) = 144000，不该压缩。
  turn.say("看完了。");
  turn.usage(86_000);
  turn.end();
  fake.script = (t) => FakeCodexAppServer.reply(t);
  await untilAll(m, "这一轮结束", () => !turn.active);

  const s = sessionOf(m);
  const lim = externalUsageLimits(sc.app.store.settings(), s, sc.get("dots", dotId).brain);
  const compactions = sc.find("dotCompactions", { dotId }).map((c) => ({ trigger: c.trigger, memoryFlush: c.memoryFlush, tokensBefore: c.tokensBefore }));
  expect({ trigger: lim.trigger, hard: lim.hard, compactions }).toEqual({ trigger: 144_000, hard: 171_000, compactions: [] });
});
