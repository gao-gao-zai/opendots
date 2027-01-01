// SPDX-License-Identifier: GPL-3.0-or-later
// Codex 驱动（m1-spec 4.2、4.4）：每个 Agent 一个 `codex app-server` 进程（D-131），由平台的进程管理器启动。
import { CODEX_CAPABILITIES, type AgentDriver, type AgentSession, type DriverProbe, type OpenSessionInput, type ProcessManager, type SpawnMachine } from "@opendots/contracts";
import { appServerArgs, buildThreadResumeParams, buildThreadStartParams, checkSandbox, denyReadConflictProblem, expectedSandbox, hostConfigProblem, isOfflineToolSession, newPermissionProfileName, offlineToolConfigProblem, restrictsSlashTmp, supportsHostWorkspaceWrite, type ThreadConfigInput } from "./config.ts";
import { detectCodexCostSource } from "./cost-source.ts";
import { LoginGeneration } from "./login-generation.ts";
import { RpcClosedError } from "./jsonrpc.ts";
import { errorMessage, silentAdapterLogger, type AdapterLogger } from "./logger.ts";
import { parseVersion, probeCodex, type ProbeOptions } from "./probe.ts";
import type { ListMcpServerStatusResponse, ThreadOpenResponse } from "./protocol.ts";
import { CodexSession } from "./session.ts";

/** Codex 0.169.0 的能力（4.2）。常量在 contracts 里（m4-spec 6.1：老数据的 Agent 投影时也补它），这里接着导出。 */
export { CODEX_CAPABILITIES };

export const CLIENT_INFO = { name: "opendots", title: "OpenDots", version: "0.1.0" } as const;

/** 固定值，或者每次用的时候再取（设置会变，Windows 沙箱的实现要等探测完才知道）。 */
export type DriverDep<T> = T | (() => T);

function resolveDep<T>(v: DriverDep<T>): T {
  return typeof v === "function" ? (v as () => T)() : v;
}

export interface CodexDriverDeps {
  /** 仅本机 Codex 开启，用于绑定受管双模型审批。 */
  trackLoginGeneration?: boolean;
  processManager: ProcessManager;
  /**
   * app-server 在哪台机器上起（m7-spec 12.3、12.4 第 1 条）：必填，没有默认值。本机的驱动是 `{ kind: "local" }`；
   * 服务器上的驱动（每台机器一份，3.2）是那台机器，带上要从服务器登录环境继承的变量名（8.2、9.1）。
   */
  machine: DriverDep<SpawnMachine>;
  /** 每次 openSession、probe 时取值，改了设置不用重启。 */
  codexBinary: DriverDep<string>;
  /** 为空用 Codex 默认的 ~/.codex（D-166）。 */
  codexHome: DriverDep<string | null>;
  platform: string;
  /** 当前选定的 Windows 沙箱实现（探测结果，D-164、D-165）。 */
  windowsSandbox: DriverDep<"mxc" | "elevated" | null>;
  /** 已经按白名单构造好的 app-server 进程环境变量（4.4）。服务器上的驱动按服务器的事实和机器设置每次现算（m7-spec 8.4）。 */
  baseEnv: DriverDep<Record<string, string>>;
  logger?: AdapterLogger;
  /** initialize + thread/start 的总超时，默认 120 秒。 */
  openTimeoutMs?: number;
  timers?: { setTimeout: typeof setTimeout; clearTimeout: typeof clearTimeout };
  /** probe 的可注入部分（测试用）。 */
  probe?: Partial<ProbeOptions>;
  /**
   * 记花费（m5-spec 2.15 的表，Codex 的 Agent 照同一张表）：开线程后按线程生效的模型提供方读登录方式（account/read，带超时），
   * 记进 session.updated 的 costSource；usage.updated 带每次采样的 token。默认关（回放测试逐帧核对发出去的请求）。
   */
  trackSpend?: boolean;
  /** account/read 的超时，默认 10 秒（cost-source.ts）。 */
  accountReadTimeoutMs?: number;
  /** 每次开会话时生成权限配置名（默认 newPermissionProfileName，猜不到的随机名）。回放测试给固定的名字。 */
  permissionProfileName?: () => string;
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
  const base = resolveDep(deps.baseEnv);
  return home ? { ...base, CODEX_HOME: home } : { ...base };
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
  const loginTracker = deps.probe?.loginTracker ?? (deps.trackLoginGeneration ? new LoginGeneration() : undefined);

