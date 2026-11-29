// SPDX-License-Identifier: GPL-3.0-or-later
// 服务器上的 Claude（m7-spec 8.2，A2 块）：每台机器一个条目 rt:claude@<机器编号>，一个条目一个驱动。
// - 进程：服务器上 `node claude-runner.mjs --sdk <SDK 入口>`。node 是 `clients/<实例编号>/node`，runner 随助手传过去
//   （`<根>/bin/<助手版本>/claude-runner.mjs`，助手起之前核对哈希），SDK 是服务器自己 npm 装的（`<根>/claude-sdk/<版本>/`）。
// - 环境：本机只按服务器的事实拼基本变量（agent-env.ts），ANTHROPIC_*、CLAUDE_CODE_*、代理只发名字，值由助手从登录环境填进
//   runner 的环境，runner 再按名字挑给 claude。CLAUDE_CONFIG_DIR 只在条目填了时设。所以 runner 进程自己的环境里也有服务器的
//   ANTHROPIC_*（runnerProcessEnv 只去掉本机拼的那部分）；和 8.2"runner 自己的环境去掉 ANTHROPIC_*"的字面不同，
//   claude 子进程本来就有这些值（D-269 的例外），A2 复核第 4 条记作偏差。
// - 检测也经助手起，途中断线不算检测结果（MachineUnavailableError），留着上一次的状态。
// - 装 SDK（machine.install_sdk）：经助手的 claude.installSdk，用服务器上的 npm 从 npm 源装，本机不传 SDK（D-346）。
// 这里不碰本机的 fs、child_process、path（12.4 第 5 条）。
import { randomBytes } from "node:crypto";
import * as posix from "node:path/posix";
import {
  CLAUDE_MIN_CLI_VERSION,
  CLAUDE_SDK_PACKAGES,
  CLAUDE_TESTED_SDK_VERSION,
  compareVersions,
  createClaudeDriver,
  probeClaudeRuntime,
  type AdapterLogger,
  type ClaudeDriverDeps,
  type ClaudeRemoteLaunch,
  type RuntimeProbeOutcome,
} from "@opendots/adapter-claude";
import type { AgentDriver, AgentRuntime, EffectRecord, EffectResultOf, Machine, MachineFacts, ProcessManager } from "@opendots/contracts";
import {
  CLAUDE_SDK_ERROR,
  claudeInstallSdkProgressEvtSchema,
  ConnectionClosedError,
  type ClaudeInstallSdkResult,
  type Evt,
  type Op,
  redactUrlUserinfo,
  RemoteOpError,
  type RequestOptions,
} from "@opendots/remote-helper/protocol";
import { managedProbeSpawn } from "../runtimes/probe-spawn.ts";
import { EffectFatalError, type EffectHandler, type ReadStore } from "../types.ts";
import { remoteBaseEnv, remoteClaudeEnv, remoteClaudeInheritEnv, remoteInheritEnv, remoteProbeCwd, withLoopback } from "./agent-env.ts";
import { MachineUnavailableError } from "./errors.ts";
import { lostTrackingProcesses } from "./codex.ts";
import type { LocalMuxSession } from "./mux.ts";
import { remoteInstanceDir } from "./paths.ts";
import { assertNoLocalSecretsInEnv, LocalSecretInRemoteSpawnError, type LocalSecret } from "./tripwire.ts";

/** 服务器上布局的根（3.4）：`<home>/.opendots-remote`（探测时核对过工作目录就是 home）。 */
export function remoteRoot(home: string): string {
  return posix.join(home, ".opendots-remote");
}

/** 随助手传过去的 runner（3.5）：`<根>/bin/<助手版本>/claude-runner.mjs`。 */
export function remoteRunnerEntry(home: string, helperVersion: string): string {
  return posix.join(remoteRoot(home), "bin", helperVersion, "claude-runner.mjs");
}

/** 服务器上装的 SDK 的入口文件（照本机 findClaudeSdk 的规则）；事实里没有为 null。 */
export function remoteSdkEntry(facts: Pick<MachineFacts, "claudeSdk">): string | null {
  const s = facts.claudeSdk;
  return s ? posix.join(s.dir, "node_modules", "@anthropic-ai", "claude-agent-sdk", "sdk.mjs") : null;
}

