// SPDX-License-Identifier: GPL-3.0-or-later
// 安装 Claude Agent SDK（m4-spec 5.2）：你在网页上点"安装"后，用 OpenDots 带的 npm 装到
// `<数据目录>/claude-sdk/<SDK 版本>/`。SDK 是 Anthropic 的商业条款，不随仓库、锁文件、安装包分发，只在这里下载。
// 只下载，不调模型；不自动升级（D-53）。
import { randomBytes } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { CLAUDE_SDK_PACKAGES, CLAUDE_TESTED_SDK_VERSION } from "@opendots/adapter-claude";
import type { AgentRuntime } from "@opendots/contracts";

/** 跑 npm 的命令（node 加 npm-cli.js，或者 PATH 里的 npm）。和 runtimes/bindings.ts 的 NpmCommand 一样。 */
export interface ClaudeNpmCommand {
  command: string;
  args: string[];
}

/** 跑一条安装命令（和 runtimes/bindings.ts 的 SpawnInstall 一样）：环境变量由后台拼好（带代理设置，不带密钥）。 */
export type ClaudeSpawnInstall = (
  command: string,
  args: readonly string[],
  opts: { cwd: string; env?: Record<string, string>; timeoutMs?: number; signal?: AbortSignal },
) => Promise<{ code: number | null; stdout: string; stderr: string }>;

export interface ClaudeInstallDeps {
  dataDir: string;
  npm: ClaudeNpmCommand;
  spawnInstall: ClaudeSpawnInstall;
  log: (line: string) => void;
}

export interface ClaudeInstallResult {
  ok: boolean;
  message: string;
  sdkEntry?: string;
}

const SDK_PACKAGE = "@anthropic-ai/claude-agent-sdk";
/** npm 装 SDK（带 371 MB 的 claude）可能很慢。 */
const INSTALL_TIMEOUT_MS = 30 * 60_000;
const VERSION_DIR = /^\d+\.\d+\.\d+/;

/** 正在装的安装位置：同一个位置一次只装一份，第二份直接拒绝。 */
const installing = new Set<string>();

/** 某个版本的 SDK 装在哪。 */
export function claudeSdkPrefix(dataDir: string, version: string = CLAUDE_TESTED_SDK_VERSION): string {
  return path.join(dataDir, "claude-sdk", version);
}

/** 某个版本的 SDK 的入口文件。 */
export function claudeSdkEntry(dataDir: string, version: string = CLAUDE_TESTED_SDK_VERSION): string {
  return path.join(claudeSdkPrefix(dataDir, version), "node_modules", "@anthropic-ai", "claude-agent-sdk", "sdk.mjs");
}

/** 数据目录里已经装好的 SDK 的入口文件：取版本号最大的一份；没装为 null。 */
export function findClaudeSdk(dataDir: string): string | null {
  let versions: string[];
  try {
    versions = fs.readdirSync(path.join(dataDir, "claude-sdk"));
  } catch {
    return null;
  }
  // 只认版本号样子的目录：装到一半的暂存目录（.staging-…）、换下来的旧目录（.old-…）都不算。
  versions = versions.filter((v) => VERSION_DIR.test(v));
  versions.sort((a, b) => b.localeCompare(a, "en", { numeric: true }));
  for (const v of versions) {
    const entry = claudeSdkEntry(dataDir, v);
    if (fs.existsSync(entry)) return entry;
  }
  return null;
}

/** npm 的参数（m4-spec 5.2）。条目用你自己装的 `claude` 时加 `--omit=optional`，省掉 SDK 自带的程序。 */
export function claudeInstallArgs(prefix: string, ownExecutable: boolean): string[] {
  return [
    "install",
    "--prefix",
    prefix,
    ...CLAUDE_SDK_PACKAGES,
    "--ignore-scripts",
    "--no-audit",
    "--no-fund",
    "--fetch-retries",
    "5",
    "--fetch-timeout",
    "600000",
    ...(ownExecutable ? ["--omit=optional"] : []),
  ];
}

function tail(text: string, n = 2000): string {
  const t = text.trim();
  return t.length > n ? `…${t.slice(-n)}` : t;
}

