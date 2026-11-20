// SPDX-License-Identifier: GPL-3.0-or-later
// Codex 的检测经进程管理器起（m6-checks F11、m6-spec 4.5）：app.ts 给 Codex 驱动接上 managedProbeSpawn 以后，
// `codex --version`、`codex login status`、短命的 app-server 都登记成 owner_kind=runtime、owner 是 rt:codex 的进程，
// 放进自己的容器（Linux 上用进程组方式，不碰 systemd；Windows 上进 odjob 的 Job，带 windowsHide）。
// 真起进程：假的 codex 是一个 sh 脚本，记下每次的参数；不联网、不调模型。
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { CODEX_RUNTIME_ID } from "@opendots/contracts";
import { createOpenDots, type OpenDots } from "../app.ts";
import { createProcessManager } from "../process/index.ts";

const dirs: string[] = [];
const apps: OpenDots[] = [];
afterEach(async () => {
  for (const a of apps.splice(0)) await a.stop().catch(() => {});
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

/** 假的 codex：记下参数；--version、login status 照真的格式回；app-server 马上退出（模型列表读不到，检测照样有结果）。 */
function fakeCodex(root: string): { bin: string; log: string } {
  const bin = join(root, "bin", "codex");
  const log = join(root, "codex-calls.log");
  mkdirSync(join(root, "bin"), { recursive: true });
  writeFileSync(
    bin,
    [
      "#!/bin/sh",
      `echo "$*" >> '${log}'`,
      'case "$1" in',
      '  --version) echo "codex-cli 0.169.0" ;;',
      '  login) echo "Logged in using ChatGPT" ;;',
      "  *) exit 3 ;;",
      "esac",
      "",
    ].join("\n"),
  );
  chmodSync(bin, 0o755);
  return { bin, log };
}

function waitFor(a: OpenDots, what: string, cond: () => boolean, ms = 20_000): Promise<void> {
  if (cond()) return Promise.resolve();
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      off();
      reject(new Error(`等不到：${what}`));
    }, ms);
    const off = a.bus.subscribe(() => {
      if (!cond()) return;
      clearTimeout(timer);
      off();
      resolve();
    });
  });
}

describe.skipIf(process.platform === "win32")("Codex 的检测经进程管理器起（m6-checks F11）", () => {
  it("启动时的检测：每个检测进程都登记成 rt:codex 的 runtime 进程、在自己的进程组里，跑完记为 exited", async () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), "od-codex-probe-")));
    dirs.push(root);
    mkdirSync(join(root, "home"), { recursive: true });
    const codex = fakeCodex(root);
    const a = createOpenDots({
      dataDir: join(root, "data"),
      masterKeyFile: join(root, "keys", "master.key"),
      port: null,
      hostEnv: { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: join(root, "home") },
      logger: { info() {}, warn() {}, error() {} },
      watchdog: false,
      // 不换驱动：用真的 createCodexDriver，只把 codex 换成假的脚本
      codexBinary: codex.bin,
      fetch: (() => Promise.reject(new Error("测试里不连网"))) as typeof globalThis.fetch,
      processManager: (deps) => createProcessManager({ ...deps, linux: { force: "pgroup" } }),
    });
    apps.push(a);
    await a.start();
    await waitFor(a, "Codex 的检测跑完", () => a.store.system()?.codex.version === "0.169.0");

    const calls = readFileSync(codex.log, "utf8").trim().split("\n");
    expect(calls).toContain("--version");
    expect(calls.some((c) => c.startsWith("login status"))).toBe(true);
    expect(calls.some((c) => c.startsWith("app-server"))).toBe(true);

    const probes = a.store.find("processes", {}).filter((p) => p.ownerKind === "runtime" && p.ownerId === CODEX_RUNTIME_ID);
    // 每次调用 codex 都是一个登记过的进程（不是直接 spawn 的）
    expect(probes.length).toBe(calls.length);
    for (const p of probes) {
      expect(p).toMatchObject({ ownerKind: "runtime", ownerId: CODEX_RUNTIME_ID, agentId: null });
      expect(p.container).toMatch(/^pgid:\d+$/);
    }
    await waitFor(a, "检测进程都结束", () =>
      a.store.find("processes", {}).filter((p) => p.ownerId === CODEX_RUNTIME_ID).every((p) => p.status === "exited"),
    );
  }, 60_000);
});
