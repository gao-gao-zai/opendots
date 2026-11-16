// SPDX-License-Identifier: GPL-3.0-or-later
// HTTP 层的依赖（由 main.ts 接起来）。
import type { InfoSearchTestRequest, InfoSearchTestResponse, McpToolsResponse, SystemInfo, Workspace } from "@opendots/contracts";
import type {
  Clock,
  CommandSink,
  EventFeed,
  IdGen,
  OutputFeed,
  ReadStore,
  SecretVault,
  WebSessionStore,
} from "../types.ts";
import type { PairingManager } from "./auth.ts";
import type { Scheduler } from "./sse.ts";

/** 只记方法和路径，不记查询串（配对码在查询串里，7.4）。 */
export interface HttpLogger {
  warn(msg: string, fields?: Record<string, unknown>): void;
  error(msg: string, fields?: Record<string, unknown>): void;
}

export interface PurgeLeakInput {
  values: string[];
  secretNames: string[];
}

/**
 * 两个探测接口的实现（m2-spec 8.1 `PROBE_ROUTES`）：会联网、可能花钱，不产生事件。
 * D 块在 `server/src/info/` 里实现（搜索来源、远程 MCP），G 块的 `info-probes.ts` 注册路由时调用；没接上时路由返回"未实现"。
 * 出错时抛 ApiError（`errors.ts`），文字里不带密钥。
 */
export interface InfoProbes {
  searchTest(req: InfoSearchTestRequest): Promise<InfoSearchTestResponse>;
  /** serverId 是 `settings.info.mcpServers` 里的编号。 */
  mcpTools(serverId: string): Promise<McpToolsResponse>;
}

export interface HttpAppDeps {
  sink: CommandSink;
  feed: EventFeed;
  output: OutputFeed;
  store: ReadStore;
  clock: Clock;
  /** 预留：HTTP 层目前不需要生成编号。 */
  ids: IdGen;
  vault: SecretVault;
  sessions: WebSessionStore;
  pairing: PairingManager;
  systemInfo: () => Promise<SystemInfo>;
  /** 监听的端口，Host 和 Origin 校验用（7.4）。 */
  port: number;
  /** 读数据目录下的大块内容（命令完整输出、汇报全文、检查输出，D-145、4.7）。 */
  readTextFile: (path: string) => Promise<string>;
  /** worktree 的磁盘占用（字节），算不出来返回 null。 */
  workspaceDiskUsage?: (ws: Workspace) => Promise<number | null>;
  /**
   * 清除泄露内容（D-134）：改写事件和文件，返回的报告放进 secret.purge_leak 命令。
   * commandId 是这条命令的编号：同一命令已经改写过（并发的重试）时不再改写，返回 null。
   */
  purgeLeak?: (commandId: string, input: PurgeLeakInput) => Promise<unknown>;
  /** purgeLeak 改写过的命令提交完了（被接受、被拒绝、算重复或者没提交成）。 */
  purgeSettled?: (commandId: string) => void;
  /** 登记项目前探测目录（git rev-parse）；结果覆盖 project.create 里的 isGitRepo、defaultBranch。 */
  probeProject?: (rootPath: string) => Promise<{ isGitRepo: boolean; defaultBranch: string }>;
  /**
   * 提交 settings.update 之前的核对（m2-spec 7.6 `allowedDirs`、4.6）：传网页给的 patch，返回拒绝理由，没问题返回 null。
   * 要知道文件系统根、主目录、数据目录、主密钥所在目录，决策函数是纯函数做不了，放在这里。D 块实现，在 `server/src/app.ts` 接上。
   * 没接上时不核对（第 0 步）。
   */
  checkSettingsPatch?: (patch: unknown) => string | null;
  /** 两个探测接口（m2-spec 8.1），见 InfoProbes。 */
  infoProbes?: InfoProbes;
  /**
   * 信息搜集任务的目录 `<数据目录>/info`（m2-spec 4.1 第 7 条）：`/info-tasks/:id/log`、`/pages/:n` 只读这里面的文件。
   * InfoTask.logFile（相对数据目录的 `info/<编号>/log.jsonl`）按它的上一级解析，为空时用 `<infoDir>/<任务编号>/`
   * （info-files.ts）。不给时读不到这些文件：记录是空列表，网页 404。
   */
  infoDir?: string | null;
  /** 构建好的网页（web 包的 dist），没有就不提供静态文件。 */
  staticDir?: string | null;
  logger?: HttpLogger;
  /** SSE 心跳间隔，默认 15 秒（7.3）。 */
  heartbeatMs?: number;
  /** SSE 心跳用的定时器（测试注入）。 */
  scheduler?: Scheduler;
}
