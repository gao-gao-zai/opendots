// SPDX-License-Identifier: GPL-3.0-or-later
// 整体审查（并发和重启）：平台在安装 Claude Agent SDK 的中途崩溃，重启后 runtime.install 照常重跑（不绑定进程）。
// 上一次装到一半的暂存目录（npm 装的 SDK 带 claude 程序，几百 MB）没有人删：重跑成功以后它还留在数据目录里。
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { AgentRuntime } from "@opendots/contracts";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { ClaudeSpawnInstall } from "./claude-install.ts";

let dataDir: string;
beforeEach(() => {
  dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "od-claude-install-crash-"));
});
afterEach(() => {
  fs.rmSync(dataDir, { recursive: true, force: true });
});

const runtime = AgentRuntime.parse({
  id: "rt:claude",
  kind: "claude",
  name: "claude",
  source: "builtin",
  enabled: false,
  accountId: "acc:claude",
  claude: { auth: "api_key", configDir: null, executable: null },
  status: { state: "not_installed" },
  createdAt: "2026-11-18T00:00:00.000Z",
  updatedAt: "2026-11-18T00:00:00.000Z",
});

/** 在 --prefix 下摆出装好的样子（带 SDK 自带的 claude 程序）。 */
function lay(prefix: string): void {
  const pkg = path.join(prefix, "node_modules", "@anthropic-ai", "claude-agent-sdk");
  fs.mkdirSync(pkg, { recursive: true });
  fs.writeFileSync(path.join(pkg, "package.json"), JSON.stringify({ name: "@anthropic-ai/claude-agent-sdk", version: "0.3.326" }));
  fs.writeFileSync(path.join(pkg, "sdk.mjs"), "");
  const native = path.join(prefix, "node_modules", "@anthropic-ai", `claude-agent-sdk-${process.platform}-${process.arch}`);
  fs.mkdirSync(native, { recursive: true });
  fs.writeFileSync(path.join(native, "claude"), Buffer.alloc(1024 * 1024));
}

it("安装中途崩溃、重启后重跑安装：上一次的暂存目录被清掉，数据目录里只剩装好的一份", async () => {
  // 第一次（崩溃前的那个平台进程）：npm 写了一半就再也没有返回（进程没了，finally 不会跑）。
  const first = await import("./claude-install.ts");
  let wrote!: () => void;
  const halfway = new Promise<void>((r) => (wrote = r));
  const hang: ClaudeSpawnInstall = async (_cmd, args) => {
    lay(args[args.indexOf("--prefix") + 1]!);
    wrote();
    return new Promise(() => {});
  };
  void first.installClaudeSdk(runtime, { dataDir, npm: { command: "node", args: [] }, spawnInstall: hang, log: () => {} });
  await halfway;

  // 重启：新的平台进程（模块状态是新的），runtime.install 重跑，这次装好了。
  vi.resetModules();
  const second = await import("./claude-install.ts");
  const ok: ClaudeSpawnInstall = async (_cmd, args) => {
    lay(args[args.indexOf("--prefix") + 1]!);
    return { code: 0, stdout: "", stderr: "" };
  };
  const r = await second.installClaudeSdk(runtime, { dataDir, npm: { command: "node", args: [] }, spawnInstall: ok, log: () => {} });
  expect(r.ok).toBe(true);
  expect(second.findClaudeSdk(dataDir)).toBe(second.claudeSdkEntry(dataDir));

  const left = fs.readdirSync(path.join(dataDir, "claude-sdk"));
  expect(left, `claude-sdk/ 下留着：${left.join("、")}`).toEqual(["0.3.326"]);
});
