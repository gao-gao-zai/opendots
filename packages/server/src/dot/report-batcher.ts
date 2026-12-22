// SPDX-License-Identifier: GPL-3.0-or-later
import type { Delivery } from "@opendots/contracts";
import type { CommandSink } from "../types.ts";

/** 汇报合批与总线时间片分开：只等一次固定的内部回调前缀，新消息和新回调都不能续期。 */
export class ReportBatcher {
  private waiting: { done: Promise<void>; resolve(): void } | null = null;
  private readonly sink: CommandSink;
  private readonly ready: () => void;

  constructor(sink: CommandSink, ready: () => void) {
    this.sink = sink;
    this.ready = ready;
  }

  get pending(): Promise<void> | null { return this.waiting?.done ?? null; }

  /** 只有新汇报时才等；用户消息等其他 pending 投递立即旁路。held 的通知仍随汇报一起送。 */
  hold(rows: readonly Delivery[]): boolean {
    if (!rows.some((d) => d.status === "pending") || rows.some((d) => d.status === "pending" && d.kind !== "agent_report")) {
      this.cancel();
      return false;
    }
    if (this.waiting) return true;
    const settled = this.sink.pendingCallbacksSettled?.();
    if (!settled) return false;
    let resolve!: () => void;
    const done = new Promise<void>((r) => { resolve = r; });
    const wait = { done, resolve };
    this.waiting = wait;
    void settled.then(() => {
      if (this.waiting !== wait) return;
      this.waiting = null;
      // 消费者重新读取持久状态，并跳过本次等待；不能在边界处再次把新回调接到原批后面。
      try { this.ready(); } finally { wait.resolve(); }
    });
    return true;
  }

  cancel(): void {
    const wait = this.waiting;
    this.waiting = null;
    wait?.resolve();
  }
}
