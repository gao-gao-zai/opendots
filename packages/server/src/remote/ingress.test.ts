// SPDX-License-Identifier: GPL-3.0-or-later
// 转发（m7-spec 第 5 节）：服务器上的 Agent 经助手的转发端口连回本机的汇报 MCP。
// 助手是真的（createHelperRuntime：真的转发端口 + 进程管理），接在进程内的一对 PassThrough 上（不起 ssh）；
// 本机是正式的 MachineRegistry + IngressGateway + McpReportServer.handleIngress。"服务器上的 Agent"就是本测试进程，
// 直接连助手开在 127.0.0.1 上的转发端口（假远端和本机是同一台机器）。
//
// 5.5 的路径矩阵：转发上 /mcp 通；/p/...、/dot-mcp、/、/mcp/../p/、//mcp、绝对 URL 形式的目标、CONNECT、Upgrade: websocket 全拒；
// 本机令牌在转发上拒；远端令牌在本机监听上拒；别的机器的令牌拒。另有 Host、Origin（5.3）。
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import { connect } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { duplexPair, PassThrough } from "node:stream";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type { Command, CommandOutcome, Machine } from "@opendots/contracts";
import { createHelperRuntime, type Helper } from "@opendots/remote-helper";
import { McpReportServer } from "../mcp/report-server.ts";
import { fx } from "../store/fixtures.ts";
import type { Paths } from "../types.ts";
import type { Dialer, Transport } from "./connection.ts";
import { awaitHelperBanner } from "./mux.ts";
import { IngressGateway } from "./ingress.ts";
import { MachineRegistry } from "./registry.ts";

const isLinux = process.platform === "linux";
const INSTANCE = "0123456789abcdef0123456789abcdef";
const HV = "d".repeat(64);
const FP = `SHA256:${"A".repeat(43)}`;
const M1 = "mch_1";
const M2 = "mch_2";
const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));
async function until(cond: () => boolean, timeoutMs = 5000): Promise<void> {
  const end = Date.now() + timeoutMs;
  while (!cond()) {
    if (Date.now() > end) throw new Error("等太久");
    await sleep(5);
  }
}
const quietLog = { info: () => {}, warn: () => {}, error: () => {} };

let tmp: string;
const helpers: Helper[] = [];

/** 进程内的假传输，助手是 createHelperRuntime（真的转发端口）。 */
function dialer(): Dialer {
  return async () => {
    const up = new PassThrough();
    const down = new PassThrough();
    const nonce = randomBytes(16).toString("hex");
    const { helper } = createHelperRuntime({
      root: mkdtempSync(join(tmp, "root-")),
      instanceId: INSTANCE,
      nonce,
      input: up,
      output: down,
      log: () => {},
      facts: async () => ({ helperVersion: HV, bootId: "3f2b6a1e1d2c4e5f8a9b0c1d2e3f4a5b", identity: { machineIdHash: "a".repeat(64), uid: 1000 } }),
      heartbeat: null,
      process: { force: "pgroup", killWaitMs: 2000, lockTermWaitMs: 200 },
    });
    helper.mux.once("close", () => down.end());
    helpers.push(helper);
    const banner = await awaitHelperBanner(down, nonce, { timeoutMs: 5000 });
    if (banner.kind !== "found") throw new Error(`没找到握手行：${banner.kind}`);
    const exited = helper.done.then(() => {});
    const t: Transport = {
      input: banner.frames,
      output: up,
      exited,
      stderr: () => "",
      probe: null,
      helperVersion: HV,
      runnerHash: null,
      end: async (g) => {
        up.end();
        await Promise.race([exited, sleep(g)]);
      },
      kill: () => {
        helper.mux.close({ kind: "closed", message: "kill" });
        up.destroy();
      },
    };
    return t;
  };
}

interface Env {
  mcp: McpReportServer;
  localUrl: string;
  reg: MachineRegistry;
  commands: Command[];
  ingressCalls: number;
}

function machines(): Map<string, Machine> {
  const m = new Map<string, Machine>();
  for (const id of [M1, M2]) m.set(id, fx.machine({ id, name: id.replace("_", "-"), sshAlias: id, hostKeys: [FP] } as never));
  return m;
}

