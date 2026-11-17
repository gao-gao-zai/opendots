// SPDX-License-Identifier: GPL-3.0-or-later
// 模型接口代理（审查补的用例）：密钥里有放不进请求头的字符时回明确的错误，不留下坏的在途请求，
// 之后作废令牌、停止代理都不出错；一个作废监听出错不影响作废。上游是 127.0.0.1 上的假服务，不出门。
import { createServer, request, type IncomingHttpHeaders, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { AgentRuntime, CLAUDE_RUNTIME_ID, DEEPSEEK_HARNESS_RUNTIME_ID } from "@opendots/contracts";
import { ModelApiProxy } from "./server.ts";
import { ProxyTokens, type ProxyBinding } from "./tokens.ts";
import type { ModelUsage } from "./usage.ts";

const DEEPSEEK_KEY = "sk-real-deepseek-0001";
const ANTHROPIC_KEY = "sk-ant-real-0002";
const NOW = "2026-11-18T00:00:00.000Z";

interface Seen {
  method: string;
  url: string;
  headers: IncomingHttpHeaders;
  body: Buffer;
  closedEarly: boolean;
}

function runtime(id: string, kind: "claude" | "acp", upstreamUrl: string, secretName: string, extra: Partial<AgentRuntime["modelApi"] & object> = {}): AgentRuntime {
  return AgentRuntime.parse({
    id,
    kind,
    name: id,
    source: "builtin",
    enabled: true,
    accountId: `acc:${id}`,
    modelApi: { upstreamUrl, secretName, useProxy: true, ...extra },
    status: { state: "ready" },
    createdAt: NOW,
    updatedAt: NOW,
  });
}

function listen(server: Server): Promise<number> {
  return new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve((server.address() as AddressInfo).port)));
}

function closeServer(server: Server): Promise<void> {
  return new Promise((resolve) => {
    server.close(() => resolve());
    server.closeAllConnections();
  });
}

interface Reply {
  status: number;
  headers: IncomingHttpHeaders;
  body: Buffer;
}

let upstream: Server;
let upPort: number;
let seen: Seen[];
let handler: (req: IncomingMessage, res: ServerResponse, body: Buffer) => void;
let tokens: ProxyTokens;
let proxy: ModelApiProxy;
let runtimes: Map<string, AgentRuntime>;
let secrets: Map<string, string>;
let logs: unknown[];
let authErrors: { runtimeId: string; status: number }[];
let usages: { binding: ProxyBinding; usage: ModelUsage }[];

function send(path: string, opts: { method?: string; headers?: Record<string, string>; body?: string | Buffer; host?: string } = {}): Promise<Reply> {
  return new Promise((resolve, reject) => {
    const req = request({
      host: "127.0.0.1",
      port: proxy.port,
      method: opts.method ?? "POST",
      path,
      headers: { host: opts.host ?? `127.0.0.1:${proxy.port}`, ...opts.headers },
    });
    req.on("response", (res) => {
      const chunks: Buffer[] = [];
      res.on("data", (c: Buffer) => chunks.push(c));
      res.on("end", () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body: Buffer.concat(chunks) }));
      res.on("error", reject);
    });
    req.on("error", reject);
    req.end(opts.body);
  });
}

const CLAUDE_PATH = `/p/${CLAUDE_RUNTIME_ID}`;

beforeEach(async () => {
  seen = [];
  handler = (_req, res) => {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ ok: true }));
  };
  upstream = createServer((req, res) => {
    const chunks: Buffer[] = [];
    const s: Seen = { method: req.method ?? "", url: req.url ?? "", headers: req.headers, body: Buffer.alloc(0), closedEarly: false };
    seen.push(s);
    res.on("close", () => {
      if (!res.writableFinished) s.closedEarly = true;
    });
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      s.body = Buffer.concat(chunks);
      handler(req, res, s.body);
    });
  });
  upPort = await listen(upstream);
  runtimes = new Map([
    [CLAUDE_RUNTIME_ID, runtime(CLAUDE_RUNTIME_ID, "claude", `http://127.0.0.1:${upPort}`, "anthropic")],
    [DEEPSEEK_HARNESS_RUNTIME_ID, runtime(DEEPSEEK_HARNESS_RUNTIME_ID, "acp", `http://127.0.0.1:${upPort}/anthropic/`, "deepseek", { extraPaths: ["/v1/files"] })],
  ]);
  secrets = new Map([
    ["anthropic", ANTHROPIC_KEY],
    ["deepseek", DEEPSEEK_KEY],
  ]);
  logs = [];
  authErrors = [];
  usages = [];
  tokens = new ProxyTokens();
  const log = (msg: string, meta?: Record<string, unknown>) => logs.push({ msg, meta });
  proxy = new ModelApiProxy({
    tokens,
    runtime: (id) => runtimes.get(id) ?? null,
    secret: (name) => secrets.get(name) ?? null,
    onUpstreamAuthError: (runtimeId, status) => authErrors.push({ runtimeId, status }),
    onUsage: (binding, usage) => usages.push({ binding, usage }),
    logger: { warn: log, info: log },
  });
  await proxy.start();
});

afterEach(async () => {
  await proxy.stop().catch(() => {});
  await closeServer(upstream);
});

describe("密钥不合法时不毒化令牌作废（审查）", () => {
  it("密钥末尾多了换行：回 500，之后作废令牌不抛错", async () => {
    secrets.set("anthropic", "sk-ant-real-0002\n");
    const tok = tokens.issue("a1", 1, CLAUDE_RUNTIME_ID);
    const r = await send(`${CLAUDE_PATH}/v1/messages`, { headers: { "x-api-key": tok, "content-type": "application/json" }, body: "{}" });
    expect(r.status).toBe(500);
    expect(() => tokens.revokeAgent("a1")).not.toThrow();
  });

  it("密钥里有零宽空格：回 500，之后停止代理照常", async () => {
    secrets.set("anthropic", "sk-ant​-real");
    const tok = tokens.issue("a2", 1, CLAUDE_RUNTIME_ID);
    const r = await send(`${CLAUDE_PATH}/v1/messages`, { headers: { authorization: `Bearer ${tok}` }, body: "{}" });
    expect(r.status).toBe(500);
    await expect(proxy.stop()).resolves.toBeUndefined();
  });

  it("回的错误写明原因，不带密钥；上游没收到请求", async () => {
    secrets.set("anthropic", "sk-ant-bad\r\nX-Injected: 1");
    const tok = tokens.issue("a3", 1, CLAUDE_RUNTIME_ID);
    const r = await send(`${CLAUDE_PATH}/v1/messages`, { headers: { "x-api-key": tok }, body: "{}" });
    expect(r.status).toBe(500);
    const text = r.body.toString("utf8");
    expect(text).toContain("不能放进请求头的字符");
    expect(text).not.toContain("sk-ant-bad");
    expect(seen).toEqual([]);
  });

  it("一个作废监听出错：令牌照样作废，别的监听照样收到", () => {
    const got: string[] = [];
    tokens.onRevoke(() => {
      throw new Error("坏监听");
    });
    tokens.onRevoke((h) => got.push(h));
    const tok = tokens.issue("a4", 1, CLAUDE_RUNTIME_ID);
    expect(() => tokens.revokeAgent("a4")).not.toThrow();
    expect(tokens.lookup(tok)).toBeNull();
    expect(got).toHaveLength(1);
  });
});
