// SPDX-License-Identifier: GPL-3.0-or-later
// 可注入的定时器：执行器、看门狗、定时器都用它，测试里换成假时间，不真的等。

export type TimerHandle = unknown;

export interface Scheduler {
  setTimeout(fn: () => void, ms: number): TimerHandle;
  clearTimeout(handle: TimerHandle): void;
}

/** setTimeout 能接受的最大延迟（约 24.8 天）；更远的到点后再重新算。 */
export const MAX_TIMER_DELAY_MS = 2 ** 31 - 1;

export const realScheduler: Scheduler = {
  setTimeout: (fn, ms) => setTimeout(fn, Math.max(0, Math.min(ms, MAX_TIMER_DELAY_MS))),
  clearTimeout: (h) => clearTimeout(h as ReturnType<typeof setTimeout>),
};

/** 把延迟限制在 setTimeout 的范围里。 */
export function clampDelay(ms: number): number {
  return Math.max(0, Math.min(ms, MAX_TIMER_DELAY_MS));
}
