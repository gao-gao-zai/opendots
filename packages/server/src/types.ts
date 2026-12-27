// SPDX-License-Identifier: GPL-3.0-or-later
// server 里各块之间共用的接口。各块只通过这些接口互相依赖，最后在 main.ts 里接起来。
import type {
  Command,
  CommandOutcome,
  DotMessage,
  EffectOf,
  EffectRecord,
  EffectResultOf,
  EffectType,
  IdKind,
  Item,
  Memory,
  MemoryType,
  StoredEvent,
} from "@opendots/contracts";
import type { StateView } from "@opendots/core";

export interface Clock {
  /** ISO 8601，UTC，毫秒精度。 */
  now(): string;
  nowMs(): number;
}

export interface IdGen {
  /** 前缀 + UUIDv7（2.1）。 */
  newId(kind: IdKind): string;
}

/** 提交命令（5.1）：进全局队列，串行处理，提交完成后 resolve。被拒绝的命令也 resolve（status: rejected）。 */
export interface CommandSink {
  submit(cmd: Command): Promise<CommandOutcome>;
  /** Internal notification-only scan. Commit a bounded prefix and return one durable outcome per consumed reminder. */
  submitReminderPrefix?(commands: readonly Command[]): Promise<CommandOutcome[]>;
  /** Owner confirmations are rechecked in the commit transaction, before receipt replay. */
  submitGuarded?(cmd: Command, guard: () => boolean): Promise<CommandOutcome>;
  /** 当前队首最多 64 条连续内部回调处理完后 resolve；用户、客户端或授权复核处截断，无待处理回调时返回 null。固定边界不随新提交延长。 */
  pendingCallbacksSettled?(): Promise<void> | null;
}

/** 订阅已提交的事件，严格按序号（5.1）。返回取消订阅的函数。 */
export interface EventFeed {
  subscribe(listener: (e: StoredEvent) => void): () => void;
}

export interface Receipt {
  commandId: string;
  commandType: string;
  status: "accepted" | "rejected";
  resultSequence: number | null;
  result: unknown;
  error: string | null;
}

/**
 * 一个 Dot 会话发过的、被接受了的命令（m5-spec 2.10 中断后补说明）：编号前缀 `cmd:dot:<会话>:`。
 * 这个前缀只有 actor=dot 的命令用（网页、外部程序的编号不能以 `cmd:` 开头，平台别处不拼它），回执表不存 actor。
 */
export interface DotCommandRecord {
  commandId: string;
  commandType: string;
  result: unknown;
  acceptedAt: string;
}

/** 读模型加上几种按页读取（API、DotRuntime 的查询工具用）。 */
export interface ReadStore extends StateView {
  /** Owner-only bounded list projection. Never fall back to full task bodies. */
  workOrderSummary?: (input: import("./store/work-order-summary.ts").SummaryInput) => import("./store/work-order-summary.ts").SummaryPage;
  goalWorkOrders?: (goalId: string) => import("@opendots/contracts").WorkOrder[];
  workOrderBoard?: (input: import("./store/work-order-board.ts").WorkOrderBoardInput) => import("./store/work-order-board.ts").WorkOrderBoardPage;
  receipt(commandId: string): Receipt | null;
  /** 序号大于 after 的事件，最多 limit 条；streams 为空表示全部（7.3）。 */
  eventsAfter(after: number, limit: number, streams?: { kind: string; id: string }[]): StoredEvent[];
  /** Dot 会话里 ordinal 大于 after 的消息（7.2）。 */
  dotMessages(sessionId: string, after: number, limit: number): DotMessage[];
  /** Agent 时间线里 ordinal 大于 after 的条目（7.2）。 */
  items(agentId: string, after: number, limit: number): Item[];
  /**
   * 在一个 Dot 自己的 live 记忆里全文搜索（m3-spec 4.2）：memory_search 工具和 HTTP 层用。不进 StateView，决策函数用不到。
   * SqliteStore 用 FTS5（词都 ≥ 3 个字、不含控制字符时）或逐条扫描（B 块）；内存的实现（FakeHost）一律逐条扫描，
   * 但 method 照 SQLite 的规则报（memory/search.ts 的 canUseFts），片段也用同一个函数。两种结果的格式一样。
   * 用了哪种办法由实现决定并在结果里说明（method），调用方（memory_search 的"按逐条扫描找的"）不再自己切词判断。
   */
  searchMemories(dotId: string, query: string, opts: MemorySearchOptions): MemorySearchResult;
}

