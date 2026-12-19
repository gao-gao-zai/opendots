// SPDX-License-Identifier: GPL-3.0-or-later
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  antigravityCapabilities,
  supportedLevels,
  type AgentCapabilities,
  type AgentRuntime,
  type DriverProbe,
  type RuntimeSandboxStatus,
  type RuntimeStatus,
} from "@opendots/contracts";
import {
  AcpProtocolVersionError,
  defaultProbeEnv,
  defaultProbeSpawn,
  errorMessage,
  findCategory,
  parseVersion,
  ProbeAbortedError,
  selectOptions,
  silentAdapterLogger,
  type AcpIo,
  type AdapterLogger,
  type ProbeChild,
  type ProbeSpawn,
  type RuntimeProbeOutcome,
} from "@opendots/adapter-acp";
import { AntigravityBinaryNotFoundError, antigravityVersionMessage, resolveAgyBinary } from "./binary.ts";
import { buildAntigravitySettings } from "./settings.ts";
import { AntigravitySession } from "./session.ts";

export interface SandboxTestResult {
  mode: "os" | "none";
  available: boolean;
  exitCode: number | null;
  message: string | null;
}

export interface AntigravityProbeDeps {
  runtime: AgentRuntime;
  tmpRoot?: string;
  logger?: AdapterLogger;
  probeEnv?: Record<string, string>;
  probeSpawn?: ProbeSpawn;
  probeTimeoutMs?: number;
  signal?: AbortSignal;
  execVersion?: (command: string, env: Record<string, string>, cwd: string) => Promise<{ version: string | null; stderr: string }>;
  runSandboxSelfTest?: (ctx: { command: string; tmpDir: string; env: Record<string, string>; cwd: string }) => Promise<SandboxTestResult>;
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function wrapProbeChild(child: ProbeChild): AcpIo {
  return {
    write: (data) => child.stdin.write(data),
    closeStdin: () => child.stdin.end(),
    onStdout: (cb) => child.stdout.on("data", (d) => cb(typeof d === "string" ? d : d.toString("utf8"))),
    onStderr: (cb) => child.stderr.on("data", (d) => cb(typeof d === "string" ? d : d.toString("utf8"))),
    exited: new Promise((resolve) => {
      child.on("exit", (code, signal) => resolve({ code, signal }));
      child.on("error", () => resolve({ code: 1, signal: null }));
    }),
  };
}

async function runCliVersion(
  spawnFn: ProbeSpawn,
  command: string,
  env: Record<string, string>,
  cwd: string,
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<{ version: string | null; stderr: string }> {
  return await new Promise((resolve, reject) => {
    const child = spawnFn(command, ["--version"], { env, cwd });
    let stdout = "";
    let stderr = "";
    let done = false;
    const timer = setTimeout(() => {
      if (done) return;
      done = true;
      child.kill("SIGKILL");
      reject(new Error(`读取 Antigravity 版本超时（${timeoutMs} ms）`));
    }, timeoutMs);
    const onAbort = () => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      child.kill("SIGKILL");
      reject(new ProbeAbortedError());
    };
    signal?.addEventListener("abort", onAbort, { once: true });
    child.stdout.on("data", (d) => (stdout += typeof d === "string" ? d : d.toString("utf8")));
    child.stderr.on("data", (d) => (stderr += typeof d === "string" ? d : d.toString("utf8")));
    child.on("error", (err) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      reject(err);
    });
    child.on("exit", () => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      resolve({ version: parseVersion(`${stdout}\n${stderr}`), stderr: stderr.trim() });
    });
  });
}

