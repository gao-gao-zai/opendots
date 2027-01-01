// SPDX-License-Identifier: GPL-3.0-or-later
import { ExperienceService } from "./experience/service.ts";
import { WatchService } from "./watches/service.ts";
import { QuotaService } from "./quotas/service.ts";
import { readLocalQuota } from "./quotas/cli.ts";
import { ManagedContexts } from "./managed-context/store.ts";
import { CoordinationRuntime } from "./coordination/runtime.ts";
import { ManagedRuntime } from "./managed-context/runtime.ts";
// 把各模块接成一个完整的 OpenDots 服务。main.ts 和 testkit 的场景测试都用它：
// 测试只替换最外层的边界（Codex 适配器、Dot 的模型、时钟），中间全用真代码（9.4）。
import { randomBytes as nodeRandomBytes } from "node:crypto";
import { mkdirSync } from "node:fs";
import { readdir } from "node:fs/promises";
import { join } from "node:path";
import type { StreamFn } from "@earendil-works/pi-agent-core";
import type { Model } from "@earendil-works/pi-ai";
import {
  CODEX_RUNTIME_ID,
  ids,
  type Actor,
  type AgentRuntime,
  type EventBody,
  type AgentDriver,
  type CommandBodyInput,
  type DriverFactories,
  type CommandOutcome,
  type DriverProbe,
  type Command,
  type McpToolsResponse,
  type ModelRef,
  type SearchSourceConfig,
  type ProcessManager,
  type SystemInfo,
  type Gate,
  type VaultState,
  CommandRejected,
  remoteRuntimeId,
} from "@opendots/contracts";
import { decide, hostEffectWriteBlockers, workflowEffectBlockers } from "@opendots/core";
import { CodexOpenError, LoginGeneration, appServerEnv, createCodexDriver, readWindowsSandboxReadiness, setupWindowsSandbox } from "@opendots/adapter-codex";
import { agentStateDir, agentStateRoot, cleanupAgentStateDirsOnStart } from "./agents/dirs.ts";
import { AgentSupervisor, SpawnRecorder } from "./agents/supervisor.ts";
import { inspectHostEnvironment } from "./agents/host-environment.ts";
import { createBuiltinDriver, type BuiltinDriverDeps } from "./builtin/driver.ts";
import type { BuiltinTimers } from "./builtin/session.ts";
import { CommandBus } from "./bus/index.ts";
import { createApprovalReviewHandler, type ApprovalReviewDeps } from "./approval-review/runner.ts";
import { openDatabase, fts5Available, fts5TrigramAvailable, sqliteVersion, type Db } from "./db/index.ts";
import { DotRuntimeManager, type DotRuntimeDeps, type Timers as DotTimers } from "./dot/index.ts";
import { createCodexDotBrain, type CodexDotBrainOverrides } from "./dot/codex-brain.ts";
import { createExternalDots, type ExternalDots, type ExternalDotsOverrides } from "./dot/external.ts";
import { createApiTokenService, denyReadWithClientTokens, type ApiTokenService } from "./http/api-tokens.ts";
import { mcpShimInfo } from "./cli/shim-location.ts";
import { createSpendService, type SpendService } from "./proxy/spend.ts";
import { createClaudeDotBrain, type ClaudeDotBrainOverrides } from "./runtimes/claude-dot.ts";
import type { BlockDeps } from "./wiring.ts";
import { createEffectHandlers, type SandboxOptions } from "./effects/registry.ts";
import { codexRuntimeStatus, createRuntimeEffectHandlers, defaultNpmCommand, probeFailureStatus, type RuntimeInstallOutcome } from "./effects/runtimes.ts";
import { EffectExecutor, SqliteEffectStore, type Scheduler } from "./executor/index.ts";
import { effectMachineId } from "./remote/effect-machine.ts";
import { isMachineUnavailableError, MachineUnavailableError } from "./remote/errors.ts";
import { remoteSandboxOptions } from "./remote/sandbox.ts";
import { Git, GitError } from "./git/index.ts";
import { FairQueue } from "./runtime/fair-queue.ts";
import { HttpError, PairingManager, createHttpApp, startHttpServer, type RunningHttpServer } from "./http/index.ts";
import { createAcpRegistryCache, listRuntimes } from "./http/runtimes.ts";
import { contextWindowVia } from "./http/memory-reads.ts";
import {
  checkInfoSettingsPatch,
  createInfoProbes,
  createLocalToolProvider,
  createMcpToolProvider,
  infoPurgeSettled,
  infoRootDir,
  leakRedactor,
  purgeInfoFiles,
  type InfoEffectDeps,
  type InfoToolProvider,
} from "./info/index.ts";
import type { SearchSource } from "./info/search/index.ts";
import type { LookupFn } from "./info/ssrf.ts";
import { McpReportServer } from "./mcp/index.ts";
import { ModelApiProxy, ProxyTokens } from "./proxy/index.ts";
import {
  defaultRuntimeBindings,
  type AcpDriverDeps,
  type AntigravityDriverDeps,
  type ClaudeDriverDeps,
  type NpmCommand,
  type RuntimeBindings,
} from "./runtimes/bindings.ts";
import { RuntimeDriverRegistry } from "./runtimes/registry.ts";
import { createProcessManager, type PlatformProcessManager, type ProcessManagerDeps } from "./process/index.ts";
import { consoleLogger, createIdGen, ensurePaths, MemoryOutputFeed, resolvePaths, systemClock, type Logger } from "./runtime/basics.ts";
import { memoryDirProblem, MemoryRepoWriter, rebuildReposAfterPurge } from "./memory/index.ts";
import { purgeLeak, type PurgeLeakReport, type PurgeLeakRequest, type PurgeTouched } from "./secrets/index.ts";
import { loadOrCreateMasterKey } from "./secrets/crypto.ts";
import { describeKeyFile, KDF_LIMITS, nodeArgon2id, readKeyFile, type Argon2Fn, type KdfLimits, type KdfParams, type ParsedKeyFile } from "./secrets/key-file.ts";
import { VaultManager } from "./secrets/manager.ts";
import { checkVaultKey, recoverNextFile, type NextRecovery, type PendingVaultRecord } from "./secrets/recovery.ts";
import { closableProbeProcesses, managedProbeSpawn } from "./runtimes/probe-spawn.ts";
import { RedactingOutputFeed } from "./secrets/output-redact.ts";
import { DotOutputFeed } from "./dot/output.ts";
import { createRedactor, type Redactor, type SecretValue } from "./secrets/redact.ts";
import { SqliteStore, SqliteWebSessionStore, ensureProjections } from "./store/index.ts";
import { EffectFatalError, type Clock, type IdGen, type Paths, type WebSessionStore } from "./types.ts";
import { InMemoryActivityTracker, Timers, Watchdog, connectActivity } from "./watchdog/index.ts";
import { agentEnvFrom, codexBaseEnv, denyReadFilesToCreate, ensureFilesExist, externalAgentEnv, hostHomeDir } from "./runtime/env.ts";
import { pickEnv } from "./git/git.ts";
import { agentTmpDir, cleanupTmpOnStart, tmpName } from "./runtime/tmp.ts";
import { assertMasterKeyPresent, existingMasterKeyFiles, masterKeyConfigDir, prepareMasterKeyFile } from "./runtime/master-key.ts";
import { createLocalCodexBinary } from "./runtime/codex-binary.ts";
import { createWindowsSandboxRuntime } from "./runtime/windows-sandbox.ts";
import { cleanTree } from "./workspace/checks.ts";
import { probeSandbox } from "./workspace/sandbox-probe.ts";
import { handleRemoteStaleLocks, handleStaleLocksOnStart } from "./runtime/stale-locks.ts";
import { resolveDotModel } from "./runtime/models.ts";
import { redactingLogger } from "./runtime/file-logger.ts";
import { acquireInstanceLock, type InstanceLock } from "./runtime/instance-lock.ts";
import { StartupCheckError, argon2Problem, nodeVersionOk, startupProblems } from "./runtime/self-check.ts";
import { PrivateConsole } from "./console/gateway.ts";
import { ConfigChanges } from "./config-changes/service.ts";
import { createMessaging } from "./messaging/service.ts";
import { externalAnswers } from "./http/external-answers.ts";
import { planGoal, privateChat, type GoalPlanner } from "./http/goal-preview.ts";
import { planLaunchProblem } from "./http/plan-candidates.ts";
import { GoalReceipts } from "./http/goal-receipts.ts";
import { GateController } from "./runtime/gate.ts";
import { DataDirService, type DataDirContext } from "./runtime/data-dir/service.ts";
import { configSkillPath } from "./agent-guide/guide.ts";
import { installInfo, layout as processLayout, layoutLogFields, type Layout } from "./runtime/layout.ts";
import { checkInstallLocation, type InstallMovedNotice } from "./runtime/install-record.ts";
import { createDataFileReader } from "./runtime/data-files.ts";
import { docDiffFor, machineOfWorkspace, probeProjectDir, probeRemoteProjectDir, workspaceReadFor } from "./runtime/workspace-io.ts";
import { VERSION } from "./version.ts";
import { MachineRegistry, type MachineRegistryDeps } from "./remote/registry.ts";
import { CloneTracker, createProjectCloneHandler } from "./remote/clone.ts";
import { loadRemotePayload } from "./remote/payload.ts";
import { createLocalHost } from "./host/local.ts";
import type { Host } from "./host/api.ts";
import { RemoteProcessManager } from "./remote/backend.ts";
import { createRemoteAgentDirs } from "./remote/dirs.ts";
import { createRemoteHostEnvironments } from "./remote/host-env.ts";
import { createRemoteAgentAccess, createRemoteCodexDriver, probeRemoteCodex } from "./remote/codex.ts";
import { remoteCodexHome } from "./remote/agent-env.ts";
import { createInstallSdkHandler, createRemoteClaudeDriver, probeRemoteClaude } from "./remote/claude.ts";
import { createOdjobProvider } from "./process/windows.ts";

// 版本号挪到了 version.ts（m6-spec 4.5：control/early.ts 只能引用它），这里照旧导出。构建脚本读 version.ts（m6-spec 3.4）。
export { VERSION };

export interface OpenDotsOptions {
  /** 只为测试替换审核模型边界；默认关闭，启用后才发请求。 */
  approvalReview?: Pick<ApprovalReviewDeps, "resolveModel" | "streamSimple">;
  dataDir: string;
  /** 主密钥文件，必须显式给（D-78 第 2 点：和数据目录分开放）。main.ts 用 defaultMasterKeyFile(数据目录)，测试用临时路径。 */
  masterKeyFile: string;
  /** HTTP 端口；0 表示随便找一个空闲的。不给就不起 HTTP。 */
  port?: number | null;
  clock?: Clock;
  platform?: NodeJS.Platform;
  /** 平台自己的环境变量（默认 process.env），只从里面挑白名单（4.4）。 */
  hostEnv?: Readonly<Record<string, string | undefined>>;
  logger?: Logger;
  /** 构造外部智能体的适配器；参数是登记进程用的进程管理器。默认真的 Codex。和 createDrivers.codex 同义（老场景用它）。 */
  createDriver?: (processes: ProcessManager) => AgentDriver;
  /**
   * 里程碑 4（m4-spec 2.5、13.3）：按种类换适配器（测试里换成假的）。codex 优先于 createDriver。
   * 不给的种类用 runtimeBindings 的真适配器（claude：@opendots/adapter-claude；acp：@opendots/adapter-acp）。
   * 场景测试给 claude 用 FakeClaudeRunner 的 factory()，acp 用 FakeAcp 的 factory；检测另在 runtimeBindings 里换。
   */
  createDrivers?: DriverFactories;
  /** Dot 的模型（测试里换成 faux）。 */
  dot?: {
    resolveModel?: DotRuntimeDeps["resolveModel"];
    streamSimple?: StreamFn;
    retryDelaysMs?: number[];
    timers?: DotTimers;
  };
  /**
   * 信息搜集（m2-spec 第 4 节）。测试里换成假的模型和搜索来源。mcpTools、localTools、listMcpTools 不给时用平台的实现：
   * 远程 MCP 工具（info/mcp，令牌从密钥库取）、本地读取（info/local，拒绝读取列表同 Agent）、
   * 设置页列出 MCP 工具（连上设置里的服务 listTools）。测试可以换成假的。
   */
  info?: {
    resolveModel?: (ref: ModelRef) => Promise<{ model: Model<any>; apiKey?: string }>;
    streamSimple?: StreamFn;
    /** 测试替换搜索来源：返回非 null 就用它。 */
    searchSource?: (cfg: SearchSourceConfig) => SearchSource | null;
    /** 只给测试：抓取放行回环地址（测试里起的本机 HTTP 服务器）。OpenDots 自己的端口照样挡住。不进设置（m2-spec 9.1）。 */
    allowLoopbackForTests?: boolean;
    /** 只给测试：主机名解析。 */
    lookup?: LookupFn;
    /** 只给测试：信任的自签证书。 */
    tlsCa?: string | Buffer | readonly (string | Buffer)[];
    timers?: DotTimers;
    retryDelaysMs?: number[];
    mcpTools?: InfoToolProvider;
    localTools?: InfoToolProvider;
    listMcpTools?: (serverId: string) => Promise<McpToolsResponse>;
  };
  /** 内置轻量助手（测试里换假模型、假流、假定时器或指定 bwrap/入口路径）。 */
  builtin?: {
    resolveModel?: (ref: ModelRef) => Promise<{ model: Model<any>; apiKey?: string }>;
    streamSimple?: StreamFn;
    timers?: BuiltinTimers;
    bwrapPath?: string | null;
    entryPath?: string | null;
  };
  /** 进程管理器（默认按平台选）。 */
  processManager?: (deps: ProcessManagerDeps) => PlatformProcessManager;
  /** 测试替换 Windows 沙箱运行时；默认执行真实的就绪探测和初始化。 */
  windowsSandboxRuntime?: typeof createWindowsSandboxRuntime;
  /** 构建好的网页目录。 */
  staticDir?: string | null;
  executor?: { backoff?: (attempt: number) => number; scheduler?: Scheduler };
  /** 看门狗和定时器用的定时器（测试注入假的）；false 表示不开看门狗。 */
  watchdog?: { scheduler?: Scheduler } | false;
  randomBytes?: (n: number) => Uint8Array;
  /** 本机 Codex 程序覆盖值；默认使用 settings.codex.binary 或自动发现。 */
  codexBinary?: string;
  /** 启动自检用的事实（测试里假装别的 Node 版本）；默认取本进程的。 */
  selfCheck?: { nodeVersion?: string };
  /**
   * 里程碑 4：B 块（ACP）、C 块（Claude）在后台要用的函数（runtimes/bindings.ts）。测试换掉其中几个（检测、安装、注册表）；
   * 不给的用 defaultRuntimeBindings。建驱动优先用 createDrivers.claude / acp。
   */
  runtimeBindings?: Partial<RuntimeBindings>;
  /** 拉 ACP 注册表、下载注册表的包用的 fetch（测试注入假的，不连外网）。 */
  fetch?: typeof globalThis.fetch;
  /** 安装用的 npm（默认平台自己的 node 带的 npm）。 */
  npm?: NpmCommand;
  /**
   * 同进程重启时上一个服务交过来的、已经解开的主密钥（m5-spec 10.3 第 8 步）：主密钥文件是口令格式、文件头的 keyId 和它对得上时，
   * 直接是解锁状态，不用再输口令；对不上就清零、照常锁定。这个 Buffer 归新服务管（用完清零）。
   */
  unlockedKey?: Buffer | null;
  /**
   * 数据目录搬家（E2，m5-spec 第 10 节）：main.ts 给配置目录、来源、主密钥怎么算、怎么退出。不给时不认搬家、不能搬家
   * （测试里的默认），数据目录服务只给 GET /data-dir 的现状。
   */
  dataDirContext?: DataDirContext | null;
  /** 密钥库（m5-spec 第 9 节）：Argon2id 的实现、新包装用的参数、读文件头时的参数范围（测试用小参数、放宽范围，不吃 64 MiB）。 */
  vault?: {
    kdf?: { params?: KdfParams; limits?: KdfLimits; argon2?: Argon2Fn };
    /** 改名替换 .next 用的函数（测试注入失败，模拟第 9.7 节第 5 步没成、之后崩溃）。 */
    rename?: (from: string, to: string) => void;
  };
  /** 里程碑 5 A、B 块（测试用）：外部大脑的替换（假的 Codex app-server、假的 Claude runner、定时器）。不给用真的。 */
  dotBrains?: { codex?: CodexDotBrainOverrides; claude?: ClaudeDotBrainOverrides; external?: ExternalDotsOverrides };
  /**
   * 里程碑 6（m6-spec 4.1）：资源在哪（迁移、info worker、Claude runner、opendots-mcp、odjob.exe、GET /system 的 install）。
   * 默认是这个进程的 layout()（打包版读 build.json，缺文件时这里就抛 InstallIncompleteError）；测试换成假的安装目录。
   */
  layout?: Layout;
  /**
   * 换了安装位置时的提醒（m6-spec 4.9 第 2 点，runtime/install-record.ts）：<配置目录>/install.json 记的和这次不同（或者没有记录）、
   * 有生效的令牌时调一次。默认提交 install.moved（收件箱通知，命令编号用 n.commandId）；抛错算没发成。测试可以换成假的。
   */
  installNotice?: (n: InstallMovedNotice) => Promise<void>;
  /**
   * 里程碑 6（m6-spec 10.1）：GET /system 的 tray（托盘经控制通道连着没有、托盘报的版本），每次读现取。main.ts 带 --control-stdio 时给
   * （control/handlers.ts 的 TrayServices.trayInfo）；不给是没有托盘：{connected: false, trayVersion: null}。
   */
  trayInfo?: () => { connected: boolean; trayVersion: string | null };
  /**
   * 里程碑 7（m7-spec 3.2）：连接管理的替换项（测试用）。helperFile 是要传到服务器上的 remote-helper.mjs，
   * 不给时用 layout 的 remoteHelper：打包版 app/remote-helper.mjs，开发版 packages/remote-helper/dist/remote-helper.mjs（pnpm -F @opendots/remote-helper build）。
   */
  remote?: Partial<Pick<MachineRegistryDeps, "dialer" | "sshProgram" | "tuning">> & {
    helperFile?: string;
    /**
     * 随助手传到服务器上的 claude-runner.mjs（m7-spec 3.5、8.2）。不给时用打包好的 app/claude-runner.mjs；开发时没有打包好的单文件
     * （runner 入口是 src/main.ts，传不过去），为 null 就不传，服务器上的 Claude 起不来（runner_mismatch）。
     */
    runnerFile?: string | null;
  };
}

