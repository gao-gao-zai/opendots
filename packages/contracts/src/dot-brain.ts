// SPDX-License-Identifier: GPL-3.0-or-later
// 外部大脑接口 DotBrainDriver（m5-spec 2.4），只有类型。Codex 的实现在 adapter-codex，Claude 的在 adapter-claude。
// 不复用 AgentDriver、AgentSession：Dot 要的东西 Agent 不要（补发、钩子、一次性摘要、上下文用量查询），事件含义也不同
// （Dot 要分采样边界，Agent 要条目）。Agent 的路径一字不改。
// 运行时 ExternalDotRuntime（server/src/dot/external/）只认这个接口，不认识 Codex 和 Claude；两家的差别都在驱动和它声明的能力里。
import type { AccountQuotaSample } from "./account-quota.ts";
import type { CostSource, TurnFailureKind } from "./enums.ts";
import type { ExternalBrainKind } from "./entities.ts";

/** 驱动声明的能力（m5-spec 2.4），运行时照着做。 */
export interface DotBrainCapabilities {
  /**
   * 工具在跑时能不能插话。Codex 为 true（0 核对 V3：插话不取消 MCP 工具），Claude 为 true（插话本来就等工具结束）。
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
  /**
   * open 的 contextWindow（你手动覆盖的窗口）会不会下发给对方（m5-spec 2.11）。Codex 会：换算成线程配置的
   * model_auto_compact_token_limit，只在开线程、恢复时下发。Claude 不会：CLI 用自己报的窗口和默认的自动压缩阈值，覆盖只影响
   * OpenDots 的触发点和硬线。为 true 时，会话开着的时候你改了覆盖，运行时在下一轮开始前关掉进程、恢复线程，让新值生效。
   */
  appliesContextWindow: boolean;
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
  /**
   * 你手动覆盖的窗口，null 是没覆盖（m5-spec 2.11）。只改窗口不接替马上生效：看 Dot 现在的大脑（core 也记进会话的快照）。
   * capabilities.appliesContextWindow 为 true 的驱动下发给对方，为 false 的不看。
   */
  contextWindow: number | null;
  /** 大脑的目录（m5-spec 2.13）：工作目录是空的。 */
  dirs: { cwd: string; stateDir: string; tmpDir: string };
  /** 认证（各家驱动自己解释：Codex 的 CODEX_HOME、Claude 的配置目录和代理令牌等）。 */
  auth: Record<string, unknown>;
  /** 拒绝读取的路径（m5-spec 2.16 的兜底）。 */
  denyRead: readonly string[];
  /**
   * 里程碑 5 A 块补充（可选）：D-308 的退路（第 16 节第 23 题，D-310、D-311）。你给这个 Dot 勾了"我知道它可能执行只读命令"
   * （brain.readOnlyCommandsAck）。Codex：dotToolCheck 不过时照样开线程（权限配置不变：只读、整个拒绝读取 `/`、断网、审批一律拒绝，
   * 命令一律失败），结果里 readOnlyFallback 为 true。dotToolCheck 通过时不看它。别的驱动不看它。不给就是没勾。
   */
  readOnlyFallback?: boolean;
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
  /** 对方自己的窗口（Codex 是 config.toml 的 model_context_window），不是 open 带的覆盖；不知道为 null。 */
  contextWindow: number | null;
  /** 对方这个进程用的自动压缩阈值（Codex 是下发的 model_auto_compact_token_limit，覆盖换算的就是它）；不知道为 null。 */
  autoCompactLimit: number | null;
  selfCheck: DotBrainSelfCheck;
  /**
   * 里程碑 5 A 块补充（可选）：这个会话的花费来源（m5-spec 2.15 的表）。Codex 按 config/read 的 model_provider
   * 和 account/read 判断；不给（undefined）时运行时记 null。
   */
  costSource?: CostSource | null;
  /** 里程碑 5 A 块补充（可选）：大脑程序的版本，网页的大脑卡片用（m5-spec 2.16）。 */
  version?: string | null;
  /**
   * 里程碑 5 A 块补充（可选）：这个会话跑在 D-308 的退路模式上（open 带了 readOnlyFallback，而且自带工具的核对没过）。
   * 运行时据此把自带工具改成只记录、不打断不暂停（m5-spec 2.9），网页标"不执行命令只靠提示词"。不给就是 false。
   */
  readOnlyFallback?: boolean;
}

export type DotBrainDeliverMode = "turn" | "steer";

/** deliver 的回执句柄：对方确认进了上下文时推 delivered {handle}（m5-spec 2.8）。 */
export interface DotBrainDeliverHandle {
  handle: string;
  /**
   * 里程碑 5 A 块补充（可选）：对方没收下这次 deliver（m5-spec 2.8 的插话表）。不给就是收下了。
   * - no_active_turn：插话时已经没有进行中的一轮（Codex），运行时改开新的一轮；
   * - not_steerable：这一轮现在不能插话（Codex 正在压缩），运行时等这一轮结束再发；
   * - turn_active：开新的一轮时已经有一轮在跑，运行时改用插话。
   * 被拒的那次不会再推 delivered。
   */
  rejected?: "no_active_turn" | "not_steerable" | "turn_active";
}

export interface DotBrainSummarizeInput {
  systemPrompt: string;
  prompt: string;
  model: string | null;
  effort: string | null;
  /**
   * 里程碑 5 整体审查补充（可选）：运行时不再要这次摘要了（Dot 暂停、超时、关会话、换大脑、删除、服务停止，m5-spec 2.13）。
   * 驱动收到 abort 就结束这次摘要用的进程（一次性摘要的短命 runner）、作废它现取的凭据，返回的 promise 随即 reject。不给就不能取消。
   */
  signal?: DotBrainAbortSignal;
}