async function setup(opts: { ingress?: boolean } = {}): Promise<Env> {
  const commands: Command[] = [];
  const sink = {
    async submit(cmd: Command): Promise<CommandOutcome> {
      commands.push(cmd);
      return { status: "accepted", commandId: cmd.commandId, sequence: commands.length, result: null, duplicate: false };
    },
  };
  const paths = { dataDir: tmp, reportsDir: join(tmp, "reports") } as Paths;
  const mcp = new McpReportServer({ sink, clock: { now: () => "2026-11-29T01:02:03.000Z", nowMs: () => 0 }, paths });
  // 本机监听上挂着 /dot-mcp（m5-spec 2.5）：转发上不能到它
  mcp.mount("/dot-mcp", async (_req, res) => {
    res.writeHead(299);
    res.end("dot-mcp");
  });
  const { url: localUrl } = await mcp.start();
  const ms = machines();
  const store = {
    get: (c: string, id: string) => (c === "machines" ? (ms.get(id) ?? null) : null),
    find: (c: string, where: Record<string, unknown>) => (c === "machines" ? [...ms.values()].filter((x) => Object.entries(where).every(([k, v]) => (x as never)[k] === v)) : []),
    platformState: (k: string) => (k === "remote_instance" ? { instanceId: INSTANCE } : null),
  };
  const env: Env = { mcp, localUrl, reg: null as never, commands, ingressCalls: 0 };
  let n = 0;
  env.reg = new MachineRegistry({
    store: store as never,
    bus: {
      submit: async (cmd: Command) => {
        if (cmd.body.type === "machine.link" && cmd.body.payload.state === "ready") {
          const m = ms.get(cmd.body.payload.machineId)!;
          ms.set(m.id, { ...m, link: { state: "ready", reason: null, since: "2026-11-29T00:00:00.000Z" }, identity: m.identity ?? cmd.body.payload.observedIdentity });
        }
        return { status: "accepted" as const, commandId: cmd.commandId, sequence: 0, result: null, duplicate: false };
      },
    },
    clock: { now: () => new Date().toISOString(), nowMs: () => Date.now() },
    logger: quietLog,
    platform: "linux",
    hostEnv: {},
    knownHostsPath: "/nonexistent/opendots-test/known_hosts",
    pendingKeysPath: "/nonexistent/opendots-test/pending_known_hosts",
    tmpDir: "/nonexistent/opendots-test/tmp",
    payload: async () => ({ helper: Buffer.from("x"), runner: null }),
    sshProgram: () => "/usr/bin/false",
    dialer: dialer(),
    newId: () => `id${++n}`,
    tuning: { heartbeat: null, backoffMs: [60_000] },
    ...(opts.ingress === false
      ? {}
      : {
          ingress: (req: IncomingMessage, res: ServerResponse, c: { machineId: string; remotePort: number }) => {
            env.ingressCalls++;
            return mcp.handleIngress(req, res, c);
          },
        }),
  });
  return env;
}

async function connectMachine(env: Env, id: string): Promise<number> {
  const c = env.reg.connection(id);
  c.connect({ manual: true });
  await until(() => c.status === "ready");
  const port = env.reg.forwardPort(id);
  if (port === null) throw new Error("没有转发端口");
  return port;
}

interface RawResponse {
  status: number | null;
  head: string;
  body: string;
  /** 服务器那头关了连接。 */
  closed: boolean;
}

/** 在转发端口上发一段原样的 HTTP（"服务器上的 Agent"），收到对方关连接或超时为止。 */
function raw(port: number, text: string, timeoutMs = 3000): Promise<RawResponse> {
  return new Promise((resolve, reject) => {
    const s = connect({ host: "127.0.0.1", port });
    let buf = "";
    let done = false;
    const finish = (closed: boolean): void => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      s.destroy();
      const [head = "", body = ""] = buf.split("\r\n\r\n", 2);
      const m = /^HTTP\/1\.1 (\d{3})/.exec(head);
      resolve({ status: m ? Number(m[1]) : null, head, body, closed });
    };
    const timer = setTimeout(() => finish(false), timeoutMs);
    s.on("data", (b: Buffer) => (buf += b.toString("utf8")));
    s.on("end", () => finish(true));
    s.on("close", () => finish(true));
    s.on("error", (e) => (done ? undefined : buf === "" ? reject(e) : finish(true)));
    s.write(text);
  });
}

