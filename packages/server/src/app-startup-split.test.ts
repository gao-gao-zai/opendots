// SPDX-License-Identifier: GPL-3.0-or-later
// 启动拆成两段（m5-spec 9.9）、quiesce()、同进程重启的请求（10.3 第 2、8 步），走 createOpenDots 起的真服务
// （只监听 127.0.0.1，不联网，不起 Codex，进程隔离用进程组）。
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { request as httpRequest } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createOpenDots, type OpenDots } from "./app.ts";
import { createProcessManager } from "./process/index.ts";

const QUIET = { info() {}, warn() {}, error() {} };

const apps: OpenDots[] = [];
const dirs: string[] = [];
afterEach(async () => {
  for (const a of apps.splice(0)) await a.stop().catch(() => {});
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function makeApp(root?: string): OpenDots {
  const r = root ?? realpathSync(mkdtempSync(join(tmpdir(), "od-split-")));
  if (!root) dirs.push(r);
  const a = createOpenDots({
    dataDir: join(r, "data"),
    masterKeyFile: join(r, "keys", "master.key"),
    port: 0,
    hostEnv: { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: join(r, "home"), USERPROFILE: join(r, "home") },
    logger: QUIET,
    watchdog: false,
    createDriver: () => ({}) as never,
    processManager: (deps) => createProcessManager({ ...deps, linux: { force: "pgroup" } }),
  });
  apps.push(a);
  return a;
}

function call(a: OpenDots, method: string, path: string, opts: { cookie?: string; body?: unknown; bearer?: string } = {}): Promise<{ status: number; body: string }> {
  const port = a.http!.port;
  const headers: Record<string, string> = { Host: `127.0.0.1:${port}` };
  if (opts.cookie) headers.Cookie = opts.cookie;
  if (opts.bearer) headers.Authorization = `Bearer ${opts.bearer}`;
  else if (method !== "GET") headers.Origin = `http://127.0.0.1:${port}`;
  const data = opts.body === undefined ? undefined : JSON.stringify(opts.body);
  if (data !== undefined) headers["Content-Type"] = "application/json";
  return new Promise((resolve, reject) => {
    const req = httpRequest({ host: "127.0.0.1", port, method, path, headers, agent: false }, (res) => {
      let body = "";
      res.setEncoding("utf8");
      res.on("data", (c: string) => (body += c));
      res.on("end", () => resolve({ status: res.statusCode ?? 0, body }));
    });
    req.on("error", reject);
    if (data !== undefined) req.write(data);
    req.end();
  });
}

async function pair(a: OpenDots): Promise<string> {
  const link = new URL(a.pairing!.issue());
  const port = a.http!.port;
  return new Promise((resolve, reject) => {
    const req = httpRequest({ host: "127.0.0.1", port, method: "GET", path: link.pathname + link.search, headers: { Host: `127.0.0.1:${port}` }, agent: false }, (res) => {
      res.resume();
      const set = res.headers["set-cookie"];
      if (res.statusCode !== 302 || !set) reject(new Error(`配对失败：${res.statusCode}`));
      else resolve(String(set[0]).split(";")[0]!);
    });
    req.on("error", reject);
    req.end();
  });
}

describe("启动拆成两段", () => {
  it("默认模式：start() 两段连着做，返回时关口已经打开，whenOpen() 已 resolve", async () => {
    const a = makeApp();
    expect(a.gate()).toBe("maintenance");
    await a.start();
    expect(a.gate()).toBe("open");
    await a.whenOpen();
  });

  it("有挡着的（口令模式没解锁）：start() 停在第 4 步，HTTP 已起来，命令回 423；放开后 unlock() 做第 6 步、打开关口", async () => {
    const a = makeApp();
    a.gateControl.hold("locked");
    await a.start();
    expect(a.gate()).toBe("locked");
    expect(a.http).not.toBeNull();
    const cookie = await pair(a);
    const sys = await call(a, "GET", "/api/v1/system", { cookie });
    expect(sys.status).toBe(200);
    const before = a.store.lastSequence();
    const patch = await call(a, "PATCH", "/api/v1/settings", { cookie, body: {} });
    expect(patch.status).toBe(423);
    expect(JSON.parse(patch.body).error.code).toBe("locked");
    // 外部程序的事件流在认证之前就挡掉（D 块报的缺口）
    const ev = await call(a, "GET", "/api/v1/events?after=0", { bearer: "odt_nothing" });
    expect(ev.status).toBe(423);
    // 第 6 步还没做：没有对账（没有提交任何命令）
    expect(a.store.lastSequence()).toBe(before);
    let opened = false;
    void a.whenOpen().then(
      () => (opened = true),
      () => {},
    );
    await new Promise((r) => setImmediate(r));
    expect(opened).toBe(false);
    // 还挡着就 unlock()：拒绝，但不记成失败；放开以后再调就能打开
    await expect(a.unlock()).rejects.toThrow("还有挡着的");
    a.gateControl.release("locked");
    await a.unlock();
    expect(a.gate()).toBe("open");
    expect(opened).toBe(true);
  });

  it("放开挡着的再 unlock()：第 6 步做完，关口打开", async () => {
    const a = makeApp();
    a.gateControl.hold("locked");
    await a.start();
    expect(a.gate()).toBe("locked");
    a.gateControl.release("locked");
    expect(a.gate()).toBe("maintenance");
    const before = a.store.lastSequence();
    await a.unlock();
    expect(a.gate()).toBe("open");
    await a.whenOpen();
    // 对账、补内置条目这些命令是第 6 步提交的
    expect(a.store.lastSequence()).toBeGreaterThan(before);
  });

  it("锁着的时候 stop()：不做第 6 步，照样关干净、放掉实例锁（同一个目录能再起）", async () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), "od-split-")));
    dirs.push(root);
    const a = makeApp(root);
    a.gateControl.hold("locked");
    await a.start();
    await a.stop();
    expect(a.gateControl.phase()).toBe("stopped");
    expect(a.http).toBeNull();
    const b = makeApp(root);
    await b.start();
    expect(b.gate()).toBe("open");
  });
});

