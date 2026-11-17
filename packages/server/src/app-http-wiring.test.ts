// SPDX-License-Identifier: GPL-3.0-or-later
// app.ts 接给 HTTP 层的几处，走 createOpenDots 起的真服务（只监听 127.0.0.1，不联网）：
// - 清除泄露（secret.purge_leak）的回调接的是 purgeLeakEverywhere：信息搜集任务目录正写到一半时，排进写入队列的改写
//   做完之后才提交命令、发布 leak.purged（m2-spec 7.7）；
// - `/info-tasks/:id/pages` 列的是盘上实际存下的网页（抓取失败的占了编号、计入 pagesFetched，但没有文件）。
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { request as httpRequest } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { emptyInfoUsage, type InfoPageSummary } from "@opendots/contracts";
import { createOpenDots, purgeIncompleteError, type OpenDots } from "./app.ts";
import { InfoTaskFiles } from "./info/files.ts";
import { makeInfoTask } from "./info/testing/fixtures.ts";
import { createProcessManager } from "./process/index.ts";
import { Projector } from "./store/projector.ts";

const QUIET = { info() {}, warn() {}, error() {} };
const T0 = "2026-01-01T00:00:00.000Z";

let app: OpenDots | null = null;
const dirs: string[] = [];
afterEach(async () => {
  await app?.stop();
  app = null;
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

/** 起一个只有 HTTP 的服务：没有 Codex（探测失败只记日志）、不开看门狗，进程隔离用进程组（不碰 systemd）。 */
async function startApp(): Promise<OpenDots> {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "od-app-http-")));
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
  });
  app = a;
  await a.start();
  return a;
}

function call(a: OpenDots, method: string, path: string, opts: { cookie?: string; body?: unknown } = {}): Promise<{ status: number; headers: Record<string, unknown>; body: string }> {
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
      res.on("end", () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body }));
    });
    req.on("error", reject);
    if (data !== undefined) req.write(data);
    req.end();
  });
}

async function pair(a: OpenDots): Promise<string> {
  const link = new URL(a.pairing!.issue());
  const res = await call(a, "GET", link.pathname + link.search);
  expect(res.status).toBe(302);
  return String((res.headers["set-cookie"] as string[])[0]).split(";")[0]!;
}

describe("清除泄露：HTTP 接口经 app.ts 接上的回调", () => {
  it("任务目录正写到一半时清除：等排进写入队列的改写做完，才提交命令、发布 leak.purged", async () => {
    const a = await startApp();
    const cookie = await pair(a);
    const leak = "APP-HTTP-LEAK-86420";
    const files = new InfoTaskFiles(a.paths.dataDir, "inf_live", () => T0);
    const line = (tool: string, q: string) => ({ tool, params: { q }, resultChars: 0, durationMs: 0, outbound: true, error: null });
    files.log(line("a", `一 ${leak}`));
    await files.flush();

    // Dot 运行时开始清除时，这个任务目录正好有一步写到一半：appendFile 发出去了（写的还是带泄露值的原文），还没写完。
    // 从这里到改写 info/ 之间只有微任务，真的写盘要等事件循环下一轮，所以清除时它一定还在写。
    const realPurge = a.dots.purgeLeak.bind(a.dots);
    vi.spyOn(a.dots, "purgeLeak").mockImplementation(((commandId: string, rewrite: () => unknown) => {
      files.log(line("b", `二 ${leak}`));
      return realPurge(commandId, rewrite);
    }) as typeof a.dots.purgeLeak);
    // 改写 info/ 时先给活着的写入者登记泄露值：记下那一刻它是不是正写到一半（确认走的是排队改写这条路）。
    let busyAtPurge: boolean | null = null;
    const addLeaked = files.addLeaked.bind(files);
    files.addLeaked = (r) => {
      busyAtPurge ??= files.busy;
      addLeaked(r);
    };
    // leak.purged 是提交命令时同步发布的：在那一刻读盘。回调不等写入队列时，命令在 appendFile 写完之前就提交了，
    // 排在它后面的改写还没做，第一行还带着泄露值。
    let atPurged: string | null = null;
    const off = a.bus.subscribe((e) => {
      if (e.body.type === "leak.purged") atPurged = readFileSync(join(files.dir, "log.jsonl"), "utf8");
    });
    try {
      const res = await call(a, "POST", "/api/v1/maintenance/purge-leak", { cookie, body: { commandId: "cmd:test:purge-live-info", values: [leak] } });
      expect(res.status, res.body).toBe(200);
      expect(busyAtPurge).toBe(true);
      expect(atPurged).not.toBeNull();
      expect(atPurged).not.toContain(leak);
      expect(atPurged!.split("\n").filter(Boolean)).toHaveLength(2);
      expect(atPurged).toContain("‹secret:leaked›");
    } finally {
      off();
      await files.close();
    }
    const text = readFileSync(join(files.dir, "log.jsonl"), "utf8");
    expect(text).not.toContain(leak);
    expect(text.split("\n").filter(Boolean)).toHaveLength(2);
  });
});

