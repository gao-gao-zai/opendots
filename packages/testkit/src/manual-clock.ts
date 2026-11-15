// SPDX-License-Identifier: GPL-3.0-or-later
// 手动推进的时钟和定时器（9.4"时钟可注入"）：场景测试里用它跳过 15 分钟、额度恢复时间之类，不真的等。
// 每次读时间自动走 1 毫秒，保证先后发生的事时间戳不同（排队按先来先到）。

interface Timer {
  id: number;
  at: number;
  fn: () => void;
}

export class ManualClock {
  private ms: number;
  private seq = 0;
  private timers: Timer[] = [];
  private readonly tick: number;

  constructor(start = "2026-11-15T09:00:00.000Z", opts: { tickMs?: number } = {}) {
    this.ms = Date.parse(start);
    this.tick = opts.tickMs ?? 1;
  }

  // ---------- Clock ----------

  readonly now = (): string => new Date(this.nowMs()).toISOString();

  readonly nowMs = (): number => {
    this.ms += this.tick;
    return this.ms;
  };

  /** 不走时间地看一眼现在。 */
  peekMs(): number {
    return this.ms;
  }

  // ---------- Scheduler / Timers ----------

  readonly setTimeout = (fn: () => void, ms: number): unknown => {
    const t: Timer = { id: ++this.seq, at: this.ms + Math.max(0, ms), fn };
    this.timers.push(t);
    // 马上到点的（退避 0、合并窗口已过）不用等推进：下一轮事件循环就跑。
    if (ms <= 0) setImmediate(() => this.runDue());
    return t.id;
  };

  readonly clearTimeout = (handle: unknown): void => {
    this.timers = this.timers.filter((t) => t.id !== handle);
  };

  /** 跑掉所有已经到点的定时器（按到点时间先后）。返回跑了几个。 */
  runDue(): number {
    let n = 0;
    for (;;) {
      const due = this.timers.filter((t) => t.at <= this.ms).sort((a, b) => a.at - b.at || a.id - b.id)[0];
      if (!due) return n;
      this.timers = this.timers.filter((t) => t !== due);
      n += 1;
      due.fn();
    }
  }

  /** 时间往前推 ms 毫秒，中间到点的定时器按顺序触发。 */
  advance(ms: number): void {
    const target = this.ms + ms;
    for (;;) {
      const next = this.timers.filter((t) => t.at <= target).sort((a, b) => a.at - b.at || a.id - b.id)[0];
      if (!next) break;
      if (next.at > this.ms) this.ms = next.at;
      this.runDue();
    }
    if (target > this.ms) this.ms = target;
    this.runDue();
  }

  /** 推到某个时刻。 */
  advanceTo(iso: string): void {
    const t = Date.parse(iso);
    if (t > this.ms) this.advance(t - this.ms);
  }

  pendingTimers(): number {
    return this.timers.length;
  }
}
