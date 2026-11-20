// SPDX-License-Identifier: GPL-3.0-or-later
// 控制模式下 worker 的标准输出（m6-spec 4.5"stdout 只走协议"）：worker 里的 console.log 默认经 worker.stdout 自动转发到主线程
// 真正的 process.stdout——控制模式下那是协议那一路，early.ts 只改了主线程的 console，管不到 worker。
// 服务里起 worker 一律经 createWorker：控制模式下 stdout: true（不自动转发），再把 worker.stdout 接到 stderr
// （end: false：worker 结束时不关 stderr）。不带 --control-stdio 时照原样起，什么都不变。
import { Worker, type WorkerOptions } from "node:worker_threads";
import { earlyControl } from "./early.ts";

export interface WorkerStdioOptions {
  /** 是不是控制模式；默认看 early.ts（带 --control-stdio 时是）。 */
  control?: boolean;
  /** 控制模式下 worker 的 stdout 接到哪，默认 process.stderr。 */
  sink?: NodeJS.WritableStream;
}

export function createWorker(script: string | URL, options: WorkerOptions, o: WorkerStdioOptions = {}): Worker {
  const control = o.control ?? earlyControl !== null;
  if (!control) return new Worker(script, options);
  const w = new Worker(script, { ...options, stdout: true });
  w.stdout.pipe(o.sink ?? process.stderr, { end: false });
  return w;
}
