// SPDX-License-Identifier: GPL-3.0-or-later
// 打包后怎么找资源（m6-spec 4.1）：集中回答"这些东西在哪"，原来按 import.meta.url 拼路径的地方改成问它。
// 打成单文件后，每个模块的 import.meta.url 都是 server.mjs，原来的相对路径就错了。
//
// - 判断是不是打包版：server.mjs 旁边有 build.json（app/build.json）。不看环境变量，免得开发时误判。
// - 打包版缺了任何一项就拒绝启动：resolveLayout 抛 InstallIncompleteError（"安装不完整：缺 <文件>，请重新安装"），
//   控制通道按 err.name 认它、发 fatal install_incomplete，退出码 1（第 4.5 节）。开发版照旧：没构建网页时 main.ts 打印提示。
// - 不在模块顶层算：layout() 第一次被调用时才看文件系统（main.ts 的 main() 里、createOpenDots 里），
//   缺文件时的错误是普通的异常，不是 import 失败。
//
// 用到它的地方：main.ts 的网页目录；db/migrate.ts 的迁移目录；info/runner.ts 的 worker；app.ts 传给 Claude 驱动、
// Claude 大脑的 runner 入口，传给进程管理器的 odjob.exe，cli/shim-location.ts 的 opendots-mcp，GET /system 的 install；
// 里程碑 7：app.ts 传到 SSH 服务器上的助手单文件 remote-helper.mjs（m7-spec 3.5）。
import { readdirSync, readFileSync, statSync } from "node:fs";
import { posix, win32 } from "node:path";
import { fileURLToPath } from "node:url";
import type { InstallChannel, InstallInfo } from "@opendots/contracts";

/** 打包时构建脚本写在 server.mjs 旁边的 build.json（m6-spec 2.1、3.4）。 */
export interface BuildInfo {
  version: string;
  commit: string;
  builtAt: string;
  /** 附带的 Node 的版本。 */
  node: string;
  platform: string;
  arch: string;
  channel: Exclude<InstallChannel, "dev">;
}

/** 资源的位置（m6-spec 4.1 的表）。路径都是绝对路径。 */
export interface Layout {
  /** 是不是打包版（server.mjs 旁边有 build.json）。 */
  packaged: boolean;
  /** 网页的静态文件。开发时是 packages/web/dist（可能还没构建）。 */
  webDir: string;
  /** 迁移的 SQL 文件所在的目录。 */
  migrationsDir: string;
  /** 信息搜集的 worker 入口（new Worker(它, { execArgv: [] })）。 */
  infoWorker: string;
  /** Claude 独立进程的入口（node <它> --sdk <SDK 入口>）。 */
  claudeRunnerEntry: string;
  /** 给你终端里的 Claude、Codex 用的小程序 opendots-mcp。 */
  mcpShim: string;
  /**
   * 传到 SSH 服务器上的助手单文件（m7-spec 3.5"传过去的东西"）。打包版是 app/remote-helper.mjs；开发版是
   * `pnpm -F @opendots/remote-helper build` 打出的 packages/remote-helper/dist/remote-helper.mjs（还没打时文件可以不在）。
   */
  remoteHelper: string;
  /** 内置轻量助手的私有工具宿主。 */
  builtinToolHost: string;
  /** 内置 Agent 的 Windows 沙箱启动器；开发版和其他系统为 null。 */
  builtinSandboxExe: string | null;
  /** Windows MXC 的独立可信 broker；其他系统为 null。 */
  builtinSandboxBroker: string | null;
  /** 独立 SDK v1 入口，开发时从仓库 node_modules 解析。 */
  builtinSandboxSdk: string | null;
  /** 覆盖 SDK 全部 JS、DLL 与原生 addon 的 SHA-256 清单。 */
  builtinSandboxSdkManifest: string | null;
  /** 预编译的 odjob.exe；没有（开发版，照旧在数据目录里现编；Linux 压缩包没有它）为 null。 */
  odjobExe: string | null;
  /** 跑服务的 Node（process.execPath）。 */
  nodeExe: string;
  /** 安装目录（打包版是 app 的上一层）；开发版为 null。 */
  installDir: string | null;
  /** 打包版的 app 目录（server.mjs 所在的目录）；开发版为 null。 */
  appDir: string | null;
  channel: InstallChannel;
  /** build.json 的内容；开发版为 null。 */
  build: BuildInfo | null;
}

