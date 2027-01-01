// SPDX-License-Identifier: GPL-3.0-or-later
// HTTP 层的依赖（由 main.ts 接起来）。
import type { Agent, AgentHostEnvironmentView, Dot, Gate, InfoSearchTestRequest, InfoSearchTestResponse, McpShimInfo, McpToolsResponse, SystemInfo, Workspace } from "@opendots/contracts";
import type { ExternalDots } from "../dot/external.ts";
import type { DotOutputSource } from "../dot/output.ts";
import type { DataDirService } from "../runtime/data-dir/service.ts";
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
import type { RuntimeInstallOutcome } from "../effects/runtimes.ts";
import type { CloneStatus } from "../remote/clone.ts";
import type { AgentModelUsage } from "../proxy/server.ts";
import type { ApiTokenService } from "./api-tokens.ts";
import type { PairingManager } from "./auth.ts";
import type { Scheduler } from "./sse.ts";
import type { VaultControl } from "./vault.ts";

/** 只记方法和路径，不记查询串（配对码在查询串里，7.4）。 */
export interface HttpLogger {
  /** 普通的记录（比如试搜用了多少模型请求、花了多少钱）；没有时记成 warn。 */
  info?(msg: string, fields?: Record<string, unknown>): void;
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
  searchTest(req: InfoSearchTestRequest, opts?: InfoProbeCall): Promise<InfoSearchTestResponse>;
  /** serverId 是 `settings.info.mcpServers` 里的编号。 */
  mcpTools(serverId: string, opts?: InfoProbeCall): Promise<McpToolsResponse>;
}

/** 一次探测调用的附带项。 */
export interface InfoProbeCall {
  /** HTTP 请求的中止信号：网页断开时探测跟着停下，不再等到默认时限。 */
  signal?: AbortSignal;
  /**
   * 探测用了信息搜集模型（model_native 试搜）时，请求结束后报一次这次的用量和花费（成败都报）。试搜不登记任务、不产生事件
   * （m2-spec 8.1），花费不计入任何 Dot 的日花费，由 HTTP 层写进平台日志。
   */
  onUsage?: (usage: InfoProbeUsage) => void;
}

export interface InfoProbeUsage {
  modelRequests: number;
  inputTokens: number;
  outputTokens: number;
  costUsd: number;
}

