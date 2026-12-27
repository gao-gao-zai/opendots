// SPDX-License-Identifier: GPL-3.0-or-later
// 看门狗（m1-spec 5.6，D-140）：不调模型，每 intervalSec 秒检查一次，发现问题就提交 watchdog.fire。
// 命令编号去重保证每种情况只触发一次；这里再记一下已经提交过的编号，免得每次都重复提交。
import type { Settings } from "@opendots/contracts";
import { setImmediate as yieldToLoop } from "node:timers/promises";
import type { WatchdogView } from "./view.ts";
import type { ActivityTracker, Clock, CommandSink } from "../types.ts";
import { consoleLogger, errorMessage, type Logger } from "../executor/logger.ts";
import { clampDelay, realScheduler, type Scheduler, type TimerHandle } from "../executor/scheduler.ts";
import { iterateWatchdogFires, watchdogCommand } from "./rules.ts";

export interface WatchdogDeps {
  /** 读模型（ReadStore 即可）；花费检查要求和（sum）。 */
  store: WatchdogView;
  sink: CommandSink;
  clock: Clock;
  activity: ActivityTracker;
  settings: () => Settings;
  onPatrolCheck?: (dotId: string, minutes: number, inherited: boolean) => void;
  scheduler?: Scheduler;
  logger?: Logger;
}

export class Watchdog {
  private readonly deps: WatchdogDeps;
  private readonly scheduler: Scheduler;
  private readonly logger: Logger;
  /** 已经提交过、条件仍然成立的命令编号。 */
  private readonly fired = new Set<string>();
  private ticking: Promise<void> | null = null;
  private timer: TimerHandle | null = null;
  private started = false;

  constructor(deps: WatchdogDeps) {
    this.deps = deps;
    this.scheduler = deps.scheduler ?? realScheduler;
    this.logger = deps.logger ?? consoleLogger;
  }

  /** 检查一次。上一次还没做完时，返回同一个 Promise。 */
  tick(): Promise<void> {
    if (!this.ticking) {
      this.ticking = this.runTick().finally(() => {
        this.ticking = null;
      });
    }
    return this.ticking;
  }

  /** 按 settings.watchdog.intervalSec 定时检查；每次检查完再排下一次，间隔改了下一次就生效。 */
  start(): void {
    if (this.started) return;
    this.started = true;
    this.scheduleNext();
  }

  stop(): void {
    this.started = false;
    if (this.timer !== null) {
      this.scheduler.clearTimeout(this.timer);
      this.timer = null;
    }
  }

  private scheduleNext(): void {
    if (!this.started) return;
    const ms = clampDelay(this.deps.settings().watchdog.intervalSec * 1000);
    this.timer = this.scheduler.setTimeout(() => {
      this.timer = null;
      void this.tick().finally(() => this.scheduleNext());
    }, ms);
  }

  private async runTick(): Promise<void> {
    const wanted = new Set<string>();
    let submitted = 0;
    try {
      const settings = this.deps.settings();
      const fires = iterateWatchdogFires(this.deps.store, {
        nowMs: this.deps.clock.nowMs(),
        settings,
        activity: this.deps.activity,
        onPatrolCheck: this.deps.onPatrolCheck,
      });
      for await (const f of fires) {
        if (++submitted % 128 === 0) await yieldToLoop();
        const cmd = watchdogCommand(f, this.deps.clock.now());
        wanted.add(cmd.commandId);
        if (this.fired.has(cmd.commandId)) continue;
        try {
          const out = await this.deps.sink.submit(cmd);
          if (out.status === "rejected") {
            this.logger.warn("watchdog: 命令被拒绝", { commandId: cmd.commandId, code: out.code, message: out.message });
          }
          this.fired.add(cmd.commandId);
        } catch (e) {
          // 没送到：下一次检查再试
          this.logger.error("watchdog: 提交失败", { commandId: cmd.commandId, error: errorMessage(e) });
        }
      }
    } catch (e) {
      // A partial scan must not prune deduplication for the unread suffix.
      // Successfully submitted prefixes remain remembered; failed submits retry.
      this.logger.error("watchdog: 检查失败", { error: errorMessage(e) });
      return;
    }
    // 条件不再成立的忘掉，集合不会一直长
    let checked = 0;
    for (const id of this.fired) {
      if (++checked % 128 === 0) await yieldToLoop();
      if (!wanted.has(id)) this.fired.delete(id);
    }
  }
}
