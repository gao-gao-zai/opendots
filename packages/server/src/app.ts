// SPDX-License-Identifier: GPL-3.0-or-later
// 把各模块接成一个完整的 OpenDots 服务。main.ts 和 testkit 的场景测试都用它：
// 测试只替换最外层的边界（Codex 适配器、Dot 的模型、时钟），中间全用真代码（9.4）。
import { randomBytes as nodeRandomBytes } from "node:crypto";
import { mkdirSync } from "node:fs";
import { readFile, readdir } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import type { StreamFn } from "@earendil-works/pi-agent-core";
import type { Model } from "@earendil-works/pi-ai";
import {
  ids,
  type Actor,
  type AgentDriver,
  type CommandBodyInput,
  type DriverFactories,
  type DriverRegistry,
  type CommandOutcome,
  type DriverProbe,
  type Command,
  type McpToolsResponse,
  type ModelRef,
  type SearchSourceConfig,
  type ProcessManager,
  type SystemInfo,
} from "@opendots/contracts";
import { decide } from "@opendots/core";
import { CodexOpenError, appServerEnv, createCodexDriver, readWindowsSandboxReadiness, setupWindowsSandbox } from "@opendots/adapter-codex";
import { AgentSupervisor, SpawnRecorder } from "./agents/supervisor.ts";
import { CommandBus } from "./bus/index.ts";
import { openDatabase, fts5Available, fts5TrigramAvailable, sqliteVersion, type Db } from "./db/index.ts";
import { DotRuntimeManager, type DotRuntimeDeps, type Timers as DotTimers } from "./dot/index.ts";
import { createEffectHandlers, type SandboxOptions } from "./effects/registry.ts";
import { EffectExecutor, SqliteEffectStore, type Scheduler } from "./executor/index.ts";
import { Git } from "./git/index.ts";
import { HttpError, PairingManager, createHttpApp, startHttpServer, type RunningHttpServer } from "./http/index.ts";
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
import { createProcessManager, type PlatformProcessManager, type ProcessManagerDeps } from "./process/index.ts";
import { consoleLogger, createIdGen, ensurePaths, MemoryOutputFeed, resolvePaths, systemClock, type Logger } from "./runtime/basics.ts";
import { memoryDirProblem, MemoryRepoWriter, rebuildReposAfterPurge } from "./memory/index.ts";
import { FileSecretVault, purgeLeak, type PurgeLeakReport, type PurgeLeakRequest, type PurgeTouched } from "./secrets/index.ts";
import { SqliteStore, SqliteWebSessionStore, ensureProjections } from "./store/index.ts";
import type { Clock, IdGen, Paths } from "./types.ts";
import { InMemoryActivityTracker, Timers, Watchdog, connectActivity } from "./watchdog/index.ts";
import { agentEnvFrom, codexBaseEnv, denyReadFilesToCreate, denyReadPaths, ensureFilesExist, hostHomeDir } from "./runtime/env.ts";
import { agentTmpDir, cleanupTmpOnStart, tmpName } from "./runtime/tmp.ts";
import { assertMasterKeyPresent, masterKeyConfigDir, prepareMasterKeyFile } from "./runtime/master-key.ts";
import { createWindowsSandboxRuntime } from "./runtime/windows-sandbox.ts";
import { probeSandbox } from "./workspace/sandbox-probe.ts";
import { handleStaleLocksOnStart } from "./runtime/stale-locks.ts";
import { resolveDotModel } from "./runtime/models.ts";
import { redactingLogger } from "./runtime/file-logger.ts";
import { acquireInstanceLock, type InstanceLock } from "./runtime/instance-lock.ts";
import { StartupCheckError, nodeVersionOk, startupProblems } from "./runtime/self-check.ts";
import { docDiffFor, probeProjectDir, workspaceReadFor } from "./runtime/workspace-io.ts";

export const VERSION = "0.1.0";

