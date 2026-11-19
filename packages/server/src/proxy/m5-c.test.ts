// SPDX-License-Identifier: GPL-3.0-or-later
// 里程碑 5 C 块的代理（m5-spec 4.11、6.1、6.2、6.5、6.8）：按 owner 发令牌和作废（issueFor、revokeOwner、revokeDot），
// 读模型名和 1 小时缓存写入，按单价算钱（条目的单价、目录、去日期后缀、单价未知），按 owner 记账，
// 到上限的挡板（只挡 POST /v1/messages，402、billing_error、opendots_budget_cap: 前缀、x-should-retry: false，不转发）。
// 上游是 127.0.0.1 上的假服务，不出门。
import { createServer, request, type IncomingHttpHeaders, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { AgentRuntime, CLAUDE_RUNTIME_ID, type ModelPrice } from "@opendots/contracts";
import { cacheWrite1hPerM, choosePrice, costOf, priceForModelRef, type ModelCatalog } from "./pricing.ts";
import { BUDGET_CAP_PREFIX, ModelApiProxy, budgetCapRejection, tokensOf, type ProxyUsageEvent } from "./server.ts";
import { ProxyTokens, ownerKey, type ProxyOwnerBinding } from "./tokens.ts";
import { UsageReader, contextEditsOf } from "./usage.ts";

const NOW = "2026-11-18T00:00:00.000Z";
const PRICE: ModelPrice = { inputPerM: 3, outputPerM: 15, cacheReadPerM: 0.3, cacheWritePerM: 3.75 };

function runtime(over: Record<string, unknown> = {}, modelApi: Record<string, unknown> = {}): AgentRuntime {
  return AgentRuntime.parse({
    id: CLAUDE_RUNTIME_ID,
    kind: "claude",
    name: "claude",
    source: "builtin",
    enabled: true,
    accountId: "acc:claude",
    modelApi: { upstreamUrl: "https://api.anthropic.com", secretName: "anthropic", useProxy: true, ...modelApi },
    status: { state: "ready" },
    createdAt: NOW,
    updatedAt: NOW,
    ...over,
  });
}

let seq = 0;
const bytes = () => {
  seq++;
  return new Uint8Array(32).fill(seq % 256);
};

describe("ProxyTokens 按 owner（m5-spec 4.11）", () => {
  const dot = (dotSessionId: string, generation = 1, dotId = "dot_1"): ProxyOwnerBinding => ({ owner: "dot", dotId, dotSessionId, generation, runtimeId: CLAUDE_RUNTIME_ID });

  it("issueFor：同一个 owner、同一代、同一个条目返回同一个；新的一代作废旧的；lookup 返回 owner 的绑定", () => {
    const t = new ProxyTokens({ randomBytes: bytes });
    const a1 = t.issueFor(dot("dss_1"));
    expect(t.issueFor(dot("dss_1"))).toBe(a1);
    expect(t.lookup(a1)).toMatchObject({ owner: "dot", dotId: "dot_1", dotSessionId: "dss_1", generation: 1, runtimeId: CLAUDE_RUNTIME_ID });
    const a2 = t.issueFor(dot("dss_1", 2));
    expect(t.lookup(a1)).toBeNull();
    expect(t.lookup(a2)).toMatchObject({ owner: "dot", generation: 2 });
    // 别的会话、Agent 的令牌互不影响。
    const b = t.issueFor(dot("dss_2"));
    const g = t.issue("agt_1", 1, CLAUDE_RUNTIME_ID);
    expect(t.lookup(g)).toMatchObject({ owner: "agent", agentId: "agt_1", generation: 1 });
    expect(t.lookup(a2)).not.toBeNull();
    expect(t.lookup(b)).not.toBeNull();
    expect(t.size).toBe(3);
    // 旧的一代来要：不作废新的（代数比它大的不动），另发一个。
    const old = t.issueFor(dot("dss_1", 1));
    expect(t.lookup(a2)).not.toBeNull();
    expect(t.lookup(old)).not.toBeNull();
  });

  it("revokeOwner 只作废这个 Dot 会话的；revokeDot 作废这个 Dot 所有会话的；Agent 的不动", () => {
    const t = new ProxyTokens({ randomBytes: bytes });
    const s1 = t.issueFor(dot("dss_1"));
    const s2 = t.issueFor(dot("dss_2"));
    const other = t.issueFor(dot("dss_9", 1, "dot_2"));
    const g = t.issue("agt_1", 1, CLAUDE_RUNTIME_ID);
    const revoked: string[] = [];
    t.onRevoke((h) => revoked.push(h));
    // dotId 对不上的不算同一个 owner。
    t.revokeOwner({ owner: "dot", dotId: "dot_2", dotSessionId: "dss_1" });
    expect(t.lookup(s1)).not.toBeNull();
    t.revokeOwner({ owner: "dot", dotId: "dot_1", dotSessionId: "dss_1" });
    expect(t.lookup(s1)).toBeNull();
    expect(t.lookup(s2)).not.toBeNull();
    t.revokeDot("dot_1");
    expect(t.lookup(s2)).toBeNull();
    expect(t.lookup(other)).not.toBeNull();
    expect(t.lookup(g)).not.toBeNull();
    t.revokeOwner({ owner: "agent", agentId: "agt_1" });
    expect(t.lookup(g)).toBeNull();
    expect(revoked).toHaveLength(3);
    // 作废了的仍留给脱敏用。
    expect(t.values()).toEqual(expect.arrayContaining([s1, s2, g]));
  });

  it("ownerKey：Agent 按编号，Dot 按会话", () => {
    expect(ownerKey({ owner: "agent", agentId: "agt_1" })).toBe("agent:agt_1");
    expect(ownerKey({ owner: "dot", dotId: "dot_1", dotSessionId: "dss_1" })).toBe("dot:dss_1");
  });
});

describe("单价（m5-spec 6.1、6.8）", () => {
  const catalog: ModelCatalog = {
    get: (p, id) => list.find((m) => m.provider === p && m.id === id) ?? null,
    all: () => list,
  };
  const list = [
    { id: "claude-opus-5-5", provider: "anthropic", cost: { input: 4, output: 20, cacheRead: 0.2, cacheWrite: 5 } },
    { id: "deepseek-v4-pro", provider: "deepseek", cost: { input: 0.5, output: 2, cacheRead: 0.05, cacheWrite: 0 } },
    { id: "shared", provider: "a", cost: { input: 1, output: 1 } },
    { id: "shared", provider: "b", cost: { input: 2, output: 2 } },
    { id: "free-ish", provider: "c" },
  ];

  it("条目填了单价的优先（priceRef 是条目编号）；否则按供应商查目录，去掉日期后缀再查", () => {
    expect(choosePrice(runtime({ price: PRICE }), "claude-opus-5-5", catalog)).toEqual({ price: PRICE, ref: CLAUDE_RUNTIME_ID });
    expect(choosePrice(runtime(), "claude-opus-5-5-20261101", catalog)).toEqual({
      price: { inputPerM: 4, outputPerM: 20, cacheReadPerM: 0.2, cacheWritePerM: 5 },
      ref: "catalog:anthropic/claude-opus-5-5",
    });
    // ACP 条目按上游地址猜供应商。
    const dsh = runtime({ kind: "acp", id: "rt:acp:deepseek-harness", name: "dsh" }, { upstreamUrl: "https://api.deepseek.com/anthropic" });
    expect(choosePrice(dsh, "deepseek-v4-pro", catalog)?.ref).toBe("catalog:deepseek/deepseek-v4-pro");
  });

  it("查不到：没有模型名、目录里没有、同名不止一个、目录里没给单价的都是 null（单价未知）", () => {
    expect(choosePrice(runtime(), null, catalog)).toBeNull();
    expect(choosePrice(runtime(), "mystery-1", catalog)).toBeNull();
    expect(choosePrice(runtime(), "shared", catalog)).toBeNull();
    expect(choosePrice(runtime(), "free-ish", catalog)).toBeNull();
    expect(choosePrice(runtime(), "claude-opus-5-5", null)).toBeNull();
    // 别的供应商下唯一的同名模型：用它。
    expect(choosePrice(runtime(), "deepseek-v4-pro", catalog)?.ref).toBe("catalog:deepseek/deepseek-v4-pro");
  });

  it("API 大脑的模型：设置里填了单价的用它，否则查目录", () => {
    expect(priceForModelRef({ provider: "anthropic", modelId: "x" }, PRICE, catalog)).toEqual({ price: PRICE, ref: "provider:anthropic" });
    expect(priceForModelRef({ provider: "anthropic", modelId: "claude-opus-5-5" }, null, catalog)?.ref).toBe("catalog:anthropic/claude-opus-5-5");
    expect(priceForModelRef({ provider: "anthropic", modelId: "nope" }, null, catalog)).toBeNull();
  });

  it("1 小时缓存写入没填单价时按输入单价的 2 倍；按百万 token 算钱", () => {
    expect(cacheWrite1hPerM(PRICE)).toBe(6);
    expect(cacheWrite1hPerM({ ...PRICE, cacheWrite1hPerM: 7 })).toBe(7);
    const t = { inputTokens: 1_000_000, outputTokens: 100_000, cacheReadTokens: 2_000_000, cacheWriteTokens: 400_000, cacheWrite1hTokens: 500_000 };
    expect(costOf(t, PRICE)).toBeCloseTo(3 + 1.5 + 0.6 + 1.5 + 3, 10);
  });

  it("tokensOf：cache_creation 含 1 小时的部分，5 分钟的是剩下的；1 小时的不超过总的", () => {
    expect(tokensOf({ inputTokens: 1, outputTokens: 2, cacheCreationInputTokens: 100, cacheReadInputTokens: 3, cacheCreation1hInputTokens: 60, model: null })).toEqual({
      inputTokens: 1,
      outputTokens: 2,
      cacheReadTokens: 3,
      cacheWriteTokens: 40,
      cacheWrite1hTokens: 60,
    });
    expect(tokensOf({ inputTokens: 0, outputTokens: 0, cacheCreationInputTokens: 10, cacheReadInputTokens: 0, cacheCreation1hInputTokens: 99, model: null })).toMatchObject({
      cacheWriteTokens: 0,
      cacheWrite1hTokens: 10,
    });
  });
});

describe("读用量：模型名和 1 小时缓存写入（m5-spec 6.2）", () => {
  it("SSE：模型名来自 message_start，1 小时的部分来自 cache_creation；message_delta 只更新累计值", () => {
    const r = new UsageReader("text/event-stream");
    const start = { type: "message_start", message: { model: "claude-opus-5-5", usage: { input_tokens: 10, output_tokens: 1, cache_creation_input_tokens: 500, cache_read_input_tokens: 7, cache_creation: { ephemeral_1h_input_tokens: 300 } } } };
    r.feed(Buffer.from(`event: message_start\ndata: ${JSON.stringify(start)}\n\n`));
    r.feed(Buffer.from(`event: message_delta\ndata: ${JSON.stringify({ type: "message_delta", usage: { output_tokens: 42 } })}\n\n`));
    expect(r.end()).toEqual({ inputTokens: 10, outputTokens: 42, cacheCreationInputTokens: 500, cacheReadInputTokens: 7, cacheCreation1hInputTokens: 300, model: "claude-opus-5-5" });
  });

  it("JSON：顶层的 model；1 小时的比总的多时按总的封顶；没给为 0、null", () => {
    const r = new UsageReader("application/json");
    r.feed(Buffer.from(JSON.stringify({ model: "  m-1  ", usage: { input_tokens: 1, output_tokens: 2, cache_creation_input_tokens: 5, cache_creation: { ephemeral_1h_input_tokens: 9 } } })));
    expect(r.end()).toMatchObject({ model: "m-1", cacheCreationInputTokens: 5, cacheCreation1hInputTokens: 5 });
    const plain = new UsageReader("application/json");
    plain.feed(Buffer.from(JSON.stringify({ usage: { input_tokens: 1, output_tokens: 2 } })));
    expect(plain.end()).toMatchObject({ model: null, cacheCreation1hInputTokens: 0 });
  });

  it("请求体里的上下文编辑种类（clear_thinking 以外的记警告）", () => {
    expect(contextEditsOf(Buffer.from(JSON.stringify({ context_management: { edits: [{ type: "clear_thinking_20251015" }, { type: "clear_tool_uses_20250919" }] } })))).toEqual([
      "clear_thinking_20251015",
      "clear_tool_uses_20250919",
    ]);
    expect(contextEditsOf(Buffer.from("not json"))).toEqual([]);
  });
});

// ---------- 代理：按 owner 记账、挡板 ----------

interface Reply {
  status: number;
  headers: IncomingHttpHeaders;
  body: Buffer;
}

let upstream: Server;
let upPort: number;
let seen: { method: string; url: string }[];
let tokens: ProxyTokens;
let proxy: ModelApiProxy;
let rt: AgentRuntime;
let events: ProxyUsageEvent[];
let warnings: string[];
let agentUsages: unknown[];
let reply: (res: ServerResponse) => void;

function listen(server: Server): Promise<number> {
  return new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve((server.address() as AddressInfo).port)));
}

