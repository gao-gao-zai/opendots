// SPDX-License-Identifier: GPL-3.0-or-later
// 外部大脑接口 DotBrainDriver（m5-spec 2.4），只有类型。Codex 的实现在 adapter-codex，Claude 的在 adapter-claude。
// 不复用 AgentDriver、AgentSession：Dot 要的东西 Agent 不要（补发、钩子、一次性摘要、上下文用量查询），事件含义也不同
// （Dot 要分采样边界，Agent 要条目）。Agent 的路径一字不改。
// 运行时 ExternalDotRuntime（server/src/dot/external/）只认这个接口，不认识 Codex 和 Claude；两家的差别都在驱动和它声明的能力里。
import type { TurnFailureKind } from "./enums.ts";
import type { ExternalBrainKind } from "./entities.ts";

/** 驱动声明的能力（m5-spec 2.4），运行时照着做。 */
export interface DotBrainCapabilities {
  /**
   * 工具在跑时能不能插话。Codex 等 0 核对的 V3（先按 false），Claude 为 true（插话本来就等工具结束）。
   */
  steerWhileToolRunning: boolean;
  /**
   * 哪些来源的投递能插话。Codex 全部来源；Claude 只有"你"，等 V20 核对（m5-spec 4.6）。
   * all 是全部来源，user 是只有 source=user 的。
   */
  steerSources: "all" | "user";
  /** 有没有 append（只写进记录、不开新的一轮）：Claude 有。 */
  append: boolean;
  /** 压缩后的补发怎么送：Codex 并进下一次输入，Claude 用 SessionStart 钩子。 */
  reseedVia: "next_input" | "hook";
  /** compact 能不能带 OpenDots 的摘要要求：Codex 不能（thread/compact/start 不带要求），Claude 能。 */
  compactInstructions: boolean;
  /** 第二层兜底的一次性摘要怎么跑：Codex 同一进程里开临时线程，Claude 单独的短命 runner。 */
  summary: "temp_thread" | "oneshot_runner";
}

/** 冻结的工具集（DotSession.tools 的一项），只用来核对。 */
export interface DotBrainTool {
  name: string;
  description: string;
  parameters: unknown;
}

export interface DotBrainOpenInput {
  dotId: string;
  sessionId: string;
  /** null 表示新开。 */
  nativeThreadId: string | null;
  systemPrompt: string;
  tools: readonly DotBrainTool[];
  /** Dot 的 MCP 服务（m5-spec 2.5）：服务名固定是 DOT_MCP_SERVER_NAME。 */
  mcp: { url: string; token: string };
  model: string | null;
  effort: string | null;
  contextWindow: number | null;
  /** 大脑的目录（m5-spec 2.13）：工作目录是空的。 */
  dirs: { cwd: string; stateDir: string; tmpDir: string };
  /** 认证（各家驱动自己解释：Codex 的 CODEX_HOME、Claude 的配置目录和代理令牌等）。 */
  auth: Record<string, unknown>;
  /** 拒绝读取的路径（m5-spec 2.16 的兜底）。 */
  denyRead: readonly string[];
}

/** 开线程后的自检结果（m5-spec 3.4、4.4）。不过的，驱动关掉会话。 */
export interface DotBrainSelfCheck {
  ok: boolean;
  /** 不过时的原因，写进 Dot 的错误和通知。 */
  message: string | null;
  /** 对方实际看到的工具名（核对用）。 */
  visibleTools: readonly string[];
}

export interface DotBrainOpenResult {
  nativeThreadId: string;
  contextWindow: number | null;
  autoCompactLimit: number | null;
  selfCheck: DotBrainSelfCheck;
}

export type DotBrainDeliverMode = "turn" | "steer";

/** deliver 的回执句柄：对方确认进了上下文时推 delivered {handle}（m5-spec 2.8）。 */
export interface DotBrainDeliverHandle {
  handle: string;
}

export interface DotBrainSummarizeInput {
  systemPrompt: string;
  prompt: string;
  model: string | null;
  effort: string | null;
}

export interface DotBrainContextUsage {
  contextTokens: number | null;
  window: number | null;
  autoCompactLimit: number | null;
}

/** 对话条目（m5-spec 2.4、2.9）。builtin_tool 是自带工具被调用，说明没关干净。 */
export type DotBrainItemKind = "user" | "assistant_text" | "reasoning" | "tool_call" | "tool_result" | "compaction" | "builtin_tool";
export interface DotBrainItem {
  kind: DotBrainItemKind;
  /** 对方的条目编号（有就给）。 */
  nativeId: string | null;
  text: string | null;
  /** tool_call、tool_result、builtin_tool 的工具名。 */
  tool: string | null;
  /** tool_call 的参数、tool_result 的结果原样。 */
  data: unknown;
}

/** 用量的四类里驱动能报的三类（m5-spec 2.11）：exact 真实、estimate 对方压缩后自己估的、replay 恢复后立刻推的那条。 */
export type DotBrainUsageQuality = "exact" | "estimate" | "replay";

/** 驱动推给运行时的事件（m5-spec 2.4）。 */
export type DotBrainEvent =
  | { type: "turn.started" }
  | { type: "turn.ended"; status: "completed" | "interrupted" | "failed"; errorKind: TurnFailureKind | null; message: string | null }
  | { type: "delivered"; handle: string }
  | { type: "item"; item: DotBrainItem }
  | {
      type: "usage";
      quality: DotBrainUsageQuality;
      contextTokens: number | null;
      inputTokens: number | null;
      outputTokens: number | null;
      cacheReadTokens: number | null;
      cacheWriteTokens: number | null;
      window: number | null;
      autoCompactLimit: number | null;
    }
  | { type: "compaction"; by: "opendots" | "brain"; ok: boolean; preTokens: number | null; postTokensEstimate: number | null }
  | { type: "reseed.requested"; requestId: string; trigger: string }
  | { type: "limit.reached"; resetsAt: string | null }
  | { type: "retrying"; attempt: number }
  | { type: "exited"; code: number | null; reason: string | null };

/** 一个开着的大脑会话（m5-spec 2.4 的方法表）。 */
export interface DotBrainSession {
  readonly capabilities: DotBrainCapabilities;
  onEvent(listener: (e: DotBrainEvent) => void): () => void;
  deliver(text: string, mode: DotBrainDeliverMode): Promise<DotBrainDeliverHandle>;
  /** 只有 capabilities.append 为 true 时有（Claude）。 */
  append?(text: string): Promise<void>;
  /** 让对方压缩。不支持带要求的（capabilities.compactInstructions 为 false）忽略 instructions。 */
  compact(instructions: string, reseed: string): Promise<void>;
  /** 回答对方"压缩后要补什么"的请求（Claude 的钩子）。 */
  respondReseed(requestId: string, text: string): Promise<void>;
  /** 查对方的上下文用量和自动压缩阈值，不发模型请求。没有的返回 null。 */
  contextUsage(): Promise<DotBrainContextUsage | null>;
  /** 一次性请求：不带工具、不挂 MCP、不写会话记录（第二层兜底用），同样锁工具、同样核对（m5-spec 3.9、4.2）。 */
  summarize(input: DotBrainSummarizeInput): Promise<string>;
  interrupt(): Promise<void>;
  close(): Promise<void>;
}

export interface DotBrainDriver {
  readonly kind: ExternalBrainKind;
  readonly capabilities: DotBrainCapabilities;
  /** 开会话或恢复。selfCheck 不过的，驱动关掉会话后照样返回，由运行时报出原因。 */
  open(input: DotBrainOpenInput): Promise<{ session: DotBrainSession; result: DotBrainOpenResult }>;
}
