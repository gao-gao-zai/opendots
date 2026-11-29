// SPDX-License-Identifier: GPL-3.0-or-later
// app.ts 接给 HTTP 的电脑任务环境视图（GET /agents/:id/host-environment）里服务器上的那一支（m7-spec 11.2，O1 遗留）：
// 服务器连不上时不报错，照实体快照的状态返回，路径、占用为 null，error 写明哪台机器连不上；快照里已有的错误原样留着。
// 走 createOpenDots 起的真服务（只监听 127.0.0.1）；连接的拨号换成一律失败的，不起 ssh；进程隔离用进程组（不碰 systemd）。
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { request as httpRequest } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { Agent, AgentHostEnvironmentView, Machine } from "@opendots/contracts";
import { createOpenDots, type OpenDots } from "./app.ts";
import { createProcessManager } from "./process/index.ts";
import { sampleFacts } from "./remote/test-fixtures.ts";
import { fx } from "./store/fixtures.ts";
import { Projector } from "./store/projector.ts";

const QUIET = { info() {}, warn() {}, error() {} };
const T0 = "2026-11-29T00:00:00.000Z";

let app: OpenDots | null = null;
const dirs: string[] = [];
let dials = 0;
afterEach(async () => {
  await app?.stop();
  app = null;
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

async function startApp(): Promise<OpenDots> {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "od-app-hostenv-")));
  dirs.push(root);
  const a = createOpenDots({
    dataDir: join(root, "data"),
    masterKeyFile: join(root, "keys", "master.key"),
    port: 0,
    hostEnv: { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: join(root, "home"), USERPROFILE: join(root, "home") },
    logger: QUIET,
    watchdog: false,
    createDriver: () => ({}) as never,
    processManager: (deps) => createProcessManager({ ...deps, linux: { force: "pgroup" } }),
    // 不起 ssh：真要连时一律失败
    remote: {
      dialer: async () => {
        dials++;
        throw new Error("测试里不连服务器");
      },
    },
  });
  app = a;
  await a.start();
  return a;
}

function call(a: OpenDots, path: string, cookie: string | null): Promise<{ status: number; headers: Record<string, unknown>; body: string }> {
  const port = a.http!.port;
  const headers: Record<string, string> = { Host: `127.0.0.1:${port}` };
  if (cookie) headers.Cookie = cookie;
  return new Promise((resolve, reject) => {
    const req = httpRequest({ host: "127.0.0.1", port, method: "GET", path, headers, agent: false }, (res) => {
      let body = "";
      res.setEncoding("utf8");
      res.on("data", (c: string) => (body += c));
      res.on("end", () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body }));
    });
    req.on("error", reject);
    req.end();
  });
}

async function pair(a: OpenDots): Promise<string> {
  const link = new URL(a.pairing!.issue());
  const res = await call(a, link.pathname + link.search, null);
  expect(res.status).toBe(302);
  return String((res.headers["set-cookie"] as string[])[0]).split(";")[0]!;
}

/** 读模型里放一台没连着的服务器（可选探测过）、一个派到它上面的电脑任务；可选先建好本机的实例编号。 */
function seed(a: OpenDots, o: { machine: Partial<Machine>; agent: Partial<Agent>; instanceId?: string }): void {
  const projector = new Projector(a.db);
  a.db.tx(() => {
    let seq = 0;
    const apply = (body: Parameters<Projector["apply"]>[0]["body"]) => projector.apply({ sequence: ++seq, occurredAt: T0, body });
    if (o.instanceId) apply({ type: "remote.instance_created", payload: { instanceId: o.instanceId } });
    apply({ type: "machine.updated", payload: fx.machine(o.machine) });
    apply({ type: "agent.updated", payload: fx.agent({ executionKind: "host", workspaceId: null, ...o.agent }) });
  });
}

describe("电脑任务环境视图：服务器上的电脑任务、机器连不上", () => {
  it("探测过、有实例编号但现在没连着：照快照的状态返回，不给路径和占用，写明哪台机器连不上", async () => {
    const a = await startApp();
    const cookie = await pair(a);
    seed(a, {
      instanceId: "c".repeat(32),
      machine: { id: "mch_gpu", name: "gpu-one", sshAlias: "gpu1", facts: sampleFacts() },
      agent: { id: "ag_remote", machineId: "mch_gpu", hostEnvironment: { generation: 3, state: "ready", error: null } },
    });
    const r = await call(a, "/api/v1/agents/ag_remote/host-environment", cookie);
    expect(r.status, r.body).toBe(200);
    expect(JSON.parse(r.body) as AgentHostEnvironmentView).toEqual({
      agentId: "ag_remote",
      environmentGeneration: 3,
      state: "ready",
      path: null,
      workPath: null,
      outputPath: null,
      bytes: null,
      error: "机器 gpu-one 现在连不上",
      // U2：网页按它写哪台服务器连不上
      unreachableMachine: "gpu-one",
    });
    // 只看视图，不为它去连服务器
    expect(dials).toBe(0);
  });

  it("还没探测过（没有事实、没有实例编号）也照连不上处理；快照里已有的错误原样留着、不被盖掉", async () => {
    const a = await startApp();
    const cookie = await pair(a);
    seed(a, {
      machine: { id: "mch_new", name: "new-box", sshAlias: "new1", facts: null },
      agent: { id: "ag_missing", machineId: "mch_new", hostEnvironment: { generation: 1, state: "missing", error: "环境目录不见了" } },
    });
    const r = await call(a, "/api/v1/agents/ag_missing/host-environment", cookie);
    expect(r.status, r.body).toBe(200);
    expect(JSON.parse(r.body)).toMatchObject({ agentId: "ag_missing", environmentGeneration: 1, state: "missing", path: null, workPath: null, outputPath: null, bytes: null, error: "环境目录不见了", unreachableMachine: "new-box" });

    seed(a, {
      machine: { id: "mch_new", name: "new-box", sshAlias: "new1", facts: null },
      agent: { id: "ag_pending", machineId: "mch_new", hostEnvironment: { generation: 2, state: "preparing", error: null } },
    });
    const p = await call(a, "/api/v1/agents/ag_pending/host-environment", cookie);
    expect(p.status, p.body).toBe(200);
    expect(JSON.parse(p.body)).toMatchObject({ state: "preparing", path: null, bytes: null, error: "机器 new-box 现在连不上", unreachableMachine: "new-box" });
  });

  it("机器已经删了不算连不上：照常报错，不冒充成连不上的视图", async () => {
    const a = await startApp();
    const cookie = await pair(a);
    const projector = new Projector(a.db);
    a.db.tx(() => {
      projector.apply({ sequence: 1, occurredAt: T0, body: { type: "agent.updated", payload: fx.agent({ id: "ag_orphan", executionKind: "host", workspaceId: null, machineId: "mch_gone", hostEnvironment: { generation: 1, state: "ready", error: null } }) } });
    });
    const r = await call(a, "/api/v1/agents/ag_orphan/host-environment", cookie);
    expect(r.status).toBeGreaterThanOrEqual(400);
    expect(r.body).not.toContain("现在连不上");
  });
});