/** 服务器上的 claude（8.2）：条目设置里的 → 机器设置里的 → 探测到的；都没有为 null（SDK 自带的）。 */
export function remoteClaudeExecutable(m: Pick<Machine, "settings" | "facts">, rt: Pick<AgentRuntime, "remote"> | null): string | null {
  return rt?.remote?.executable ?? m.settings.paths.claude ?? m.facts?.programs.claude?.path ?? null;
}

/**
 * 装 SDK 时要不要 `--omit=optional`（8.2）：服务器上的 claude ≥ 2.1.261 时不装 SDK 自带的 CLI（371 MB）。
 * 版本未知、没有 claude 时照装（不然装完找不到 claude）。
 */
export function omitBundledClaude(m: Pick<Machine, "facts">): boolean {
  const v = m.facts?.programs.claude?.version ?? null;
  return m.facts?.programs.claude?.path != null && v !== null && compareVersions(v, CLAUDE_MIN_CLI_VERSION) >= 0;
}

export interface RemoteClaudeDeps {
  /** 开会话用的进程管理器（本机的 SpawnRecorder；远端的 spec 由它分派给 RemoteProcessManager）。 */
  processes: ProcessManager;
  /** 检测用的（能关上的那个，静默时一起关）。 */
  probeProcesses: Pick<ProcessManager, "spawn" | "terminate">;
  machine(machineId: string): Machine | null;
  instanceId(): string | null;
  /** 这台机器现在连着的会话（握手过了）；没连着为 null。 */
  session(machineId: string): LocalMuxSession | null;
  logger?: AdapterLogger;
  /** 本机密钥库里的值（8.4 的绊线）：session.open、probe 的 env 发给服务器之前查。不给不查（只有 proc.spawn 那一道）。 */
  localSecrets?(): Iterable<LocalSecret>;
}

/** 本机密钥绊线（8.4）：查到了记日志（只记名字）再抛。 */
function checkLocalSecrets(
  deps: { localSecrets?(): Iterable<LocalSecret>; logger?: Pick<AdapterLogger, "error"> },
  machineId: string,
  check: (secrets: Iterable<LocalSecret>) => void,
): void {
  const secrets = deps.localSecrets?.();
  if (secrets === undefined) return;
  try {
    check(secrets);
  } catch (e) {
    if (e instanceof LocalSecretInRemoteSpawnError) deps.logger?.error?.("发给服务器的环境里混进了本机密钥", { machineId, secrets: [...e.secretNames] });
    throw e;
  }
}

type MachineReady = Machine & { facts: MachineFacts };

function machineWithFacts(deps: Pick<RemoteClaudeDeps, "machine">, machineId: string): MachineReady {
  const m = deps.machine(machineId);
  if (!m) throw new EffectFatalError("config_mismatch", `服务器 ${machineId} 不存在`);
  if (!m.facts) throw new MachineUnavailableError(machineId, `还没探测过服务器 ${machineId}`);
  return m as MachineReady;
}

/**
 * 这一次怎么起服务器上的 Claude（每次开会话、检测时现算）。连不上、还没实例编号时抛 MachineUnavailableError。
 * `network`：要不要继承代理变量（会话总是要：Claude 的 effectiveNetwork 总是 true，claude 自己也要连模型服务；检测不联网）。
 */
export function remoteClaudeLaunch(rt: AgentRuntime, deps: Pick<RemoteClaudeDeps, "machine" | "instanceId" | "session">, network: boolean): ClaudeRemoteLaunch {
  const machineId = rt.machineId;
  if (!machineId) throw new Error(`不是服务器上的条目：${rt.id}`);
  const m = machineWithFacts(deps, machineId);
  const session = deps.session(machineId);
  if (session === null || session.isClosed) throw new MachineUnavailableError(machineId);
  const instanceId = deps.instanceId();
  if (instanceId === null) throw new MachineUnavailableError(machineId, "还没连上过服务器，没有实例编号");
  const inheritEnv = remoteClaudeInheritEnv(m, { network });
  return {
    machine: { kind: "remote", machineId, inheritEnv, claudeRunner: true },
    nodePath: posix.join(remoteInstanceDir(m.facts.home, instanceId), "node"),
    runnerEntry: remoteRunnerEntry(m.facts.home, session.hello.helperVersion),
    sdkEntry: remoteSdkEntry(m.facts),
    executable: remoteClaudeExecutable(m, rt),
    configDir: rt.remote?.configDir ?? null,
    // 机器页的开关（8.2，第 20 节第 7 题）：X10 核实 OpenDots 的档位盖得住 settings.json 的权限规则、hooks 之前默认关（A2 复核第 3 条）
    readUserSettings: rt.remote?.readUserSettings ?? false,
    inheritEnv: { names: [...inheritEnv.names], prefixes: [...inheritEnv.prefixes] },
    machineName: m.name,
  };
}