const INIT = JSON.stringify({ jsonrpc: "2.0", id: 0, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "raw", version: "1" } } });

function post(target: string, o: { host: string; token?: string; origin?: string; extra?: string; method?: string }): string {
  const lines = [
    `${o.method ?? "POST"} ${target} HTTP/1.1`,
    `Host: ${o.host}`,
    "Content-Type: application/json",
    "Accept: application/json, text/event-stream",
    "Connection: close",
    `Content-Length: ${Buffer.byteLength(INIT)}`,
  ];
  if (o.token !== undefined) lines.push(`Authorization: Bearer ${o.token}`);
  if (o.origin !== undefined) lines.push(`Origin: ${o.origin}`);
  if (o.extra !== undefined) lines.push(o.extra);
  return `${lines.join("\r\n")}\r\n\r\n${INIT}`;
}

const envs: Env[] = [];
beforeAll(() => {
  tmp = mkdtempSync(join(tmpdir(), "odr-r1-"));
});
afterEach(async () => {
  for (const e of envs.splice(0)) {
    e.reg.kill();
    await e.mcp.stop();
  }
  await Promise.all(helpers.splice(0).map((h) => h.done));
});
afterAll(() => {
  rmSync(tmp, { recursive: true, force: true });
});

async function env(opts: { ingress?: boolean } = {}): Promise<Env> {
  const e = await setup(opts);
  envs.push(e);
  return e;
}

