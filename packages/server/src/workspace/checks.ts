// SPDX-License-Identifier: GPL-3.0-or-later
// 项目检查（m1-spec 6.4，D-95、D-133、D-158）、工作区初始化（6.1，D-139）和合并检查（6.6 第 2 步，D-152）。
// 命令一律在 Codex 沙箱里跑：检查默认断网，初始化允许联网；环境变量只带最少的，不注入密钥。
import { existsSync } from "node:fs";
import path from "node:path";
import type { CommandConfig, EffectResultOf, ManagedChild, ProcessManager, ProcessOwnerKind, SpawnMachine } from "@opendots/contracts";
import type { Git } from "../git/git.ts";
import type { Host } from "../host/api.ts";
import { gitStatus, untrackedFiles } from "../git/status.ts";
import { addDetachedWorktree, removeWorktree } from "../git/worktree.ts";
import { copyIgnoredFiles } from "./copy.ts";
import type { CopyResult } from "./copy.ts";
import { proxyEnv, runSandboxed, windowsCoreExtras } from "./sandbox.ts";
import type { SandboxPreset, SandboxRunResult, Schedule } from "./sandbox.ts";
import { runTmpDir } from "../runtime/tmp.ts";
import { SandboxDenyReadConflictError } from "./sandbox-args.ts";

export type CheckRunResult = EffectResultOf<"check_run.execute">;
export type InitResult = EffectResultOf<"workspace.init">;
export type MergeCheckResult = EffectResultOf<"merge.check">;
export type CheckResultItem = CheckRunResult["results"][number];
type RunStatus = CheckRunResult["status"];

/** 跑沙箱命令共用的参数。 */
export interface SandboxContext {
  processes: ProcessManager;
  denyRead: readonly string[];
  /** 输出文件放在 <outputsDir>/checks/<runId>/ 下。 */
  outputsDir: string;
  /** 私有临时目录的根（D-170）：每条命令用 <tmpRoot>/runs/<runId>-<序号>，跑完删掉。不给就不用。 */
  tmpRoot?: string;
  codexBinary?: string;
  codexHome?: string | null;
  hostEnv?: Readonly<Record<string, string | undefined>>;
  extraConfig?: readonly string[];
  /**
   * 沙箱用不了的原因（Windows 上没有选定实现或就绪检查没通过，D-164、D-165）：
   * 不在没有沙箱的情况下跑命令，每条直接算失败，原因写在输出尾巴里。
   */
  unavailable?: string | null;
  /** 命令能看到的额外变量（不要放密钥）。 */
  env?: Record<string, string>;
  /**
   * 联网的命令用的代理变量（9.1）。不给时照旧从 hostEnv 里挑（本机）；服务器上由调用方按机器设置算好给
   * （服务器的 hostEnv 是探测到的事实，里面没有代理的值）。
   */
  networkEnv?: Record<string, string>;
  /**
   * 在哪台机器上跑（m7-spec 6.6）：默认本机。服务器上 host 必须给（私有临时目录在服务器上，路径用它的 pathApi）。
   */
  machine?: SpawnMachine;
  host?: Host;
  /** 跑命令的平台（sh 还是 PowerShell、Windows 的补充变量）：默认 process.platform，服务器上是 linux。 */
  platform?: NodeJS.Platform;
  /**
   * 已经知道没有沙箱（服务器上的沙箱探测没过、没装 codex，8.3）：一条都不跑，直接走"没有沙箱"的路（m4-spec 第 10 节）。
   */
  noSandbox?: boolean;
  /** 没有沙箱时写的说明：不给用本机的（"本机没有装 Codex"）；服务器上按机器写（6.6）。 */
  noSandboxText?: NoSandboxText;
  /** 完整输出存盘前脱敏（D-134 第 4 点）。 */
  redactText?: (text: string) => string;
  signal?: AbortSignal;
  schedule?: Schedule;
  now?: () => number;
  onSpawn?: (child: ManagedChild) => void;
}

function outputFileFor(outputsDir: string, runId: string, index: number, name: string): string {
  const safe = name.replace(/[^A-Za-z0-9._-]+/g, "_").slice(0, 40) || "cmd";
  return path.join(outputsDir, "checks", runId, `${index + 1}-${safe}.log`);
}

function itemFrom(cfg: CommandConfig, r: SandboxRunResult): CheckResultItem {
  return {
    commandConfigId: cfg.id,
    name: cfg.name,
    commandLine: cfg.commandLine,
    status: r.status,
    exitCode: r.exitCode,
    durationMs: r.durationMs,
    outputTail: r.outputTail,
    outputFile: r.outputFile,
  };
}

