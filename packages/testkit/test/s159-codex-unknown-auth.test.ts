// SPDX-License-Identifier: GPL-3.0-or-later
// 场景 159（m5-spec 12.4，第 2.15、3.11、6.1 节；0 核对 V41）：Codex 的登录方式读不出来。
// - 假 account/read 报错、超时（约 10 秒）→ Dot 的花费来源是 unknown_auth：用量照记、美元数不记，Dot 不算有计量，日上限不挡它；
// - 生效的 model_provider 不是 openai → 不调 account/read，直接 unknown_auth；
// - 对照：同一个 Dot 换成 API 密钥登录（apiKey）→ token_estimate，算有计量；
// - 那个 Dot 设了上限 → cost_untracked 通知一次；
// - Codex Agent 的花费来源也是 unknown_auth（A 块收尾）：FakeCodex 是驱动层的替身，模拟不了 account/read，直接给出驱动读出的结果
//   （session.updated 的 costSource）；读登录方式本身在 adapter-codex 的 driver.test.ts 里用真驱动核对。
import { expect, test, vi } from "vitest";
import { capReport, dotMetered } from "../../core/src/cost.ts";
import type { Scenario } from "../src/index.ts";
import { rootWs } from "./m4-rules-helpers.ts";
import { FakeDotAppServer, codexDotScenario, createCodexDot, settleAll, type ToolCallOutcome } from "./m5-codex-dot-s2-harness.ts";

vi.setConfig({ testTimeout: 120_000 });

const MIN = 60_000;
const BUDGET = { daily: { kind: "usd", usd: 5 } };

function dailyCap(sc: Scenario, dotId: string) {
  return capReport(sc.app.store, dotId, sc.clock!.peekMs()).find((l) => l.scope === "dot" && l.periodKind === "daily");
}

test("159 account/read 报错 → Dot 的花费来源 unknown_auth，用量照记、美元数不记，不计入上限；换成 API 密钥登录是 token_estimate", async () => {
  const h = new FakeDotAppServer();
  h.account = "error";
  const sc = await codexDotScenario(h);
  try {
    const dotId = await createCodexDot(sc, { budget: BUDGET });
    await sc.tell("看看项目");
    await settleAll(sc, h);
    const p1 = h.procs[0]!;
    // 生效的 model_provider 是 openai：开线程后调一次 account/read，它报错。
    const methods = p1.methods();
    expect(p1.requests("account/read")).toHaveLength(1);
    expect(methods.indexOf("account/read")).toBeGreaterThan(methods.indexOf("config/read"));
    expect(sc.app.externalDots.brainStatus(dotId)?.costSource).toBe("unknown_auth");
    // 这一轮：来源 unknown_auth，token 照记，美元数为 null。
    const turns = sc.find("dotTurns", { dotId });
    expect(turns).toHaveLength(1);
    expect(turns[0]).toMatchObject({ costSource: "unknown_auth", costUsd: null, inputTokens: 2_000, outputTokens: 50 });
    // 不计入上限：Dot 不算有计量，日上限的已花为 0、没到。
    let dot = sc.get("dots", dotId);
    expect(dotMetered(sc.app.store, dot)).toBe(false);
    expect(dailyCap(sc, dotId)).toMatchObject({ limitUsd: 5, spentUsd: 0, reached: false });
    expect(dot.status).toBe("idle");

    // 对照：空闲停掉后你改成 API 密钥登录。下一次开线程读出 apiKey → token_estimate，算有计量。
    await sc.advance(30 * MIN);
    await settleAll(sc, h);
    expect(p1.exited).toBe(true);
    h.account = "apiKey";
    await sc.tell("再看看");
    await settleAll(sc, h);
    const p2 = h.procs[1]!;
    expect(p2.requests("account/read")).toHaveLength(1);
    expect(sc.app.externalDots.brainStatus(dotId)?.costSource).toBe("token_estimate");
    const t2 = sc.find("dotTurns", { dotId }).find((t) => t.id !== turns[0]!.id)!;
    expect(t2.costSource).toBe("token_estimate");
    dot = sc.get("dots", dotId);
    expect(dotMetered(sc.app.store, dot)).toBe(true);
  } finally {
    await sc.close();
  }
});

test("159 生效的 model_provider 不是 openai → 不调 account/read，直接 unknown_auth", async () => {
  const h = new FakeDotAppServer();
  h.config = { ...h.config, model_provider: "my-proxy" };
  const sc = await codexDotScenario(h);
  try {
    const dotId = await createCodexDot(sc);
    await sc.tell("看看项目");
    await settleAll(sc, h);
    const p1 = h.procs[0]!;
    expect(p1.methods()).toContain("config/read");
    expect(p1.requests("account/read")).toHaveLength(0);
    expect(sc.app.externalDots.brainStatus(dotId)?.costSource).toBe("unknown_auth");
    expect(sc.find("dotTurns", { dotId })).toEqual([expect.objectContaining({ costSource: "unknown_auth", costUsd: null })]);
    expect(dotMetered(sc.app.store, sc.get("dots", dotId))).toBe(false);
    expect(sc.get("deliveries", sc.deliveries().at(-1)!.id).status).toBe("delivered");
  } finally {
    await sc.close();
  }
});

