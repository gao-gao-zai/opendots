// SPDX-License-Identifier: GPL-3.0-or-later
// grep 的正则放在 worker 线程里跑（m2-spec 4.1、4.3 第 3 条，第 11 节第 14 项）：模型给的正则在大文件上回溯是同步的，
// AbortSignal 打断不了，放在主线程会卡住整个平台（HTTP、DotRuntime、执行器、看门狗共用一个事件循环）。
// 每个文件设时限，超时就 terminate。worker 用 resourceLimits 限内存。不用 re2：它是原生模块，Windows 上的安装和许可证都要另外核实。
import { Worker } from "node:worker_threads";

/** worker 的代码（eval 方式启动，不依赖文件位置）：逐行 test，返回命中的行号（从 0 开始），最多 max 个。 */
const WORKER_SOURCE = `
const { parentPort } = require("node:worker_threads");
parentPort.on("message", (m) => {
  let re;
  try {
    re = new RegExp(m.pattern, m.flags);
  } catch (e) {
    parentPort.postMessage({ id: m.id, error: String((e && e.message) || e) });
    return;
  }
  const lines = m.content.split("\\n");
  const hits = [];
  for (let i = 0; i < lines.length && hits.length < m.max; i++) {
    re.lastIndex = 0;
    if (re.test(lines[i])) hits.push(i);
  }
  parentPort.postMessage({ id: m.id, hits });
});
`;

export type RegexOutcome = { kind: "hits"; lines: number[] } | { kind: "timeout" } | { kind: "error"; message: string };

export interface RegexRunnerOptions {
  /** 每个文件的时限（毫秒）。 */
  timeoutMs: number;
  /** worker 的堆上限（MB）。 */
  maxHeapMb?: number;
}

/** 在主线程里只检查写法（V8 在构造时只做语法检查，编译和执行都推迟到第一次匹配，不会卡住）。 */
export function regexSyntaxProblem(pattern: string): string | null {
  try {
    new RegExp(pattern);
    return null;
  } catch (e) {
    return (e as Error).message;
  }
}

/**
 * 一次 grep 用一个：串行地把文件交给同一个 worker；超时、出错时结束它，下一个文件再起一个新的。用完调 close。
 */
export class RegexRunner {
  private worker: Worker | null = null;
  private seq = 0;
  private readonly opts: RegexRunnerOptions;
  private pending: { id: number; worker: Worker; finish: (o: RegexOutcome) => void } | null = null;

  constructor(opts: RegexRunnerOptions) {
    this.opts = opts;
  }

  private ensure(): Worker {
    if (this.worker) return this.worker;
    const heap = this.opts.maxHeapMb ?? 64;
    const w = new Worker(WORKER_SOURCE, {
      eval: true,
      resourceLimits: { maxOldGenerationSizeMb: heap, maxYoungGenerationSizeMb: 16, stackSizeMb: 4 },
      stdout: false,
      stderr: false,
    });
    w.unref();
    w.on("message", (m: { id: number; hits?: number[]; error?: string }) => {
      const p = this.pending;
      if (!p || p.worker !== w || p.id !== m.id) return;
      p.finish(m.error !== undefined ? { kind: "error", message: m.error } : { kind: "hits", lines: m.hits ?? [] });
    });
    const gone = (message: string) => {
      if (this.worker === w) this.worker = null;
      const p = this.pending;
      if (p && p.worker === w) p.finish({ kind: "error", message });
    };
    w.on("error", (e: Error) => gone(`正则执行出错：${e.message}`));
    w.on("exit", () => gone("正则执行中断"));
    this.worker = w;
    return w;
  }

  /** 对一个文件的内容跑一次。signal 触发时和超时一样结束 worker。 */
  run(pattern: string, content: string, max: number, signal?: AbortSignal): Promise<RegexOutcome> {
    if (this.pending) return Promise.resolve({ kind: "error", message: "上一个文件还没跑完" });
    const w = this.ensure();
    const id = ++this.seq;
    return new Promise<RegexOutcome>((resolve) => {
      let timer: NodeJS.Timeout | undefined;
      const finish = (o: RegexOutcome) => {
        if (this.pending?.id !== id) return;
        this.pending = null;
        clearTimeout(timer);
        signal?.removeEventListener("abort", kill);
        resolve(o);
      };
      const kill = () => {
        if (this.worker === w) this.worker = null;
        finish({ kind: "timeout" });
        void w.terminate();
      };
      this.pending = { id, worker: w, finish };
      if (signal?.aborted) return kill();
      timer = setTimeout(kill, this.opts.timeoutMs);
      signal?.addEventListener("abort", kill, { once: true });
      w.postMessage({ id, pattern, flags: "", content, max });
    });
  }

  async close(): Promise<void> {
    const w = this.worker;
    this.worker = null;
    this.pending?.finish({ kind: "error", message: "已关闭" });
    if (w) await w.terminate();
  }
}
