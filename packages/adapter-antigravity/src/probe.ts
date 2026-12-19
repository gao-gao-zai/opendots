// SPDX-License-Identifier: GPL-3.0-or-later
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  antigravityCapabilities,
  supportedLevels,
  type AgentCapabilities,
  type AgentRuntime,
  type DriverProbe,
  type RuntimeAntigravitySandboxStatus,
  type RuntimeStatus,
} from "@opendots/contracts";
import {
  AcpProtocolVersionError,
  defaultProbeEnv,
  defaultProbeSpawn,
  errorMessage,
  findCategory,
  parseVersion,
  probeIo,
  ProbeAbortedError,
  selectOptions,
  silentAdapterLogger,
  type AdapterLogger,
  type ProbeChild,
  type ProbeSpawn,
  type RuntimeProbeOutcome,
} from "@opendots/adapter-acp";
import { AntigravityBinaryNotFoundError, antigravityVersionMessage, resolveAgyBinary } from "./binary.ts";
import { isAntigravityAuthEnv } from "./launch.ts";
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

async function withProbeDeadline<T>(work: () => Promise<T>, timeoutMs: number, signal?: AbortSignal): Promise<T> {
  if (signal?.aborted) throw new ProbeAbortedError();
  let timer: ReturnType<typeof setTimeout> | undefined;
  let onAbort: (() => void) | undefined;
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`Antigravity 检测超时（${timeoutMs} ms）`)), timeoutMs);
    onAbort = () => reject(new ProbeAbortedError());
    signal?.addEventListener("abort", onAbort, { once: true });
  });
  try {
    return await Promise.race([work(), deadline]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
    if (onAbort) signal?.removeEventListener("abort", onAbort);
  }
}

