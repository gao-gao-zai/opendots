// SPDX-License-Identifier: GPL-3.0-or-later
// GET /system 的 tray（m6-spec 10.1）：经 createOpenDots 的 trayInfo 传进去，每次读现取；没给（终端里跑）是 {connected: false, trayVersion: null}。
// 托盘那边的 connected、trayVersion 怎么算在 tray-http.test.ts（TrayServices.trayInfo），真的 main.ts 接上在场景 162。
// 走 createOpenDots 起的真服务（只监听 127.0.0.1，端口 0，不联网，不起 Codex，进程隔离用进程组）。
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createOpenDots, type OpenDots, type OpenDotsOptions } from "../app.ts";
import { createProcessManager } from "../process/index.ts";

const QUIET = { info() {}, warn() {}, error() {} };

const apps: OpenDots[] = [];
const dirs: string[] = [];
afterEach(async () => {
  for (const a of apps.splice(0)) await a.stop().catch(() => {});
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function makeApp(o: Pick<OpenDotsOptions, "trayInfo"> = {}): OpenDots {
  const r = realpathSync(mkdtempSync(join(tmpdir(), "od-system-tray-")));
  dirs.push(r);
  const a = createOpenDots({
    dataDir: join(r, "data"),
    masterKeyFile: join(r, "keys", "master.key"),
    port: 0,
    hostEnv: { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: join(r, "home"), USERPROFILE: join(r, "home") },
    logger: QUIET,
    watchdog: false,
    createDriver: () => ({}) as never,
    processManager: (deps) => createProcessManager({ ...deps, linux: { force: "pgroup" } }),
    ...o,
  });
  apps.push(a);
  return a;
}

/** 配对一个浏览器（终端模式的带码链接），带会话 Cookie 读 GET /api/v1/system。 */
async function getSystem(a: OpenDots): Promise<{ tray?: unknown }> {
  const pair = await fetch(a.pairing!.issue(), { redirect: "manual" });
  expect(pair.status).toBe(302);
  const cookie = pair.headers.getSetCookie().map((c) => c.split(";")[0]).join("; ");
  const res = await fetch(`http://127.0.0.1:${a.http!.port}/api/v1/system`, { headers: { cookie } });
  expect(res.status).toBe(200);
  return (await res.json()) as { tray?: unknown };
}

describe("GET /system 的 tray", () => {
  it("没给 trayInfo（终端里跑，没有托盘）：{connected: false, trayVersion: null}", async () => {
    const a = makeApp();
    await a.start();
    expect((await a.systemInfo()).tray).toEqual({ connected: false, trayVersion: null });
    expect((await getSystem(a)).tray).toEqual({ connected: false, trayVersion: null });
  });

  it("给了 trayInfo：每次读现取（托盘连上、报了版本、断了，都跟着变）", async () => {
    const st = { connected: true, trayVersion: null as string | null };
    const a = makeApp({ trayInfo: () => ({ ...st }) });
    await a.start();
    expect((await a.systemInfo()).tray).toEqual({ connected: true, trayVersion: null });
    st.trayVersion = "0.6.0";
    expect((await getSystem(a)).tray).toEqual({ connected: true, trayVersion: "0.6.0" });
    st.connected = false;
    expect((await a.systemInfo()).tray).toEqual({ connected: false, trayVersion: "0.6.0" });
  });
});
