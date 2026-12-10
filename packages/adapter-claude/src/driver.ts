// SPDX-License-Identifier: GPL-3.0-or-later
// Claude 驱动（m4-spec 5.3、5.4）：每代 Agent 进程起一个 runner（`node <runner 入口> --sdk <SDK 入口文件>`），
// 由进程管理器启动、整棵管住；先 initialize 核对版本，再 session.open。
import fs from "node:fs";
import type { AgentDriver, AgentSession, DriverProbe, OpenSessionInput } from "@opendots/contracts";
import type { RunnerRemote, SessionOpenParams } from "@opendots/claude-runner/protocol";
import type { SpawnMachine } from "@opendots/contracts";
import { claudeAuth, claudeConfigDir, ClaudeConfigError, runnerArgs, runnerProcessEnv, type ClaudeDriverDeps, type Timers } from "./launch.ts";
import { probeClaudeRuntime } from "./probe.ts";
import { RunnerClosedError } from "./rpc.ts";
import { ClaudeSession } from "./session.ts";
import {
  CLAUDE_CAPABILITIES,
  CLAUDE_RUNNER_PROTOCOL_VERSION,
  claudeRemoteSdkMissing,
  claudeRemoteVersionProblem,
  claudeVersionProblem,
  errorMessage,
  silentAdapterLogger,
} from "./versions.ts";

/** 打开会话失败（SDK 没装、进程起不来、版本不对、initialize 或 session.open 出错、超时）。 */
export class ClaudeOpenError extends Error {
  readonly stderr: string;
  constructor(message: string, stderr: string) {
    super(stderr ? `${message}\n${stderr}` : message);
    this.name = "ClaudeOpenError";
    this.stderr = stderr;
  }
}

/** session.open 的参数（m4-spec 5.4）。 */
export function sessionOpenParams(
  input: OpenSessionInput,
  o: { auth: "api_key" | "subscription"; configDir: string | null; clientVersion: string; remote?: RunnerRemote | null },
): SessionOpenParams {
  return {
    agentId: input.agentId,
    generation: input.generation,
    ...(input.nativeAutoReview === undefined ? {} : { nativeAutoReview: input.nativeAutoReview }),
    cwd: input.cwd,
    model: input.model,
    reasoningEffort: input.reasoningEffort,
    preset: input.preset,
    network: input.network,
    env: { ...input.env },
    denyRead: [...input.denyRead],
    tmpDir: input.tmpDir ?? null,
    stateDir: input.stateDir ?? null,
    developerInstructions: input.developerInstructions,
    mcpServers: input.mcpServers.map((m) => ({ name: m.name, url: m.url, bearerToken: m.bearerToken })),
    sessionId: input.resume ? null : (input.sessionId ?? null),
    resume: input.resume ? { nativeThreadId: input.resume.nativeThreadId } : null,
    auth: o.auth,
    configDir: o.configDir,
    // 订阅登录不走代理（m4-spec 5.5）；服务器上的不经 /p/（D-355）。
    modelApi: !o.remote && o.auth === "api_key" && input.modelApi ? { baseUrl: input.modelApi.baseUrl, token: input.modelApi.token } : null,
    clientApp: `opendots/${o.clientVersion}`,
    ...(o.remote ? { remote: o.remote } : {}),
  };
}

