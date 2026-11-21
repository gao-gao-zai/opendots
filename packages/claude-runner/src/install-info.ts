// SPDX-License-Identifier: MIT
// SDK 和 `claude` 程序的定位、版本（m4-spec 5.4 的 initialize、7.2）。只用 Node 内置模块。
import { execFile } from "node:child_process";
import fs from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";

const SDK_PACKAGE = "@anthropic-ai/claude-agent-sdk";

/** 从 SDK 入口文件往上找它的 package.json，读版本。 */
export function readSdkVersion(sdkPath: string): string | null {
  let dir = path.dirname(path.resolve(sdkPath));
  for (let i = 0; i < 6; i++) {
    const pj = path.join(dir, "package.json");
    try {
      const j = JSON.parse(fs.readFileSync(pj, "utf8")) as { name?: unknown; version?: unknown };
      if (j.name === SDK_PACKAGE && typeof j.version === "string") return j.version;
    } catch {
      // 没有或者读不了，接着往上找
    }
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return null;
}

function isExecutable(p: string): boolean {
  try {
    fs.accessSync(p, fs.constants.X_OK);
    return fs.statSync(p).isFile();
  } catch {
    return false;
  }
}

/**
 * 取一个环境变量。Windows 上变量名不分大小写（系统里 PATH 叫 `Path`；process.env 自己不分，拷成普通对象以后就分了），
 * 先认名字一模一样的，再认大小写不同的；别的系统上照原样。
 */
export function envValue(env: Readonly<Record<string, string | undefined>>, name: string, platform: string = process.platform): string | undefined {
  const exact = env[name];
  if (exact !== undefined || platform !== "win32") return exact;
  const upper = name.toUpperCase();
  const key = Object.keys(env).find((k) => k.toUpperCase() === upper);
  return key === undefined ? undefined : env[key];
}

/** PATH 的各个目录（Windows 用分号，别的系统用冒号），空的去掉。 */
function pathDirs(pathVar: string | undefined, platform: string): string[] {
  if (!pathVar) return [];
  return pathVar.split(platform === "win32" ? ";" : ":").filter((d) => d !== "");
}

/**
 * 在 PATH 里找一个程序。Windows 上只认 `.exe`：npm 装出来的 `.cmd`、`.bat` 不带 shell 起不了
 * （Node 20.12.2 起直接报 EINVAL），没有扩展名的文件也起不了。
 */
export function findOnPath(name: string, pathVar: string | undefined, platform: string = process.platform): string | null {
  const ext = platform === "win32" ? ".exe" : "";
  for (const dir of pathDirs(pathVar, platform)) {
    const full = path.join(dir, name + ext);
    if (isExecutable(full)) return full;
  }
  return null;
}

/** Windows 上 PATH 里第一个 `<name>.cmd` 或 `<name>.bat`（npm 全局安装生成的那种）；别的系统上总是 null。 */
export function findWindowsShim(name: string, pathVar: string | undefined, platform: string = process.platform): string | null {
  if (platform !== "win32") return null;
  for (const dir of pathDirs(pathVar, platform)) {
    for (const ext of [".cmd", ".bat"]) {
      const full = path.join(dir, name + ext);
      if (isExecutable(full)) return full;
    }
  }
  return null;
}

/** 只找到 npm 装的 `claude.cmd` 时的说明（和 Codex 的 codex.cmd 一样处理）。 */
export function claudeShimMessage(shim: string): string {
  return `SDK 自带的 claude 没有装上，PATH 里只有 npm 装的 ${shim}，它不能直接起：请在条目里填 claude.exe 的路径，或者重新安装 Claude Agent SDK`;
}

/** SDK 自带的 `claude`（可选依赖 `@anthropic-ai/claude-agent-sdk-<平台>-<架构>`），照 SDK 自己找的顺序。 */
export function bundledClaude(sdkPath: string, platform: string = process.platform, arch: string = process.arch): string | null {
  let req: NodeRequire;
  try {
    req = createRequire(path.resolve(sdkPath));
  } catch {
    return null;
  }
  const exe = platform === "win32" ? ".exe" : "";
  const names =
    platform === "linux" ? [`${SDK_PACKAGE}-linux-${arch}`, `${SDK_PACKAGE}-linux-${arch}-musl`] : [`${SDK_PACKAGE}-${platform}-${arch}`];
  for (const n of names) {
    try {
      const p = req.resolve(`${n}/claude${exe}`);
      if (fs.existsSync(p)) return p;
    } catch {
      // 没装这个变体
    }
  }
  return null;
}

/**
 * 用哪个 `claude`：条目指定的；没指定时用 SDK 自带的（默认安装会带上），再没有就在 PATH 里找（m4-spec 2.2）。
 */
export function resolveClaudeExecutable(
  sdkPath: string,
  executable: string | null,
  pathVar: string | undefined,
  platform: string = process.platform,
): string | null {
  if (executable) return executable;
  return bundledClaude(sdkPath, platform) ?? findOnPath("claude", pathVar, platform);
}

/** `<claude> --version` 的版本号，比如 "2.1.326 (Claude Code)" → "2.1.326"。 */
export function parseCliVersion(out: string): string | null {
  const m = /(\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?)/.exec(out);
  return m ? m[1]! : null;
}

/** 跑 `<claude> --version`，环境变量只给 PATH、HOME、LANG、TMPDIR（Windows 上变量名不分大小写地取）。不调模型。 */
export function cliVersion(exe: string, env: Record<string, string>, timeoutMs = 20_000, platform: string = process.platform): Promise<string | null> {
  const small: Record<string, string> = {};
  for (const k of ["PATH", "HOME", "LANG", "TMPDIR"]) {
    const v = envValue(env, k, platform);
    if (v) small[k] = v;
  }
  small.DISABLE_AUTOUPDATER = "1";
  return new Promise((resolve) => {
    execFile(exe, ["--version"], { env: small, timeout: timeoutMs, windowsHide: true }, (err, stdout) => {
      if (err) return resolve(null);
      resolve(parseCliVersion(String(stdout)));
    });
  });
}
