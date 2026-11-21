// SPDX-License-Identifier: GPL-3.0-or-later
// 构建脚本起外部命令（pnpm、tsdown、git、unzip、tar、zip、mcs、monodis、wine）的小工具。
// 构建脚本不是产品，不经进程管理器；只在构建机上跑。
import { spawn, spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { resolve } from "node:path";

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

/**
 * mono、wine 的环境文件（build.ts、check-windows.ts 的 --toolchain-env）不给时看的环境变量。没有默认位置：
 * 两个都没给、又要用到工具链时报错（toolchainEnvProblem）。
 */
export const TOOLCHAIN_ENV_VAR = "OPENDOTS_TOOLCHAIN_ENV";
/** 环境文件的样例（仓库里的路径），报错时指给你看。 */
export const TOOLCHAIN_ENV_EXAMPLE = "scripts/package/windows/toolchain-env.example.sh";
/** 在 Linux 上出 Windows 包要准备什么（仓库里的路径）。 */
export const TOOLCHAIN_README = "scripts/package/windows/README.md";

/** --toolchain-env 不给时用哪个：环境变量 OPENDOTS_TOOLCHAIN_ENV（空的算没设，相对路径按当前目录算），没设为 null。 */
export function toolchainEnvFromEnv(env: NodeJS.ProcessEnv = process.env): string | null {
  const v = env[TOOLCHAIN_ENV_VAR];
  return v === undefined || v === "" ? null : resolve(v);
}

/**
 * 要用到工具链时先查一下（why 说拿它做什么，放在报错开头）：没给，或者给的文件不在，返回报错的话；能用时返回 null。
 */
export function toolchainEnvProblem(envSh: string | null, why: string): string | null {
  if (envSh === null) {
    return `${why}要 mono、wine 的环境文件：用 --toolchain-env <文件> 或环境变量 ${TOOLCHAIN_ENV_VAR} 指定，没有默认位置。照 ${TOOLCHAIN_ENV_EXAMPLE} 写一份（要装什么见 ${TOOLCHAIN_README}）`;
  }
  if (!existsSync(envSh)) return `找不到 mono、wine 的环境文件 ${envSh}（--toolchain-env 或 ${TOOLCHAIN_ENV_VAR} 给的；样例在 ${TOOLCHAIN_ENV_EXAMPLE}）`;
  return null;
}

/** 同 toolchainEnvProblem，有问题时抛错，能用时返回这个文件。 */
export function requireToolchainEnv(envSh: string | null, why: string): string {
  const problem = toolchainEnvProblem(envSh, why);
  if (problem !== null) throw new Error(problem);
  return envSh as string;
}

/**
 * 环境文件里设的 WINEPREFIX：在子进程里 source（env.sh 自己的输出丢掉），不改这个进程的环境。没设、source 失败时为 null。
 * baseEnv 是 source 之前的环境，默认这个进程的（和 runInToolchain 一样）。
 */
export function toolchainWinePrefix(envSh: string, baseEnv: NodeJS.ProcessEnv = process.env): string | null {
  const r = spawnSync("bash", ["-c", `. ${shellQuote(envSh)} >/dev/null 2>&1 && printf %s "\${WINEPREFIX-}"`], { env: baseEnv, encoding: "utf8" });
  const p = r.status === 0 ? r.stdout.trim() : "";
  return p === "" ? null : p;
}

/**
 * 在工具链环境里跑（mono、wine 一律先 source --toolchain-env 给的环境文件：HOME、XDG_*、WINEPREFIX 都指到工具目录，
 * 不碰真的主目录；样例见 TOOLCHAIN_ENV_EXAMPLE）。extraEnv 在 source 之后再 export，用来换 WINEPREFIX 这类；
 * unset 里的在 source 之后去掉。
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