async function startOfflineFakeGemini(): Promise<{
  port: number;
  setMode: (mode: "idle" | "run_command_once") => void;
  getCommandExit: () => { exitCode: number | null; raw: unknown } | null;
  close: () => Promise<void>;
}> {
  let mode: "idle" | "run_command_once" = "idle";
  let emittedTool = false;
  let lastCommandResult: { exitCode: number | null; raw: unknown } | null = null;

  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    const chunks: Buffer[] = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      let body: Record<string, unknown> = {};
      try {
        body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<string, unknown>;
      } catch {
        // ignore invalid json
      }
      const sys = Array.isArray((body.systemInstruction as { parts?: unknown[] } | undefined)?.parts)
        ? ((body.systemInstruction as { parts: { text?: string }[] }).parts).map((p) => p.text ?? "").join("")
        : "";
      if (sys.includes("conversation title generator")) {
        res.writeHead(200, { "Content-Type": "text/event-stream" });
        res.write(`data: ${JSON.stringify({ candidates: [{ content: { role: "model", parts: [{ text: "Probe" }] }, finishReason: "STOP" }] })}\n\n`);
        res.end();
        return;
      }

      if (mode === "run_command_once" && Array.isArray(body.contents) && body.contents.length > 0) {
        const last = body.contents[body.contents.length - 1] as { parts?: { functionResponse?: { response?: Record<string, unknown> } }[] };
        const fr = last?.parts?.find((p) => p.functionResponse)?.functionResponse?.response;
        if (fr) {
          const code =
            typeof fr.exitCode === "number"
              ? fr.exitCode
              : typeof fr.code === "number"
                ? fr.code
                : typeof fr.output === "string" && /-1073741502|0xC0000142/i.test(fr.output)
                  ? -1073741502
                  : null;
          lastCommandResult = { exitCode: code, raw: fr };
          res.writeHead(200, { "Content-Type": "text/event-stream" });
          res.write(`data: ${JSON.stringify({ candidates: [{ content: { role: "model", parts: [{ text: "SANDBOX_PROBE_DONE" }] }, finishReason: "STOP" }] })}\n\n`);
          res.end();
          return;
        }
      }

      res.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-cache" });
      if (mode === "run_command_once" && !emittedTool) {
        emittedTool = true;
        const chunk = {
          candidates: [
            {
              content: {
                role: "model",
                parts: [
                  {
                    functionCall: {
                      id: `call_sandbox_probe_${Date.now()}`,
                      name: "run_command",
                      args: { command: "echo SANDBOX_OK" },
                    },
                  },
                ],
              },
              finishReason: "STOP",
            },
          ],
        };
        res.write(`data: ${JSON.stringify(chunk)}\n\n`);
        res.end();
        return;
      }

      res.write(`data: ${JSON.stringify({ candidates: [{ content: { role: "model", parts: [{ text: "PROBE_OK" }] }, finishReason: "STOP" }] })}\n\n`);
      res.end();
    });
  });

  server.keepAliveTimeout = 50;
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const port = (server.address() as AddressInfo).port;
  return {
    port,
    setMode: (m) => {
      mode = m;
      emittedTool = false;
      lastCommandResult = null;
    },
    getCommandExit: () => lastCommandResult,
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
}

/**
 * Probe Antigravity CLI version, authentication/keyring availability, model inventory,
 * and OS `--sandbox` viability without making any real external model calls.
 */