/** 检测用的基本环境（runner 和 claude 共用）：服务器的基本变量、带回环地址的 NO_PROXY、服务器上的临时目录。不联网。 */
export function remoteClaudeProbeEnv(m: MachineReady, instanceId: string): Record<string, string> {
  const noProxy = withLoopback(m.settings.proxy.noProxy);
  return { ...remoteBaseEnv(m.facts), NO_PROXY: noProxy, no_proxy: noProxy, TMPDIR: remoteProbeCwd(m.facts.home, instanceId) };
}

/**
 * 服务器上的 Claude 条目的驱动依赖。条目的 remote 设置、机器的设置和事实在每次开会话、检测时现读（改了不用重建）。
 * 不经 /p/（D-355）、没有 API 密钥模式、不建本机的配置目录；本机的 nodePath、runnerEntry、sdkEntry 不用（给了 remote 时驱动只看它）。
 */
export function remoteClaudeDriverDeps(rt: AgentRuntime, deps: RemoteClaudeDeps): ClaudeDriverDeps {
  const machineId = rt.machineId;
  if (!machineId || rt.kind !== "claude") throw new Error(`不是服务器上的 Claude 条目：${rt.id}`);
  const m = () => machineWithFacts(deps, machineId);
  const instance = (): string => {
    const id = deps.instanceId();
    if (id === null) throw new MachineUnavailableError(machineId, "还没连上过服务器，没有实例编号");
    return id;
  };
  return {
    processes: deps.processes,
    runtime: rt,
    nodePath: "",
    runnerEntry: "",
    sdkEntry: null,
    ...(deps.logger ? { logger: deps.logger } : {}),
    // 会话总按联网算：Claude 的联网开关只挡网页工具，命令挡不住，effectiveNetwork 总是 true（levels.ts），本机的 Claude 也总拿代理
    remote: () => remoteClaudeLaunch(rt, deps, true),
    // 服务器上的 runner、claude 的 stderr 和出错信息（会进运行状态、失败原因、日志）：去掉地址里的 user:pass@（8.2，A2 复核第 3 条）。
    // 本机的打码（密钥库、令牌）照旧在后面做；助手从登录环境填的值本机不知道，这里打不了（见交付说明）
    redactRemoteOutput: redactUrlUserinfo,
    // 本机密钥绊线（8.4）：session.open、probe 的 env 不经 RemoteProcessManager.spawn 的检查，这里补上
    checkRemoteEnv: (env, what) => checkLocalSecrets(deps, machineId, (secrets) => assertNoLocalSecretsInEnv(env, secrets, what)),
    // 检测：不联网，不继承代理（只要 ANTHROPIC_*、CLAUDE_CODE_* 和机器设置里的名字），进程经助手起
    get probeEnv() {
      return remoteClaudeProbeEnv(m(), instance());
    },
    probeSpawn: (command, args, opts) => {
      const launch = remoteClaudeLaunch(rt, deps, false);
      return managedProbeSpawn(deps.probeProcesses, rt.id, remoteProbeCwd(m().facts.home, instance()), launch.machine)(command, args, opts);
    },
  };
}

/** 给服务器上的 Claude 条目建驱动。 */
export function createRemoteClaudeDriver(rt: AgentRuntime, deps: RemoteClaudeDeps): AgentDriver {
  return createClaudeDriver(remoteClaudeDriverDeps(rt, deps));
}

/**
 * 检测服务器上的 Claude 条目（3.2、8.2）。没连着、途中断了抛 MachineUnavailableError（执行器重排、不算尝试次数，
 * 连上时提前；上一次的状态留着）。
 */