/** 看文件系统的几个函数（测试里换成假的，模拟 Windows 的路径）。 */
export interface LayoutFs {
  isFile(path: string): boolean;
  isDir(path: string): boolean;
  readText(path: string): string;
  list(dir: string): string[];
}

export interface LayoutInput {
  /** 这个模块所在的目录（测试注入）。默认是 import.meta.url 所在的目录：开发时是 server/src/runtime，打包后是 app。 */
  moduleDir?: string;
  /**
   * 这个模块的文件（测试注入），默认是 import.meta.url。是 layout.ts 源码就是开发版；不是（打包后是 app/server.mjs 这类打包好的文件）
   * 却没有 build.json，当作安装不完整（审查 E1），不悄悄按开发版去找 packages/web/dist 这些不存在的路径。
   */
  moduleFile?: string;
  /** 默认 process.execPath。 */
  execPath?: string;
  /** 按哪个系统拼路径、要不要 odjob.exe。默认 process.platform。 */
  platform?: NodeJS.Platform;
  fs?: LayoutFs;
}

/**
 * 打包版缺了文件（m6-spec 4.1）。控制通道（C 块）按 name 认它、发 fatal install_incomplete，所以 name 不能改。
 * missing 是相对安装目录的路径（按系统的分隔符），比如 app/web、odjob.exe。
 */
export class InstallIncompleteError extends Error {
  readonly missing: string;
  constructor(missing: string) {
    super(`安装不完整：缺 ${missing}，请重新安装`);
    this.name = "InstallIncompleteError";
    this.missing = missing;
  }
}

const realFs: LayoutFs = {
  isFile: (p) => {
    try {
      return statSync(p).isFile();
    } catch {
      return false;
    }
  },
  isDir: (p) => {
    try {
      return statSync(p).isDirectory();
    } catch {
      return false;
    }
  },
  readText: (p) => readFileSync(p, "utf8"),
  list: (p) => readdirSync(p),
};

/** 安装后的文件名（m6-spec 2.1）；默认在 app 目录，例外单独标明。 */
export const PACKAGED_FILES = {
  build: "build.json",
  web: "web",
  migrations: "migrations",
  infoWorker: "info-worker.mjs",
  claudeRunner: "claude-runner.mjs",
  mcpShim: "opendots-mcp.mjs",
  /** 传到 SSH 服务器上的助手（m7-spec 3.5）。助手是 JS、在 Linux 服务器上跑，Windows 包里也带。 */
  remoteHelper: "remote-helper.mjs",
  builtinToolHost: "builtin-toolhost.mjs",
  /** 在安装目录里，不在 app 里。 */
  builtinSandbox: "od-sandbox.exe",
  builtinSandboxBroker: "windows-mxc-broker.mjs",
  builtinSandboxSdk: "windows-mxc-sdk/node_modules/@microsoft/mxc-sdk/dist/v1/index.js",
  builtinSandboxSdkManifest: "windows-mxc-sdk/manifest.json",
  /** 在安装目录里，不在 app 里。 */
  odjob: "odjob.exe",
} as const;

const CHANNELS: readonly BuildInfo["channel"][] = ["installer", "zip", "tar"];

/** 开发时这个模块就是这个文件（直接跑源码）；打包后它被打进 app/server.mjs 这类文件里。 */
const DEV_MODULE_FILE = "layout.ts";

/** 按这个模块的位置算出资源的位置。打包版缺了任何一项抛 InstallIncompleteError。 */
export function resolveLayout(input: LayoutInput = {}): Layout {
  const platform = input.platform ?? process.platform;
  const fs = input.fs ?? realFs;
  const p = posixOrNative(platform);
  const moduleFile = input.moduleFile ?? fileURLToPath(import.meta.url);
  const moduleDir = input.moduleDir ?? p.dirname(moduleFile);
  const execPath = input.execPath ?? process.execPath;
  const buildFile = p.join(moduleDir, PACKAGED_FILES.build);
  if (fs.isFile(buildFile)) return packagedLayout(moduleDir, execPath, platform, fs);
  // 打包好的文件旁边没有 build.json：安装不完整（缺 app/build.json），不是开发版
  if (p.basename(moduleFile) !== DEV_MODULE_FILE) throw new InstallIncompleteError(p.relative(p.dirname(moduleDir), buildFile));
  return devLayout(moduleDir, execPath, platform);
}