function send(path: string, token: string, opts: { method?: string; body?: string } = {}): Promise<Reply> {
  return new Promise((resolve, reject) => {
    const req = request({ host: "127.0.0.1", port: proxy.port, method: opts.method ?? "POST", path: `/p/${CLAUDE_RUNTIME_ID}${path}`, headers: { host: `127.0.0.1:${proxy.port}`, "x-api-key": token } });
    req.on("response", (res) => {
      const chunks: Buffer[] = [];
      res.on("data", (c: Buffer) => chunks.push(c));
      res.on("end", () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body: Buffer.concat(chunks) }));
      res.on("error", reject);
    });
    req.on("error", reject);
    req.end(opts.method === "GET" ? undefined : (opts.body ?? "{}"));
  });
}

const json = (usage: Record<string, unknown>, model = "claude-opus-5-5") => (res: ServerResponse) => {
  res.writeHead(200, { "content-type": "application/json" });
  res.end(JSON.stringify({ model, usage }));
};

beforeEach(async () => {
  seen = [];
  events = [];
  warnings = [];
  agentUsages = [];
  reply = json({ input_tokens: 1_000_000, output_tokens: 0 });
  upstream = createServer((req, res) => {
    seen.push({ method: req.method ?? "", url: req.url ?? "" });
    req.resume();
    req.on("end", () => reply(res));
  });
  upPort = await listen(upstream);
  rt = runtime({ price: PRICE }, { upstreamUrl: `http://127.0.0.1:${upPort}` });
  tokens = new ProxyTokens();
  proxy = new ModelApiProxy({
    tokens,
    runtime: (id) => (id === rt.id ? rt : null),
    secret: () => "sk-real",
    onUsage: (b, u) => agentUsages.push({ b, u }),
    logger: { warn: (msg) => warnings.push(msg), info: () => {} },
  });
  proxy.onUsageEvent((e) => events.push(e));
  await proxy.start();
});

