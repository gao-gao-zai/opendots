// SPDX-License-Identifier: GPL-3.0-or-later
// 崩溃日志（D-79）：没接住的异常和没处理的 Promise 拒绝，同步写一份 crash-<时间>.log 到 logs/，再以非零退出码退出。
// 只存在本地，由你决定要不要提交。内容先脱敏（D-134）。
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { safeRedact } from "./file-logger.ts";

export type CrashKind = "uncaughtException" | "unhandledRejection";

export const CRASH_EXIT_CODE = 70;

export function crashFileName(d: Date): string {
  return `crash-${d.toISOString().replace(/[:.]/g, "-")}.log`;
}

function describe(err: unknown): string {
  if (err instanceof Error) {
    let s = err.stack || `${err.name}: ${err.message}`;
    let cause: unknown = err.cause;
    for (let i = 0; cause !== undefined && i < 5; i++) {
      s += `\n由于：${cause instanceof Error ? cause.stack || cause.message : String(cause)}`;
      cause = cause instanceof Error ? cause.cause : undefined;
    }
    return s;
  }
  try {
    return typeof err === "string" ? err : JSON.stringify(err) ?? String(err);
  } catch {
    return String(err);
  }
}

export interface CrashLogOptions {
  now?: () => Date;
  redact?: (text: string) => string;
  version?: string;
}

/** 同步写崩溃日志，返回文件路径；写不了返回 null。 */
export function writeCrashLog(dir: string, kind: CrashKind, err: unknown, opts: CrashLogOptions = {}): string | null {
  const d = (opts.now ?? (() => new Date()))();
  const redact = opts.redact ?? ((t: string) => t);
  const body = [
    `OpenDots 崩溃（${kind}）`,
    `时间：${d.toISOString()}`,
    `版本：${opts.version ?? "未知"}`,
    `进程：${process.pid}`,
    `Node：${process.version}，平台：${process.platform} ${process.arch}`,
    "",
    safeRedact(describe(err), redact),
    "",
  ].join("\n");
  const file = join(dir, crashFileName(d));
  try {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    writeFileSync(file, body, { mode: 0o600, flag: "a" });
    return file;
  } catch {
    return null;
  }
}

export interface CrashHandlerOptions extends CrashLogOptions {
  dir: string;
  /** 默认 process.exit（测试里换掉）。 */
  exit?: (code: number) => void;
  /** 默认 console.error。 */
  report?: (text: string) => void;
}

/** 装上崩溃处理：写崩溃日志，在终端说一声，退出。返回卸载函数。 */
export function installCrashHandlers(opts: CrashHandlerOptions): () => void {
  const exit = opts.exit ?? ((code: number) => process.exit(code));
  const report = opts.report ?? ((t: string) => console.error(t));
  let handled = false;
  const handler = (kind: CrashKind) => (err: unknown) => {
    if (handled) return;
    handled = true;
    const file = writeCrashLog(opts.dir, kind, err, opts);
    report(`OpenDots 崩溃了（${kind}）：${safeRedact(err instanceof Error ? err.message : String(err), opts.redact ?? ((t) => t))}`);
    report(file ? `崩溃日志：${file}` : "崩溃日志没能写下来。");
    exit(CRASH_EXIT_CODE);
  };
  const onException = handler("uncaughtException");
  const onRejection = handler("unhandledRejection");
  process.on("uncaughtException", onException);
  process.on("unhandledRejection", onRejection);
  return () => {
    process.off("uncaughtException", onException);
    process.off("unhandledRejection", onRejection);
  };
}