/**
 * 同进程重启的请求（m5-spec 10.3 第 8 步，main.ts 的循环处理）：旧服务 stop() 之后，用 dataDir 建一个新服务并启动，端口不变。
 * 搬家（E2）、搬家失败后在原地重启都用它。
 */
export interface RestartRequest {
  /** 新服务的数据目录；原地重启就是现在的。 */
  dataDir: string;
  /** 新服务的主密钥文件；null 表示让 main.ts 按数据目录算（defaultMasterKeyFile）。 */
  masterKeyFile: string | null;
  /** 交给新服务的、已经解开的主密钥（复制出来的一份；旧服务在 stop() 里清零自己的）。没有为 null。 */
  unlockedKey: Buffer | null;
  /** 为什么重启（写日志）。 */
  reason: string;
  /** 旧服务 stop() 之后、新服务建起来之前做的事（E2：复制 logs/）。出错只记日志，照样建新服务。 */
  afterStop?: () => Promise<void>;
}

export interface RestartRequestInput {
  dataDir?: string;
  masterKeyFile?: string | null;
  /** 把解开的主密钥交给新服务（口令模式下搬家不用再输口令）。默认 false。 */
  carryUnlockedKey?: boolean;
  reason: string;
  afterStop?: () => Promise<void>;
}

export interface OpenDots {
  readonly paths: Paths;
  readonly db: Db;
  readonly store: SqliteStore;
  readonly bus: CommandBus;
  readonly executor: EffectExecutor;
  readonly supervisor: AgentSupervisor;
  readonly dots: DotRuntimeManager;
  readonly mcp: McpReportServer;
  readonly processes: PlatformProcessManager;
  readonly vault: VaultManager;
  readonly output: MemoryOutputFeed;
  readonly driver: AgentDriver;
  /** 按条目取适配器（m4-spec 2.5）：Codex 的是带沙箱就绪等待的那个，Claude、ACP 一个条目一个。 */
  readonly drivers: RuntimeDriverRegistry;
  /** 模型接口代理（m4-spec 9.2）。 */
  readonly modelProxy: ModelApiProxy;
  /** 代理令牌（只在内存里）。 */
  readonly proxyTokens: ProxyTokens;
  // ---- 里程碑 5（m5-spec 第 14 节）：各块的工厂函数造的，骨架是占位。 ----
  /** 外部大脑的 Dot（A 块）。 */
  readonly externalDots: ExternalDots;
  /** 花费的记账（C 块）。 */
  readonly spend: SpendService;
  /** 外部程序的令牌在服务端的部分（D 块）。 */
  readonly apiTokens: ApiTokenService;
  /** 里程碑 7（m7-spec 3.2）：SSH 服务器的连接管理。 */
  readonly machines: MachineRegistry;
  readonly git: Git;
  /**
   * 这台机器的 Git（m7-spec 3.2、6.1）：null 是本机，否则是那台服务器的（经助手）。参数必填，没有默认值（12.4 第 1 条）。
   * 服务器的机器记录不在抛错；还没连上过抛 MachineUnavailableError。
   */
  gitFor(machineId: string | null): Git;
  /** 这台机器的 Host（3.3），规则同 gitFor。 */
  hostFor(machineId: string | null): Host;
  readonly clock: Clock;
  readonly ids: IdGen;
  readonly startedAt: string;
  readonly webSessions: SqliteWebSessionStore;
  http: RunningHttpServer | null;
  pairing: PairingManager | null;
  /** 服务的关口（m5-spec 10.8）：HTTP 的中间件按它挡请求。E2 的 confirm_move 用 gate.hold("confirm_move")。 */
  readonly gateControl: GateController;
  /** 数据目录的现状、搬家、善后（E2，runtime/data-dir/service.ts）。 */
  readonly dataDirService: DataDirService;
  /** 现在的关口。 */
  gate(): Gate;
  /**
   * 搬家标记（m6-spec 4.8）：数据目录的服务在调 quiesce() 之前设上，控制通道据此把 state.phase 报成 moving（不然是 stopping）。
   * 搬家完成、搬家失败原地重启时新一轮建好就清掉（新的服务对象从 false 开始）。
   */
  moving(): boolean;
  /**
   * 启动的第 1～4 步（m5-spec 9.9）：自检（含 Argon2 试算）、清理残留进程和平台容器、残留锁文件，起 HTTP。
   * 结束时关口是 locked（口令模式没解锁）、confirm_move（E2），没有挡着的时候是 maintenance（马上接着做第 6 步）。
   * 开库、迁移、处理 .next、核对 keyId、建密钥库在 createOpenDots 里已经做完（顺序见 9.9 第 2 步）。只能调一次。
   */
  startLocked(): Promise<void>;
  /**
   * 启动的第 6 步（m5-spec 9.9）：对账、MCP 汇报服务、模型接口代理、补内置条目、恢复 Dot、执行器处理上次留下的动作、探测、
   * 执行器开始认领、定时器、看门狗，最后打开关口。要先做完 startLocked()，而且没有挡着的（密钥库已解锁、不用确认搬家）。
   * 还挡着、或者已经在关闭时直接拒绝，不算第 6 步失败（whenOpen() 不变，放开以后可以再调）；开始做第 6 步以后重复调用返回同一个 Promise。
   * 做到一半 quiesce()、stop() 了：在下一个检查点停下（之后不再启动任何东西），返回的 Promise 正常 resolve，关口不打开。
   */
  unlock(): Promise<void>;
  /** 启动：startLocked()，没有挡着的就接着 unlock()（默认模式两段连着做）。口令模式下返回时还锁着，关口是 locked。 */
  start(): Promise<void>;
  /**
   * 第 6 步做完、关口打开时 resolve；第 6 步失败时 reject。还锁着时一直等。
   * 第 6 步被 quiesce()、stop() 打断时既不 resolve 也不 reject（不算失败：main.ts 的循环接着等关闭或重启）。
   */
  whenOpen(): Promise<void>;
  /**
   * 静默（m5-spec 10.3 第 2 步）：stop() 去掉关 HTTP、关数据库、放实例锁这三步。关口设为 maintenance（命令回 503），
   * 停下令牌服务、执行器、Dot、看门狗、定时器、MCP、代理，结束所有子进程，等总线空闲；之后不再提交任何命令（库里不再写）。
   * 密钥库：正在切换的先等它写完、提交完、改名完（还在算 Argon2 的算完自己放弃），之后不再接受解锁、切换、重置（503 maintenance）。
   * 正在做第 6 步的：让它在下一个检查点停下，等它停下再停各个服务（返回以后不会再有东西启动）。
   * HTTP 和数据库留着，网页能看进度。只能往前走：要接着用就重启（requestRestart）。重复调用返回同一个 Promise。
   */
  quiesce(): Promise<void>;
  /** 正常关闭（先 quiesce()，再关 HTTP、数据库，放实例锁）。crash 为 true 时模拟崩溃：不等动作结束、不结束子进程，只断开（重启测试用）。 */
  stop(opts?: { crash?: boolean }): Promise<void>;
  /** 请求同进程重启（main.ts 的循环先 stop() 这个服务，再建新的）。只认第一次请求。 */
  requestRestart(req: RestartRequestInput): void;
  /** 有人请求同进程重启时 resolve。 */
  readonly restartRequested: Promise<RestartRequest>;
  submit(cmd: Command): Promise<CommandOutcome>;
  /** 方便测试和脚本：自动生成命令编号。 */
  run(actor: Actor, body: CommandBodyInput, commandId?: string): Promise<CommandOutcome>;
  systemInfo(): Promise<SystemInfo>;
}

/** 静默时等 Codex 这次检测跑完最多等多久（毫秒）：入口关上以后每一步都起不来，正常几十毫秒就返回。 */
const CODEX_PROBE_SETTLE_MS = 5_000;

/**
 * 组装服务。第一件事是拿数据目录的实例锁（单实例保护）：在打开数据库、清理残留进程之前，
 * 已经有实例在用这个数据目录时直接抛 InstanceLockedError，什么都不动。锁在 stop() 时释放。
 */
export function createOpenDots(opts: OpenDotsOptions): OpenDots {
  try {
    const paths = resolvePaths(opts.dataDir, opts.masterKeyFile);
    ensurePaths(paths);
    // 信息搜集任务的目录：在拒绝读取列表里（runtime/env.ts），先建好。
    mkdirSync(infoRootDir(paths.dataDir), { recursive: true });
    // 按 Agent 分的智能体状态目录（m4-spec 4.2、5.3）：也在拒绝读取列表里，先建好。
    mkdirSync(agentStateRoot(paths.dataDir), { recursive: true, mode: 0o700 });
    const lock = acquireInstanceLock(paths.dataDir, { now: () => (opts.clock ?? systemClock).now() });
    try {
      return buildOpenDots(opts, paths, lock);
    } catch (e) {
      lock.release();
      throw e;
    }
  } catch (e) {
    // 交过来的主密钥归这个服务管：没建起来（拿不到实例锁、搬旧主密钥、开库失败……）就清零（审查 E1-CARRIED-KEY-NOT-ZEROED-EARLY-FAIL）
    opts.unlockedKey?.fill(0);
    throw e;
  }
}

