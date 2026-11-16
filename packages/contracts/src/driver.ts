// SPDX-License-Identifier: GPL-3.0-or-later
// Agent 接入接口（m1-spec 4.2、4.3）和进程管理器接口（4.5）。
// 适配器只依赖这个文件；进程管理器由 server 实现，构造适配器时注入。
import { z } from "zod";
import * as E from "./enums.ts";
import { FileChange, ItemTool } from "./entities.ts";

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

export interface AgentCapabilities {
  turns: {
    steering: "immediate" | "after_tools" | "none";
    steeringMergesMessages: boolean;
    interruptStopsCommands: boolean;
    steerDuringCompaction: boolean;
  };
  sessions: { resumable: boolean; resumeKeepsConfig: boolean; pendingRequestsSurviveRestart: boolean };
  context: { canCompact: boolean; compactAcceptsInstructions: boolean };
  workspace: { agentCanCommit: boolean };
  reports: { supportsMcp: boolean };
  usage: { reportsContextUsage: "exact" | "estimated_after_compaction" | "none" };
}

// ---------- 驱动和会话（4.2） ----------

export interface McpServerSpec {
  name: string;
  url: string;
  bearerToken: string;
}

export interface DriverProbe {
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
}

export interface OpenSessionInput {
  agentId: string;
  generation: number;
  cwd: string;
  model: string | null;
  reasoningEffort: string | null;
  preset: E.AgentPreset;
  network: boolean;
  /** 给 Agent 执行的命令补上的环境变量（D-162、D-167）。 */
  env: Record<string, string>;
  denyRead: string[];
  /**
   * 私有临时目录（D-170）：作为 app-server 的 TMPDIR，权限配置里 /tmp 改为只读。
   * 只给工作区可写的 Agent（Windows 除外）；不给就是 null 或不传，沿用原来的行为。
   */
  tmpDir?: string | null;
  developerInstructions: string;
  mcpServers: McpServerSpec[];
  resume: { nativeThreadId: string } | null;
}

export type SteerResult = "steered" | "no_active_turn" | "not_steerable";

/** 回复 live 请求：审批是一个决定（选项编号），提问是答案文本。 */
export type RequestResponse =
  | { kind: "decision"; optionId: string }
  | { kind: "answer"; text: string; answers?: Record<string, string> };

export interface AgentSession {
  readonly nativeThreadId: string;
  /** 统一事件流。每个事件带适配器在这代进程里的递增序号，用来拼命令编号（5.2）。 */
  onEvent(listener: (event: AgentEvent, seq: number) => void): void;
  onOutput(listener: (delta: OutputDelta) => void): void;
  /** 进程退出时调用一次。 */
  onExit(listener: (info: { code: number | null; signal: string | null }) => void): void;
  startTurn(input: { turnId: string; text: string }): Promise<void>;
  steer(input: { turnId: string; text: string }): Promise<SteerResult>;
  interrupt(input: { turnId: string }): Promise<void>;
  respond(input: { requestId: string; response: RequestResponse }): Promise<void>;
  compact?(): Promise<void>;
  /** 退订线程；进程由进程管理器结束（4.5）。 */
  close(): Promise<void>;
}

export interface AgentDriver {
  readonly kind: "codex";
  readonly capabilities: AgentCapabilities;
  probe(): Promise<DriverProbe>;
  openSession(input: OpenSessionInput): Promise<AgentSession>;
}

// ---------- 进程管理器（4.5） ----------

export interface SpawnSpec {
  owner: { kind: E.ProcessOwnerKind; id: string };
  agentId: string | null;
  generation: number;
  command: string;
  args: string[];
  cwd: string;
  /** 完整的环境变量（不继承平台的环境，4.4）。 */
  env: Record<string, string>;
}

export interface ManagedChild {
  readonly processId: string;
  readonly pid: number;
  write(data: string): void;
  closeStdin(): void;
  onStdout(listener: (chunk: string) => void): void;
  onStderr(listener: (chunk: string) => void): void;
  /** 进程树确认结束后才 resolve（D-138）。 */
  readonly exited: Promise<{ code: number | null; signal: string | null }>;
}

export interface ProcessManager {
  spawn(spec: SpawnSpec): Promise<ManagedChild>;
  /** 结束整棵进程树，等确认结束后返回。 */
  terminate(processId: string, reason: E.TerminateReason): Promise<void>;
}
