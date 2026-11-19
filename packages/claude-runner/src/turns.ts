// SPDX-License-Identifier: MIT
// 轮次边界（m4-spec 5.8）。Claude 没有轮次编号，也会把没赶上的插话作为新的一段 CLI 轮次跑；
// 核心的一轮从 turn.start 开始，到 CLI 空闲、而且推进去的消息都处理完了才结束（第 15 节第 9 条）。
// 这里只是状态机：吃 SDK 消息和控制动作，吐出要做的事（再中断、发 turn.terminal），不碰 SDK 和计时器。
// Dot 模式另有"不发请求的消息"（shouldQuery: false：开会话核对、session.append，m5-spec 4.2）：它们的 num_turns 为 0 的
// result 不算一轮结束，吐 silent_done。
import type { TurnOutcome } from "./map.ts";
import type { SdkMessage, SdkResultMessage } from "./sdk-types.ts";

export const INTERRUPT_TIMEOUT_MS = 10_000;
export const DROPPED_STEERS_NOTICE = "这几条插话随中断一起停下，没有被处理";

export type TrackerAction =
  | { type: "interrupt"; reason: "foreign_turn" | "queued_after_interrupt" }
  | {
      type: "terminal";
      turnId: string;
      nativeTurnId: string;
      status: "completed" | "interrupted" | "failed";
      failure: TurnOutcome["failure"];
      limit: TurnOutcome["limit"];
      /** 随中断一起停下的插话原文（要发 notice）。 */
      dropped: string[];
    }
  | { type: "clear_interrupt_timer" }
  | { type: "log"; level: "info" | "warn"; message: string; data?: unknown }
  /** 一条不发请求的消息处理完了（它的 result 被吞掉，不动进行中的轮次）。 */
  | { type: "silent_done"; uuid: string; result: SdkResultMessage };

interface Pushed {
  text: string;
  kind: "start" | "steer";
}

interface ActiveTurn {
  turnId: string;
  /** turn.start 推入的消息的 uuid，也就是 nativeTurnId。 */
  uuid: string;
  /** 推进去、还没处理完的消息。 */
  outstanding: Map<string, Pushed>;
  /** 推进去的全部插话（中断时用来列出没被处理的）。 */
  steers: Map<string, string>;
  sawResult: boolean;
  outcome: TurnOutcome | null;
  interruptRequested: boolean;
  /** 中断回执里还在队列里的、我们的消息。 */
  stillQueued: Set<string>;
}

/** 消息带的、推入的 user 消息的 uuid（user_message_uuids、user_message_uuid，流式事件里的也算）。 */
export function uuidsOf(m: SdkMessage): string[] {
  const out: string[] = [];
  const many = m.user_message_uuids;
  if (Array.isArray(many)) for (const u of many) if (typeof u === "string") out.push(u);
  const one = m.user_message_uuid;
  if (typeof one === "string") out.push(one);
  if (m.type === "stream_event") {
    const ev = m.event as { message?: { user_message_uuids?: unknown } } | undefined;
    const inner = ev?.message?.user_message_uuids;
    if (Array.isArray(inner)) for (const u of inner) if (typeof u === "string") out.push(u);
  }
  return out;
}

export class TurnTracker {
  private active: ActiveTurn | null = null;
  /** CLI 正在跑一段轮次（从开始到 result）。 */
  private busy = false;
  /** 当前这段 CLI 轮次不是我们要的（CLI 自己开的），已经中断，它的消息不映射。 */
  private foreign = false;
  /** session.compact 推进去的消息。 */
  private compactUuid: string | null = null;
  /** 推进去、还没处理完的不发请求的消息（Dot 模式）。 */
  private readonly silent = new Set<string>();
  /** 最近一条 command_lifecycle started 的命令编号。 */
  private current: string | null = null;

  get activeTurnId(): string | null {
    return this.active?.turnId ?? null;
  }

  get activeNativeTurnId(): string | null {
    return this.active?.uuid ?? null;
  }

