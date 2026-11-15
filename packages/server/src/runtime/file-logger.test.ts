// SPDX-License-Identifier: GPL-3.0-or-later
// 日志文件：按本地日期分文件、保留 14 天、写之前脱敏、配对码不进日志。
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { Logger } from "./basics.ts";
import { createFileLogger, localDate, logFileName, pruneLogs, redactingLogger, safeRedact, scrubPairing, toLoggable } from "./file-logger.ts";

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function tempDir(): string {
  const d = mkdtempSync(join(tmpdir(), "opendots-log-"));
  dirs.push(d);
  return d;
}

const SECRET = "sk-test-0123456789";
const redact = (t: string) => t.replaceAll(SECRET, "‹secret:KEY›");

function lines(file: string): Record<string, unknown>[] {
  return readFileSync(file, "utf8")
    .trim()
    .split("\n")
    .map((l) => JSON.parse(l) as Record<string, unknown>);
}

function recorder(): Logger & { calls: [string, string, unknown][] } {
  const calls: [string, string, unknown][] = [];
  return {
    calls,
    info: (m, x) => calls.push(["info", m, x]),
    warn: (m, x) => calls.push(["warn", m, x]),
    error: (m, x) => calls.push(["error", m, x]),
  };
}

describe("日志文件", () => {
  it("文件名用本地日期", () => {
    const d = new Date(2026, 0, 5, 23, 59, 0);
    expect(localDate(d)).toBe("2026-01-05");
    expect(logFileName(d)).toBe("opendots-2026-01-05.log");
  });

  it("每行一个 JSON，同时交给控制台；附带数据里的 Error 保留调用栈", () => {
    const dir = tempDir();
    const now = new Date(2026, 10, 16, 9, 30, 0);
    const con = recorder();
    const log = createFileLogger({ dir, now: () => now, console: con });
    log.info("启动了");
    log.warn("有点问题", { n: 1, nested: { ok: true } });
    log.error("出错了", { error: new Error("坏了") });
    const file = join(dir, "opendots-2026-11-16.log");
    expect(log.currentFile()).toBe(file);
    const got = lines(file);
    expect(got).toHaveLength(3);
    expect(got[0]).toEqual({ time: now.toISOString(), level: "info", msg: "启动了" });
    expect(got[1]).toMatchObject({ level: "warn", msg: "有点问题", meta: { n: 1, nested: { ok: true } } });
    expect(got[2]).toMatchObject({ level: "error", msg: "出错了", meta: { error: { name: "Error", message: "坏了" } } });
    expect(String((got[2]!.meta as { error: { stack: string } }).error.stack)).toContain("坏了");
    expect(con.calls.map((c) => [c[0], c[1]])).toEqual([
      ["info", "启动了"],
      ["warn", "有点问题"],
      ["error", "出错了"],
    ]);
  });

  it("写之前脱敏：消息、附带数据（包括 Error 的消息和调用栈）都不含密钥；控制台也一样", () => {
    const dir = tempDir();
    const con = recorder();
    const log = createFileLogger({ dir, console: con, redact });
    log.error(`调用失败，key=${SECRET}`, { header: `Bearer ${SECRET}`, list: [SECRET], error: new Error(`401 ${SECRET}`) });
    const text = readFileSync(log.currentFile(), "utf8");
    expect(text).not.toContain(SECRET);
    expect(text).toContain("‹secret:KEY›");
    expect(JSON.stringify(con.calls)).not.toContain(SECRET);
  });

  it("配对链接里的配对码不进日志", () => {
    const dir = tempDir();
    const log = createFileLogger({ dir, console: null });
    log.info("链接 http://127.0.0.1:7787/pair?code=AbC-123_xyzXYZ0987654321 已生成", { url: "http://127.0.0.1:1/pair?code=QQQQQQQQQQQQ&x=1" });
    const text = readFileSync(log.currentFile(), "utf8");
    expect(text).not.toContain("AbC-123_xyzXYZ0987654321");
    expect(text).not.toContain("QQQQQQQQQQQQ");
    expect(text).toContain("/pair?code=‹已省略›");
    expect(scrubPairing("/pair?code=abc def")).toBe("/pair?code=‹已省略› def");
  });

  it("脱敏函数出错时（比如数据库已经关了）丢掉内容，不让日志把服务拖垮", () => {
    const boom = () => {
      throw new Error("database is not open");
    };
    expect(safeRedact(`x ${SECRET}`, boom)).toBe("‹脱敏失败，内容已省略›");
    const dir = tempDir();
    const log = createFileLogger({ dir, console: null, redact: boom });
    expect(() => log.warn(`x ${SECRET}`, { v: SECRET })).not.toThrow();
    expect(readFileSync(log.currentFile(), "utf8")).not.toContain(SECRET);
  });

  it("跨天时换文件，并删掉超过 14 天的旧文件；不动崩溃日志和别的文件", () => {
    const dir = tempDir();
    // 2026-11-01 … 2026-11-16 各一个，加一个崩溃日志和一个不相干的文件。
    for (let d = 1; d <= 16; d++) writeFileSync(join(dir, `opendots-2026-11-${String(d).padStart(2, "0")}.log`), "{}\n");
    writeFileSync(join(dir, "crash-2026-10-01T00-00-00-000Z.log"), "x");
    writeFileSync(join(dir, "notes.txt"), "x");
    let now = new Date(2026, 10, 16, 23, 59, 0);
    const log = createFileLogger({ dir, now: () => now, console: null });
    // 启动时：今天 16 号，保留 3 号到 16 号这 14 天。
    let names = readdirSync(dir).filter((n) => n.startsWith("opendots-")).sort();
    expect(names[0]).toBe("opendots-2026-11-03.log");
    expect(names).toHaveLength(14);
    log.info("16 号最后一条");
    now = new Date(2026, 10, 17, 0, 0, 1);
    log.info("17 号第一条");
    names = readdirSync(dir).filter((n) => n.startsWith("opendots-")).sort();
    expect(names[0]).toBe("opendots-2026-11-04.log");
    expect(names.at(-1)).toBe("opendots-2026-11-17.log");
    expect(names).toHaveLength(14);
    expect(lines(join(dir, "opendots-2026-11-17.log"))).toMatchObject([{ msg: "17 号第一条" }]);
    expect(lines(join(dir, "opendots-2026-11-16.log")).at(-1)).toMatchObject({ msg: "16 号最后一条" });
    expect(existsSync(join(dir, "crash-2026-10-01T00-00-00-000Z.log"))).toBe(true);
    expect(existsSync(join(dir, "notes.txt"))).toBe(true);
  });

  it("pruneLogs 跨月也按本地日期算；目录不存在时什么都不做", () => {
    const dir = tempDir();
    writeFileSync(join(dir, "opendots-2026-02-15.log"), "");
    writeFileSync(join(dir, "opendots-2026-02-16.log"), "");
    expect(pruneLogs(dir, new Date(2026, 2, 1, 12), 14)).toEqual(["opendots-2026-02-15.log"]);
    expect(pruneLogs(join(dir, "nope"), new Date())).toEqual([]);
  });

  it("日志目录还没有时自动建；写不进去时不抛错", () => {
    const root = tempDir();
    const log = createFileLogger({ dir: join(root, "a", "logs"), console: null });
    log.info("hi");
    expect(existsSync(log.currentFile())).toBe(true);
    // 日志目录被一个文件占了：写失败也不抛。
    writeFileSync(join(root, "blocked"), "");
    const bad = createFileLogger({ dir: join(root, "blocked"), console: null });
    expect(() => bad.error("还是不行")).not.toThrow();
  });
});

