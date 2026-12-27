// SPDX-License-Identifier: GPL-3.0-or-later
// 看门狗（m1-spec 5.6，D-140）：不调模型，每 intervalSec 秒检查一次，发现问题就提交 watchdog.fire。
// 命令编号去重保证每种情况只触发一次；这里再记一下已经提交过的编号，免得每次都重复提交。
import type { Command, CommandOutcome, Settings } from "@opendots/contracts";
import { performance } from "node:perf_hooks";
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
  /** 调度只用单调时间，不随业务时钟或系统时间回拨；测试可手动推进。 */
  monotonicNow?: () => number;
  /** 必须让出到事件循环；测试可注入检查点，不改变命令总线的调度。 */
  yieldControl?: () => Promise<unknown>;
}

const SLICE_BUDGET_MS = 8;
const SLICE_MAX_ITEMS = 64;
const interrupted = Symbol("watchdog interrupted");

export class Watchdog {
  private readonly deps: WatchdogDeps;
  private readonly scheduler: Scheduler;
  private readonly logger: Logger;
  /** 已经提交过、条件仍然成立的命令编号。 */
  private readonly fired = new Set<string>();
  private ticking: Promise<void> | null = null;
  private timer: TimerHandle | null = null;
  private started = false;
  private generation = 0;

  constructor(deps: WatchdogDeps) {
    this.deps = deps;
    this.scheduler = deps.scheduler ?? realScheduler;
    this.logger = deps.logger ?? consoleLogger;
  }

  /** 检查一次。上一次还没做完时，返回同一个 Promise。 */
  tick(): Promise<void> {
    if (!this.ticking) {
      this.ticking = this.runTick(this.generation).finally(() => {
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

  /** 截断本轮未提交部分，等待在途的单条命令或一个提醒前缀提交完成；之后可安全关闭读模型。 */
  stop(): Promise<void> {
    this.started = false;
    this.generation++;
    if (this.timer !== null) {
      this.scheduler.clearTimeout(this.timer);
      this.timer = null;
    }
    return this.ticking ?? Promise.resolve();
  }

  private scheduleNext(): void {
    if (!this.started || this.timer !== null) return;
    const generation = this.generation;
    const ms = clampDelay(this.deps.settings().watchdog.intervalSec * 1000);
    this.timer = this.scheduler.setTimeout(() => {
      this.timer = null;
      void this.tick().finally(() => {
        // stop/start during an old tick must not install a second timer.
        if (generation === this.generation) this.scheduleNext();
      });
    }, ms);
  }

  private async runTick(generation: number): Promise<void> {
    const wanted = new Set<string>();
    const now = this.deps.monotonicNow ?? (() => performance.now());
    let sliceStarted = now(), items = 0;
    const checkActive = () => {
      if (generation !== this.generation) throw interrupted;
    };
    const cooperate = async () => {
      checkActive();
      await (this.deps.yieldControl ?? yieldToLoop)();
      checkActive();
      sliceStarted = now();
      items = 0;
    };
    const checkpoint = async () => {
      checkActive();
      // A serial await submit() may empty the bus on every command. Its next
      // drain then has a fresh budget; bound the producer's whole microtask
      // chain instead. Count deduplicated candidates as well as actual writes.
      if (++items >= SLICE_MAX_ITEMS || now() - sliceStarted >= SLICE_BUDGET_MS) await cooperate();
    };
    try {
      const settings = this.deps.settings();
      const fires = iterateWatchdogFires(this.deps.store, {
        nowMs: this.deps.clock.nowMs(),
        settings,
        activity: this.deps.activity,
        onPatrolCheck: this.deps.onPatrolCheck,
      }, cooperate);
      const pending: Command[] = [];
      const { sink } = this.deps;
      const record = (out: CommandOutcome) => {
        if (out.status === "rejected") {
          this.logger.warn("watchdog: 命令被拒绝", { commandId: out.commandId, code: out.code, message: out.message });
          if (out.code === "internal") return;
        }
        this.fired.add(out.commandId);
      };
      const flush = async () => {
        while (pending.length) {
          checkActive();
          try {
            const results = pending.length > 1 && sink.submitReminderPrefix
              ? await sink.submitReminderPrefix(pending)
              : [await sink.submit(pending[0]!)];
            if (!results.length || results.some((result, i) => result.commandId !== pending[i]?.commandId))
              throw new Error("提醒回执与命令顺序不符");
            for (const result of results) record(result);
            pending.splice(0, results.length);
          } catch (e) {
            this.logger.error("watchdog: 提交失败", { commandId: pending[0]!.commandId, error: errorMessage(e) });
            pending.shift(); // no receipt recorded; reconsider on the next scan
          }
          checkActive();
          if (pending.length) await checkpoint();
        }
      };
      for await (const f of fires) {
        await checkpoint();
        checkActive();
        const groupable = sink.submitReminderPrefix && ["running_silent", "approval_waiting", "question_waiting"].includes(f.rule);
        if (!groupable && pending.length) await flush();
        checkActive();
        const cmd = watchdogCommand(f, this.deps.clock.now());
        wanted.add(cmd.commandId);
        if (this.fired.has(cmd.commandId)) continue;
        pending.push(cmd);
        if (!groupable || pending.length === 8) await flush();
      }
      if (pending.length) await flush();
      checkActive();
      // Only a complete scan may forget deduplication for absent conditions.
      // stop/read failures retain both the accepted prefix and unread suffix.
      for (const id of this.fired) {
        await checkpoint();
        checkActive();
        if (!wanted.has(id)) this.fired.delete(id);
      }
    } catch (e) {
      if (e !== interrupted) this.logger.error("watchdog: 检查失败", { error: errorMessage(e) });
    }
  }
}
