// SPDX-License-Identifier: GPL-3.0-or-later
// Pure Node fixtures: no SDK import, model, external API, or inherited credentials.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createOdjobProvider } from "../../server/src/process/windows.ts";
import { bounded } from "../../claude-runner/test/real-sdk/isolated-test.ts";
import { spawnTestTree } from "../src/real-sdk-process-tree.ts";

async function until(check: () => boolean): Promise<void> {
  const deadline = Date.now() + 10_000;
  while (!check()) {
    if (Date.now() >= deadline) throw new Error("等待进程 fixture 状态超时");
    await new Promise<void>((resolve) => setTimeout(resolve, 20));
  }
}

function running(pid: number): boolean {
  try { process.kill(pid, 0); return true; }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ESRCH") return false;
    throw error;
  }
}

describe.skipIf(process.platform !== "win32")("SDK 测试的 Windows Job 容器（纯进程 fixture）", () => {
  let root: string;
  let env: Record<string, string>;
  let odjobPath: string;
  beforeAll(async () => {
    root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "od-test-tree-")));
    const temporary = path.join(root, "tmp");
    fs.mkdirSync(temporary);
    env = { HOME: root, USERPROFILE: root, TMP: temporary, TEMP: temporary, TMPDIR: temporary,
      APPDATA: path.join(root, "appdata"), LOCALAPPDATA: path.join(root, "localappdata"), SystemRoot: process.env.SystemRoot ?? "C:\\Windows" };
    // Compile once for both cases using the same trusted provider as the real SDK test.
    odjobPath = await createOdjobProvider({ dataDir: root, hostEnv: env })();
    fs.writeFileSync(path.join(root, "leaf.cjs"), String.raw`
const fs = require("node:fs");
setInterval(() => {}, 1000);
fs.writeFileSync(process.argv[2] + ".tmp", String(process.pid));
fs.renameSync(process.argv[2] + ".tmp", process.argv[2]);
`);
    fs.writeFileSync(path.join(root, "root.cjs"), String.raw`
const fs = require("node:fs");
const { spawn } = require("node:child_process");
const [leaf, record, mode] = process.argv.slice(2);
const child = spawn(process.execPath, [leaf, record + ".child"], { stdio: "ignore", windowsHide: true });
child.once("error", () => process.exit(2));
const deadline = Date.now() + 10000;
const timer = setInterval(() => {
  if (!fs.existsSync(record + ".child")) {
    if (Date.now() >= deadline) process.exit(3);
    return;
  }
  const pid = Number(fs.readFileSync(record + ".child", "utf8"));
  process.kill(pid, 0); // Prove the long-lived child started before the root exits.
  fs.writeFileSync(record + ".tmp", JSON.stringify({ rootPid: process.pid, childPid: pid }));
  fs.renameSync(record + ".tmp", record);
  clearInterval(timer);
  if (mode === "exit") process.exit(0);
  setInterval(() => {}, 1000);
}, 20);
`);
  }, 240_000);
  afterAll(() => { if (root) fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); });

  for (const mode of ["exit", "hang"] as const) {
    it(mode === "exit" ? "根先退出时清理仍存活的后代，再报告退出" : "watchdog 关闭 odjob 后，根与后代均被 Job 终止", async () => {
      const record = path.join(root, `record-${mode}.json`);
      const tree = await spawnTestTree({ argv: [process.execPath, path.join(root, "root.cjs"), path.join(root, "leaf.cjs"), record, mode], cwd: root, env, dataDir: root, odjobPath });
      let stderr = "";
      tree.child.stderr.on("data", (chunk: Buffer) => { stderr += chunk.toString("utf8"); });
      tree.child.stdout.resume();
      try {
        if (mode === "exit") expect(await bounded(tree.exited, 15_000, "根退出与后代清理"), stderr).toBe(0);
        else await until(() => fs.existsSync(record));
        const pids = JSON.parse(fs.readFileSync(record, "utf8")) as { rootPid: number; childPid: number };
        expect(pids.rootPid).toBeGreaterThan(0);
        expect(pids.childPid).toBeGreaterThan(0);
        expect(pids.rootPid).not.toBe(tree.child.pid); // The tracked process is odjob, not the root.
        expect(stderr).toMatch(/ODJOB1 ok /);
        if (mode === "hang") {
          expect(running(pids.rootPid)).toBe(true);
          expect(running(pids.childPid)).toBe(true);
          // Same cleanup invoked by the SDK test's watchdog finally.
          await tree.terminate();
        }
        await until(() => !running(pids.rootPid) && !running(pids.childPid));
      } finally {
        try { await tree.terminate(); }
        finally { tree.child.stdout.destroy(); tree.child.stderr.destroy(); }
      }
    }, 45_000);
  }
});