export async function probeRemoteClaude(rt: AgentRuntime, deps: RemoteClaudeDeps & { signal?: AbortSignal }): Promise<RuntimeProbeOutcome> {
  const machineId = rt.machineId;
  if (!machineId) throw new Error(`不是服务器上的条目：${rt.id}`);
  const connected = () => {
    const s = deps.session(machineId);
    return s !== null && !s.isClosed;
  };
  if (!connected()) throw new MachineUnavailableError(machineId);
  machineWithFacts(deps, machineId);
  const tracked = lostTrackingProcesses(deps.probeProcesses);
  const driverDeps = remoteClaudeDriverDeps(rt, { ...deps, probeProcesses: tracked.processes });
  // 展开时现算一次 probeEnv（连不上就在这里抛）
  const outcome = await probeClaudeRuntime({ ...driverDeps, ...(deps.signal ? { signal: deps.signal } : {}) });
  if (tracked.lost() || !connected()) throw new MachineUnavailableError(machineId, `检测服务器 ${machineId} 上的 Claude 时连接断了，连上再测`);
  return outcome;
}

// ---------- 装 SDK（machine.install_sdk） ----------

/**
 * 装 SDK 的 npm 的环境（本机拼的那部分）：照 Claude 的（服务器的基本变量、机器设置里的代理），PATH 最前面放选中的 node 所在的目录。
 * npm 开头是 `#!/usr/bin/env node`：node 是在登录 shell 的 PATH 或 ~/.nvm 里找到的（3.5），非交互 sh 的 PATH 里没有它，
 * 不放进来 npm 就报"env: node: No such file"（A2 复核第 5 条）。助手不会覆盖本机给了的 PATH。
 */
export function remoteSdkInstallEnv(m: Pick<Machine, "settings">, facts: MachineFacts): Record<string, string> {
  const env = remoteClaudeEnv(m, facts);
  // npm 的路径是 realpath（常是 lib/node_modules/npm/bin/npm-cli.js），它的目录不放
  const dirs = facts.programs.node ? [posix.dirname(facts.programs.node.path)] : [];
  const rest = (env.PATH ?? "").split(":").filter((d) => d !== "");
  env.PATH = [...new Set([...dirs, ...rest])].join(":");
  return env;
}

/** 装 SDK 要用的会话的那两样（LocalMuxSession 的子集，测试换成假的）。 */
export interface InstallSdkSession {
  request(op: Op, params: unknown, opts?: RequestOptions): Promise<unknown>;
  onEvent(listener: (evt: Evt) => void): () => void;
  readonly isClosed: boolean;
}

export interface InstallSdkDeps {
  store: Pick<ReadStore, "get">;
  session(machineId: string): InstallSdkSession | null;
  /** 装好以后把 claudeSdk 并进机器的事实提交 machine.facts（core 据此重测 Claude 条目）。 */
  submitFacts(machineId: string, facts: MachineFacts): Promise<void>;
  /** 进度的每一行（打码后）。网页的进度条没做，先记日志（交付说明写了）。 */
  onProgress?(machineId: string, line: string): void;
  redact?: (s: string) => string;
  /** 本机密钥库里的值（8.4 的绊线）：claude.installSdk 的 env 不经 proc.spawn，发之前查。 */
  localSecrets?(): Iterable<LocalSecret>;
  logger?: Pick<AdapterLogger, "error">;
  newInstallId?: () => string;
  /** 测试用：装哪个版本（默认测过的）。 */
  version?: string;
  packages?: readonly string[];
}

const SDK_ERROR_TEXT: Record<string, string> = {
  [CLAUDE_SDK_ERROR.busy]: "这个版本的 SDK 正在装（可能是另一个 OpenDots）",
  [CLAUDE_SDK_ERROR.npmFailed]: "npm 没装成",
  [CLAUDE_SDK_ERROR.npmNotFound]: "服务器上找不到 npm",
  [CLAUDE_SDK_ERROR.verifyFailed]: "装完核对不过",
  [CLAUDE_SDK_ERROR.moveFailed]: "装好了但换不到正式位置",
};

