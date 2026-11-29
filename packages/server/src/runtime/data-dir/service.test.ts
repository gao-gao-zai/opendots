// SPDX-License-Identifier: GPL-3.0-or-later
// 数据目录服务（m5-spec 10.2、10.3、10.5～10.7）：走 createOpenDots 起的真服务（只监听 127.0.0.1，不联网，不起 Codex）。
// 第一次启动的记录、网页搬家（HTTP）→ 同进程重启到新目录 → 善后 → 删旧目录；善后途中崩溃（第 9 步）；可能是复制的（confirm_move）；
// 手动搬家（旧目录不在了）时主密钥自动复制过来。
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { request as httpRequest } from "node:http";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createOpenDots, type OpenDots, type RestartRequest } from "../../app.ts";
import { createProcessManager } from "../../process/index.ts";
import { assertStartable, readMovedTo, readPointer } from "./location.ts";
import { readRecord } from "./records.ts";
import type { EventBody } from "@opendots/contracts";
import { appendEvent } from "../../store/event-log.ts";
import { fx } from "../../store/fixtures.ts";
import { Projector } from "../../store/projector.ts";
import type { DataDirContext } from "./service.ts";

const QUIET = { info() {}, warn() {}, error() {} };

const apps: OpenDots[] = [];
const dirs: string[] = [];
afterEach(async () => {
  for (const a of apps.splice(0)) await a.stop().catch(() => {});
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

interface Env {
  root: string;
  configDir: string;
  exits: string[];
  keyFor(dir: string): string;
}

function env(): Env {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "od-dds-")));
  dirs.push(root);
  mkdirSync(join(root, "home"));
  return { root, configDir: join(root, "config"), exits: [], keyFor: (dir) => join(root, "keys", basename(dir), "master.key") };
}

interface AppOpts {
  source?: DataDirContext["source"];
  masterKeyFile?: string;
  unlockedKey?: Buffer | null;
  hooks?: DataDirContext["hooks"];
  context?: false;
}

function makeApp(e: Env, dataDir: string, o: AppOpts = {}): OpenDots {
  const ctx: DataDirContext = {
    configDir: e.configDir,
    source: o.source ?? "default",
    masterKeyFileFor: e.keyFor,
    masterKeyFromEnv: false,
    requestExit: (r) => e.exits.push(r),
    ...(o.hooks ? { hooks: o.hooks } : {}),
  };
  const a = createOpenDots({
    dataDir,
    masterKeyFile: o.masterKeyFile ?? e.keyFor(dataDir),
    port: 0,
    hostEnv: { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: join(e.root, "home"), USERPROFILE: join(e.root, "home") },
    logger: QUIET,
    watchdog: false,
    createDriver: () => ({}) as never,
    processManager: (deps) => createProcessManager({ ...deps, linux: { force: "pgroup" } }),
    unlockedKey: o.unlockedKey ?? null,
    dataDirContext: o.context === false ? null : ctx,
  });
  apps.push(a);
  return a;
}

