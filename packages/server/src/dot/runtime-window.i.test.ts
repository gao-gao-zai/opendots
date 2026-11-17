// SPDX-License-Identifier: GPL-3.0-or-later
// I 块：DotRuntime 实际用的窗口和触发点，和 HTTP 层（GET /dots 的 contextWindow、compactionTrigger）算出来的一样（m3-spec 7.1、9.1）。
// 两边都经 memory-reads.ts 的 windowOfModel、compactionTriggerOf；这里跑真的 DotRuntime，从它记下的轮次、压缩和
// 它什么时候发起压缩来核对，不再只比两份抄写。重点是"解析出的模型没写窗口"：两边都当窗口 0，触发点是 warnAbsoluteTokens。
import { afterEach, describe, expect, test } from "vitest";
import { fauxAssistantMessage, fauxToolCall, type Model } from "@earendil-works/pi-ai";
import type { Dot } from "@opendots/contracts";
import { compactionTriggerOf, contextWindowVia, windowOfModel } from "../http/memory-reads.ts";
import { createDotEnv, createFaux, type DotEnv } from "./testing/faux.ts";

const envs: DotEnv[] = [];
afterEach(async () => {
  for (const env of envs.splice(0)) {
    await env.manager.stop();
    expect(env.host.internalErrors).toEqual([]);
  }
});

/** 搭一个 Dot，模型解析换成给出 window 的（undefined：解析出的模型不带 contextWindow）。 */
async function setup(window: number | undefined) {
  const mine = createFaux();
  const resolveModel = async () => {
    const { contextWindow: _faux, ...rest } = mine.faux.getModel();
    const model = (window === undefined ? rest : { ...rest, contextWindow: window }) as Model<any>;
    return { model };
  };
  const env = await createDotEnv({ deps: { resolveModel, streamSimple: mine.streamSimple } });
  envs.push(env);
  const dot = env.host.state.get("dots", env.dotId)! as Dot;
  // HTTP 层在换了模型解析时（app.ts）就是这么算的
  const httpWindow = await contextWindowVia(resolveModel)(dot);
  return { env, faux: mine.faux, httpWindow };
}

function turns(env: DotEnv) {
  return env.host.state.find("dotTurns", { dotId: env.dotId }, { orderBy: "startedAt" });
}

/** DotRuntime 发的命令里带的窗口：dot.turn.record（一轮结束）和 dot.compact。 */
function sent(env: DotEnv, type: "dot.turn.record" | "dot.compact"): Record<string, unknown>[] {
  return env.host.processed.filter((p) => p.cmd.body.type === type).map((p) => p.cmd.body.payload as Record<string, unknown>);
}

function compactions(env: DotEnv) {
  return env.host.state.find("dotCompactions", { dotId: env.dotId }, { orderBy: "startedAt" });
}

describe("windowOfModel", () => {
  test("模型配置里的优先，否则解析出的模型的，都没有是 0", () => {
    expect(windowOfModel({ contextWindow: 9_000 }, { contextWindow: 64_000 })).toBe(9_000);
    expect(windowOfModel({ contextWindow: null }, { contextWindow: 64_000 })).toBe(64_000);
    expect(windowOfModel({ contextWindow: null }, {})).toBe(0);
    expect(windowOfModel({ contextWindow: null }, null)).toBe(0);
    expect(windowOfModel({ contextWindow: null }, { contextWindow: 0 })).toBe(0);
  });

  test("compactionTriggerOf 遇到不是正数的窗口也按 0 算，不会是 NaN", () => {
    const usage = { warnFraction: 0.8, warnAbsoluteTokens: 1234 } as Parameters<typeof compactionTriggerOf>[0];
    expect(compactionTriggerOf(usage, undefined as unknown as number)).toBe(1234);
    expect(compactionTriggerOf(usage, Number.NaN)).toBe(1234);
  });
});

describe("DotRuntime 的窗口和触发点与 HTTP 层一样", () => {
  test("解析出的模型没写窗口：两边都是 0，触发点 warnAbsoluteTokens；没到不压缩、带工具的一轮照常做完，到了才压缩", async () => {
    const { env, faux, httpWindow } = await setup(undefined);
    expect(httpWindow).toBe(0);

    // 触发点远在读数之上：一轮里调了工具也照常做完，不发起压缩
    env.host.setSettings((s) => ({ ...s, usage: { ...s.usage, warnAbsoluteTokens: 1_000_000 } }));
    faux.setResponses([fauxAssistantMessage([fauxToolCall("agent_list", {})], { stopReason: "toolUse" }), fauxAssistantMessage("做完了")]);
    env.send("在吗");
    await env.idle();
    expect(faux.getPendingResponseCount()).toBe(0);
    expect(compactions(env)).toEqual([]);
    const first = turns(env).filter((t) => t.purpose === "batch");
    expect(first).toHaveLength(1);
    expect(first[0]).toMatchObject({ modelRequests: 2, toolCalls: 1 });
    expect(sent(env, "dot.turn.record").filter((p) => p.phase === "end")).toEqual([expect.objectContaining({ contextWindow: null })]);
    const reading = env.host.state.get("dotSessions", env.sessionId())!.lastContextTokens ?? 0;
    expect(reading).toBeGreaterThan(0);

    // HTTP 层给的触发点放到下一轮读数以下：DotRuntime 在这一轮结束时按同一个数发起压缩
    env.host.setSettings((s) => ({ ...s, usage: { ...s.usage, warnAbsoluteTokens: reading + 1 } }));
    const trigger = compactionTriggerOf(env.host.store.settings().usage, httpWindow);
    expect(trigger).toBe(reading + 1);
    faux.setResponses([fauxAssistantMessage("第二轮"), fauxAssistantMessage("没有要存的"), fauxAssistantMessage("## Goal\n回答问题")]);
    env.send("长".repeat(2000));
    await env.idle();
    const [c] = compactions(env);
    expect(c).toMatchObject({ trigger: "threshold" });
    const [req] = sent(env, "dot.compact");
    expect(req).toMatchObject({ trigger: "threshold", contextWindow: null });
    expect(req!.tokensEstimate as number).toBeGreaterThanOrEqual(trigger);
  });

  test("解析出的模型有窗口：DotRuntime 记的窗口就是 HTTP 层的", async () => {
    const { env, faux, httpWindow } = await setup(50_000);
    expect(httpWindow).toBe(50_000);
    faux.setResponses([fauxAssistantMessage("好")]);
    env.send("在吗");
    await env.idle();
    expect(turns(env).filter((x) => x.purpose === "batch")).toHaveLength(1);
    expect(sent(env, "dot.turn.record").filter((p) => p.phase === "end")).toEqual([expect.objectContaining({ contextWindow: httpWindow })]);
  });
});