/**
 * machine.install_sdk（8.2）：机器要连着（没连着直接失败，不等）；npm 用服务器上探测到的（node 同目录的优先，3.5）；
 * 环境是服务器的基本变量加代理（9.1：机器设置里填了用填的，没填由助手从登录环境填）。失败不自动重试（EffectFatalError），
 * 原因里带 npm 输出的末尾（打码后）。
 */
export function createInstallSdkHandler(deps: InstallSdkDeps): EffectHandler<"machine.install_sdk"> {
  // 本机的打码只认密钥库和令牌：地址里的 user:pass@ 另打（照 clone.ts；助手那头已经打过一遍）
  const redact = (s: string): string => redactUrlUserinfo(deps.redact ? deps.redact(s) : s);
  return async (e: EffectRecord & { body: { type: "machine.install_sdk" } }, ctx) => {
    const { machineId } = e.body.payload;
    const m = deps.store.get("machines", machineId);
    if (!m) throw new EffectFatalError("not_found", `服务器 ${machineId} 已经删了`);
    if (!m.facts) throw new EffectFatalError("invalid_state", `还没探测过服务器 ${m.name}，连上后再装`);
    const facts = m.facts;
    const npm = facts.programs.npm?.path ?? null;
    if (npm === null) throw new EffectFatalError("other", `服务器 ${m.name} 上找不到 npm：先装好 Node 和 npm（机器页的检测表里有装法），点"重新检测"后再装`);
    const session = deps.session(machineId);
    if (session === null || session.isClosed) throw new EffectFatalError("other", `服务器 ${m.name} 没连着，SDK 没开始装；连上后再点一次`);
    // 运行记录编号（助手那头 runs/<编号>.json）：每次尝试一个新的
    const installId = deps.newInstallId?.() ?? `sdk_${randomBytes(8).toString("hex")}`;
    const env = remoteSdkInstallEnv(m, facts);
    // npm 要联网：机器设置里没填代理时由助手从登录环境填（9.1）；npm 的源设置也照带
    const inherit = remoteInheritEnv(m, { network: true, prefixes: ["NPM_CONFIG_", "npm_config_"] });
    try {
      checkLocalSecrets(deps, machineId, (secrets) => assertNoLocalSecretsInEnv(env, secrets, "claude.installSdk", [...inherit.names, ...inherit.prefixes]));
    } catch (err) {
      throw new EffectFatalError("other", err instanceof Error ? err.message : String(err));
    }
    const off = session.onEvent((evt) => {
      if (evt.event !== "claude.installSdk.progress") return;
      const r = claudeInstallSdkProgressEvtSchema.safeParse(evt);
      if (!r.success || r.data.installId !== installId) return;
      deps.onProgress?.(machineId, redact(r.data.line).slice(0, 500));
    });
    let res: ClaudeInstallSdkResult;
    try {
      res = (await session.request(
        "claude.installSdk",
        {
          installId,
          version: deps.version ?? CLAUDE_TESTED_SDK_VERSION,
          packages: [...(deps.packages ?? CLAUDE_SDK_PACKAGES)],
          omitOptional: omitBundledClaude(m),
          npm,
          env,
          inherit,
        },
        { signal: ctx.signal },
      )) as ClaudeInstallSdkResult;
    } catch (err) {
      if (err instanceof RemoteOpError) {
        const head = SDK_ERROR_TEXT[err.code] ?? `装 SDK 没成（${err.code}）`;
        throw new EffectFatalError("other", redact(`${head}：${err.message}`).slice(0, 4000));
      }
      if (err instanceof ConnectionClosedError) {
        throw new EffectFatalError("other", `和服务器 ${m.name} 的连接断了，SDK 没装完（服务器那头会停下 npm、删掉暂存目录）；不自动重试，连上后再点一次`);
      }
      if (ctx.signal.aborted) throw new EffectFatalError("other", "装 SDK 被停下了");
      throw new EffectFatalError("other", redact(`装 SDK 出错：${err instanceof Error ? err.message : String(err)}`).slice(0, 4000));
    } finally {
      off();
    }
    // 并进最新的事实（期间可能又探测过一次），core 收到后重测 Claude 条目
    const latest = deps.store.get("machines", machineId)?.facts ?? facts;
    await deps.submitFacts(machineId, { ...latest, claudeSdk: { version: res.version, dir: res.dir } });
    return {} as EffectResultOf<"machine.install_sdk">;
  };
}