function buildOpenDots(opts: OpenDotsOptions, paths: Paths, lock: InstanceLock): OpenDots {
  // 资源在哪（m6-spec 4.1）：打包后不能再按各模块的 import.meta.url 拼路径。
  const L = opts.layout ?? processLayout();
  const clock = opts.clock ?? systemClock;
  const platform = opts.platform ?? process.platform;
  const hostEnv = opts.hostEnv ?? process.env;
  // 主目录一律从平台环境取（hostEnv 的 HOME / USERPROFILE，没有再退回 os.homedir()）：正式运行时 hostEnv 就是 process.env，结果一样；
  // 场景测试给一个干净的主目录，拒绝读取清单、主密钥的配置目录、Codex 的 sqlite 库都按它算，不读开发机真的主目录。
  const hostHome = hostHomeDir(hostEnv, platform);
  const randomBytes = opts.randomBytes ?? ((n: number) => new Uint8Array(nodeRandomBytes(n)));
  // 模型接口代理的令牌（m4-spec 9.2）：只在内存里；令牌也脱敏（第 15 节第 17 条），作废了的留一些。
  const proxyTokens = new ProxyTokens({ randomBytes });
  let tokenRedactorCache: { version: number; redactor: Redactor } | null = null;
  const tokenRedactor = (): Redactor => {
    if (tokenRedactorCache?.version !== proxyTokens.version) {
      tokenRedactorCache = { version: proxyTokens.version, redactor: createRedactor(proxyTokens.values().map((value) => ({ name: "proxy-token", value }))) };
    }
    return tokenRedactorCache.redactor;
  };
  // 所有日志先脱敏（D-134）：密钥值、代理令牌换成占位符，再交给控制台或日志文件。
  let vaultRef: VaultManager | null = null;
  const redactText = (t: string): string => tokenRedactor().text(vaultRef ? vaultRef.redactText(t) : t);
  const redactBody = (b: EventBody): EventBody => tokenRedactor().event(vaultRef ? vaultRef.redact(b) : b);
  // 流式输出脱敏时认的值（密钥库的值、代理令牌含刚作废的）：两边都没变时用同一个数组
  let secretValuesCache: { vault: readonly SecretValue[] | null; version: number; values: string[] } | null = null;
  const secretValues = (): readonly string[] => {
    const v = vaultRef ? vaultRef.values() : null;
    if (secretValuesCache?.vault !== v || secretValuesCache.version !== proxyTokens.version) {
      secretValuesCache = { vault: v, version: proxyTokens.version, values: [...(v ?? []).map((x) => x.value), ...proxyTokens.values()] };
    }
    return secretValuesCache.values;
  };
  const logger = redactingLogger(opts.logger ?? consoleLogger, redactText);
  // 主密钥文件和数据目录分开放（D-78 第 2 点）：旧位置的先搬过来。在拿到实例锁之后做。
  prepareMasterKeyFile(paths, logger);
  const idGen = createIdGen(clock);
  const startedAt = clock.now();
  // 真实时间（不跟测试的假时钟走）：重启时比锁文件的修改时间用（6.7）。
  const bootWallMs = Date.now();

  const db = openDatabase(paths.dbFile, { migrationsDir: L.migrationsDir });
  ensureProjections(db);
  const store = new SqliteStore(db);
  // 数据目录（E2）：认搬家、手动搬家时把旧目录对应的主密钥复制过来（m5-spec 10.5 第 2 点、10.6），要在核对主密钥之前
  const dataDirSvc = new DataDirService({
    paths,
    db,
    store,
    // git 在后面才建；服务只在善后、搬家时用它
    git: () => git,
    clock,
    logger,
    platform,
    hostEnv,
    context: opts.dataDirContext ?? null,
  });
  // m5-spec 9.9 第 2 步：开库、迁移、读模型 → 处理 .next（9.8，要读库里的 keyId）→ 核对主密钥的 keyId（9.6）→ 建密钥库。
  const kdfLimits = opts.vault?.kdf?.limits ?? KDF_LIMITS;
  const argon2 = opts.vault?.kdf?.argon2 ?? nodeArgon2id;
  let vaultFile: ParsedKeyFile | null = null;
  let pendingVaultRecord: PendingVaultRecord;
  let nextRecovery: NextRecovery;
  try {
    // 数据目录（E2）：认搬家、手动搬家时把旧目录对应的主密钥复制过来（m5-spec 10.5 第 2 点、10.6），要在处理 .next、核对主密钥之前
    dataDirSvc.prepareOnOpen();
    const dbVault = (() => {
      const r = db.get<{ value_json: string }>("SELECT value_json FROM platform_state WHERE key = 'vault'");
      return r ? (JSON.parse(r.value_json) as VaultState) : null;
    })();
    const storedSecrets = db.get<{ n: number }>("SELECT count(*) AS n FROM secrets")?.n ?? 0;
    const configDir = masterKeyConfigDir({ env: hostEnv, platform, home: hostHome });
    nextRecovery = recoverNextFile({ keyFile: paths.masterKeyFile, dbKeyId: dbVault?.keyId ?? null, limits: kdfLimits, logger, platform });
    // 库里已有密文、主密钥文件却不见了（比如移动过数据目录，按数据目录区分的默认位置变了）：不悄悄新建一把，拒绝启动。
    assertMasterKeyPresent({ keyFile: paths.masterKeyFile, storedSecrets, configDir });
    vaultFile = readKeyFile(paths.masterKeyFile, kdfLimits) ?? { kind: "raw", key: loadOrCreateMasterKey(paths.masterKeyFile) };
    pendingVaultRecord = checkVaultKey({
      keyFile: paths.masterKeyFile,
      dbState: dbVault,
      file: describeKeyFile(vaultFile),
      storedSecrets,
      candidates: () => existingMasterKeyFiles(configDir),
    });
  } catch (e) {
    if (vaultFile?.kind === "raw") vaultFile.key.fill(0);
    opts.unlockedKey?.fill(0);
    db.close();
    throw e;
  }
  const effectStore = new SqliteEffectStore(db.raw);
  const output = new MemoryOutputFeed();
  // 外部智能体的流式输出推给网页之前脱敏（第 15 节第 17 条）：和入库用同一个脱敏函数，切在两个片段之间的值也认
  const redactedOutput = new RedactingOutputFeed({ inner: output, redactText, secretValues });
  const dotOutput = new DotOutputFeed({ redactText, secretValues });
  const webSessions = new SqliteWebSessionStore(db);
  // 关口是 maintenance 时（静默以后、关闭途中）网页会话照样认，只是不再写库（m5-spec 10.3 第 2 步：库里不再写）：
  // 不更新最后使用时间、不顺手删过期的；建新会话（配对）由 HTTP 层先按关口回 503，走到这里的也拒绝。
  const sessionWritesAllowed = (): boolean => !commandsBlocked && gate.phase() !== "quiesced" && gate.phase() !== "stopped";
  const gatedSessions: WebSessionStore = {
    put: (x) => {
      if (!sessionWritesAllowed()) throw new Error("OpenDots 正在静默或关闭，不再建网页会话");
      webSessions.put(x);
    },
    get: (h) => webSessions.get(h),
    touch: (h, at) => {
      if (sessionWritesAllowed()) webSessions.touch(h, at);
    },
    delete: (h) => {
      if (sessionWritesAllowed()) webSessions.delete(h);
    },
  };
  const activity = new InMemoryActivityTracker();

  // 关口（m5-spec 10.8）：startLocked → unlock → open；quiesce、stop 设为 maintenance。
  const gate = new GateController();
  // 数据目录像是复制来的：停在 confirm_move，等你在网页上确认（m5-spec 10.6）
  if (dataDirSvc.needsConfirm) gate.hold("confirm_move");
  // 口令模式没解锁（m5-spec 9.9）：挡住第 6 步，关口是 locked。解锁（或重置）后放开，第 6 步在后台接着做。
  let unlockedAttempts: number | null = null;
  // quiesce() 做完以后不再提交任何命令（m5-spec 10.3 第 2 步"静默以后库里不再写"）：决策之前就拒绝，不写回执、不写事件。
  let commandsBlocked = false;
  const disablePlans = hostEnv.OPENDOTS_DISABLE_CONVERSATION_PLANS === "1";
  const disableNewGoals = hostEnv.OPENDOTS_DISABLE_NEW_GOALS === "1";
  const disableCoordination = hostEnv.OPENDOTS_DISABLE_COORDINATION === "1";
  // 总线和执行器互相引用：总线提交后通知执行器，执行器把结果提交给总线。
  let executorRef: EffectExecutor | null = null;
  const bus = new CommandBus({
    db,
    store,
    decide: (view, cmd, ctx) => {
      if (commandsBlocked) throw new Error(`OpenDots 已经静默，不再提交命令（${cmd.body.type}）`);
      // The bus returns existing receipts before this point. Never weaken an existing order.
      if ((disableNewGoals && cmd.body.type === "goal.create") || ((disablePlans || disableNewGoals) && cmd.body.type === "goal.approve_plan")) {
        throw new CommandRejected("invalid_state", "主控已关闭新目标入口，已有任务可继续处理");
      }
      if (disableCoordination && (cmd.body.type === "coordination.recheck" ||
          (cmd.body.type === "goal.approve_plan" && cmd.body.payload.goal.items.length > 1))) {
        throw new CommandRejected("invalid_state", "自动跟进已关闭；可主动批准单项只读检查，已有记录、停止和费用处理仍可用。");
      }
      return decide(view, cmd, ctx);
    },
    clock,
    ids: idGen,
    redact: redactBody,
    onCommitted: (info) => executorRef?.notifyCommitted(info),
    logger: { error: (m, d) => logger.error(m, d as Record<string, unknown>), warn: (m, d) => logger.warn(m, d as Record<string, unknown>) },
  });
  const vault = new VaultManager({
    keyFile: paths.masterKeyFile,
    db,
    feed: bus,
    sink: bus,
    file: vaultFile,
    unlockedKey: opts.unlockedKey ?? null,
    kdf: { argon2, limits: kdfLimits, ...(opts.vault?.kdf?.params ? { params: opts.vault.kdf.params } : {}) },
    // 口令错了之后的等待按平台的时钟算（测试里是手动时钟，不用真的等）
    nowMs: () => clock.nowMs(),
    nowIso: () => clock.now(),
    platform,
    ...(opts.vault?.rename ? { rename: opts.vault.rename } : {}),
    logger: {
      info: (m, d) => logger.info(m, d),
      warn: (m, d) => logger.warn(m, d === undefined ? undefined : typeof d === "object" && d !== null && !(d instanceof Error) ? (d as Record<string, unknown>) : { error: String(d) }),
    },
  });
  vaultRef = vault;
  if (nextRecovery.action === "discarded" && nextRecovery.reason === "uncommitted") vault.setNotice("上次的切换没有完成：口令和模式都还是原来的");
  if (nextRecovery.action === "renamed") vault.setNotice("上次的轮换已经提交，主密钥文件在这次启动时换上了");

  // 打包版的 Windows 只用安装目录里预编译的 odjob.exe（m6-spec 4.9 第 1 点、第 8 节）；开发版没有，照旧在数据目录里现编。
  // 里程碑 7（m7-spec 3.2）：服务器上的进程经助手起（连接管理在下面建，这里按需取它的会话）。
  const remoteProcesses = new RemoteProcessManager({
    sink: bus,
    ids: idGen,
    clock,
    logger,
    session: (machineId) => machines.get(machineId)?.current ?? null,
    linkSettled: async (machineId) => {
      await machines.get(machineId)?.link.idle();
    },
    // 断线之后才登记上的进程：让连接管理补报 offline（P1 复核第 1 条）
    lateLost: (machineId, session, processIds) => machines.reportLateLost(machineId, session, processIds),
    // 本机密钥的绊线（m7-spec 8.4 末条）：本机拼进远端启动参数的部分里出现密钥库里的值就不起
    localSecrets: () => vaultRef?.values() ?? [],
  });
  const processes = (opts.processManager ?? createProcessManager)({
    sink: bus,
    ids: idGen,
    clock,
    platform,
    paths,
    logger,
    remote: remoteProcesses,
    ...(L.odjobExe ? { windows: { odjobPath: L.odjobExe } } : {}),
  });
  // 本机的 Host（m7-spec 3.3）：平台的 git 在本机的平台容器里跑。服务器上的 Host、Git 由 machines（S/remote/registry.ts）给，见 gitFor。
  const localHost = createLocalHost({
    env: hostEnv,
    tmpDir: paths.tmpDir,
    worktreesDir: paths.worktreesDir,
    emptyHooksDir: paths.emptyHooksDir,
    exec: (file, args, o) =>
      processes.runPlatform(file, [...args], { cwd: o.cwd, env: o.env, ...(o.timeoutMs ? { timeoutMs: o.timeoutMs } : {}), ...(o.signal ? { signal: o.signal } : {}), ...(o.input !== undefined ? { input: o.input } : {}) }).then(
        (r) => ({ code: r.code, stdout: r.stdout, stderr: r.stderr, timedOut: false }),
        (e: unknown) => {
          if (e && typeof e === "object" && (e as { kind?: string }).kind === "timeout") return { code: null, stdout: "", stderr: String((e as Error).message), timedOut: true };
          throw e;
        },
      ),
  });
  const git = new Git({ host: localHost });

  const settings = () => store.settings();
  const configuredCodex = () => opts.codexBinary ?? settings().codex.binary;
  const localCodex = createLocalCodexBinary(platform, hostEnv, configuredCodex);
  const codexBinary = localCodex.binary;
  const codexHome = () => settings().codex.codexHome;
  const baseEnv = codexBaseEnv(hostEnv, platform);
  // Windows 沙箱（D-164、D-165）：实现由就绪检查选出来，Agent 和项目检查都按当时的结果用，不用重启。
  const winSandbox = (opts.windowsSandboxRuntime ?? createWindowsSandboxRuntime)({
    platform,
    mode: () => settings().codex.windowsSandbox,
    // 这三项改了都会重新探测（core 的 codexSettingsChanged）；探测还没开始时也不用按旧设置选出来的实现。
    selectionKey: () => JSON.stringify([settings().codex.windowsSandbox, codexBinary(), codexHome()]),
    stored: () => store.system()?.codex.windowsSandbox,
    probe: (impl) =>
      probeSandbox({
        platform,
        impl,
        processes,
        git,
        workDir: join(paths.tmpDir, "runs", tmpName(`sandbox-probe:${impl}`)),
        denyRead: denyRead(),
        deniedFile: paths.masterKeyFile,
        outputFile: join(paths.outputsDir, "checks", "sandbox-probe", `${impl}.log`),
        codexBinary: codexBinary(),
        codexHome: codexHome(),
        hostEnv,
      }),
    elevatedReadiness: () =>
      readWindowsSandboxReadiness({
        processManager: processes,
        codexBinary: codexBinary(),
        env: appServerEnv({ baseEnv, codexHome: codexHome() }),
        cwd: paths.tmpDir,
        platform,
        owner: { kind: "check_run", id: "sandbox_readiness" },
      }),
    prepareElevated: () => {
      // elevated 会把不存在的拒绝读取文件建成同名目录（docs/spikes/windows.md 4.1、D-166），先建好空文件。
      try {
        const created = ensureFilesExist(denyReadFilesToCreate({ paths, home: hostHome, codexHome: codexHome(), env: hostEnv, platform }));
        if (created.length > 0) logger.info("用 elevated 之前先建好了拒绝读取的文件", { created });
      } catch (e) {
        logger.warn("用 elevated 之前没能建好拒绝读取的文件，不用 elevated", { error: String(e) });
        throw e;
      }
    },
    setup: (signal) =>
      setupWindowsSandbox({
        processManager: processes,
        codexBinary: codexBinary(),
        env: appServerEnv({ baseEnv, codexHome: codexHome() }),
        cwd: paths.tmpDir,
        platform,
        owner: { kind: "check_run", id: "sandbox_setup" },
        signal,
        logger: { warn: (m, d) => logger.warn(`[codex] ${m}`, d), error: (m, d) => logger.error(`[codex] ${m}`, d) },
      }),
  });

  const recorder = new SpawnRecorder(processes);
  // Codex 的检测不收中止信号（probeCodex 一步接一步，当前一步的进程被结束了会接着起下一步）：入口包一层，
  // 静默时（runQuiesce）先关上它、结束正在跑的那一步，之后不会再起新的检测进程（m5-spec 10.3 第 2 步，审查 P1）。
  const codexProbes = closableProbeProcesses(processes);
  const codexIdentity = new LoginGeneration();
  const driver: AgentDriver =
    opts.createDrivers?.codex?.(recorder) ??
    opts.createDriver?.(recorder) ??
    createCodexDriver({
      processManager: recorder,
      machine: { kind: "local" },
      // 取值函数：改了设置、探测完沙箱之后不用重启。
      codexBinary,
      codexHome,
      platform,
      windowsSandbox: () => winSandbox.effective(),
      baseEnv,
      logger: { warn: (m, d) => logger.warn(`[codex] ${m}`, d), error: (m, d) => logger.error(`[codex] ${m}`, d) },
      // Codex Agent 的花费来源（m5-spec 2.15）：开线程后读登录方式，采样带 token，花费记账（proxy/spend.ts）按它记。
      trackSpend: true,
      // 检测（codex --version、login status、短命的 app-server）经进程管理器起，和 Claude、ACP 的检测一样（m6-checks F11）：
      // 登记成 owner_kind=runtime、放进容器，平台崩溃后重启时按记录清理，Windows 上进 odjob 的 Job。
      probe: {
        loginTracker: codexIdentity,
        spawn: managedProbeSpawn(codexProbes.processes, CODEX_RUNTIME_ID, paths.tmpDir),
        get binaryConfigured() { return configuredCodex() !== null; },
      },
      trackLoginGeneration: true,
    });

  // Agent 打开前等这次的沙箱选择跑完（D-165：就绪检查在派 Agent 之前），不用读模型里上一次的结果。
  const gatedDriver: AgentDriver = {
    kind: driver.kind,
    capabilities: driver.capabilities,
    probe: () => driver.probe(),
    openSession: async (input) => {
      for (;;) {
        const a = await winSandbox.acquire();
        if (a.unavailable) {
          if (input.preset !== "full_access") throw new CodexOpenError(a.unavailable, "");
          return driver.openSession(input);
        }
        // driver 同步读 effective()；拿到结果和真正打开之间又回到了"待定"（设置又改了）就再等一次，不带着 null 去开。
        if (winSandbox.effective() === a.impl) return driver.openSession(input);
      }
    },
  };

  // 里程碑 4（m4-spec 2.5）：按条目取驱动。Claude、ACP 的驱动按条目建好缓存，配置变了重建；测试经 createDrivers 换成假的。
  // 小程序 opendots-mcp 的位置（m5-spec 5.9、m6-spec 4.1）：按 layout。GET /api-tokens 带上（网页拼命令用），换了安装位置的核对也用它。
  // 路径不会变，算一次。
  let shimInfoCache: ReturnType<typeof mcpShimInfo> | null = null;
  const shimInfo = (): ReturnType<typeof mcpShimInfo> =>
    (shimInfoCache ??= mcpShimInfo({ env: hostEnv, platform, home: hostHome, nodePath: L.nodeExe, candidates: [L.mcpShim] }));
  // 换了安装位置的提醒（m6-spec 4.9 第 2 点）：提交 install.moved，收件箱发一条通知（core 的 handlers/install.ts）。
  // commandId 用 n.commandId：同一次变化重复提交（上次提交了、没来得及记 install.json）由回执去重；已经发过的（conflict）也算发了。
  // 别的拒绝抛出去：不记新位置，下次启动再提交。
  const installNotice =
    opts.installNotice ??
    (async (n: InstallMovedNotice): Promise<void> => {
      const out = await bus.submit({
        commandId: n.commandId,
        actor: "runtime",
        issuedAt: clock.now(),
        body: { type: "install.moved", payload: { previous: n.previous, current: n.current } },
      });
      if (out.status === "rejected" && out.code !== "conflict") throw new Error(`发不出安装位置变了的通知（install.moved）：${out.code} ${out.message}`);
    });
  // runner 的入口按 layout（m6-spec 4.1）：开发时是 claude-runner 的 src/main.ts，打包后是 app/claude-runner.mjs。
  const bindings: RuntimeBindings = { ...defaultRuntimeBindings, claudeRunnerEntry: () => L.claudeRunnerEntry, ...opts.runtimeBindings };
  const adapterLogger = (tag: string) => ({
    warn: (m: string, d?: Record<string, unknown>) => logger.warn(`[${tag}] ${m}`, d),
    error: (m: string, d?: Record<string, unknown>) => logger.error(`[${tag}] ${m}`, d),
  });
  // 刚装好的 Claude SDK 的入口；没装过就在数据目录里找（m4-spec 5.2）
  let installedClaudeSdk: string | null = null;
  const claudeDeps = (rt: AgentRuntime): ClaudeDriverDeps => ({
    processes: recorder,
    runtime: rt,
    nodePath: L.nodeExe,
    runnerEntry: bindings.claudeRunnerEntry(),
    sdkEntry: installedClaudeSdk ?? bindings.findClaudeSdk(paths.dataDir),
    logger: adapterLogger("claude"),
    // 检测用的 runner 的环境变量：白名单，不联网、不带密钥（m4-spec 9.3），不读当前进程的环境
    probeEnv: externalAgentEnv({ hostEnv, platform, network: false, tmpDir: null }),
    // 检测进程经进程管理器起：登记、放进容器，平台崩溃后重启时按记录清理（第 15 节第 15 条）
    probeSpawn: managedProbeSpawn(processes, rt.id, paths.tmpDir),
  });
  // 检测进程的环境变量：和外部智能体一样按白名单从平台环境取（不联网、不带密钥，m4-spec 9.3），不读当前进程的环境
  const acpDeps = (rt: AgentRuntime): AcpDriverDeps => ({
    processes: recorder,
    runtime: rt,
    logger: adapterLogger("acp"),
    probeEnv: externalAgentEnv({ hostEnv, platform, network: false, tmpDir: null }),
    probeSpawn: managedProbeSpawn(processes, rt.id, paths.tmpDir),
  });
  const antigravityDeps = (rt: AgentRuntime): AntigravityDriverDeps => ({
    processes: recorder,
    runtime: rt,
    logger: adapterLogger("antigravity"),
    baseEnv: hostEnv,
    probeEnv: externalAgentEnv({ hostEnv, platform, network: false, tmpDir: null }),
    probeSpawn: managedProbeSpawn(processes, rt.id, paths.tmpDir),
  });
  // 服务器上的 Codex 条目的驱动和检测（m7-spec 3.2）：机器、实例编号、会话在连接管理里（下面才建，用到时再取）
  const remoteCodexDeps = {
    processes: recorder,
    probeProcesses: codexProbes.processes,
    machine: (id: string) => store.get("machines", id),
    instanceId: () => machines.instanceId(),
    session: (id: string) => machines.get(id)?.current ?? null,
    logger: adapterLogger("codex@remote"),
  };
  // 服务器上的 Claude 条目（m7-spec 8.2）：经助手起 runner，SDK 是服务器自己装的
  // 本机密钥绊线（8.4）：session.open、probe 的 env 不经 proc.spawn，发之前也查一遍
  const remoteClaudeDeps = { ...remoteCodexDeps, logger: adapterLogger("claude@remote"), localSecrets: () => vaultRef?.values() ?? [] };
  // 服务器上的电脑任务环境（m7-spec 11.2）：准备、核对、清理、查看都经助手的 hostEnv.*，本机的数据目录不碰
  const remoteHostEnv = createRemoteHostEnvironments({
    machine: (id) => store.get("machines", id),
    instanceId: () => machines.instanceId(),
    session: (id) => machines.get(id)?.current ?? null,
  });
  const builtinOdjob =
    platform === "win32"
      ? createOdjobProvider({
          dataDir: paths.dataDir,
          ...(L.odjobExe ? { odjobPath: L.odjobExe } : {}),
          hostEnv: hostEnv as NodeJS.ProcessEnv,
        })
      : undefined;
  const builtinDeps = (rt: AgentRuntime): BuiltinDriverDeps => ({
    runtime: rt,
    paths,
    layout: L,
    hostEnv: hostEnv as NodeJS.ProcessEnv,
    platform,
    getSystemChecks: async () => {
      const info = await systemInfo();
      return { checks: info.checks, codexWindowsSandbox: store.system()?.codex.windowsSandbox ?? null };
    },
    hasSecret: (name) => store.secretNames().includes(name),
    processes: recorder,
    home: hostHome,
    sink: bus,
    clock,
    store,
    resolveModel: opts.builtin?.resolveModel ?? ((ref) => resolveDotModel(ref, { vault, settings })),
    streamSimple: opts.builtin?.streamSimple,
    timers: opts.builtin?.timers,
    bwrapPath: opts.builtin?.bwrapPath,
    entryPath: opts.builtin?.entryPath,
    odjobPath: builtinOdjob,
    codexHome: codexHome(),
    claudeConfigDirs: () => claudeConfigDirs(),
    extraDenyRead: () => dataDirSvc.denyReadExtra(),
    redactText,
    logger: adapterLogger("builtin"),
  });
  const drivers = new RuntimeDriverRegistry({
    codex: gatedDriver,
    runtime: (id) => store.get("agentRuntimes", id),
    build: (rt) => {
      if (rt.kind === "claude") return opts.createDrivers?.claude?.(recorder, rt) ?? bindings.createClaudeDriver(claudeDeps(rt));
      if (rt.kind === "builtin") {
        const createFn = bindings.createBuiltinDriver ?? createBuiltinDriver;
        return opts.createDrivers?.builtin?.(recorder, rt) ?? createFn(builtinDeps(rt));
      }
      if (rt.kind === "antigravity") return opts.createDrivers?.antigravity?.(recorder, rt) ?? bindings.createAntigravityDriver(antigravityDeps(rt));
      return opts.createDrivers?.acp?.(recorder, rt) ?? bindings.createAcpDriver(acpDeps(rt));
    },
    // 里程碑 7（m7-spec 3.2、12.3）：服务器上的条目。Codex 按 Linux 建、经助手起，不包 Windows 沙箱的就绪等待；
    // Claude 经助手起服务器上的 runner（8.2）
    buildRemote: (rt) => {
      if (rt.kind === "codex") return createRemoteCodexDriver(rt, remoteCodexDeps);
      if (rt.kind === "claude") return createRemoteClaudeDriver(rt, remoteClaudeDeps);
      throw new EffectFatalError("config_mismatch", `服务器上没有 ${rt.name} 这种条目`);
    },
  });

  const revealSecret = (name: string): string | null => {
    try {
      return vault.reveal(name);
    } catch (e) {
      logger.warn("读密钥失败", { name, error: String(e) });
      return null;
    }
  };
  // 代理记下的上游 401、403（m4-spec 9.2 第 7 条）：API 密钥模式的条目标为 needs_auth。已经是 needs_auth 的、正在提交的不再提交。
  const authReporting = new Set<string>();
  const reportUpstreamAuth = async (runtimeId: string, status: number): Promise<void> => {
    const rt = store.get("agentRuntimes", runtimeId);
    if (!rt || rt.status.state === "needs_auth" || authReporting.has(runtimeId)) return;
    if (rt.kind === "claude" && rt.claude?.auth !== "api_key") return;
    authReporting.add(runtimeId);
    try {
      const r = await bus.submit({
        commandId: `cmd:rtauth:${runtimeId}:${idGen.newId("event")}`,
        actor: "runtime",
        issuedAt: clock.now(),
        body: {
          type: "runtime.probe_result",
          payload: {
            runtimeId,
            status: { ...rt.status, state: "needs_auth", message: `模型接口返回了 ${status}：密钥无效或没有权限，请检查这个条目的密钥`, probedAt: clock.now() },
            reason: "upstream_auth",
          },
        },
      });
      if (r.status === "rejected") logger.warn("记录上游认证失败被拒绝", { runtimeId, message: r.message });
    } finally {
      authReporting.delete(runtimeId);
    }
  };
  const modelProxy = new ModelApiProxy({
    tokens: proxyTokens,
    runtime: (id) => store.get("agentRuntimes", id),
    secret: revealSecret,
    onUpstreamAuthError: (runtimeId, status) => {
      void reportUpstreamAuth(runtimeId, status).catch((e: unknown) => logger.warn("记录上游认证失败出错", { runtimeId, error: String(e) }));
    },
    logger: { warn: (m, d) => logger.warn(`[proxy] ${m}`, d), info: (m, d) => logger.info(`[proxy] ${m}`, d) },
  });
  /** 请求检测一个条目（m4-spec 7.1）：走命令，由决策函数排 runtime.probe 动作（按条目排队）。 */
  const requestRuntimeProbe = async (runtimeId: string, why: string): Promise<void> => {
    const r = await bus.submit({
      commandId: `cmd:rtprobe:${why}:${runtimeId}:${idGen.newId("event")}`,
      actor: "runtime",
      issuedAt: clock.now(),
      body: { type: "runtime.probe", payload: { runtimeId } },
    });
    if (r.status === "rejected") logger.warn("请求检测外部智能体条目被拒绝", { runtimeId, message: r.message });
  };

  const mcp = new McpReportServer({ sink: bus, ids: idGen, clock, paths, logger, redactText: redactText });
  let mcpUrl = "";
  // 各 Claude 条目自己的配置目录（订阅登录时里面有凭据，m4-spec 9.4）
  const claudeConfigDirs = (): string[] =>
    store
      .find("agentRuntimes", { kind: "claude" })
      .map((r) => r.claude?.configDir ?? null)
      .filter((d): d is string => !!d);
  const antigravityConfigDirs = (): string[] =>
    store
      .find("agentRuntimes", { kind: "antigravity" })
      .map((r) => r.antigravity?.configDir ?? null)
      .filter((d): d is string => !!d);
  // 拒绝读取清单加上外部程序的令牌文件目录（m5-spec 5.9，D 块的 denyReadWithClientTokens）。
  // 还在的旧数据目录（带 MOVED-TO.json）整个拒绝读取（m5-spec 10.5 第 8 点，E2）。
  const denyRead = () =>
    denyReadWithClientTokens({
      paths,
      home: hostHome,
      codexHome: codexHome(),
      env: hostEnv,
      platform,
      claudeConfigDirs: claudeConfigDirs(),
      antigravityConfigDirs: antigravityConfigDirs(),
      extra: dataDirSvc.denyReadExtra(),
      warn: (msg, meta) => logger.warn(msg, meta),
    });

  const supervisor = new AgentSupervisor(
    {
      drivers,
      planStartProblem: agent => disablePlans || disableNewGoals || gate.gate() !== "open"
        ? "对话计划已关闭，未启动。" : planLaunchProblem(db, { store, clock, quotas }, agent, disableCoordination),
      configSkill: configSkillPath(L.appDir),
      external: {
        env: ({ network, tmpDir }) => externalAgentEnv({ hostEnv, platform, network, tmpDir }),
        // 私有临时目录（D-170）：和 Codex 的同一个位置；Windows 先不变
        tmpDir: (agentId) => (platform === "win32" ? null : join(paths.tmpDir, "agents", tmpName(agentId))),
        stateDir: (agentId) => agentStateDir(paths.dataDir, agentId),
        modelApi: {
          baseUrl: (runtimeId) => modelProxy.baseUrl(runtimeId),
          issue: (a, g, r) => proxyTokens.issue(a, g, r),
          revokeGeneration: (a, g) => proxyTokens.revokeGeneration(a, g),
          revokeAgent: (a) => proxyTokens.revokeAgent(a),
        },
        secret: revealSecret,
        onOpenFailure: (runtimeId) => {
          void requestRuntimeProbe(runtimeId, "open").catch((e: unknown) => logger.warn("请求检测外部智能体条目失败", { runtimeId, error: String(e) }));
        },
      },
      store,
      sink: bus,
      clock,
      paths,
      output: redactedOutput,
      activity,
      mcp: { url: () => mcpUrl, issueToken: (a, g, m) => mcp.issueToken(a, g, m), revokeAgent: (a) => mcp.revokeAgent(a) },
      processes,
      denyRead,
      agentEnv: (network) => agentEnvFrom(hostEnv, network),
      agentTmpDir: (agentId, preset) => agentTmpDir(paths.tmpDir, platform, agentId, preset),
      // 里程碑 7（m7-spec 3.2、3.4）：服务器上的 Agent 的私有临时目录按服务器的 home 算，经助手建；本机的 fs 不碰
      // 建目录走助手的 fs.mkdirp（3.6 的表）；助手不认这个操作（版本不对）时开会话照 config_mismatch 失败，不白耗重试（remote/dirs.ts）
      // 服务器上的 Agent 的拒绝读取清单、环境、汇报地址（m7-spec 8.4、9.1、5.4），按服务器算，本机的一律不用
      remoteAgents: createRemoteAgentAccess({
        machine: (id) => store.get("machines", id),
        runtime: (id) => store.get("agentRuntimes", id),
        instanceId: () => machines.instanceId(),
        session: (id) => machines.get(id)?.current ?? null,
        forwardPort: (id) => machines.forwardPort(id),
        mcpUrlFor: (machineId, remotePort) => mcp.urlFor({ kind: "remote", machineId, remotePort }),
        logger,
      }),
      remoteDirs: createRemoteAgentDirs({
        home: (machineId) => store.get("machines", machineId)?.facts?.home ?? null,
        instanceId: () => machines.instanceId(),
        session: (machineId) => machines.get(machineId)?.current ?? null,
      }),
      remoteHostEnv,
      redactText: redactText,
      // 按工作区所在的机器取 Git（m7-spec 7.3）：服务器连不上时抛 MachineUnavailableError，不当成"没有 HEAD"
      // （不然 startCommit 会悄悄变空、doc_diff 直接拒绝）。只有 git 自己说没有 HEAD（GitError）才是 null。
      headCommit: async (ws) => {
        const machineId = machineOfWorkspace(store, ws);
        if (machineId === null) {
          try {
            return (await git.repo(ws.path).out(["rev-parse", "--verify", "HEAD"])) || null;
          } catch {
            return null;
          }
        }
        try {
          return (await machines.git(machineId).repo(ws.path).out(["rev-parse", "--verify", "HEAD"])) || null;
        } catch (e) {
          if (e instanceof GitError) return null;
          throw e;
        }
      },
      repairWorkspaceHead: async (ws) => (await cleanTree(git.repo(ws.path), ws.artifacts))?.head ?? null,
      workflowWorkspaceState: async (cwd) => { const repo = git.repo(cwd); return { head: await repo.head(), trackedDirty: (await repo.out(["status", "--porcelain=v1", "--untracked-files=no"])).trim().length > 0 }; },
      logger,
      // 花费记账在后面才建；事件只在 Agent 跑起来以后才来，那时已经建好了。
      onAgentEvent: (agentId, generation, ev) => spend.noteAgentEvent(agentId, generation, ev),
    },
    recorder,
  );

  // 只读本机数据目录下的 outputs/、reports/、info/（m7-spec 7.4）
  const readTextFile = createDataFileReader([paths.outputsDir, paths.reportsDir, infoRootDir(paths.dataDir)]);
  // Dot 读工作区（m7-spec 7.1）：按工作区所在的机器分派；machines 在后面才建，读的时候才用到
  const workspaceIo = { git, store, remote: (machineId: string) => machines.workspaceIo(machineId) };
  const managedContexts = new ManagedContexts(db, store, redactText);
  const resolveBrain = opts.dot?.resolveModel ?? ((ref: ModelRef) => resolveDotModel(ref, { vault, settings }));
  const configChanges = new ConfigChanges({
    db, store, clock, bus, vault, redactText, sessions: gatedSessions, open: () => gate.gate() === "open",
  });
  const managedRuntime = new ManagedRuntime({
    configChanges,
    sink: bus, feed: bus, store, clock, contexts: managedContexts, resolveModel: resolveBrain, redactText,
    ...(opts.dot?.streamSimple ? { streamSimple: opts.dot.streamSimple } : {}),
    enabled: () => !gate.isHeld(),
    isBotAudienceCurrent: (id, audience) => messaging.isBotAudienceCurrent(id, audience),
    consoleSignal: (command, delivery) => privateConsole.questionSignal(command, delivery),
    submitConsoleReply: (command, guard) => bus.submitGuarded(command, guard),
    onError: () => logger.warn("受管会话调用失败，未自动重试"),
  });
  const coordinationRuntime = new CoordinationRuntime({
    db, store, sink: bus, feed: bus, clock, enabled: () => !disableCoordination && !gate.isHeld(),
    onError: () => logger.warn("协调复查暂未完成，将按当前事实补查"),
  });
  const dots = new DotRuntimeManager({
    sink: bus,
    feed: bus,
    store,
    clock,
    ids: idGen,
    randomBytes,
    resolveModel: resolveBrain,
    workspaceRead: workspaceReadFor(workspaceIo),
    docDiff: docDiffFor(workspaceIo),
    readTextFile,
    // info_read 从任务目录的 result.md 读全文；info_search 的 web 问题提交前先去掉已知密钥（m2-spec 4.2、4.5）
    dataDir: paths.dataDir,
    redactText: redactText,
    ...(opts.dot?.streamSimple ? { streamSimple: opts.dot.streamSimple } : {}),
    ...(opts.dot?.retryDelaysMs ? { retryDelaysMs: opts.dot.retryDelaysMs } : {}),
    ...(opts.dot?.timers ? { timers: opts.dot.timers } : {}),
    logger: { warn: (m, d) => logger.warn(`[dot] ${m}`, d as Record<string, unknown>), error: (m, d) => logger.error(`[dot] ${m}`, d as Record<string, unknown>) },
  });

  // 里程碑 5 各块的接线（m5-spec 第 14 节）：写在各块自己模块导出的工厂函数里，这里只调用。E 块改启动顺序时只动这几处。
  const blockDeps: BlockDeps = {
    paths,
    db,
    store,
    bus,
    clock,
    ids: idGen,
    logger,
    processes,
    vault,
    drivers,
    proxyTokens,
    modelProxy,
    output,
    dotOutput,
    settings,
    hostEnv,
    platform,
    denyRead,
    redactText,
    randomBytes,
  };
  // 外部大脑：Codex 的驱动归 A 块，Claude 的归 B 块；还没有时为 null（这种大脑的 Dot 建不出来）。
  let probing: Promise<void> = Promise.resolve();
  const waitForProbe = async () => {
    // 重新检测排队时，等到最后一轮把版本和沙箱都写入后再唤醒 Dot。
    let pending;
    do {
      pending = probing;
      await pending;
    } while (pending !== probing);
  };
  const brains = {
    codex: createCodexDotBrain(blockDeps, { binary: codexBinary, ...(platform === "win32" && { waitForProbe }) }, opts.dotBrains?.codex),
    // Claude 大脑的 runner 也按 layout 起（m6-checks F2 第 4 条：claude-dot.ts 原来的默认值打包后指到 app/main.ts）
    claude: createClaudeDotBrain(blockDeps, { nodePath: L.nodeExe, runnerEntry: L.claudeRunnerEntry, ...opts.dotBrains?.claude }),
  };
  const externalDots = createExternalDots({ ...blockDeps, dots, brains, mcp, ...(opts.dotBrains?.external ? { overrides: opts.dotBrains.external } : {}) });
  const spend = createSpendService(blockDeps);
  const apiTokens = createApiTokenService(blockDeps);

  const probeOnce = async () => {
    // 启动、重新检测、配置变化时重选；决不在沙箱自检与实际调用之间切换程序。
    if (platform === "win32") logger.info("[codex] 本机程序来源", { source: localCodex.refresh() });
    // 先选沙箱实现，app-server 的 readiness 按选出来的实现读（4.4）。
    const sel = await winSandbox.select();
    let p: DriverProbe | null = null;
    let failure: string | null = null;
    try {
      p = await driver.probe();
    } catch (e) {
      failure = `探测失败：${(e as Error).message}`;
    }
    // 探测本身出错时不知道版本和登录状态，不拿 null 冲掉上一次的（免得之后同一版本、一直没登录又发一次通知）。
    const codex = p
      ? { version: p.version, loggedIn: p.loggedIn, models: p.models, message: p.message, versionMessage: p.versionMessage ?? null }
      : { message: failure };
    await bus.submit({
      commandId: `cmd:probe:${idGen.newId("event")}`,
      actor: "runtime",
      issuedAt: clock.now(),
      body: {
        type: "system.status",
        payload: { codex: { ...codex, windowsSandbox: winSandbox.status(sel, p?.windowsSandbox?.readiness ?? null) } },
      },
    });
    // 条目 rt:codex 的检测结果（m4-spec 第 7 节）：条目还没建（runtime.ensure_builtin 之前）时不提交。
    const rt = store.get("agentRuntimes", CODEX_RUNTIME_ID);
    if (rt) {
      const outcome = p ? codexRuntimeStatus(p, driver.capabilities) : probeFailureStatus(rt.status, failure ?? "检测失败");
      const r = await bus.submit({
        commandId: `cmd:rtprobe:codex:${idGen.newId("event")}`,
        actor: "runtime",
        issuedAt: clock.now(),
        body: { type: "runtime.probe_result", payload: { runtimeId: CODEX_RUNTIME_ID, status: { ...outcome, probedAt: clock.now() }, reason: "probe" } },
      });
      if (r.status === "rejected") logger.warn("Codex 条目的检测结果被拒绝", { message: r.message });
      return r.status === "accepted" && !r.duplicate && !!p && outcome.state === "ready";
    }
    return false;
  };
  // 启动、设置改了、初始化完成都会探测，一次跑完再跑下一次。
  const probeForApproval = (): Promise<boolean> => {
    // 马上回到"待定"：在这次选完之前，Agent 打开和项目检查都等着，不用旧的结果（D-165）。
    winSandbox.invalidate();
    const next = probing.then(probeOnce, probeOnce);
    probing = next.then(() => {}, () => {});
    return next;
  };
  const probe = async (): Promise<void> => { await probeForApproval(); };

  const sandboxOptions = async (): Promise<SandboxOptions> => {
    // 等这次探测选好程序和沙箱，再取对应的路径。
    const sandbox = await winSandbox.checkSandbox();
    return { denyRead: denyRead(), codexBinary: codexBinary(), codexHome: codexHome(), hostEnv, redactText, ...sandbox };
  };
  // 信息搜集（m2-spec 第 4 节）：抓取挡住 OpenDots 自己的接口（HTTP 和汇报服务的端口），测试放行回环时也一样。
  const ownPorts = (): number[] => {
    const ports: number[] = [];
    if (app.http) ports.push(app.http.port);
    if (typeof opts.port === "number" && opts.port > 0) ports.push(opts.port);
    // 模型接口代理（m4-spec 9.2）也是 OpenDots 自己的接口
    if (modelProxy.port) ports.push(modelProxy.port);
    if (mcpUrl) {
      try {
        const u = new URL(mcpUrl);
        ports.push(Number(u.port || (u.protocol === "https:" ? 443 : 80)));
      } catch {
        // 地址不对就不加。
      }
    }
    return ports;
  };
  const infoResolveModel = opts.info?.resolveModel ?? ((ref: ModelRef) => resolveDotModel(ref, { vault, settings }));
  const infoDeps: InfoEffectDeps = {
    store,
    sink: bus,
    clock,
    dataDir: paths.dataDir,
    randomBytes,
    resolveModel: infoResolveModel,
    ...(opts.info?.streamSimple ? { streamSimple: opts.info.streamSimple } : {}),
    redact: redactText,
    revealSecret: (name) => vault.reveal(name),
    // HTML 转换的 worker 按 layout（m6-spec 4.3）：打包后是 app/info-worker.mjs
    infoWorker: L.infoWorker,
    env: hostEnv,
    ssrf: { allowLoopbackForTests: opts.info?.allowLoopbackForTests === true, ownPorts },
    ...(opts.info?.lookup ? { lookup: opts.info.lookup } : {}),
    ...(opts.info?.tlsCa ? { tlsCa: opts.info.tlsCa } : {}),
    ...(opts.info?.searchSource ? { searchSource: opts.info.searchSource } : {}),
    // 勾选的 MCP 工具变了：提供者已经记进任务日志、报给运行器（进 info.run 结果的 mcpChanged，决策函数据此通知你），这里只记平台日志
    mcpTools:
      opts.info?.mcpTools ??
      createMcpToolProvider({
        getToken: (name) => vault.reveal(name),
        onToolsChanged: (c) => logger.warn("[info] 勾选的 MCP 工具变了，这次不提供", { infoTaskId: c.infoTaskId, serverId: c.serverId, tools: c.tools }),
      }),
    localTools:
      opts.info?.localTools ??
      // 主目录从平台环境取（hostHome）：场景测试能给一个干净的主目录。
      createLocalToolProvider({ store, denyRead, home: hostHome, env: hostEnv, platform, masterKeyFile: paths.masterKeyFile }),
    ...(opts.info?.timers ? { timers: opts.info.timers } : {}),
    ...(opts.info?.retryDelaysMs ? { retryDelaysMs: opts.info.retryDelaysMs } : {}),
    logger: { warn: (m, d) => logger.warn(`[info] ${m}`, d) },
  };
  // 记忆仓库（m3-spec 3.3）：动作执行器和清除泄露共用一个，按 scope 的锁才管得住两边。
  const memoryRepos = new MemoryRepoWriter({ memoryDir: paths.memoryDir, store });
  // 安装命令（npm 等）的环境：白名单加代理设置（要联网），不带密钥；npm 的源设置照带（m4-spec 4.7、5.2）
  // 每个条目最近一次安装的结果（只在内存里）：GET /runtimes/:id/install 读，网页据 needsChecksumConfirm 请你确认（m4-spec 4.7）
  const lastInstall = new Map<string, RuntimeInstallOutcome>();
  const installEnv = (): Record<string, string> => ({
    ...externalAgentEnv({ hostEnv, platform, network: true, tmpDir: null }),
    ...pickEnv(hostEnv, ["NPM_CONFIG_REGISTRY"]),
  });
  const runtimeHandlers = createRuntimeEffectHandlers({
    store,
    sink: bus,
    clock,
    paths,
    bindings,
    probeCodex: probe,
    // 服务器上的条目（m7-spec 3.2、8.2）：检测经助手；连不上抛 MachineUnavailableError，执行器连上再测
    probeRemote: async (rt, signal) => {
      if (rt.kind === "claude") return probeRemoteClaude(rt, { ...remoteClaudeDeps, ...(signal ? { signal } : {}) });
      if (rt.kind !== "codex") return probeFailureStatus(rt.status, `服务器上没有 ${rt.name} 这种条目`);
      const r = await probeRemoteCodex(rt, remoteCodexDeps);
      return codexRuntimeStatus(r.probe, r.capabilities);
    },
    claudeDeps,
    acpDeps,
    builtinDeps,
    antigravityDeps,
    npm: () => opts.npm ?? defaultNpmCommand(process.execPath, platform),
    fetch: opts.fetch ?? globalThis.fetch,
    spawnInstall: (command, args, o) =>
      processes.runPlatform(command, [...args], {
        cwd: o.cwd,
        env: { ...installEnv(), ...o.env },
        timeoutMs: o.timeoutMs ?? 15 * 60 * 1000,
        ...(o.signal ? { signal: o.signal } : {}),
      }),
    onClaudeSdkInstalled: (entry) => {
      installedClaudeSdk = entry;
      drivers.reloadAll();
    },
    onInstallResult: (runtimeId, outcome) => void lastInstall.set(runtimeId, outcome),
    logger,
    installEnv,
  });
  const acpRegistry = createAcpRegistryCache({ fetchRegistry: () => bindings.fetchAcpRegistry(opts.fetch ?? globalThis.fetch), nowMs: () => clock.nowMs() });
  // 里程碑 7（m7-spec 3.2、3.5）：SSH 服务器的连接管理。本机的 known_hosts、拿指纹的临时目录在数据目录里。
  // 助手单文件按 layout（B1）：打包版 app/remote-helper.mjs，开发版 packages/remote-helper/dist/remote-helper.mjs
  const remoteHelperFile = opts.remote?.helperFile ?? L.remoteHelper;
  const remoteRunnerFile = opts.remote?.runnerFile !== undefined ? opts.remote.runnerFile : L.appDir !== null ? join(L.appDir, "claude-runner.mjs") : null;
  const machines = new MachineRegistry({
    store,
    bus,
    clock,
    logger,
    platform,
    hostEnv: hostEnv as NodeJS.ProcessEnv,
    knownHostsPath: join(paths.dataDir, "remote", "known_hosts"),
    pendingKeysPath: join(paths.dataDir, "remote", "pending_known_hosts"),
    tmpDir: paths.tmpDir,
    // 助手和 claude-runner 一起传（8.2）；没有打包好的 runner（开发时）就不传
    payload: () => loadRemotePayload({ helperFile: remoteHelperFile, runnerFile: remoteRunnerFile, fromSource: L.appDir === null }),
    ...(platform === "win32"
      ? { odjob: createOdjobProvider({ dataDir: paths.dataDir, ...(L.odjobExe ? { odjobPath: L.odjobExe } : {}), hostEnv: hostEnv as NodeJS.ProcessEnv }), dataDir: paths.dataDir }
      : {}),
    redact: redactText,
    newId: () => idGen.newId("event"),
    // 转发（m7-spec 5.2）：服务器上的 Agent 经助手的转发端口连回来的 /mcp，交给汇报服务（不经本机监听、不挂 /p/、/dot-mcp）
    ingress: (req, res, c) => mcp.handleIngress(req, res, c),
    ...(opts.remote?.dialer ? { dialer: opts.remote.dialer } : {}),
    ...(opts.remote?.sshProgram ? { sshProgram: opts.remote.sshProgram } : {}),
    // 第 20 节第 15 题：ssh 程序网页上能改（设置 → 机器 → 本机的 ssh 程序），每次拨号时读
    configuredSshProgram: () => settings().remote.sshProgram,
    ...(opts.remote?.tuning ? { tuning: opts.remote.tuning } : {}),
    // 重连时先等旧连接上没定下来的 process.started；清理结果不报这次连接起的（P1 复核第 1 条）
    remoteProcesses: () => remoteProcesses,
    // 6.4：远端项目的陈旧锁在这台机器每次连上、4.4 的清理确认之后处理；处理完把推迟的写索引的动作提到现在（4.8）
    afterCleanup: async (machineId, { gone }) => {
      await handleRemoteStaleLocks({
        machineId,
        host: machines.host(machineId),
        git: machines.git(machineId),
        store,
        openEffects: () => effectStore.listOpen(),
        gone,
        logger,
      });
    },
    onSettled: (machineId) => executorRef?.wakeMachine(machineId),
  });
  const cloneTracker = new CloneTracker(clock);
  // 里程碑 7（m7-spec 3.2）：动作按工作区所在的机器拿 Git、Host、沙箱参数；null 是本机。
  const gitFor = (machineId: string | null): Git => (machineId === null ? git : machines.git(machineId));
  const hostFor = (machineId: string | null): Host => (machineId === null ? localHost : machines.host(machineId));
  const handlers = createEffectHandlers({
    store,
    paths,
    gitFor,
    hostFor,
    machineSettled: (machineId) => machines.settled(machineId),
    machines: {
      ...machines.handlers(),
      // L1（m7-spec 第 10 节）：在服务器上 clone，进度记在内存里
      "project.clone": createProjectCloneHandler({ store, session: (id) => machines.get(id)?.current ?? null, tracker: cloneTracker, redact: redactText }),
      // A2（m7-spec 8.2）：服务器自己用 npm 装 Claude Agent SDK，装好后把 SDK 并进事实提交（core 跟着重测 Claude 条目）
      "machine.install_sdk": createInstallSdkHandler({
        store,
        session: (id) => machines.get(id)?.current ?? null,
        submitFacts: (machineId, facts) => machines.submitMachineFacts(machineId, facts),
        onProgress: (machineId, line) => logger.info("服务器装 SDK", { machineId, line }),
        redact: redactText,
        localSecrets: () => vaultRef?.values() ?? [],
        logger,
      }),
    },
    remoteHostEnv,
    memory: memoryRepos,
    processes,
    supervisor,
    dots,
    sandbox: (machineId) => {
      if (machineId === null) return sandboxOptions();
      // 服务器上的检查、初始化（6.6、8.3）：codex、CODEX_HOME、环境、拒绝读取、临时目录都按这台机器算，绝不在本机的沙箱里跑
      const machine = store.get("machines", machineId);
      if (!machine) throw new EffectFatalError("other", `服务器 ${machineId} 已经删了，这个动作没做`);
      const instanceId = machines.instanceId();
      if (instanceId === null) throw new MachineUnavailableError(machineId, `服务器 ${machine.name} 还没连上过`);
      return remoteSandboxOptions({
        machine,
        host: hostFor(machineId),
        instanceId,
        claudeConfigDir: store.get("agentRuntimes", remoteRuntimeId("claude", machineId))?.remote?.configDir ?? null,
        // 和 Codex Agent 用同一个 CODEX_HOME（条目的配置目录 → 探测到的 → ~/.codex），拒绝读取清单按它算
        codexHome: remoteCodexHome(machine, store.get("agentRuntimes", remoteRuntimeId("codex", machineId)) ?? null),
        redactText,
      });
    },
    probe,
    runtimes: runtimeHandlers,
    info: infoDeps,
    approvalReview: createApprovalReviewHandler({ store, sink: bus, feed: bus, clock,
      resolveModel: opts.approvalReview?.resolveModel ?? ((ref) => resolveDotModel(ref, { vault, settings })),
      ...(opts.approvalReview?.streamSimple ? { streamSimple: opts.approvalReview.streamSimple } : {}), redact: redactText }),
    redactText,
    ...(winSandbox.setup ? { windowsSandboxSetup: winSandbox.setup } : {}),
  });
  const executor = new EffectExecutor({
    effects: effectStore,
    sink: bus,
    handlers,
    clock,
    maxAttempts: () => settings().executor.maxAttempts,
    canStart: (effect) => hostEffectWriteBlockers(store, effect).length === 0 && workflowEffectBlockers(store, effect.body).length === 0,
    machineOf: (effect) => effectMachineId(store, effect),
    ...(opts.executor?.backoff ? { backoff: opts.executor.backoff } : {}),
    ...(opts.executor?.scheduler ? { scheduler: opts.executor.scheduler } : {}),
    logger,
  });
  executorRef = executor;

  const wdScheduler = opts.watchdog ? opts.watchdog.scheduler : undefined;
  const timers = new Timers({ store, sink: bus, clock, feed: bus, ...(wdScheduler ? { scheduler: wdScheduler } : {}), logger });
  const watchdog = opts.watchdog === false ? null : new Watchdog({ store, sink: bus, clock, activity, settings,
    onPatrolCheck: (dotId, minutes, inherited) => configChanges.observePatrol(dotId, minutes, inherited), ...(wdScheduler ? { scheduler: wdScheduler } : {}), logger });
  const offs: (() => void)[] = [];

  const nodeVersion = opts.selfCheck?.nodeVersion ?? process.versions.node;
  const checkGit = async (): Promise<{ ok: boolean; message: string }> => {
    try {
      return { ok: true, message: (await git.requireGit238()).raw };
    } catch (e) {
      return { ok: false, message: (e as Error).message };
    }
  };
  /** 启动自检（D-112、6.1）：Node、FTS5、git 有一项不满足就不启动。 */
  const selfCheck = async () => {
    const problems = startupProblems({ nodeVersion, fts5: fts5Available(db), trigram: fts5TrigramAvailable(db), git: await checkGit() });
    // 记忆目录可写（m3-spec 8.8 第 3 条）：记忆的 git 仓库写在这里。
    const memDir = memoryDirProblem(paths.memoryDir);
    if (memDir) problems.push(memDir);
    // Argon2 的试算（m5-spec 9.3）：默认模式下不通过只在网页上标"这个 Node 不支持"；口令模式下不通过就拒绝启动。
    const argonProblem = await argon2Problem(argon2);
    vault.setArgon2Supported(argonProblem === null);
    if (argonProblem && vault.mode() === "passphrase") problems.push(argonProblem);
    if (problems.length > 0) throw new StartupCheckError(problems);
  };

  const systemInfo = async (): Promise<SystemInfo> => {
    const g = await checkGit();
    const sys = store.system();
    const s = settings();
    return {
      version: VERSION,
      // 关口和密钥库（m5-spec 10.8）：网页解锁后等这里报告关口打开再刷新
      gate: gate.gate(),
      vault: { mode: vault.mode(), state: vault.isLocked() ? "locked" : "unlocked" },
      dataDir: paths.dataDir,
      dataDirInfo: dataDirSvc.info(),
      platform,
      checks: {
        node: { version: nodeVersion, ok: nodeVersionOk(nodeVersion) },
        sqlite: { version: sqliteVersion(db), fts5: fts5Available(db), trigram: fts5TrigramAvailable(db) },
        git: { version: g.message, ok: g.ok },
      },
      codex: {
        version: sys?.codex.version ?? null,
        loggedIn: sys?.codex.loggedIn ?? null,
        models: sys?.codex.models ?? [],
        windowsSandbox: sys?.codex.windowsSandbox ?? null,
        message: sys?.codex.message ?? null,
      },
      maxConcurrentAgents: s.maxConcurrentAgents,
      runningAgents: store.find("agents", { status: ["starting", "running", "waiting", "finishing", "stopping"] }).length,
      // 外部智能体条目和检测结果（m4-spec 7.3、11.1）：已有的加上还没补齐的内置条目
      runtimes: listRuntimes(store, clock.now()),
      // 里程碑 6（m6-spec 10.1）：安装方式和位置（按 layout 和 build.json）、托盘（控制通道）、全局暂停的标记。
      install: installInfo(L),
      tray: opts.trayInfo?.() ?? { connected: false, trayVersion: null },
      paused: store.platformState("paused"),
    };
  };

  let counter = 0;

  // ---------- 启动（m5-spec 9.9）：startLocked() 做第 1～4 步，unlock() 做第 6 步 ----------
  let firstStart = false;
  let cleanedIds: string[] = [];
  let lockedStage: Promise<void> | null = null;
  let unlocking: Promise<void> | null = null;
  let quiescing: Promise<void> | null = null;
  let stopping: Promise<void> | null = null;
  // quiesce()（stop() 也经过它）开始以后为 true：第 6 步不再启动任何东西，到下一个检查点就停下（审查 E1-QUIESCE-DURING-STEP6）
  let quiesceRequested = false;
  const stillStarting = (): void => {
    if (quiesceRequested) throw new StartInterrupted();
  };
  // 第 6 步做完时 resolve、失败时 reject（main.ts 和测试等它）。先挂一个空的 catch：没人等的时候失败不算没处理的拒绝。
  let resolveOpen!: () => void;
  let rejectOpen!: (e: unknown) => void;
  const opened = new Promise<void>((res, rej) => {
    resolveOpen = res;
    rejectOpen = rej;
  });
  opened.catch(() => {});
  let resolveRestart!: (r: RestartRequest) => void;
  const restartRequested = new Promise<RestartRequest>((res) => (resolveRestart = res));
  let restartRequest: RestartRequest | null = null;

  /** 第 1～4 步。 */
  const runLockedStage = async (): Promise<void> => {
    // 资源在哪（m6-spec 4.6）：安装目录、channel、Node 版本、架构、commit。
    logger.info("layout", layoutLogFields(L));
    // 1. 启动自检，不通过就不动任何东西（实例锁在 createOpenDots 里已经拿到，旧主密钥也已经搬好，开库、迁移、投影也已经做完）。
    await selfCheck();
    firstStart = store.lastSequence() === 0;
    // 3. 清理残留进程（m1-spec 5.8 第 1 步），完成前不启动任何 Agent。这一步不用密钥，也不提交命令。
    const leftovers = store.find("processes", { status: "running" });
    const cleaned = await processes.cleanupLeftovers(leftovers).catch((e: unknown) => {
      logger.error("清理残留进程失败", { error: String(e) });
      return [] as string[];
    });
    cleanedIds = cleaned;
    // 只有后端确认了平台的 git 都已结束才算（6.7）；进程组方式（macOS、Linux 的回退）确认不了，一个锁都不删。
    const platformGitDead = await processes.cleanupPlatformContainer().then(
      (confirmed) => {
        if (!confirmed) logger.info("这种进程隔离方式确认不了崩溃前平台的 git 都已结束，工作区里的锁文件一律不删");
        return confirmed;
      },
      (e: unknown) => {
        logger.warn("清理平台容器失败", { error: String(e) });
        return false;
      },
    );
    // 再按 6.7 处理平台自己留下的锁文件（同在第 1 步，Agent 还没启动）。
    await handleStaleLocksOnStart({
      git,
      store,
      openEffects: () => effectStore.listOpen(),
      worktreesDir: paths.worktreesDir,
      unconfirmed: leftovers.filter((p) => !cleaned.includes(p.id)),
      ended: leftovers.filter((p) => cleaned.includes(p.id)),
      platformGitDead,
      bootWallMs,
      logger,
    }).catch((e: unknown) => logger.error("处理残留的锁文件失败", { error: String(e) }));
    // 4. 起 HTTP（关口没开：命令回 423 或 503，读接口照常）。
    if (opts.port !== undefined && opts.port !== null) await startHttp(opts.port);
  };

  const chat: import("./http/goal-preview.ts").PrivateChat = (...args) => privateChat(
    { store, clock, sink: bus, ids: idGen, gate: () => gate.gate() }, goalPlanner)(...args);
  const privateConsole = new PrivateConsole({
    chat,
    messaging: () => messaging,
    db, vault, store, clock, bus, redact: redactText, open: () => gate.gate() === "open",
    plan: (prompt, commandId, scope, signal, authorized, chief) => planGoal(
      { store, clock, sink: bus, ids: idGen, goalPlanner, gate: () => gate.gate() },
      { prompt, commandId, scope }, signal, authorized, id => id === chief),
  });
  store.permitCurrent = (commandId, dotId) => {
    const bot = /^cmd:bot:(bot:[a-f0-9]{64}):[a-f0-9]{64}$/.exec(commandId);
    return bot ? messaging.isBotAudienceCurrent(dotId, bot[1]!) : privateConsole.permitCurrent(commandId, dotId);
  };
  const experiences = new ExperienceService({ db, store, clock, redact: redactText,
    enabled: () => hostEnv.OPENDOTS_DISABLE_EXPERIENCE !== "1" });
  const goalReceipts = new GoalReceipts(db, clock);
  let receiptCleanup: ReturnType<typeof setInterval> | undefined;
  const dialogueQueue = new FairQueue(2, 8, 32);
  const goalPlanner: GoalPlanner = {
    receipts: goalReceipts,
    external: externalAnswers({ brains, store, tmpDir: paths.tmpDir, modelProxy,
      credentialRevision: name => db.get<{ revision: string }>("SELECT hex(nonce) AS revision FROM secrets WHERE secret_id=?", name)?.revision ?? null }),
    disablePlans,
    disableDialogue: hostEnv.OPENDOTS_DISABLE_DIALOGUE === "1",
    disableNewGoals,
    disableCoordination,
    resolveModel: opts.dot?.resolveModel ?? ((ref) => resolveDotModel(ref, { vault, settings })),
    streamSimple: opts.dot?.streamSimple, redact: redactText,
  };
  const messaging = createMessaging({
    chat,
    db, vault, store, clock, bus, redact: redactText, open: () => gate.gate() === "open",
    plan: (prompt, key, signal, authorized, allowed) => planGoal(
      { store, clock, sink: bus, ids: idGen, goalPlanner, gate: () => gate.gate() },
      { prompt, commandId: "private:" + key }, signal, authorized, allowed),
  });
  const quotas = new QuotaService({
    store, clock, redact: redactText, reveal: name => vault.reveal(name),
    credentialRevision: name => db.get<{ revision: string }>("SELECT hex(nonce) AS revision FROM secrets WHERE secret_id=?", name)?.revision ?? null,
    open: () => gate.gate() === "open" && !vault.isLocked(),
    verifiedCodex: (rt, signal) => readLocalQuota("codex", {
      platform, sandbox: winSandbox.effective(), binary: codexBinary(),
      env: appServerEnv({ baseEnv, codexHome: codexHome() }),
      spawn: managedProbeSpawn(codexProbes.processes, rt.id, paths.tmpDir),
      verification: { loginTracker: codexIdentity, expected: rt.status.loginGeneration! },
    }, signal),
    runtime: (rt, signal) => readLocalQuota(rt.kind, {
      platform, sandbox: winSandbox.effective(),
      binary: rt.kind === "codex" ? codexBinary() : rt.antigravity?.executable ?? null,
      env: rt.kind === "codex" ? appServerEnv({ baseEnv, codexHome: codexHome() })
        : externalAgentEnv({ hostEnv, platform, network: true, tmpDir: paths.tmpDir }),
      spawn: managedProbeSpawn(codexProbes.processes, rt.id, paths.tmpDir),
    }, signal),
  });
  const watches = new WatchService({ db, store, clock, redact: redactText,
    open: () => gate.gate() === "open" && !vault.isLocked(),
    enabled: hostEnv.OPENDOTS_DISABLE_WATCHES !== "1", quota: () => quotas.watchOverview() });
  const startHttp = async (requestedPort: number): Promise<void> => {
    const port = requestedPort === 0 ? await freePort() : requestedPort;
    const pairing = new PairingManager({ port, clock });
    const httpApp = createHttpApp({
      quotas, watches, experiences,
      configChanges,
      managedContexts,
      privateConsole,
      messaging,
      goalPlanner,
      dialogueQueue,
      activityDb: hostEnv.OPENDOTS_DISABLE_ACTIVITY === "1" ? undefined : db,
      sink: bus,
      feed: bus,
      output,
      dotOutput,
      store,
      clock,
      ids: idGen,
      vault,
      // 静默以后（maintenance）不更新网页会话的最后使用时间：库里不再写（m5-spec 10.3 第 2 步）
      sessions: gatedSessions,
      pairing,
      systemInfo,
      port,
      readTextFile,
      hostEnvironment: async (agent) => {
        const env = agent.hostEnvironment!;
        const machineId = agent.machineId ?? null;
        let inspected: Awaited<ReturnType<typeof inspectHostEnvironment>>;
        try {
          // 服务器上的电脑任务经助手的 hostEnv.view 现查（m7-spec 11.2）
          inspected = machineId !== null ? await remoteHostEnv.inspect(machineId, agent.id, env.generation) : await inspectHostEnvironment(paths.dataDir, agent.id, env.generation);
        } catch (e) {
          if (machineId === null || !isMachineUnavailableError(e)) throw e;
          // 连不上：照快照的状态写，不给路径和占用，写明哪台机器连不上（网页另写一段提示，m7-spec 13.2）
          const name = store.get("machines", machineId)?.name ?? machineId;
          return {
            agentId: agent.id,
            environmentGeneration: env.generation,
            state: env.state,
            path: null,
            workPath: null,
            outputPath: null,
            bytes: null,
            error: env.error ?? `机器 ${name} 现在连不上`,
            unreachableMachine: name,
          };
        }
        const valid = inspected.state === "ready";
        return {
          agentId: agent.id,
          environmentGeneration: env.generation,
          state: env.state === "ready" ? inspected.state : env.state,
          path: valid ? inspected.root : null,
          workPath: valid ? inspected.cwd : null,
          outputPath: valid ? inspected.outputDir : null,
          bytes: inspected.bytes,
          error: env.error ?? inspected.error,
        };
      },
      acpRegistry,
      modelUsage: (agentId) => modelProxy.usageOf(agentId),
      lastInstall: (runtimeId) => lastInstall.get(runtimeId) ?? null,
      projectClones: (machineId) => cloneTracker.list(machineId),
      sandboxProbeFailure: (machineId) => machines.sandboxProbeFailure(machineId),
      // 小程序 opendots-mcp 的位置（m5-spec 5.9）：GET /api-tokens 带上，网页拼命令用。路径不会变，算一次
      mcpShim: shimInfo,
      // 先让各 Dot 停下、排着队的命令提交完，再改写；改写后各 Dot 按数据库重建，内存里不留旧值（D-134 第 5 点）。
      purgeLeak: (commandId, input) =>
        dots.purgeLeak(commandId, async () => {
          await managedRuntime.cancel();
          await bus.idle();
          // 和下方数据库改写同步进行，中间不让新卡片或提案读到清除前的内容。
          messaging.invalidateContent();
          privateConsole.invalidateContent();
          goalReceipts.invalidate();
          const filter = (text: string) => input.values.some(v => v && text.includes(v)) ? "[已清除]" : redactText(text);
          watches.purge(filter);
          experiences.purge(filter);
          return purgeLeakEverywhere(db, vault, paths, input, memoryRepos, logger);
        }),
      purgeSettled: (commandId) => dots.purgeSettled(commandId),
      // 服务器上的项目经助手的 ws.probeProject（m7-spec 2.4、7.1）；git 低于 2.38 不让登记（第 20 节第 5 题）
      probeForApproval,
      probeProject: (root, machineId) => {
        if (machineId === null) return probeProjectDir(git, root);
        const m = store.get("machines", machineId);
        if (!m) return Promise.resolve({ isGitRepo: false, defaultBranch: "main", problem: `服务器 ${machineId} 不存在` });
        return probeRemoteProjectDir(machines.workspaceIo(machineId), m.facts?.distro ?? null, root);
      },
      // settings.info.allowedDirs 的核对（m2-spec 4.6）。
      checkSettingsPatch: (patch) =>
        checkInfoSettingsPatch(patch, { dataDir: paths.dataDir, home: hostHome, masterKeyFile: paths.masterKeyFile, platform }),
      infoProbes: createInfoProbes({
        settings,
        revealSecret: (name) => vault.reveal(name),
        env: hostEnv,
        redact: redactText,
        resolveModel: infoResolveModel,
        streamSimple: async () => opts.info?.streamSimple ?? (await import("@earendil-works/pi-ai/compat")).streamSimple,
        ...(opts.info?.searchSource ? { searchSource: opts.info.searchSource } : {}),
        // 不给时连上设置里的服务列出工具（info/probes.ts 的 mcpToolsProbe），令牌从密钥库取
        ...(opts.info?.listMcpTools ? { mcpTools: opts.info.listMcpTools } : {}),
        ...(opts.info?.tlsCa ? { tlsCa: opts.info.tlsCa } : {}),
      }),
      // /info-tasks/:id/log、/pages、/pages/:n 只读这里面的文件（InfoTask.logFile 相对数据目录）
      infoDir: infoRootDir(paths.dataDir),
      // /info-tasks/:id/pages 列出实际存下的网页（抓取失败的不存，编号可能不连续）
      listDir: (dir) => readdir(dir),
      staticDir: opts.staticDir ?? null,
      // Dot 列表上的窗口和压缩触发点（m3-spec 7.1、9.1）：换了 Dot 的模型解析（测试里的 faux）时按它算，和 DotRuntime 用的一样；
      // 不换时 HTTP 层按 resolveDotModel 的办法查内置目录（builtinContextWindow），不取密钥。
      ...(opts.dot?.resolveModel ? { contextWindowOf: contextWindowVia(opts.dot.resolveModel) } : {}),
      // 里程碑 5：A、D 块的接线；关口（E 块，m5-spec 10.8）。
      externalDots,
      apiTokens,
      gate: () => gate.gate(),
      dataDir: dataDirSvc,
      // 密钥库正在切换时写入、删除密钥回 409（m5-spec 9.7）
      vaultBusy: () => vault.isBusy(),
      vaultControl: vault,
      logger,
    });
    app.http = await startHttpServer(httpApp, port);
    app.pairing = pairing;
  };

  /** 启动第 6 步一开始：补记 vault.record（9.6、9.8），解锁过的提交 vault.unlocked（9.10）。 */
  const submitVaultStartupCommands = async (): Promise<void> => {
    let rec = pendingVaultRecord;
    // 重置过（忘了口令）的，库里已经是新的 keyId，启动时算的补记不再适用
    if (rec.kind !== "none" && rec.keyId !== vault.keyId()) rec = { kind: "none" };
    if (rec.kind === "record_if_decryptable") {
      const bad = vault.undecryptableNames();
      if (bad.length > 0) {
        logger.warn("有密钥用现在的主密钥解不开，没有记下主密钥编号：在网页上删掉或重新录入它们", { names: bad });
        rec = { kind: "none" };
      } else rec = { kind: "record", keyId: rec.keyId, mode: rec.mode, reason: "record" };
    }
    if (rec.kind === "record") {
      const out = await bus.submit({
        commandId: `cmd:vault:startup-record:${startedAt}`,
        actor: "runtime",
        issuedAt: clock.now(),
        body: { type: "vault.record", payload: { keyId: rec.keyId, mode: rec.mode, reason: rec.reason } },
      });
      if (out.status === "rejected") logger.warn(`记下密钥库的状态被拒绝：${out.message}`);
    }
    if (unlockedAttempts !== null) {
      const out = await bus.submit({
        commandId: `cmd:vault:unlocked:${startedAt}`,
        actor: "runtime",
        issuedAt: clock.now(),
        body: { type: "vault.unlocked", payload: { failedAttempts: unlockedAttempts } },
      });
      if (out.status === "rejected") logger.warn(`记下解锁被拒绝：${out.message}`);
    }
  };

  /** 第 6 步（m5-spec 9.9），从 m1-spec 5.8 第 2 步接着做。 */
  const runOpenStage = async (): Promise<void> => {
    // 每启动一样东西之前查一次：quiesce()、stop() 开始以后不再启动任何东西（审查 E1-QUIESCE-DURING-STEP6）
    stillStarting();
    // 密钥库的补记（m5-spec 9.6、9.8）和这次解锁（9.10）：锁定时提交不了命令，到这里才提交。
    await submitVaultStartupCommands();
    stillStarting();
    // 1. 搬过家的善后（m5-spec 10.5：对账之前、密钥库已解锁时；E2）。
    await dataDirSvc.aftercare();
    stillStarting();
    // 2. 对账（5.8 第 2–8 步）。
    const rec = await bus.submit({
      commandId: ids.reconcile(startedAt),
      actor: "runtime",
      issuedAt: clock.now(),
      body: { type: "runtime.reconcile", payload: { startedAt, cleanedProcessIds: cleanedIds, firstStart } },
    });
    if (rec.status === "rejected") logger.error(`重启对账被拒绝：${rec.message}`);
    // 上次清除泄露没把记忆仓库重建完就退出了：执行器启动之前先重建完（m3-spec 3.7），失败的留着，下次提交或再清除时接着做。
    await rebuildReposAfterPurge(db, memoryRepos, new Set()).then(
      (r) => {
        if (r.rebuilt > 0) logger.info(`重建了 ${r.rebuilt} 个上次清除泄露时没重建完的记忆仓库`);
        if (r.failed.length > 0) logger.warn("上次清除泄露时没重建完的记忆仓库，这次还是没重建成", { failed: r.failed });
      },
      (e: unknown) => logger.warn("重建上次清除泄露时没重建完的记忆仓库失败", { error: String(e) }),
    );
    // 数据目录里有、读模型里没有的记忆仓库目录不动，只记日志（m3-spec 8.8 第 1 条）。
    try {
      const orphans = memoryRepos.orphanDirs(new Set(store.find("memoryRepos", {}).map((r) => r.id)));
      if (orphans.length > 0) logger.warn("记忆目录里有读模型不认识的仓库，没有动它们", { dirs: orphans });
    } catch (e) {
      logger.warn("检查记忆目录失败", { error: String(e) });
    }
    // 外部智能体的状态目录（m4-spec 4.2、5.3）：只留还没归档的 Agent 的，归档时没删成的在这里补删。
    await cleanupAgentStateDirsOnStart(
      paths.dataDir,
      store.find("agents", {}).filter((a) => a.status !== "archived").map((a) => a.id),
      (dir, e) => logger.warn("清理智能体状态目录失败", { dir, error: String(e) }),
    ).catch((e: unknown) => logger.warn("清理智能体状态目录失败", { error: String(e) }));
    // 私有临时目录的残留（D-170）：检查的全删；Agent 的只留还没归档的。
    await cleanupTmpOnStart(
      paths.tmpDir,
      store.find("agents", {}).filter((a) => a.status !== "archived").map((a) => a.id),
      (dir, e) => logger.warn("清理临时目录失败", { dir, error: String(e) }),
    ).catch((e: unknown) => logger.warn("清理临时目录失败", { error: String(e) }));
    // MCP 服务要在 Agent 启动前起来；Dot 要在执行器跑 dot.wake 之前恢复（3.10）。
    stillStarting();
    mcpUrl = (await mcp.start()).url;
    // 模型接口代理也要在 Agent 启动前起来（m4-spec 9.2）。
    stillStarting();
    await modelProxy.start();
    // 花费的记账（C 块）跟着代理起来。
    stillStarting();
    await spend.start();
    stillStarting();
    // 条目改了配置、删了：扔掉缓存的驱动，下次开会话时按新的建（m4-spec 2.5）。
    offs.push(
      bus.subscribe((e) => {
        if (e.body.type === "settings.updated") quotas.sync();
        if (e.body.type === "secret.updated") quotas.changed(e.body.payload.name);
        if (e.body.type === "settings.updated" || e.body.type === "runtime.updated" || e.body.type === "runtime.deleted" || e.body.type === "dot.updated") quotas.changed();
        if (/^(?:settings|secret|runtime|dot|machine|project|account)\.(?:updated|deleted|archived)$/.test(e.body.type)) watches.revalidate();
        if (e.body.type === "runtime.updated") drivers.reload(e.body.payload);
        else if (e.body.type === "runtime.deleted") drivers.forget(e.body.payload.id);
      }),
    );
    // 补齐三个内置条目（m4-spec 13.1），在检测之前。
    const builtin = await bus.submit({ commandId: `cmd:rtbuiltin:${startedAt}`, actor: "runtime", issuedAt: clock.now(), body: { type: "runtime.ensure_builtin", payload: {} } });
    if (builtin.status === "rejected") logger.warn(`补齐内置的外部智能体条目被拒绝：${builtin.message}`);
    const catalog = await bus.submit({ commandId: `cmd:catalogbuiltin:${startedAt}`, actor: "startup", issuedAt: clock.now(), body: { type: "catalog.ensure_builtin", payload: {} } });
    if (catalog.status === "rejected") logger.warn(`补齐内置技能和模型资料被拒绝：${catalog.message}`);
    stillStarting();
    await dots.start();
    managedRuntime.start();
    if (!disableCoordination) coordinationRuntime.start();
    // 外部大脑的 Dot（A 块，m5-spec 2.14）：和 pi 的 Dot 一样，在执行器跑 dot.wake 之前恢复。
    stillStarting();
    await externalDots.start();
    stillStarting();
    offs.push(connectActivity({ activity, clock, events: bus, output }));
    await executor.recoverOnStart();
    stillStarting();
    // 先发起就绪检查（沙箱回到"待定"），再启动执行器：恢复出来的项目检查和 Agent 打开会等这次选完（D-165），
    // 其他动作照常跑；不是 Windows 时不用等。
    const firstProbe = probe();
    void firstProbe.catch((e: unknown) => logger.warn("探测 Codex 失败", { error: String(e) }));
    // 启动时检测所有启用的条目（m4-spec 7.1）；Codex 由上面的 probe() 检测。
    for (const rt of store.find("agentRuntimes", { enabled: true })) {
      stillStarting();
      if (rt.kind !== "codex") await requestRuntimeProbe(rt.id, "start").catch((e: unknown) => logger.warn("请求检测外部智能体条目失败", { runtimeId: rt.id, error: String(e) }));
    }
    stillStarting();
    executor.start();
    timers.start();
    receiptCleanup = setInterval(() => {
      if (!sessionWritesAllowed()) return;
      try { goalReceipts.prune(); }
      catch { logger.warn("清理过期规划回执失败，将在下一次重试"); }
    }, 60_000).unref();
    watchdog?.start();
    // 里程碑 7（m7-spec 2.8、4.10）：重启前记成连着的服务器先记成连不上，再自动连。不等连上。
    stillStarting();
    await machines.start().catch((e: unknown) => logger.warn("启动服务器的连接管理失败", { error: String(e) }));
    // 令牌在服务端的部分（D 块）：关口打开之前（关口没开时外部程序的请求在认证之前就挡掉了）。
    await apiTokens.start();
    // 换了安装位置、有生效的令牌：提醒你重新复制 opendots-mcp 的命令（m6-spec 4.9 第 2 点）。不挡启动。
    stillStarting();
    await checkInstallLocation({
      configDir: masterKeyConfigDir({ env: hostEnv, platform, home: hostHome }),
      current: { nodeExe: shimInfo().nodePath, mcpShim: shimInfo().scriptPath },
      platform,
      now: clock.now(),
      hasActiveTokens: () => store.find("apiTokens", { status: "active" }).some((t) => t.expiresAt === null || Date.parse(t.expiresAt) > clock.nowMs()),
      notify: installNotice,
      logger,
    });
    // 最后一步期间开始静默的，也算被打断（不打开关口，whenOpen() 不 resolve）
    stillStarting();
  };

  /** 静默：stop() 去掉关 HTTP、关数据库、放实例锁（m5-spec 10.3 第 2 步）。 */
  const runQuiesce = async (dialogueDrained: Promise<void>): Promise<void> => {
    // 关口在 quiesce() 里已经设为 maintenance，第 6 步也已经停下。
    // 密钥库正在切换的（改口令、开启、关闭、轮换）：写 .next、提交、改名那一段等它做完；还在算 Argon2 的算完自己放弃。
    // 之后不再开始新的解锁、切换、重置（审查 E1-KF-1）。要在 bus.idle() 之前：那一段还要提交命令。
    await vault.settle();
    clearInterval(receiptCleanup);
    await watchdog?.stop();
    timers.stop();
    for (const off of offs.splice(0)) off();
    // 先停令牌服务：正在等的 opendots_wait、事件流先收到"OpenDots 正在关闭"（m5-spec 5.8）。
    await apiTokens.stop().catch((e: unknown) => logger.warn("关闭令牌服务失败", { error: String(e) }));
    // Codex 的检测：关上入口、结束正在跑的那一步，再限时等这次检测跑完（之后每一步都起不来，很快就返回）。
    // 要在下面按记录结束进程之前：不然结束了当前一步，它接着起的下一步不在那一轮里（审查 P1）。
    await codexProbes.close();
    await Promise.race([probing, new Promise<void>((r) => setTimeout(r, CODEX_PROBE_SETTLE_MS).unref())]);
    // 不再认领动作，结束所有子进程（不然 Codex 会在没人管的情况下接着跑）。
    await executor.stop({ abort: true });
    await coordinationRuntime.stop();
    await managedRuntime.stop();
    await dots.stop().catch(() => {});
    await externalDots.stop().catch((e: unknown) => logger.warn("关闭外部大脑的 Dot 失败", { error: String(e) }));
    for (const p of store.find("processes", { status: "running" })) {
      await processes.terminate(p.id, "restart_cleanup").catch((e: unknown) => logger.warn("关闭时结束进程失败", { processId: p.id, error: String(e) }));
    }
    // 里程碑 7（m7-spec 2.8、4.10）：每条服务器连接关 stdin（助手读到 EOF 结束所有进程），最多等 10 秒，再关 ssh。
    await machines.shutdown().catch((e: unknown) => logger.warn("关闭服务器连接失败", { error: String(e) }));
    await processes.cleanupPlatformContainer().catch(() => {});
    await processes.releaseInstance?.().catch(() => {});
    await mcp.stop().catch(() => {});
    await dialogueDrained;
    await spend.stop().catch((e: unknown) => logger.warn("关闭花费记账失败", { error: String(e) }));
    await modelProxy.stop().catch(() => {});
    // 已经收到的适配器事件提交完，之后不再提交任何命令
    await supervisor.idle().catch(() => {});
    await bus.idle();
    commandsBlocked = true;
  };

  /** 模拟崩溃：不提交任何结果、不结束子进程，HTTP 和数据库直接关掉。 */
  const crashStop = async (): Promise<void> => {
    gate.stopped();
    watches.stop();
    experiences.stop();
    quotas.stop();
    privateConsole.stop();
    messaging.stop();
    clearInterval(receiptCleanup);
    await watchdog?.stop();
    timers.stop();
    for (const off of offs.splice(0)) off();
    if (app.http) await app.http.close().catch(() => {});
    app.http = null;
    machines.kill();
    await executor.stop({ abort: true });
    await coordinationRuntime.stop();
    await managedRuntime.stop();
    await dots.stop().catch(() => {});
    await externalDots.stop({ crash: true }).catch(() => {});
    await apiTokens.stop({ crash: true }).catch(() => {});
    await mcp.stop().catch(() => {});
    await spend.stop({ crash: true }).catch(() => {});
    await modelProxy.stop().catch(() => {});
    db.close();
    vault.close();
    // 真的崩溃时进程没了，操作系统会放掉锁；这里照样放掉。
    lock.release();
  };

  const app: OpenDots = {
    paths,
    db,
    store,
    bus,
    executor,
    supervisor,
    dots,
    mcp,
    processes,
    vault,
    output,
    driver,
    drivers,
    modelProxy,
    proxyTokens,
    externalDots,
    spend,
    machines,
    apiTokens,
    git,
    gitFor,
    hostFor,
    clock,
    ids: idGen,
    startedAt,
    webSessions,
    http: null,
    pairing: null,
    gateControl: gate,
    dataDirService: dataDirSvc,
    gate: () => gate.gate(),
    moving: () => dataDirSvc.moving,
    restartRequested,

    startLocked() {
      lockedStage ??= runLockedStage();
      return lockedStage;
    },

    async unlock() {
      if (unlocking) return unlocking;
      if (!lockedStage) throw new Error("先做完 startLocked() 再 unlock()");
      await lockedStage;
      if (unlocking) return unlocking;
      // 这两种拒绝不算第 6 步失败：不记下来，放开以后还能再调
      if (gate.isHeld()) throw new Error(`还有挡着的，不能接着启动：${gate.gate()}`);
      if (gate.phase() !== "starting") throw new Error("服务已经在关闭，不再接着启动");
      unlocking = (async () => {
        try {
          await runOpenStage();
        } catch (e) {
          // 被 quiesce()、stop() 打断：不算失败（whenOpen() 不 reject，也不 resolve），已经起来的由 quiesce() 停掉
          if (e instanceof StartInterrupted) return;
          rejectOpen(e);
          throw e;
        }
        // 启动途中有人关了服务（stop、quiesce）：不再打开关口
        if (gate.phase() !== "starting") return;
        gate.open();
        quotas.sync();
        watches.start();
        messaging.start();
        resolveOpen();
      })();
      return unlocking;
    },

    async start() {
      await app.startLocked();
      if (!gate.isHeld()) await app.unlock();
    },

    whenOpen: () => opened,

    quiesce() {
      quiescing ??= (async () => {
        // 同步设好：之后 unlock() 不再开始第 6 步，正在做的到下一个检查点停下
        quiesceRequested = true;
        gate.quiesce();
        const dialogueDrained = dialogueQueue.stop();
        watches.stop();
        experiences.stop();
        quotas.stop();
        privateConsole.stop();
        messaging.stop();
        // 等第 6 步停下来再停各个服务：quiesce() 返回以后不会再有东西启动
        if (unlocking) await unlocking.catch(() => {});
        await runQuiesce(dialogueDrained);
      })();
      return quiescing;
    },

    stop(o = {}) {
      if (o.crash) {
        stopping ??= crashStop();
        return stopping;
      }
      stopping ??= (async () => {
        try {
          // 还在做第 6 步的：quiesce() 让它在下一个检查点停下、等它停下，再静默
          await app.quiesce();
        } finally {
          await dialogueQueue.stop();
          if (app.http) await app.http.close().catch(() => {});
          app.http = null;
          gate.stopped();
          try {
            db.close();
          } finally {
            // 主密钥清零（m5-spec 9.5）；缓存的脱敏表留着，关闭后的日志照样脱敏
            vault.close();
            lock.release();
          }
        }
      })();
      return stopping;
    },

    requestRestart(req) {
      if (restartRequest) {
        logger.warn("已经请求过重启，这次的请求不算", { reason: req.reason });
        return;
      }
      const dataDir = req.dataDir ?? paths.dataDir;
      restartRequest = {
        dataDir,
        // 原地重启时沿用现在的主密钥文件；换了数据目录、又没给的，由 main.ts 按数据目录算
        masterKeyFile: req.masterKeyFile !== undefined ? req.masterKeyFile : dataDir === paths.dataDir ? paths.masterKeyFile : null,
        unlockedKey: req.carryUnlockedKey ? vault.handoverKey() : null,
        reason: req.reason,
        ...(req.afterStop ? { afterStop: req.afterStop } : {}),
      };
      logger.info("请求同进程重启", { reason: req.reason, dataDir });
      resolveRestart(restartRequest);
    },

    submit: (cmd) => bus.submit(cmd),

    run(actor, body, commandId) {
      counter += 1;
      return bus.submit({ commandId: commandId ?? `cmd:local:${startedAt}:${counter}`, actor, issuedAt: clock.now(), body: body as Command["body"] });
    },

    systemInfo,
  };
  dataDirSvc.attach({ gate, quiesce: () => app.quiesce(), requestRestart: (r) => app.requestRestart(r), unlock: () => app.unlock(), submit: (c) => bus.submit(c), denyRead });

  // 口令模式没解锁（m5-spec 9.9）：关口 locked，startLocked() 做完第 1～4 步就停下。
  // 解锁（或忘了口令时重置）后放开，第 6 步在后台接着做：HTTP 的解锁请求不等它，网页等 GET /api/system 报告关口打开。
  if (vault.isLocked()) gate.hold("locked");
  vault.subscribe((e) => {
    if (e.type !== "unlocked") return;
    unlockedAttempts = e.failedAttempts;
    gate.release("locked");
    if (lockedStage && gate.phase() === "starting" && !gate.isHeld()) {
      void app.unlock().catch((err: unknown) => logger.error("解锁后接着启动失败", { error: String(err) }));
    }
  });
  return app;
}