function unavailableItem(cfg: CommandConfig, why: string): CheckResultItem {
  return { commandConfigId: cfg.id, name: cfg.name, commandLine: cfg.commandLine, status: "failed", exitCode: null, durationMs: 0, outputTail: why, outputFile: null };
}

function skippedItem(cfg: CommandConfig, why = ""): CheckResultItem {
  return { commandConfigId: cfg.id, name: cfg.name, commandLine: cfg.commandLine, status: "skipped", exitCode: null, durationMs: 0, outputTail: why, outputFile: null };
}

/** 本机没有 Codex 时每条命令的说明（m4-spec 第 10 节）：不在沙箱外跑。 */
export const NO_SANDBOX_NOTE = "跳过：没有沙箱（本机没有装 Codex，项目检查和初始化命令要在 codex sandbox 里跑）";
/** 没跑初始化命令时写进派活结果和任务简报的话（m4-spec 第 10 节）。 */
export const NO_SANDBOX_INIT_MESSAGE = "没有跑初始化命令，需要的依赖自己装（本机没有装 Codex，初始化命令要在 codex sandbox 里跑）";

/** 没有沙箱时的两句话：每条命令的说明、没跑初始化命令时的话。服务器上的按机器写（m7-spec 6.6，S/remote/sandbox.ts）。 */
export interface NoSandboxText {
  note: string;
  initMessage: string;
}
export const LOCAL_NO_SANDBOX_TEXT: NoSandboxText = { note: NO_SANDBOX_NOTE, initMessage: NO_SANDBOX_INIT_MESSAGE };

/**
 * 启动沙箱的 codex 找不到（没装，或者设置里的路径不对）。
 * 工作目录不在了，spawn 也报 ENOENT（path 是程序）：那是真的失败，不算没有 Codex。所以 ENOENT 只认 spawn 报的、
 * 程序本身确实不在的；给了 cwd 时先看工作目录在不在。
 */
export function isCodexMissing(e: unknown, cwd?: string): boolean {
  const err = e as { name?: unknown; code?: unknown; path?: unknown; syscall?: unknown } | null;
  if (!err) return false;
  if (cwd !== undefined && !existsSync(cwd)) return false;
  if (err.name === "CommandNotFoundError") return true;
  if (err.code !== "ENOENT" || typeof err.syscall !== "string" || !err.syscall.startsWith("spawn")) return false;
  // 程序在（绝对路径、文件存在）：ENOENT 来自别处（多半是工作目录）
  return !(typeof err.path === "string" && path.isAbsolute(err.path) && existsSync(err.path));
}

/** 一次检查运行是不是跑过、并且通过了这些命令里的每一条（按命令编号对）。合并前判断能不能跳过检查用（6.6 第 2 步）。 */
export function coversChecks(run: { results: readonly Pick<CheckResultItem, "commandConfigId" | "status">[] }, configs: readonly Pick<CommandConfig, "id">[]): boolean {
  return configs.every((cfg) => run.results.some((r) => r.commandConfigId === cfg.id && r.status === "passed"));
}

/** 整体结果：被取消 > 失败 > 超时 > 通过。 */
export function overallStatus(items: readonly CheckResultItem[], cancelled: boolean): RunStatus {
  if (cancelled || items.some((i) => i.status === "cancelled")) return "cancelled";
  if (items.some((i) => i.status === "failed")) return "failed";
  if (items.some((i) => i.status === "timed_out")) return "timed_out";
  return "passed";
}

interface RunListInput extends SandboxContext {
  cwd: string;
  configs: readonly CommandConfig[];
  preset: SandboxPreset;
  network: boolean;
  runId: string;
  owner: { kind: ProcessOwnerKind; id: string };
  agentId: string | null;
  generation?: number;
  /** 一条失败后停下（初始化）；否则每条都跑（检查）。 */
  stopOnFailure: boolean;
  timeoutReason: "check_timeout" | "command_timeout";
}

