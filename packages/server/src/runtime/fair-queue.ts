// SPDX-License-Identifier: GPL-3.0-or-later
export interface FairJob {
  key: string;
  flow: string;
  run(): Promise<void>;
}

/** Independent short requests have their own bounded capacity. A flow is serial;
 * a busy flow cannot occupy another flow's place. No job is retried here. */
export class FairQueue {
  private readonly waiting = new Map<string, FairJob[]>();
  private readonly running = new Map<string, FairJob>();
  private readonly keys = new Set<string>();
  private scheduled = false;

  private readonly maxRunning: number;
  private readonly maxPerFlow: number;
  private readonly maxTotal: number;
  constructor(maxRunning = 2, maxPerFlow = 8, maxTotal = 32) {
    this.maxRunning = maxRunning;
    this.maxPerFlow = maxPerFlow;
    this.maxTotal = maxTotal;
  }

  has(key: string): boolean { return this.keys.has(key); }
  size(flow?: string): number {
    if (flow === undefined) return this.keys.size;
    return (this.waiting.get(flow)?.length ?? 0) + Number(this.running.has(flow));
  }
  snapshot() { return { running: this.running.size, queued: this.keys.size - this.running.size }; }

  add(job: FairJob): boolean {
    if (this.keys.has(job.key)) return true;
    if (this.size() >= this.maxTotal || this.size(job.flow) >= this.maxPerFlow) return false;
    const queue = this.waiting.get(job.flow) ?? [];
    queue.push(job);
    this.waiting.set(job.flow, queue);
    this.keys.add(job.key);
    this.schedule();
    return true;
  }

  cancel(key: string): boolean {
    for (const [flow, queue] of this.waiting) {
      const i = queue.findIndex(job => job.key === key);
      if (i < 0) continue;
      queue.splice(i, 1);
      if (!queue.length) this.waiting.delete(flow);
      this.keys.delete(key);
      return true;
    }
    return false;
  }

  private schedule(): void {
    if (this.scheduled) return;
    this.scheduled = true;
    setImmediate(() => { this.scheduled = false; this.pump(); });
  }

  private pump(): void {
    while (this.running.size < this.maxRunning) {
      const flow = [...this.waiting.keys()].find(id => !this.running.has(id));
      if (flow === undefined) return;
      const queue = this.waiting.get(flow)!;
      const job = queue.shift()!;
      this.waiting.delete(flow);
      if (queue.length) this.waiting.set(flow, queue);
      this.running.set(flow, job);
      void Promise.resolve().then(() => job.run()).catch(() => {
        // The caller owns its receipt. A possibly billed request is never replayed.
      }).finally(() => {
        this.running.delete(flow);
        this.keys.delete(job.key);
        this.schedule();
      });
    }
  }
}
