// SPDX-License-Identifier: GPL-3.0-or-later
// 打包后怎么找资源（m6-spec 4.1）：集中回答"这些东西在哪"，原来按 import.meta.url 拼路径的地方改成问它。
// 打成单文件后，每个模块的 import.meta.url 都是 server.mjs，原来的相对路径就错了。
//
// - 判断是不是打包版：server.mjs 旁边有 build.json（app/build.json）。不看环境变量，免得开发时误判。
// - 打包版缺了任何一项就拒绝启动（退出码 1，fatal 的 install_incomplete，"安装不完整：缺 <文件>，请重新安装"）；
//   开发版照旧：没构建网页时 main.ts 打印提示。
//
// 骨架（S 块）只实现开发版：值照现在各处的写法算出来，单测逐项核对。TODO(B 块)：
//   - 打包版的判断（moduleDir 旁边有 build.json）和读 build.json；打包版的路径（第 4.1 节的表：app/web、app/migrations、
//     app/info-worker.mjs、app/claude-runner.mjs、app/opendots-mcp.mjs、<安装目录>/odjob.exe（存在时）、installDir 等）；
//   - 缺文件时报 install_incomplete；
//   - 各处改成问 layout：db/migrate.ts 的 MIGRATIONS_DIR、info/runner.ts 的 WORKER_URL、adapter-claude 的 claudeRunnerEntry()、
//     cli/shim-location.ts 的 defaultShimCandidates、app.ts 建进程管理器时把 odjobExe 传给 windows 选项（process/manager.ts:73）。
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { InstallChannel } from "@opendots/contracts";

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
  /** 预编译的 odjob.exe；没有（开发版，照旧在数据目录里现编）为 null。 */
  odjobExe: string | null;
  /** 跑服务的 Node（process.execPath）。 */
  nodeExe: string;
  /** 安装目录（打包版从 build.json 的位置推出来）；开发版为 null。 */
  installDir: string | null;
  channel: InstallChannel;
  /** build.json 的内容；开发版为 null。 */
  build: BuildInfo | null;
}

export interface LayoutInput {
  /** 这个模块所在的目录（测试注入）。默认是 import.meta.url 所在的目录：开发时是 server/src/runtime，打包后是 app。 */
  moduleDir?: string;
  /** 默认 process.execPath。 */
  execPath?: string;
}

/** 按这个模块的位置算出资源的位置。现在只有开发版（TODO(B 块)：打包版）。 */
export function resolveLayout(input: LayoutInput = {}): Layout {
  const moduleDir = input.moduleDir ?? dirname(fileURLToPath(import.meta.url));
  const execPath = input.execPath ?? process.execPath;
  // TODO(B 块)：moduleDir 旁边有 build.json 时是打包版，按第 4.1 节的表算，缺了任何一项就报 install_incomplete。
  return devLayout(moduleDir, execPath);
}

/**
 * 开发版（直接跑源码）：moduleDir 是 packages/server/src/runtime。和原来各处的写法一一对应：
 * webDir ← main.ts 的 ../../web/dist；migrationsDir ← db/migrate.ts 的 MIGRATIONS_DIR；infoWorker ← info/runner.ts 的 ./worker.ts；
 * claudeRunnerEntry ← claude-runner 的 CLAUDE_RUNNER_ENTRY（src/main.ts）；mcpShim ← cli/shim-location.ts 的源码 mcp-shim.ts。
 */
function devLayout(moduleDir: string, execPath: string): Layout {
  const serverSrc = join(moduleDir, "..");
  const packagesDir = join(serverSrc, "..", "..");
  return {
    packaged: false,
    webDir: join(packagesDir, "web", "dist"),
    migrationsDir: join(serverSrc, "db", "migrations"),
    infoWorker: join(serverSrc, "info", "worker.ts"),
    claudeRunnerEntry: join(packagesDir, "claude-runner", "src", "main.ts"),
    mcpShim: join(serverSrc, "cli", "mcp-shim.ts"),
    odjobExe: null,
    nodeExe: execPath,
    installDir: null,
    channel: "dev",
    build: null,
  };
}

let cached: Layout | null = null;

/** 这个进程的资源位置（第一次调用时算好，之后不变）。 */
export function layout(): Layout {
  cached ??= resolveLayout();
  return cached;
}
