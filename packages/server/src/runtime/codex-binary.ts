// SPDX-License-Identifier: GPL-3.0-or-later
// 本机 Windows 的 Codex 入口。一次探测只选一份程序，不改用户的设置或其他进程的 PATH。
import { realpathSync, statSync } from "node:fs";
import { win32 } from "node:path";

type Source = "configured" | "path" | "standalone" | "npm" | "desktop" | "unresolved";
type Selection = { binary: string; source: Source };
type Env = Readonly<Record<string, string | undefined>>;

function localPath(value: string): boolean {
  // 不把相对路径、当前驱动器根目录、UNC 或设备名作为自动搜索位置。
  return /^[a-z]:[\\/]/iu.test(value) && !/["%\r\n]/u.test(value) && !value.includes("\0");
}

function nativeFile(candidate: string): string | null {
  try {
    if (!statSync(candidate, { throwIfNoEntry: false })?.isFile()) return null;
    // 官方独立版的 bin 和 current 都可能是目录联接。固定本轮实际版本，重新检测时再跟随更新。
    const target = realpathSync.native(candidate);
    return localPath(target) && win32.extname(target).toLowerCase() === ".exe" ? target : null;
  } catch {
    return null;
  }
}

function discover(env: Env, file: (path: string) => string | null): Selection {
  const vars = new Map<string, string>();
  for (const key of Object.keys(env)) {
    const name = key.toUpperCase();
    if (["PATH", "LOCALAPPDATA", "USERPROFILE", "APPDATA", "PROGRAMFILES", "PROGRAMW6432", "OPENDOTS_CODEX_DESKTOP_EXE"].includes(name)) {
      vars.set(name, env[key] ?? "");
    }
  }
  const seen = new Set<string>();
  const check = (candidate: string, source: Source): Selection | null => {
    if (!localPath(candidate)) return null;
    const key = win32.normalize(candidate).toLowerCase();
    if (seen.has(key)) return null;
    seen.add(key);
    const binary = file(candidate);
    return binary ? { binary, source } : null;
  };
  const npm = new Set<string>();
  for (const raw of (vars.get("PATH") ?? "").split(";")) {
    const dir = raw.trim().replace(/^"([^"]+)"$/u, "$1")
      .replace(/%(LOCALAPPDATA|USERPROFILE|APPDATA|PROGRAMFILES|PROGRAMW6432)%/giu,
        (match, key: string) => vars.get(key.toUpperCase()) || match);
    if (!localPath(dir)) continue;
    const found = check(win32.join(dir, "codex.exe"), "path");
    if (found) return found;
    if (win32.basename(dir).toLowerCase() === "npm") npm.add(dir);
  }
  const home = vars.get("USERPROFILE");
  const local = vars.get("LOCALAPPDATA") || (home && win32.join(home, "AppData", "Local"));
  if (local) {
    const installed = check(win32.join(local, "Programs", "OpenAI", "Codex", "bin", "codex.exe"), "standalone");
    if (installed) return installed;
  }
  if (home) {
    const current = check(win32.join(home, ".codex", "packages", "standalone", "current", "bin", "codex.exe"), "standalone");
    if (current) return current;
  }
  // npm 全局安装使用批处理入口。只找包内已知的原生二进制，不运行或解析脚本。
  const roaming = vars.get("APPDATA");
  if (roaming && localPath(roaming)) npm.add(win32.join(roaming, "npm"));
  const arch = process.arch === "arm64" ? "arm64" : "x64";
  const triple = arch === "arm64" ? "aarch64-pc-windows-msvc" : "x86_64-pc-windows-msvc";
  for (const prefix of npm) {
    const scope = win32.join(prefix, "node_modules", "@openai");
    const root = win32.join(scope, "codex");
    const pkg = "codex-win32-" + arch;
    for (const dir of [win32.join(root, "node_modules", "@openai", pkg), win32.join(scope, pkg), root]) {
      for (const folder of ["bin", "codex"]) {
        const found = check(win32.join(dir, "vendor", triple, folder, "codex.exe"), "npm");
        if (found) return found;
      }
    }
  }
  // 只看托盘从当前用户注册的应用包取得的入口，不遍历 WindowsApps 或按缓存目录名猜版本。
  const desktop = vars.get("OPENDOTS_CODEX_DESKTOP_EXE");
  if (desktop && /[\\/]OpenAI\.Codex_[\d.]+_(?:x64|arm64|x86|neutral)__2p2nqsd0c76g0[\\/]app[\\/]resources[\\/]codex\.exe$/iu.test(desktop)) {
    const bundled = check(desktop, "desktop");
    if (bundled) return bundled;
  }
  return { binary: "codex", source: "unresolved" };
}

export function createLocalCodexBinary(
  platform: NodeJS.Platform,
  env: Env,
  configured: () => string | null,
  file: (path: string) => string | null = nativeFile,
) {
  let automatic: Selection | undefined;
  const current = (): Selection => {
    const binary = configured();
    if (binary !== null) return { binary, source: "configured" };
    if (platform !== "win32") return { binary: "codex", source: "path" };
    return automatic ??= discover(env, file);
  };
  return {
    binary: () => current().binary,
    refresh() {
      automatic = undefined;
      return current().source;
    },
  };
}