/** 取消信号：AbortSignal 里驱动用得到的那一小部分（contracts 不依赖 DOM、Node 的类型，传真的 AbortSignal 就行）。 */
export interface DotBrainAbortSignal {
  readonly aborted: boolean;
  addEventListener(type: "abort", listener: () => void, options?: { once?: boolean }): void;
  removeEventListener(type: "abort", listener: () => void): void;
}

export interface DotBrainContextUsage {
  contextTokens: number | null;
  window: number | null;
  autoCompactLimit: number | null;
}

/**
 * 对话条目（m5-spec 2.4、2.9）。builtin_tool 是自带工具被调用，说明没关干净。
 * 里程碑 5 A 块补充（A-LOCK-1）：Codex 有的自带工具不出任何条目（代码模式的 `exec`，模型目录被后端盖过时才会有），驱动只能
 * 按采样边界间接推断：同一轮里一次采样既没有文字也没有 Dot 工具调用，后面又采样了一次。推断出来的 builtin_tool 的
 * nativeId 为 null、tool 是 "unseen_tool"（adapter-codex 的 UNSEEN_TOOL），在下一次采样开头才推，工具已经跑完了（事后的）。
 * 它分不清"自带工具真跑了"和"模型调了不存在的工具"（Codex 回 unsupported call，什么也没跑），两种都报；同一次采样里先有
 * 文字再调、中间插进了输入或重试的推断不出来（m5-spec 2.16）。
 */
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
  | {
      type: "turn.ended";
      status: "completed" | "interrupted" | "failed";
      errorKind: TurnFailureKind | null;
      message: string | null;
      /**
       * 里程碑 5 B 块补充（可选）：这一轮的花费（美元），只有花费来源是 agent_reported 的驱动给（m5-spec 2.15：没走代理的 Claude
       * 用 result 的 total_cost_usd 和上一轮的差值，驱动自己算好差值）。不给（undefined）或 null 时运行时不按它记花费。
       */
      costUsd?: number | null;
    }
  | { type: "delivered"; handle: string }
  | { type: "item"; item: DotBrainItem }
  /** 正在生成的可见回答；完整正文仍由 item 提供，不能把增量再写进正式消息。 */
  | { type: "text.delta"; nativeId: string; text: string }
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
  | { type: "account.updated"; usedPercent: number | null; resetsAt: string | null; raw?: AccountQuotaSample | null }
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
  /**
   * 里程碑 5 A 块补充（可选）：对方记录里这个线程的用户消息原文（旧的在前），恢复后对账用（m5-spec 2.8：
   * Codex 用 thread/turns/list）。运行时按信封里的投递编号认出哪些批其实已经送达，不重发。
   * 对不了账的（Claude 恢复时不回放记录）不实现，没确认的批照样重发。
   */
  userMessages?(): Promise<readonly string[]>;
  /** 一次性请求：不带工具、不挂 MCP、不写会话记录（第二层兜底用），同样锁工具、同样核对（m5-spec 3.9、4.2）。 */
  summarize(input: DotBrainSummarizeInput): Promise<string>;
  interrupt(): Promise<void>;
  close(): Promise<void>;
}

/**
 * 不开会话的一次性摘要用到的（DotBrainDriver.summarize）。readOnlyFallback：这个 Dot 勾着 D-308 的退路（Codex 核对出多了自带工具时
 * 照样做，临时线程里调了自带工具照样算失败）；不给就是没勾。
 */
export type DotBrainDetachedSummaryInput = Pick<DotBrainOpenInput, "dotId" | "sessionId" | "model" | "effort" | "dirs" | "readOnlyFallback">;

/** 一次性问答。完成隔离检查后、把问题交给模型前调用 beforeSend 一次。
 *  回报本轮累计用量。不得复用办事会话、挂载工具或降级到只读命令。 */
export interface DotBrainAnswerInput extends DotBrainSummarizeInput {
  beforeSend(): void;
  onUsage(usage: {
    costSource?: "unknown_auth" | "unmetered" | "token_estimate";
    inputTokens?: number | null;
    outputTokens?: number | null;
    cacheReadTokens?: number | null;
    cacheWriteTokens?: number | null;
    costUsd?: number | null;
  }): void;
}

export interface DotBrainDriver {
  answer?(input: DotBrainDetachedSummaryInput, s: DotBrainAnswerInput): Promise<string>;
  readonly kind: ExternalBrainKind;
  readonly capabilities: DotBrainCapabilities;
  /** 开会话或恢复。selfCheck 不过的，驱动关掉会话后照样返回，由运行时报出原因。 */
  open(input: DotBrainOpenInput): Promise<{ session: DotBrainSession; result: DotBrainOpenResult }>;
  /**
   * 里程碑 5 B 块补充（可选）：不开会话的一次性摘要，和 DotBrainSession.summarize 一样锁工具、一样核对。恢复失败（Claude 的会话记录
   * 不在、Codex 的线程或 rollout 丢了）时旧会话开不了，第二层兜底的摘要用它（m5-spec 2.12、3.9、4.10，场景 126、114d）。
   * Claude 起短命的 runner（oneshot_runner）；Codex 起短命的 app-server、开临时线程（temp_thread，A 块收尾）。
   */
  summarize?(input: DotBrainDetachedSummaryInput, s: DotBrainSummarizeInput): Promise<string>;
}