export function createClaudeDriver(deps: ClaudeDriverDeps): AgentDriver {
  const logger = deps.logger ?? silentAdapterLogger;
  const timers: Timers = deps.timers ?? { setTimeout, clearTimeout };
  const openTimeoutMs = deps.openTimeoutMs ?? 120_000;
  // 服务器上的条目没有 API 密钥模式（m7-spec 8.1），用的是服务器自己的登录或密钥：runner 那头按 remote 处理，auth 只影响出错提示
  const auth = deps.remote ? "subscription" : claudeAuth(deps.runtime);

  async function openSession(input: OpenSessionInput): Promise<AgentSession> {
    const what = input.resume ? "恢复 Claude 会话失败" : "打开 Claude 会话失败";
    // 服务器上的：每次现算（连不上时 remote() 抛 MachineUnavailableError，原样往外抛）
    const remote = deps.remote?.() ?? null;
    // 服务器上的：stderr、出错信息回本机之前去掉地址里的 user:pass@（8.2）
    const red = remote && deps.redactRemoteOutput ? deps.redactRemoteOutput : (t: string) => t;
    const sdkEntry = remote ? remote.sdkEntry : deps.sdkEntry;
    const executable = remote ? remote.executable : (deps.runtime.claude?.executable ?? null);
    if (!sdkEntry) throw new ClaudeOpenError(`${what}：${remote ? claudeRemoteSdkMissing(remote.machineName) : "还没有安装 Claude Agent SDK"}`, "");
    let configDir: string | null;
    if (remote) {
      // CLAUDE_CONFIG_DIR 只在条目填了时设，不在本机建任何目录（8.2）
      configDir = remote.configDir;
    } else {
      try {
        configDir = claudeConfigDir(deps.runtime, input.stateDir);
        if (auth === "api_key") fs.mkdirSync(configDir, { recursive: true, mode: 0o700 });
      } catch (e) {
        throw new ClaudeOpenError(`${what}：${e instanceof ClaudeConfigError ? e.message : `建不了配置目录：${errorMessage(e)}`}`, "");
      }
    }
    // 本机密钥绊线（8.4）：session.open 的 env 不经 proc.spawn 的检查，起进程之前先查（原始的，runnerProcessEnv 过滤之前）
    if (remote) deps.checkRemoteEnv?.(input.env, "session.open");
    const machine: SpawnMachine = remote ? remote.machine : { kind: "local" };
    const child = await deps.processes.spawn({
      machine,
      owner: { kind: "agent", id: input.agentId },
      agentId: input.agentId,
      generation: input.generation,
      command: remote ? remote.nodePath : deps.nodePath,
      args: runnerArgs(remote ? remote.runnerEntry : deps.runnerEntry, sdkEntry),
      cwd: input.cwd,
      env: runnerProcessEnv(input.env),
    });
    const session = new ClaudeSession({
      agentId: input.agentId,
      generation: input.generation,
      child,
      model: input.model,
      logger,
      remote: remote !== null,
      ...(remote && deps.redactRemoteOutput ? { redactStderr: deps.redactRemoteOutput } : {}),
      ...(deps.uuid ? { uuid: deps.uuid } : {}),
    });
    const rpc = session.rpc;
    let timer: unknown;
    const timeout = new Promise<never>((_, reject) => {
      timer = timers.setTimeout(() => reject(new ClaudeOpenError(`${what}：超时（${openTimeoutMs} 毫秒）`, session.stderrText())), openTimeoutMs);
    });
    const open = async (): Promise<void> => {
      const init = await rpc.request("initialize", { protocolVersion: CLAUDE_RUNNER_PROTOCOL_VERSION, sdkPath: sdkEntry, executable });
      const problem = remote ? claudeRemoteVersionProblem(init, executable, remote.machineName) : claudeVersionProblem(init, executable);
      if (problem) throw new ClaudeOpenError(red(`${what}：${problem.message}`), "");
      const r = await rpc.request(
        "session.open",
        sessionOpenParams(input, {
          auth,
          configDir,
          clientVersion: deps.clientVersion ?? "0.1.0",
          remote: remote ? { inheritEnv: { names: [...remote.inheritEnv.names], prefixes: [...remote.inheritEnv.prefixes] }, readUserSettings: remote.readUserSettings } : null,
        }),
      );
      session.attach(r.nativeThreadId);
    };
    try {
      const opening = open();
      opening.catch(() => {}); // 超时之后它还可能失败，避免未处理的拒绝
      await Promise.race([opening, timeout]);
      return session;
    } catch (e) {
      // 打不开就关掉 stdin，让 runner 自己退出；进程树仍由进程管理器确认结束。
      try {
        child.closeStdin();
      } catch {
        // 已经关了
      }
      if (e instanceof ClaudeOpenError) throw e;
      const reason = red(e instanceof RunnerClosedError ? "claude-runner 提前退出" : errorMessage(e));
      logger.warn(what, { agentId: input.agentId, error: reason });
      throw new ClaudeOpenError(`${what}：${reason}`, session.stderrText());
    } finally {
      if (timer !== undefined) timers.clearTimeout(timer);
    }
  }

  return {
    kind: "claude",
    capabilities: CLAUDE_CAPABILITIES,
    openSession,
    async probe(): Promise<DriverProbe> {
      const o = await probeClaudeRuntime(deps);
      return {
        version: o.version,
        loggedIn: o.state === "ready" ? true : o.state === "needs_auth" ? false : null,
        models: o.models,
        windowsSandbox: null,
        message: o.message,
        versionMessage: o.versionMessage,
        state: o.state,
        efforts: o.efforts,
        supportedLevels: o.supportedLevels,
        capabilities: o.capabilities ?? CLAUDE_CAPABILITIES,
      };
    },
  };
}