  get isBusy(): boolean {
    return this.busy;
  }

  get isForeign(): boolean {
    return this.foreign;
  }

  get interrupting(): boolean {
    return this.active?.interruptRequested ?? false;
  }

  /** 消息该记在哪个核心轮次上；CLI 自己开的轮次里为 null。 */
  turnIdForItems(): string | null {
    return this.foreign ? null : this.activeTurnId;
  }

  /** 开新一轮。已有进行中的轮次时抛错：新一轮一律由核心在上一轮结束后发起。 */
  startTurn(turnId: string, uuid: string, text: string): void {
    if (this.active) throw new Error("已有进行中的轮次，不能开新一轮");
    this.active = {
      turnId,
      uuid,
      outstanding: new Map([[uuid, { text, kind: "start" }]]),
      steers: new Map(),
      sawResult: false,
      outcome: null,
      interruptRequested: false,
      stillQueued: new Set(),
    };
  }

  /** 插话能不能推：有进行中的轮次才能（m4-spec 5.8）；正在中断的不再收。能推时记下 uuid。 */
  steer(turnId: string, uuid: string, text: string): "steered" | "no_active_turn" | "not_steerable" {
    const a = this.active;
    if (!a || a.turnId !== turnId) return "no_active_turn";
    if (a.interruptRequested) return "not_steerable";
    a.outstanding.set(uuid, { text, kind: "steer" });
    a.steers.set(uuid, text);
    return "steered";
  }

  /** 核心要求中断。返回是否要真的调 SDK 的 interrupt()。 */
  requestInterrupt(turnId: string): boolean {
    const a = this.active;
    if (!a || a.turnId !== turnId) return false;
    a.interruptRequested = true;
    return true;
  }

  /** interrupt() 的回执：still_queued 里我们的消息，CLI 之后拿它们开轮次时要再中断。 */
  interruptReceipt(stillQueued: readonly string[]): TrackerAction[] {
    const a = this.active;
    if (!a) return [];
    for (const u of stillQueued) if (a.outstanding.has(u)) a.stillQueued.add(u);
    return this.maybeFinish();
  }

  startCompact(uuid: string): void {
    this.compactUuid = uuid;
  }

  /** 推了一条不发请求的消息（Dot 模式）：它的 CLI 轮次是我们的，result 不算一轮结束。 */
  addSilent(uuid: string): void {
    this.silent.add(uuid);
  }

  /** 还有没处理完的不发请求的消息。 */
  get silentPending(): boolean {
    return this.silent.size > 0;
  }

  private ours(uuid: string): boolean {
    return this.active?.outstanding.has(uuid) === true || this.compactUuid === uuid || this.silent.has(uuid);
  }

  private markProcessed(uuid: string): void {
    this.active?.outstanding.delete(uuid);
  }

  /** 一段 CLI 轮次开始。`uuid` 是 command_lifecycle started 带的命令编号（system/init 没有）。 */
  private cliTurnStart(uuid: string | null): TrackerAction[] {
    if (this.busy) return [];
    this.busy = true;
    const a = this.active;
    const expected = uuid !== null ? this.ours(uuid) : (a !== null && a.outstanding.size > 0) || this.compactUuid !== null || this.silent.size > 0;
    if (!expected) {
      this.foreign = true;
      return [
        { type: "interrupt", reason: "foreign_turn" },
        { type: "log", level: "warn", message: "CLI 自己开了一段轮次，已中断，不映射成核心的轮次", data: { uuid } },
      ];
    }
    if (a?.interruptRequested && (uuid === null || a.outstanding.has(uuid))) {
      // 中断后 CLI 拿还在队列里的插话开了新的一段：再中断一次，直到队列空了（m4-spec 5.8）。
      if (uuid !== null) a.stillQueued.add(uuid);
      return [{ type: "interrupt", reason: "queued_after_interrupt" }];
    }
    return [];
  }

