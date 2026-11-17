// SPDX-License-Identifier: MIT
// runner 的入口：`node main.ts --sdk <SDK 入口文件>`（m4-spec 5.3）。标准输入输出上跑 JSON-RPC（一行一条），
// 标准输入关闭时关掉 query、退出。标准输出只给协议用，SDK 和 CLI 的其他输出都转到 stderr。
import { createInterface } from "node:readline";
import { format } from "node:util";
import { Runner } from "./runner.ts";

const toStderr = (...args: unknown[]): void => {
  process.stderr.write(`${format(...args)}\n`);
};
console.log = toStderr;
console.info = toStderr;
console.debug = toStderr;
console.warn = toStderr;

function argValue(name: string): string | null {
  const i = process.argv.indexOf(name);
  const v = i >= 0 ? process.argv[i + 1] : undefined;
  return v && !v.startsWith("--") ? v : null;
}

let exiting = false;
function exit(code: number): void {
  if (exiting) return;
  exiting = true;
  // 等已经写出去的协议消息送达再退出。
  process.stdout.write("", () => process.exit(code));
}

const runner = new Runner({
  write: (line) => {
    if (!exiting) process.stdout.write(`${line}\n`);
  },
  exit,
  env: process.env,
  isRoot: typeof process.getuid === "function" && process.getuid() === 0,
  sdkPathArg: argValue("--sdk"),
  stderr: (d) => {
    process.stderr.write(d.endsWith("\n") ? d : `${d}\n`);
  },
});

process.stdout.on("error", () => exit(0));
process.on("unhandledRejection", (e) => toStderr("claude-runner：未处理的拒绝", e));
process.on("uncaughtException", (e) => {
  toStderr("claude-runner：未捕获的异常", e);
  exit(1);
});

const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("line", (line) => runner.handleLine(line));
rl.on("close", () => void runner.stdinClosed());
