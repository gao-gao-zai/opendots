// SPDX-License-Identifier: GPL-3.0-or-later
// 助手管进程（m7-spec 4.1–4.4）：proc.*、运行记录、单实例锁、断线清理、重连清理、fs.pruneTmp。
//
// 进程隔离直接用 server 包的 S/process/linux.ts（4.1 的选法：root 用系统的 systemd scope；否则 systemd --user、
// 委派的 cgroup v2、最后进程组），实例键按实例编号算。进程组方式另外补环境变量标记扫描和定期记后代（kill.ts）。
//
// 和规格的出入（写在交付说明里）：
//   - 断线收尾（4.3）确认没了的不删记录，只删 scratch：这时结果报不回本机，删了的话本机会把它们当成"助手没提到的"，
//     写锁永远不放。记录留着，下次连上时 4.4 的清理照样判成"没了"并报回去（4.2"删记录只有两种时候"）。
//   - 重连清理判成"没了"的记录，等本机记下结束（process.exited 接受了）、发来 proc.forget 才删；没发来就下次再报一遍。
//   - 助手自己管的进程（clone，10.3，记录里 owner 是 helper）：本机库里没有它的进程记录，所以不经 proc.*、不进清理结果，
//     确认没了就连记录带 scratch（同级的临时目录）一起删。
import { createHash, randomBytes } from "node:crypto";
import { access, lstat, mkdir, open, readFile, realpath, rename, rm } from "node:fs/promises";
import { posix } from "node:path";
import type { Readable, Writable } from "node:stream";
import { waitExit, type Backend, type ContainerHandle, type Launched } from "@opendots/server/process/backend";
import { CGROUP_ROOT } from "@opendots/server/process/cgroup";
import { createLinuxBackend, type LinuxStrategy } from "@opendots/server/process/linux";
import { CommandNotFoundError, resolveCommand } from "@opendots/server/process/resolve";
import type { HelperFacts } from "../facts.ts";
import type { Channel, Mux } from "../protocol/mux.ts";
import { type Handler, OpError } from "../protocol/rpc.ts";
import {
  type CleanupResult,
  type Evt,
  fsPruneTmpParamsSchema,
  type InheritEnv,
  type IsolationMode,
  type LocalHello,
  type Op,
  type ProcExitedEvt,
  type ProcKind,
  type ProcSpawnParams,
  procForgetParamsSchema,
  procSpawnParamsSchema,
  type ProcSpawnResult,
  procTerminateParamsSchema,
  RPC_ERROR,
  RUNNER_MISMATCH,
} from "../protocol/schema.ts";
import { MARKER_ENV, Killer, type RunTarget } from "./kill.ts";
import { helperInstanceKey, type InstanceLayout, isCloneScratch, isInside } from "./layout.ts";
import { InstanceLock } from "./lock.ts";
import { fillInherited, type LoginEnvResult, readLoginEnv } from "./login-env.ts";
import { cmdlineHash, createProcFs, type ProcFs } from "./procfs.ts";
import { MAX_DESCENDANTS, type RunRecord, RunStore } from "./records.ts";
import { pruneTmp } from "./tmp.ts";

/** 进程相关的错误码（RES 的 error.code）。 */
export const PROC_ERROR = {
  duplicate: "duplicate_process",
  unknownProcess: "unknown_process",
  stillRunning: "still_running",
  commandNotFound: "command_not_found",
  spawnFailed: "spawn_failed",
  badScratch: "bad_scratch",
  closing: "closing",
} as const;

export interface ProcessServiceOptions {
  layout: InstanceLayout;
  log: (line: string) => void;
  procfs?: ProcFs;
  /** 测试注入：直接给一个后端。 */
  backend?: Backend;
  /** 测试用：指定隔离方式（不给就自动探测，4.1）。 */
  force?: LinuxStrategy;
  cgroupRoot?: string;
  /** 杀进程树最多等多久（4.3、4.4：10 秒）。 */
  killWaitMs?: number;
  /** 单实例锁：SIGTERM 之后等多久（4.4：15 秒）。 */
  lockTermWaitMs?: number;
  /** 进程组方式下多久记一次后代（4.1）。 */
  descendantIntervalMs?: number;
  /** 进程树结束后最多再等多久让输出管道关闭。 */
  streamCloseTimeoutMs?: number;
  now?: () => Date;
  /**
   * 读服务器的登录环境（3.5，测试注入）。不给时跑 `$SHELL -lc 'env -0'`（SHELL 取助手自己的环境）。
   * 第一次有 proc.spawn 要继承变量时读（只读一次，最多 10 秒），用不着的连接不跑登录 shell；结果只在内存里。
   */
  loginEnv?: () => Promise<LoginEnvResult>;
}

interface Run {
  rec: RunRecord;
  kind: ProcKind;
  /** 助手自己管的（clone）：退出时不发 proc.exited，调 onExit。 */
  owned: boolean;
  onExit: ((code: number | null, signal: string | null) => void) | null;
  cwd: string;
  launched: Launched;
  handle: ContainerHandle;
  channels: Channel[];
  state: "running" | "exited";
  /** 进程树确认结束、事件发出去以后 resolve。 */
  settled: Promise<void>;
  /** 记录的写入排成一队，免得定期记后代和 forget 撞在一起。 */
  writes: Promise<void>;
  /** 后代已用于进程树核对，但最近一次落盘尚未成功。 */
  descendantsDirty: boolean;
}

const sleep = (ms: number): Promise<void> =>
  new Promise((r) => {
    const t = setTimeout(r, ms);
    t.unref?.();
  });

