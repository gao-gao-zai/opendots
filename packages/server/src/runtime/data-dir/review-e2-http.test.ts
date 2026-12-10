// SPDX-License-Identifier: GPL-3.0-or-later
// 审查用（E2 HTTP、关口、同进程重启）。
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { request as httpRequest } from "node:http";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createOpenDots, type OpenDots } from "../../app.ts";
import { createProcessManager } from "../../process/index.ts";
import { readRecord } from "./records.ts";
import { resolveStartupDataDir } from "./startup.ts";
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
  const root = realpathSync(mkdtempSync(join(tmpdir(), "od-rv-")));
  dirs.push(root);
  mkdirSync(join(root, "home"));
  return { root, configDir: join(root, "config"), exits: [], keyFor: (dir) => join(root, "keys", basename(dir), "master.key") };
}
function makeApp(e: Env, dataDir: string, hooks?: DataDirContext["hooks"]): OpenDots {
  const ctx: DataDirContext = {
    configDir: e.configDir,
    source: "default",
    masterKeyFileFor: e.keyFor,
    masterKeyFromEnv: false,
    requestExit: (r) => e.exits.push(r),
    ...(hooks ? { hooks } : {}),
  };
  const a = createOpenDots({
    dataDir,
    masterKeyFile: e.keyFor(dataDir),
    port: 0,
    hostEnv: { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: join(e.root, "home"), USERPROFILE: e.root },
    logger: QUIET,
    watchdog: false,
    createDriver: () => ({}) as never,
    processManager: (deps) => createProcessManager({ ...deps, linux: { force: "pgroup" } }),
    unlockedKey: null,
    dataDirContext: ctx,
  });
  apps.push(a);
  return a;
}
function call(
  a: OpenDots,
  method: string,
  path: string,
  opts: { cookie?: string; body?: unknown; origin?: string | null; auth?: string } = {},
): Promise<{ status: number; json: any }> {
  const port = a.http!.port;
  const headers: Record<string, string> = { Host: `127.0.0.1:${port}` };
  if (opts.cookie) headers.Cookie = opts.cookie;
  if (opts.auth) headers.Authorization = opts.auth;
  if (method !== "GET" && opts.origin !== null) headers.Origin = opts.origin ?? `http://127.0.0.1:${port}`;
  const data = opts.body === undefined ? undefined : JSON.stringify(opts.body);
  if (data !== undefined) headers["Content-Type"] = "application/json";
  return new Promise((resolve, reject) => {
    const req = httpRequest({ host: "127.0.0.1", port, method, path, headers, agent: false }, (res) => {
      let body = "";
      res.setEncoding("utf8");
      res.on("data", (c: string) => (body += c));
      res.on("end", () => {
        let j: any = null;
        try {
          j = body ? JSON.parse(body) : null;
        } catch {
          j = body;
        }
        resolve({ status: res.statusCode ?? 0, json: j });
      });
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

function pausedApp(e: Env, A: string) {
  let release!: () => void;
  const paused = new Promise<void>((r) => (release = r));
  let reached!: () => void;
  const atCopy = new Promise<void>((r) => (reached = r));
  const a = makeApp(e, A, {
    relocate: {
      copy: {
        afterCopy: async () => {
          reached();
          await paused;
        },
      },
    },
  });
  return { a, release, atCopy };
}

describe("review E2 http", { timeout: 30_000 }, () => {
  it("progress: once everything is copied, copiedBytes reaches the total (the database counts too)", async () => {
    const e = env();
    const A = join(e.root, "a");
    const B = join(e.root, "b");
    const { a, release, atCopy } = pausedApp(e, A);
    await a.start();
    const cookie = await pair(a);
    const r = await call(a, "POST", "/api/v1/data-dir/relocate", { cookie, body: { target: B } });
    expect(r.status, JSON.stringify(r.json)).toBe(202);
    await atCopy; // 复制已经做完（数据库 backup() 和所有文件），还没开始核对
    const v = await call(a, "GET", "/api/v1/data-dir", { cookie });
    release();
    const rel = v.json.relocation;
    expect(rel.phase).toBe("copying");
    expect(rel.copiedBytes / rel.totalBytes).toBeGreaterThan(0.9);
  });

  it("step 0 of another OpenDots start (same config dir, its own OPENDOTS_DATA_DIR) must not tear down a move that is still running", async () => {
    const e = env();
    const A = join(e.root, "a");
    const B = join(e.root, "b");
    const { a, release, atCopy } = pausedApp(e, A);
    await a.start();
    const cookie = await pair(a);
    const r = await call(a, "POST", "/api/v1/data-dir/relocate", { cookie, body: { target: B } });
    expect(r.status, JSON.stringify(r.json)).toBe(202);
    await atCopy;
    // 同一个用户又用 OPENDOTS_DATA_DIR 起了一个开发用的 OpenDots（10.1：开发和测试用），配置目录是同一个；
    // 还有直接又启动了一次的（同一个默认数据目录）。审查原来断言"回滚了 0 个"；按修法（旧目录的实例锁被占着就一律不动、
    // 拒绝启动）改成断言拒绝启动、什么都没改。
    const starts = [{ OPENDOTS_DATA_DIR: join(e.root, "dev") }, {}].map((env) => {
      try {
        return resolveStartupDataDir({ env, home: join(e.root, "home"), configDir: e.configDir });
      } catch (err) {
        return err;
      }
    });
    const recAfterOther = readRecord(e.configDir, r.json.moveId)?.state;
    const bAfterOther = existsSync(B);
    release();
    await a.dataDirService.relocationSettled();
    const req = await a.restartRequested;
    for (const other of starts) expect(String((other as Error).message)).toMatch(/另一个 OpenDots 正在搬数据目录/);
    expect(bAfterOther).toBe(true);
    expect(recAfterOther).toBe("copying");
    // 那边的搬家照常做完
    expect(req.dataDir).toBe(B);
    expect(readRecord(e.configDir, r.json.moveId)?.state).toBe("switched");
  });
});