describe("清除泄露：记忆仓库没重建完（审查 leak-purge-error-swallowed）", () => {
  it("回 409 invalid_state 和原话（不是笼统的内部错误）；不提交命令、不发布 leak.purged", async () => {
    const a = await startApp();
    const cookie = await pair(a);
    const realPurge = a.dots.purgeLeak.bind(a.dots);
    // 改写库和文件之后、重建某个仓库失败（比如 Windows 上 EBUSY）：purgeLeakEverywhere 抛的就是这个
    vi.spyOn(a.dots, "purgeLeak").mockImplementation(((commandId: string) =>
      realPurge(commandId, () => {
        throw purgeIncompleteError([{ scope: "dot_x", error: "EBUSY: resource busy or locked" }]);
      })) as typeof a.dots.purgeLeak);
    let purged = 0;
    const off = a.bus.subscribe((e) => {
      if (e.body.type === "leak.purged") purged++;
    });
    try {
      const res = await call(a, "POST", "/api/v1/maintenance/purge-leak", { cookie, body: { commandId: "cmd:test:purge-incomplete", values: ["LEAK-1234567"] } });
      expect(res.status, res.body).toBe(409);
      expect(JSON.parse(res.body)).toEqual({
        error: {
          code: "invalid_state",
          message: "记忆仓库的 git 历史没有清干净（dot_x：EBUSY: resource busy or locked），请再清除一次",
          details: { failedScopes: ["dot_x"] },
        },
      });
      expect(purged).toBe(0);
      expect(a.store.receipt("cmd:test:purge-incomplete")).toBeNull();
    } finally {
      off();
    }
  });
});

describe("存下的网页列表：HTTP 接口经 app.ts 接上的 listDir 读真的目录", () => {
  it("第 1 次抓取失败（占了编号、没存）、第 2 次存下了：只列第 2 页；还没有网页时是空列表", async () => {
    const a = await startApp();
    const cookie = await pair(a);
    // 读模型里造两个信息搜集任务（运行器写的文件布局见 info/files.ts）
    const done = makeInfoTask({ id: "inf_pages", status: "completed", logFile: "info/inf_pages/log.jsonl", usage: { ...emptyInfoUsage(), pagesFetched: 2 } });
    const fresh = makeInfoTask({ id: "inf_fresh", status: "queued", logFile: null });
    const projector = new Projector(a.db);
    a.db.tx(() => {
      for (const t of [done, fresh]) projector.apply({ sequence: 0, occurredAt: T0, body: { type: "info_task.updated", payload: t } });
    });
    const pages = join(a.paths.dataDir, "info", "inf_pages", "pages");
    mkdirSync(pages, { recursive: true });
    writeFileSync(join(pages, "2.md"), "# 能打开的\n");
    writeFileSync(join(pages, "2.json"), `${JSON.stringify({ n: 2, url: "https://ok.example/", finalUrl: "https://ok.example/final", title: "能打开的" })}\n`);

    const listed = await call(a, "GET", "/api/v1/info-tasks/inf_pages/pages", { cookie });
    expect(listed.status, listed.body).toBe(200);
    const items = (JSON.parse(listed.body) as { items: InfoPageSummary[] }).items;
    expect(items).toEqual([{ n: 2, url: "https://ok.example/final", title: "能打开的" }]);
    for (const { n } of items) expect((await call(a, "GET", `/api/v1/info-tasks/inf_pages/pages/${n}`, { cookie })).status).toBe(200);
    expect((await call(a, "GET", "/api/v1/info-tasks/inf_pages/pages/1", { cookie })).status).toBe(404);
    expect(JSON.parse((await call(a, "GET", "/api/v1/info-tasks/inf_fresh/pages", { cookie })).body)).toEqual({ items: [], nextCursor: null });
  });
});