/** searchMemories 的结果（m3-spec 4.2）。 */
export interface MemorySearchResult {
  /** 命中的记忆，FTS5 按 bm25 排，逐条扫描按更新时间倒序；最多 limit 条。 */
  hits: MemorySearchHit[];
  /** fts：FTS5；scan：有不到三个字的词或含控制字符的词，逐条扫描（内存的实现照同一规则报，实际都是逐条扫描）。 */
  method: "fts" | "scan";
}

export interface MemorySearchOptions {
  type?: MemoryType;
  /** 最多返回几条（memory_search 默认 10、最多 20）。 */
  limit: number;
}

/** 一条命中：记忆全文和命中位置前后的片段（前后各 40 字，折成一行，已经 escapeEnvelope，m3-spec 4.2 第 4 步）。 */
export interface MemorySearchHit {
  memory: Memory;
  snippet: string;
}

/** 数据目录下的固定位置，加上单独存放的主密钥文件。 */
export interface Paths {
  dataDir: string;
  dbFile: string;
  worktreesDir: string;
  /** 命令完整输出、检查输出（D-145）。 */
  outputsDir: string;
  /** 汇报全文（4.7）。 */
  reportsDir: string;
  /** git 加固用的空 hooks 目录（6.7）。 */
  emptyHooksDir: string;
  /** 主密钥文件：不在数据目录里（D-78 第 2 点），位置由调用方给定。 */
  masterKeyFile: string;
  logsDir: string;
  /** 私有临时目录（D-170）：agents/<Agent 编号>、runs/<运行编号>-<序号>。 */
  tmpDir: string;
  /** 记忆和用户档案的 git 仓库（m3-spec 3.2）：memory/dots/<Dot 编号>/、memory/profile/。 */
  memoryDir: string;
}

export interface EffectContext {
  /** 第几次尝试，从 1 开始。 */
  attempt: number;
  /** 动作被停止（effects.stop_requested，4.5）时触发。 */
  signal: AbortSignal;
}

export type EffectHandler<T extends EffectType> = (
  effect: EffectRecord & { body: EffectOf<T> },
  ctx: EffectContext,
) => Promise<EffectResultOf<T>>;

export type EffectHandlers = { [T in EffectType]: EffectHandler<T> };

/** 动作执行时抛出它表示不要重试，直接以失败提交结果（比如沙箱核对不一致）。 */
export class EffectFatalError extends Error {
  readonly failureKind: string;
  constructor(failureKind: string, message: string) {
    super(message);
    this.name = "EffectFatalError";
    this.failureKind = failureKind;
  }
}

/** 不入库的流式增量（D-145），推给正在看的网页；看门狗也用它判断"有动静"（5.6）。 */
export interface OutputChunk {
  agentId: string;
  itemId: string;
  chunk: string;
  stream: "command_output" | "assistant_text" | "reasoning";
}

export interface OutputFeed {
  publishOutput(chunk: OutputChunk): void;
  subscribeOutput(listener: (chunk: OutputChunk) => void): () => void;
  /** 条目结束了，不会再有它的片段（脱敏的那一层放出留着的尾巴，secrets/output-redact.ts）。 */
  endItem?(agentId: string, itemId: string): void;
  /** 这代进程结束了。 */
  endAgent?(agentId: string): void;
}

/** 每个 Agent 最近一次有动静的时间，只在内存里（5.6）。 */
export interface ActivityTracker {
  touch(agentId: string, atMs: number): void;
  lastActivity(agentId: string): number | null;
}

/** 网页会话（7.4）：数据库里只存 Cookie 的哈希。 */
export interface WebSession {
  sessionHash: string;
  createdAt: string;
  expiresAt: string;
  lastSeenAt: string;
}

export interface WebSessionStore {
  put(s: WebSession): void;
  get(sessionHash: string): WebSession | null;
  touch(sessionHash: string, at: string): void;
  delete(sessionHash: string): void;
}

/** 密钥（D-134）：主密钥加密保存；入库前按已知的值脱敏。 */
export interface SecretVault {
  /** 加密一个值，返回 base64 的密文和随机数，作为 secret.put 命令的内容。 */
  encrypt(plaintext: string): { ciphertext: string; nonce: string };
  /** 解密一个已保存的密钥；没有返回 null。 */
  reveal(name: string): string | null;
  /** 所有已保存的密钥值（脱敏用）。 */
  values(): { name: string; value: string }[];
}
