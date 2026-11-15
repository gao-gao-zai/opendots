// SPDX-License-Identifier: GPL-3.0-or-later
// 日志文件：<数据目录>/logs/opendots-YYYY-MM-DD.log（本地日期），每行一个 JSON；保留 14 天，启动和跨天时删掉更早的。
// 同时照样打到控制台。写之前把已知的密钥值换成占位符（D-134），配对链接里的配对码也抹掉（7.4）。
// logs/ 在拒绝读取的路径里（runtime/env.ts），Agent 读不到。
import { appendFileSync, mkdirSync, readdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { consoleLogger, type Logger } from "./basics.ts";

export const LOG_RETENTION_DAYS = 14;
const LOG_NAME = /^opendots-(\d{4}-\d{2}-\d{2})\.log$/;
const MAX_DEPTH = 8;
const REDACT_FAILED = "‹脱敏失败，内容已省略›";

/** 本地日期 YYYY-MM-DD。 */
export function localDate(d: Date): string {
  const p = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

export function logFileName(d: Date): string {
  return `opendots-${localDate(d)}.log`;
}

/** 配对链接只给终端（7.4）：万一混进日志，把配对码抹掉。 */
export function scrubPairing(s: string): string {
  return s.replace(/(\/pair\?code=)[^\s&#"'<>]+/g, "$1‹已省略›");
}

/** 脱敏一段文字；脱敏函数自己出错时（比如数据库已经关了）宁可丢掉内容。 */
export function safeRedact(s: string, redact: (t: string) => string): string {
  try {
    return scrubPairing(redact(s));
  } catch {
    return REDACT_FAILED;
  }
}

/** 把任意值变成能写进 JSON 的样子，所有字符串都脱敏。Error 保留 name、message、stack、code、cause。 */
export function toLoggable(v: unknown, redact: (t: string) => string, depth = 0, seen: WeakSet<object> = new WeakSet()): unknown {
  if (typeof v === "string") return safeRedact(v, redact);
  if (v === null || typeof v === "number" || typeof v === "boolean" || v === undefined) return v;
  if (typeof v === "bigint") return v.toString();
  if (typeof v !== "object") return safeRedact(String(v), redact);
  if (seen.has(v)) return "‹循环引用›";
  if (depth >= MAX_DEPTH) return "‹层数太深，已省略›";
  seen.add(v);
  try {
    if (v instanceof Error) {
      const out: Record<string, unknown> = { name: v.name, message: safeRedact(v.message, redact) };
      if (v.stack) out.stack = safeRedact(v.stack, redact);
      const code = (v as { code?: unknown }).code;
      if (code !== undefined) out.code = toLoggable(code, redact, depth + 1, seen);
      if (v.cause !== undefined) out.cause = toLoggable(v.cause, redact, depth + 1, seen);
      return out;
    }
    if (Array.isArray(v)) return v.map((x) => toLoggable(x, redact, depth + 1, seen));
    if (v instanceof Date) return v.toISOString();
    const out: Record<string, unknown> = {};
    for (const [k, x] of Object.entries(v)) out[k] = toLoggable(x, redact, depth + 1, seen);
    return out;
  } finally {
    seen.delete(v);
  }
}

/** 包一层：消息和附带的数据先脱敏，再交给下面的日志。 */
export function redactingLogger(inner: Logger, redact: (t: string) => string): Logger {
  const wrap =
    (level: "info" | "warn" | "error") =>
    (msg: string, extra?: unknown): void => {
      const m = safeRedact(msg, redact);
      if (extra === undefined) inner[level](m);
      else inner[level](m, toLoggable(extra, redact));
    };
  return { info: wrap("info"), warn: wrap("warn"), error: wrap("error") };
}

/** 删掉超过保留天数的日志文件（今天算第 1 天）。返回删掉的文件名。崩溃日志不在这里删。 */
export function pruneLogs(dir: string, now: Date, retentionDays = LOG_RETENTION_DAYS): string[] {
  const cutoff = new Date(now.getFullYear(), now.getMonth(), now.getDate() - (retentionDays - 1));
  const keepFrom = localDate(cutoff);
  let names: string[];
  try {
    names = readdirSync(dir);
  } catch {
    return [];
  }
  const removed: string[] = [];
  for (const name of names) {
    const m = LOG_NAME.exec(name);
    if (!m || m[1]! >= keepFrom) continue;
    try {
      rmSync(join(dir, name), { force: true });
      removed.push(name);
    } catch {
      // 删不掉下次再删。
    }
  }
  return removed.sort();
}

export interface FileLoggerOptions {
  dir: string;
  retentionDays?: number;
  now?: () => Date;
  /** 同时打到哪里；默认控制台，null 表示只写文件。 */
  console?: Logger | null;
  /** 已知密钥值的脱敏函数（vault.redactText）；可以晚绑定，出错时内容整段丢掉。 */
  redact?: (text: string) => string;
}

export interface FileLogger extends Logger {
  /** 当前写的文件。 */
  currentFile(): string;
}

export function createFileLogger(opts: FileLoggerOptions): FileLogger {
  const now = opts.now ?? (() => new Date());
  const redact = opts.redact ?? ((t: string) => t);
  const retention = opts.retentionDays ?? LOG_RETENTION_DAYS;
  const out = opts.console === undefined ? consoleLogger : opts.console;
  let day = "";
  let writeFailed = false;

  const rotate = (d: Date) => {
    const today = localDate(d);
    if (today === day) return;
    day = today;
    mkdirSync(opts.dir, { recursive: true, mode: 0o700 });
    pruneLogs(opts.dir, d, retention);
  };

  const write = (level: "info" | "warn" | "error", msg: string, extra?: unknown) => {
    const d = now();
    const m = safeRedact(msg, redact);
    const meta = extra === undefined ? undefined : toLoggable(extra, redact);
    try {
      rotate(d);
      const line = JSON.stringify(meta === undefined ? { time: d.toISOString(), level, msg: m } : { time: d.toISOString(), level, msg: m, meta });
      appendFileSync(join(opts.dir, logFileName(d)), `${line}\n`, { mode: 0o600 });
    } catch (e) {
      // 写日志失败不能拖垮服务；只在控制台提醒一次。
      if (!writeFailed) {
        writeFailed = true;
        console.error(`[opendots] 写日志文件失败：${(e as Error).message}`);
      }
    }
    if (out) {
      if (meta === undefined) out[level](m);
      else out[level](m, meta);
    }
  };

  try {
    rotate(now());
  } catch {
    // 第一次写的时候会在控制台提醒。
  }
  return {
    info: (m, x) => write("info", m, x),
    warn: (m, x) => write("warn", m, x),
    error: (m, x) => write("error", m, x),
    currentFile: () => join(opts.dir, logFileName(now())),
  };
}