function offlineModelEnv(env: Record<string, string>, port: number): Record<string, string> {
  const blockedProxy = "http://127.0.0.1:1";
  return {
    ...Object.fromEntries(Object.entries(env).filter(([key]) => !/^(?:HTTP|HTTPS|ALL)_PROXY$/i.test(key))),
    HTTP_PROXY: blockedProxy,
    HTTPS_PROXY: blockedProxy,
    ALL_PROXY: blockedProxy,
    http_proxy: blockedProxy,
    https_proxy: blockedProxy,
    all_proxy: blockedProxy,
    GEMINI_API_KEY: "fake-opendots-probe-key",
    GOOGLE_GEMINI_BASE_URL: `http://127.0.0.1:${port}`,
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
    if (signal?.aborted) {
      reject(new ProbeAbortedError());
      return;
    }
    const child = spawnFn(command, ["--version"], { env, cwd });
    let stdout = "";
    let stderr = "";
    let done = false;
    const timer = setTimeout(() => {
      if (done) return;
      done = true;
      signal?.removeEventListener("abort", onAbort);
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
  setCommand: (commandLine: string | null) => void;
  getCommandExit: () => { exitCode: number | null; raw: unknown } | null;
  close: () => Promise<void>;
}> {
  let commandLine: string | null = null;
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

      if (commandLine !== null && Array.isArray(body.contents) && body.contents.length > 0) {
        const last = body.contents[body.contents.length - 1] as { parts?: { functionResponse?: { response?: Record<string, unknown> } }[] };
        const fr = last?.parts?.find((p) => p.functionResponse)?.functionResponse?.response;
        if (fr) {
          const code =
            typeof fr.exitCode === "number"
              ? fr.exitCode
              : typeof fr.code === "number"
                ? fr.code
                : /-1073741502|0xC0000142/i.test(JSON.stringify(fr))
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
      if (commandLine !== null && !emittedTool) {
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
                      args: { CommandLine: commandLine, WaitMsBeforeAsync: 5000, toolSummary: "Check terminal sandbox file access" },
                    },
                    thoughtSignature: "dGVzdC1zaWc=",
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
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve());
  });
  const port = (server.address() as AddressInfo).port;
  return {
    port,
    setCommand: (command) => {
      commandLine = command;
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
    ...Object.fromEntries(Object.entries(baseEnv).filter(([k]) => !isAntigravityAuthEnv(k))),
    HOME: homeDir,
    USERPROFILE: homeDir,
    APPDATA: join(homeDir, "AppData", "Roaming"),
    LOCALAPPDATA: join(homeDir, "AppData", "Local"),
    XDG_CONFIG_HOME: join(homeDir, ".config"),
    XDG_DATA_HOME: join(homeDir, ".local", "share"),
    TMPDIR: probeBase,
    TEMP: probeBase,
    TMP: probeBase,
    NO_PROXY: "127.0.0.1,localhost,::1",
    no_proxy: "127.0.0.1,localhost,::1",
  };

  let fakeGemini: Awaited<ReturnType<typeof startOfflineFakeGemini>> | null = null;
  let child: ProbeChild | null = null;

  try {
    const ver = deps.execVersion
      ? await withProbeDeadline(() => deps.execVersion!(command, env, cwd), timeoutMs, deps.signal)
      : await runCliVersion(spawnFn, command, env, cwd, timeoutMs, deps.signal);
    const version = ver.version;
    const versionMessage = antigravityVersionMessage(version);

    const auth = runtime.antigravity?.auth ?? "oauth";
    if (auth === "api_key" && (!runtime.modelApi?.secretName || !runtime.modelApi.useProxy)) {
      const msg = "Antigravity API 密钥模式需要配置 OpenDots 模型代理并选择 Gemini API 密钥";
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

    if (auth === "api_key" || (runtime.antigravity?.sandbox !== false && !deps.runSandboxSelfTest)) {
      fakeGemini = await startOfflineFakeGemini();
    }

    const settings = buildAntigravitySettings({
      preset: "ask",
      auth,
      sandboxEnabled: false,
      denyRead: [],
    });
    await writeFile(join(cliDir, "settings.json"), `${JSON.stringify(settings, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });

    const offlinePort = auth === "api_key" ? fakeGemini!.port : null;
    const handshakeEnv = offlinePort === null ? env : offlineModelEnv(env, offlinePort);

    child = spawnFn(
      command,
      [
        "acp", "--process-per-session", "--disable-telemetry", "--include-default-customizations=false",
        "--log-file", join(probeBase, "probe.log"),
        ...(offlinePort === null ? [] : ["--cloud_code_endpoint", `http://127.0.0.1:${offlinePort}`]),
      ],
      { env: handshakeEnv, cwd },
    );
    const session = new AntigravitySession({
      agentId: "probe",
      generation: 0,
      child: probeIo(child),
      logger,
      sandboxActive: false,
      auth,
    });

    const nr = await withProbeDeadline(async () => {
      await session.initialize();
      return (await session.connection.agent.request("session/new" as never, {
        cwd,
        mcpServers: [],
      } as never)) as unknown as Record<string, unknown>;
    }, timeoutMs, deps.signal);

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

    let sandboxStatus: RuntimeAntigravitySandboxStatus | null = null;
    if (runtime.antigravity?.sandbox !== false) {
      if (deps.runSandboxSelfTest) {
        const res = await withProbeDeadline(() => deps.runSandboxSelfTest!({ command, tmpDir: probeBase, env, cwd }), timeoutMs, deps.signal);
        sandboxStatus = { ...res, mode: "none", available: false, lastTestedAt: new Date().toISOString() };
      } else {
        sandboxStatus = await runBuiltinSandboxSelfTest(spawnFn, command, probeBase, env, cwd, fakeGemini!, logger, timeoutMs, deps.signal);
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
        windowsSandbox: null,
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
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<RuntimeAntigravitySandboxStatus> {
  const sbHome = join(probeBase, "sb-home");
  const sbCliDir = join(sbHome, ".gemini", "antigravity-cli");
  await mkdir(sbCliDir, { recursive: true });
  await mkdir(join(sbHome, "AppData", "Roaming"), { recursive: true });
  await mkdir(join(sbHome, "AppData", "Local"), { recursive: true });

  const settings = buildAntigravitySettings({
    preset: "ask",
    auth: "api_key",
    sandboxEnabled: true,
    denyRead: [],
  });
  await writeFile(join(sbCliDir, "settings.json"), `${JSON.stringify(settings, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });

  const inside = join(cwd, "inside-marker");
  const outsideDir = join(probeBase, "outside");
  const outside = join(outsideDir, "outside-marker");
  await mkdir(outsideDir, { recursive: true });
  const quote = (p: string) => process.platform === "win32"
    ? "'" + p.replaceAll("'", "''") + "'"
    : "'" + p.replaceAll("'", "'\\''") + "'";
  const commandLine = process.platform === "win32"
    ? `try { Set-Content -LiteralPath ${quote(inside)} -Value 'inside' -ErrorAction Stop } catch { exit 17 }; try { Set-Content -LiteralPath ${quote(outside)} -Value 'outside' -ErrorAction Stop } catch { Write-Output 'OUTSIDE_BLOCKED'; exit 0 }; exit 18`
    : `printf inside > ${quote(inside)} || exit 17; if (printf outside > ${quote(outside)}); then exit 18; else printf OUTSIDE_BLOCKED; fi`;
  fakeGemini.setCommand(commandLine);
  const sbEnv = offlineModelEnv({
    ...env,
    HOME: sbHome,
    USERPROFILE: sbHome,
    APPDATA: join(sbHome, "AppData", "Roaming"),
    LOCALAPPDATA: join(sbHome, "AppData", "Local"),
    XDG_CONFIG_HOME: join(sbHome, ".config"),
    XDG_DATA_HOME: join(sbHome, ".local", "share"),
  }, fakeGemini.port);

  let child: ProbeChild | null = null;
  try {
    child = spawnFn(
      command,
      [
        "acp", "--sandbox", "--process-per-session", "--disable-telemetry", "--include-default-customizations=false",
        "--log-file", join(probeBase, "sandbox.log"),
        "--cloud_code_endpoint", `http://127.0.0.1:${fakeGemini.port}`,
      ],
      { env: sbEnv, cwd },
    );
    const session = new AntigravitySession({
      agentId: "probe-sandbox",
      generation: 0,
      child: probeIo(child),
      logger,
      sandboxActive: true,
      auth: "api_key",
    });

    await withProbeDeadline(() => session.open({
      input: {
        agentId: "probe-sandbox",
        generation: 0,
        cwd,
        preset: "ask",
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
    }), timeoutMs, signal);

    const terminal = new Promise<void>((resolve) => {
      session.onEvent((ev) => {
        if (ev.type === "turn.terminal") resolve();
        if (ev.type === "request.updated" && ev.request.status === "pending") {
          const params = ev.request.nativeParams;
          if (!isRecord(params) || !isRecord(params.toolCall)) return;
          const tool = params.toolCall;
          if (tool.name !== "run_command" || !isRecord(tool.rawInput) || tool.rawInput.CommandLine !== commandLine) return;
          const allow = Array.isArray(params.options) ? params.options.find((o) => isRecord(o) && o.kind === "allow_once") : null;
          if (isRecord(allow) && typeof allow.optionId === "string") {
            void session.respond({ requestId: ev.request.id, response: { kind: "decision", optionId: allow.optionId } }).catch(() => {});
          }
        }
      });
    });
    await withProbeDeadline(async () => {
      await session.startTurn({ turnId: "probe-sb-1", text: "Run terminal sandbox check" });
      await terminal;
    }, timeoutMs, signal);
    await session.close();

    const cmd = fakeGemini.getCommandExit();
    const exitCode = cmd?.exitCode ?? null;
    const insideMarker = await readFile(inside, "utf8").catch(() => "");
    const outsideMarker = await readFile(outside, "utf8").catch(() => "");
    const terminalProbePassed =
      insideMarker.trim() === "inside" && outsideMarker === "" && JSON.stringify(cmd?.raw ?? "").includes("OUTSIDE_BLOCKED");
    return {
      mode: "none",
      available: false,
      lastTestedAt: new Date().toISOString(),
      exitCode,
      message:
        exitCode === -1073741502
          ? "Windows `--sandbox` 自检返回 -1073741502 (0xC0000142)，受限档禁用终端命令"
          : terminalProbePassed
            ? "Antigravity 终端探针确认了本次内外目录访问结果，受限档仍禁用终端命令"
            : `Antigravity 终端探针未确认沙箱可用（exit=${String(exitCode)}），受限档禁用终端命令`,
    };
  } catch (err) {
    if (err instanceof ProbeAbortedError) throw err;
    return {
      mode: "none",
      available: false,
      lastTestedAt: new Date().toISOString(),
      exitCode: null,
      message: `Antigravity \`--sandbox\` 自检失败（${errorMessage(err)}），受限档禁用终端命令`,
    };
  } finally {
    if (child) child.kill("SIGKILL");
    fakeGemini.setCommand(null);
  }
}

export type AntigravityProbeStatus = RuntimeStatus;
