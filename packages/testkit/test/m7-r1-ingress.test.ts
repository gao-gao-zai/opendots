// SPDX-License-Identifier: GPL-3.0-or-later
// R1 转发的端到端用例（m7-spec 第 5 节、15.1 的"转发：5.5 的路径矩阵"）：正式的 MachineRegistry + createSshDialer，
// 本机真起假 ssh，假远端在临时 home 里真跑 run.sh 和打包出来的真助手（带转发端口）；本机是真的 McpReportServer.handleIngress。
// "服务器上的 Agent"就是本测试进程：假远端和本机是同一台机器，直接连助手开在 127.0.0.1 上的转发端口。
import { connect } from "node:net";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { Command, CommandOutcome, Machine } from "@opendots/contracts";
import { fx } from "../../server/src/store/fixtures.ts";
import { McpReportServer } from "../../server/src/mcp/report-server.ts";
import { MachineRegistry } from "../../server/src/remote/registry.ts";
import type { Paths } from "../../server/src/types.ts";
import { ensureHelperBundle, type FakeRemote, type HelperBundle, realFs, startFakeRemote } from "../src/index.ts";

const INSTANCE = "0123456789abcdef0123456789abcdef";
const MACHINE = "mch_r1test";

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));
async function until(cond: () => boolean, timeoutMs = 20_000): Promise<void> {
  const end = Date.now() + timeoutMs;
  while (!cond()) {
    if (Date.now() > end) throw new Error("等太久");
    await sleep(20);
  }
}

let bundle: HelperBundle;
let remote: FakeRemote;
let localDir: string;
let machines: Map<string, Machine>;
let mcp: McpReportServer;
let reg: MachineRegistry | null = null;
const commands: Command[] = [];

function patch(o: Partial<Machine>): void {
  machines.set(MACHINE, { ...machines.get(MACHINE)!, ...o });
}

function registry(): MachineRegistry {
  const fs = realFs();
  const store = {
    get: (c: string, id: string) => (c === "machines" ? (machines.get(id) ?? null) : null),
    find: (c: string, where: Record<string, unknown>) => (c === "machines" ? [...machines.values()].filter((x) => Object.entries(where).every(([k, v]) => (x as never)[k] === v)) : []),
    platformState: (k: string) => (k === "remote_instance" ? { instanceId: INSTANCE } : null),
  };
  const bus = {
    submit: async (cmd: Command): Promise<CommandOutcome> => {
      commands.push(cmd);
      const b = cmd.body;
      if (b.type === "machine.link") {
        const m = machines.get(b.payload.machineId);
        if (m) patch({ link: { state: b.payload.state, reason: b.payload.reason, since: new Date().toISOString() }, identity: m.identity ?? (b.payload.state === "ready" ? b.payload.observedIdentity : null) });
      } else if (b.type === "machine.facts") patch({ facts: b.payload.facts });
      return { status: "accepted", commandId: cmd.commandId, sequence: commands.length, result: null, duplicate: false };
    },
  };
  let n = 0;
  reg = new MachineRegistry({
    store: store as never,
    bus,
    clock: { now: () => new Date().toISOString(), nowMs: () => Date.now() },
    logger: { info: () => {}, warn: () => {}, error: () => {} },
    platform: "linux",
    hostEnv: { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: process.env.HOME ?? "/", LANG: "C.UTF-8" },
    knownHostsPath: join(localDir, "remote", "known_hosts"),
    pendingKeysPath: join(localDir, "remote", "pending_known_hosts"),
    tmpDir: join(localDir, "tmp"),
    payload: async () => ({ helper: fs.readFileSync(bundle.file), runner: null }),
    sshProgram: () => remote.sshPath,
    newId: () => `id${++n}`,
    tuning: { backoffMs: [60_000], heartbeat: null },
    ingress: (req, res, c) => mcp.handleIngress(req, res, c),
  });
  return reg;
}

async function connectMachine(r: MachineRegistry): Promise<number> {
  await r.handlers()["machine.probe"]({ body: { payload: { machineId: MACHINE, what: "host_key" } } } as never, {} as never);
  const res = commands.find((c) => c.body.type === "machine.host_key_result");
  if (res?.body.type !== "machine.host_key_result" || !res.body.payload.ok) throw new Error("没拿到主机指纹");
  patch({ hostKeys: res.body.payload.fingerprints });
  const c = r.connection(MACHINE);
  c.connect({ manual: true });
  await until(() => c.status === "ready");
  const port = r.forwardPort(MACHINE);
  if (port === null) throw new Error("助手没报转发端口");
  return port;
}

const INIT = JSON.stringify({ jsonrpc: "2.0", id: 0, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "raw", version: "1" } } });

