// SPDX-License-Identifier: GPL-3.0-or-later
import { describe, expect, it } from "vitest";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ANTIGRAVITY_RUNTIME_ID, antigravityCapabilities, type AgentRuntime } from "@opendots/contracts";
import type { ProbeChild } from "@opendots/adapter-acp";
import {
  antigravityVersionMessage,
  planAntigravityLaunch,
  probeAntigravityRuntime,
  resolveAgyBinary,
} from "../src/index.ts";

function sampleRuntime(overrides: Partial<AgentRuntime> = {}): AgentRuntime {
  const now = "2026-12-06T00:00:00.000Z";
  return {
    id: ANTIGRAVITY_RUNTIME_ID,
    kind: "antigravity",
    name: "Antigravity",
    source: "builtin",
    enabled: true,
    accountId: "acc:antigravity",
    defaultModel: null,
    launch: null,
    modelApi: null,
    claude: null,
    antigravity: { auth: "oauth", executable: null, configDir: null, sandbox: true },
    machineId: null,
    remote: null,
    status: {
      state: "unknown",
      version: null,
      versionMessage: null,
      models: [],
      efforts: [],
      supportedLevels: ["read_only", "ask", "workspace_write", "full_access"],
      capabilities: antigravityCapabilities(),
      message: null,
      probedAt: null,
    },
    createdAt: now,
    updatedAt: now,
    ...overrides,
  };
}

function makeFakeProbeSpawn() {
  return (_cmd: string, args: string[]): ProbeChild => {
    let onOut: (chunk: string) => void = () => {};
    let onErr: (chunk: string) => void = () => {};
    let onExit: (code: number | null, signal: NodeJS.Signals | null) => void = () => {};
    let buf = "";

    if (args.includes("--version")) {
      setTimeout(() => {
        onOut("agy 1.5.25\n");
        onExit(0, null);
      }, 5);
    }

    return {
      stdout: {
        on(_ev, cb) {
          onOut = cb as (chunk: string) => void;
        },
      },
      stderr: {
        on(_ev, cb) {
          onErr = cb as (chunk: string) => void;
        },
      },
      stdin: {
        write(data: string) {
          buf += data;
          const lines = buf.split("\n");
          buf = lines.pop() ?? "";
          for (const line of lines) {
            if (!line.trim()) continue;
            const msg = JSON.parse(line) as { id?: unknown; method?: string };
            if (msg.method === "initialize") {
              setTimeout(() => {
                onOut(
                  `${JSON.stringify({
                    jsonrpc: "2.0",
                    id: msg.id,
                    result: {
                      protocolVersion: 1,
                      agentCapabilities: { loadSession: true, mcpCapabilities: { http: true }, sessionCapabilities: { close: {} } },
                    },
                  })}\n`,
                );
              }, 5);
            } else if (msg.method === "session/new") {
              setTimeout(() => {
                onOut(
                  `${JSON.stringify({
                    jsonrpc: "2.0",
                    id: msg.id,
                    result: {
                      sessionId: "probe-sess-1",
                      models: { availableModels: [{ modelId: "gemini-4-neon", name: "Gemini 4 Neon" }] },
                      _meta: { antigravity: { tier: { id: "g1-ultra" } } },
                    },
                  })}\n`,
                );
              }, 5);
            } else if (msg.method === "session/close") {
              setTimeout(() => {
                onOut(`${JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: {} })}\n`);
              }, 5);
            }
          }
          void onErr;
        },
        end() {
          setTimeout(() => onExit(0, null), 5);
        },
      },
      on(ev, cb) {
        if (ev === "exit") onExit = cb as (code: number | null, signal: NodeJS.Signals | null) => void;
      },
      kill() {
        setTimeout(() => onExit(0, null), 5);
      },
    };
  };
}

