// SPDX-License-Identifier: GPL-3.0-or-later
// 对抗审查（A 块）：接替的一次性摘要被花费上限挡住（m5-spec 2.12"压缩中途到了花费上限，不算压缩失败"）。
import { describe, expect, test } from "vitest";
import { FakeBrainDriver } from "../testing/fake-brain.ts";
import type { DotProxyLedger } from "./runtime.ts";
import { endTurn, setup, startTurn } from "./review-a-harness.ts";

describe("review-a：接替的摘要中途到了花费上限", () => {
  test("摘要被代理按上限挡住：Dot 暂停、接替停在 summarizing，恢复后接着生成摘要；不能用平台说明顶替摘要直接换会话", async () => {
    let unrecorded = 0;
    const proxy: DotProxyLedger = {
      sessionCostUsd: () => 0,
      unrecordedCost: () => unrecorded,
      markRecorded: () => undefined,
      revokeSession: () => undefined,
      forgetSession: () => undefined,
    };
    const driver = new FakeBrainDriver("codex");
    driver.result = { costSource: "proxy_estimate" };
    const env = await setup({ driver, deps: { proxy }, settings: { runaway: { dailyCostUsd: 2 } } });
    env.send("我想把首页改成深色");
    await env.settle();
    await startTurn(env);
    await endTurn(env);
    const s = env.driver.session;
    s.summarize = async () => {
      // 摘要请求经代理：这时到了日上限，代理拒绝，驱动报错。
      unrecorded = 5;
      throw new Error("代理：到了花费上限");
    };
    const oldSession = env.session().id;
    const out = env.host.run("user", { type: "dot.update", payload: { dotId: env.dotId, brain: { ...env.host.store.get("dots", env.dotId)!.brain, effort: "high" } } } as never);
    const id = (out.result as { compactionId: string }).compactionId;
    const run = env.rt.compact(id);
    await env.settle();
    await startTurn(env); // 存记忆那一轮
    await endTurn(env);
    await run;
    await env.settle();
    const c = env.host.store.get("dotCompactions", id)!;
    const dot = env.host.store.get("dots", env.dotId)!;
    expect({ dotStatus: dot.status, compaction: c.status, summary: c.summary, currentSessionIsOld: dot.currentSessionId === oldSession }).toEqual({
      dotStatus: "paused",
      compaction: "summarizing",
      summary: null,
      currentSessionIsOld: true,
    });
  });
});