describe.runIf(isLinux)("转发：路径矩阵（5.5）", () => {
  it("/mcp 和 /mcp?... 通，Host 用 127.0.0.1 或 localhost 加转发端口", async () => {
    const e = await env();
    const port = await connectMachine(e, M1);
    const token = e.mcp.issueToken("ag_r1", 1, M1);
    for (const [target, host] of [
      ["/mcp", `127.0.0.1:${port}`],
      ["/mcp", `localhost:${port}`],
      ["/mcp?x=1", `127.0.0.1:${port}`],
    ] as const) {
      const r = await raw(port, post(target, { host, token }));
      expect([target, host, r.status]).toEqual([target, host, 200]);
      expect(r.body).toContain('"serverInfo"');
    }
  });

  it("SDK 的客户端经转发调 submit_report：汇报记在这个 Agent 名下", async () => {
    const e = await env();
    const port = await connectMachine(e, M1);
    const url = e.mcp.urlFor({ kind: "remote", machineId: M1, remotePort: port });
    expect(url).toBe(`http://127.0.0.1:${port}/mcp`);
    const client = new Client({ name: "remote-agent", version: "1.0.0" });
    await client.connect(new StreamableHTTPClientTransport(new URL(url), { requestInit: { headers: { Authorization: `Bearer ${e.mcp.issueToken("ag_far", 2, M1)}` } } }));
    const r = await client.callTool({ name: "submit_report", arguments: { status: "done", summary: "在服务器上做完了" } });
    expect(r.isError).toBeFalsy();
    await client.close();
    const cmd = e.commands.find((c) => c.body.type === "agent.report.submit");
    expect(cmd?.body).toMatchObject({ payload: { agentId: "ag_far", generation: 2 } });
    expect(cmd?.commandId).toMatch(/^cmd:mcp:ag_far:2:/);
  });

  it("别的路径一律 404，汇报服务和挂载的 /dot-mcp 都碰不到", async () => {
    const e = await env();
    const port = await connectMachine(e, M1);
    const token = e.mcp.issueToken("ag_r1", 1, M1);
    const host = `127.0.0.1:${port}`;
    const targets = ["/p/rt_codex/v1/responses", "/p/", "/dot-mcp", "/", "/mcp/../p/", "//mcp", `http://127.0.0.1:${port}/mcp`, `http://${host}/p/x`, "/MCP", "/mcp/", "/mcpx", "/mcp#x", "*"];
    for (const target of targets) {
      const r = await raw(port, post(target, { host, token }));
      expect([target, r.status]).toEqual([target, 404]);
    }
    expect(e.ingressCalls).toBe(0);
    // 会话、汇报都没有发生
    expect(e.commands).toEqual([]);
  });

  it("CONNECT 不收：连接直接断，不回 2xx", async () => {
    const e = await env();
    const port = await connectMachine(e, M1);
    const token = e.mcp.issueToken("ag_r1", 1, M1);
    for (const target of [`127.0.0.1:${e.mcp.port}`, "/mcp"]) {
      const r = await raw(port, `CONNECT ${target} HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nAuthorization: Bearer ${token}\r\n\r\n`);
      expect(r.closed).toBe(true);
      expect(r.status === null || r.status >= 400).toBe(true);
    }
    expect(e.ingressCalls).toBe(0);
  });

  it("Upgrade: websocket 不升级，拒绝", async () => {
    const e = await env();
    const port = await connectMachine(e, M1);
    const token = e.mcp.issueToken("ag_r1", 1, M1);
    for (const target of ["/mcp", "/dot-mcp", "/p/x"]) {
      const r = await raw(
        port,
        `GET ${target} HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nAuthorization: Bearer ${token}\r\nConnection: Upgrade\r\nUpgrade: websocket\r\nSec-WebSocket-Version: 13\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n\r\n`,
      );
      expect([target, r.status]).toEqual([target, 404]);
      expect(r.head).not.toMatch(/^HTTP\/1\.1 101/);
    }
  });

  it("handleIngress 自己也拒 Upgrade 和不合格的目标（不靠 IngressGateway 先筛）", async () => {
    const e = await env();
    const got: number[] = [];
    const fake = (url: string, headers: Record<string, string>) => {
      const res = {
        headersSent: false,
        writeHead(status: number) {
          got.push(status);
          return res;
        },
        end() {},
      };
      return [{ url, headers, method: "GET" } as unknown as IncomingMessage, res as unknown as ServerResponse] as const;
    };
    await e.mcp.handleIngress(...fake("/mcp", { host: "127.0.0.1:40000", upgrade: "websocket" }), { machineId: M1, remotePort: 40000 });
    await e.mcp.handleIngress(...fake("/dot-mcp", { host: "127.0.0.1:40000" }), { machineId: M1, remotePort: 40000 });
    await e.mcp.handleIngress(...fake("//mcp", { host: "127.0.0.1:40000" }), { machineId: M1, remotePort: 40000 });
    expect(got).toEqual([400, 404, 404]);
  });

  it("令牌绑机器：本机令牌在转发上拒，别的机器的令牌拒，远端令牌在本机监听上拒", async () => {
    const e = await env();
    const p1 = await connectMachine(e, M1);
    const p2 = await connectMachine(e, M2);
    expect(p1).not.toBe(p2);
    const local = e.mcp.issueToken("ag_local", 1, null);
    const t1 = e.mcp.issueToken("ag_m1", 1, M1);
    const t2 = e.mcp.issueToken("ag_m2", 1, M2);
    const on = (port: number, token: string) => raw(port, post("/mcp", { host: `127.0.0.1:${port}`, token })).then((r) => r.status);
    expect(await on(p1, t1)).toBe(200);
    expect(await on(p2, t2)).toBe(200);
    // 本机令牌在转发上
    expect(await on(p1, local)).toBe(401);
    // 别的机器的令牌
    expect(await on(p1, t2)).toBe(401);
    expect(await on(p2, t1)).toBe(401);
    // 没令牌、乱写的令牌
    expect((await raw(p1, post("/mcp", { host: `127.0.0.1:${p1}` }))).status).toBe(401);
    expect(await on(p1, "nope")).toBe(401);

    // 本机监听：本机令牌通，远端令牌拒
    const localPost = (token: string) =>
      fetch(e.localUrl, { method: "POST", headers: { "content-type": "application/json", accept: "application/json, text/event-stream", authorization: `Bearer ${token}` }, body: INIT }).then((r) => r.status);
    expect(await localPost(local)).toBe(200);
    expect(await localPost(t1)).toBe(401);
    expect(await localPost(t2)).toBe(401);
  });

  it("Host 必须是这台机器的转发端口，带 Origin 的拒", async () => {
    const e = await env();
    const port = await connectMachine(e, M1);
    const token = e.mcp.issueToken("ag_r1", 1, M1);
    for (const host of [`127.0.0.1:${e.mcp.port}`, `localhost:${e.mcp.port}`, `127.0.0.1:${port + 1}`, "127.0.0.1", `[::1]:${port}`, `evil.example:${port}`, `127.0.0.1:${port}.evil.example`]) {
      expect([host, (await raw(port, post("/mcp", { host, token }))).status]).toEqual([host, 403]);
    }
    // 没有 Host：Node 按 HTTP/1.1 回 400
    const noHost = await raw(port, `POST /mcp HTTP/1.1\r\nAuthorization: Bearer ${token}\r\nContent-Length: 0\r\nConnection: close\r\n\r\n`);
    expect(noHost.status).toBe(400);
    const r = await raw(port, post("/mcp", { host: `127.0.0.1:${port}`, token, origin: "http://evil.example" }));
    expect(r.status).toBe(403);
  });

  it("同一代换了机器不认；新的一代作废旧代的远端令牌", async () => {
    const e = await env();
    const port = await connectMachine(e, M1);
    const old = e.mcp.issueToken("ag_gen", 1, M1);
    expect(e.mcp.issueToken("ag_gen", 1, M1)).toBe(old);
    expect(() => e.mcp.issueToken("ag_gen", 1, null)).toThrow(/服务器 mch_1/);
    expect(() => e.mcp.issueToken("ag_gen", 1, M2)).toThrow(/服务器 mch_1/);
    const fresh = e.mcp.issueToken("ag_gen", 2, M1);
    expect((await raw(port, post("/mcp", { host: `127.0.0.1:${port}`, token: old }))).status).toBe(401);
    expect((await raw(port, post("/mcp", { host: `127.0.0.1:${port}`, token: fresh }))).status).toBe(200);
    expect(() => e.mcp.issueToken("ag_x", 1, "")).toThrow(/机器编号/);
  });
});