describe("antigravity binary, launch planning & probe", () => {
  it("resolves binary from LOCALAPPDATA on win32 and flags version drift", () => {
    const p = resolveAgyBinary(null, {
      platform: "win32",
      env: { LOCALAPPDATA: "C:\\Users\\demo\\AppData\\Local" },
      exists: (x) => x === "C:\\Users\\demo\\AppData\\Local\\agy\\bin\\agy.exe",
    });
    expect(p).toBe("C:\\Users\\demo\\AppData\\Local\\agy\\bin\\agy.exe");
    expect(antigravityVersionMessage("1.5.25")).toBeNull();
    expect(antigravityVersionMessage("1.4.0")).toContain("低于");
    expect(antigravityVersionMessage("1.6.0")).toContain("高于");
  });

  it("isolates HOME/USERPROFILE and switches settings & args based on preset and sandbox status", () => {
    const dir = mkdtempSync(join(tmpdir(), "agy-launch-"));
    try {
      const fakeExe = join(dir, "agy.exe");
      writeFileSync(fakeExe, "", "utf8");
      const rt = sampleRuntime({
        antigravity: { auth: "api_key", executable: fakeExe, configDir: null, sandbox: true },
        status: {
          ...sampleRuntime().status,
          antigravitySandbox: { mode: "none", available: false, lastTestedAt: null, exitCode: -1073741502, message: "0xC0000142" },
        },
      });
      const plan = planAntigravityLaunch(
        rt,
        {
          agentId: "a1",
          generation: 2,
          cwd: join(dir, "ws"),
          writeRoots: [join(dir, "ws"), join(dir, "extra")],
          preset: "workspace_write",
          network: false,
          model: null,
          reasoningEffort: null,
          env: {},
          denyRead: [join(dir, "secret")],
          developerInstructions: "",
          mcpServers: [],
          resume: null,
          stateDir: join(dir, "agent-state"),
          modelApi: { baseUrl: "http://127.0.0.1:4321", token: "proxy-tok" },
        },
        { tmpRoot: dir },
      );

      expect(plan.sandboxActive).toBe(false);
      expect(plan.args).not.toContain("--sandbox");
      expect(plan.args).toContain("--add-dir");
      expect(plan.env.USERPROFILE).toBe(join(dir, "agent-state", "home"));
      expect(plan.env.GEMINI_API_KEY).toBe("proxy-tok");
      expect(plan.env.GOOGLE_GEMINI_BASE_URL).toBe("http://127.0.0.1:4321");
      const parsedSettings = JSON.parse(plan.settingsContent) as { toolPermission: string; agentMode: string; excludedPaths: string[] };
      expect(parsedSettings.toolPermission).toBe("strict");
      expect(parsedSettings.agentMode).toBe("default");
      expect(parsedSettings.excludedPaths).toEqual([join(dir, "secret")]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("reports not_installed cleanly and records Windows sandbox failure -1073741502", async () => {
    const dir = mkdtempSync(join(tmpdir(), "agy-probe-"));
    try {
      const missingRes = await probeAntigravityRuntime({
        runtime: sampleRuntime({ antigravity: { auth: "oauth", executable: join(dir, "missing-agy.exe"), configDir: null, sandbox: true } }),
        tmpRoot: dir,
      });
      expect(missingRes.outcome.state).toBe("not_installed");

      const fakeExe = join(dir, "agy.exe");
      mkdirSync(dir, { recursive: true });
      writeFileSync(fakeExe, "", "utf8");
      const readyRes = await probeAntigravityRuntime({
        runtime: sampleRuntime({ antigravity: { auth: "oauth", executable: fakeExe, configDir: null, sandbox: true } }),
        tmpRoot: dir,
        probeSpawn: makeFakeProbeSpawn(),
        runSandboxSelfTest: async () => ({
          mode: "none",
          available: false,
          exitCode: -1073741502,
          message: "Windows --sandbox exit -1073741502 (0xC0000142)",
        }),
      });
      expect(readyRes.outcome.state).toBe("ready");
      expect(readyRes.outcome.version).toBe("1.5.25");
      expect(readyRes.outcome.models).toEqual(["Gemini 4 Neon"]);
      expect(readyRes.outcome.antigravitySandbox).toMatchObject({
        mode: "none",
        available: false,
        exitCode: -1073741502,
      });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
