// SPDX-License-Identifier: GPL-3.0-or-later
// Agent 接入接口（m1-spec 4.2、4.3）和进程管理器接口（4.5）。
// 适配器只依赖这个文件；进程管理器由 server 实现，构造适配器时注入。
import { z } from "zod";
import type { RuntimeDiagnostic } from "./runtime-diagnostics.ts";
import * as E from "./enums.ts";
import type { AgentCapabilities } from "./capabilities.ts";
import { FileChange, ItemTool, type AgentRuntime, type RuntimeAntigravitySandboxStatus, type RuntimeSandboxStatus } from "./entities.ts";

// ---------- 统一事件（4.3） ----------

export const DriverItem = z.object({
  /** OpenDots 的编号：`itm:codex:<agentId>:<原生编号>`。 */
  id: z.string(),
  nativeId: z.string(),
  type: E.ItemType,
  status: E.ItemStatus,
  text: z.string().nullable(),
  command: z.string().nullable(),
  cwd: z.string().nullable(),
  exitCode: z.number().int().nullable(),
  /** 完整输出（条目完成时给）。超过约 8KB 的由平台存成文件（D-145）。 */
  output: z.string().nullable(),
  /** 平台把超长输出存成文件后填上（D-145），这时 output 只是最后一部分。 */
  outputFile: z.string().nullable().optional(),
  files: z.array(FileChange).nullable(),
  requestId: z.string().nullable(),
  /** tool_call 条目的工具（MCP 工具、动态工具、联网搜索，m2-spec 2.2）；别的条目不给或为 null。 */
  tool: ItemTool.nullable().optional(),
});
export type DriverItem = z.infer<typeof DriverItem>;

export const DriverRequest = z.object({
  /** OpenDots 的编号：`req:codex:<agentId>:<代次>:<原生编号>`。 */
  id: z.string(),
  kind: z.enum(["agent_approval", "agent_question"]),
  status: z.enum(["pending", "resolved", "expired"]),
  nativeMethod: z.string(),
  nativeParams: z.unknown(),
  title: z.string(),
  body: z.string(),
  hasFullText: z.boolean(),
  isBlocking: z.boolean(),
  options: z.array(z.object({ id: z.string(), label: z.string() })),
  itemNativeId: z.string().nullable(),
  /** 能授予联网的权限请求（D-135），网页上标明。 */
  grantsNetwork: z.boolean().default(false),
  /** 原生审核或平台硬限制已完成的决定；不是等待人工批准的请求。 */
  nativeReview: z.object({
    source: z.enum(["native_codex", "native_claude", "platform"]),
    decision: z.enum(["allow_once", "deny"]),
    reason: z.string().trim().min(1).max(2000),
  }).optional(),
});
export type DriverRequest = z.infer<typeof DriverRequest>;

export const AgentEvent = z.discriminatedUnion("type", [
  z.object({
    type: z.literal("session.updated"),
    status: z.enum(["ready", "exited"]),
    nativeThreadId: z.string().nullable(),
    model: z.string().nullable(),
    /** Codex 回报的实际沙箱，用来核对（4.4）。 */
    sandbox: z.unknown().nullable(),
    sandboxMatches: z.boolean().nullable(),
    message: z.string().nullable(),
    /**
     * 这个会话的花费来源（m5-spec 2.15 的表，Codex 的 Agent 照同一张表）：Codex 驱动开线程后读出登录方式补上；
     * 不给表示驱动不知道（别家、老驱动），平台不按它记账。
     */
    costSource: E.SpendSource.optional(),
  }),
  z.object({
    type: z.literal("turn.updated"),
    turnId: z.string(),
    status: z.literal("running"),
    nativeTurnId: z.string().nullable(),
  }),
  z.object({
    type: z.literal("turn.terminal"),
    turnId: z.string(),
    nativeTurnId: z.string().nullable(),
    status: z.enum(["completed", "interrupted", "failed"]),
    failure: z.object({ kind: E.TurnFailureKind, message: z.string() }).nullable(),
  }),
  z.object({ type: z.literal("item.updated"), turnId: z.string().nullable(), item: DriverItem }),
  z.object({ type: z.literal("request.updated"), turnId: z.string().nullable(), request: DriverRequest }),
  z.object({
    type: z.literal("usage.updated"),
    contextTokens: z.number().int().nullable(),
    isEstimate: z.boolean(),
    totalTokens: z.number().int().nullable(),
    window: z.number().int().nullable(),
    /** 外部智能体自己估算的会话累计花费（Claude 的 total_cost_usd，m4-spec 5.8）。Codex 不给。 */
    costUsd: z.number().nullable().default(null),
    /**
     * 一次采样的 token（Codex 的 `last`，m5-spec 2.15、3.8）：只有真实读数（不是压缩后的估计、恢复后的重放）、
     * 而且对得上 OpenDots 的轮次时给。inputTokens 不含缓存命中的部分（和代理记的口径一样）。平台按轮次累计，算 token_estimate。
     */
    sample: z
      .object({
        turnId: z.string(),
        inputTokens: z.number().int().nonnegative(),
        cacheReadTokens: z.number().int().nonnegative(),
        cacheWriteTokens: z.number().int().nonnegative(),
        outputTokens: z.number().int().nonnegative(),
      })
      .optional(),
  }),
  z.object({
    type: z.literal("account.updated"),
    usedPercent: z.number().nullable(),
    resetsAt: z.string().nullable(),
    reached: z.boolean(),
    raw: z.unknown().nullable(),
  }),
  z.object({ type: z.literal("limit.reached"), resetsAt: z.string().nullable(), message: z.string() }),
]);
export type AgentEvent = z.infer<typeof AgentEvent>;