function installedVersion(prefix: string): string | null {
  try {
    const j = JSON.parse(fs.readFileSync(path.join(prefix, "node_modules", "@anthropic-ai", "claude-agent-sdk", "package.json"), "utf8")) as { version?: unknown };
    return typeof j.version === "string" ? j.version : null;
  } catch {
    return null;
  }
}

/** SDK 自带的 `claude` 装上了没有（可选依赖，按平台挑一个）。 */
function hasBundledClaude(prefix: string): boolean {
  const scope = path.join(prefix, "node_modules", "@anthropic-ai");
  let names: string[];
  try {
    names = fs.readdirSync(scope);
  } catch {
    return false;
  }
  const exe = process.platform === "win32" ? "claude.exe" : "claude";
  return names.some((n) => n.startsWith(`${SDK_PACKAGE.slice("@anthropic-ai/".length)}-${process.platform}-`) && fs.existsSync(path.join(scope, n, exe)));
}

/**
 * 装 SDK。失败时把 npm 的输出原文带回去，可以重试。
 * 同一个版本一次只装一份（第二份直接拒绝）；先装进暂存目录，装好、核对过再换到正式位置，
 * 所以装到一半、装失败都不会留下一份看着能用的 SDK。
 */
export async function installClaudeSdk(runtime: AgentRuntime, deps: ClaudeInstallDeps): Promise<ClaudeInstallResult> {
  const prefix = claudeSdkPrefix(deps.dataDir);
  if (installing.has(prefix)) return { ok: false, message: `Claude Agent SDK ${CLAUDE_TESTED_SDK_VERSION} 正在安装，等这次装完再试` };
  installing.add(prefix);
  try {
    sweepLeftovers(prefix, deps.log);
    return await installLocked(runtime, deps, prefix);
  } finally {
    installing.delete(prefix);
  }
}

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * 清掉这个版本上次没装完留下的东西（平台在安装中途没了，finally 没跑）：`.staging-<版本>-…` 暂存目录、
 * `.old-<版本>-…` 换下来的旧目录。在锁里调用：本进程没有别的安装在用它们，平台崩了也就没有别的进程在用。
 * 版本号命名的正式目录不碰。换到一半崩了、正式目录不在而旧目录里有一份完整的 SDK 时，先把它挪回来。
 */
function sweepLeftovers(prefix: string, log: (line: string) => void): void {
  const parent = path.dirname(prefix);
  const version = path.basename(prefix);
  let names: string[];
  try {
    names = fs.readdirSync(parent);
  } catch {
    return;
  }
  const leftover = new RegExp(`^\\.(staging|old)-${escapeRegExp(version)}-[0-9a-f]{8}$`);
  const mine = names.filter((n) => leftover.test(n));
  if (!fs.existsSync(prefix)) {
    const entryRel = path.relative(prefix, claudeSdkEntry(path.dirname(parent), version));
    const back = mine.find((n) => n.startsWith(".old-") && fs.existsSync(path.join(parent, n, entryRel)));
    if (back) {
      try {
        fs.renameSync(path.join(parent, back), prefix);
        mine.splice(mine.indexOf(back), 1);
        log(`上次换到一半没换完：把 ${back} 挪回 ${prefix}`);
      } catch {
        // 挪不回来就照常删掉，下面重装
      }
    }
  }
  for (const n of mine) {
    try {
      fs.rmSync(path.join(parent, n), { recursive: true, force: true });
      log(`清掉上次没装完留下的 ${path.join(parent, n)}`);
    } catch {
      // 删不掉（文件还在用）：留着，findClaudeSdk 不认这种目录
    }
  }
}

