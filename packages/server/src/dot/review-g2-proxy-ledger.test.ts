// SPDX-License-Identifier: GPL-3.0-or-later
// 外部大脑的 Dot 经模型接口代理的花费（m5-spec 2.15、4.11、6.2 末条）：dotProxyLedger 把运行时的 DotProxyLedger 接到代理上。
// G2 场景 128 发现：ExternalDotsService 一直没有接上它（注释还写着"C 块还没合并时不给"），Claude Dot 经代理的每一轮 costUsd 都是 null、
// 不计入上限，查上限时也加不上这一轮还没记下的钱，暂停时不作废令牌。
import { describe, expect, it } from "vitest";
import type { ModelApiProxy } from "../proxy/server.ts";
import { ProxyTokens } from "../proxy/tokens.ts";
import { dotProxyLedger } from "./external.ts";

type Usage = ReturnType<ModelApiProxy["dotSessionUsage"]>;

function fakeProxy(usage: Record<string, Usage>) {
  const calls: string[] = [];
  const proxy = {
    dotSessionUsage: (dotId: string, sid: string) => usage[`${dotId}/${sid}`] ?? null,
    unrecordedDotCost: (dotId: string, sid: string) => (usage[`${dotId}/${sid}`]?.costUsd ?? 0) / 2,
    markDotSessionRecorded: (dotId: string, sid: string) => void calls.push(`mark ${dotId}/${sid}`),
    forgetDotSession: (dotId: string, sid: string) => void calls.push(`forget ${dotId}/${sid}`),
  } as unknown as ModelApiProxy;
  return { proxy, calls };
}

const usage = (costUsd: number | null): NonNullable<Usage> =>
  ({ requests: 1, inputTokens: 100, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, cacheWrite1hTokens: 0, model: "m", costUsd, unpricedRequests: 0, priceRef: null }) as NonNullable<Usage>;

describe("dotProxyLedger", () => {
  it("花费按 Dot 会话从代理读；没有记录、一次都没定价的为 null；还没记下的、记下了、忘掉都转给代理", () => {
    const { proxy, calls } = fakeProxy({ "dot_a/dss_1": usage(0.4), "dot_a/dss_2": usage(null) });
    const ledger = dotProxyLedger({ modelProxy: proxy, proxyTokens: new ProxyTokens() });
    expect(ledger.sessionCostUsd("dot_a", "dss_1")).toBe(0.4);
    expect(ledger.sessionCostUsd("dot_a", "dss_2")).toBeNull();
    expect(ledger.sessionCostUsd("dot_a", "dss_9")).toBeNull();
    expect(ledger.unrecordedCost("dot_a", "dss_1")).toBe(0.2);
    ledger.markRecorded("dot_a", "dss_1");
    ledger.forgetSession("dot_a", "dss_1");
    expect(calls).toEqual(["mark dot_a/dss_1", "forget dot_a/dss_1"]);
  });

  it("revokeSession 作废这个 Dot 会话的代理令牌，别的会话、Agent 的不动", () => {
    const tokens = new ProxyTokens();
    const { proxy } = fakeProxy({});
    const ledger = dotProxyLedger({ modelProxy: proxy, proxyTokens: tokens });
    const t1 = tokens.issueFor({ owner: "dot", dotId: "dot_a", dotSessionId: "dss_1", generation: 2, runtimeId: "rt:claude" });
    const other = tokens.issueFor({ owner: "dot", dotId: "dot_a", dotSessionId: "dss_2", generation: 1, runtimeId: "rt:claude" });
    const agent = tokens.issue("agt_1", 1, "rt:claude");
    expect(tokens.lookup(t1)).not.toBeNull();
    ledger.revokeSession("dot_a", "dss_1");
    expect(tokens.lookup(t1)).toBeNull();
    expect(tokens.lookup(other)).not.toBeNull();
    expect(tokens.lookup(agent)).not.toBeNull();
  });
});
