// SPDX-License-Identifier: GPL-3.0-or-later
// 测试用的假大脑驱动（DotBrainDriver，m5-spec 2.4）：不起进程、不调模型。测试自己推事件（emit），查运行时调了哪些方法。
// 另有一个分步的定时器：短的（合并窗口）自动在下一个宏任务触发，长的（空闲停进程、退避、压缩超时）留着由测试手动触发。
import type {
  DotBrainCapabilities,
  DotBrainContextUsage,
  DotBrainDeliverHandle,
  DotBrainDeliverMode,
  DotBrainDriver,
  DotBrainEvent,
  DotBrainOpenInput,
  DotBrainOpenResult,
  DotBrainSession,
  DotBrainSummarizeInput,
  ExternalBrainKind,
} from "@opendots/contracts";
import type { Timers } from "../deps.ts";

/** 和 Codex 驱动一样的能力（CODEX_DOT_CAPABILITIES）。 */
export const CODEX_LIKE: DotBrainCapabilities = {
  steerWhileToolRunning: true,
  steerSources: "all",
  append: false,
  reseedVia: "next_input",
  compactInstructions: false,
  summary: "temp_thread",
  appliesContextWindow: true,
};

/** 和 Claude 驱动一样的能力（插话只有你的、钩子补发）。 */
export const CLAUDE_LIKE: DotBrainCapabilities = {
  steerWhileToolRunning: true,
  steerSources: "user",
  append: true,
  reseedVia: "hook",
  compactInstructions: true,
  summary: "oneshot_runner",
  appliesContextWindow: false,
};

export interface FakeDelivery {
  text: string;
  mode: DotBrainDeliverMode;
  handle: string;
  rejected: DotBrainDeliverHandle["rejected"] | undefined;
}

export class FakeBrainSession implements DotBrainSession {
  readonly capabilities: DotBrainCapabilities;
  readonly deliveries: FakeDelivery[] = [];
  readonly calls: string[] = [];
  readonly compacts: { instructions: string; reseed: string }[] = [];
  readonly reseedAnswers: { requestId: string; text: string }[] = [];
  readonly summaries: DotBrainSummarizeInput[] = [];
  /** 下几次 deliver 的拒绝（按顺序用掉）。 */
  readonly rejections: (DotBrainDeliverHandle["rejected"] | undefined)[] = [];
  summaryResult: string | Error = "摘要：目标是做完任务。";
  closed = false;
  userMessages?: () => Promise<readonly string[]>;
  private readonly listeners = new Set<(e: DotBrainEvent) => void>();
  private n = 0;

  constructor(capabilities: DotBrainCapabilities, nativeUserMessages: (() => readonly string[]) | null) {
    this.capabilities = capabilities;
    if (nativeUserMessages) this.userMessages = async () => nativeUserMessages();
  }

