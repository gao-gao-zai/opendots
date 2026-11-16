// SPDX-License-Identifier: GPL-3.0-or-later
// settings.update 对 settings.info.allowedDirs 的核对（m2-spec 4.6，HttpAppDeps.checkSettingsPatch）：
// 拒绝等于或包含文件系统根、主目录、数据目录、主密钥所在目录的项，也拒绝落在数据目录、主密钥目录里面的项。
// 先做纯字符串检查（Windows 不区分大小写，拒绝 UNC 和设备路径：realpath 遇到 UNC 会先发起 SMB 连接），
// 过了再按 realpath 查一遍（符号链接指过去的也挡住；受保护的目录本身是符号链接时，按它指向的位置也查一遍）。
import { realpathSync } from "node:fs";
import { posix, win32 } from "node:path";

export interface SettingsCheckEnv {
  dataDir: string;
  home: string;
  masterKeyFile: string;
  platform: NodeJS.Platform;
  /** 默认 fs.realpathSync.native；路径不存在返回 null。 */
  realpath?: (p: string) => string | null;
}

function defaultRealpath(p: string): string | null {
  try {
    return realpathSync.native(p);
  } catch {
    return null;
  }
}

/** 返回拒绝的原因，或者 null（没带 allowedDirs 的补丁一律放行）。 */
export function checkInfoSettingsPatch(patch: unknown, env: SettingsCheckEnv): string | null {
  if (patch === null || typeof patch !== "object") return null;
  const info = (patch as { info?: unknown }).info;
  if (info === null || typeof info !== "object") return null;
  if (!("allowedDirs" in info)) return null;
  const dirs = (info as { allowedDirs?: unknown }).allowedDirs;
  if (!Array.isArray(dirs)) return "settings.info.allowedDirs 必须是目录列表";
  for (const d of dirs) {
    const why = checkAllowedDir(d, env);
    if (why) return `允许读取的目录 ${typeof d === "string" ? d : JSON.stringify(d)} 不行：${why}`;
  }
  return null;
}

export function checkAllowedDir(d: unknown, env: SettingsCheckEnv): string | null {
  if (typeof d !== "string" || d.trim() === "") return "不是路径";
  const win = env.platform === "win32";
  // macOS 的默认文件系统（APFS）也不区分大小写：/Users/Bob 和 /users/bob 是同一个目录。按不区分比较只会多拒绝，不会漏。
  const fold = win || env.platform === "darwin";
  const P = win ? win32 : posix;
  if (d.includes("\0")) return "路径里有空字符";
  if (win && (/^[\\/]{2}/.test(d) || /^[a-z]:[^\\/]/i.test(d))) return "不能用 UNC 路径、设备路径或盘符相对路径";
  if (!P.isAbsolute(d)) return "必须是绝对路径";
  const key = (p: string) => {
    let s = P.resolve(p);
    if (s.length > P.parse(s).root.length) s = s.replace(/[\\/]+$/, "");
    return fold ? s.toLowerCase() : s;
  };
  const inside = (child: string, parent: string) => {
    if (child === parent) return true;
    const sep = win ? "\\" : "/";
    return child.startsWith(parent.endsWith(sep) ? parent : `${parent}${sep}`);
  };
  const realOf = (p: string): string | null => {
    const r = (env.realpath ?? defaultRealpath)(P.resolve(p));
    return r && !(win && /^[\\/]{2}/.test(r)) ? r : null;
  };
  // 受保护的目录也按 realpath 各算一份：主目录、数据目录本身是符号链接时（/home/bob → /data/bob），
  // 填 /data 也要挡住
  const protectedDirs: [string, string][] = [];
  for (const [dir, what] of [
    [env.home, "主目录"],
    [env.dataDir, "数据目录"],
    [P.dirname(env.masterKeyFile), "主密钥所在目录"],
  ] as const) {
    protectedDirs.push([key(dir), what]);
    const r = realOf(dir);
    if (r && key(r) !== key(dir)) protectedDirs.push([key(r), what]);
  }
  const candidates = [key(d)];
  const real = realOf(d);
  if (real) candidates.push(key(real));
  for (const c of candidates) {
    if (c === key(P.parse(c).root)) return "不能是文件系统的根目录";
    for (const [p, what] of protectedDirs) {
      if (inside(p, c)) return c === p ? `不能是${what}` : `不能包含${what}`;
      if (what !== "主目录" && inside(c, p)) return `不能在${what}里面`;
    }
  }
  return null;
}