/** 在服务器上（这里就是本机的 127.0.0.1）往转发端口发一个请求，读到对方关连接为止，返回状态码（没有为 null）。 */
function request(port: number, o: { target?: string; host?: string; token?: string; method?: string; extra?: string[] }): Promise<number | null> {
  const lines = [
    `${o.method ?? "POST"} ${o.target ?? "/mcp"} HTTP/1.1`,
    `Host: ${o.host ?? `127.0.0.1:${port}`}`,
    "Content-Type: application/json",
    "Accept: application/json, text/event-stream",
    "Connection: close",
    `Content-Length: ${Buffer.byteLength(INIT)}`,
    ...(o.token ? [`Authorization: Bearer ${o.token}`] : []),
    ...(o.extra ?? []),
  ];
  return new Promise((resolve, reject) => {
    const s = connect({ host: "127.0.0.1", port });
    let buf = "";
    const timer = setTimeout(() => s.destroy(), 10_000);
    s.on("data", (b: Buffer) => (buf += b.toString()));
    s.on("close", () => {
      clearTimeout(timer);
      const m = /^HTTP\/1\.1 (\d{3})/.exec(buf);
      resolve(m ? Number(m[1]) : null);
    });
    s.on("error", (e) => (buf === "" ? reject(e) : undefined));
    s.write(`${lines.join("\r\n")}\r\n\r\n${INIT}`);
  });
}

beforeAll(async () => {
  bundle = await ensureHelperBundle();
}, 180_000);

beforeEach(async () => {
  remote = await startFakeRemote({ alias: "box", machineId: MACHINE });
  remote.installBin("getent", `#!/bin/sh\nprintf 'x:x:%s:0::%s:/bin/sh\\n' "$(id -u)" '${remote.home}'\n`);
  localDir = realFs().mkdtempSync(join(tmpdir(), "odr-r1-local-"));
  machines = new Map([[MACHINE, fx.machine({ id: MACHINE, name: "box", sshAlias: "box" })]]);
  commands.length = 0;
  const sink = { submit: async (cmd: Command): Promise<CommandOutcome> => (commands.push(cmd), { status: "accepted", commandId: cmd.commandId, sequence: commands.length, result: null, duplicate: false }) };
  mcp = new McpReportServer({ sink, clock: { now: () => new Date().toISOString(), nowMs: () => Date.now() }, paths: { dataDir: localDir, reportsDir: join(localDir, "reports") } as Paths });
  mcp.mount("/dot-mcp", async (_req, res) => {
    res.writeHead(299);
    res.end();
  });
  await mcp.start();
});

afterEach(async () => {
  reg?.kill();
  reg = null;
  await mcp.stop();
  await remote.dispose();
  realFs().rmSync(localDir, { recursive: true, force: true });
});

afterAll(async () => {
  expect(await ensureHelperBundle()).toEqual(bundle);
});

describe.skipIf(process.platform === "win32")("R1 转发：假远端端到端", () => {
  it("5.5 的路径矩阵：/mcp 通，别的路径、CONNECT、Upgrade、本机令牌、别的机器的令牌都拒；远端令牌在本机监听上拒", async () => {
    const r = registry();
    const port = await connectMachine(r);
    expect(port).not.toBe(mcp.port);
    const token = mcp.issueToken("ag_far", 1, MACHINE);
    expect(await request(port, { token })).toBe(200);
    expect(await request(port, { token, target: "/mcp?x=1", host: `localhost:${port}` })).toBe(200);
    for (const target of ["/p/rt_codex/v1/responses", "/dot-mcp", "/", "/mcp/../p/", "//mcp", `http://127.0.0.1:${port}/mcp`]) {
      expect([target, await request(port, { token, target })]).toEqual([target, 404]);
    }
    const connectStatus = await request(port, { token, method: "CONNECT", target: `127.0.0.1:${mcp.port}` });
    expect(connectStatus === null || connectStatus >= 400).toBe(true);
    expect(await request(port, { token, method: "GET", extra: ["Connection: Upgrade", "Upgrade: websocket", "Sec-WebSocket-Version: 13", "Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ=="] })).toBe(404);
    expect(await request(port, { token: mcp.issueToken("ag_local", 1, null) })).toBe(401);
    expect(await request(port, { token: mcp.issueToken("ag_other", 1, "mch_other") })).toBe(401);
    expect(await request(port, { token, host: `127.0.0.1:${mcp.port}` })).toBe(403);
    // 远端令牌在本机监听上
    expect(await request(mcp.port, { token, host: `127.0.0.1:${mcp.port}` })).toBe(401);
    expect(commands.some((c) => c.body.type === "agent.report.submit")).toBe(false);
  }, 60_000);

  it("断开：助手退出，转发端口跟着关", async () => {
    const r = registry();
    const port = await connectMachine(r);
    await r.handlers()["machine.connect"]({ body: { payload: { machineId: MACHINE, action: "disconnect" } } } as never, {} as never);
    expect(await remote.waitNoProcesses(5_000)).toEqual([]);
    await expect(request(port, {})).rejects.toMatchObject({ code: "ECONNREFUSED" });
  }, 60_000);
});