/** 不入库的流式增量（D-145），单独走一条回调。 */
export interface OutputDelta {
  itemId: string;
  kind: "command_output" | "assistant_text" | "reasoning";
  chunk: string;
}

// ---------- 能力（4.2） ----------
// AgentCapabilities 的 zod 定义和 Codex 的常量 CODEX_CAPABILITIES 在 capabilities.ts（m4-spec 6.1：Agent 上也存一份）。

// ---------- 驱动和会话（4.2） ----------

export interface McpServerSpec {
  name: string;
  url: string;
  bearerToken: string;
}

export interface DriverProbe {
  diagnostic?: RuntimeDiagnostic;
  /** 仅本机 Codex。随机生成的登录代次，不含账号标识。 */
  loginGeneration?: string;
  version: string | null;
  loggedIn: boolean | null;
  models: string[];
  windowsSandbox: null | {
    readiness: string | null;
    effective: "mxc" | "elevated" | null;
    probeOk: boolean | null;
    probeMessage: string | null;
  };
  message: string | null;
  /** 只关于版本的那一句提示（比如和测试过的版本不同），用来发 driver_version 通知；message 里也有。 */
  versionMessage?: string | null;
  // ---- 里程碑 4（m4-spec 2.2、第 7 节）：条目检测结果里的几项。Codex 不给，由后台按现在的规则推。 ----
  /** 检测出的状态；不给时由后台按 version、loggedIn 推。 */
  state?: E.RuntimeState;
  /** 可选的思考强度。 */
  efforts?: string[];
  /** 支持的档位（m4-spec 3.4）。 */
  supportedLevels?: E.AgentPreset[];
  /** 能力（ACP 的由 initialize 推出，m4-spec 6.1）；不给用驱动的 capabilities。 */
  capabilities?: AgentCapabilities;
  /** 内置轻量助手探测出的系统沙箱状态（D-358）。 */
  sandbox?: RuntimeSandboxStatus | null;
  /** Antigravity 条目的沙箱自检结果。 */
  antigravitySandbox?: RuntimeAntigravitySandboxStatus | null;
}

/** Only the driver can assert that it failed before issuing the native turn request. */
export class TurnPreflightError extends Error {
  override readonly name = "TurnPreflightError";
  readonly retry?: { retryAfterMs?: number };
  constructor(message: string, retry?: { retryAfterMs?: number }) { super(message); this.retry = retry; }
}
export interface OpenSessionInput {
  /** A single approved workspace check also excludes inherited tools and external services. */
  offlinePlan?: boolean;
  /** 受管双模型分工须在本会话发起模型调用前再次核对。 */
  requiredLoginGeneration?: string;
  /** 等待账号核对期间工单可能已经暂停。仅限本机驱动同步回查，不传给 CLI。 */
  confirmManagedLaunch?: () => void;
  agentId: string;
  generation: number;
  cwd: string;
  /** 电脑任务工作环境内的平台托管结果目录。 */
  hostOutputDir?: string;
  /** 旧调用缺省为项目任务；电脑任务用平台准备的稳定目录。 */
  executionKind?: "workspace" | "host";
  writeRoots?: string[];
  model: string | null;
  reasoningEffort: string | null;
  preset: E.AgentPreset;
  network: boolean;
  /** 使用驱动自带的自动审核；不允许退回人工或绕过平台权限上限。 */
  nativeAutoReview?: boolean;
  /** 给 Agent 执行的命令补上的环境变量（D-162、D-167）。 */
  env: Record<string, string>;
  /**
   * 命令从 app-server 自己的环境里原样带过去的变量名（m7-spec 9.1）：服务器上联网的 Codex Agent、机器设置里没填代理时，
   * 代理变量的值由助手从服务器的登录环境填进 app-server 的环境，不回本机，本机只给名字。不给或为空：照原来的继承规则。
   */
  inheritEnv?: string[];
  denyRead: string[];
  /**
   * 私有临时目录（D-170）：作为 app-server 的 TMPDIR，权限配置里 /tmp 改为只读。
   * 只给工作区可写的 Agent（Windows 除外）；不给就是 null 或不传，沿用原来的行为。
   */
  tmpDir?: string | null;
  developerInstructions: string;
  mcpServers: McpServerSpec[];
  resume: { nativeThreadId: string } | null;
  // ---- 里程碑 4（m4-spec 4.2、5.3、5.4、9.2）。都是可选的，Codex 不用。 ----
  /** 新开会话的编号，由决策函数预先生成、开会话前就落库（Claude，m4-spec 5.4）；它就是 nativeThreadId。 */
  sessionId?: string;
  /** Agent 用的条目。 */
  runtimeId?: string;
  /** 智能体自己的状态目录（dsh 的 home、Claude 的配置目录，Agent.stateDir）。 */
  stateDir?: string | null;
  /** 模型接口代理（m4-spec 9.2）：地址和这代进程的令牌。不走代理（关了代理、订阅登录）时为 null。 */
  modelApi?: { baseUrl: string; token: string } | null;
}