describe("toLoggable 和 redactingLogger", () => {
  it("循环引用、bigint、Date、函数都能写成 JSON", () => {
    const a: Record<string, unknown> = { n: 1n, d: new Date("2026-01-01T00:00:00.000Z"), f: () => 1 };
    a.self = a;
    const v = toLoggable(a, redact) as Record<string, unknown>;
    expect(v.n).toBe("1");
    expect(v.d).toBe("2026-01-01T00:00:00.000Z");
    expect(v.self).toBe("‹循环引用›");
    expect(() => JSON.stringify(v)).not.toThrow();
    // 同一个对象出现两次（不是循环）照样展开。
    const shared = { x: SECRET };
    expect(toLoggable({ a: shared, b: shared }, redact)).toEqual({ a: { x: "‹secret:KEY›" }, b: { x: "‹secret:KEY›" } });
  });

  it("redactingLogger 先脱敏再交给下面的日志", () => {
    const inner = recorder();
    const log = redactingLogger(inner, redact);
    log.warn(`a ${SECRET}`);
    log.error("b", { error: new Error(SECRET) });
    expect(inner.calls[0]).toEqual(["warn", "a ‹secret:KEY›", undefined]);
    expect(inner.calls[0]).toHaveLength(3);
    expect(JSON.stringify(inner.calls)).not.toContain(SECRET);
  });
});
