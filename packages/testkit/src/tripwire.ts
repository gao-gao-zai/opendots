// SPDX-License-Identifier: GPL-3.0-or-later
// 绊线（m7-spec 12.4 第 4 条、15.1）：假远端测试里，本机的 node:fs、node:child_process 一碰到服务器路径
// （假远端的临时 home 前缀）就抛错，并记下来（产品代码把错吞了也查得到）。
//
// - 装法一：`node --import <testkit>/src/tripwire-hook.ts ...`（钩子文件，见那里）；助手进程不挂这个钩子
//   （execArgv 不传给 spawn 起的子进程，假 ssh 和助手都是另起的）。
// - 装法二：同一进程里调 installTripwire()（vitest 的测试文件里用）。做法一样：改 node:fs、node:fs/promises、
//   node:child_process 的 CommonJS 导出，再 syncBuiltinESMExports() 让 ESM 的具名导入也换成包过的。
// - 前缀：startFakeRemote 建临时 home 时自动 addTripwirePrefix(home)，dispose 时去掉；没装绊线时只是记着，不起作用。
//   同时认 win32 写法（斜杠换成反斜杠、前面带盘符），Windows 模拟下被本机 path.win32 处理过的服务器路径也拦得住。
// - 测试台自己要往临时 home 里写（seedRemoteInstall 等）：用 realFs() / realFsPromises() / realChildProcess()，
//   拿的是装绊线之前的原函数。原函数放在 globalThis 上：钩子（原生加载）和 vitest 加载的是两份模块，读到的是同一份。
import { createRequire, syncBuiltinESMExports } from "node:module";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

type FsModule = typeof import("node:fs");
type FsPromisesModule = typeof import("node:fs/promises");
type ChildProcessModule = typeof import("node:child_process");

const require = createRequire(import.meta.url);
const fsMod = require("node:fs") as FsModule;
const fspMod = require("node:fs/promises") as FsPromisesModule;
const cpMod = require("node:child_process") as ChildProcessModule;

interface Originals {
  fs: FsModule;
  fsp: FsPromisesModule;
  cp: ChildProcessModule;
}

interface State {
  originals: Originals;
  installed: boolean;
  prefixes: Map<string, number>;
  hits: TripwireHit[];
}

const STATE_KEY = Symbol.for("opendots.test.tripwire");
const slots = globalThis as unknown as Record<symbol, State | undefined>;

function snapshot<T extends object>(m: T): T {
  // 浅拷贝：只要函数（和别的字段）的原值；fs.promises 另拷一份（它和 node:fs/promises 是同一个对象，会被改）
  return { ...m };
}

function state(): State {
  let s = slots[STATE_KEY];
  if (s === undefined) {
    const fs = snapshot(fsMod);
    const fsp = snapshot(fspMod);
    (fs as { promises: FsPromisesModule }).promises = fsp;
    s = { originals: { fs, fsp, cp: snapshot(cpMod) }, installed: false, prefixes: new Map(), hits: [] };
    slots[STATE_KEY] = s;
  }
  return s;
}
// 模块一加载就拍下原函数（钩子在任何别的代码之前加载）
state();

export interface TripwireHit {
  /** 比如 `fs.mkdirSync`、`child_process.spawn`。 */
  api: string;
  /** 碰到的那个参数值。 */
  value: string;
  /** 命中的前缀。 */
  prefix: string;
  stack: string;
}

export class TripwireError extends Error {
  readonly hit: TripwireHit;
  constructor(hit: TripwireHit) {
    super(`绊线：本机的 ${hit.api} 碰到了服务器路径 ${hit.value}（假远端的临时 home ${hit.prefix}）`);
    this.name = "TripwireError";
    this.hit = hit;
  }
}

/** 装绊线之前的 node:fs（测试台自己往临时 home 里读写用）。 */
export function realFs(): FsModule {
  return state().originals.fs;
}
export function realFsPromises(): FsPromisesModule {
  return state().originals.fsp;
}
export function realChildProcess(): ChildProcessModule {
  return state().originals.cp;
}

/** 加一个前缀（服务器路径的根）。返回去掉它的函数。可以重复加，按次数计。 */
export function addTripwirePrefix(prefix: string): () => void {
  const s = state();
  s.prefixes.set(prefix, (s.prefixes.get(prefix) ?? 0) + 1);
  let removed = false;
  return () => {
    if (removed) return;
    removed = true;
    const n = (s.prefixes.get(prefix) ?? 1) - 1;
    if (n <= 0) s.prefixes.delete(prefix);
    else s.prefixes.set(prefix, n);
  };
}

export function tripwirePrefixes(): string[] {
  return [...state().prefixes.keys()];
}

/** 装上以来命中过的（抛出去的错被吞了也在这里）。 */
export function tripwireHits(): readonly TripwireHit[] {
  return state().hits;
}

export function clearTripwireHits(): void {
  state().hits.length = 0;
}

export function tripwireInstalled(): boolean {
  return state().installed;
}

/** 一个值的几种写法里有没有某个前缀：原样、win32 写法（反斜杠）。 */
function matchPrefix(value: string, prefixes: Iterable<string>): string | null {
  for (const p of prefixes) {
    if (value.includes(p)) return p;
    const win = p.replaceAll("/", "\\");
    if (value.includes(win)) return p;
  }
  return null;
}

function asText(v: unknown): string | null {
  if (typeof v === "string") return v;
  if (Buffer.isBuffer(v)) return v.toString("utf8");
  if (v instanceof URL) {
    if (v.protocol !== "file:") return v.href;
    try {
      return fileURLToPath(v);
    } catch {
      return v.href;
    }
  }
  return null;
}