function posixOrNative(platform: NodeJS.Platform): typeof posix {
  return platform === "win32" ? win32 : posix;
}

/**
 * 开发版（直接跑源码）：moduleDir 是 packages/server/src/runtime。和原来各处的写法一一对应：
 * webDir ← main.ts 的 ../../web/dist；migrationsDir ← db/migrate.ts 的 ./migrations/；infoWorker ← info/runner.ts 的 ./worker.ts；
 * claudeRunnerEntry ← claude-runner 的 src/main.ts；mcpShim ← 只做入口的 cli/mcp-shim-main.ts（m6-checks F13）；
 * remoteHelper ← app.ts 原来的 ../../remote-helper/dist/remote-helper.mjs（m7-spec 3.5）。
 */
function devLayout(moduleDir: string, execPath: string, platform: NodeJS.Platform): Layout {
  const p = posixOrNative(platform);
  const serverSrc = p.join(moduleDir, "..");
  const packagesDir = p.join(serverSrc, "..", "..");
  return {
    packaged: false,
    webDir: p.join(packagesDir, "web", "dist"),
    migrationsDir: p.join(serverSrc, "db", "migrations"),
    infoWorker: p.join(serverSrc, "info", "worker.ts"),
    claudeRunnerEntry: p.join(packagesDir, "claude-runner", "src", "main.ts"),
    mcpShim: p.join(serverSrc, "cli", "mcp-shim-main.ts"),
    remoteHelper: p.join(packagesDir, "remote-helper", "dist", "remote-helper.mjs"),
    builtinToolHost: p.join(packagesDir, "builtin-toolhost", "src", "main.ts"),
    builtinSandboxExe: null,
    builtinSandboxBroker: platform === "win32" ? p.join(serverSrc, "..", "dist", PACKAGED_FILES.builtinSandboxBroker) : null,
    builtinSandboxSdk: platform === "win32" ? p.join(packagesDir, "..", "node_modules", "@microsoft", "mxc-sdk", "dist", "v1", "index.js") : null,
    builtinSandboxSdkManifest: platform === "win32" ? p.join(serverSrc, "..", "dist", "windows-mxc-sdk-manifest.json") : null,
    odjobExe: null,
    nodeExe: execPath,
    installDir: null,
    appDir: null,
    channel: "dev",
    build: null,
  };
}

/**
 * 打包版（m6-spec 2.1 的目录）：moduleDir 是 <安装目录>/app。逐项核对文件在不在，缺了就拒绝启动。
 * odjob.exe 只在 Windows 上必须有（正式包只用预编译的，第 4.9 节第 1 点、第 8 节）；别的系统有就给，没有为 null。
 */
