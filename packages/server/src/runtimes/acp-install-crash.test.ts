// SPDX-License-Identifier: GPL-3.0-or-later
// 平台在安装 ACP 条目的中途崩溃（finally 没跑），重启后重装：上一次的 .staging-…、.download-… 在锁里、开装前清掉；
// 版本号命名的正式目录、别的东西不碰。
import { mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AgentRuntime, DEEPSEEK_HARNESS_RUNTIME_ID } from "@opendots/contracts";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { AcpInstallDeps, SpawnInstall } from "./acp-install.ts";

let dataDir: string;
beforeEach(async () => {
  dataDir = await mkdtemp(join(tmpdir(), "acp-install-crash-"));
});
afterEach(async () => {
  await rm(dataDir, { recursive: true, force: true });
});

const dsh = AgentRuntime.parse({
  id: DEEPSEEK_HARNESS_RUNTIME_ID,
  kind: "acp",
  name: "DeepSeek Harness",
  source: "builtin",
  enabled: false,
  accountId: "acc:test",
  launch: { command: "dsh", args: ["--profile", "acp"] },
  status: { state: "unknown" },
  createdAt: "2026-11-18T00:00:00.000Z",
  updatedAt: "2026-11-18T00:00:00.000Z",
});

/** 在 --prefix 下摆出装好的 dsh。 */
async function lay(prefix: string): Promise<void> {
  const pkg = join(prefix, "node_modules", "@deepseek-ai", "dsh");
  await mkdir(join(pkg, "lib"), { recursive: true });
  await writeFile(join(pkg, "package.json"), JSON.stringify({ name: "@deepseek-ai/dsh", bin: { dsh: "lib/bin.js" } }));
  await writeFile(join(pkg, "lib", "bin.js"), "#!/usr/bin/env node\n");
}

function deps(spawnInstall: SpawnInstall): AcpInstallDeps {
  return {
    dataDir,
    npm: { command: "node", args: [] },
    fetch: async () => ({ ok: false, status: 404, json: async () => ({}), arrayBuffer: async () => new ArrayBuffer(0) }),
    spawnInstall,
    log: () => {},
    platform: "linux",
    arch: "x64",
    libc: "glibc",
  };
}

it("安装中途崩溃、重启后重装：上一次的暂存、下载目录被清掉，只剩装好的一份；别的目录不碰", async () => {
  const first = await import("./acp-install.ts");
  let wrote!: () => void;
  const halfway = new Promise<void>((r) => (wrote = r));
  const hang: SpawnInstall = async (_cmd, args) => {
    await lay(args[args.indexOf("--prefix") + 1]!);
    wrote();
    return new Promise(() => {});
  };
  void first.installAcpRuntime(dsh, deps(hang));
  await halfway;
  const root = join(dataDir, "acp", "deepseek-harness");
  // binary 安装崩溃时留下的下载目录，和不该碰的目录。
  await mkdir(join(root, ".download-0123456789ab", "x"), { recursive: true });
  await mkdir(join(root, "0.1.0", "x"), { recursive: true });
  await mkdir(join(root, ".keep-me"), { recursive: true });

  vi.resetModules();
  const second = await import("./acp-install.ts");
  const ok: SpawnInstall = async (_cmd, args) => {
    await lay(args[args.indexOf("--prefix") + 1]!);
    return { code: 0, stdout: "", stderr: "" };
  };
  const r = await second.installAcpRuntime(dsh, deps(ok));
  expect(r.ok).toBe(true);
  expect((await readdir(root)).sort()).toEqual([".keep-me", "0.1.0", second.DSH_INSTALL_VERSION].sort());
});