/**
 * 清除泄露时改写数据库和文件（D-134 第 5 点）：先改写库、outputs/、reports/（secrets/purge.ts），再改写信息搜集的
 * 日志、网页和结果全文（m2-spec 7.7，info/purge.ts）。两步都在调用方的同一个线程里同步做。
 * 还在跑的信息搜集任务目录正写到一半时，那个目录的改写排进它的写入队列：等这些也做完（infoPurgeSettled）再报告完成，
 * 不然报告"清除了"的时候，盘上还留着带泄露值的文件。
 */
export async function purgeLeakEverywhere(
  db: Db,
  vault: Pick<VaultManager, "reveal" | "values">,
  paths: Pick<Paths, "outputsDir" | "reportsDir" | "dataDir">,
  input: PurgeLeakRequest,
  memory?: MemoryRepoWriter,
  logger?: { warn(message: string, data?: Record<string, unknown>): void },
): Promise<PurgeLeakReport> {
  // 有要重建的记忆仓库时，在改写数据库的事务里先记到库外（purge-pending）：重建中途失败或进程退出，之后也有人接着做（m3-spec 3.7）。
  const touched: PurgeTouched = { memoryScopes: new Set(), ...(memory ? { persist: (s: ReadonlySet<string>) => memory.markPurgePending(s) } : {}) };
  const report = purgeLeak(db, vault, { outputsDir: paths.outputsDir, reportsDir: paths.reportsDir, workflowInputsDir: join(paths.dataDir, "workflow-inputs") }, input, touched);
  report.rewrittenFiles += purgeInfoFiles(paths.dataDir, leakRedactor(vault, input));
  // 记忆仓库的 git 历史（m3-spec 3.7）：这次改写过写入记录的仓库，加上之前没重建完的，按脱敏后的写入从 rev 1 起重新提交。
  // 清除不经过命令，没有地方排动作，所以在这里同步做完、占着那个仓库的锁（memory.commit 等它），再报告完成。
  // 一个仓库失败不影响其余的；有失败的，整个清除报错（不提交 secret.purge_leak），再清除一次会接着重建。
  const rebuilt = memory ? await rebuildReposAfterPurge(db, memory, touched.memoryScopes) : null;
  await infoPurgeSettled(paths.dataDir);
  if (rebuilt && rebuilt.rebuilt > 0) report.rebuiltMemoryRepos = rebuilt.rebuilt;
  if (rebuilt && rebuilt.failed.length > 0) {
    // 回给网页的是 HttpError，app.onError 不记日志：git、EBUSY 之类的原因在这里记下（审查补充）
    logger?.warn("清除泄露：记忆仓库的 git 历史没有重建完，等再清除一次", { failed: rebuilt.failed, rebuilt: rebuilt.rebuilt });
    throw purgeIncompleteError(rebuilt.failed);
  }
  return report;
}