export type SteerResult = "steered" | "no_active_turn" | "not_steerable";

/** 回复 live 请求：审批是一个决定（选项编号），提问是答案文本。 */
export type RequestResponse =
  | { kind: "decision"; optionId: string; reason?: string }
  | { kind: "answer"; text: string; answers?: Record<string, string> };

export interface AgentSession {
  readonly nativeThreadId: string;
  /** Codex 在打开或恢复线程时实际返回的模型，供受管单在付费调用前核对。 */
  readonly openedModel?: string | null;
  /** 统一事件流。每个事件带适配器在这代进程里的递增序号，用来拼命令编号（5.2）。 */
  onEvent(listener: (event: AgentEvent, seq: number) => void): void;
  onOutput(listener: (delta: OutputDelta) => void): void;
  /** 进程退出时调用一次。 */
  onExit(listener: (info: { code: number | null; signal: string | null }) => void): void;
  startTurn(input: { turnId: string; text: string; signal?: { readonly aborted: boolean } }): Promise<void>;
  steer(input: { turnId: string; text: string }): Promise<SteerResult>;
  interrupt(input: { turnId: string }): Promise<void>;
  respond(input: { requestId: string; response: RequestResponse }): Promise<void>;
  compact?(): Promise<void>;
  /** 退订线程；进程由进程管理器结束（4.5）。 */
  close(): Promise<void>;
}

export interface AgentDriver {
  readonly kind: E.RuntimeKind;
  readonly capabilities: AgentCapabilities;
  probe(): Promise<DriverProbe>;
  openSession(input: OpenSessionInput): Promise<AgentSession>;
}

/** 按条目取驱动（m4-spec 2.5）。app.ts 建一个，AgentSupervisor 打开会话时按 Agent 的 runtimeId 取。 */
export interface DriverRegistry {
  /**
   * 按条目取驱动。条目停用时照样给：停用只挡新派的 Agent，已经派出的要开会话、恢复会话时不能失败。
   * 条目不存在时抛错，由执行器按"配置不可用"处理（m4-spec 2.3 保证有 Agent 用的条目删不掉）。
   * 里程碑 7（m7-spec 8.1）：machineId 是 Agent 所在的机器（本机为 null），必须和条目的机器一样，不一样抛 config_mismatch。
   */
  driverFor(runtimeId: string, machineId: string | null): AgentDriver;
  /** 条目的配置变了（启用、改命令、换密钥）时重建这个条目的驱动；已经打开的会话不受影响，下次开会话时用新的。 */
  reload(runtime: AgentRuntime): void;
}

/**
 * 按种类构造驱动（测试注入点，m4-spec 2.5、12.1）。参数里的进程管理器用来登记进程；claude、acp 另给条目，
 * 一个条目一个驱动。codex 只有一个条目，不给条目。
 */
export interface DriverFactories {
  codex?: (processes: ProcessManager) => AgentDriver;
  claude?: (processes: ProcessManager, runtime: AgentRuntime) => AgentDriver;
  acp?: (processes: ProcessManager, runtime: AgentRuntime) => AgentDriver;
  builtin?: (processes: ProcessManager, runtime: AgentRuntime) => AgentDriver;
  antigravity?: (processes: ProcessManager, runtime: AgentRuntime) => AgentDriver;
}

// ---------- 进程管理器（4.5） ----------

