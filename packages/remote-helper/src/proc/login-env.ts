// SPDX-License-Identifier: GPL-3.0-or-later
// 服务器的登录环境（m7-spec 3.5、8.2、9.1）：助手连上后自己跑一次 `$SHELL -lc 'env -0'`（10 秒超时，stdin 接 /dev/null），
// 结果只留在助手的内存里，不发回本机、不写日志、不写运行记录。之后 proc.spawn 要继承的变量，本机只给名字和前缀，
// 值由助手从这里填（fillInherited）。读不出来（没有 SHELL、超时、退出码不是 0）就当登录环境是空的，只记原因。
import { spawn } from "node:child_process";
import { posix } from "node:path";
import type { InheritEnv } from "../protocol/schema.ts";

/** 环境变量名（和 envNameSchema 一样）。 */
const ENV_NAME_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;
/** 本机的回环地址：NO_PROXY、no_proxy 一律带上（9.1），免得连回本机的汇报请求被服务器的代理截走。 */
export const LOOPBACK_NO_PROXY: readonly string[] = ["127.0.0.1", "localhost", "::1"];
const NO_PROXY_NAMES = ["NO_PROXY", "no_proxy"] as const;

export const LOGIN_ENV_TIMEOUT_MS = 10_000;
/** `env -0` 的输出上限：超了当读不出来（不截一半，免得半个值）。 */
export const LOGIN_ENV_MAX_BYTES = 4 * 1024 * 1024;

export interface LoginEnvResult {
  env: ReadonlyMap<string, string>;
  /** 读不出来的原因（只有原因，不带输出）；读出来了为 null。 */
  problem: string | null;
}

/**
 * 解析 `env -0` 的输出：`名字=值\0` 一条接一条。名字不合格的、没有 = 的丢掉；同名的以后面的为准。
 * shell 启动文件往 stdout 打的字会粘在第一条前面：名字里不会有换行，按 = 前面最后一个换行切开。
 */
export function parseEnv0(buf: Buffer): Map<string, string> {
  const out = new Map<string, string>();
  for (const part of buf.toString("utf8").split("\0")) {
    const eq = part.indexOf("=");
    if (eq <= 0) continue;
    const name = part.slice(part.lastIndexOf("\n", eq) + 1, eq);
    if (!ENV_NAME_RE.test(name)) continue;
    out.set(name, part.slice(eq + 1));
  }
  return out;
}

export interface ReadLoginEnvOptions {
  /** `$SHELL`；不是绝对路径、没有就读不出来。 */
  shell: string | undefined;
  /** 起 shell 时的环境（助手自己的，也就是 sshd 会话的）。 */
  env: NodeJS.ProcessEnv;
  cwd: string;
  timeoutMs?: number;
  maxBytes?: number;
}

/** 跑一次 `$SHELL -lc 'env -0'`。不抛错。 */
export function readLoginEnv(o: ReadLoginEnvOptions): Promise<LoginEnvResult> {
  const empty = (problem: string): LoginEnvResult => ({ env: new Map(), problem });
  const shell = o.shell;
  if (!shell || !posix.isAbsolute(shell) || /[\0\r\n]/.test(shell)) return Promise.resolve(empty("没有可用的 $SHELL"));
  const timeoutMs = o.timeoutMs ?? LOGIN_ENV_TIMEOUT_MS;
  const maxBytes = o.maxBytes ?? LOGIN_ENV_MAX_BYTES;
  return new Promise<LoginEnvResult>((resolve) => {
    let settled = false;
    const done = (r: LoginEnvResult): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(r);
    };
    let child: ReturnType<typeof spawn>;
    try {
      // 自成一个进程组：超时时连 shell 启动文件起的子进程一起杀
      child = spawn(shell, ["-lc", "env -0"], { cwd: o.cwd, env: o.env, stdio: ["ignore", "pipe", "ignore"], detached: true, windowsHide: true });
    } catch (e) {
      resolve(empty(`起不了 ${shell}：${e instanceof Error ? e.message : String(e)}`));
      return;
    }
    const kill = (): void => {
      try {
        if (child.pid !== undefined) process.kill(-child.pid, "SIGKILL");
      } catch {
        try {
          child.kill("SIGKILL");
        } catch {
          // 已经没了
        }
      }
    };
    const timer = setTimeout(() => {
      kill();
      done(empty(`${timeoutMs} 毫秒内没读完`));
    }, timeoutMs);
    timer.unref?.();
    const chunks: Buffer[] = [];
    let size = 0;
    child.stdout?.on("data", (b: Buffer) => {
      size += b.length;
      if (size > maxBytes) {
        kill();
        done(empty("输出太大"));
        return;
      }
      chunks.push(b);
    });
    child.on("error", (e) => done(empty(`起不了 ${shell}：${e.message}`)));
    child.on("close", (code, signal) => {
      if (code !== 0) return done(empty(`退出码 ${String(code)}${signal ? `，信号 ${signal}` : ""}`));
      done({ env: parseEnv0(Buffer.concat(chunks)), problem: null });
    });
  });
}

/** 把本机地址并进 NO_PROXY（保留原有的，去重，不分大小写）。 */
export function withLoopbackNoProxy(...values: (string | undefined)[]): string {
  const out: string[] = [...LOOPBACK_NO_PROXY];
  for (const v of values) {
    for (const part of (v ?? "").split(",")) {
      const t = part.trim();
      if (t && !out.some((x) => x.toLowerCase() === t.toLowerCase())) out.push(t);
    }
  }
  return out.join(",");
}

/**
 * 按本机给的名字和前缀，从登录环境里把值填进子进程的环境（8.2、9.1）。本机已经给了的变量不覆盖（本机拼的那部分说了算）。
 * NO_PROXY、no_proxy 在要继承的名单里、或本机已经给了时：本机给的、登录环境里的、回环地址三样并起来（9.1"两条路都保证"）。
 * 返回新的环境；只返回名字的列表给调用方记日志（值不出这个函数）。
 */
export function fillInherited(env: Readonly<Record<string, string>>, inherit: InheritEnv | null, login: ReadonlyMap<string, string>): { env: Record<string, string>; filled: string[] } {
  const out: Record<string, string> = { ...env };
  const filled: string[] = [];
  if (inherit === null) return { env: out, filled };
  const names = new Set(inherit.names);
  const wanted = (name: string): boolean => names.has(name) || inherit.prefixes.some((p) => name.startsWith(p));
  for (const [name, value] of login) {
    if (NO_PROXY_NAMES.includes(name as (typeof NO_PROXY_NAMES)[number])) continue;
    if (!wanted(name) || Object.hasOwn(out, name)) continue;
    out[name] = value;
    filled.push(name);
  }
  for (const name of NO_PROXY_NAMES) {
    if (!wanted(name) && !Object.hasOwn(env, name)) continue;
    out[name] = withLoopbackNoProxy(env[name], wanted(name) ? login.get(name) : undefined);
    if (wanted(name) && login.has(name)) filled.push(name);
  }
  return { env: out, filled: filled.sort() };
}