function call(a: OpenDots, method: string, path: string, opts: { cookie?: string; body?: unknown } = {}): Promise<{ status: number; json: any }> {
  const port = a.http!.port;
  const headers: Record<string, string> = { Host: `127.0.0.1:${port}` };
  if (opts.cookie) headers.Cookie = opts.cookie;
  if (method !== "GET") headers.Origin = `http://127.0.0.1:${port}`;
  const data = opts.body === undefined ? undefined : JSON.stringify(opts.body);
  if (data !== undefined) headers["Content-Type"] = "application/json";
  return new Promise((resolve, reject) => {
    const req = httpRequest({ host: "127.0.0.1", port, method, path, headers, agent: false }, (res) => {
      let body = "";
      res.setEncoding("utf8");
      res.on("data", (c: string) => (body += c));
      res.on("end", () => resolve({ status: res.statusCode ?? 0, json: body ? JSON.parse(body) : null }));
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

/** 关掉服务、复制 logs/，再在请求的目录建下一个服务（main.ts 的循环做的事）。 */
async function restartInto(e: Env, a: OpenDots, req: RestartRequest, o: AppOpts = {}): Promise<OpenDots> {
  await a.stop();
  await req.afterStop?.();
  return makeApp(e, req.dataDir, { source: "pointer", masterKeyFile: req.masterKeyFile ?? e.keyFor(req.dataDir), unlockedKey: req.unlockedKey, ...o });
}

function eventCount(a: OpenDots, type: string): number {
  return a.db.get<{ n: number }>("SELECT count(*) AS n FROM events WHERE event_type = ?", type)?.n ?? 0;
}

/** 用网页把 A 搬到 B，返回旧服务和重启请求（还没关旧服务）。 */
async function relocateViaHttp(e: Env, A: string, B: string): Promise<{ a: OpenDots; req: RestartRequest; moveId: string }> {
  const a = makeApp(e, A);
  await a.start();
  const cookie = await pair(a);
  const r = await call(a, "POST", "/api/v1/data-dir/relocate", { cookie, body: { target: B, acceptWarnings: [] } });
  expect(r.status, JSON.stringify(r.json)).toBe(202);
  await a.dataDirService.relocationSettled();
  const req = await a.restartRequested;
  expect(req.dataDir).toBe(B);
  return { a, req, moveId: r.json.moveId as string };
}

describe("第一次启动、现状", { timeout: 30_000 }, () => {
  it("记下数据目录；GET /data-dir 和 GET /system 带上路径、来源、主密钥位置", async () => {
    const e = env();
    const A = join(e.root, "a");
    const a = makeApp(e, A);
    await a.start();
    expect(a.store.platformState("data_dir")).toMatchObject({ path: A, moveId: null, previous: [] });
    const cookie = await pair(a);
    const v = await call(a, "GET", "/api/v1/data-dir", { cookie });
    expect(v.status).toBe(200);
    expect(v.json).toMatchObject({ path: A, source: "default", masterKeyFile: e.keyFor(A), relocationEnabled: true, gate: "open", previous: [], relocation: null, confirmMove: null, running: { agents: 0, dots: 0 } });
    expect(v.json.sizes.total).toBeGreaterThan(0);
    const sys = await call(a, "GET", "/api/v1/system", { cookie });
    expect(sys.json.dataDirInfo).toEqual({ path: A, source: "default", masterKeyFile: e.keyFor(A) });
    // 再启动一次：不再记（库里已经是这里）
    await a.stop();
    const a2 = makeApp(e, A);
    expect(a2.dataDirService.openKind).toBe("same");
    await a2.start();
    expect(eventCount(a2, "data_dir.updated")).toBe(1);
  });

  it("没给 DataDirContext：不记、不能搬；路由只给现状", async () => {
    const e = env();
    const a = makeApp(e, join(e.root, "a"), { context: false });
    await a.start();
    expect(a.store.platformState("data_dir")).toBeNull();
    const cookie = await pair(a);
    expect((await call(a, "GET", "/api/v1/data-dir", { cookie })).json.relocationEnabled).toBe(false);
    expect((await call(a, "POST", "/api/v1/data-dir/check", { cookie, body: { target: join(e.root, "b") } })).status).toBe(409);
  });
});

describe("网页搬家（10.2、10.3）", { timeout: 30_000 }, () => {
  it("检查：有问题的不能搬；警告要勾选；关口没开时不能搬；没在搬时不能取消", async () => {
    const e = env();
    const A = join(e.root, "a");
    const a = makeApp(e, A, { source: "env" });
    a.gateControl.hold("locked");
    await a.start();
    const cookie = await pair(a);
    let r = await call(a, "POST", "/api/v1/data-dir/check", { cookie, body: { target: join(A, "sub") } });
    expect(r.status).toBe(200);
    expect(r.json.ok).toBe(false);
    expect(r.json.problems.map((p: { code: string }) => p.code)).toContain("inside_current");
    r = await call(a, "POST", "/api/v1/data-dir/relocate", { cookie, body: { target: join(e.root, "b"), acceptWarnings: ["env_source"] } });
    expect(r.status).toBe(409);
    expect(r.json.error.code).toBe("invalid_state");
    a.gateControl.release("locked");
    await a.unlock();
    r = await call(a, "POST", "/api/v1/data-dir/relocate", { cookie, body: { target: join(A, "sub") } });
    expect(r.status).toBe(400);
    r = await call(a, "POST", "/api/v1/data-dir/relocate", { cookie, body: { target: join(e.root, "b") } });
    expect(r.status).toBe(400);
    expect(r.json.error.message).toMatch(/OPENDOTS_DATA_DIR/);
    r = await call(a, "POST", "/api/v1/data-dir/relocate", { cookie, body: { target: "relative/path" } });
    expect(r.status).toBe(400);
    r = await call(a, "POST", "/api/v1/data-dir/relocate/cancel", { cookie });
    expect(r.status).toBe(409);
    r = await call(a, "POST", "/api/v1/data-dir/confirm-move", { cookie, body: { moved: true } });
    expect(r.status).toBe(409);
    expect(existsSync(join(e.root, "b"))).toBe(false);
  });

  it("搬过去 → 新目录启动做善后（uv 装的要重装、旧目录拒绝读取）→ 删旧目录（连同旧目录对应的主密钥）", async () => {
    const e = env();
    const A = join(e.root, "a");
    const B = join(e.root, "b");
    const a0 = makeApp(e, A);
    await a0.start();
    // 一个用 uv 装在数据目录里的条目
    const uvDir = join(A, "acp", "uvtool", "1.0");
    mkdirSync(join(uvDir, "bin"), { recursive: true });
    writeFileSync(join(uvDir, ".opendots-install.json"), JSON.stringify({ source: "uvx", spec: "uvtool==1.0", command: join(uvDir, "bin", "uvtool") }));
    writeFileSync(join(uvDir, "bin", "uvtool"), "#!/bin/sh\n");
    const created = await a0.run("user", { type: "runtime.create", payload: { kind: "acp", source: "local", name: "uv-tool", launch: { command: join(uvDir, "bin", "uvtool") } } });
    expect(created.status, JSON.stringify(created)).toBe("accepted");
    const runtimeId = (created as { result: { runtimeId: string } }).result.runtimeId;
    // 一个密钥（主密钥文件这时一定在）
    const enc = a0.vault.encrypt("s3cret");
    const put = await a0.run("user", { type: "secret.put", payload: { name: "K", ...enc } });
    expect(put.status, JSON.stringify(put)).toBe("accepted");
    await a0.stop();

    const { a, req, moveId } = await relocateViaHttp(e, A, B);
    expect(req.masterKeyFile).toBe(e.keyFor(B));
    expect(readFileSync(e.keyFor(B))).toEqual(readFileSync(e.keyFor(A)));
    const b = await restartInto(e, a, req);
    expect(b.dataDirService.openKind).toBe("moved");
    await b.start();
    expect(b.store.platformState("data_dir")).toMatchObject({ path: B, moveId, previous: [{ moveId, path: A, deletedAt: null }] });
    expect(eventCount(b, "data_dir.moved")).toBe(1);
    expect(readRecord(e.configDir, moveId)?.state).toBe("done");
    expect(b.vault.reveal("K")).toBe("s3cret");
    // 读模型里的路径换成了新目录；uv 装的删掉、标成要重装
    expect(b.store.get("agentRuntimes", runtimeId)?.launch?.command).toBe(join(B, "acp", "uvtool", "1.0", "bin", "uvtool"));
    expect(existsSync(join(B, "acp", "uvtool", "1.0"))).toBe(false);
    expect(existsSync(join(B, "acp", ".reinstall-after-move.json"))).toBe(false);
    expect(b.store.find("notifications", {}).map((n) => n.kind)).toContain("runtime_reinstall_needed");
    // 旧目录：只多一个 MOVED-TO.json，整个拒绝读取，不能在上面启动
    expect(readMovedTo(A)?.moveId).toBe(moveId);
    expect(b.dataDirService.denyReadExtra()).toEqual([{ path: A, kind: "dir" }]);
    expect(() => assertStartable(A, "default")).toThrow(/已经搬到/);
    expect(readPointer(e.configDir)).toMatchObject({ dataDir: B, moveId });

    const cookie = await pair(b);
    const v = await call(b, "GET", "/api/v1/data-dir", { cookie });
    expect(v.json).toMatchObject({ path: B, source: "pointer", relocation: { active: false, moveId, state: "done" } });
    expect(v.json.previous).toEqual([expect.objectContaining({ moveId, path: A, exists: true })]);
    expect(v.json.previous[0].bytes).toBeGreaterThan(0);

    // 删旧目录
    let r = await call(b, "POST", "/api/v1/data-dir/previous/mov_nope/delete", { cookie });
    expect(r.status).toBe(404);
    r = await call(b, "POST", `/api/v1/data-dir/previous/${moveId}/delete`, { cookie });
    expect(r.status, JSON.stringify(r.json)).toBe(200);
    expect(r.json).toMatchObject({ deleted: true, failures: [], masterKeyDeleted: e.keyFor(A) });
    expect(existsSync(A)).toBe(false);
    expect(existsSync(join(e.root, "keys", "a"))).toBe(false);
    expect(existsSync(e.keyFor(B))).toBe(true);
    expect(b.store.platformState("data_dir")?.previous[0]?.deletedAt).not.toBeNull();
    expect(b.dataDirService.denyReadExtra()).toEqual([]);
    r = await call(b, "POST", `/api/v1/data-dir/previous/${moveId}/delete`, { cookie });
    expect(r.status).toBe(409);
  });

  it("核对时的进度从 0 重新数，不停在复制完的满数（审查 F-14）", async () => {
    const e = env();
    const A = join(e.root, "a");
    const B = join(e.root, "b");
    const seen: { copiedBytes: number; totalBytes: number }[] = [];
    let app: OpenDots | null = null;
    const a = makeApp(e, A, {
      hooks: {
        relocate: {
          copy: {
            onOpen: () => {
              const r = app?.dataDirService.view().relocation;
              if (r?.active && r.phase === "verifying") seen.push({ copiedBytes: r.copiedBytes, totalBytes: r.totalBytes });
            },
          },
        },
      },
    });
    app = a;
    await a.start();
    mkdirSync(join(A, "outputs"), { recursive: true });
    writeFileSync(join(A, "outputs", "a.txt"), "x".repeat(4096));
    const cookie = await pair(a);
    const r = await call(a, "POST", "/api/v1/data-dir/relocate", { cookie, body: { target: B, acceptWarnings: [] } });
    expect(r.status, JSON.stringify(r.json)).toBe(202);
    await a.dataDirService.relocationSettled();
    await a.restartRequested;
    // 核对第一个文件之前：已核对 0 字节，总数还是复制的总数
    expect(seen.length).toBeGreaterThan(0);
    expect(seen[0]!.copiedBytes).toBe(0);
    expect(seen[0]!.totalBytes).toBeGreaterThanOrEqual(4096);
  });

  it("搬家标记（m6-spec 4.8）：关口离开 open 时已经设上（在 quiesce() 之前）；新一轮的服务从 false 开始", async () => {
    const e = env();
    const A = join(e.root, "a");
    const B = join(e.root, "b");
    const a = makeApp(e, A);
    await a.start();
    expect(a.moving()).toBe(false);
    // 关口一变（quiesce() 一开始就设成 maintenance）就看标记
    const atGateChange: boolean[] = [];
    a.gateControl.subscribe(() => atGateChange.push(a.moving()));
    const cookie = await pair(a);
    const r = await call(a, "POST", "/api/v1/data-dir/relocate", { cookie, body: { target: B, acceptWarnings: [] } });
    expect(r.status, JSON.stringify(r.json)).toBe(202);
    await a.dataDirService.relocationSettled();
    const req = await a.restartRequested;
    expect(atGateChange[0]).toBe(true);
    expect(a.moving()).toBe(true);
    const b = await restartInto(e, a, req);
    expect(a.moving()).toBe(true);
    expect(b.moving()).toBe(false);
  });

  it("切换以后出了收拾不了的意外：阶段是 exiting（不是 failed），请求退出，不原地重启", async () => {
    const e = env();
    const A = join(e.root, "a");
    const B = join(e.root, "b");
    const a = makeApp(e, A, {
      hooks: {
        relocate: {
          crash: (point) => {
            if (point === "after_switched") throw new Error("磁盘满了");
          },
        },
      },
    });
    await a.start();
    const cookie = await pair(a);
    const r = await call(a, "POST", "/api/v1/data-dir/relocate", { cookie, body: { target: B, acceptWarnings: [] } });
    expect(r.status, JSON.stringify(r.json)).toBe(202);
    await a.dataDirService.relocationSettled();
    expect(e.exits).toHaveLength(1);
    expect(e.exits[0]).toContain("磁盘满了");
    const v = await call(a, "GET", "/api/v1/data-dir", { cookie });
    expect(v.json.relocation).toMatchObject({ active: true, phase: "exiting", error: "磁盘满了" });
  });

  it("删旧目录：MOVED-TO.json 不是这次的不删；有别的 OpenDots 在用旧目录不删", async () => {
    const e = env();
    const A = join(e.root, "a");
    const B = join(e.root, "b");
    const { a, req, moveId } = await relocateViaHttp(e, A, B);
    const b = await restartInto(e, a, req);
    await b.start();
    const cookie = await pair(b);
    // 有人在旧目录上又起了一个（删掉 MOVED-TO.json 回到旧目录）
    const marker = readFileSync(join(A, "MOVED-TO.json"), "utf8");
    rmSync(join(A, "MOVED-TO.json"));
    const old = makeApp(e, A, { context: false });
    let r = await call(b, "POST", `/api/v1/data-dir/previous/${moveId}/delete`, { cookie });
    expect(r.status).toBe(409);
    writeFileSync(join(A, "MOVED-TO.json"), marker);
    r = await call(b, "POST", `/api/v1/data-dir/previous/${moveId}/delete`, { cookie });
    expect(r.status).toBe(409);
    expect(r.json.error.message).toMatch(/别的 OpenDots/);
    expect(existsSync(join(A, "opendots.db"))).toBe(true);
    await old.stop();
    r = await call(b, "POST", `/api/v1/data-dir/previous/${moveId}/delete`, { cookie });
    expect(r.status).toBe(200);
    expect(existsSync(A)).toBe(false);
  });
});

describe("善后途中崩溃（10.6 第 9 步）", { timeout: 30_000 }, () => {
  it("提交 data_dir.record 之前：下次启动重做善后，只记一次", async () => {
    const e = env();
    const A = join(e.root, "a");
    const B = join(e.root, "b");
    const { a, req, moveId } = await relocateViaHttp(e, A, B);
    const crash = (p: string) => {
      if (p === "before_record") throw new Error("模拟崩溃：before_record");
    };
    const b = await restartInto(e, a, req, { hooks: { aftercareCrash: crash } });
    await expect(b.start()).rejects.toThrow(/before_record/);
    expect(b.store.platformState("data_dir")?.path).toBe(A);
    expect(readRecord(e.configDir, moveId)?.state).toBe("switched");
    await b.stop({ crash: true });
    const b2 = makeApp(e, B, { source: "pointer" });
    expect(b2.dataDirService.openKind).toBe("moved");
    await b2.start();
    expect(b2.store.platformState("data_dir")).toMatchObject({ path: B, moveId });
    expect(eventCount(b2, "data_dir.moved")).toBe(1);
    expect(readRecord(e.configDir, moveId)?.state).toBe("done");
  });

  it("记完、改 done 之前：下次启动只把记录补成 done", async () => {
    const e = env();
    const A = join(e.root, "a");
    const B = join(e.root, "b");
    const { a, req, moveId } = await relocateViaHttp(e, A, B);
    const crash = (p: string) => {
      if (p === "before_done") throw new Error("模拟崩溃：before_done");
    };
    const b = await restartInto(e, a, req, { hooks: { aftercareCrash: crash } });
    await expect(b.start()).rejects.toThrow(/before_done/);
    expect(b.store.platformState("data_dir")?.path).toBe(B);
    expect(readRecord(e.configDir, moveId)?.state).toBe("switched");
    await b.stop({ crash: true });
    const b2 = makeApp(e, B, { source: "pointer" });
    expect(b2.dataDirService.openKind).toBe("same");
    await b2.start();
    expect(readRecord(e.configDir, moveId)?.state).toBe("done");
    expect(eventCount(b2, "data_dir.moved")).toBe(1);
  });
});

describe("手动搬的、复制的（10.6）", { timeout: 30_000 }, () => {
  it("复制的（旧目录还在、没有标记）：停在 confirm_move；选「这是搬家」写 MOVED-TO.json、接着启动、做善后", async () => {
    const e = env();
    const A = join(e.root, "a");
    const B = join(e.root, "b");
    const a = makeApp(e, A);
    await a.start();
    await a.stop();
    cpSync(A, B, { recursive: true });
    const b = makeApp(e, B, { masterKeyFile: e.keyFor(A) });
    expect(b.dataDirService.needsConfirm).toBe(true);
    await b.start();
    expect(b.gate()).toBe("confirm_move");
    const cookie = await pair(b);
    const v = await call(b, "GET", "/api/v1/data-dir", { cookie });
    expect(v.json).toMatchObject({ gate: "confirm_move", confirmMove: { from: A } });
    // 命令都不收
    expect((await call(b, "PATCH", "/api/v1/settings", { cookie, body: { commandId: "c1" } })).status).toBe(423);
    const r = await call(b, "POST", "/api/v1/data-dir/confirm-move", { cookie, body: { moved: true } });
    expect(r.status).toBe(200);
    expect(r.json.moved).toBe(true);
    await b.whenOpen();
    expect(b.gate()).toBe("open");
    expect(readMovedTo(A)).toMatchObject({ moveId: r.json.moveId, to: B });
    expect(b.store.platformState("data_dir")).toMatchObject({ path: B, moveId: r.json.moveId, previous: [{ path: A }] });
    expect(b.dataDirService.denyReadExtra()).toEqual([{ path: A, kind: "dir" }]);
    expect(e.exits).toEqual([]);
  });

  it("复制的：选「不是」→ 退出 OpenDots，什么都不改", async () => {
    const e = env();
    const A = join(e.root, "a");
    const B = join(e.root, "b");
    const a = makeApp(e, A);
    await a.start();
    await a.stop();
    cpSync(A, B, { recursive: true });
    const b = makeApp(e, B, { masterKeyFile: e.keyFor(A) });
    await b.start();
    const cookie = await pair(b);
    const r = await call(b, "POST", "/api/v1/data-dir/confirm-move", { cookie, body: { moved: false } });
    expect(r.status).toBe(200);
    expect(e.exits).toHaveLength(1);
    expect(b.gate()).toBe("confirm_move");
    expect(readMovedTo(A)).toBeNull();
    expect(b.store.platformState("data_dir")?.path).toBe(A);
  });

  it("手动搬的（旧目录不在了）：自动善后；新位置没有主密钥时从旧目录对应的位置复制过来", async () => {
    const e = env();
    const A = join(e.root, "a");
    const B = join(e.root, "b");
    const a = makeApp(e, A);
    await a.start();
    const put = await a.run("user", { type: "secret.put", payload: { name: "K", ...a.vault.encrypt("s3cret") } });
    expect(put.status, JSON.stringify(put)).toBe("accepted");
    await a.stop();
    renameSync(A, B);
    expect(existsSync(e.keyFor(B))).toBe(false);
    const b = makeApp(e, B);
    expect(b.dataDirService.openKind).toBe("moved");
    await b.start();
    expect(b.gate()).toBe("open");
    expect(readFileSync(e.keyFor(B))).toEqual(readFileSync(e.keyFor(A)));
    expect(b.vault.reveal("K")).toBe("s3cret");
    const st = b.store.platformState("data_dir");
    expect(st).toMatchObject({ path: B, previous: [{ path: A, deletedAt: null }] });
    expect(st?.moveId).toMatch(/^mov_/);
    // 旧目录不在了：不用拒绝读取
    expect(b.dataDirService.denyReadExtra()).toEqual([]);
  });
});

describe("服务器上的工作区（m7-spec 12.5）", { timeout: 30_000 }, () => {
  it("搬家不复制、不核对、不 repair 服务器上的 worktree，哪怕路径和本机的数据目录同名；读模型里的路径不改", async () => {
    const e = env();
    const A = join(e.root, "a");
    const B = join(e.root, "b");
    const a0 = makeApp(e, A);
    await a0.start();
    // 服务器上的项目和 worktree 工作区：路径碰巧在本机的数据目录下，本机上并没有这个目录
    const remotePath = join(A, "worktrees", "prj_r", "ws_r");
    const bodies: EventBody[] = [
      { type: "machine.updated", payload: fx.machine() },
      { type: "project.created", payload: fx.project({ id: "prj_r", rootPath: "/srv/repo", machineId: "mch_1" }) },
      { type: "workspace.updated", payload: fx.workspace({ id: "ws_r", projectId: "prj_r", kind: "worktree", status: "ready", path: remotePath, machineId: "mch_1" }) },
    ];
    const projector = new Projector(a0.db);
    a0.db.tx(() => {
      bodies.forEach((body, i) => projector.apply(appendEvent(a0.db, { eventId: `evt_k2_${i}`, commandId: `cmd_k2_${i}`, occurredAt: "2026-11-29T00:00:00.000Z", body })));
    });
    expect(existsSync(remotePath)).toBe(false);
    await a0.stop();

    const { a, req } = await relocateViaHttp(e, A, B);
    const b = await restartInto(e, a, req);
    await b.start();
    expect(b.store.get("workspaces", "ws_r")?.path).toBe(remotePath);
    expect(b.store.get("workspaces", "ws_r")?.status).toBe("ready");
    expect(b.store.find("notifications", {}).map((n) => n.kind)).not.toContain("workspace_repair_failed");
  });
});