async function runList(input: RunListInput): Promise<{ items: CheckResultItem[]; noSandbox: boolean }> {
  const hostEnv = input.hostEnv ?? process.env;
  const platform = input.platform ?? process.platform;
  const remote = input.machine?.kind === "remote";
  if (remote && !input.host) throw new Error("服务器上的检查要给那台机器的 Host");
  const env = { ...windowsCoreExtras(hostEnv, platform), ...(input.network ? (input.networkEnv ?? proxyEnv(hostEnv)) : {}), ...input.env };
  const note = (input.noSandboxText ?? LOCAL_NO_SANDBOX_TEXT).note;
  const tmpDirFor = (i: number): string | null => {
    if (!input.tmpRoot || input.preset !== "workspace_write") return null;
    // 服务器上：clients/<实例编号>/tmp/runs/<作业>/（6.6），按服务器的路径规则拼
    return input.host && remote ? runTmpDir(input.tmpRoot, platform, input.runId, i, input.host.pathApi) : runTmpDir(input.tmpRoot, platform, input.runId, i);
  };
  const items: CheckResultItem[] = [];
  let stopped = false;
  // 已经知道没有沙箱（服务器上的探测没过，8.3）：一条都不跑
  let noSandbox = input.noSandbox === true && input.configs.length > 0;
  for (const [i, cfg] of input.configs.entries()) {
    if (noSandbox) {
      items.push(skippedItem(cfg, note));
      continue;
    }
    if (stopped || input.signal?.aborted) {
      items.push(skippedItem(cfg));
      continue;
    }
    if (input.unavailable) {
      items.push(unavailableItem(cfg, input.unavailable));
      if (input.stopOnFailure) stopped = true;
      continue;
    }
    let r: SandboxRunResult;
    try {
      r = await runSandboxed({
      cwd: input.cwd,
      commandLine: cfg.commandLine,
      preset: input.preset,
      network: input.network,
      denyRead: input.denyRead,
      timeoutMs: cfg.timeoutSec * 1000,
      env,
      processes: input.processes,
      owner: input.owner,
      agentId: input.agentId,
      generation: input.generation ?? 0,
      outputFile: outputFileFor(input.outputsDir, input.runId, i, cfg.name),
      tmpDir: tmpDirFor(i),
      platform,
      ...(input.machine ? { machine: input.machine } : {}),
      ...(input.host ? { host: input.host } : {}),
      timeoutReason: input.timeoutReason,
      ...(input.signal ? { signal: input.signal } : {}),
      ...(input.codexBinary ? { codexBinary: input.codexBinary } : {}),
      ...(input.codexHome !== undefined ? { codexHome: input.codexHome } : {}),
      hostEnv,
      ...(input.extraConfig ? { extraConfig: input.extraConfig } : {}),
      ...(input.schedule ? { schedule: input.schedule } : {}),
      ...(input.now ? { now: input.now } : {}),
      ...(input.onSpawn ? { onSpawn: input.onSpawn } : {}),
      ...(input.redactText ? { redactText: input.redactText } : {}),
      });
    } catch (e) {
      // 拒绝读取和工作目录冲突（m7-spec 8.4）：这条记失败，原因写进输出尾巴；不悄悄去掉条目再跑
      if (e instanceof SandboxDenyReadConflictError) {
        items.push(unavailableItem(cfg, e.message));
        if (input.stopOnFailure) stopped = true;
        continue;
      }
      // 没有 Codex 就没有沙箱：这条和后面的都不跑（m4-spec 第 10 节）。服务器上的工作目录不在本机，不拿本机的文件系统核对
      if (!isCodexMissing(e, remote ? undefined : input.cwd)) throw e;
      noSandbox = true;
      items.push(skippedItem(cfg, note));
      continue;
    }
    items.push(itemFrom(cfg, r));
    if (r.status === "cancelled" || (input.stopOnFailure && r.status !== "passed")) stopped = true;
  }
  return { items, noSandbox };
}

export interface RunChecksInput extends SandboxContext {
  git: Git;
  workspacePath: string;
  /** 已批准的检查命令。 */
  configs: readonly CommandConfig[];
  /** 不比交回汇报的那个 Agent 宽（完全访问的 Agent 用 workspace_write）。 */
  preset: SandboxPreset;
  /** 默认断网。 */
  network?: boolean;
  checkRunId: string;
  agentId: string | null;
  generation?: number;
  /**
   * 默认挂在这次检查运行名下，带上 Agent 编号（4.5）：停止 Agent 时按 Agent 编号一起结束（terminateOwner），
   * 但检查进程正常退出不算 Agent 自己的进程退出（不能当成 Codex 进程意外退出）。
   */
  owner?: { kind: ProcessOwnerKind; id: string };
  /** 已知的检查产物：判断"工作区干净"时不算（6.4）。 */
  knownArtifacts?: readonly string[];
}