  onEvent(listener: (e: DotBrainEvent) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  emit(e: DotBrainEvent): void {
    for (const l of Array.from(this.listeners)) l(e);
  }

  async deliver(text: string, mode: DotBrainDeliverMode): Promise<DotBrainDeliverHandle> {
    const rejected = this.rejections.shift();
    const handle = `h${++this.n}`;
    this.deliveries.push({ text, mode, handle, rejected });
    return rejected ? { handle, rejected } : { handle };
  }

  /** 收下了的 deliver。 */
  accepted(): FakeDelivery[] {
    return this.deliveries.filter((d) => !d.rejected);
  }

  last(): FakeDelivery {
    const xs = this.accepted();
    if (xs.length === 0) throw new Error("还没有收下的 deliver");
    return xs[xs.length - 1]!;
  }

  /** 对方确认进了上下文。 */
  confirm(d: FakeDelivery = this.last()): void {
    this.emit({ type: "delivered", handle: d.handle });
  }

  async append(text: string): Promise<void> {
    this.calls.push(`append:${text.length}`);
  }

  async compact(instructions: string, reseed: string): Promise<void> {
    this.calls.push("compact");
    this.compacts.push({ instructions, reseed });
  }

  async respondReseed(requestId: string, text: string): Promise<void> {
    this.calls.push("respondReseed");
    this.reseedAnswers.push({ requestId, text });
  }

  async contextUsage(): Promise<DotBrainContextUsage | null> {
    return null;
  }

  async summarize(input: DotBrainSummarizeInput): Promise<string> {
    this.calls.push("summarize");
    this.summaries.push(input);
    if (this.summaryResult instanceof Error) throw this.summaryResult;
    return this.summaryResult;
  }

  async interrupt(): Promise<void> {
    this.calls.push("interrupt");
  }

  async close(): Promise<void> {
    this.calls.push("close");
    this.closed = true;
  }
}

export class FakeBrainDriver implements DotBrainDriver {
  readonly kind: ExternalBrainKind;
  readonly capabilities: DotBrainCapabilities;
  readonly opens: DotBrainOpenInput[] = [];
  readonly sessions: FakeBrainSession[] = [];
  /** 下几次 open 抛的错（按顺序用掉；null 表示这次正常）。 */
  readonly openErrors: (Error | null)[] = [];
  /** open 返回的结果（覆盖默认值）。 */
  result: Partial<DotBrainOpenResult> = {};
  /** 对方记录里的用户消息原文（恢复后对账用）；null 表示驱动不实现 userMessages。 */
  nativeUserMessages: (() => readonly string[]) | null = null;
  private n = 0;

  constructor(kind: ExternalBrainKind = "codex", capabilities: DotBrainCapabilities = kind === "codex" ? CODEX_LIKE : CLAUDE_LIKE) {
    this.kind = kind;
    this.capabilities = capabilities;
  }

  async open(input: DotBrainOpenInput): Promise<{ session: FakeBrainSession; result: DotBrainOpenResult }> {
    this.opens.push(input);
    const err = this.openErrors.shift();
    if (err) throw err;
    const session = new FakeBrainSession(this.capabilities, this.nativeUserMessages);
    this.sessions.push(session);
    const result: DotBrainOpenResult = {
      nativeThreadId: input.nativeThreadId ?? `thr_${++this.n}`,
      contextWindow: 200_000,
      autoCompactLimit: 180_000,
      selfCheck: { ok: true, message: null, visibleTools: input.tools.map((t) => t.name) },
      costSource: null,
      version: "0.169.0",
      ...this.result,
    };
    return { session, result };
  }

  /** 最近开的会话。 */
  get session(): FakeBrainSession {
    const s = this.sessions[this.sessions.length - 1];
    if (!s) throw new Error("还没有开过会话");
    return s;
  }
}

/** 带 brainError 的 open() 错误（B 块约定）。 */
export function brainError(kind: "resume_failed" | "config_rejected" | null, message: string): Error {
  const e = new Error(message) as Error & { brainError?: string };
  if (kind) e.brainError = kind;
  return e;
}

/** 分步的定时器：ms ≤ autoMaxMs 的在下一个宏任务自动触发；更长的留着，由 fire 手动触发。 */
export class StepTimers implements Timers {
  private next = 1;
  private readonly pending = new Map<number, { fn: () => void; ms: number }>();
  private readonly autoMaxMs: number;

  constructor(autoMaxMs = 300) {
    this.autoMaxMs = autoMaxMs;
  }

  setTimeout(fn: () => void, ms: number): unknown {
    const id = this.next++;
    this.pending.set(id, { fn, ms });
    if (ms <= this.autoMaxMs) {
      setTimeout(() => {
        if (this.pending.delete(id)) fn();
      }, 0);
    }
    return id;
  }

  clearTimeout(handle: unknown): void {
    this.pending.delete(handle as number);
  }

  /** 还没触发的定时器的时长。 */
  delays(): number[] {
    return [...this.pending.values()].map((t) => t.ms);
  }

  /** 触发时长满足条件的定时器，返回触发了几个。 */
  fire(pred: (ms: number) => boolean): number {
    let n = 0;
    for (const [id, t] of Array.from(this.pending)) {
      if (!pred(t.ms)) continue;
      this.pending.delete(id);
      n++;
      t.fn();
    }
    return n;
  }
}
