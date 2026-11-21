// SPDX-License-Identifier: GPL-3.0-or-later
// 构建脚本起外部命令（pnpm、tsdown、git、unzip、tar、zip、mcs、monodis、wine）的小工具。
// 构建脚本不是产品，不经进程管理器；只在构建机上跑。
import { spawn } from "node:child_process";

export interface RunOptions {
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  /** 写进子进程 stdin 的内容；不给就关掉 stdin。 */
  input?: string;
  /** true：子进程的输出直接打到终端（长的步骤看进度用），结果里的 stdout、stderr 为空。 */
  inherit?: boolean;
  /** 退出码不是 0 时也不抛错。 */
  allowFail?: boolean;
}

export interface RunResult {
  code: number | null;
  signal: NodeJS.Signals | null;
  stdout: string;
  stderr: string;
}

/** 起一个命令等它结束。默认退出码不是 0 就抛错（错误信息带命令和 stderr 的末尾）。 */
export function run(cmd: string, args: readonly string[], opts: RunOptions = {}): Promise<RunResult> {
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, {
      cwd: opts.cwd,
      env: opts.env ?? process.env,
      stdio: [opts.input === undefined ? "ignore" : "pipe", opts.inherit ? "inherit" : "pipe", opts.inherit ? "inherit" : "pipe"],
      windowsHide: true,
    });
    let stdout = "";
    let stderr = "";
    child.stdout?.setEncoding("utf8").on("data", (d: string) => (stdout += d));
    child.stderr?.setEncoding("utf8").on("data", (d: string) => (stderr += d));
    if (opts.input !== undefined) child.stdin?.end(opts.input);
    child.once("error", reject);
    child.once("close", (code, signal) => {
      const result = { code, signal, stdout, stderr };
      if ((code !== 0 || signal !== null) && !opts.allowFail) {
        const tail = (stderr || stdout).trim().split("\n").slice(-15).join("\n");
        reject(new Error(`命令失败（退出码 ${code ?? signal}）：${cmd} ${args.join(" ")}${tail ? `\n${tail}` : ""}`));
        return;
      }
      resolve(result);
    });
  });
}

/** mono、wine 的环境文件的默认位置（build.ts、check-windows.ts 的 --toolchain-env；也可用 OPENDOTS_TOOLCHAIN_ENV）。 */
export const DEFAULT_TOOLCHAIN_ENV = "/opt/opendots-build/scripts/env.sh";

/** --toolchain-env 不给时用哪个：OPENDOTS_TOOLCHAIN_ENV，否则默认位置。 */
export function defaultToolchainEnv(env: NodeJS.ProcessEnv = process.env): string {
  return env.OPENDOTS_TOOLCHAIN_ENV ?? DEFAULT_TOOLCHAIN_ENV;
}

/**
 * 在工具链环境里跑（mono、wine 一律先 source 工具目录的 env.sh：HOME、XDG_*、WINEPREFIX 都指到工具目录，
 * 不碰真的主目录）。extraEnv 在 source 之后再 export，用来换 WINEPREFIX 这类；unset 里的在 source 之后去掉。
 */
export function runInToolchain(
  envSh: string,
  cmd: string,
  args: readonly string[],
  opts: RunOptions & { extraEnv?: Record<string, string>; unset?: readonly string[] } = {},
): Promise<RunResult> {
  return run("bash", ["-c", toolchainScript(envSh, opts.extraEnv ?? {}, opts.unset ?? []), "bash", cmd, ...args], opts);
}

/** runInToolchain 的 bash -c 脚本：source env.sh，export extraEnv，unset 那几个，再 exec "$@"。 */
export function toolchainScript(envSh: string, extraEnv: Record<string, string>, unset: readonly string[]): string {
  const name = (k: string): string => {
    if (!/^[A-Z_][A-Z0-9_]*$/.test(k)) throw new Error(`环境变量名不对：${k}`);
    return k;
  };
  const exports = Object.entries(extraEnv)
    .map(([k, v]) => `export ${name(k)}=${shellQuote(v)}; `)
    .join("");
  const unsets = unset.map((k) => `unset ${name(k)}; `).join("");
  return `. ${shellQuote(envSh)} && ${exports}${unsets}exec "$@"`;
}

/** 单引号转义，给 bash -c 拼脚本用。 */
export function shellQuote(s: string): string {
  return `'${s.replaceAll("'", `'\\''`)}'`;
}