/**
 * 进程在哪台机器上起（m7-spec 12.3、12.4 第 1 条）：没有默认值，所有调用点（驱动、检查、平台 git、探测）都要显式写。
 * ProcessManager 在最外层按它分派：本机照旧；远端交给 RemoteProcessManager，不经本机的 resolveArgv、windowsJoin、selectBackend。
 */
/**
 * `claudeRunner`：这个进程是服务器上的 claude-runner（`args[0]` 是 `<根>/bin/<助手版本>/claude-runner.mjs`），
 * 助手起之前核对这个文件的 sha256 等于 HELLO 里本机给的（m7-spec 3.5、8.2），对不上就不起。
 */
export type SpawnMachine = { kind: "local" } | { kind: "remote"; machineId: string; inheritEnv?: RemoteInheritEnv; claudeRunner?: true };

/**
 * 服务器上的进程要从服务器登录环境里继承的变量（m7-spec 3.5、8.2、9.1）：本机只给名字和前缀，值由助手从它内存里的
 * 登录环境（`$SHELL -lc 'env -0'`）填，不回本机。本机已经在 SpawnSpec.env 里给了的变量不覆盖；NO_PROXY、no_proxy
 * 由助手并上本机的回环地址。没有这一项（或者名字、前缀都空）就不继承任何变量。
 */
export interface RemoteInheritEnv {
  /** 变量名（区分大小写），比如机器设置里的"要继承的环境变量"、代理变量。 */
  names: readonly string[];
  /** 前缀，比如 Claude 的 `ANTHROPIC_`、`CLAUDE_CODE_`。 */
  prefixes: readonly string[];
}

export interface SpawnSpec {
  /** 必填，没有默认值（m7-spec 12.3）。 */
  machine: SpawnMachine;
  owner: { kind: E.ProcessOwnerKind; id: string };
  agentId: string | null;
  generation: number;
  command: string;
  args: string[];
  cwd: string;
  /** 完整的环境变量（不继承平台的环境，4.4）。 */
  env: Record<string, string>;
  /**
   * 时限（毫秒，从起进程算）：服务器上的进程由助手到点自己杀整棵树，本机的计时器丢了也不会跑过头（m7-spec 6.6）。
   * 只是兜底：调用方照旧自己计时、记"超时"。本机进程不看它。不给就不限。
   */
  deadlineMs?: number;
  /**
   * 仅本机 POSIX（Linux bwrap --ro-bind-data 遮盖文件/socket，D-358）：从 startFd 开始额外挂 count 条立即可读 EOF 的空管道。
   * Linux 包装器占用了 fd 3，因此 Linux 下 startFd 必须 >= 4；Windows 或远端不支持，传 count > 0 直接报错。
   */
  extraEmptyPipes?: { startFd: number; count: number };
  /**
   * 仅本机的可信生命周期屏障。整棵进程树及输出流结束后、发布 process.exited 前调用。
   * 用于完成仍占用原工作区写锁的受信回写或清理；不得来自模型参数或发往远端。
   * 拒绝时保留 running 记录，exited 与 terminate 均拒绝，等待显式恢复。
   */
  beforeExit?: (exit: ManagedExit) => Promise<void>;
}

export interface ManagedChild {
  readonly processId: string;
  readonly pid: number;
  write(data: string): void;
  closeStdin(): void;
  onStdout(listener: (chunk: string) => void): void;
  onStderr(listener: (chunk: string) => void): void;
  /**
   * 进程树确认结束后才 resolve（D-138）。
   * 里程碑 7（m7-spec 4.6 第 6 条）：远端进程在和服务器的连接断了时就 resolve，带 `lost: true`（code、signal 为 null），
   * 驱动和监工能马上收尾；这时进程树还没确认结束，库里的 process.exited 要等重连确认（4.4）后才提交。本机进程不带 lost。
   * 等 exited 拿结果、并按"进程树已经确认结束"往下做的调用方（记检查结果、删临时目录……）见到 lost 不能当成退出：
   * 抛 MachineUnavailableError（server 的 remote/errors.ts 的 throwIfLost），等连上再做。
   * 本机 beforeExit 屏障失败时 reject；此时原生进程树已结束，但可信收尾未完成，
   * process.exited 不发布，不能据此释放写锁或宣称生命周期已完成。
   */
  readonly exited: Promise<ManagedExit>;
}

/** ManagedChild.exited 的结果。 */
export interface ManagedExit {
  code: number | null;
  signal: string | null;
  /** 远端进程随连接断了（m7-spec 4.6 第 6 条）：进程树还没确认结束。 */
  lost?: true;
}

export interface ProcessManager {
  spawn(spec: SpawnSpec): Promise<ManagedChild>;
  /** 结束整棵进程树，等确认结束后返回。 */
  terminate(processId: string, reason: E.TerminateReason): Promise<void>;
}