  async function openSession(opened: OpenSessionInput): Promise<AgentSession> {
    // 每个会话一个猜不到的权限配置名（m7-spec 8.4）：仓库里的 .codex/config.toml 不能往我们的权限配置里加可写目录。
    const input: OpenSessionInput & Pick<ThreadConfigInput, "permissionProfile"> = { ...opened, permissionProfile: (deps.permissionProfileName ?? newPermissionProfileName)() };
    // 拒绝读取盖住工作目录、可写目录的（m7-spec 8.4）：不悄悄去掉，起进程之前就报错，走打开失败的路
    const problem = hostConfigProblem(input) ?? offlineToolConfigProblem(input) ?? denyReadConflictProblem(input);
    if (problem) throw new CodexOpenError(problem, "");
    const windowsSandbox = resolveDep(deps.windowsSandbox);
    if (input.executionKind === "host" && input.preset === "workspace_write" && deps.platform !== "linux" && !(deps.platform === "win32" && windowsSandbox === "mxc")) {
      throw new CodexOpenError("此平台尚未验证 Codex 电脑任务的多目录写入沙箱，请使用只读或另建完全访问 Agent", "");
    }
    if (deps.platform === "win32" && windowsSandbox === null && input.preset !== "full_access") {
      // 不设 windows.sandbox 时没有沙箱（D-164）；就绪检查没通过也是 null（D-165）。
      throw new CodexOpenError("Windows 上没有选定 Codex 沙箱实现（mxc 或 elevated），或者沙箱的就绪检查没通过，见设置里的 Codex 状态", "");
    }
    const child = await deps.processManager.spawn({
      machine: resolveDep(deps.machine),
      owner: { kind: "agent", id: input.agentId },
      agentId: input.agentId,
      generation: input.generation,
      command: resolveDep(deps.codexBinary),
      args: appServerArgs(deps.platform, windowsSandbox, isOfflineToolSession(input)),
      cwd: input.cwd,
      env: sessionEnv(deps, input),
    });
    const session = new CodexSession({ agentId: input.agentId, generation: input.generation, child, model: input.model, logger, trackSpend: deps.trackSpend ?? false, executionKind: input.executionKind, preset: input.preset, nativeAutoReview: input.nativeAutoReview });
    const conn = session.connection;
    const verifyLogin = async (beforeTurn = false) => {
      const generation = await loginTracker?.observe(conn, { timers, timeoutMs: deps.accountReadTimeoutMs, beforeTurn });
      if (!generation || generation !== input.requiredLoginGeneration)
        throw new CodexOpenError("无法核对已批准的 Codex 登录主体，请重新检测并申请分工", "");
      input.confirmManagedLaunch?.();
    };
    const expect = expectedSandbox(input);
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<never>((_, reject) => {
      timer = timers.setTimeout(() => reject(new CodexOpenError(`打开 Codex 会话超时（${openTimeoutMs} 毫秒）`, session.stderrText())), openTimeoutMs);
    });
    const open = async (): Promise<void> => {
      const initialized = await conn.request("initialize", {
        clientInfo: { ...CLIENT_INFO },
        capabilities: { experimentalApi: input.nativeAutoReview === true, requestAttestation: false },
      });
      if (input.executionKind === "host" && input.preset === "workspace_write" && !supportsHostWorkspaceWrite(deps.platform, parseVersion(initialized.userAgent), windowsSandbox)) {
        throw new Error("此 Codex 版本尚未验证电脑任务的多目录写入沙箱，请使用已验证的版本");
      }
      conn.notify("initialized");
      if (input.requiredLoginGeneration !== undefined) {
        await verifyLogin();
        session.verifyLogin = () => verifyLogin(true);
      }
      let threadInput: ThreadConfigInput = input;
      const offlineSubject = input.offlinePlan ? "计划检查" : "电脑任务";
      if (isOfflineToolSession(input)) {
        const effective = await conn.request("config/read", { cwd: input.cwd });
        const mcp = effective.config.mcp_servers;
        if (mcp !== undefined && mcp !== null && (typeof mcp !== "object" || Array.isArray(mcp))) throw new Error(`无法解析现有 MCP 配置，不能保证${offlineSubject}关闭外部联网`);
        threadInput = { ...input, disabledMcpServers: Object.keys(mcp ?? {}) };
      }
      let modelProvider: string | null = null;
      let sandboxMatches: boolean | null = null;
      const onResult = (r: ThreadOpenResponse) => {
        if (input.requiredLoginGeneration !== undefined && (r.modelProvider !== "openai" || r.model !== input.model))
          throw new CodexOpenError("当前线程的模型或提供方与受管分工不符", "");
        modelProvider = r.modelProvider;
        sandboxMatches = session.attachThread(r, expect);
        if ((input.executionKind === "host" || input.offlinePlan || input.nativeAutoReview) && sandboxMatches === false) throw new Error(checkSandbox(r, expect).message);
      };
      if (input.resume) await conn.request("thread/resume", buildThreadResumeParams(threadInput, input.resume.nativeThreadId), { onResult });
      else await conn.request("thread/start", buildThreadStartParams(threadInput), { onResult });
      if (isOfflineToolSession(input)) {
        // 线程级清单核对也覆盖插件注入和恢复后遗留的 MCP；不能只相信配置写入成功。
        let cursor: string | null = null;
        const cursors = new Set<string>();
        do {
          const page: ListMcpServerStatusResponse = await conn.request("mcpServerStatus/list", { threadId: session.nativeThreadId, cursor });
          for (const server of page.data) {
            if (threadInput.disabledMcpServers?.includes(server.name) && server.runtimeStatus === "disabled" && !Object.keys(server.tools).length && !server.resources.length && !server.resourceTemplates.length) continue;
            const allowed = input.mcpServers.find((s) => s.name === server.name);
            if (!allowed || server.pluginId || server.httpOrigin !== new URL(allowed.url).origin) throw new Error(`断网${offlineSubject}仍有未授权 MCP 服务：${server.name}`);
          }
          cursor = page.nextCursor;
          if (cursor !== null && cursors.has(cursor)) throw new Error(`MCP 服务清单分页重复，无法确认${offlineSubject}关闭外部联网`);
          if (cursor !== null) cursors.add(cursor);
        } while (cursor !== null);
      }
      // 花费来源：看线程响应里生效的模型提供方（含 profile、项目层的配置），不是内置的 openai 直接 unknown_auth，
      // 是才调 account/read。沙箱核对不过的会话平台马上关掉，不用读。
      if (deps.trackSpend && sandboxMatches !== false) {
        session.setCostSource(await detectCodexCostSource(conn, modelProvider, { timers, timeoutMs: deps.accountReadTimeoutMs }));
      }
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
    // 版本在 probe 后才可确认；未检测前不广告多根目录写入能力。
    capabilities: { ...CODEX_CAPABILITIES, execution: { ...CODEX_CAPABILITIES.execution, hostWorkspaceWrite: false } },
    openSession,
    probe(): Promise<DriverProbe> {
      return probeCodex({
        codexBinary: resolveDep(deps.codexBinary),
        env: appServerEnv(deps),
        platform: deps.platform,
        windowsSandbox: resolveDep(deps.windowsSandbox),
        logger,
        loginTracker,
        ...deps.probe,
      });
    },
  };
}