/**
 * 记忆仓库的 git 历史没重建完时清除报的错（审查 leak-purge-error-swallowed）：HttpError（invalid_state，409），
 * 网页和直接调 API 的人看到的是这句原话和该再清除一次，不是笼统的"内部错误"。details 里列出没重建完的仓库。
 * 库和文件已经改写过；没重建完的仓库记在 purge-pending 里，再清除一次接着重建，那次成功后提交 secret.purge_leak、发布 leak.purged。
 */
export function purgeIncompleteError(failed: readonly { scope: string; error: string }[]): HttpError {
  return new HttpError(
    "invalid_state",
    `记忆仓库的 git 历史没有清干净（${failed.map((f) => `${f.scope}：${f.error}`).join("；")}），请再清除一次`,
    { failedScopes: failed.map((f) => f.scope) },
  );
}

/** 第 6 步被 quiesce()、stop() 打断（不算启动失败）。 */
class StartInterrupted extends Error {
  constructor() {
    super("OpenDots 正在静默或关闭，启动的第 6 步不再接着做");
    this.name = "StartInterrupted";
  }
}

async function freePort(): Promise<number> {
  const { createServer } = await import("node:net");
  return new Promise((resolve, reject) => {
    const s = createServer();
    s.once("error", reject);
    s.listen(0, "127.0.0.1", () => {
      const port = (s.address() as { port: number }).port;
      s.close(() => resolve(port));
    });
  });
}

