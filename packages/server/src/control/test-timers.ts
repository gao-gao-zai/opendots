// SPDX-License-Identifier: GPL-3.0-or-later
// 控制通道这边的测试用的手动定时器：ms 是假的单调时钟（now()、elapsed() 读它），advance() 按时间先后触发到点的定时器；
// wallNow() 是假的墙上时钟，平时跟着单调时钟走，jumpWall() 让它单独往前跳、往回调（单调时钟和定时器不受影响）。
export class ManualTimers {
  ms: number;
  /** 墙上时钟比单调时钟多出来的（jumpWall 改它）。 */
  wallShift = 0;
  private seq = 0;
  private readonly due = new Map<number, { at: number; fn: () => void }>();

  constructor(start = Date.parse("2026-11-21T00:00:00.000Z")) {
    this.ms = start;
  }

  readonly now = (): number => this.ms;
  readonly elapsed = (): number => this.ms;
  readonly wallNow = (): number => this.ms + this.wallShift;

  /** 墙上时钟跳 ms 毫秒（负数是往回调）。 */
  jumpWall(ms: number): void {
    this.wallShift += ms;
  }

  readonly setTimeout = (fn: () => void, ms: number): unknown => {
    const id = ++this.seq;
    this.due.set(id, { at: this.ms + Math.max(0, ms), fn });
    return id;
  };

  readonly clearTimeout = (h: unknown): void => {
    this.due.delete(h as number);
  };

  /** 往前走 ms 毫秒，途中到点的定时器按时间（同时到点的按设的先后）触发。 */
  advance(ms: number): void {
    const end = this.ms + ms;
    for (;;) {
      let next: [number, { at: number; fn: () => void }] | null = null;
      for (const e of this.due) if (e[1].at <= end && (!next || e[1].at < next[1].at)) next = e;
      if (!next) break;
      this.due.delete(next[0]);
      this.ms = Math.max(this.ms, next[1].at);
      next[1].fn();
    }
    this.ms = end;
  }

  /** 还没触发的定时器个数。 */
  get pending(): number {
    return this.due.size;
  }
}