afterEach(async () => {
  await proxy.stop();
  await new Promise<void>((resolve) => {
    upstream.close(() => resolve());
    upstream.closeAllConnections();
  });
});

describe("代理按 owner 记账（m5-spec 6.2）", () => {
  it("Dot 会话的用量按会话累计、按条目的单价算钱；记进 Dot 轮次之后只把之后的算作没记的；Agent 的照旧报 onUsage", async () => {
    const dt = tokens.issueFor({ owner: "dot", dotId: "dot_1", dotSessionId: "dss_1", generation: 1, runtimeId: rt.id });
    expect((await send("/v1/messages", dt)).status).toBe(200);
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ binding: { owner: "dot", dotId: "dot_1", dotSessionId: "dss_1" }, costUsd: 3, priceRef: rt.id });
    expect(proxy.dotSessionUsage("dot_1", "dss_1")).toMatchObject({ requests: 1, inputTokens: 1_000_000, costUsd: 3, model: "claude-opus-5-5", unpricedRequests: 0 });
    expect(proxy.unrecordedDotCost("dot_1", "dss_1")).toBe(3);
    proxy.markDotSessionRecorded("dot_1", "dss_1");
    expect(proxy.unrecordedDotCost("dot_1", "dss_1")).toBe(0);
    await send("/v1/messages", dt);
    expect(proxy.unrecordedDotCost("dot_1", "dss_1")).toBe(3);
    expect(proxy.dotSessionUsage("dot_1", "dss_1")?.costUsd).toBe(6);
    // Dot 的不走 Agent 的 onUsage。
    expect(agentUsages).toHaveLength(0);
    const at = tokens.issue("agt_1", 1, rt.id);
    await send("/v1/messages", at);
    expect(agentUsages).toEqual([{ b: { owner: "agent", agentId: "agt_1", generation: 1, runtimeId: rt.id }, u: expect.objectContaining({ inputTokens: 1_000_000, model: "claude-opus-5-5" }) }]);
    expect(proxy.ownerUsage({ owner: "agent", agentId: "agt_1" })?.costUsd).toBe(3);
    proxy.forgetDotSession("dot_1", "dss_1");
    expect(proxy.dotSessionUsage("dot_1", "dss_1")).toBeNull();
  });

  it("单价未知的请求花费为 null，记下次数，不算进钱里", async () => {
    rt = runtime({}, { upstreamUrl: `http://127.0.0.1:${upPort}` });
    reply = json({ input_tokens: 10, output_tokens: 1 }, "mystery-model-1");
    const dt = tokens.issueFor({ owner: "dot", dotId: "dot_1", dotSessionId: "dss_1", generation: 1, runtimeId: rt.id });
    await send("/v1/messages", dt);
    expect(events[0]).toMatchObject({ costUsd: null, priceRef: null });
    expect(proxy.dotSessionUsage("dot_1", "dss_1")).toMatchObject({ costUsd: null, unpricedRequests: 1 });
    expect(proxy.unrecordedDotCost("dot_1", "dss_1")).toBe(0);
  });
});