export async function probeAntigravityRuntime(deps: AntigravityProbeDeps): Promise<{
  outcome: RuntimeProbeOutcome;
  probe: DriverProbe;
}> {
  const logger = deps.logger ?? silentAdapterLogger;
  const spawnFn = deps.probeSpawn ?? defaultProbeSpawn;
  const timeoutMs = deps.probeTimeoutMs ?? 30_000;
  const baseEnv = deps.probeEnv ?? defaultProbeEnv();
  const runtime = deps.runtime;
  const caps: AgentCapabilities = antigravityCapabilities();
  const levels = supportedLevels(runtime);

  let command: string;
  try {
    command = resolveAgyBinary(runtime.antigravity?.executable ?? null, { env: baseEnv });
  } catch (err) {
    const msg = err instanceof AntigravityBinaryNotFoundError ? err.message : errorMessage(err);
    return {
      outcome: {
        state: "not_installed",
        version: null,
        versionMessage: null,
        models: [],
        efforts: [],
        supportedLevels: levels,
        capabilities: caps,
        message: msg,
        antigravitySandbox: null,
      },
      probe: {
        version: null,
        loggedIn: false,
        models: [],
        windowsSandbox: null,
        message: msg,
        state: "not_installed",
        efforts: [],
        supportedLevels: levels,
        capabilities: caps,
        antigravitySandbox: null,
      },
    };
  }

  const probeBase = await mkdtemp(join(deps.tmpRoot ?? tmpdir(), "opendots-agy-probe-"));
  const homeDir = join(probeBase, "home");
  const cliDir = join(homeDir, ".gemini", "antigravity-cli");
  const cwd = join(probeBase, "cwd");
  await mkdir(cliDir, { recursive: true });
  await mkdir(join(homeDir, "AppData", "Roaming"), { recursive: true });
  await mkdir(join(homeDir, "AppData", "Local"), { recursive: true });
  await mkdir(cwd, { recursive: true });

  const env: Record<string, string> = {
    ...baseEnv,
    HOME: homeDir,
    USERPROFILE: homeDir,
    APPDATA: join(homeDir, "AppData", "Roaming"),
    LOCALAPPDATA: join(homeDir, "AppData", "Local"),
    XDG_CONFIG_HOME: join(homeDir, ".config"),
    XDG_DATA_HOME: join(homeDir, ".local", "share"),
    NO_PROXY: "127.0.0.1,localhost,::1",
    no_proxy: "127.0.0.1,localhost,::1",
  };

  let fakeGemini: Awaited<ReturnType<typeof startOfflineFakeGemini>> | null = null;
  let child: ProbeChild | null = null;

  try {
    const ver = deps.execVersion
      ? await deps.execVersion(command, env, cwd)
      : await runCliVersion(spawnFn, command, env, cwd, timeoutMs, deps.signal);
    const version = ver.version;
    const versionMessage = antigravityVersionMessage(version);

    const auth = runtime.antigravity?.auth ?? "oauth";
    if (auth === "api_key" && !runtime.modelApi?.secretName) {
      const msg = "Antigravity 已配置为 API 密钥模式，请先在设置中选择 Gemini/Model API 密钥";
      return {
        outcome: {
          state: "needs_auth",
          version,
          versionMessage,
          models: [],
          efforts: [],
          supportedLevels: levels,
          capabilities: caps,
          message: msg,
          antigravitySandbox: null,
        },
        probe: {
          version,
          loggedIn: false,
          models: [],
          windowsSandbox: null,
          message: msg,
          versionMessage,
          state: "needs_auth",
          efforts: [],
          supportedLevels: levels,
          capabilities: caps,
          antigravitySandbox: null,
        },
      };
    }

    const useOfflineFakeModel = auth === "api_key" || deps.runSandboxSelfTest !== undefined;
    fakeGemini = await startOfflineFakeGemini();

    const settings = buildAntigravitySettings({
      preset: "full_access",
      auth,
      useModelProxy: useOfflineFakeModel,
      sandboxEnabled: false,
      denyRead: [],
    });
    await writeFile(join(cliDir, "settings.json"), `${JSON.stringify(settings, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });

    const handshakeEnv: Record<string, string> = { ...env };
    if (useOfflineFakeModel) {
      handshakeEnv.GEMINI_API_KEY = "fake-opendots-probe-key";
      handshakeEnv.GOOGLE_GEMINI_BASE_URL = `http://127.0.0.1:${fakeGemini.port}`;
    }

    child = spawnFn(
      command,
      ["acp", "--process-per-session", "--disable-telemetry", "--log-file", join(probeBase, "probe.log")],
      { env: handshakeEnv, cwd },
    );
    const session = new AntigravitySession({
      agentId: "probe",
      generation: 0,
      child: wrapProbeChild(child),
      logger,
      sandboxActive: false,
      auth,
    });

    await session.initialize();
    const nr = (await session.connection.agent.request("session/new" as never, {
      cwd,
      mcpServers: [],
    } as never)) as unknown as Record<string, unknown>;

    const models: string[] = [];
    const efforts: string[] = [];
    if (Array.isArray(nr?.configOptions)) {
      const mOpt = findCategory(nr.configOptions as never, "model");
      if (mOpt) models.push(...selectOptions(mOpt).map((o) => o.name));
      const eOpt = findCategory(nr.configOptions as never, "thought_level");
      if (eOpt) efforts.push(...selectOptions(eOpt).map((o) => o.name));
    }
    if (models.length === 0 && isRecord(nr?.models) && Array.isArray(nr.models.availableModels)) {
      for (const m of nr.models.availableModels) {
        if (isRecord(m) && typeof m.modelId === "string") {
          models.push(typeof m.name === "string" && m.name !== "" ? m.name : m.modelId);
        }
      }
    }

    const tierPresent = isRecord(nr?._meta) && isRecord(nr._meta.antigravity) && Boolean(nr._meta.antigravity.tier);
    const needsOAuthLogin = auth === "oauth" && !tierPresent && models.length === 0;
    await session.close();
    child.kill("SIGTERM");
    child = null;

    let sandboxStatus: RuntimeSandboxStatus | null = null;
    if (runtime.antigravity?.sandbox !== false) {
      if (deps.runSandboxSelfTest) {
        const res = await deps.runSandboxSelfTest({ command, tmpDir: probeBase, env, cwd });
        sandboxStatus = { ...res, lastTestedAt: new Date().toISOString() };
      } else {
        sandboxStatus = await runBuiltinSandboxSelfTest(spawnFn, command, probeBase, env, cwd, fakeGemini, logger);
      }
    } else {
      sandboxStatus = {
        mode: "none",
        available: false,
        lastTestedAt: new Date().toISOString(),
        exitCode: null,
        message: "已在条目设置中关闭 Antigravity 系统沙箱",
      };
    }

    if (needsOAuthLogin) {
      const msg = "未检测到已登录的 Antigravity OAuth 凭据，请先执行 `agy` 登录或切换为 API 密钥模式";
      return {
        outcome: {
          state: "needs_auth",
          version,
          versionMessage,
          models,
          efforts,
          supportedLevels: levels,
          capabilities: caps,
          message: msg,
          antigravitySandbox: sandboxStatus,
        },
        probe: {
          version,
          loggedIn: false,
          models,
          windowsSandbox: null,
          message: msg,
          versionMessage,
          state: "needs_auth",
          efforts,
          supportedLevels: levels,
          capabilities: caps,
          antigravitySandbox: sandboxStatus,
        },
      };
    }

    const summaryMsg = [versionMessage, sandboxStatus && !sandboxStatus.available ? sandboxStatus.message : null]
      .filter(Boolean)
      .join("；") || null;

    return {
      outcome: {
        state: "ready",
        version,
        versionMessage,
        models,
        efforts,
        supportedLevels: levels,
        capabilities: caps,
        message: summaryMsg,
        antigravitySandbox: sandboxStatus,
      },
      probe: {
        version,
        loggedIn: true,
        models,
        windowsSandbox: sandboxStatus
          ? {
              readiness: sandboxStatus.mode,
              effective: null,
              probeOk: sandboxStatus.available,
              probeMessage: sandboxStatus.message,
            }
          : null,
        message: summaryMsg,
        versionMessage,
        state: "ready",
        efforts,
        supportedLevels: levels,
        capabilities: caps,
        antigravitySandbox: sandboxStatus,
      },
    };
  } catch (err) {
    if (err instanceof ProbeAbortedError) throw err;
    const msg = err instanceof AcpProtocolVersionError ? err.message : errorMessage(err);
    const outcome: RuntimeProbeOutcome = {
      state: "error",
      version: null,
      versionMessage: null,
      models: [],
      efforts: [],
      supportedLevels: levels,
      capabilities: caps,
      message: msg,
      antigravitySandbox: null,
    };
    return {
      outcome,
      probe: {
        version: null,
        loggedIn: null,
        models: [],
        windowsSandbox: null,
        message: msg,
        state: "error",
        efforts: [],
        supportedLevels: levels,
        capabilities: caps,
        antigravitySandbox: null,
      },
    };
  } finally {
    if (child) child.kill("SIGKILL");
    if (fakeGemini) await fakeGemini.close().catch(() => {});
    await rm(probeBase, { recursive: true, force: true }).catch(() => {});
  }
}