function packagedLayout(appDir: string, execPath: string, platform: NodeJS.Platform, fs: LayoutFs): Layout {
  const p = posixOrNative(platform);
  const installDir = p.dirname(appDir);
  const missing = (target: string): InstallIncompleteError => new InstallIncompleteError(p.relative(installDir, target));
  const build = readBuildInfo(p.join(appDir, PACKAGED_FILES.build), fs, missing);

  const webDir = p.join(appDir, PACKAGED_FILES.web);
  if (!fs.isDir(webDir)) throw missing(webDir);
  if (!fs.isFile(p.join(webDir, "index.html"))) throw missing(p.join(webDir, "index.html"));
  const migrationsDir = p.join(appDir, PACKAGED_FILES.migrations);
  if (!fs.isDir(migrationsDir) || !fs.list(migrationsDir).some((n) => n.endsWith(".sql"))) throw missing(migrationsDir);
  const file = (name: string): string => {
    const f = p.join(appDir, name);
    if (!fs.isFile(f)) throw missing(f);
    return f;
  };
  const infoWorker = file(PACKAGED_FILES.infoWorker);
  const claudeRunnerEntry = file(PACKAGED_FILES.claudeRunner);
  const mcpShim = file(PACKAGED_FILES.mcpShim);
  const remoteHelper = file(PACKAGED_FILES.remoteHelper);
  const builtinToolHost = file(PACKAGED_FILES.builtinToolHost);
  const builtinSandbox = p.join(installDir, PACKAGED_FILES.builtinSandbox);
  if (platform === "win32" && !fs.isFile(builtinSandbox)) throw missing(builtinSandbox);
  const builtinSandboxBroker = platform === "win32" ? file(PACKAGED_FILES.builtinSandboxBroker) : null;
  const builtinSandboxSdk = platform === "win32" ? file(PACKAGED_FILES.builtinSandboxSdk) : null;
  const builtinSandboxSdkManifest = platform === "win32" ? file(PACKAGED_FILES.builtinSandboxSdkManifest) : null;
  if (platform === "win32") {
    // A lone JS entry cannot prove that the native dependency tree was installed.
    for (const asset of ["@microsoft/mxc-sdk/bin/x64/mxc_ffi.dll", "@microsoft/mxc-sdk/bin/x64/wxc-exec.exe", "@koromix/koffi-win32-x64/win32_x64/koffi.node", "node-pty/prebuilds/win32-x64/conpty.node"]) file(`windows-mxc-sdk/node_modules/${asset}`);
  }
  const odjob = p.join(installDir, PACKAGED_FILES.odjob);
  const hasOdjob = fs.isFile(odjob);
  if (platform === "win32" && !hasOdjob) throw missing(odjob);
  return {
    packaged: true,
    webDir,
    migrationsDir,
    infoWorker,
    claudeRunnerEntry,
    mcpShim,
    remoteHelper,
    builtinToolHost,
    builtinSandboxExe: platform === "win32" ? builtinSandbox : null,
    builtinSandboxBroker,
    builtinSandboxSdk,
    builtinSandboxSdkManifest,
    odjobExe: hasOdjob ? odjob : null,
    nodeExe: execPath,
    installDir,
    appDir,
    channel: build.channel,
    build,
  };
}

/** 读 build.json；读不出来、字段不全的，和缺了一样（重新安装就好）。 */
function readBuildInfo(file: string, fs: LayoutFs, missing: (target: string) => InstallIncompleteError): BuildInfo {
  let v: unknown;
  try {
    v = JSON.parse(fs.readText(file));
  } catch {
    throw missing(file);
  }
  const o = (v && typeof v === "object" ? v : {}) as Record<string, unknown>;
  const str = (k: string): string => {
    const x = o[k];
    if (typeof x !== "string" || x === "") throw missing(file);
    return x;
  };
  const channel = str("channel");
  if (!CHANNELS.includes(channel as BuildInfo["channel"])) throw missing(file);
  return {
    version: str("version"),
    commit: str("commit"),
    builtAt: str("builtAt"),
    node: str("node"),
    platform: str("platform"),
    arch: str("arch"),
    channel: channel as BuildInfo["channel"],
  };
}

let cached: Layout | null = null;

/** 这个进程的资源位置（第一次调用时算好，之后不变）。打包版缺文件时每次调用都抛 InstallIncompleteError。 */
export function layout(): Layout {
  cached ??= resolveLayout();
  return cached;
}

/** GET /system 的 install（m6-spec 10.1）：开发版 channel 是 dev，安装目录、app 目录、commit、构建时间为 null。 */
export function installInfo(l: Layout, facts: { nodeVersion?: string; arch?: string } = {}): InstallInfo {
  return {
    channel: l.channel,
    installDir: l.installDir,
    appDir: l.appDir,
    nodePath: l.nodeExe,
    nodeVersion: facts.nodeVersion ?? process.versions.node,
    arch: facts.arch ?? process.arch,
    commit: l.build?.commit ?? null,
    builtAt: l.build?.builtAt ?? null,
  };
}

/** 启动时记的一行（m6-spec 4.6）：安装目录、channel、Node 版本、架构、commit。 */
export function layoutLogFields(l: Layout, facts: { nodeVersion?: string; arch?: string } = {}): Record<string, unknown> {
  return {
    installDir: l.installDir,
    channel: l.channel,
    node: facts.nodeVersion ?? process.versions.node,
    arch: facts.arch ?? process.arch,
    commit: l.build?.commit ?? null,
    ...(l.build ? { version: l.build.version, builtAt: l.build.builtAt } : {}),
  };
}