describe.runIf(isLinux)("转发：连接和关闭", () => {
  it("没接汇报服务时，转发进来的连接直接断", async () => {
    const e = await env({ ingress: false });
    const port = await connectMachine(e, M1);
    const r = await raw(port, post("/mcp", { host: `127.0.0.1:${port}`, token: e.mcp.issueToken("ag_r1", 1, M1) }));
    expect(r).toMatchObject({ status: null, closed: true });
  });

  it("断开连接：助手先关转发端口，再连就被拒", async () => {
    const e = await env();
    const port = await connectMachine(e, M1);
    await e.reg.handlers()["machine.connect"]({ body: { payload: { machineId: M1, action: "disconnect" } } } as never, {} as never);
    await Promise.all(helpers.map((h) => h.done));
    expect(e.reg.forwardPort(M1)).toBeNull();
    await expect(raw(port, post("/mcp", { host: `127.0.0.1:${port}` }))).rejects.toMatchObject({ code: "ECONNREFUSED" });
  });

  it("urlFor：本机给本机监听的地址，远端给服务器上的转发端口", async () => {
    const e = await env();
    expect(e.mcp.urlFor({ kind: "local" })).toBe(e.localUrl);
    expect(e.mcp.urlFor({ kind: "remote", machineId: M1, remotePort: 40123 })).toBe("http://127.0.0.1:40123/mcp");
    expect(() => e.mcp.urlFor({ kind: "remote", machineId: M1, remotePort: 0 })).toThrow();
  });
});

