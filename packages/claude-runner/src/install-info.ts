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

/** 在 PATH 里找一个程序。 */
export function findOnPath(name: string, pathVar: string | undefined): string | null {
  if (!pathVar) return null;
  const exts = process.platform === "win32" ? [".exe", ".cmd", ""] : [""];
  for (const dir of pathVar.split(path.delimiter)) {
    if (!dir) continue;
    for (const ext of exts) {
      const full = path.join(dir, name + ext);
      if (isExecutable(full)) return full;
    }
  }
  return null;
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
export function resolveClaudeExecutable(sdkPath: string, executable: string | null, pathVar: string | undefined): string | null {
  if (executable) return executable;
  return bundledClaude(sdkPath) ?? findOnPath("claude", pathVar);
}

/** `<claude> --version` 的版本号，比如 "2.1.326 (Claude Code)" → "2.1.326"。 */
export function parseCliVersion(out: string): string | null {
  const m = /(\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?)/.exec(out);
  return m ? m[1]! : null;
}

/** 跑 `<claude> --version`，环境变量只给 PATH、HOME、LANG。不调模型。 */
export function cliVersion(exe: string, env: Record<string, string>, timeoutMs = 20_000): Promise<string | null> {
  const small: Record<string, string> = {};
  for (const k of ["PATH", "HOME", "LANG", "TMPDIR", "DISABLE_AUTOUPDATER"]) if (env[k]) small[k] = env[k]!;
  small.DISABLE_AUTOUPDATER = "1";
  return new Promise((resolve) => {
    execFile(exe, ["--version"], { env: small, timeout: timeoutMs, windowsHide: true }, (err, stdout) => {
      if (err) return resolve(null);
      resolve(parseCliVersion(String(stdout)));
    });
  });
}