async function installLocked(runtime: AgentRuntime, deps: ClaudeInstallDeps, prefix: string): Promise<ClaudeInstallResult> {
  const ownExecutable = Boolean(runtime.claude?.executable);
  const staging = path.join(path.dirname(prefix), `.staging-${path.basename(prefix)}-${randomBytes(4).toString("hex")}`);
  try {
    fs.mkdirSync(staging, { recursive: true });
    // 有自己的 package.json，npm 就不会往上找别的项目。
    fs.writeFileSync(path.join(staging, "package.json"), `${JSON.stringify({ name: "opendots-claude-sdk", private: true }, null, 2)}\n`);
  } catch (e) {
    return { ok: false, message: `建不了安装目录 ${staging}：${e instanceof Error ? e.message : String(e)}` };
  }
  try {
    const args = [...deps.npm.args, ...claudeInstallArgs(staging, ownExecutable)];
    deps.log(`安装 Claude Agent SDK ${CLAUDE_TESTED_SDK_VERSION}（Anthropic 商业条款）到 ${prefix}`);
    deps.log(`$ ${[deps.npm.command, ...args].join(" ")}`);
    let r: { code: number | null; stdout: string; stderr: string };
    try {
      r = await deps.spawnInstall(deps.npm.command, args, { cwd: staging, timeoutMs: INSTALL_TIMEOUT_MS });
    } catch (e) {
      return { ok: false, message: `跑不了 npm：${e instanceof Error ? e.message : String(e)}` };
    }
    for (const line of `${r.stdout}\n${r.stderr}`.split("\n")) if (line.trim()) deps.log(line);
    if (r.code !== 0) {
      const out = tail(r.stderr || r.stdout);
      return {
        ok: false,
        message: `安装 Claude Agent SDK 失败（npm 退出码 ${String(r.code)}）。网络问题可以改代理设置后重试（经代理装包 TLS 握手失败过，直连才成功）。${out ? `\n${out}` : ""}`,
      };
    }
    const stagedEntry = path.join(staging, path.relative(prefix, claudeSdkEntry(deps.dataDir)));
    const version = installedVersion(staging);
    if (!fs.existsSync(stagedEntry) || version !== CLAUDE_TESTED_SDK_VERSION) {
      return { ok: false, message: `npm 说装好了，但找不到 ${SDK_PACKAGE} ${CLAUDE_TESTED_SDK_VERSION} 的入口文件（${stagedEntry}，装上的版本 ${String(version)}）` };
    }
    const bundled = ownExecutable || hasBundledClaude(staging);
    const moved = replaceDir(staging, prefix);
    if (moved) return { ok: false, message: `装好了，但换不到 ${prefix}（可能有 Agent 正在用这个版本，先停掉再重装）：${moved}` };
    const entry = claudeSdkEntry(deps.dataDir);
    if (!bundled) {
      return {
        ok: true,
        sdkEntry: entry,
        message: `已安装 Claude Agent SDK ${CLAUDE_TESTED_SDK_VERSION}，但 SDK 自带的 claude 程序没有装上（这个平台没有，或者 npm 跳过了可选依赖）；检测时会在 PATH 里找 claude${process.platform === "win32" ? "（Windows 上只认 claude.exe，npm 装的 claude.cmd 起不了，那样要在条目里填 claude.exe 的路径）" : ""}`,
      };
    }
    return { ok: true, sdkEntry: entry, message: `已安装 Claude Agent SDK ${CLAUDE_TESTED_SDK_VERSION}` };
  } finally {
    try {
      fs.rmSync(staging, { recursive: true, force: true });
    } catch {
      // 删不掉的暂存目录留着，findClaudeSdk 不认 .staging-… 目录
    }
  }
}

/** 把暂存目录换到正式位置；原来有一份就先挪开、换好再删。出错时返回原因。 */
function replaceDir(staging: string, prefix: string): string | null {
  const old = fs.existsSync(prefix) ? path.join(path.dirname(prefix), `.old-${path.basename(prefix)}-${randomBytes(4).toString("hex")}`) : null;
  try {
    if (old) fs.renameSync(prefix, old);
  } catch (e) {
    return e instanceof Error ? e.message : String(e);
  }
  try {
    fs.renameSync(staging, prefix);
  } catch (e) {
    if (old) {
      try {
        fs.renameSync(old, prefix);
      } catch {
        // 挪不回去：旧的那份留在 .old-… 里
      }
    }
    return e instanceof Error ? e.message : String(e);
  }
  if (old) {
    try {
      fs.rmSync(old, { recursive: true, force: true });
    } catch {
      // 删不掉（文件还在用）：留着，findClaudeSdk 不认 .old-… 目录
    }
  }
  return null;
}
