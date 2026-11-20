// SPDX-License-Identifier: GPL-3.0-or-later
// 在 worker 线程里跑同步的重活（m2-spec 4.1"同步的重活放进 worker_threads"、4.3 第 2 条）：每次一个新线程，
// 设时限和 resourceLimits，超时就 terminate。主线程的事件循环不会被一个几 MB 的 HTML 卡住。
import type { ResourceLimits, Worker } from "node:worker_threads";
import { createWorker } from "../control/worker-stdio.ts";

export type WorkerOutcome<T> =
  | { ok: true; value: T }
  | { ok: false; kind: "timeout" | "memory" | "error" | "aborted"; message: string };

export interface WorkerRunOptions {
  timeoutMs: number;
  resourceLimits?: ResourceLimits;
  signal?: AbortSignal;
  /** 同时最多几个 worker（整个进程共用一份）。不给就不限。时限从拿到名额起算。 */
  slots?: WorkerSlots;
}

/**
 * worker 的名额（m2-spec 4.1"同步的重活放进 worker_threads"）。每个 worker 的堆有 resourceLimits，但它们和平台在同一个进程里：
 * 模型一轮能并行调十几个 fetch_url，几个任务同时跑，几十个 worker 各占满几百 MB，整个平台就被内存撑死了。
 */
export class WorkerSlots {
  private used = 0;
  private readonly waiting: (() => void)[] = [];
  readonly max: number;

  constructor(max: number) {
    this.max = Math.max(1, Math.floor(max));
  }

  get inUse(): number {
    return this.used;
  }

  /** 拿一个名额；中止时返回 false（没拿到，不用还）。 */
  acquire(signal?: AbortSignal): Promise<boolean> {
    if (signal?.aborted) return Promise.resolve(false);
    if (this.used < this.max) {
      this.used++;
      return Promise.resolve(true);
    }
    return new Promise((resolve) => {
      const grant = () => {
        signal?.removeEventListener("abort", onAbort);
        this.used++;
        resolve(true);
      };
      const onAbort = () => {
        const i = this.waiting.indexOf(grant);
        if (i >= 0) this.waiting.splice(i, 1);
        resolve(false);
      };
      this.waiting.push(grant);
      signal?.addEventListener("abort", onAbort, { once: true });
    });
  }

  release(): void {
    this.used = Math.max(0, this.used - 1);
    const next = this.waiting.shift();
    if (next) next();
  }
}

/** 网页转换共用的名额：同时最多 2 个。 */
export const HTML_WORKER_SLOTS = new WorkerSlots(2);

/** 默认的资源上限：老生代 384 MB、新生代 32 MB、栈 4 MB。 */
export const DEFAULT_WORKER_LIMITS: ResourceLimits = { maxOldGenerationSizeMb: 384, maxYoungGenerationSizeMb: 32, stackSizeMb: 4 };

/**
 * 起一个 worker 跑一次任务。worker 脚本收 workerData，用 parentPort.postMessage 回一次
 * `{ ok: true, value }` 或 `{ ok: false, message }`。永不抛错。
 */
export async function runWorkerJob<T>(script: URL, data: unknown, o: WorkerRunOptions): Promise<WorkerOutcome<T>> {
  const slots = o.slots;
  if (!slots) return runWorker<T>(script, data, o, () => {});
  if (!(await slots.acquire(o.signal))) return { ok: false, kind: "aborted", message: "已中止" };
  // 名额等线程真的退出了才还（terminate 是异步的），结果照常先交出去。
  let released = false;
  return runWorker<T>(script, data, o, () => {
    if (released) return;
    released = true;
    slots.release();
  });
}

function runWorker<T>(script: URL, data: unknown, o: WorkerRunOptions, onGone: () => void): Promise<WorkerOutcome<T>> {
  return new Promise((resolve) => {
    if (o.signal?.aborted) {
      onGone();
      resolve({ ok: false, kind: "aborted", message: "已中止" });
      return;
    }
    let worker: Worker;
    try {
      // 不继承父进程的 execArgv（--eval、测试框架的加载参数之类对 worker 没用，还可能让它起不来）。
      // 经 createWorker：控制模式下 worker 的 console.log 改走 stderr，不混进协议那一路的 stdout（m6-spec 4.5）。
      worker = createWorker(script, { workerData: data, resourceLimits: o.resourceLimits ?? DEFAULT_WORKER_LIMITS, execArgv: [] });
    } catch (e) {
      onGone();
      resolve({ ok: false, kind: "error", message: `起不了 worker：${(e as Error).message}` });
      return;
    }
    let settled = false;
    const finish = (r: WorkerOutcome<T>) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      o.signal?.removeEventListener("abort", onAbort);
      resolve(r);
      void worker
        .terminate()
        .catch(() => {})
        .finally(onGone);
    };
    const timer = setTimeout(() => finish({ ok: false, kind: "timeout", message: "超时" }), o.timeoutMs);
    const onAbort = () => finish({ ok: false, kind: "aborted", message: "已中止" });
    o.signal?.addEventListener("abort", onAbort, { once: true });
    worker.once("message", (m: { ok: boolean; value?: T; message?: string }) => {
      if (m && m.ok) finish({ ok: true, value: m.value as T });
      else finish({ ok: false, kind: "error", message: m?.message ?? "worker 出错" });
    });
    worker.once("error", (e: NodeJS.ErrnoException) => {
      if (e.code === "ERR_WORKER_OUT_OF_MEMORY") finish({ ok: false, kind: "memory", message: "内存超出上限" });
      else finish({ ok: false, kind: "error", message: e.message });
    });
    worker.once("exit", (code) => finish({ ok: false, kind: "error", message: `worker 提前退出（${code}）` }));
  });
}