export interface HttpAppDeps {
  watches?: import("../watches/service.ts").WatchService;
  experiences?: import("../experience/service.ts").ExperienceService;
  quotas?: Pick<import("../quotas/service.ts").QuotaService, "overview" | "refresh"> &
    Partial<Pick<import("../quotas/service.ts").QuotaService, "selectionOverview">>;
  configChanges?: import("../config-changes/service.ts").ConfigChanges;
  managedContexts?: import("../managed-context/store.ts").ManagedContexts;
  privateConsole?: import("../console/gateway.ts").PrivateConsole;
  messaging?: import("../messaging/service.ts").Messaging;
  goalPlanner?: import("./goal-preview.ts").GoalPlanner;
  activityDb?: import("../db/database.ts").Db;
  dialogueQueue?: import("../runtime/fair-queue.ts").FairQueue;
  /** A fresh local Codex probe must be committed before accepting managed workflow approval. */
  probeForApproval?: () => Promise<boolean>;
  sink: CommandSink;
  feed: EventFeed;
  output: OutputFeed;
  dotOutput?: DotOutputSource;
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
  /**
   * 列出目录里的名字（不递归）。目前只给 `/info-tasks/:id/pages` 列存下的网页用，目录不存在时抛 code=ENOENT 的错误。
   * 不给时列不出网页：返回空列表。
   */
  listDir?: (dir: string) => Promise<string[]>;
  /** worktree 的磁盘占用（字节），算不出来返回 null。 */
  workspaceDiskUsage?: (ws: Workspace) => Promise<number | null>;
  /**
   * 清除泄露内容（D-134）：改写事件和文件，返回的报告放进 secret.purge_leak 命令。
   * commandId 是这条命令的编号：同一命令已经改写过（并发的重试）时不再改写，返回 null。
   */
  purgeLeak?: (commandId: string, input: PurgeLeakInput) => Promise<unknown>;
  /** purgeLeak 改写过的命令提交完了（被接受、被拒绝、算重复或者没提交成）。 */
  purgeSettled?: (commandId: string) => void;
  /**
   * 登记项目前探测目录（git rev-parse）；结果覆盖 project.create 里的 isGitRepo、defaultBranch。
   * 里程碑 7（m7-spec 2.4、7.1）：machineId 不为 null 时经助手的 ws.probeProject 在服务器上探测，rootPath 换成 realpath 以后的；
   * problem 不为空时拒绝登记（连不上、不是目录、服务器的 git 低于 2.38，第 20 节第 5 题）。
   */
  probeProject?: (
    rootPath: string,
    machineId: string | null,
  ) => Promise<{ isGitRepo: boolean; defaultBranch: string; rootPath?: string; problem?: string }>;
  /**
   * 提交 settings.update 之前的核对（m2-spec 7.6 `allowedDirs`、4.6）：传网页给的 patch，返回拒绝理由，没问题返回 null。
   * 要知道文件系统根、主目录、数据目录、主密钥所在目录，决策函数是纯函数做不了，放在这里。D 块实现，在 `server/src/app.ts` 接上。
   * 没接上时不核对（第 0 步）。
   */
  checkSettingsPatch?: (patch: unknown) => string | null;
  /** 两个探测接口（m2-spec 8.1），见 InfoProbes。 */
  infoProbes?: InfoProbes;
  /**
   * 信息搜集任务的目录 `<数据目录>/info`（m2-spec 4.1 第 7 条）：`/info-tasks/:id/log`、`/pages`、`/pages/:n` 只读这里面的文件。
   * InfoTask.logFile（相对数据目录的 `info/<编号>/log.jsonl`）按它的上一级解析，为空时用 `<infoDir>/<任务编号>/`
   * （info-files.ts）。不给时读不到这些文件：记录是空列表，网页 404。
   */
  infoDir?: string | null;
  /**
   * Dot 当前模型的上下文窗口（token；不知道时 0），`GET /dots` 带上它（DotListItem.contextWindow）并算压缩触发点（m3-spec 7.1、9.1）。
   * 不给时按 runtime/models.ts 的办法查 pi-ai 的内置目录（http/memory-reads.ts 的 builtinContextWindow，不取密钥）；
   * app.ts 在换了 Dot 的模型解析（测试里的 faux）时按那个解析函数算（contextWindowVia），和 DotRuntime 一样。
   */
  contextWindowOf?: (dot: Dot) => Promise<number>;
  /** 官方 ACP 注册表的条目（m4-spec 4.7、11.1），带 10 分钟缓存（runtimes.ts 的 createAcpRegistryCache）。不给时 /acp-registry 404。 */
  acpRegistry?: () => Promise<unknown[]>;
  /** 模型接口代理读到的这个 Agent 的用量（m4-spec 9.2 第 6 条，只在内存里，平台重启后从零算）。不给时当没有用量。 */
  modelUsage?: (agentId: string) => AgentModelUsage | null;
  /**
   * 这个条目最近一次安装的结果（只在内存里，平台重启后为 null）。安装是异步的动作，POST /runtimes/:id/install 只回命令结果；
   * 网页轮询 GET /runtimes/:id/install，看到 needsChecksumConfirm 就请你确认，再带 confirmNoChecksum 重新安装（m4-spec 4.7）。
   */
  lastInstall?: (runtimeId: string) => RuntimeInstallOutcome | null;
  /** 这台服务器上最近几次 clone 的进度（m7-spec 第 10 节；只在内存里，平台重启后清空），新的在前。不给时当没有。 */
  projectClones?: (machineId: string) => CloneStatus[];
  /** 这台服务器这次连上后的沙箱探测出错（m7-spec 8.3；只在内存里），机器页的检测表写出来。不给时当没有。 */
  sandboxProbeFailure?: (machineId: string) => { error: string; attempts: number } | null;
  /** 构建好的网页（web 包的 dist），没有就不提供静态文件。 */
  staticDir?: string | null;
  logger?: HttpLogger;
  /** SSE 心跳间隔，默认 15 秒（7.3）。 */
  heartbeatMs?: number;
  /** SSE 心跳用的定时器（测试注入）。 */
  scheduler?: Scheduler;
  // ---- 里程碑 5（m5-spec 第 14 节）：各块的接线，app.ts 接上；不给时当成没有。 ----
  /** 服务的关口（m5-spec 10.8，http/gate.ts）：不给时是 open。 */
  gate?: () => Gate;
  /** 密钥库正在切换（m5-spec 9.7）：写入、删除密钥回 409。不给时当不在切换。 */
  vaultBusy?: () => boolean;
  /** 密钥库的网页接口（E 块，http/vault.ts）：不给时 /api/v1/vault/** 回 404。 */
  vaultControl?: VaultControl;
  /** 小程序 opendots-mcp 的位置（m5-spec 5.9，cli/shim-location.ts）：GET /api-tokens 带上它，网页拼命令用。不给时为 null。 */
  mcpShim?: () => McpShimInfo | null;

  /** 外部大脑的 Dot（A 块，dot/external.ts）：GET /api/dots/:id/brain 读它。 */
  externalDots?: ExternalDots;
  /** 令牌在服务端的部分（D 块，http/api-tokens.ts）。 */
  apiTokens?: ApiTokenService;
  /** 数据目录的现状、检查、搬家、确认搬家、删旧目录（E 块，runtime/data-dir/service.ts、http/data-dir.ts）。不给时这些路由 404。 */
  dataDir?: DataDirService;
  hostEnvironment?: (agent: Agent) => Promise<AgentHostEnvironmentView>;
}
