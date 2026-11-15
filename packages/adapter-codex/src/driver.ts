// SPDX-License-Identifier: GPL-3.0-or-later
// Codex 驱动（m1-spec 4.2、4.4）：每个 Agent 一个 `codex app-server` 进程（D-131），由平台的进程管理器启动。
import type { AgentCapabilities, AgentDriver, AgentSession, DriverProbe, OpenSessionInput, ProcessManager } from "@opendots/contracts";
import { appServerArgs, buildThreadResumeParams, buildThreadStartParams, expectedSandbox, restrictsSlashTmp } from "./config.ts";
import { RpcClosedError } from "./jsonrpc.ts";
import { errorMessage, silentAdapterLogger, type AdapterLogger } from "./logger.ts";
import { probeCodex, type ProbeOptions } from "./probe.ts";
import type { ThreadOpenResponse } from "./protocol.ts";
import { CodexSession } from "./session.ts";

/** Codex 0.169.0 的能力（4.2）。 */
export const CODEX_CAPABILITIES: AgentCapabilities = {
  turns: {
    steering: "immediate",
    steeringMergesMessages: false,
    interruptStopsCommands: false,
    steerDuringCompaction: false,
  },
  sessions: { resumable: true, resumeKeepsConfig: false, pendingRequestsSurviveRestart: false },
  context: { canCompact: true, compactAcceptsInstructions: false },
  workspace: { agentCanCommit: false },
  reports: { supportsMcp: true },
  usage: { reportsContextUsage: "estimated_after_compaction" },
};

export const CLIENT_INFO = { name: "opendots", title: "OpenDots", version: "0.1.0" } as const;

/** 固定值，或者每次用的时候再取（设置会变，Windows 沙箱的实现要等探测完才知道）。 */
export type DriverDep<T> = T | (() => T);

function resolveDep<T>(v: DriverDep<T>): T {
  return typeof v === "function" ? (v as () => T)() : v;
}

export interface CodexDriverDeps {
  processManager: ProcessManager;
  /** 每次 openSession、probe 时取值，改了设置不用重启。 */
  codexBinary: DriverDep<string>;
  /** 为空用 Codex 默认的 ~/.codex（D-166）。 */
  codexHome: DriverDep<string | null>;
  platform: string;
  /** 当前选定的 Windows 沙箱实现（探测结果，D-164、D-165）。 */
  windowsSandbox: DriverDep<"mxc" | "elevated" | null>;
  /** 已经按白名单构造好的 app-server 进程环境变量（4.4）。 */
  baseEnv: Record<string, string>;
  logger?: AdapterLogger;
  /** initialize + thread/start 的总超时，默认 120 秒。 */
  openTimeoutMs?: number;
  timers?: { setTimeout: typeof setTimeout; clearTimeout: typeof clearTimeout };
  /** probe 的可注入部分（测试用）。 */
  probe?: Partial<ProbeOptions>;
}

/** 打开会话失败（进程起不来、initialize 或 thread/start 出错、超时）。 */
export class CodexOpenError extends Error {
  readonly stderr: string;
  constructor(message: string, stderr: string) {
    super(stderr ? `${message}\n${stderr}` : message);
    this.name = "CodexOpenError";
    this.stderr = stderr;
  }
}

export function appServerEnv(deps: Pick<CodexDriverDeps, "baseEnv" | "codexHome">): Record<string, string> {
  const home = resolveDep(deps.codexHome);
  return home ? { ...deps.baseEnv, CODEX_HOME: home } : { ...deps.baseEnv };
}

/** 一个 Agent 的 app-server 环境：私有临时目录作为 TMPDIR（D-170，`:tmpdir` 由它决定）。 */
export function sessionEnv(deps: Pick<CodexDriverDeps, "baseEnv" | "codexHome">, input: Pick<OpenSessionInput, "preset" | "tmpDir">): Record<string, string> {
  const env = appServerEnv(deps);
  if (restrictsSlashTmp(input)) env.TMPDIR = input.tmpDir!;
  return env;
}

export function createCodexDriver(deps: CodexDriverDeps): AgentDriver {
  const logger = deps.logger ?? silentAdapterLogger;
  const timers = deps.timers ?? { setTimeout, clearTimeout };
  const openTimeoutMs = deps.openTimeoutMs ?? 120_000;

  async function openSession(input: OpenSessionInput): Promise<AgentSession> {
    const windowsSandbox = resolveDep(deps.windowsSandbox);
    if (deps.platform === "win32" && windowsSandbox === null && input.preset !== "full_access") {
      // 不设 windows.sandbox 时没有沙箱（D-164）；就绪检查没通过也是 null（D-165）。
      throw new CodexOpenError("Windows 上没有选定 Codex 沙箱实现（mxc 或 elevated），或者沙箱的就绪检查没通过，见设置里的 Codex 状态", "");
    }
    const child = await deps.processManager.spawn({
      owner: { kind: "agent", id: input.agentId },
      agentId: input.agentId,
      generation: input.generation,
      command: resolveDep(deps.codexBinary),
      args: appServerArgs(deps.platform, windowsSandbox),
      cwd: input.cwd,
      env: sessionEnv(deps, input),
    });
    const session = new CodexSession({ agentId: input.agentId, generation: input.generation, child, model: input.model, logger });
    const conn = session.connection;
    const expect = expectedSandbox(input);
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<never>((_, reject) => {
      timer = timers.setTimeout(() => reject(new CodexOpenError(`打开 Codex 会话超时（${openTimeoutMs} 毫秒）`, session.stderrText())), openTimeoutMs);
    });
    const open = async (): Promise<void> => {
      await conn.request("initialize", {
        clientInfo: { ...CLIENT_INFO },
        capabilities: { experimentalApi: false, requestAttestation: false },
      });
      conn.notify("initialized");
      const onResult = (r: ThreadOpenResponse) => session.attachThread(r, expect);
      if (input.resume) await conn.request("thread/resume", buildThreadResumeParams(input, input.resume.nativeThreadId), { onResult });
      else await conn.request("thread/start", buildThreadStartParams(input), { onResult });
    };
    try {
      const opening = open();
      opening.catch(() => {}); // 超时之后它还可能失败，避免未处理的拒绝
      await Promise.race([opening, timeout]);
      return session;
    } catch (e) {
      // 打不开就关掉 stdin，让 app-server 自己退出；进程树仍由进程管理器确认结束。
      try {
        child.closeStdin();
      } catch {
        // 已经关了
      }
      const what = input.resume ? "恢复 Codex 会话失败" : "打开 Codex 会话失败";
      if (e instanceof CodexOpenError) throw e;
      const reason = e instanceof RpcClosedError ? "codex app-server 提前退出" : errorMessage(e);
      logger.warn(what, { agentId: input.agentId, error: reason });
      throw new CodexOpenError(`${what}：${reason}`, session.stderrText());
    } finally {
      if (timer !== undefined) timers.clearTimeout(timer);
    }
  }

  return {
    kind: "codex",
    capabilities: CODEX_CAPABILITIES,
    openSession,
    probe(): Promise<DriverProbe> {
      return probeCodex({
        codexBinary: resolveDep(deps.codexBinary),
        env: appServerEnv(deps),
        platform: deps.platform,
        windowsSandbox: resolveDep(deps.windowsSandbox),
        logger,
        ...deps.probe,
      });
    },
  };
}
