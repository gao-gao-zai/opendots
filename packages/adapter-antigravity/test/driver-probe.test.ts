// SPDX-License-Identifier: GPL-3.0-or-later
import { describe, expect, it } from "vitest";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ANTIGRAVITY_RUNTIME_ID, antigravityCapabilities, type AgentRuntime, type OpenSessionInput } from "@opendots/contracts";
import type { ProbeChild, ProbeSpawn } from "@opendots/adapter-acp";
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
    builtin: null,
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

function makeFakeProbeSpawn(onSandboxPrompt?: (opts: Parameters<ProbeSpawn>[2]) => Promise<void>): ProbeSpawn {
  return (_cmd, args, opts): ProbeChild => {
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
                      modes: { currentModeId: "default", availableModes: [{ id: "default", name: "Default" }] },
                      models: { availableModels: [{ modelId: "gemini-4-neon", name: "Gemini 4 Neon" }] },
                      _meta: { antigravity: { tier: { id: "g1-ultra" } } },
                    },
                  })}\n`,
                );
              }, 5);
            } else if (msg.method === "session/prompt") {
              void onSandboxPrompt?.(opts).then(
                () => onOut(`${JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } })}\n`),
                (err) => onOut(`${JSON.stringify({ jsonrpc: "2.0", id: msg.id, error: { code: -32603, message: String(err) } })}\n`),
              );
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
        modelApi: { upstreamUrl: "https://generativelanguage.googleapis.com", secretName: "gemini", useProxy: true },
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

  it("isolates a custom configuration parent per agent and retains the home when resuming", () => {
    const dir = mkdtempSync(join(tmpdir(), "agy-launch-custom-"));
    try {
      const custom = join(dir, ".gemini");
      const fakeExe = join(dir, "agy.exe");
      mkdirSync(custom);
      writeFileSync(join(custom, "settings.json"), "existing user config");
      writeFileSync(fakeExe, "");
      const rt = sampleRuntime({ antigravity: { auth: "oauth", executable: fakeExe, configDir: custom, sandbox: true } });
      const input: OpenSessionInput = {
        agentId: "agt-1", generation: 1, cwd: join(dir, "ws"), preset: "ask", network: false,
        model: null, reasoningEffort: null, env: { gemini_api_key: "host-key", GOOGLE_GEMINI_BASE_URL: "https://example.test" },
        denyRead: [], developerInstructions: "", mcpServers: [], resume: null,
      };
      const first = planAntigravityLaunch(rt, input, { tmpRoot: dir });
      const next = planAntigravityLaunch(rt, { ...input, generation: 2, resume: { nativeThreadId: "sid" } }, { tmpRoot: dir });
      const other = planAntigravityLaunch(rt, { ...input, agentId: "agt-2" }, { tmpRoot: dir });
      expect(first.settingsFile).not.toBe(join(custom, "settings.json"));
      expect(first.homeDir).toBe(next.homeDir);
      expect(first.homeDir).not.toBe(other.homeDir);
      expect(first.logFile).not.toBe(next.logFile);
      expect(first.env).not.toHaveProperty("gemini_api_key");
      expect(first.env).not.toHaveProperty("GOOGLE_GEMINI_BASE_URL");
      const apiRuntime = sampleRuntime({
        antigravity: { ...rt.antigravity!, auth: "api_key" },
        modelApi: { upstreamUrl: "https://generativelanguage.googleapis.com", secretName: "gemini", useProxy: true },
      });
      expect(() => planAntigravityLaunch(apiRuntime, input, { tmpRoot: dir })).toThrow("OpenDots 模型代理");
      expect(() => planAntigravityLaunch(apiRuntime, {
        ...input, modelApi: { baseUrl: "https://example.test", token: "fake-token" },
      }, { tmpRoot: dir })).toThrow("本机 OpenDots 模型代理");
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

  it("uses the observed Gemini run_command shape and does not promote a successful exit to OS isolation", async () => {
    const dir = mkdtempSync(join(tmpdir(), "agy-terminal-probe-"));
    try {
      const fakeExe = join(dir, "agy.exe");
      writeFileSync(fakeExe, "");
      let observed: unknown;
      let proxy: string | undefined;
      const spawn = makeFakeProbeSpawn(async ({ env }) => {
        proxy = env.HTTPS_PROXY;
        const url = `${env.GOOGLE_GEMINI_BASE_URL}/v1beta/models/test:streamGenerateContent?alt=sse`;
        const next = await fetch(url, { method: "POST", body: JSON.stringify({ contents: [] }) });
        const event = JSON.parse((await next.text()).replace(/^data: /, "").trim());
        observed = event.candidates[0].content.parts[0];
        await fetch(url, {
          method: "POST",
          body: JSON.stringify({ contents: [{ parts: [{ functionResponse: { response: { exitCode: 0 } } }] }] }),
        }).then((res) => res.text());
      });
      const result = await probeAntigravityRuntime({
        runtime: sampleRuntime({ antigravity: { auth: "oauth", executable: fakeExe, configDir: null, sandbox: true } }),
        tmpRoot: dir,
        probeSpawn: spawn,
        probeTimeoutMs: 2_000,
      });
      expect(proxy).toBe("http://127.0.0.1:1");
      expect(observed).toMatchObject({
        thoughtSignature: expect.any(String),
        functionCall: {
          name: "run_command",
          args: { CommandLine: expect.stringMatching(/inside-marker.*outside-marker/), WaitMsBeforeAsync: 5000, toolSummary: expect.any(String) },
        },
      });
      expect(result.outcome.antigravitySandbox).toMatchObject({ mode: "none", available: false, exitCode: 0 });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
