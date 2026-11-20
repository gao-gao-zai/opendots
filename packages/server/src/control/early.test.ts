// SPDX-License-Identifier: GPL-3.0-or-later
// control/early.ts 的约束（m6-spec 4.5）：main.ts 第一个 import 它；它在运行时只引用 ../version.ts，version.ts 不引用任何模块。
// 这样带 --control-stdio 时，console 改走 stderr、发 hello 一定在 main.ts 顶层定数据目录（会打 console）之前。
// 只看源码里的 import，不跑 main.ts。`import type` 擦除后不留引用，不算。
// 另测 setupEarlyControl：带 / 不带 --control-stdio、console 改走 stderr、hello、EPIPE 当成 EOF、flush。
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { CONTROL_PROTOCOL_VERSION, decodeServiceLine } from "@opendots/contracts";
import { describe, expect, it } from "vitest";
import { VERSION } from "../version.ts";
import { CONTROL_STDIO_FLAG, EARLY_PROTOCOL_VERSION, earlyControl, setupEarlyControl, type EarlyConsole, type EarlyStream } from "./early.ts";

function source(rel: string): string {
  return readFileSync(fileURLToPath(new URL(rel, import.meta.url)), "utf8");
}

/** 运行时的 import（含 import "x"、export ... from "x"、动态 import()），去掉 import type、export type。 */
function runtimeImports(src: string): string[] {
  const out: string[] = [];
  const stmt = /^\s*(import|export)\s+(?!type\s)([^;'"]*?\bfrom\s+)?["']([^"']+)["']/gm;
  for (const m of src.matchAll(stmt)) {
    if (m[1] === "export" && !m[2]) continue;
    out.push(m[3]!);
  }
  for (const m of src.matchAll(/\bimport\s*\(\s*["']([^"']+)["']/g)) out.push(m[1]!);
  return out;
}

describe("control/early.ts 最先跑（m6-spec 4.5）", () => {
  it("main.ts 的第一个 import 是 ./control/early.ts", () => {
    const first = /^\s*import\s[^;]*?["']([^"']+)["']/m.exec(source("../main.ts"));
    expect(first?.[1]).toBe("./control/early.ts");
  });

  it("early.ts 在运行时只引用 ../version.ts", () => {
    for (const spec of runtimeImports(source("./early.ts"))) expect(spec).toBe("../version.ts");
  });

  it("version.ts 不引用任何模块", () => {
    expect(runtimeImports(source("../version.ts"))).toEqual([]);
  });

  it("扫描本身认得出各种写法", () => {
    const src = [
      'import type { A } from "@opendots/contracts";',
      'import "./x.ts";',
      'import { b } from "./b.ts";',
      'export { c } from "./c.ts";',
      'export type { D } from "./d.ts";',
      "const e = await import('./e.ts');",
    ].join("\n");
    expect(runtimeImports(src)).toEqual(["./x.ts", "./b.ts", "./c.ts", "./e.ts"]);
  });
});

// ---------- setupEarlyControl ----------

/** 假的 stdout、stderr：记下写了什么；可以让写出报错（EPIPE）、不马上回调（管道满着）。 */
class FakeStream implements EarlyStream {
  chunks: string[] = [];
  private errorFns: ((e: Error) => void)[] = [];
  /** 下一次 write 的回调带上这个错误（模拟托盘没了）。 */
  failNext: Error | null = null;
  /** 不马上调回调（模拟管道满着）。 */
  hold = false;
  private held: (() => void)[] = [];
  write(chunk: string, cb?: (err?: Error | null) => void): boolean {
    this.chunks.push(chunk);
    const err = this.failNext;
    this.failNext = null;
    const call = () => cb?.(err);
    if (this.hold) this.held.push(call);
    else queueMicrotask(call);
    return true;
  }
  on(_event: "error", listener: (err: Error) => void): this {
    this.errorFns.push(listener);
    return this;
  }
  emitError(e: Error): void {
    for (const fn of this.errorFns) fn(e);
  }
  release(): void {
    this.hold = false;
    for (const fn of this.held.splice(0)) fn();
  }
  get listeners(): number {
    return this.errorFns.length;
  }
  lines(): string[] {
    return this.chunks.join("").split("\n").filter((l) => l !== "");
  }
}

type FakeConsole = EarlyConsole & { calls: { method: string; args: unknown[] }[] };

function fakeConsole(): FakeConsole {
  const calls: { method: string; args: unknown[] }[] = [];
  const c = { calls } as unknown as FakeConsole;
  for (const m of ["log", "info", "debug", "warn", "dir", "dirxml", "table", "count", "timeLog", "timeEnd", "group", "groupCollapsed", "error"] as const) {
    c[m] = (...args: unknown[]) => {
      calls.push({ method: m, args });
    };
  }
  return c;
}

function proc(argv: string[]) {
  return { argv, pid: 4242, version: "v26.0.0", stdout: new FakeStream(), stderr: new FakeStream() };
}

const epipe = () => Object.assign(new Error("write EPIPE"), { code: "EPIPE" });

describe("setupEarlyControl（m6-spec 4.5）", () => {
  it("协议版本的字面量等于 contracts 的 CONTROL_PROTOCOL_VERSION", () => {
    expect(EARLY_PROTOCOL_VERSION).toBe(CONTROL_PROTOCOL_VERSION);
  });

  it("不带 --control-stdio：返回 null，console、stdout、stderr 都不动（测试进程本身就是这样）", () => {
    expect(earlyControl).toBeNull();
    const p = proc(["node", "main.ts"]);
    const con = fakeConsole();
    const log = con.log;
    expect(setupEarlyControl(p, con)).toBeNull();
    expect(con.log).toBe(log);
    expect(p.stdout.chunks).toEqual([]);
    expect(p.stdout.listeners).toBe(0);
    expect(p.stderr.listeners).toBe(0);
  });

  it("带 --control-stdio：马上发 hello {v, version, pid, node}；console.log/info/debug/warn 改走 console.error（stderr）", () => {
    const p = proc(["node", "main.ts", CONTROL_STDIO_FLAG]);
    const con = fakeConsole();
    const ctl = setupEarlyControl(p, con);
    expect(ctl).not.toBeNull();
    const lines = p.stdout.lines();
    expect(lines).toHaveLength(1);
    expect(decodeServiceLine(lines[0]!)).toEqual({ kind: "message", message: { t: "hello", v: CONTROL_PROTOCOL_VERSION, version: VERSION, pid: 4242, node: "v26.0.0" } });
    for (const m of ["log", "info", "debug", "warn", "dir", "table"] as const) con[m](`经 ${m}`);
    expect(con.calls.map((c) => c.method)).toEqual(["error", "error", "error", "error", "error", "error"]);
    expect(con.calls.map((c) => c.args[0])).toEqual(["经 log", "经 info", "经 debug", "经 warn", "经 dir", "经 table"]);
    // stdout 上只有协议
    expect(p.stdout.lines()).toHaveLength(1);
    // stderr 的写错误吞掉（托盘没了时 stderr 也写不进去）
    expect(p.stderr.listeners).toBe(1);
    expect(() => p.stderr.emitError(epipe())).not.toThrow();
  });

  it("发出去的每条一行 JSON；字符串里的换行转义，不会拆成两行", () => {
    const p = proc([CONTROL_STDIO_FLAG]);
    const ctl = setupEarlyControl(p, fakeConsole())!;
    ctl.send({ t: "fatal", code: "self_check", message: "启动自检没有通过：\n  - git 没装" });
    const lines = p.stdout.lines();
    expect(lines).toHaveLength(2);
    expect(decodeServiceLine(lines[1]!)).toMatchObject({ kind: "message", message: { t: "fatal", code: "self_check" } });
  });

  it("EPIPE（stream 的 error 事件）：吞掉，当成 EOF——之后不再写，onOutputClosed 的回调调一次（已经关了才注册的马上调）", async () => {
    const p = proc([CONTROL_STDIO_FLAG]);
    const ctl = setupEarlyControl(p, fakeConsole())!;
    const seen: string[] = [];
    ctl.onOutputClosed(() => seen.push("a"));
    expect(ctl.outputClosed).toBe(false);
    p.stdout.emitError(epipe());
    p.stdout.emitError(epipe());
    expect(ctl.outputClosed).toBe(true);
    expect(seen).toEqual(["a"]);
    ctl.onOutputClosed(() => seen.push("b"));
    expect(seen).toEqual(["a", "b"]);
    const before = p.stdout.chunks.length;
    ctl.send({ t: "bye", reason: "eof" });
    expect(p.stdout.chunks.length).toBe(before);
    await expect(ctl.flush()).resolves.toBeUndefined();
  });

  it("写的回调报错（EPIPE）也一样当成 EOF", async () => {
    const p = proc([CONTROL_STDIO_FLAG]);
    const ctl = setupEarlyControl(p, fakeConsole())!;
    let closed = 0;
    ctl.onOutputClosed(() => closed++);
    p.stdout.failNext = epipe();
    ctl.send({ t: "bye", reason: "tray" });
    await new Promise((r) => setTimeout(r, 0));
    expect(ctl.outputClosed).toBe(true);
    expect(closed).toBe(1);
  });

  it("flush 等前面写的都送达才 resolve；送达之前 stdout 没了也 resolve", async () => {
    const p = proc([CONTROL_STDIO_FLAG]);
    const ctl = setupEarlyControl(p, fakeConsole())!;
    p.stdout.hold = true;
    ctl.send({ t: "bye", reason: "tray" });
    let done = false;
    const f = ctl.flush().then(() => (done = true));
    await new Promise((r) => setTimeout(r, 0));
    expect(done).toBe(false);
    p.stdout.release();
    await f;
    expect(done).toBe(true);

    const p2 = proc([CONTROL_STDIO_FLAG]);
    const ctl2 = setupEarlyControl(p2, fakeConsole())!;
    p2.stdout.hold = true;
    const f2 = ctl2.flush();
    p2.stdout.emitError(epipe());
    await expect(f2).resolves.toBeUndefined();
  });
});
