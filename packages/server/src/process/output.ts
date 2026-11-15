// SPDX-License-Identifier: GPL-3.0-or-later
// 子进程输出的分发：解码成 UTF-8 字符串；还没有人监听时先存着，第一个监听者注册时一次补发。
// 一直有人读走数据，子进程才不会因为管道写满而卡住。
import type { Readable } from "node:stream";

export class OutputFanout {
  readonly #listeners: ((chunk: string) => void)[] = [];
  #buffer: string[] = [];
  #buffered = 0;
  readonly #maxBuffer: number;
  #onListenerError: (e: unknown) => void;

  constructor(opts: { maxBuffer?: number; onListenerError?: (e: unknown) => void } = {}) {
    this.#maxBuffer = opts.maxBuffer ?? 8 * 1024 * 1024;
    this.#onListenerError = opts.onListenerError ?? (() => {});
  }

  /** 接上一个流：按 UTF-8 解码（不会切断多字节字符）。 */
  attach(stream: Readable): void {
    stream.setEncoding("utf8");
    stream.on("data", (chunk: string) => this.push(chunk));
    stream.on("error", () => {});
  }

  push(chunk: string): void {
    if (this.#listeners.length === 0) {
      this.#buffer.push(chunk);
      this.#buffered += chunk.length;
      // 没人监听时最多存这么多，超出的丢掉最早的。
      while (this.#buffered > this.#maxBuffer && this.#buffer.length > 1) this.#buffered -= this.#buffer.shift()!.length;
      return;
    }
    for (const l of this.#listeners) this.#deliver(l, chunk);
  }

  add(listener: (chunk: string) => void): void {
    this.#listeners.push(listener);
    if (this.#listeners.length === 1 && this.#buffer.length) {
      const pending = this.#buffer;
      this.#buffer = [];
      this.#buffered = 0;
      for (const c of pending) this.#deliver(listener, c);
    }
  }

  /** 还没交给监听者的内容（出错时拼进错误信息）。 */
  pendingText(): string {
    return this.#buffer.join("");
  }

  #deliver(l: (chunk: string) => void, chunk: string): void {
    try {
      l(chunk);
    } catch (e) {
      this.#onListenerError(e);
    }
  }
}
