// SPDX-License-Identifier: GPL-3.0-or-later
// 按给子进程的 PATH 找到命令的绝对路径。不在当前目录里找（安全起见）。
import { accessSync, constants, statSync } from "node:fs";
import * as nodePath from "node:path";

export interface ResolveFs {
  /** 是普通文件，并且（POSIX 上）可执行。 */
  isExecutable(path: string): boolean;
}

export const realResolveFs: ResolveFs = {
  isExecutable(p) {
    try {
      if (!statSync(p).isFile()) return false;
      if (process.platform !== "win32") accessSync(p, constants.X_OK);
      return true;
    } catch {
      return false;
    }
  },
};

export class CommandNotFoundError extends Error {
  readonly command: string;
  constructor(command: string, message?: string) {
    super(message ?? `找不到命令：${command}`);
    this.name = "CommandNotFoundError";
    this.command = command;
  }
}

/** 不区分大小写地取环境变量（Windows 的变量名不区分大小写）。 */
export function envGet(env: Record<string, string>, name: string, caseInsensitive: boolean): string | undefined {
  if (!caseInsensitive) return env[name];
  const lower = name.toLowerCase();
  for (const [k, v] of Object.entries(env)) if (k.toLowerCase() === lower) return v;
  return undefined;
}

/**
 * 找到命令的绝对路径。PATH 先取 env 里的，没有时退回平台自己的 PATH（只用来找，不传给子进程）。
 * Windows 上不支持 .bat / .cmd：CreateProcess 会经 cmd.exe 再解析一遍参数，引号规则对不上。
 */
export function resolveCommand(
  command: string,
  opts: { env: Record<string, string>; cwd: string; platform: NodeJS.Platform; fs?: ResolveFs; fallbackPath?: string },
): string {
  const fs = opts.fs ?? realResolveFs;
  const win = opts.platform === "win32";
  const path = win ? nodePath.win32 : nodePath.posix;
  const pathVar = envGet(opts.env, "PATH", win) ?? opts.fallbackPath ?? "";
  const exts = win
    ? (envGet(opts.env, "PATHEXT", true) ?? ".COM;.EXE;.BAT;.CMD")
        .split(";")
        .map((e) => e.trim().toLowerCase())
        .filter((e) => e.startsWith("."))
    : [""];

  const check = (base: string): string | null => {
    if (win) {
      const ext = path.extname(base).toLowerCase();
      // 已确定的 .exe 不需要 PATHEXT 补全，即使启动环境漏掉了 .EXE。
      const candidates = ext === ".exe" || (ext && exts.includes(ext)) ? [base] : exts.map((e) => base + e);
      for (const c of candidates) {
        if (!fs.isExecutable(c)) continue;
        const ce = path.extname(c).toLowerCase();
        if (ce === ".bat" || ce === ".cmd") {
          throw new CommandNotFoundError(command, `不支持直接启动批处理文件：${c}（请指向 .exe）`);
        }
        return c;
      }
      return null;
    }
    return fs.isExecutable(base) ? base : null;
  };

  const hasSep = win ? /[\\/]/.test(command) : command.includes("/");
  if (hasSep || path.isAbsolute(command)) {
    const found = check(path.resolve(opts.cwd, command));
    if (found) return found;
    throw new CommandNotFoundError(command);
  }
  for (const dir of pathVar.split(win ? ";" : ":")) {
    if (!dir || !path.isAbsolute(dir)) continue;
    const found = check(path.join(dir, command));
    if (found) return found;
  }
  throw new CommandNotFoundError(command);
}
