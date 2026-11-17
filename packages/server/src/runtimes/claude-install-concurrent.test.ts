// SPDX-License-Identifier: GPL-3.0-or-later
// Review repro: two installs of the same SDK version run npm into the same prefix at the same time.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { AgentRuntime } from "@opendots/contracts";
import { expect, it } from "vitest";
import { installClaudeSdk, type ClaudeSpawnInstall } from "./claude-install.ts";

it("concurrent installClaudeSdk calls for the same version are serialized (never two npm runs on one prefix)", async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "od-rev-install-"));
  const runtime = AgentRuntime.parse({
    id: "rt:claude", kind: "claude", name: "claude", source: "builtin", enabled: false, accountId: "acc:claude",
    claude: { auth: "api_key", configDir: null, executable: "/opt/claude" }, status: { state: "not_installed" },
    createdAt: "2026-11-18T00:00:00.000Z", updatedAt: "2026-11-18T00:00:00.000Z",
  });
  let running = 0;
  let maxConcurrent = 0;
  const prefixes: string[] = [];
  const spawnInstall: ClaudeSpawnInstall = async (_c, args) => {
    const prefix = args[args.indexOf("--prefix") + 1]!;
    prefixes.push(prefix);
    running++;
    maxConcurrent = Math.max(maxConcurrent, running);
    await new Promise((r) => setTimeout(r, 50));
    const pkg = path.join(prefix, "node_modules", "@anthropic-ai", "claude-agent-sdk");
    fs.mkdirSync(pkg, { recursive: true });
    fs.writeFileSync(path.join(pkg, "package.json"), JSON.stringify({ name: "@anthropic-ai/claude-agent-sdk", version: "0.3.326" }));
    fs.writeFileSync(path.join(pkg, "sdk.mjs"), "export {};\n");
    running--;
    return { code: 0, stdout: "", stderr: "" };
  };
  try {
    const deps = { dataDir, npm: { command: "npm", args: [] }, spawnInstall, log: () => {} };
    await Promise.all([installClaudeSdk(runtime, deps), installClaudeSdk(runtime, deps)]);
    console.log("prefixes:", prefixes, "max concurrent npm runs:", maxConcurrent);
    expect(maxConcurrent).toBe(1);
  } finally {
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});