describe("到上限的挡板（m5-spec 4.11、6.5，V29）", () => {
  it("挡住时：402、billing_error、消息以 opendots_budget_cap: 开头、x-should-retry: false，不转发；不挡的照常", async () => {
    let block = true;
    const gated: ProxyOwnerBinding[] = [];
    const off = proxy.addGate((b) => {
      gated.push(b);
      return b.owner === "dot" && block ? budgetCapRejection("今天的花费到了上限") : null;
    });
    const dt = tokens.issueFor({ owner: "dot", dotId: "dot_1", dotSessionId: "dss_1", generation: 1, runtimeId: rt.id });
    const r = await send("/v1/messages", dt);
    expect(r.status).toBe(402);
    expect(r.headers["x-should-retry"]).toBe("false");
    const body = JSON.parse(r.body.toString()) as { type: string; error: { type: string; message: string } };
    expect(body).toMatchObject({ type: "error", error: { type: "billing_error" } });
    expect(body.error.message.startsWith(BUDGET_CAP_PREFIX)).toBe(true);
    expect(seen).toHaveLength(0);
    // Agent 的令牌不受这个挡板影响。
    expect((await send("/v1/messages", tokens.issue("agt_1", 1, rt.id))).status).toBe(200);
    // 不花钱的接口不过挡板。
    gated.length = 0;
    expect((await send("/v1/messages/count_tokens", dt)).status).toBe(200);
    expect((await send("/v1/models", dt, { method: "GET" })).status).toBe(200);
    expect(gated).toHaveLength(0);
    block = false;
    expect((await send("/v1/messages", dt)).status).toBe(200);
    off();
    block = true;
    expect((await send("/v1/messages", dt)).status).toBe(200);
  });

  it("挡板出错当没挡（记警告），请求照常转发", async () => {
    proxy.addGate(() => {
      throw new Error("boom");
    });
    const dt = tokens.issueFor({ owner: "dot", dotId: "dot_1", dotSessionId: "dss_1", generation: 1, runtimeId: rt.id });
    expect((await send("/v1/messages", dt)).status).toBe(200);
    expect(warnings.some((w) => w.includes("挡板"))).toBe(true);
  });

  it("budgetCapRejection 的形状", () => {
    expect(budgetCapRejection("x")).toEqual({ status: 402, type: "billing_error", message: "opendots_budget_cap: x", headers: { "x-should-retry": "false" } });
  });
});