test("159 account/read 不回（约 10 秒超时）→ unknown_auth，这一批照常送出", async () => {
  const h = new FakeDotAppServer();
  h.account = "hang";
  const sc = await codexDotScenario(h);
  try {
    const dotId = await createCodexDot(sc);
    const t0 = Date.now();
    await sc.tell("看看项目");
    await h.waitRequest("account/read");
    await h.waitTurn(1);
    const waited = Date.now() - t0;
    await settleAll(sc, h);
    // 驱动的 account/read 超时用真时钟，默认 10 秒（m5-checks V41）。
    expect(waited).toBeGreaterThanOrEqual(9_000);
    expect(h.procs[0]!.requests("account/read")).toHaveLength(1);
    expect(sc.app.externalDots.brainStatus(dotId)?.costSource).toBe("unknown_auth");
    expect(sc.find("dotTurns", { dotId })).toEqual([expect.objectContaining({ costSource: "unknown_auth", costUsd: null })]);
    expect(sc.get("deliveries", sc.deliveries().at(-1)!.id).status).toBe("delivered");
  } finally {
    await sc.close();
  }
});

test("159 登录方式不明的 Dot 设了上限 → cost_untracked 通知一次（m5-spec 2.15）", async () => {
  const h = new FakeDotAppServer();
  h.account = "error";
  const sc = await codexDotScenario(h);
  try {
    const dotId = await createCodexDot(sc, { budget: BUDGET });
    await sc.tell("第一条");
    await settleAll(sc, h);
    await sc.tell("第二条");
    await settleAll(sc, h);
    expect(sc.find("dotTurns", { dotId }).map((t) => t.costSource)).toEqual(["unknown_auth", "unknown_auth"]);
    expect(sc.find("notifications", { kind: "cost_untracked" }).filter((n) => n.dotId === dotId)).toHaveLength(1);
  } finally {
    await sc.close();
  }
});

test("159 Codex Agent 的登录方式读不出来 → 花费来源 unknown_auth，不计入上限（m5-spec 2.15）", async () => {
  const h = new FakeDotAppServer();
  h.account = "error";
  const sc = await codexDotScenario(h, {
    fakeCodex: { costSource: "unknown_auth" },
    script: async (s) => {
      s.usage({ input: 1_200, output: 40, cacheRead: 800 });
      await s.submitReport({ summary: "读完了 README。" });
      s.endTurn();
    },
  });
  try {
    await createCodexDot(sc, { budget: BUDGET });
    let spawned: ToolCallOutcome | null = null;
    h.onTurn(async (t) => {
      spawned = await t.callTool("agent_spawn", { title: "读 README", brief: "读一下 README，用 submit_report 汇报。", workspaceId: rootWs(sc), preset: "read_only" });
      t.say("派好了。");
      t.usage();
      t.end();
    });
    await sc.tell("派个 Agent 读一下 README");
    await h.until("agent_spawn 返回", () => spawned !== null);
    await settleAll(sc, h);
    const agent = sc.find("agents", {}).find((a) => a.title === "读 README")!;
    expect(agent.runtimeId).toBe("rt:codex");
    await sc.waitFor("Agent 这一轮结束", () => sc.find("agentTurns", { agentId: agent.id }).some((t) => t.status !== "running"));
    await settleAll(sc, h);
    const turn = sc.find("agentTurns", { agentId: agent.id })[0]!;
    expect(turn.spend).toMatchObject({ source: "unknown_auth", costUsd: null, requests: 1, inputTokens: 1_200, cacheReadTokens: 800, outputTokens: 40, complete: true });
    // 那个 Dot 设了上限：cost_untracked 每个条目一次（Dot 自己的大脑也是 rt:codex，已经通知过就不再通知）。
    expect(sc.find("notifications", {}).filter((n) => n.kind === "cost_untracked")).toHaveLength(1);
  } finally {
    await sc.close();
  }
});

test("159 对照：Codex Agent 用 API 密钥登录 → token_estimate，按采样的 token 和条目的单价算钱，记进上限", async () => {
  const h = new FakeDotAppServer();
  const sc = await codexDotScenario(h, {
    fakeCodex: { costSource: "token_estimate" },
    script: async (s) => {
      // 两次采样：输入不含缓存命中的部分。
      s.usage({ input: 1_000, output: 100, cacheRead: 9_000 });
      s.usage({ input: 500, output: 50, cacheRead: 10_000, cacheWrite: 200 });
      await s.submitReport({ summary: "读完了 README。" });
      s.endTurn();
    },
  });
  try {
    await sc.run("user", { type: "runtime.update", payload: { runtimeId: "rt:codex", price: { inputPerM: 2, outputPerM: 10, cacheReadPerM: 0.5, cacheWritePerM: 2.5 } } });
    const dotId = await createCodexDot(sc, { budget: BUDGET });
    let spawned: ToolCallOutcome | null = null;
    h.onTurn(async (t) => {
      spawned = await t.callTool("agent_spawn", { title: "读 README", brief: "读一下 README，用 submit_report 汇报。", workspaceId: rootWs(sc), preset: "read_only" });
      t.say("派好了。");
      t.usage();
      t.end();
    });
    await sc.tell("派个 Agent 读一下 README");
    await h.until("agent_spawn 返回", () => spawned !== null);
    await settleAll(sc, h);
    const agent = sc.find("agents", {}).find((a) => a.title === "读 README")!;
    await sc.waitFor("Agent 这一轮结束", () => sc.find("agentTurns", { agentId: agent.id }).some((t) => t.status !== "running"));
    await settleAll(sc, h);
    const turn = sc.find("agentTurns", { agentId: agent.id })[0]!;
    // 1500×2 + 150×10 + 19000×0.5 + 200×2.5 = 14500（每百万 token）。
    expect(turn.spend).toMatchObject({ source: "token_estimate", requests: 2, inputTokens: 1_500, outputTokens: 150, cacheReadTokens: 19_000, cacheWriteTokens: 200, priceRef: "rt:codex", complete: true });
    expect(turn.spend!.costUsd).toBeCloseTo(0.0145, 10);
    expect(dailyCap(sc, dotId)!.spentUsd).toBeGreaterThanOrEqual(0.0145);
  } finally {
    await sc.close();
  }
});