  /** result 以外的消息。返回要做的事。 */
  observe(m: SdkMessage): TrackerAction[] {
    const actions: TrackerAction[] = [];
    if (m.type === "command_lifecycle") {
      const u = typeof m.command_uuid === "string" ? m.command_uuid : null;
      const state = m.state;
      if (u !== null && state === "started") {
        this.current = u;
        actions.push(...this.cliTurnStart(u));
      }
      if (u !== null && (state === "completed" || state === "cancelled")) {
        if (u === this.compactUuid && !this.busy) this.compactUuid = null;
        this.markProcessed(u);
      }
    } else if (m.type === "system" && (m.subtype === "init" || (m.subtype === "status" && m.status === "requesting"))) {
      actions.push(...this.cliTurnStart(null));
    }
    // 出现在某条消息的 user_message_uuids 里，就算模型已经看到了。
    if (m.type !== "result") for (const u of uuidsOf(m)) this.markProcessed(u);
    actions.push(...this.maybeFinish());
    return actions;
  }

  /** 一段 CLI 轮次的 result。`outcome` 由 resultOutcome 算好。 */
  onResult(m: SdkResultMessage, outcome: TurnOutcome): TrackerAction[] {
    const silent = this.silentOf(m);
    if (silent !== null) {
      // 不发请求的消息：num_turns 为 0 的 result/success（V21）。不当成一轮结束、轮次记录或出错。
      this.busy = false;
      this.silent.delete(silent);
      if (this.current === silent) this.current = null;
      return [{ type: "silent_done", uuid: silent, result: m }, ...this.maybeFinish()];
    }
    this.busy = false;
    this.current = null;
    for (const u of uuidsOf(m)) this.markProcessed(u);
    if (this.compactUuid !== null && (uuidsOf(m).includes(this.compactUuid) || !this.active)) this.compactUuid = null;
    if (this.foreign) {
      this.foreign = false;
      return this.maybeFinish();
    }
    const a = this.active;
    if (a) {
      a.sawResult = true;
      a.outcome = outcome;
    }
    return this.maybeFinish();
  }

  /** 这条 result 是不是某条不发请求的消息的：带着它的 uuid，或者正在跑的命令就是它；而且没发请求（num_turns 为 0）。 */
  private silentOf(m: SdkResultMessage): string | null {
    if (this.silent.size === 0 || (typeof m.num_turns === "number" && m.num_turns > 0)) return null;
    for (const u of uuidsOf(m)) if (this.silent.has(u)) return u;
    if (this.current !== null && this.silent.has(this.current)) return this.current;
    return null;
  }

  /** CLI 空闲、推进去的都处理完了，才结束核心的一轮。 */
  private maybeFinish(): TrackerAction[] {
    const a = this.active;
    if (!a || this.busy || a.outstanding.size > 0) return [];
    // 正常情况要等到 result；中断时推进去的消息可能还没开跑就被取消（command_lifecycle cancelled），不会再有 result。
    if (!a.sawResult && !a.interruptRequested) return [];
    this.active = null;
    const outcome = a.outcome ?? { status: "completed" as const, failure: null, limit: null };
    const interrupted = a.interruptRequested || outcome.status === "interrupted";
    const dropped = interrupted ? [...a.stillQueued].map((u) => a.steers.get(u)).filter((t): t is string => t !== undefined) : [];
    return [
      { type: "clear_interrupt_timer" },
      {
        type: "terminal",
        turnId: a.turnId,
        nativeTurnId: a.uuid,
        status: interrupted ? "interrupted" : outcome.status,
        failure: interrupted ? null : outcome.failure,
        limit: interrupted ? null : outcome.limit,
        dropped,
      },
    ];
  }

  /** 进程要退了：还在跑的轮次不再结束（核心按进程退出处理）。 */
  reset(): void {
    this.active = null;
    this.busy = false;
    this.foreign = false;
    this.compactUuid = null;
    this.silent.clear();
    this.current = null;
  }
}
