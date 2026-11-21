// SPDX-License-Identifier: GPL-3.0-or-later
// review-c: 代理在客户端中途断开、令牌中途作废、上游中途出错时丢掉已经读到的用量（m5-spec 6.2、6.9）。
import { createServer, request, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, beforeEach, expect, it } from "vitest";
import { AgentRuntime, CLAUDE_RUNTIME_ID, type ModelPrice } from "@opendots/contracts";
import { ModelApiProxy, type ProxyUsageEvent } from "./server.ts";
import { ProxyTokens } from "./tokens.ts";

const NOW = "2026-11-18T00:00:00.000Z";
const PRICE: ModelPrice = { inputPerM: 3, outputPerM: 15, cacheReadPerM: 0.3, cacheWritePerM: 3.75 };
let upstream: Server;
let upPort = 0;
let proxy: ModelApiProxy;
let tokens: ProxyTokens;
let events: ProxyUsageEvent[];
let upRes: ServerResponse | null;
let rt: AgentRuntime;
let upStatus = 200;

const start = { type: "message_start", message: { model: "claude-opus-5-5", usage: { input_tokens: 1_000_000, output_tokens: 1, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 } } };

beforeEach(async () => {
  events = [];
  upRes = null;
  upStatus = 200;
  upstream = createServer((req, res) => {
    req.resume();
    req.on("end", () => {
      res.writeHead(upStatus, { "content-type": "text/event-stream" });
      res.write(`event: message_start\ndata: ${JSON.stringify(start)}\n\n`);
      upRes = res;
    });
  });
  await new Promise<void>((r) => upstream.listen(0, "127.0.0.1", () => r()));
  upPort = (upstream.address() as AddressInfo).port;
  rt = AgentRuntime.parse({
    id: CLAUDE_RUNTIME_ID, kind: "claude", name: "claude", source: "builtin", enabled: true, accountId: "acc:claude",
    modelApi: { upstreamUrl: `http://127.0.0.1:${upPort}`, secretName: "anthropic", useProxy: true },
    status: { state: "ready" }, createdAt: NOW, updatedAt: NOW, price: PRICE,
  });
  tokens = new ProxyTokens();
  proxy = new ModelApiProxy({ tokens, runtime: (id) => (id === rt.id ? rt : null), secret: () => "sk-real" });
  proxy.onUsageEvent((e) => events.push(e));
  await proxy.start();
});

afterEach(async () => {
  await proxy.stop();
  await new Promise<void>((r) => { upstream.close(() => r()); upstream.closeAllConnections(); });
});

function streamUntilStart(token: string, onStart: (abort: () => void) => void): Promise<void> {
  return new Promise((resolve) => {
    let fired = false;
    const req = request({ host: "127.0.0.1", port: proxy.port, method: "POST", path: `/p/${CLAUDE_RUNTIME_ID}/v1/messages`, headers: { host: `127.0.0.1:${proxy.port}`, "x-api-key": token } });
    req.on("response", (res) => {
      let buf = "";
      res.on("data", (c: Buffer) => {
        buf += c.toString();
        if (!fired && buf.includes("message_start")) { fired = true; onStart(() => req.destroy()); }
      });
      res.on("close", () => resolve());
      res.on("error", () => resolve());
    });
    req.on("error", () => resolve());
    req.end("{}");
  });
}

const settle = () => new Promise((r) => setTimeout(r, 200));

it("control: clean end records", async () => {
  const t = tokens.issue("agt_0", 1, rt.id);
  await streamUntilStart(t, () => { upRes?.end(`event: message_stop\ndata: {"type":"message_stop"}\n\n`); });
  await settle();
  expect(events.length).toBe(1);
});

it("client aborts after message_start", async () => {
  const t = tokens.issue("agt_1", 1, rt.id);
  await streamUntilStart(t, (abort) => abort());
  await settle();
  expect(events.length).toBe(1);
  expect(proxy.ownerUsage({ owner: "agent", agentId: "agt_1" })?.costUsd).toBeCloseTo(3, 3);
});

it("dot token revoked mid-stream", async () => {
  const t = tokens.issueFor({ owner: "dot", dotId: "dot_1", dotSessionId: "dss_1", generation: 1, runtimeId: rt.id });
  await streamUntilStart(t, () => tokens.revokeOwner({ owner: "dot", dotId: "dot_1", dotSessionId: "dss_1" }));
  await settle();
  expect(events.length).toBe(1);
});

it("upstream drops mid-stream", async () => {
  const t = tokens.issue("agt_2", 1, rt.id);
  await streamUntilStart(t, () => upRes?.socket?.destroy());
  await settle();
  expect(events.length).toBe(1);
});

// 下面几条是修好后补的核对：每个请求只记一次；300 及以上的不记。
it("revoked and then client aborts: still recorded once", async () => {
  const t = tokens.issue("agt_3", 1, rt.id);
  await streamUntilStart(t, (abort) => {
    tokens.revokeOwner({ owner: "agent", agentId: "agt_3" });
    abort();
    upRes?.socket?.destroy();
  });
  await settle();
  expect(events.length).toBe(1);
  expect(proxy.ownerUsage({ owner: "agent", agentId: "agt_3" })?.requests).toBe(1);
});

it("proxy stops mid-stream: recorded once", async () => {
  const t = tokens.issue("agt_4", 1, rt.id);
  await streamUntilStart(t, () => void proxy.stop());
  await settle();
  expect(events.length).toBe(1);
});

it("status >= 300 is not recorded even when the stream breaks", async () => {
  upStatus = 429;
  const t = tokens.issue("agt_5", 1, rt.id);
  await streamUntilStart(t, (abort) => abort());
  await settle();
  expect(events.length).toBe(0);
});
