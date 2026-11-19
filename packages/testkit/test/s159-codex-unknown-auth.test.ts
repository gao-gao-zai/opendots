// SPDX-License-Identifier: GPL-3.0-or-later
// 场景 159（m5-spec 12.4，第 2.15、3.11、6.1 节；0 核对 V41）：Codex 的登录方式读不出来。
// - 假 account/read 报错、超时（约 10 秒）→ Dot 的花费来源是 unknown_auth：用量照记、美元数不记，Dot 不算有计量，日上限不挡它；
// - 生效的 model_provider 不是 openai → 不调 account/read，直接 unknown_auth；
// - 对照：同一个 Dot 换成 API 密钥登录（apiKey）→ token_estimate，算有计量；
// - 那个 Dot 设了上限 → cost_untracked 通知一次：另起 test.fails（产品缺陷）；
// - Codex Agent 的花费来源也是 unknown_auth：另起 test.fails（产品缺陷）。FakeCodex 是驱动层的替身，模拟不了 account/read，只断言结果。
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

test.fails("159 登录方式不明的 Dot 设了上限 → cost_untracked 通知一次（m5-spec 2.15）", async () => {
  // 产品缺陷：dot.turn.record 不发 cost_untracked（core/handlers/dot.ts 没有调 noteUntracked，只有 agent.spend.record 调）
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

test.fails("159 Codex Agent 的登录方式读不出来 → 花费来源 unknown_auth，不计入上限（m5-spec 2.15）", async () => {
  // 产品缺陷：Codex Agent 没有花费来源（server/src/proxy/spend.ts 的 reportedSpend 对 codex 返回 null，Agent 驱动的约定里也没有登录方式）
  const h = new FakeDotAppServer();
  h.account = "error";
  const sc = await codexDotScenario(h, {
    script: async (s) => {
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
    expect(turn.spend).toMatchObject({ source: "unknown_auth", costUsd: null });
  } finally {
    await sc.close();
  }
});