export interface OpenDotsOptions {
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
   * 骨架阶段 claude、acp 还没接上：注册表对每个条目都给 Codex 的适配器，D 块接上 createDrivers.claude / acp。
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
  /** 进程管理器（默认按平台选）。 */
  processManager?: (deps: ProcessManagerDeps) => PlatformProcessManager;
  /** 构建好的网页目录。 */
  staticDir?: string | null;
  executor?: { backoff?: (attempt: number) => number; scheduler?: Scheduler };
  /** 看门狗和定时器用的定时器（测试注入假的）；false 表示不开看门狗。 */
  watchdog?: { scheduler?: Scheduler } | false;
  randomBytes?: (n: number) => Uint8Array;
  /** 检查命令用的 codex（`codex sandbox`）；默认 settings.codex.binary 或 PATH 里的 codex。 */
  codexBinary?: string;
  /** 启动自检用的事实（测试里假装别的 Node 版本）；默认取本进程的。 */
  selfCheck?: { nodeVersion?: string };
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
  readonly vault: FileSecretVault;
  readonly output: MemoryOutputFeed;
  readonly driver: AgentDriver;
  /** 按条目取适配器（m4-spec 2.5）。骨架里每个条目都返回 Codex 的（带沙箱就绪等待的那个）。 */
  readonly drivers: DriverRegistry;
  readonly git: Git;
  readonly clock: Clock;
  readonly ids: IdGen;
  readonly startedAt: string;
  readonly webSessions: SqliteWebSessionStore;
  http: RunningHttpServer | null;
  pairing: PairingManager | null;
  /** 启动（5.8 的顺序）。 */
  start(): Promise<void>;
  /** 正常关闭。crash 为 true 时模拟崩溃：不等动作结束、不结束子进程，只断开（重启测试用）。 */
  stop(opts?: { crash?: boolean }): Promise<void>;
  submit(cmd: Command): Promise<CommandOutcome>;
  /** 方便测试和脚本：自动生成命令编号。 */
  run(actor: Actor, body: CommandBodyInput, commandId?: string): Promise<CommandOutcome>;
  systemInfo(): Promise<SystemInfo>;
}

/**
 * 组装服务。第一件事是拿数据目录的实例锁（单实例保护）：在打开数据库、清理残留进程之前，
 * 已经有实例在用这个数据目录时直接抛 InstanceLockedError，什么都不动。锁在 stop() 时释放。
 */
export function createOpenDots(opts: OpenDotsOptions): OpenDots {
  const paths = resolvePaths(opts.dataDir, opts.masterKeyFile);
  ensurePaths(paths);
  // 信息搜集任务的目录：在拒绝读取列表里（runtime/env.ts），先建好。
  mkdirSync(infoRootDir(paths.dataDir), { recursive: true });
  const lock = acquireInstanceLock(paths.dataDir, { now: () => (opts.clock ?? systemClock).now() });
  try {
    return buildOpenDots(opts, paths, lock);
  } catch (e) {
    lock.release();
    throw e;
  }
}