function trip(api: string, value: string, prefix: string): never {
  const hit: TripwireHit = { api, value, prefix, stack: new Error().stack ?? "" };
  state().hits.push(hit);
  throw new TripwireError(hit);
}

function checkValues(api: string, values: unknown[]): void {
  const prefixes = state().prefixes;
  if (prefixes.size === 0) return;
  for (const v of values) {
    const t = asText(v);
    if (t === null) continue;
    const p = matchPrefix(t, prefixes.keys());
    if (p !== null) trip(api, t, p);
  }
}

/** fs：前两个参数（rename、copyFile、symlink、link 的第二个也是路径）。 */
function fsArgs(args: unknown[]): unknown[] {
  return args.slice(0, 2);
}

/** child_process：命令、参数数组、选项里的 cwd、argv0、env 的值。 */
function cpArgs(args: unknown[]): unknown[] {
  const out: unknown[] = [];
  const [cmd, second, third] = args;
  out.push(cmd);
  const list = Array.isArray(second) ? second : [];
  out.push(...list);
  const opts = (Array.isArray(second) ? third : second) as { cwd?: unknown; argv0?: unknown; env?: Record<string, unknown> } | undefined;
  if (opts !== null && typeof opts === "object") {
    out.push(opts.cwd, opts.argv0);
    if (opts.env !== null && typeof opts.env === "object") out.push(...Object.values(opts.env));
  }
  return out;
}

const CP_FUNCS = ["spawn", "spawnSync", "exec", "execSync", "execFile", "execFileSync", "fork"] as const;

/** 包过的函数互相调用时（exec 调 execFile）只在最外层查一次。 */
let depth = 0;

function guarded(api: string, pick: (args: unknown[]) => unknown[], fn: (...a: unknown[]) => unknown, async: boolean) {
  return function (this: unknown, ...a: unknown[]): unknown {
    if (depth === 0) {
      try {
        checkValues(api, pick(a));
      } catch (err) {
        if (async) return Promise.reject(err);
        throw err;
      }
    }
    depth++;
    try {
      return fn.apply(this, a);
    } finally {
      depth--;
    }
  };
}

function wrapAll(target: Record<string, unknown>, orig: Record<string, unknown>, label: string, pick: (args: unknown[]) => unknown[], opts: { names?: readonly string[]; async?: boolean } = {}): void {
  for (const name of opts.names ?? Object.keys(orig)) {
    const f = orig[name];
    if (typeof f !== "function") continue;
    // 类（Stats、Dirent、ReadStream……）不包
    if (/^[A-Z]/.test(name)) continue;
    const fn = f as (...a: unknown[]) => unknown;
    const api = `${label}.${name}`;
    const wrapped = guarded(api, pick, fn, opts.async === true);
    // util.promisify 认的自定义版本（fs.exists、child_process.exec 等）也包上，碰到了返回 rejected 的 Promise
    const custom = (fn as unknown as Record<symbol, unknown>)[promisify.custom];
    if (typeof custom === "function") {
      Object.defineProperty(wrapped, promisify.custom, { value: guarded(api, pick, custom as (...a: unknown[]) => unknown, true), configurable: true });
    }
    // 挂在函数上的（fs.realpathSync.native、fs.realpath.native）也带过去、也包上
    for (const key of Object.getOwnPropertyNames(fn)) {
      if (key === "length" || key === "name" || key === "prototype" || key === "arguments" || key === "caller") continue;
      const v = (fn as unknown as Record<string, unknown>)[key];
      const value = typeof v === "function" ? guarded(`${api}.${key}`, pick, v as (...a: unknown[]) => unknown, opts.async === true) : v;
      Object.defineProperty(wrapped, key, { value, configurable: true, writable: true, enumerable: true });
    }
    Object.defineProperty(wrapped, "name", { value: name });
    try {
      target[name] = wrapped;
    } catch {
      // 只读的（getter）不包
    }
  }
}

/** 装上（重复调用不重复装）。 */
export function installTripwire(): void {
  const s = state();
  if (s.installed) return;
  const o = s.originals;
  wrapAll(fsMod as unknown as Record<string, unknown>, o.fs as unknown as Record<string, unknown>, "fs", fsArgs);
  wrapAll(fspMod as unknown as Record<string, unknown>, o.fsp as unknown as Record<string, unknown>, "fs.promises", fsArgs, { async: true });
  wrapAll(cpMod as unknown as Record<string, unknown>, o.cp as unknown as Record<string, unknown>, "child_process", cpArgs, { names: CP_FUNCS });
  syncBuiltinESMExports();
  s.installed = true;
}

/** 拆掉，换回原函数（命中记录留着）。 */
export function uninstallTripwire(): void {
  const s = state();
  if (!s.installed) return;
  const o = s.originals;
  const restore = (target: Record<string, unknown>, orig: Record<string, unknown>, names?: readonly string[]) => {
    for (const name of names ?? Object.keys(orig)) {
      if (typeof orig[name] !== "function" || /^[A-Z]/.test(name)) continue;
      try {
        target[name] = orig[name];
      } catch {
        // 只读的没包过
      }
    }
  };
  restore(fsMod as unknown as Record<string, unknown>, o.fs as unknown as Record<string, unknown>);
  restore(fspMod as unknown as Record<string, unknown>, o.fsp as unknown as Record<string, unknown>);
  restore(cpMod as unknown as Record<string, unknown>, o.cp as unknown as Record<string, unknown>, CP_FUNCS);
  syncBuiltinESMExports();
  s.installed = false;
}