/** 工作区和 HEAD 一致（已知的检查产物除外）时，HEAD 的文件树；否则 null（6.6 第 2 步跳过检查用）。 */
export async function cleanTree(repo: ReturnType<Git["repo"]>, known: readonly string[]) {
  const [head, tree] = (await repo.out(["rev-parse", "HEAD", "HEAD^{tree}"])).trim().split(/\r?\n/);
  if (!head || !tree) return null;
  const isKnown = (f: string) => known.some((a) => f === a.replace(/\/+$/, "") || f.startsWith(a.endsWith("/") ? a : `${a}/`));
  const dirty = (await gitStatus(repo)).filter((e) => !(e.x === "?" && isKnown(e.path)));
  if (dirty.length > 0) return null;
  return (await repo.out(["rev-parse", "--verify", "HEAD"])).trim() === head ? { head, tree } : null;
}

/**
 * check_run.execute。检查产物（D-158）：跑之前记下未跟踪的文件，跑完后新出现的（不含被忽略的）算作产物；
 * 检查被停止时同样计算。只读预设的检查写不了工作区，新出现的文件只能是同一工作区里别的写入者写的
 * （只读 Agent 不受写锁限制，6.6），一律不算产物。
 * 通过的树（6.6 第 2 步）：跑之前和跑完后各核对一次，两次工作区都干净、树也没变才给出；中途有人改了工作区或者
 * 移动了 HEAD，就给 null，合并时不拿它跳过检查。
 */
export async function runChecks(input: RunChecksInput): Promise<CheckRunResult> {
  const repo = input.git.repo(input.workspacePath);
  const known = input.knownArtifacts ?? [];
  const readOnly = input.preset === "read_only";
  const before = readOnly ? null : new Set(await untrackedFiles(repo));
  const tree = await cleanTree(repo, known).catch(() => null);
  const owner = input.owner ?? { kind: "check_run" as const, id: input.checkRunId };
  const { items: results, noSandbox } = await runList({
    ...input,
    cwd: input.workspacePath,
    network: input.network ?? false,
    runId: input.checkRunId,
    owner,
    stopOnFailure: false,
    timeoutReason: "check_timeout",
  });
  // 没有沙箱：一条都没跑，不能当成通过（合并时也不拿它跳过检查）；核心按 noSandbox 记为"跳过：没有沙箱"。
  if (noSandbox) return { status: "failed", results, artifacts: [], tree: null, noSandbox: true };
  const artifacts = before ? (await untrackedFiles(repo)).filter((f) => !before.has(f)) : [];
  // 检查自己留下的产物不算改了工作区。
  const treeAfter = tree === null ? null : await cleanTree(repo, [...known, ...artifacts]).catch(() => null);
  const verifiedTree = tree && treeAfter && tree.head === treeAfter.head && tree.tree === treeAfter.tree ? tree.tree : null;
  return { status: overallStatus(results, input.signal?.aborted ?? false), results, artifacts,
    tree: verifiedTree, ...(treeAfter && { headCommit: treeAfter.head }) };
}

/** 检查产物清单的维护（6.4）：文件被删掉、被加进 .gitignore 或者已经被跟踪的，从清单里移除。 */
export async function pruneArtifacts(git: Git, workspacePath: string, artifacts: readonly string[]): Promise<string[]> {
  const current = new Set(await untrackedFiles(git.repo(workspacePath)));
  return artifacts.filter((a) => {
    const d = a.replace(/\/+$/, "");
    return current.has(d) || [...current].some((c) => c.startsWith(`${d}/`));
  });
}

export interface RunInitInput extends SandboxContext {
  git: Git;
  workspacePath: string;
  projectRoot: string;
  /** 项目声明的要复制的被忽略文件。 */
  copyIgnored: readonly string[];
  /** 已批准的初始化命令。 */
  configs: readonly CommandConfig[];
  /** 这次初始化的检查运行编号（workspace.init 的 checkRunId）。 */
  runId: string;
  /** 初始化命令挂在工作区名下（4.5）。 */
  owner: { kind: ProcessOwnerKind; id: string };
  /** 默认允许联网（D-139）。 */
  network?: boolean;
}

export interface InitOutcome extends InitResult {
  copy: CopyResult;
}

function initMessage(results: readonly CheckResultItem[], copy: CopyResult): string | null {
  const parts: string[] = [];
  const bad = results.find((r) => r.status !== "passed" && r.status !== "skipped");
  if (bad) {
    const what = bad.status === "timed_out" ? "超时" : bad.status === "cancelled" ? "被取消" : `失败（退出码 ${bad.exitCode ?? "无"}）`;
    parts.push(`初始化命令"${bad.name}"${what}`);
    if (bad.outputTail) parts.push(bad.outputTail.split("\n").slice(-10).join("\n"));
  }
  if (copy.missing.length > 0) parts.push(`项目里没有这些要复制的文件：${copy.missing.join("、")}`);
  if (copy.skipped.length > 0) parts.push(`没有复制：${copy.skipped.join("、")}`);
  return parts.length > 0 ? parts.join("\n") : null;
}

