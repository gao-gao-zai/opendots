// SPDX-License-Identifier: GPL-3.0-or-later
// 在 worker 线程里跑同步的重活（m2-spec 4.1"同步的重活放进 worker_threads"、4.3 第 2 条）：每次一个新线程，
// 设时限和 resourceLimits，超时就 terminate。主线程的事件循环不会被一个几 MB 的 HTML 卡住。
import { Worker, type ResourceLimits } from "node:worker_threads";

export type WorkerOutcome<T> =
  | { ok: true; value: T }
  | { ok: false; kind: "timeout" | "memory" | "error" | "aborted"; message: string };

export interface WorkerRunOptions {
  timeoutMs: number;
  resourceLimits?: ResourceLimits;
  signal?: AbortSignal;
}

/** 默认的资源上限：老生代 384 MB、新生代 32 MB、栈 4 MB。 */
export const DEFAULT_WORKER_LIMITS: ResourceLimits = { maxOldGenerationSizeMb: 384, maxYoungGenerationSizeMb: 32, stackSizeMb: 4 };

/**
 * 起一个 worker 跑一次任务。worker 脚本收 workerData，用 parentPort.postMessage 回一次
 * `{ ok: true, value }` 或 `{ ok: false, message }`。永不抛错。
 */
export function runWorkerJob<T>(script: URL, data: unknown, o: WorkerRunOptions): Promise<WorkerOutcome<T>> {
  return new Promise((resolve) => {
    if (o.signal?.aborted) {
      resolve({ ok: false, kind: "aborted", message: "已中止" });
      return;
    }
    let worker: Worker;
    try {
      // 不继承父进程的 execArgv（--eval、测试框架的加载参数之类对 worker 没用，还可能让它起不来）。
      worker = new Worker(script, { workerData: data, resourceLimits: o.resourceLimits ?? DEFAULT_WORKER_LIMITS, execArgv: [] });
    } catch (e) {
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
      void worker.terminate().catch(() => {});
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