describe("IngressGateway", () => {
  it("keep-alive 的连接空闲超时后关掉（通道不是 net.Socket，补了 setTimeout）", async () => {
    let calls = 0;
    const g = new IngressGateway(
      M1,
      async (_req, res) => {
        calls++;
        res.writeHead(200, { "content-type": "text/plain" });
        res.end("ok");
      },
      quietLog,
      { keepAliveMs: 200 },
    );
    const [a, b] = duplexPair();
    let out = "";
    let closed = false;
    b.on("data", (x: Buffer) => (out += x.toString()));
    b.on("end", () => (closed = true));
    b.on("close", () => (closed = true));
    g.accept(a, 40000);
    expect(g.channelCount).toBe(1);
    b.write("POST /mcp HTTP/1.1\r\nHost: 127.0.0.1:40000\r\nContent-Length: 0\r\n\r\n");
    await until(() => out.includes("ok"));
    expect(out).toMatch(/^HTTP\/1\.1 200/);
    expect(out).toMatch(/keep-alive/i);
    expect(closed).toBe(false);
    await until(() => g.channelCount === 0, 3000);
    expect(calls).toBe(1);
    b.destroy();
    g.close();
  });

  it("连上不发、请求头发一半、请求体慢慢滴、keep-alive 的第二个请求发一半：都按超时断开；回得慢的响应不受影响", async () => {
    const warns: string[] = [];
    const g = new IngressGateway(
      M1,
      async (req, res) => {
        if (req.url === "/mcp?stream") {
          // 像 SSE：请求收完了，响应一直开着
          res.writeHead(200, { "content-type": "text/event-stream" });
          res.write("data: 1\n\n");
          return;
        }
        req.resume();
        await once(req, "end");
        res.writeHead(200, { "content-type": "text/plain" });
        res.end("ok");
      },
      { warn: (m) => warns.push(m) },
      { headersTimeoutMs: 200, requestTimeoutMs: 400, timeoutCheckMs: 50, keepAliveMs: 5000, lingerMs: 100 },
    );
    const conn = (first?: string) => {
      const [a, b] = duplexPair();
      const st = { out: "", closed: false, closedAt: 0 };
      const t0 = Date.now();
      b.on("data", (x: Buffer) => (st.out += x.toString()));
      a.on("close", () => {
        st.closed = true;
        st.closedAt = Date.now() - t0;
      });
      g.accept(a, 40000);
      if (first !== undefined) b.write(first);
      return { b, st };
    };
    const H = "Host: 127.0.0.1:40000\r\n";
    const nothing = conn();
    const half = conn(`POST /mcp HTTP/1.1\r\n${H}`);
    const slow = conn(`POST /mcp HTTP/1.1\r\n${H}Content-Length: 100\r\n\r\nab`);
    const ka = conn(`POST /mcp HTTP/1.1\r\n${H}Content-Length: 0\r\n\r\n`);
    const stream = conn(`GET /mcp?stream HTTP/1.1\r\n${H}\r\n`);
    const drip = setInterval(() => slow.b.write("x"), 50);
    await until(() => ka.st.out.includes("ok"));
    ka.b.write("POST /mcp HTTP/1.1\r\nHo");
    try {
      await until(() => nothing.st.closed && half.st.closed && slow.st.closed && ka.st.closed, 3000);
    } finally {
      clearInterval(drip);
    }
    expect(nothing.st.out).toMatch(/^HTTP\/1\.1 408/);
    expect(half.st.out).toMatch(/^HTTP\/1\.1 408/);
    expect(slow.st.closedAt).toBeGreaterThanOrEqual(350); // 请求体一直在滴，按整个请求的上限断
    expect(ka.st.out).toMatch(/408/);
    expect(warns.some((w) => w.includes("太久没收完"))).toBe(true);
    await sleep(500);
    expect(stream.st.closed).toBe(false);
    expect(stream.st.out).toMatch(/^HTTP\/1\.1 200/);
    expect(g.channelCount).toBe(1);
    g.close();
    expect(stream.st.closed || g.channelCount === 0).toBe(true);
  });

  it("回了 Connection: close 的响应，对方一直不关：等一会儿销毁通道，不半开着占着", async () => {
    const g = new IngressGateway(M1, async () => {}, quietLog, { lingerMs: 150 });
    const [a, b] = duplexPair();
    let out = "";
    let ended = false;
    let closed = false;
    b.on("data", (x: Buffer) => (out += x.toString()));
    b.on("end", () => (ended = true));
    a.on("close", () => (closed = true));
    g.accept(a, 40000);
    b.write("GET /p/x HTTP/1.1\r\nHost: 127.0.0.1:40000\r\n\r\n"); // 404，带 Connection: close
    await until(() => ended);
    expect(out).toMatch(/^HTTP\/1\.1 404/);
    expect(closed).toBe(false); // 先只 END，给对方时间关
    await until(() => closed, 2000);
    expect(g.channelCount).toBe(0);
    b.destroy();
    g.close();
  });

  it("关了以后来的通道直接销毁", () => {
    const g = new IngressGateway(M1, async () => {}, quietLog);
    g.close();
    const [a] = duplexPair();
    g.accept(a, 40000);
    expect(a.destroyed).toBe(true);
    expect(g.channelCount).toBe(0);
  });
});