/** workspace.init（D-139）：先复制被忽略的文件，再依次跑初始化命令（工作区可写，默认联网），一条失败就停。可重放。 */
export async function runInit(input: RunInitInput): Promise<InitOutcome> {
  const copy = await copyIgnoredFiles(input.git, input.projectRoot, input.workspacePath, input.copyIgnored);
  const { items: results, noSandbox } = await runList({
    ...input,
    cwd: input.workspacePath,
    preset: "workspace_write",
    network: input.network ?? true,
    agentId: null,
    stopOnFailure: true,
    timeoutReason: "command_timeout",
  });
  // 没有沙箱：跳过初始化，工作区照常建好，派活结果和任务简报里写明（m4-spec 第 10 节）。
  if (noSandbox) {
    const rest = initMessage([], copy);
    const msg = (input.noSandboxText ?? LOCAL_NO_SANDBOX_TEXT).initMessage;
    return { status: "passed", results, message: rest ? `${msg}\n${rest}` : msg, copy, noSandbox: true };
  }
  const status = overallStatus(results, input.signal?.aborted ?? false);
  return { status, results, message: initMessage(results, copy), copy };
}

export interface RunMergeCheckInput extends SandboxContext {
  /** 受管合并只接受这一棵树。初始化也禁止联网、复制被忽略文件。 */
  expectedTree?: string;
  git: Git;
  projectRoot: string;
  /** 临时 worktree 的路径（比如 <worktreesDir>/<项目>/<mergeId>）。 */
  tempPath: string;
  mergeCommit: string;
  copyIgnored: readonly string[];
  initConfigs: readonly CommandConfig[];
  checkConfigs: readonly CommandConfig[];
  checkRunId: string;
  /** 调试用：不删临时 worktree。 */
  keepWorktree?: boolean;
}

/**
 * merge.check（6.6 第 2 步）：在临时 worktree 里签出合并提交，复制被忽略的文件、跑初始化（联网），
 * 再跑项目检查（工作区可写，断网）。临时 worktree 用完就删。进程挂在这次检查运行名下。
 */
export async function runMergeCheck(input: RunMergeCheckInput): Promise<MergeCheckResult> {
  const owner = { kind: "check_run" as const, id: input.checkRunId };
  await addDetachedWorktree(input.git, input.projectRoot, input.tempPath, input.mergeCommit);
  try {
    const init = await runInit({
      ...input,
      workspacePath: input.tempPath,
      network: input.expectedTree === undefined,
      copyIgnored: input.expectedTree === undefined ? input.copyIgnored : [],
      configs: input.initConfigs,
      runId: `${input.checkRunId}-init`,
      owner,
    });
    // 没有沙箱：检查也跑不了，记为跳过；合并要你在网页上选"不跑检查直接合并"（m4-spec 第 10 节，核心按 noSandbox 处理）。
    if (init.noSandbox) {
      const note = (input.noSandboxText ?? LOCAL_NO_SANDBOX_TEXT).note;
      return { status: "failed", results: [...init.results, ...input.checkConfigs.map((c) => skippedItem(c, note))], phase: "check", noSandbox: true };
    }
    if (init.status !== "passed") return { status: init.status, results: init.results, phase: "init" };
    if (input.expectedTree !== undefined) {
      const actual = await cleanTree(input.git.repo(input.tempPath), []).catch(() => null);
      if (!actual || actual.tree !== input.expectedTree)
        return { status: "failed", results: init.results, phase: "init", tree: null };
    }
    const checks = await runChecks({
      ...input,
      workspacePath: input.tempPath,
      configs: input.checkConfigs,
      preset: "workspace_write",
      network: false,
      agentId: null,
      owner,
    });
    const verified = input.expectedTree === undefined || checks.tree === input.expectedTree;
    return { status: verified ? checks.status : "failed", results: [...init.results, ...checks.results], phase: "check",
      ...(input.expectedTree !== undefined && { tree: verified ? checks.tree : null }),
      ...(checks.noSandbox ? { noSandbox: true as const } : {}) };
  } finally {
    if (!input.keepWorktree) await removeWorktree(input.git, input.projectRoot, input.tempPath);
  }
}