function errText(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

function isolationOf(strategy: string, uid: number): IsolationMode {
  if (strategy === "systemd") return uid === 0 ? "systemd-system" : "systemd-user";
  if (strategy === "cgroup") return "cgroup";
  return "pgroup";
}

function sameIdentity(a: { machineIdHash: string; uid: number }, b: { machineIdHash: string; uid: number }): boolean {
  return a.machineIdHash === b.machineIdHash && a.uid === b.uid;
}

/** 写入 instance.json 的内容（3.4）。 */
interface InstanceFile {
  instanceId: string;
  identity: { machineIdHash: string; uid: number };
  firstConnectedAt: string;
}

/** 助手自己起的进程（clone，10.3）的参数。 */
export interface OwnedSpawn {
  processId: string;
  kind: ProcKind;
  command: string;
  args: string[];
  cwd: string;
  env: Record<string, string>;
  /** clone 的同级临时目录（isCloneScratch），或实例目录下面的。 */
  scratch: string | null;
  /** 子进程 stderr 的每一块。 */
  onStderr: (chunk: Buffer) => void;
  /** 子进程 stdout 的每一块；不给就读空（装 SDK 的 npm 要看 stdout）。 */
  onStdout?: (chunk: Buffer) => void;
}

export interface OwnedRun {
  pid: number;
  /** 进程树确认结束以后 resolve（收尾时可能一直不 resolve：由收尾去杀、删）。 */
  exited: Promise<{ code: number | null; signal: string | null }>;
}

export class ProcessService {
  private readonly o: ProcessServiceOptions;
  readonly layout: InstanceLayout;
  readonly procfs: ProcFs;
  readonly store: RunStore;
  readonly lock: InstanceLock;
  readonly instanceKey: string;
  private backendInst: Backend | null = null;
  private killerInst: Killer | null = null;
  private facts: HelperFacts | null = null;
  private isolation: IsolationMode | null = null;
  private readonly runs = new Map<string, Run>();
  /** 重连清理判成没了、等本机收到 HELLO 后再删的记录。 */
  private closing = false;
  /**
   * 还没起完的进程（proc.spawn 和助手自己起的 clone、npm）：收尾时等它们起完（或失败）再杀，免得漏掉断线那一刻刚起来的进程。
   * 进程起了以后要等容器就绪、读一次启动时间才登记进 runs，机器忙时这段能有几百毫秒。
   */
  private readonly spawning = new Set<Promise<unknown>>();
  private preparing: Promise<unknown> | null = null;
  private tracker: NodeJS.Timeout | null = null;
  private tracking = false;
  private emit: ((evt: Evt) => void) | null = null;
  private mux: Mux | null = null;
  /** 服务器的登录环境（3.5）：握手时开始读，只在内存里。 */
  private loginEnvP: Promise<LoginEnvResult> | null = null;
  /** HELLO 里本机给的 claude-runner.mjs 的 sha256（3.5：起 runner 前核对）；没传 runner 为 null。 */
  private runnerHash: string | null = null;

  constructor(o: ProcessServiceOptions) {
    this.o = o;
    this.layout = o.layout;
    this.procfs = o.procfs ?? createProcFs();
    this.store = new RunStore(o.layout.runsDir);
    this.instanceKey = helperInstanceKey(o.layout.instanceId);
    this.lock = new InstanceLock({
      lockFile: o.layout.lockFile,
      pidFile: o.layout.pidFile,
      instanceId: o.layout.instanceId,
      procfs: this.procfs,
      log: o.log,
      ...(o.lockTermWaitMs === undefined ? {} : { termWaitMs: o.lockTermWaitMs }),
    });
  }

  private get killWaitMs(): number {
    return this.o.killWaitMs ?? 10_000;
  }

  /** 进程隔离的后端（平台 git 的 `git.run` 也用它的平台容器，G1）。 */
  get backend(): Backend {
    this.backendInst ??=
      this.o.backend ??
      createLinuxBackend({
        dataDir: this.layout.instanceDir,
        instanceKey: this.instanceKey,
        ...(this.o.force === undefined ? {} : { force: this.o.force }),
        ...(this.o.cgroupRoot === undefined ? {} : { cgroupRoot: this.o.cgroupRoot }),
        logger: {
          warn: (m, meta) => this.o.log(`${m}${meta ? ` ${JSON.stringify(meta)}` : ""}`),
          error: (m, meta) => this.o.log(`${m}${meta ? ` ${JSON.stringify(meta)}` : ""}`),
          info: (m, meta) => this.o.log(`${m}${meta ? ` ${JSON.stringify(meta)}` : ""}`),
        },
      });
    return this.backendInst;
  }

  private get killer(): Killer {
    if (this.killerInst === null) throw new Error("还没准备好");
    return this.killerInst;
  }

  /**
   * 平台自己起、不登记运行记录的进程树（W1 的沙箱探测，在平台容器里跑）：按容器、根进程、环境变量标记找全、杀掉。
   * `bwrap --new-session` 会逃出进程组（X5、X6），进程组方式下靠标记兜住。确认一个不剩返回 true。
   */
  async killTree(t: { container: string; pid: number; marker: string }, timeoutMs: number): Promise<boolean> {
    const target: RunTarget = { container: t.container, pid: t.pid, startTicks: null, cmdlineHash: "", marker: t.marker, descendants: [], trustRoot: true };
    return this.killer.kill(target, Date.now() + timeoutMs).catch(() => false);
  }

  /** 当前的隔离方式（prepare 之后才有）。 */
  get isolationMode(): IsolationMode | null {
    return this.isolation;
  }

  // ---- 握手前（4.4） ----

  /** 回 HELLO 之前：建目录、拿锁、核对 instance.json、探测隔离方式、清理上一次留下的、清临时目录。 */
  prepare(hello: LocalHello, facts: HelperFacts): Promise<{ isolation: IsolationMode; cleanup: CleanupResult }> {
    const p = this.doPrepare(hello, facts);
    this.preparing = p.catch(() => {});
    return p;
  }

  private async doPrepare(hello: LocalHello, facts: HelperFacts): Promise<{ isolation: IsolationMode; cleanup: CleanupResult }> {
    this.facts = facts;
    this.runnerHash = hello.claudeRunnerHash;
    const L = this.layout;
    for (const d of [L.root, posix.dirname(L.instanceDir), L.instanceDir, L.runsDir, posix.dirname(L.tmpAgents), L.tmpAgents, L.tmpRuns, L.emptyHooksDir, L.worktreesDir]) {
      await mkdir(d, { recursive: true, mode: 0o700 });
    }
    for (const d of [L.instanceDir, L.runsDir]) {
      const st = await lstat(d);
      if (!st.isDirectory()) throw new Error(`${d} 不是目录`);
    }
    await this.lock.acquire();
    if (this.closing) throw new Error("正在收尾");
    const identityOk = await this.checkInstanceFile(facts);
    const strategy = await this.backend.strategy();
    this.isolation = isolationOf(strategy, facts.identity.uid);
    this.killerInst = new Killer({
      procfs: this.procfs,
      cgroupRoot: this.o.cgroupRoot ?? CGROUP_ROOT,
      instanceKey: this.instanceKey,
      scanMarkers: this.isolation === "pgroup",
      log: this.o.log,
    });
    if (this.isolation === "pgroup") this.o.log("进程组方式：沙箱里的子进程可能逃出进程组，靠环境变量标记和定期记下的后代兜底");
    const cleanup = await this.cleanupLeftovers(facts, identityOk);
    if (this.isolation !== "pgroup") {
      // 没有记录的容器（起了进程、还没来得及写记录就被 SIGKILL 的）：本实例的 scope、cgroup 都收掉。这时这条连接还没起任何进程。
      await Promise.race([this.backend.cleanupOrphans().catch((e: unknown) => this.o.log(`清理没有记录的容器失败：${errText(e)}`)), sleep(this.killWaitMs)]);
    }
    try {
      const r = await pruneTmp({ instanceDir: L.instanceDir, tmpAgents: L.tmpAgents, tmpRuns: L.tmpRuns, keep: hello.keepTmp, inUse: [] });
      if (r.failed.length > 0) this.o.log(`有 ${r.failed.length} 个临时目录删不掉`);
    } catch (e) {
      this.o.log(`清临时目录失败：${errText(e)}`);
    }
    return { isolation: this.isolation, cleanup };
  }

  /** instance.json 不在就写一份；在的话核对实例编号和身份。对不上返回 false（之后判不了"没了"，只能"不知道"）。 */
  private async checkInstanceFile(facts: HelperFacts): Promise<boolean> {
    const f = this.layout.instanceFile;
    let text: string | null = null;
    try {
      text = await readFile(f, "utf8");
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e;
    }
    if (text === null) {
      const content: InstanceFile = {
        instanceId: this.layout.instanceId,
        identity: facts.identity,
        firstConnectedAt: (this.o.now?.() ?? new Date()).toISOString(),
      };
      const tmp = `${f}.${randomBytes(4).toString("hex")}.tmp`;
      const fh = await open(tmp, "wx", 0o600);
      try {
        await fh.writeFile(`${JSON.stringify(content)}\n`);
        await fh.sync();
      } finally {
        await fh.close();
      }
      await rename(tmp, f);
      return true;
    }
    try {
      const v = JSON.parse(text) as Partial<InstanceFile>;
      const ok = v.instanceId === this.layout.instanceId && v.identity !== undefined && sameIdentity(v.identity, facts.identity);
      if (!ok) this.o.log("instance.json 里的实例编号或身份和现在的对不上：上一次留下的进程只能报\"不知道\"");
      return ok;
    } catch {
      this.o.log("instance.json 解析不了");
      return false;
    }
  }

  private targetOf(rec: RunRecord, trustRoot: boolean): RunTarget {
    return {
      container: rec.container,
      pid: rec.pid,
      startTicks: rec.startTicks,
      cmdlineHash: rec.cmdlineHash,
      marker: rec.marker,
      descendants: rec.descendants,
      trustRoot,
    };
  }

  /** 4.4 第 2、3 步：逐份看 runs/ 里的记录。 */
  private async cleanupLeftovers(facts: HelperFacts, identityOk: boolean): Promise<CleanupResult> {
    const { records, bad } = await this.store.readAll();
    for (const b of bad) this.o.log(`运行记录解析不了，留着：${b}`);
    const gone: string[] = [];
    const stuck: string[] = [];
    const unknown: string[] = [];
    const goneOk = (rec: RunRecord): boolean => identityOk && sameIdentity(rec.identity, facts.identity);
    const toKill: RunRecord[] = [];
    for (const rec of records) {
      if (rec.bootId !== facts.bootId) {
        gone.push(rec.processId);
        continue;
      }
      const p = await this.killer.probe(this.targetOf(rec, false));
      if (p.root === "match" || p.containerAlive || p.alive.length > 0) toKill.push(rec);
      else if (p.root === "changed") unknown.push(rec.processId);
      else if (goneOk(rec)) gone.push(rec.processId);
      else unknown.push(rec.processId);
    }
    const deadline = Date.now() + this.killWaitMs;
    await Promise.all(
      toKill.map(async (rec) => {
        const t = this.targetOf(rec, false);
        const killed = await this.killer.kill(t, deadline).catch(() => false);
        const p = await this.killer.probe(t);
        if (!killed || p.containerAlive || p.alive.length > 0) stuck.push(rec.processId);
        else if (p.root !== "absent" || !goneOk(rec)) unknown.push(rec.processId);
        else gone.push(rec.processId);
      }),
    );
    const byId = new Map(records.map((r) => [r.processId, r]));
    for (const id of gone) {
      const rec = byId.get(id);
      if (rec?.scratch != null) await this.removeScratch(rec.scratch, rec.kind);
    }
    if (gone.length + stuck.length + unknown.length > 0) {
      this.o.log(`上一次留下的进程：没了 ${gone.length} 个，杀不掉 ${stuck.length} 个，不知道 ${unknown.length} 个`);
    }
    // 助手自己管的（clone）：本机不认识这些编号，不报；没了的连记录一起删，没确认的留着下次再看
    const owned = (id: string): boolean => byId.get(id)?.owner === "helper";
    for (const id of gone.filter(owned)) await this.store.remove(id).catch((e: unknown) => this.o.log(`删运行记录失败：${id}：${errText(e)}`));
    const left = [...stuck, ...unknown].filter(owned);
    if (left.length > 0) this.o.log(`助手自己起的进程（clone）有 ${left.length} 个没确认清掉，记录留着下次再看`);
    const reported = (ids: string[]): string[] => ids.filter((id) => !owned(id)).sort();
    return { gone: reported(gone), stuck: reported(stuck), unknown: reported(unknown) };
  }

  /**
   * 删 scratch：只许在实例目录下面，上一级 realpath 以后也还在下面。
   * clone 的（kind 是 clone）另外认同级的临时目录（10.3）：名字带临时目录的标记，上一级 realpath 后不变，本身是目录、不是符号链接。
   */
  async removeScratch(p: string, kind: ProcKind): Promise<void> {
    if (kind === "clone" && isCloneScratch(p)) {
      try {
        const parent = posix.dirname(p);
        let realParent: string;
        try {
          realParent = await realpath(parent);
        } catch {
          return; // 上一级都不在了
        }
        if (realParent !== parent) {
          this.o.log(`clone 的临时目录的上一级经过了符号链接，不删：${p}`);
          return;
        }
        let st;
        try {
          st = await lstat(p);
        } catch {
          return; // 已经没了（改名成目标了、删过了）
        }
        if (!st.isDirectory()) {
          this.o.log(`clone 的临时目录不是目录，不删：${p}`);
          return;
        }
        await rm(p, { recursive: true, force: true });
      } catch (e) {
        this.o.log(`删 clone 的临时目录失败：${p}：${errText(e)}`);
      }
      return;
    }
    try {
      if (!isInside(this.layout.instanceDir, p)) {
        this.o.log(`scratch 不在实例目录下面，不删：${p}`);
        return;
      }
      const realInstance = await realpath(this.layout.instanceDir);
      let parent: string;
      try {
        parent = await realpath(posix.dirname(p));
      } catch {
        return; // 上一级都不在了
      }
      const expected = posix.join(realInstance, posix.relative(this.layout.instanceDir, posix.dirname(p)));
      if (parent !== expected) {
        this.o.log(`scratch 的上一级经过了符号链接，不删：${p}`);
        return;
      }
      await rm(p, { recursive: true, force: true });
    } catch (e) {
      this.o.log(`删 scratch 失败：${p}：${errText(e)}`);
    }
  }

  // ---- 握手后 ----

  /** 各 op 的处理函数（Helper 的 handlers 钩子调）。 */
  handlers(deps: { mux: Mux; emit: (evt: Evt) => void }): Partial<Record<Op, Handler>> {
    this.mux = deps.mux;
    this.emit = deps.emit;
    // 判成没了的记录不在这里删：本机记下结束（process.exited 接受了）以后逐个发 proc.forget 再删（4.2：报回了本机才删）。
    // 收到第一条 REQ 只说明 HELLO 到了，本机那边可能还没提交、提交被拒或者中途崩了（N1 复核 LIFE-7）。
    if (this.isolation === "pgroup") {
      this.tracker = setInterval(() => void this.trackDescendants(), this.o.descendantIntervalMs ?? 5_000);
      this.tracker.unref?.();
    }
    return {
      "proc.spawn": (params, ctx) => {
        const p = this.spawn(params as ProcSpawnParams, ctx.signal);
        const tracked = p.catch(() => {});
        this.spawning.add(tracked);
        void tracked.finally(() => this.spawning.delete(tracked));
        return p;
      },
      "proc.terminate": (params) => {
        const p = procTerminateParamsSchema.parse(params);
        this.notOwned(p.processId);
        return this.terminate(p.processId, p.timeoutMs ?? this.killWaitMs);
      },
      "proc.forget": (params) => {
        const p = procForgetParamsSchema.parse(params);
        this.notOwned(p.processId);
        return this.forget(p.processId);
      },
      "proc.list": async () => ({
        processes: [...this.runs.values()].filter((r) => !r.owned).map((r) => ({
          processId: r.rec.processId,
          kind: r.kind,
          pid: r.handle.pid,
          container: r.handle.container,
          state: r.state,
        })),
      }),
      "fs.pruneTmp": async (params) => {
        const p = fsPruneTmpParamsSchema.parse(params);
        const inUse = [...this.runs.values()].flatMap((r) => [r.cwd, ...(r.rec.scratch === null ? [] : [r.rec.scratch])]);
        try {
          return await pruneTmp({
            instanceDir: this.layout.instanceDir,
            tmpAgents: this.layout.tmpAgents,
            tmpRuns: this.layout.tmpRuns,
            keep: p,
            inUse,
          });
        } catch (e) {
          throw new OpError(RPC_ERROR.failed, errText(e));
        }
      },
    };
  }

  /** 本机的 proc.terminate、proc.forget 碰不了助手自己管的进程（本机不认识这些编号）。 */
  private notOwned(processId: string): void {
    if (this.runs.get(processId)?.owned) throw new OpError(PROC_ERROR.unknownProcess, `这条连接上没有进程 ${processId}`);
  }

  private async recordExists(processId: string): Promise<boolean> {
    try {
      await access(this.store.file(processId));
      return true;
    } catch {
      return false;
    }
  }

  /** 开始读登录环境（只读一次）。 */
  private startLoginEnv(): Promise<LoginEnvResult> {
    this.loginEnvP ??= (this.o.loginEnv ?? (() => readLoginEnv({ shell: process.env.SHELL, env: process.env, cwd: process.cwd() })))().then(
      (r) => {
        // 只记变量个数和原因，不记名字以外的东西（值可能是密钥，8.2）
        this.o.log(r.problem === null ? `读到服务器的登录环境：${r.env.size} 个变量` : `没读出服务器的登录环境（${r.problem}），要继承的变量一律不填`);
        return r;
      },
      (e: unknown) => {
        this.o.log(`没读出服务器的登录环境（${errText(e)}），要继承的变量一律不填`);
        return { env: new Map<string, string>(), problem: errText(e) };
      },
    );
    return this.loginEnvP;
  }

  /** proc.spawn（4.2：记录 fsync 之后才回成功）。 */
  async spawn(raw: ProcSpawnParams, signal: AbortSignal): Promise<ProcSpawnResult> {
    const params = procSpawnParamsSchema.parse(raw);
    if (this.closing || this.mux === null || this.facts === null) throw new OpError(PROC_ERROR.closing, "助手正在收尾");
    const { processId } = params;
    if (this.runs.has(processId) || (await this.recordExists(processId))) {
      throw new OpError(PROC_ERROR.duplicate, `进程编号 ${processId} 已经用过了`);
    }
    if (params.scratch !== null && !isInside(this.layout.instanceDir, params.scratch)) {
      throw new OpError(PROC_ERROR.badScratch, "scratch 只许在实例目录下面");
    }
    // 要继承的变量由助手从登录环境填（3.5、8.2、9.1）：本机给了的不覆盖，值不回本机
    const inherit = params.inherit ?? null;
    const childEnv = inherit === null ? { ...params.env } : fillInherited(params.env, inherit, (await this.startLoginEnv()).env).env;
    if (this.closing) throw new OpError(PROC_ERROR.closing, "助手正在收尾");
    const file = this.resolveFile(params.command, childEnv, params.cwd);
    if (params.claudeRunner === true) await this.checkRunner(params.args[0]);
    const mux = this.mux;
    const channels: Channel[] = [];
    try {
      for (const id of [params.stdio.stdin, params.stdio.stdout, params.stdio.stderr]) channels.push(mux.acceptChannel(id));
    } catch (e) {
      for (const c of channels) c.destroy();
      throw new OpError(RPC_ERROR.badParams, errText(e));
    }
    const [stdinCh, stdoutCh, stderrCh] = channels as [Channel, Channel, Channel];
    const run = await this.launchRecorded({
      processId,
      kind: params.kind,
      argv: [file, ...params.args],
      cwd: params.cwd,
      env: childEnv,
      scratch: params.scratch,
      owner: null,
      channels,
      wire: (launched) => this.wireStdio(launched, stdinCh, stdoutCh, stderrCh),
      onExit: null,
    });
    if (params.deadlineMs !== undefined) {
      // 时限（m7-spec 6.6）：本机的计时器丢了也不会跑过头。到点杀整棵树，之后照常由 watchExit 确认、发 proc.exited
      const t = setTimeout(() => {
        if (run.state === "exited") return;
        this.o.log(`进程 ${processId} 到了时限，杀整棵树`);
        void this.killer.kill(this.targetOf(run.rec, true), Date.now() + this.killWaitMs).catch(() => false);
      }, params.deadlineMs);
      t.unref?.();
      void run.settled.finally(() => clearTimeout(t));
    }
    if (signal.aborted && !this.closing) {
      // 本机取消了：本机会当成没起来，进程不能留着
      const gone = await this.terminate(processId, this.killWaitMs);
      if (gone.exited) await run.settled;
      throw new OpError(RPC_ERROR.cancelled, "本机取消了");
    }
    return {
      pid: run.handle.pid,
      startTicks: run.rec.startTicks,
      startedAtOs: run.handle.startedAtOs,
      container: run.handle.container,
      bootId: run.rec.bootId,
      file,
    };
  }

  /**
   * 起 claude-runner 之前核对（3.5）：第一个参数是 `<根>/bin/<助手版本>/claude-runner.mjs`，内容的 sha256 等于 HELLO 里的。
   * 对不上（本机没传 runner、文件被换了、路径不是这一版的）回 runner_mismatch，不起。
   */
  private async checkRunner(arg: string | undefined): Promise<void> {
    const facts = this.facts!;
    const want = this.runnerHash;
    if (want === null) throw new OpError(RUNNER_MISMATCH, "本机没有传 claude-runner.mjs，起不了 runner（从源码跑的 OpenDots 没有打包好的 runner，服务器上的 Claude 要用出包后的 OpenDots）");
    const expected = posix.join(this.layout.root, "bin", facts.helperVersion, "claude-runner.mjs");
    if (arg !== expected) throw new OpError(RUNNER_MISMATCH, `runner 的路径应是 ${expected}`);
    let got: string;
    try {
      got = createHash("sha256").update(await readFile(expected)).digest("hex");
    } catch (e) {
      throw new OpError(RUNNER_MISMATCH, `读不了 ${expected}：${errText(e)}`);
    }
    if (got !== want) throw new OpError(RUNNER_MISMATCH, `${expected} 的内容和本机传过去的不一样`);
  }

  /**
   * 按本机给的名字和前缀从登录环境填变量（8.2、9.1）：助手自己起的进程（装 SDK 的 npm）也用这一套。值不出助手。
   */
  async withInherited(env: Readonly<Record<string, string>>, inherit: InheritEnv | null): Promise<Record<string, string>> {
    if (inherit === null) return { ...env };
    return fillInherited(env, inherit, (await this.startLoginEnv()).env).env;
  }

  /** 正在收尾（断线了）：助手自己管的进程由收尾去杀、删。 */
  get isClosing(): boolean {
    return this.closing;
  }

  /**
   * 助手自己起的进程（clone，10.3）：照 4.2 记运行记录（owner 是 helper），不经本机的通道：stdin 一开始就关，stdout 读空，
   * stderr 交给 onStderr。退出时不发 proc.exited，`exited` 在进程树确认结束后 resolve。用完调 forgetOwned。
   */
  spawnOwned(o: OwnedSpawn): Promise<OwnedRun> {
    if (this.closing || this.facts === null) return Promise.reject(new OpError(PROC_ERROR.closing, "助手正在收尾"));
    // 起完之前收尾已经开始的：收尾等它登记进 runs 再一起杀（不然收尾拍的那份表里没有它，git 会一直跑着）
    const p = this.doSpawnOwned(o);
    const tracked = p.catch(() => {});
    this.spawning.add(tracked);
    void tracked.finally(() => this.spawning.delete(tracked));
    return p;
  }

  private async doSpawnOwned(o: OwnedSpawn): Promise<OwnedRun> {
    if (this.runs.has(o.processId) || (await this.recordExists(o.processId))) {
      throw new OpError(PROC_ERROR.duplicate, `进程编号 ${o.processId} 已经用过了`);
    }
    if (this.closing) throw new OpError(PROC_ERROR.closing, "助手正在收尾");
    if (o.scratch !== null && !(o.kind === "clone" && isCloneScratch(o.scratch)) && !isInside(this.layout.instanceDir, o.scratch)) {
      throw new OpError(PROC_ERROR.badScratch, "scratch 不合格");
    }
    const file = this.resolveFile(o.command, o.env, o.cwd);
    let onExit!: (code: number | null, signal: string | null) => void;
    const exited = new Promise<{ code: number | null; signal: string | null }>((resolve) => {
      onExit = (code, signal) => resolve({ code, signal });
    });
    const ended = (r: Readable): Promise<void> =>
      new Promise((done) => {
        if (r.readableEnded || r.destroyed) return done();
        r.once("end", () => done());
        r.once("close", () => done());
      });
    const run = await this.launchRecorded({
      processId: o.processId,
      kind: o.kind,
      argv: [file, ...o.args],
      cwd: o.cwd,
      env: o.env,
      scratch: o.scratch,
      owner: "helper",
      channels: [],
      wire: (launched) => {
        launched.stdin.on("error", () => {});
        launched.stdin.end();
        launched.stderr.on("data", (b: Buffer) => o.onStderr(b));
        const onStdout = o.onStdout;
        if (onStdout) launched.stdout.on("data", (b: Buffer) => onStdout(b));
        else launched.stdout.resume();
        return Promise.all([ended(launched.stdout), ended(launched.stderr)]).then(() => {});
      },
      onExit,
    });
    return { pid: run.handle.pid, exited };
  }

  /** 助手自己管的进程结束了（exited 之后）：删运行记录。scratch 由调用方先处理好（改名了或删了）。 */
  async forgetOwned(processId: string): Promise<void> {
    const run = this.runs.get(processId);
    if (run !== undefined) {
      if (!run.owned) throw new Error(`进程 ${processId} 不归助手管`);
      if (run.state !== "exited") throw new OpError(PROC_ERROR.stillRunning, `进程 ${processId} 还在跑`);
      this.runs.delete(processId);
      await run.writes.catch(() => {});
    }
    await this.store.remove(processId);
  }

  private resolveFile(command: string, env: Record<string, string>, cwd: string): string {
    try {
      // 按给子进程的 PATH 在服务器上找，posix，不在 cwd 里找；没有 PATH 就只认绝对路径
      return resolveCommand(command, { env, cwd, platform: "linux", fallbackPath: "" });
    } catch (e) {
      if (e instanceof CommandNotFoundError) throw new OpError(PROC_ERROR.commandNotFound, e.message);
      throw e;
    }
  }

  /**
   * 起进程、记运行记录（4.2）：先写一份只有标记的记录，起进程，等容器就绪，再写完整的记录（fsync）。
   * `wire` 在起进程后马上接输出；失败时关掉 `channels`、删记录，抛 OpError。
   */
  private async launchRecorded(o: {
    processId: string;
    kind: ProcKind;
    argv: [string, ...string[]];
    cwd: string;
    env: Record<string, string>;
    scratch: string | null;
    owner: "helper" | null;
    channels: Channel[];
    wire: (launched: Launched) => Promise<void>;
    onExit: Run["onExit"];
  }): Promise<Run> {
    const { processId, argv, channels } = o;
    const facts = this.facts!;
    const marker = `${this.layout.instanceId}:${processId}`;
    const env = { ...o.env, [MARKER_ENV]: marker };
    const rec: RunRecord = {
      v: 1,
      processId,
      kind: o.kind,
      phase: "starting",
      container: null,
      pid: null,
      startTicks: null,
      cmdlineHash: cmdlineHash(argv),
      bootId: facts.bootId,
      identity: facts.identity,
      marker,
      descendants: [],
      scratch: o.scratch,
      createdAt: (this.o.now?.() ?? new Date()).toISOString(),
      ...(o.owner === null ? {} : { owner: o.owner }),
    };
    const fail = async (code: string, e: unknown): Promise<never> => {
      for (const c of channels) c.destroy();
      await this.store.remove(processId).catch(() => {});
      throw new OpError(code, errText(e));
    };
    // 先写一份只有标记的记录：起了进程、还没写完整记录就被 SIGKILL 时，下次按标记找
    try {
      await this.store.write(rec);
    } catch (e) {
      return fail(RPC_ERROR.failed, `写运行记录失败：${errText(e)}`);
    }
    let launched: Launched;
    try {
      launched = await this.backend.launch({ argv, cwd: o.cwd, env, target: { kind: "managed", processId } });
    } catch (e) {
      return fail(PROC_ERROR.spawnFailed, e);
    }
    // 输出马上接上（本机的通道已经开好，只是还不往里发）
    const stderrTail: Buffer[] = [];
    const tailListener = (b: Buffer): void => {
      stderrTail.push(b);
      if (stderrTail.length > 16) stderrTail.shift();
    };
    launched.stderr.on("data", tailListener);
    const wired = o.wire(launched);
    let handle: ContainerHandle;
    try {
      handle = await launched.ready;
    } catch (e) {
      const tail = Buffer.concat(stderrTail).toString("utf8").trim().slice(-2000);
      return fail(PROC_ERROR.spawnFailed, `${errText(e)}${tail ? `：${tail}` : ""}`);
    } finally {
      launched.stderr.off("data", tailListener);
    }
    const st = await this.procfs.stat(handle.pid);
    rec.phase = "running";
    rec.container = handle.container;
    rec.pid = handle.pid;
    rec.startTicks = st?.startTicks ?? null;
    const run: Run = {
      rec,
      kind: o.kind,
      owned: o.owner !== null,
      onExit: o.onExit,
      cwd: o.cwd,
      launched,
      handle,
      channels,
      state: "running",
      settled: Promise.resolve(),
      writes: Promise.resolve(),
      descendantsDirty: false,
    };
    this.runs.set(processId, run);
    try {
      // 初始 running 记录也占据写队列，不能在更新的后代快照之后才完成 rename。
      run.writes = this.store.write(rec);
      await run.writes;
    } catch (e) {
      // 记录写不下去：不能让它没记录地跑着。杀不掉就留着那份只有标记的记录，下次清理按标记找
      const killed = await this.killer.kill(this.targetOf(rec, true), Date.now() + this.killWaitMs).catch(() => false);
      this.runs.delete(processId);
      if (!killed) {
        for (const c of channels) c.destroy();
        throw new OpError(RPC_ERROR.failed, `写运行记录失败、进程也没杀掉：${errText(e)}`);
      }
      return fail(RPC_ERROR.failed, `写运行记录失败：${errText(e)}`);
    }
    run.settled = this.watchExit(run, wired);
    return run;
  }

  /** 接 stdio。返回 stdout、stderr 都发完（END 已经进了写出队列，或者通道关了）的 promise。 */
  private wireStdio(launched: Launched, stdinCh: Channel, stdoutCh: Channel, stderrCh: Channel): Promise<void> {
    // stdin 通道：助手不写，自己的写端先半关闭
    stdinCh.end();
    const childIn: Writable = launched.stdin;
    childIn.on("error", () => {});
    stdinCh.pipe(childIn);
    // stdout、stderr 通道：本机不写；读端读空（对方的 END 才能让通道收掉）
    const out = (src: Readable, ch: Channel): Promise<void> => {
      ch.resume();
      src.pipe(ch);
      // 通道被本机重置了：子进程的输出照样读空，不让它卡在写管道上
      ch.once("close", () => {
        src.unpipe(ch);
        src.resume();
      });
      return new Promise((r) => {
        ch.once("finish", () => r());
        ch.once("close", () => r());
      });
    };
    return Promise.all([out(launched.stdout, stdoutCh), out(launched.stderr, stderrCh)]).then(() => {});
  }

  /** 根进程退出后：杀剩下的后代、确认整棵树没了、等输出发完，发 proc.exited。 */
  private async watchExit(run: Run, wired: Promise<void>): Promise<void> {
    const { code, signal } = await waitExit(run.launched.child);
    const t = this.targetOf(run.rec, true);
    for (let attempt = 1; ; attempt++) {
      if (await this.killer.kill(t, Date.now() + this.killWaitMs).catch(() => false)) break;
      if (this.closing) return; // 收尾那头接着杀
      this.o.log(`进程 ${run.rec.processId} 的进程树没能确认结束，第 ${attempt} 次，继续`);
      await sleep(Math.min(5_000, 200 * 2 ** Math.min(attempt, 5)));
    }
    await run.handle.release().catch(() => {});
    let timedOut = false;
    await Promise.race([
      wired,
      sleep(this.o.streamCloseTimeoutMs ?? 5_000).then(() => {
        timedOut = true;
      }),
    ]);
    if (timedOut) {
      this.o.log(`进程 ${run.rec.processId} 的树已结束，输出管道还没关，强行断开`);
      run.launched.stdout.destroy();
      run.launched.stderr.destroy();
    }
    const stdinCh = run.channels[0];
    if (stdinCh !== undefined) {
      stdinCh.unpipe();
      stdinCh.resume();
    }
    run.state = "exited";
    if (run.owned) {
      run.onExit?.(code, signal);
      return;
    }
    const evt: ProcExitedEvt = { event: "proc.exited", processId: run.rec.processId, code, signal };
    this.emit?.(evt);
  }

  /** proc.terminate。 */
  async terminate(processId: string, timeoutMs: number): Promise<{ exited: boolean }> {
    const run = this.runs.get(processId);
    if (run === undefined) throw new OpError(PROC_ERROR.unknownProcess, `这条连接上没有进程 ${processId}`);
    return this.killRun(run, timeoutMs);
  }

  /** 杀助手自己管的进程（clone 被取消）。 */
  async terminateOwned(processId: string, timeoutMs = this.killWaitMs): Promise<{ exited: boolean }> {
    const run = this.runs.get(processId);
    if (run === undefined || !run.owned) return { exited: true };
    return this.killRun(run, timeoutMs);
  }

  private async killRun(run: Run, timeoutMs: number): Promise<{ exited: boolean }> {
    if (run.state === "exited") return { exited: true };
    const ok = await this.killer.kill(this.targetOf(run.rec, true), Date.now() + timeoutMs).catch(() => false);
    return { exited: ok };
  }

  /** proc.forget（4.2 删记录的第 1 种情况）。 */
  async forget(processId: string): Promise<{ forgotten: boolean }> {
    const run = this.runs.get(processId);
    if (run !== undefined) {
      if (run.state !== "exited") throw new OpError(PROC_ERROR.stillRunning, `进程 ${processId} 还在跑`);
      this.runs.delete(processId);
      await run.writes.catch(() => {});
      for (const c of run.channels) c.destroy();
      await this.store.remove(processId);
      if (run.rec.scratch !== null) await this.removeScratch(run.rec.scratch, run.rec.kind);
      return { forgotten: true };
    }
    // 上一次留下的记录：确认整棵树没了才删，不然留着下次清理
    const { records } = await this.store.readAll();
    const rec = records.find((r) => r.processId === processId);
    if (rec === undefined || rec.owner === "helper") return { forgotten: false };
    if (rec.bootId === this.facts?.bootId && !(await this.killer.gone(this.targetOf(rec, false)))) {
      throw new OpError(PROC_ERROR.stillRunning, `进程 ${processId} 的进程还在`);
    }
    await this.store.remove(processId);
    if (rec.scratch !== null) await this.removeScratch(rec.scratch, rec.kind);
    return { forgotten: true };
  }

  /** 进程组方式：定期把每个运行现在的后代写进记录（4.1）。 */
  async trackDescendants(): Promise<void> {
    if (this.tracking || this.closing) return;
    this.tracking = true;
    try {
      // 先拍一份：中间有 await，表会变
      for (const run of Array.from(this.runs.values())) {
        if (run.state !== "running") continue;
        const snap = (await this.killer.snapshotDescendants(this.targetOf(run.rec, true)))
          .filter((d) => d.pid !== run.rec.pid)
          .slice(0, MAX_DESCENDANTS);
        const same = snap.length === run.rec.descendants.length && snap.every((d, i) => d.pid === run.rec.descendants[i]?.pid && d.startTicks === run.rec.descendants[i]?.startTicks);
        if (run.state !== "running") continue;
        // 快照为空时保留旧记录。写入失败时，即使后代没变也要重试。
        if (!same && snap.length) {
          run.rec.descendants = snap;
          run.descendantsDirty = true;
        }
        if (!run.descendantsDirty) continue;
        run.writes = run.writes
          .then(async () => {
            if (this.runs.get(run.rec.processId) !== run) return;
            await this.store.write(run.rec);
            run.descendantsDirty = false;
          })
          .catch((e: unknown) => this.o.log(`记后代失败：${errText(e)}`));
        await run.writes;
      }
    } finally {
      this.tracking = false;
    }
  }

  // ---- 断线（4.3） ----

  /**
   * 断线了，马上记成"正在收尾"（收尾的其余几步之前：先关转发端口、等平台 git 都要时间）。
   * 断线同时会取消还没回的请求：clone、装 SDK 看到正在收尾就不自己杀、删，交给 shutdown 一起做，
   * 免得它们自己的清理还没做完，shutdown 已经因为进程结束了而跳过它、助手跟着退出。
   */
  beginShutdown(): void {
    this.closing = true;
    if (this.tracker !== null) clearInterval(this.tracker);
    this.tracker = null;
  }

  /**
   * 4.3 的 2～5 步：对每个还在跑的杀整棵树，最多等 10 秒；确认没了的删 scratch（记录留着，见文件头）；放开锁。
   * 转发端口（第 1 步）由 R1 在调这里之前关。
   */
  async shutdown(): Promise<void> {
    this.beginShutdown();
    if (this.preparing !== null) await this.preparing;
    await Promise.all(this.spawning);
    if (this.killerInst !== null) {
      const deadline = Date.now() + this.killWaitMs;
      const live = [...this.runs.values()].filter((r) => r.state === "running");
      let all = true;
      await Promise.all(
        live.map(async (run) => {
          const ok = await this.killer.kill(this.targetOf(run.rec, true), deadline).catch(() => false);
          if (!ok) {
            all = false;
            this.o.log(`进程 ${run.rec.processId} 10 秒内没杀掉，记录留着下次清`);
            return;
          }
          await run.handle.release().catch(() => {});
          if (run.rec.scratch !== null) await this.removeScratch(run.rec.scratch, run.rec.kind);
          // 助手自己管的（clone）：本机不认识，没有可报的，确认没了就连记录一起删
          if (run.owned) await this.store.remove(run.rec.processId).catch((e: unknown) => this.o.log(`删运行记录失败：${run.rec.processId}：${errText(e)}`));
        }),
      );
      if (all && this.backendInst !== null) {
        await Promise.race([this.backendInst.releaseInstance?.().catch(() => {}), sleep(5_000)]);
      }
    }
    await this.lock.release().catch((e: unknown) => this.o.log(`放锁失败：${errText(e)}`));
  }
}
