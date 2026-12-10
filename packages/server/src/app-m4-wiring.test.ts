// SPDX-License-Identifier: GPL-3.0-or-later
// app.ts 里里程碑 4 的接线（m4-spec 2.5、9.2、13.1、第 15 节第 17 条）：模型接口代理随平台起停；启动时补齐内置条目；
// 代理令牌和密钥一样在进事件、日志之前脱敏；按条目取驱动。不起 HTTP、不联网、不调模型。
import { mkdtempSync, realpathSync, rmSync, statSync } from "node:fs";
import { request as httpRequest } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BUILTIN_RUNTIME_IDS, CODEX_RUNTIME_ID } from "@opendots/contracts";
import { afterEach, describe, expect, it } from "vitest";
import { createOpenDots, type OpenDots } from "./app.ts";
import { agentStateRoot } from "./agents/dirs.ts";
import { createProcessManager } from "./process/index.ts";
import { EffectFatalError } from "./types.ts";

const dirs: string[] = [];
let app: OpenDots | null = null;
afterEach(async () => {
  await app?.stop();
  app = null;
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

async function startApp(): Promise<{ app: OpenDots; warns: string[] }> {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "od-app-m4-")));
  dirs.push(root);
  const warns: string[] = [];
  const a = createOpenDots({
    dataDir: join(root, "data"),
    masterKeyFile: join(root, "keys", "master.key"),
    port: null,
    hostEnv: { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: join(root, "home"), USERPROFILE: join(root, "home") },
    logger: { info() {}, warn: (m) => warns.push(m), error() {} },
    watchdog: false,
    // 没有 Codex：探测失败只记日志
    createDriver: () => ({}) as never,
    // 测试里不连网
    fetch: (() => Promise.reject(new Error("测试里不连网"))) as typeof globalThis.fetch,
    // 进程隔离用进程组（不碰 systemd）
    processManager: (deps) => createProcessManager({ ...deps, linux: { force: "pgroup" } }),
  });
  app = a;
  await a.start();
  return { app: a, warns };
}

function get(port: number, path: string): Promise<number> {
  return new Promise((resolve, reject) => {
    const req = httpRequest({ host: "127.0.0.1", port, method: "GET", path, headers: { Host: `127.0.0.1:${port}` }, agent: false }, (res) => {
      res.resume();
      res.on("end", () => resolve(res.statusCode ?? 0));
    });
    req.on("error", reject);
    req.end();
  });
}

describe("里程碑 4 的接线", () => {
  it("启动时起模型接口代理（只在 127.0.0.1）、补齐内置条目；状态目录先建好、只给自己；停止时关掉代理", async () => {
    const { app: a, warns } = await startApp();
    const port = a.modelProxy.port;
    expect(port).toBeGreaterThan(0);
    expect(a.modelProxy.baseUrl("rt:claude")).toBe(`http://127.0.0.1:${port}/p/rt:claude`);
    // 不带令牌：401（代理在听，没有往外转）
    expect(await get(port, "/p/rt:claude/v1/models")).toBe(401);
    // 启动时补齐了三个内置条目，没有被拒绝
    expect(a.store.find("agentRuntimes", {}, { orderBy: "createdAt" }).map((r) => r.id).sort()).toEqual([...BUILTIN_RUNTIME_IDS].sort());
    expect(warns.filter((w) => w.includes("被拒绝"))).toEqual([]);
    expect(statSync(agentStateRoot(a.paths.dataDir)).isDirectory()).toBe(true);
    if (process.platform !== "win32") expect(statSync(agentStateRoot(a.paths.dataDir)).mode & 0o777).toBe(0o700);

    await a.stop();
    app = null;
    await expect(get(port, "/p/rt:claude/v1/models")).rejects.toThrow(/ECONNREFUSED/);
  });

  it("代理令牌进事件之前换成占位符（作废了的也是）", async () => {
    const { app: a } = await startApp();
    const live = a.proxyTokens.issue("ag_1", 1, "rt:claude");
    const revoked = a.proxyTokens.issue("ag_2", 1, "rt:claude");
    a.proxyTokens.revokeAgent("ag_2");
    const r = await a.run("user", { type: "project.create", payload: { name: `p ${live} ${revoked}`, rootPath: "/nonexistent/od-m4" } });
    expect(r.status).toBe("accepted");
    const p = a.store.find("projects", {})[0]!;
    expect(p.name).not.toContain(live);
    expect(p.name).not.toContain(revoked);
    expect(p.name).toBe("p ‹secret:proxy-token› ‹secret:proxy-token›");
  });

  it("按条目取驱动：rt:codex 给 Codex 的（带沙箱就绪等待）；不存在的条目 config_mismatch；systemInfo 带 runtimes", async () => {
    const { app: a } = await startApp();
    expect(a.drivers.driverFor(CODEX_RUNTIME_ID, null)).toBeDefined();
    let err: unknown = null;
    try {
      a.drivers.driverFor("rt:acp:nope", null);
    } catch (e) {
      err = e;
    }
    expect(err).toBeInstanceOf(EffectFatalError);
    expect((err as EffectFatalError).failureKind).toBe("config_mismatch");
    expect(Array.isArray((await a.systemInfo()).runtimes)).toBe(true);
  });
});
