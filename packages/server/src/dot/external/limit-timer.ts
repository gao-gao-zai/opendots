// SPDX-License-Identifier: GPL-3.0-or-later
// 额度用完暂停的外部大脑 Dot 到点自动恢复（m5-spec 2.14）：照 watchdog/timers.ts 的做法，只在内存里。
// Dot 停在 paused + pauseReason account_limit + pausedUntil 时挂一个定时器；到点提交 dot.limit_resume_due（actor timer，
// 编号 ids.dotLimitResume(dotId, pausedUntil)），由决策函数核对是不是还停在同一次额度暂停里（花费到了上限就改成花费上限的暂停）。
// 启动时按 dots 重新挂一遍，到点时间已过的立即提交；之后跟着 dot.created / dot.updated 重新挂。
// 同一个重置时间已经提交过一次（恢复以后马上又碰到额度，对方报的还是这个时间，A-LIMIT-SAME-RESET）：这一次另起编号，
// 最早一分钟以后再提交（命令编号相同会被当成重复，永远不恢复）。
import { ids, type Command, type Dot, type StoredEvent } from "@opendots/contracts";
import { clampDelay, realScheduler, type Scheduler, type TimerHandle } from "../../executor/scheduler.ts";
import type { Clock, CommandSink, EventFeed, ReadStore } from "../../types.ts";
import type { DotLogger } from "../deps.ts";

export interface DotLimitTimersDeps {
  store: Pick<ReadStore, "find" | "receipt">;
  sink: CommandSink;
  feed: EventFeed;
  clock: Clock;
  scheduler?: Scheduler;
  logger: DotLogger;
  /** 提交抛错后隔多久再试。默认 5 秒。 */
  retryMs?: number;
  /** 同一个重置时间已经提交过、又暂停在它上面时，最早隔多久再提交。默认 1 分钟。 */
  againMs?: number;
}

interface Armed {
  commandId: string;
  pausedUntil: string;
  atMs: number;
  handle: TimerHandle | null;
}

export function dotLimitResumeCommand(dotId: string, pausedUntil: string, issuedAt: string, commandId = ids.dotLimitResume(dotId, pausedUntil)): Command {
  return {
    commandId,
    actor: "timer",
    issuedAt,
    body: { type: "dot.limit_resume_due", payload: { dotId, pausedUntil } },
  };
}

export class DotLimitTimers {
  private readonly deps: DotLimitTimersDeps;
  private readonly scheduler: Scheduler;
  private readonly retryMs: number;
  private readonly againMs: number;
  private readonly armed = new Map<string, Armed>();
  /** 已经送到的命令编号：同一次暂停只提交一次。 */
  private readonly submitted = new Set<string>();
  private unsubscribe: (() => void) | null = null;
  private stopped = false;

  constructor(deps: DotLimitTimersDeps) {
    this.deps = deps;
    this.scheduler = deps.scheduler ?? realScheduler;
    this.retryMs = deps.retryMs ?? 5_000;
    this.againMs = deps.againMs ?? 60_000;
  }

  /** 先订阅，再按读模型挂一遍，免得中间漏掉变化。 */
  start(): void {
    this.stopped = false;
    if (!this.unsubscribe) this.unsubscribe = this.deps.feed.subscribe((e) => this.onEvent(e));
    const keep = new Set<string>();
    for (const d of this.deps.store.find("dots", { status: "paused" })) {
      this.arm(d);
      keep.add(d.id);
    }
    for (const id of Array.from(this.armed.keys())) if (!keep.has(id)) this.disarm(id);
  }

  stop(): void {
    this.stopped = true;
    this.unsubscribe?.();
    this.unsubscribe = null;
    for (const id of Array.from(this.armed.keys())) this.disarm(id);
  }

  /** 挂着的定时器（测试、诊断用）。 */
  armedTimers(): { dotId: string; commandId: string; at: string }[] {
    return [...this.armed].map(([dotId, a]) => ({ dotId, commandId: a.commandId, at: a.pausedUntil }));
  }

  private onEvent(e: StoredEvent): void {
    if (this.stopped) return;
    if (e.body.type === "dot.created" || e.body.type === "dot.updated") this.arm(e.body.payload);
  }

  private arm(d: Pick<Dot, "id" | "status" | "pauseReason" | "pausedUntil">): void {
    if (this.stopped) return;
    const until = d.status === "paused" && d.pauseReason === "account_limit" ? (d.pausedUntil ?? null) : null;
    if (until === null) {
      this.disarm(d.id);
      return;
    }
    const cur = this.armed.get(d.id);
    if (cur && cur.pausedUntil === until) return;
    this.disarm(d.id);
    const base = ids.dotLimitResume(d.id, until);
    const parsed = Date.parse(until);
    let atMs = Number.isNaN(parsed) ? this.deps.clock.nowMs() : parsed;
    let commandId = base;
    if (this.submitted.has(base) || this.deps.store.receipt(base) !== null) {
      // 这个重置时间提交过了（重启前提交的看回执）：另起编号，最早 againMs 以后。
      atMs = Math.max(atMs, this.deps.clock.nowMs() + this.againMs);
      commandId = `${base}:again:${new Date(atMs).toISOString()}`;
    }
    const entry: Armed = { commandId, pausedUntil: until, atMs, handle: null };
    this.armed.set(d.id, entry);
    this.schedule(d.id, entry, entry.atMs - this.deps.clock.nowMs());
  }

  private disarm(dotId: string): void {
    const cur = this.armed.get(dotId);
    if (!cur) return;
    if (cur.handle !== null) this.scheduler.clearTimeout(cur.handle);
    this.armed.delete(dotId);
  }

  private schedule(dotId: string, entry: Armed, delayMs: number): void {
    if (delayMs <= 0) {
      void this.fire(dotId, entry);
      return;
    }
    entry.handle = this.scheduler.setTimeout(() => {
      entry.handle = null;
      if (this.armed.get(dotId) !== entry) return;
      // 超过 setTimeout 上限的，或者时钟没走到：再等剩下的。
      const left = entry.atMs - this.deps.clock.nowMs();
      if (left > 0) this.schedule(dotId, entry, left);
      else void this.fire(dotId, entry);
    }, clampDelay(delayMs));
  }

  private async fire(dotId: string, entry: Armed): Promise<void> {
    const cmd = dotLimitResumeCommand(dotId, entry.pausedUntil, this.deps.clock.now(), entry.commandId);
    try {
      const out = await this.deps.sink.submit(cmd);
      if (out.status === "rejected") this.deps.logger.warn(`额度到点恢复的命令被拒绝：${out.message}`, { dotId, commandId: cmd.commandId });
      this.submitted.add(entry.commandId);
      if (this.armed.get(dotId) === entry) this.armed.delete(dotId);
    } catch (e) {
      this.deps.logger.error("额度到点恢复的命令没提交成", { dotId, commandId: cmd.commandId, error: String(e) });
      if (!this.stopped && this.armed.get(dotId) === entry) {
        entry.handle = this.scheduler.setTimeout(() => {
          entry.handle = null;
          if (this.armed.get(dotId) === entry) void this.fire(dotId, entry);
        }, this.retryMs);
      }
    }
  }
}
