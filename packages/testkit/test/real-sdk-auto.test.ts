// SPDX-License-Identifier: GPL-3.0-or-later
// GPL platform containment stays in this parent process. Only the MIT child loads
// the SDK; its Messages API is a local fake and never forwards to a real model.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { nativeAutoVersionProblem } from "../../claude-runner/src/native-auto-compat.ts";
import { bounded, isolatedEnv } from "../../claude-runner/test/real-sdk/isolated-test.ts";
import { realSdkEntry } from "../../claude-runner/test/real-sdk/sdk-entry.ts";
import { spawnTestTree } from "../src/real-sdk-process-tree.ts";

const SDK_ENTRY = realSdkEntry();
const SDK_OPT_IN = process.env.OPENDOTS_CLAUDE_SDK_DIR !== undefined;
const ISOLATED = process.env.OPENDOTS_CLAUDE_AUTO_ISOLATED === "1";
const EXPECTED_SDK = process.env.OPENDOTS_CLAUDE_EXPECTED_SDK_VERSION ?? "0.3.326";
const EXPECTED_CLI = process.env.OPENDOTS_CLAUDE_EXPECTED_CLI_VERSION ?? "2.1.326";

describe.skipIf(!SDK_OPT_IN || ISOLATED)("真 SDK auto 隔离宿主", () => {
  it("在无凭据、无代理的临时 HOME 子进程中执行全部兼容用例", async () => {
    expect(SDK_ENTRY, "已显式设置 OPENDOTS_CLAUDE_SDK_DIR，但目录中未找到 Claude SDK sdk.mjs；不能以跳过冒充兼容成功").not.toBeNull();
    expect(process.env.OPENDOTS_CLAUDE_EXPECTED_SDK_VERSION === undefined, "覆盖版本时必须同时指定预期 SDK 与 CLI 版本").toBe(process.env.OPENDOTS_CLAUDE_EXPECTED_CLI_VERSION === undefined);
    expect(nativeAutoVersionProblem({ sdkVersion: EXPECTED_SDK, cliVersion: EXPECTED_CLI }), "预期组合必须处于生产兼容范围内").toBeNull();
    const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "od-auto-host-")));
    const repo = fileURLToPath(new URL("../../../", import.meta.url));
    const test = path.join(repo, "packages", "claude-runner", "test", "real-sdk-auto-inner.test.ts");
    const env = { ...isolatedEnv(home), OPENDOTS_CLAUDE_AUTO_ISOLATED: "1", OPENDOTS_CLAUDE_AUTO_ROOT: home, OPENDOTS_CLAUDE_SDK_DIR: path.dirname(SDK_ENTRY!),
      OPENDOTS_CLAUDE_EXPECTED_SDK_VERSION: EXPECTED_SDK, OPENDOTS_CLAUDE_EXPECTED_CLI_VERSION: EXPECTED_CLI, NO_COLOR: "1", FORCE_COLOR: "0" };
    let tree: Awaited<ReturnType<typeof spawnTestTree>> | undefined;
    let output = "";
    try {
      // Windows may compile the existing odjob wrapper before starting the child.
      tree = await spawnTestTree({ argv: [process.execPath, path.join(repo, "node_modules", "vitest", "vitest.mjs"), "run", test, "--maxWorkers=1"], cwd: repo, env, dataDir: home });
      tree.child.stdout.on("data", (chunk: Buffer) => { output = (output + chunk.toString("utf8")).slice(-40_000); });
      tree.child.stderr.on("data", (chunk: Buffer) => { output = (output + chunk.toString("utf8")).slice(-40_000); });
      // This watchdog fires before Vitest's limit and always cleans the child tree.
      const code = await bounded(tree.exited, 600_000, "真 SDK auto 兼容子进程");
      process.stdout.write(output);
      expect(code, output).toBe(0);
      expect(output, "不能以整组跳过冒充真实兼容成功\n" + output).toMatch(/Tests\s+16 passed/);
    } finally {
      try { await tree?.terminate(); }
      finally {
        tree?.child.stdout.destroy(); tree?.child.stderr.destroy();
        fs.rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
      }
    }
  }, 900_000);
});
