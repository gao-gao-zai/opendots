// SPDX-License-Identifier: GPL-3.0-or-later
// 定时器（m1-spec 5.2、4.8，D-156）：额度续跑 limit.resume_due 和账号受限到期 account.limit_expired。
// 只在内存里：启动时按 agents、accounts 重新设定（5.8 第 7 步），到期时间已过的立即提交；
// 之后跟着 agent.updated、account.updated 事件重新设定。到点后由决策函数核对是否还适用。
import { ids, type Account, type Agent, type Command, type StoredEvent } from "@opendots/contracts";
import type { StateView } from "@opendots/core";
import type { Clock, CommandSink, EventFeed } from "../types.ts";
import { consoleLogger, errorMessage, type Logger } from "../executor/logger.ts";
import { clampDelay, realScheduler, type Scheduler, type TimerHandle } from "../executor/scheduler.ts";

export interface TimersDeps {
  store: Pick<StateView, "find">;
  sink: CommandSink;
  clock: Clock;
  feed: EventFeed;
  scheduler?: Scheduler;
  logger?: Logger;
  /** 提交抛错后隔多久再试。默认 5 秒。 */
  retryMs?: number;
}

interface Armed {
  commandId: string;
  atMs: number;
  make: (issuedAt: string) => Command;
  handle: TimerHandle | null;
}

/** 一个对象（Agent 或账号）同一时间只挂一个定时器。 */
const agentKey = (id: string) => `agent:${id}`;
const accountKey = (id: string) => `account:${id}`;

export function limitResumeCommand(agentId: string, sinceSequence: number, issuedAt: string): Command {
  return {
    commandId: ids.limitResume(agentId, sinceSequence),
    actor: "timer",
    issuedAt,
    body: { type: "limit.resume_due", payload: { agentId, sinceSequence } },
  };
}

export function accountLimitExpiredCommand(accountId: string, limitedUntil: string, issuedAt: string): Command {
  return {
    commandId: ids.accountLimitExpired(accountId, limitedUntil),
    actor: "timer",
    issuedAt,
    body: { type: "account.limit_expired", payload: { accountId, limitedUntil } },
  };
}

export class Timers {
  private readonly deps: TimersDeps;
  private readonly scheduler: Scheduler;
  private readonly logger: Logger;
  private readonly retryMs: number;
  private readonly armed = new Map<string, Armed>();
  /** 已经送到的命令编号：同一次受限只提交一次。 */
  private readonly submitted = new Set<string>();
  private unsubscribe: (() => void) | null = null;
  private stopped = false;

  constructor(deps: TimersDeps) {
    this.deps = deps;
    this.scheduler = deps.scheduler ?? realScheduler;
    this.logger = deps.logger ?? consoleLogger;
    this.retryMs = deps.retryMs ?? 5_000;
  }

  /** 订阅事件，再按读模型设定一遍。先订阅，免得中间漏掉变化。 */
  start(): void {
    this.stopped = false;
    if (!this.unsubscribe) this.unsubscribe = this.deps.feed.subscribe((e) => this.onEvent(e));
    this.rearm();
  }

  stop(): void {
    this.stopped = true;
    this.unsubscribe?.();
    this.unsubscribe = null;
    for (const key of this.armed.keys()) this.disarm(key);
  }

  /** 按 agents、accounts 重新设定所有定时器；不再需要的撤掉。 */
  rearm(): void {
    const keep = new Set<string>();
    for (const a of this.deps.store.find("agents", { status: "limited" })) {
      this.armAgent(a);
      keep.add(agentKey(a.id));
    }
    for (const acc of this.deps.store.find("accounts", {})) {
      this.armAccount(acc);
      keep.add(accountKey(acc.id));
    }
    for (const key of this.armed.keys()) if (!keep.has(key)) this.disarm(key);
  }

  /** 已经挂着的定时器：对象键 → 到点时间（测试和诊断用）。 */
  armedTimers(): { key: string; commandId: string; at: string }[] {
    return [...this.armed].map(([key, a]) => ({ key, commandId: a.commandId, at: new Date(a.atMs).toISOString() }));
  }

  private onEvent(e: StoredEvent): void {
    if (this.stopped) return;
    if (e.body.type === "agent.updated") this.armAgent(e.body.payload);
    else if (e.body.type === "account.updated") this.armAccount(e.body.payload);
  }

  private armAgent(a: Agent): void {
    const key = agentKey(a.id);
    const resumeAt = a.status === "limited" ? (a.limited?.resumeAt ?? null) : null;
    if (!a.limited || resumeAt === null) {
      this.disarm(key);
      return;
    }
    const since = a.limited.sinceSequence;
    this.arm(key, ids.limitResume(a.id, since), Date.parse(resumeAt), (t) => limitResumeCommand(a.id, since, t));
  }

  private armAccount(acc: Account): void {
    const key = accountKey(acc.id);
    if (!acc.limitedUntil) {
      this.disarm(key);
      return;
    }
    const until = acc.limitedUntil;
    this.arm(key, ids.accountLimitExpired(acc.id, until), Date.parse(until), (t) => accountLimitExpiredCommand(acc.id, until, t));
  }

  private arm(key: string, commandId: string, atMs: number, make: (issuedAt: string) => Command): void {
    if (this.stopped) return;
    if (this.submitted.has(commandId)) {
      this.disarm(key);
      return;
    }
    const cur = this.armed.get(key);
    if (cur && cur.commandId === commandId && cur.atMs === atMs) return;
    this.disarm(key);
    const entry: Armed = { commandId, atMs: Number.isNaN(atMs) ? this.deps.clock.nowMs() : atMs, make, handle: null };
    this.armed.set(key, entry);
    this.schedule(key, entry, entry.atMs - this.deps.clock.nowMs());
  }

  private disarm(key: string): void {
    const cur = this.armed.get(key);
    if (!cur) return;
    if (cur.handle !== null) this.scheduler.clearTimeout(cur.handle);
    this.armed.delete(key);
  }

  private schedule(key: string, entry: Armed, delayMs: number): void {
    if (delayMs <= 0) {
      void this.fire(key, entry);
      return;
    }
    entry.handle = this.scheduler.setTimeout(() => {
      entry.handle = null;
      if (this.armed.get(key) !== entry) return;
      // 超过 setTimeout 上限的，或者时钟没走到：再等剩下的
      const left = entry.atMs - this.deps.clock.nowMs();
      if (left > 0) this.schedule(key, entry, left);
      else void this.fire(key, entry);
    }, clampDelay(delayMs));
  }

  private async fire(key: string, entry: Armed): Promise<void> {
    const cmd = entry.make(this.deps.clock.now());
    try {
      const out = await this.deps.sink.submit(cmd);
      if (out.status === "rejected") {
        this.logger.warn("timers: 命令被拒绝", { commandId: cmd.commandId, code: out.code, message: out.message });
      }
      this.submitted.add(entry.commandId);
      if (this.armed.get(key) === entry) this.armed.delete(key);
    } catch (e) {
      this.logger.error("timers: 提交失败", { commandId: cmd.commandId, error: errorMessage(e) });
      if (!this.stopped && this.armed.get(key) === entry) {
        entry.handle = this.scheduler.setTimeout(() => {
          entry.handle = null;
          if (this.armed.get(key) === entry) void this.fire(key, entry);
        }, this.retryMs);
      }
    }
  }
}