describe("quiesce()", () => {
  it("关口变成 maintenance、命令回 503，不再往库里写；数据库还能读；之后 stop() 正常关", async () => {
    const a = makeApp();
    await a.start();
    const cookie = await pair(a);
    await a.quiesce();
    expect(a.gate()).toBe("maintenance");
    expect(a.http).not.toBeNull();
    const seq = a.store.lastSequence();
    const res = await call(a, "PATCH", "/api/v1/settings", { cookie, body: {} });
    expect(res.status).toBe(503);
    expect(JSON.parse(res.body).error.code).toBe("maintenance");
    // 直接走总线提交也不写（决策之前就拒绝）
    const out = await a.run("user", { type: "settings.update", payload: { patch: {} } }).catch((e: unknown) => ({ status: "threw", error: e }));
    expect(out.status).not.toBe("accepted");
    expect(a.store.lastSequence()).toBe(seq);
    // 读接口照常（网页能看进度）
    expect((await call(a, "GET", "/api/v1/agents", { cookie })).status).toBe(200);
    // 配对要建会话（写库）：按关口回 503，库里不多会话
    const sessionsBefore = a.db.get<{ n: number }>("SELECT count(*) AS n FROM web_sessions")!.n;
    const link = new URL(a.pairing!.issue());
    const paired = await call(a, "GET", link.pathname + link.search);
    expect(paired.status).toBe(503);
    expect(JSON.parse(paired.body).error.code).toBe("maintenance");
    expect(a.db.get<{ n: number }>("SELECT count(*) AS n FROM web_sessions")!.n).toBe(sessionsBefore);
    // 重复调用是同一个
    await a.quiesce();
    await a.stop();
    expect(a.http).toBeNull();
  });

  it("第 6 步做到一半 quiesce()：第 6 步在检查点停下，不算失败（unlock() resolve，whenOpen() 不 resolve 也不 reject），关口不打开，返回以后没有东西再启动", async () => {
    const a = makeApp();
    a.gateControl.hold("locked");
    await a.start();
    a.gateControl.release("locked");
    let opened: string | null = null;
    void a.whenOpen().then(
      () => (opened = "resolved"),
      () => (opened = "rejected"),
    );
    // 第 6 步提交第一条命令（对账）时开始静默：这时第 6 步已经在做了
    let quiescing: Promise<void> | null = null;
    const off = a.bus.subscribe(() => {
      quiescing ??= a.quiesce();
    });
    const u = a.unlock();
    await expect(u).resolves.toBeUndefined();
    off();
    expect(quiescing).not.toBeNull();
    await quiescing;
    expect(a.gate()).toBe("maintenance");
    expect((a.executor as unknown as { started: boolean }).started).toBe(false);
    // 重复调用返回同一个（已经停下的）
    await expect(a.unlock()).resolves.toBeUndefined();
    await a.stop();
    await new Promise((r) => setImmediate(r));
    expect(opened).toBeNull();
  });
});

describe("requestRestart()", () => {
  it("原地重启沿用主密钥文件；带上主密钥时交的是一份拷贝；只认第一次", async () => {
    const a = makeApp();
    await a.start();
    a.requestRestart({ reason: "test", carryUnlockedKey: true });
    a.requestRestart({ reason: "second", dataDir: "/elsewhere" });
    const req = await a.restartRequested;
    expect(req.reason).toBe("test");
    expect(req.dataDir).toBe(a.paths.dataDir);
    expect(req.masterKeyFile).toBe(a.paths.masterKeyFile);
    expect(req.unlockedKey).toBeInstanceOf(Buffer);
    expect(req.unlockedKey!.length).toBe(32);
    const copy = Buffer.from(req.unlockedKey!);
    req.unlockedKey!.fill(0);
    // 清掉交出去的那份不影响这个服务自己的主密钥
    expect(a.vault.handoverKey()!.equals(copy)).toBe(true);
  });

  it("换了数据目录又没给主密钥文件：交给 main.ts 按新目录算（null）；不带主密钥时为 null", async () => {
    const a = makeApp();
    await a.start();
    a.requestRestart({ reason: "move", dataDir: "/new/place" });
    const req = await a.restartRequested;
    expect(req.dataDir).toBe("/new/place");
    expect(req.masterKeyFile).toBeNull();
    expect(req.unlockedKey).toBeNull();
  });
});