function buildOpenDots(opts: OpenDotsOptions, paths: Paths, lock: InstanceLock): OpenDots {
  const clock = opts.clock ?? systemClock;
  const platform = opts.platform ?? process.platform;
  const hostEnv = opts.hostEnv ?? process.env;
  // 所有日志先脱敏（D-134）：密钥值换成占位符，再交给控制台或日志文件。
  let vaultRef: FileSecretVault | null = null;
  const logger = redactingLogger(opts.logger ?? consoleLogger, (t) => (vaultRef ? vaultRef.redactText(t) : t));
  const randomBytes = opts.randomBytes ?? ((n: number) => new Uint8Array(nodeRandomBytes(n)));
  // 主密钥文件和数据目录分开放（D-78 第 2 点）：旧位置的先搬过来。在拿到实例锁之后做。
  prepareMasterKeyFile(paths, logger);
  const idGen = createIdGen(clock);
  const startedAt = clock.now();
  // 真实时间（不跟测试的假时钟走）：重启时比锁文件的修改时间用（6.7）。
  const bootWallMs = Date.now();

  const db = openDatabase(paths.dbFile);
  ensureProjections(db);
  // 库里已有密文、主密钥文件却不见了（比如移动过数据目录，按数据目录区分的默认位置变了）：不悄悄新建一把，拒绝启动。
  try {
    assertMasterKeyPresent({
      keyFile: paths.masterKeyFile,
      storedSecrets: db.get<{ n: number }>("SELECT count(*) AS n FROM secrets")?.n ?? 0,
      configDir: masterKeyConfigDir({ env: hostEnv, platform, home: homedir() }),
    });
  } catch (e) {
    db.close();
    throw e;
  }
  const store = new SqliteStore(db);
  const effectStore = new SqliteEffectStore(db.raw);
  const output = new MemoryOutputFeed();
  const webSessions = new SqliteWebSessionStore(db);
  const activity = new InMemoryActivityTracker();

  // 总线和执行器互相引用：总线提交后通知执行器，执行器把结果提交给总线。
  let executorRef: EffectExecutor | null = null;
  const bus = new CommandBus({
    db,
    store,
    decide,
    clock,
    ids: idGen,
    redact: (b) => (vaultRef ? vaultRef.redact(b) : b),
    onCommitted: (info) => executorRef?.notifyCommitted(info),
    logger: { error: (m, d) => logger.error(m, d as Record<string, unknown>), warn: (m, d) => logger.warn(m, d as Record<string, unknown>) },
  });
  const vault = new FileSecretVault({ keyFile: paths.masterKeyFile, db, feed: bus });
  vaultRef = vault;

  const processes = (opts.processManager ?? createProcessManager)({ sink: bus, ids: idGen, clock, platform, paths, logger });
  const git = new Git({
    hooksDir: paths.emptyHooksDir,
    hostEnv,
    exec: (file, args, o) =>
      processes.runPlatform(file, [...args], { cwd: o.cwd, env: o.env, ...(o.timeoutMs ? { timeoutMs: o.timeoutMs } : {}), ...(o.signal ? { signal: o.signal } : {}), ...(o.input !== undefined ? { input: o.input } : {}) }).then(
        (r) => ({ code: r.code, stdout: r.stdout, stderr: r.stderr, timedOut: false }),
        (e: unknown) => {
          if (e && typeof e === "object" && (e as { kind?: string }).kind === "timeout") return { code: null, stdout: "", stderr: String((e as Error).message), timedOut: true };
          throw e;
        },
      ),
  });

  const settings = () => store.settings();
  const codexBinary = () => opts.codexBinary ?? settings().codex.binary ?? "codex";
  const codexHome = () => settings().codex.codexHome;
  const baseEnv = codexBaseEnv(hostEnv, platform);
  // Windows 沙箱（D-164、D-165）：实现由就绪检查选出来，Agent 和项目检查都按当时的结果用，不用重启。
  const winSandbox = createWindowsSandboxRuntime({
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
        const created = ensureFilesExist(denyReadFilesToCreate({ paths, home: homedir(), codexHome: codexHome(), env: hostEnv, platform }));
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
  const driver: AgentDriver =
    opts.createDrivers?.codex?.(recorder) ??
    opts.createDriver?.(recorder) ??
    createCodexDriver({
      processManager: recorder,
      // 取值函数：改了设置、探测完沙箱之后不用重启。
      codexBinary,
      codexHome,
      platform,
      windowsSandbox: () => winSandbox.effective(),
      baseEnv,
      logger: { warn: (m, d) => logger.warn(`[codex] ${m}`, d), error: (m, d) => logger.error(`[codex] ${m}`, d) },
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

  // 里程碑 4 骨架：最小的注册表，所有条目都用 Codex（D 块按 runtime.kind 分派、按条目缓存、reload 时换掉）。
  const drivers: DriverRegistry = {
    driverFor: () => gatedDriver,
    reload: () => {},
  };

  const mcp = new McpReportServer({ sink: bus, ids: idGen, clock, paths, logger, redactText: (t) => vault.redactText(t) });
  let mcpUrl = "";
  const denyRead = () => denyReadPaths({ paths, home: homedir(), codexHome: codexHome(), env: hostEnv, platform });

  const supervisor = new AgentSupervisor(
    {
      driver: gatedDriver,
      store,
      sink: bus,
      clock,
      paths,
      output,
      activity,
      mcp: { url: () => mcpUrl, issueToken: (a, g) => mcp.issueToken(a, g), revokeAgent: (a) => mcp.revokeAgent(a) },
      processes,
      denyRead,
      agentEnv: (network) => agentEnvFrom(hostEnv, network),
      agentTmpDir: (agentId, preset) => agentTmpDir(paths.tmpDir, platform, agentId, preset),
      redactText: (t) => vault.redactText(t),
      headCommit: async (cwd) => {
        try {
          return (await git.repo(cwd).out(["rev-parse", "--verify", "HEAD"])) || null;
        } catch {
          return null;
        }
      },
      logger,
    },
    recorder,
  );

  const readTextFile = (p: string) => readFile(p, "utf8");
  const dots = new DotRuntimeManager({
    sink: bus,
    feed: bus,
    store,
    clock,
    ids: idGen,
    randomBytes,
    resolveModel: opts.dot?.resolveModel ?? ((ref) => resolveDotModel(ref, { vault, settings })),
    workspaceRead: workspaceReadFor({ git, store }),
    docDiff: docDiffFor({ git, store }),
    readTextFile,
    // info_read 从任务目录的 result.md 读全文；info_search 的 web 问题提交前先去掉已知密钥（m2-spec 4.2、4.5）
    dataDir: paths.dataDir,
    redactText: (t) => vault.redactText(t),
    ...(opts.dot?.streamSimple ? { streamSimple: opts.dot.streamSimple } : {}),
    ...(opts.dot?.retryDelaysMs ? { retryDelaysMs: opts.dot.retryDelaysMs } : {}),
    ...(opts.dot?.timers ? { timers: opts.dot.timers } : {}),
    logger: { warn: (m, d) => logger.warn(`[dot] ${m}`, d as Record<string, unknown>), error: (m, d) => logger.error(`[dot] ${m}`, d as Record<string, unknown>) },
  });

  const probeOnce = async () => {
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
  };
  // 启动、设置改了、初始化完成都会探测，一次跑完再跑下一次。
  let probing: Promise<void> = Promise.resolve();
  const probe = (): Promise<void> => {
    // 马上回到"待定"：在这次选完之前，Agent 打开和项目检查都等着，不用旧的结果（D-165）。
    winSandbox.invalidate();
    const next = probing.then(probeOnce, probeOnce);
    probing = next.catch(() => {});
    return next;
  };

  const sandboxOptions = async (): Promise<SandboxOptions> => ({
    denyRead: denyRead(),
    codexBinary: codexBinary(),
    codexHome: codexHome(),
    hostEnv,
    redactText: (t) => vault.redactText(t),
    // 等这次的沙箱选择跑完再定用哪个实现。
    ...(await winSandbox.checkSandbox()),
  });
  // 信息搜集（m2-spec 第 4 节）：抓取挡住 OpenDots 自己的接口（HTTP 和汇报服务的端口），测试放行回环时也一样。
  const ownPorts = (): number[] => {
    const ports: number[] = [];
    if (app.http) ports.push(app.http.port);
    if (typeof opts.port === "number" && opts.port > 0) ports.push(opts.port);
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
    redact: (t) => vault.redactText(t),
    revealSecret: (name) => vault.reveal(name),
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
      // 主目录从平台环境取（hostEnv 的 HOME / USERPROFILE，没有再退回 os.homedir()）：场景测试能给一个干净的主目录。
      createLocalToolProvider({ store, denyRead, home: hostHomeDir(hostEnv, platform), env: hostEnv, platform, masterKeyFile: paths.masterKeyFile }),
    ...(opts.info?.timers ? { timers: opts.info.timers } : {}),
    ...(opts.info?.retryDelaysMs ? { retryDelaysMs: opts.info.retryDelaysMs } : {}),
    logger: { warn: (m, d) => logger.warn(`[info] ${m}`, d) },
  };
  // 记忆仓库（m3-spec 3.3）：动作执行器和清除泄露共用一个，按 scope 的锁才管得住两边。
  const memoryRepos = new MemoryRepoWriter({ memoryDir: paths.memoryDir, store });
  const handlers = createEffectHandlers({
    store,
    paths,
    git,
    memory: memoryRepos,
    processes,
    supervisor,
    dots,
    sandbox: sandboxOptions,
    probe,
    info: infoDeps,
    ...(winSandbox.setup ? { windowsSandboxSetup: winSandbox.setup } : {}),
  });
  const executor = new EffectExecutor({
    effects: effectStore,
    sink: bus,
    handlers,
    clock,
    maxAttempts: () => settings().executor.maxAttempts,
    ...(opts.executor?.backoff ? { backoff: opts.executor.backoff } : {}),
    ...(opts.executor?.scheduler ? { scheduler: opts.executor.scheduler } : {}),
    logger,
  });
  executorRef = executor;

  const wdScheduler = opts.watchdog ? opts.watchdog.scheduler : undefined;
  const timers = new Timers({ store, sink: bus, clock, feed: bus, ...(wdScheduler ? { scheduler: wdScheduler } : {}), logger });
  const watchdog = opts.watchdog === false ? null : new Watchdog({ store, sink: bus, clock, activity, settings, ...(wdScheduler ? { scheduler: wdScheduler } : {}), logger });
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
    if (problems.length > 0) throw new StartupCheckError(problems);
  };

  const systemInfo = async (): Promise<SystemInfo> => {
    const g = await checkGit();
    const sys = store.system();
    const s = settings();
    return {
      version: VERSION,
      dataDir: paths.dataDir,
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
    };
  };

  let counter = 0;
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
    git,
    clock,
    ids: idGen,
    startedAt,
    webSessions,
    http: null,
    pairing: null,

    async start() {
      // 0. 启动自检，不通过就不动任何东西（实例锁在 createOpenDots 里已经拿到）。
      await selfCheck();
      const firstStart = store.lastSequence() === 0;
      // 1. 清理残留进程（5.8 第 1 步），完成前不启动任何 Agent。
      const leftovers = store.find("processes", { status: "running" });
      const cleaned = await processes.cleanupLeftovers(leftovers).catch((e: unknown) => {
        logger.error("清理残留进程失败", { error: String(e) });
        return [] as string[];
      });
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
      // 2. 对账（5.8 第 2–8 步）。
      const rec = await bus.submit({
        commandId: ids.reconcile(startedAt),
        actor: "runtime",
        issuedAt: clock.now(),
        body: { type: "runtime.reconcile", payload: { startedAt, cleanedProcessIds: cleaned, firstStart } },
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
      // 私有临时目录的残留（D-170）：检查的全删；Agent 的只留还没归档的。
      await cleanupTmpOnStart(
        paths.tmpDir,
        store.find("agents", {}).filter((a) => a.status !== "archived").map((a) => a.id),
        (dir, e) => logger.warn("清理临时目录失败", { dir, error: String(e) }),
      ).catch((e: unknown) => logger.warn("清理临时目录失败", { error: String(e) }));
      // MCP 服务要在 Agent 启动前起来；Dot 要在执行器跑 dot.wake 之前恢复（3.10）。
      mcpUrl = (await mcp.start()).url;
      await dots.start();
      offs.push(connectActivity({ activity, clock, events: bus, output }));
      await executor.recoverOnStart();
      // 先发起就绪检查（沙箱回到"待定"），再启动执行器：恢复出来的项目检查和 Agent 打开会等这次选完（D-165），
      // 其他动作照常跑；不是 Windows 时不用等。
      const firstProbe = probe();
      executor.start();
      timers.start();
      watchdog?.start();
      void firstProbe.catch((e: unknown) => logger.warn("探测 Codex 失败", { error: String(e) }));
      if (opts.port !== undefined && opts.port !== null) {
        const port = opts.port === 0 ? await freePort() : opts.port;
        const pairing = new PairingManager({ port, clock });
        const httpApp = createHttpApp({
          sink: bus,
          feed: bus,
          output,
          store,
          clock,
          ids: idGen,
          vault,
          sessions: webSessions,
          pairing,
          systemInfo,
          port,
          readTextFile,
          // 先让各 Dot 停下、排着队的命令提交完，再改写；改写后各 Dot 按数据库重建，内存里不留旧值（D-134 第 5 点）。
          purgeLeak: (commandId, input) =>
            dots.purgeLeak(commandId, async () => {
              await bus.idle();
              return purgeLeakEverywhere(db, vault, paths, input, memoryRepos, logger);
            }),
          purgeSettled: (commandId) => dots.purgeSettled(commandId),
          probeProject: (root) => probeProjectDir(git, root),
          // settings.info.allowedDirs 的核对（m2-spec 4.6）。
          checkSettingsPatch: (patch) =>
            checkInfoSettingsPatch(patch, { dataDir: paths.dataDir, home: homedir(), masterKeyFile: paths.masterKeyFile, platform }),
          infoProbes: createInfoProbes({
            settings,
            revealSecret: (name) => vault.reveal(name),
            env: hostEnv,
            redact: (t) => vault.redactText(t),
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
          logger,
        });
        app.http = await startHttpServer(httpApp, port);
        app.pairing = pairing;
      }
    },

    async stop(o = {}) {
      watchdog?.stop();
      timers.stop();
      for (const off of offs.splice(0)) off();
      if (app.http) await app.http.close().catch(() => {});
      app.http = null;
      if (o.crash) {
        // 模拟崩溃：不提交任何结果、不结束子进程，数据库直接关掉。
        await executor.stop({ abort: true });
        await dots.stop().catch(() => {});
        await mcp.stop().catch(() => {});
        db.close();
        // 真的崩溃时进程没了，操作系统会放掉锁；这里照样放掉。
        lock.release();
        return;
      }
      // 正常关闭：不再认领动作，结束所有子进程（不然 Codex 会在没人管的情况下接着跑），再关数据库。
      await executor.stop({ abort: true });
      await dots.stop().catch(() => {});
      for (const p of store.find("processes", { status: "running" })) {
        await processes.terminate(p.id, "restart_cleanup").catch((e: unknown) => logger.warn("关闭时结束进程失败", { processId: p.id, error: String(e) }));
      }
      await processes.cleanupPlatformContainer().catch(() => {});
      await processes.releaseInstance?.().catch(() => {});
      await mcp.stop().catch(() => {});
      try {
        await bus.idle();
        db.close();
      } finally {
        lock.release();
      }
    },

    submit: (cmd) => bus.submit(cmd),

    run(actor, body, commandId) {
      counter += 1;
      return bus.submit({ commandId: commandId ?? `cmd:local:${startedAt}:${counter}`, actor, issuedAt: clock.now(), body: body as Command["body"] });
    },

    systemInfo,
  };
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
  vault: Pick<FileSecretVault, "reveal" | "values">,
  paths: Pick<Paths, "outputsDir" | "reportsDir" | "dataDir">,
  input: PurgeLeakRequest,
  memory?: MemoryRepoWriter,
  logger?: { warn(message: string, data?: Record<string, unknown>): void },
): Promise<PurgeLeakReport> {
  // 有要重建的记忆仓库时，在改写数据库的事务里先记到库外（purge-pending）：重建中途失败或进程退出，之后也有人接着做（m3-spec 3.7）。
  const touched: PurgeTouched = { memoryScopes: new Set(), ...(memory ? { persist: (s: ReadonlySet<string>) => memory.markPurgePending(s) } : {}) };
  const report = purgeLeak(db, vault, { outputsDir: paths.outputsDir, reportsDir: paths.reportsDir }, input, touched);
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