async function runBuiltinSandboxSelfTest(
  spawnFn: ProbeSpawn,
  command: string,
  probeBase: string,
  env: Record<string, string>,
  cwd: string,
  fakeGemini: Awaited<ReturnType<typeof startOfflineFakeGemini>>,
  logger: AdapterLogger,
): Promise<RuntimeSandboxStatus> {
  const sbHome = join(probeBase, "sb-home");
  const sbCliDir = join(sbHome, ".gemini", "antigravity-cli");
  await mkdir(sbCliDir, { recursive: true });
  await mkdir(join(sbHome, "AppData", "Roaming"), { recursive: true });
  await mkdir(join(sbHome, "AppData", "Local"), { recursive: true });

  const settings = buildAntigravitySettings({
    preset: "workspace_write",
    auth: "api_key",
    useModelProxy: true,
    sandboxEnabled: true,
    denyRead: [],
  });
  await writeFile(join(sbCliDir, "settings.json"), `${JSON.stringify(settings, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });

  fakeGemini.setMode("run_command_once");
  const sbEnv: Record<string, string> = {
    ...env,
    HOME: sbHome,
    USERPROFILE: sbHome,
    APPDATA: join(sbHome, "AppData", "Roaming"),
    LOCALAPPDATA: join(sbHome, "AppData", "Local"),
    GEMINI_API_KEY: "fake-opendots-sandbox-key",
    GOOGLE_GEMINI_BASE_URL: `http://127.0.0.1:${fakeGemini.port}`,
  };

  let child: ProbeChild | null = null;
  try {
    child = spawnFn(
      command,
      ["acp", "--sandbox", "--process-per-session", "--disable-telemetry", "--log-file", join(probeBase, "sandbox.log")],
      { env: sbEnv, cwd },
    );
    const session = new AntigravitySession({
      agentId: "probe-sandbox",
      generation: 0,
      child: wrapProbeChild(child),
      logger,
      sandboxActive: true,
      auth: "api_key",
    });

    await session.open({
      input: {
        agentId: "probe-sandbox",
        generation: 0,
        cwd,
        preset: "workspace_write",
        network: true,
        model: null,
        reasoningEffort: null,
        env: {},
        denyRead: [],
        developerInstructions: "",
        mcpServers: [],
        resume: null,
      },
      checkReport: async () => ({ ok: true, message: "ok" }),
    });

    const terminal = new Promise<void>((resolve) => {
      session.onEvent((ev) => {
        if (ev.type === "turn.terminal") resolve();
      });
    });
    await session.startTurn({ turnId: "probe-sb-1", text: "Run sandbox check" });
    await Promise.race([
      terminal,
      new Promise<void>((resolve) => setTimeout(resolve, 15_000)),
    ]);
    await session.close();

    const cmd = fakeGemini.getCommandExit();
    if (cmd && cmd.exitCode === 0) {
      return {
        mode: "os",
        available: true,
        lastTestedAt: new Date().toISOString(),
        exitCode: 0,
        message: "Antigravity `--sandbox` 命令自检通过",
      };
    }
    const exitCode = cmd?.exitCode ?? null;
    return {
      mode: "none",
      available: false,
      lastTestedAt: new Date().toISOString(),
      exitCode,
      message:
        exitCode === -1073741502
          ? "Windows `--sandbox` 自检返回 -1073741502 (0xC0000142)，已降级为严格权限拦截与命令逐条审批"
          : `Antigravity \`--sandbox\` 自检未通过（exit=${String(exitCode)}），已降级为严格权限拦截与命令审批`,
    };
  } catch (err) {
    return {
      mode: "none",
      available: false,
      lastTestedAt: new Date().toISOString(),
      exitCode: null,
      message: `Antigravity \`--sandbox\` 自检失败（${errorMessage(err)}），已降级为严格权限拦截与命令审批`,
    };
  } finally {
    if (child) child.kill("SIGTERM");
    fakeGemini.setMode("idle");
  }
}

export type AntigravityProbeStatus = RuntimeStatus;
