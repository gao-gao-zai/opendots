// SPDX-License-Identifier: GPL-3.0-or-later
// Review repro: probe timeout leaves the claude CLI (SIGTERM-resistant) alive after the runner exits.
// Real claude-runner process (node main.ts), real SDK when OPENDOTS_CLAUDE_SDK_DIR is set; `claude` is a shell script
// that answers --version and otherwise never answers the SDK. No model, no network.
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { CLAUDE_RUNNER_ENTRY } from "@opendots/claude-runner/entry";
import { describe, expect, it } from "vitest";
import { realSdkEntry } from "../../claude-runner/test/real-sdk/sdk-entry.ts";
import { probeClaudeRuntime } from "../src/probe.ts";
import { FakeProcesses, runtime } from "./harness.ts";

const SDK_ENTRY = realSdkEntry();

function alive(marker: string): string[] {
  try {
    return execFileSync("pgrep", ["-af", marker], { encoding: "utf8" }).trim().split("\n").filter(Boolean);
  } catch {
    return [];
  }
}

describe.skipIf(!SDK_ENTRY)("probe timeout cleanup", () => {
  it("no process of the probe survives after probeClaudeRuntime returns", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "od-rev-orphan-"));
    const marker = `odrevmarker${randomUUID().slice(0, 8)}`;
    const exe = path.join(dir, "claude");
    // Hung CLI: ignores SIGTERM (e.g. stuck event loop), never answers the SDK's initialize.
    fs.writeFileSync(exe, `#!/bin/sh\nif [ "$1" = "--version" ]; then echo "2.1.326 (Claude Code)"; exit 0; fi\ntrap '' TERM\nexec sleep 600 ${marker}\n`.replace(`sleep 600 ${marker}`, `sh -c 'sleep 600; : ${marker}'`), { mode: 0o755 });
    try {
      const o = await probeClaudeRuntime({
        processes: new FakeProcesses(),
        runtime: runtime({ claude: { auth: "api_key", configDir: null, executable: exe } }),
        nodePath: process.execPath,
        runnerEntry: CLAUDE_RUNNER_ENTRY,
        sdkEntry: SDK_ENTRY,
        probeEnv: { PATH: "/usr/local/bin:/usr/bin:/bin", HOME: dir, LANG: "C.UTF-8" },
        probeTimeoutMs: 3000,
      });
      console.log("probe outcome:", o.state, o.message?.split("\n")[0]);
      await new Promise((r) => setTimeout(r, 1000));
      const left = alive(marker);
      console.log("survivors:", left);
      expect(left).toEqual([]);
    } finally {
      for (const l of alive(marker)) process.kill(Number(l.split(" ")[0]), "SIGKILL");
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }, 60_000);
});
