// SPDX-License-Identifier: GPL-3.0-or-later
// stdout 仅供协议；stdin EOF、退出信号都先回收活跃命令。
import { ToolHost } from "./host.ts";
import { MAX_REQUEST_BYTES } from "./protocol.ts";
import { isSearchWorker, startSearchWorker } from "./files-search-worker.ts";

function runHost(): void {
  let stopping = false;
  let exiting = false;
  const host = new ToolHost((message) => { if (!exiting) process.stdout.write(`${JSON.stringify(message)}\n`); });
  let tail: Buffer<ArrayBufferLike> = Buffer.alloc(0);
  let discarding = false;
  function line(bytes: Buffer): void {
    if (bytes.length === 0) return;
    let value: unknown;
    try { value = JSON.parse(bytes.toString("utf8")); } catch { host.error(null, -32700, "JSON 解析失败"); return; }
    void host.handle(value);
  }
  process.stdin.on("data", (chunk: Buffer) => {
    let start = 0;
    while (start < chunk.length) {
      const end = chunk.indexOf(10, start);
      const part = chunk.subarray(start, end === -1 ? chunk.length : end);
      if (!discarding) {
        if (tail.length + part.length > MAX_REQUEST_BYTES) { tail = Buffer.alloc(0); discarding = true; host.error(null, -32600, "请求行超过上限"); }
        else tail = Buffer.concat([tail, part]);
      }
      if (end === -1) break;
      if (!discarding) line(tail);
      tail = Buffer.alloc(0); discarding = false; start = end + 1;
    }
  });
  async function stop(code = 0): Promise<void> {
    if (stopping) return;
    stopping = true;
    process.stdin.pause();
    try { await host.close(); } catch { code = 1; }
    exiting = true;
    process.stdout.write("", () => process.exit(code));
  }
  process.stdin.on("end", () => { if (!discarding) line(tail); void stop(); });
  process.stdin.on("error", () => void stop(1));
  process.stdout.on("error", () => void stop());
  process.on("SIGTERM", () => void stop());
  process.on("SIGINT", () => void stop());
  process.on("unhandledRejection", () => void stop(1));
  process.on("uncaughtException", () => void stop(1));
}

// The bundled search worker re-enters this artifact. It only listens on its
// MessagePort and must never attach the toolhost's stdin/stdout protocol loop.
if (isSearchWorker) startSearchWorker();
else runHost();
