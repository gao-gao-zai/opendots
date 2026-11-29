// SPDX-License-Identifier: GPL-3.0-or-later
// 数据目录服务（m5-spec 第 10 节）：服务里和数据目录搬家有关的都在这里，app.ts 只接几处线：
// - prepareOnOpen()：开库之后、核对主密钥之前。比较库里记的数据目录和现在的（规范路径），分出第一次、没搬、搬过家、可能是复制的
//   （10.6）；搬过家而新位置没有主密钥的，从旧目录对应的位置独占复制一份（10.5 第 2 点）。可能是复制的：app.ts 挡住 confirm_move。
// - aftercare()：启动第 6 步一开头（对账之前、密钥库已解锁）。worktree repair、旧副本 .git 改名、uv 装的条目、提交 data_dir.record、
//   搬家记录改 done（10.5）。
// - 网页的几件事（http/data-dir.ts）：现状、检查、开始搬、取消、确认搬家、删旧目录（10.2、10.3、10.6、10.7）。
// - denyReadExtra()：还在的旧目录（带 MOVED-TO.json）整个拒绝读取（10.5 第 8 点）。
// 没给 DataDirContext（测试里直接建服务）时这些都不做，搬家也不能用。
import { randomUUID } from "node:crypto";
import { existsSync, readdirSync, readFileSync, realpathSync, rmdirSync, rmSync, statSync, unlinkSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { ID_PREFIX, type Command, type CommandOutcome, type DataDirState, type ErrorCode, type Workspace } from "@opendots/contracts";
import { relocatePath } from "@opendots/core";
import type { Db } from "../../db/database.ts";
import type { Git } from "../../git/git.ts";
import { disableOldWorktreeCopy, repairWorktrees } from "../../git/worktree.ts";
import type { SqliteStore } from "../../store/sqlite-store.ts";
import type { Clock, Paths } from "../../types.ts";
import type { Logger } from "../basics.ts";
import type { DenyReadEntry } from "../env.ts";
import type { GateController } from "../gate.ts";
import { acquireInstanceLock, InstanceLockedError } from "../instance-lock.ts";
import { checkTarget, measureDataDir, type CheckResult, type DataDirSizes } from "./check.ts";
import { removeTree } from "./cleanup.ts";
import { copyTotalBytes, DB_FILE, type CopyProgress } from "./copy.ts";
import { placeKeyCopy, removeKeyCopy } from "./keys.ts";
import { isInsidePath, MOVED_TO_FILE, pathFor, readMovedTo, samePath, writeFileAtomic, writeMovedTo, type DataDirSource } from "./location.ts";
import { listRecords, unfinishedRecords, updateRecord, type RelocationRecord } from "./records.ts";
import { relocate, SimulatedCrash, type RelocateDeps, type RelocationPhase, type RestartRequestLike } from "./relocate.ts";
import { switchOver } from "./switch.ts";

/** main.ts 给的：数据目录从哪来、配置目录、主密钥怎么算、怎么退出。 */
export interface DataDirContext {
  /** OpenDots 的配置目录（D-171 第 1 点）：指针、搬家记录放在这里。 */
  configDir: string;
  source: DataDirSource;
  /** 按数据目录算主密钥文件（D-171 的默认位置；设了 OPENDOTS_MASTER_KEY_FILE 就是它）。 */
  masterKeyFileFor(dataDir: string): string;
  /** 设了 OPENDOTS_MASTER_KEY_FILE：主密钥不跟数据目录走。 */
  masterKeyFromEnv: boolean;
  /** confirm_move 选"不是，退出 OpenDots"、搬家中途出了收拾不了的意外时退出。 */
  requestExit(reason: string): void;
  /** 测试注入。 */
  hooks?: {
    relocate?: RelocateDeps["hooks"];
    /** 善后途中注入崩溃（第 9 步）：提交 data_dir.record 之前、改 done 之前。 */
    aftercareCrash?(point: "before_record" | "before_done"): void;
  };
}

export interface DataDirServiceDeps {
  paths: Paths;
  db: Db;
  store: SqliteStore;
  git: () => Git;
  clock: Clock;
  logger: Logger;
  platform: NodeJS.Platform;
  hostEnv: Readonly<Record<string, string | undefined>>;
  context: DataDirContext | null;
}

/** 服务建好之后接上的（app.ts 的 attach）。 */
export interface DataDirAppLink {
  gate: GateController;
  quiesce(): Promise<void>;
  requestRestart(req: RestartRequestLike): void;
  unlock(): Promise<void>;
  submit(cmd: Command): Promise<CommandOutcome>;
  /** 现在的拒绝读取清单（检查目标用）。 */
  denyRead(): readonly string[];
}

/** 给 HTTP 的错误：code 是 API 的错误码。 */
export class DataDirError extends Error {
  readonly code: ErrorCode;
  readonly details: unknown;
  constructor(code: ErrorCode, message: string, details?: unknown) {
    super(message);
    this.name = "DataDirError";
    this.code = code;
    this.details = details;
  }
}

type OpenKind =
  | { kind: "disabled" }
  | { kind: "first" }
  | { kind: "same" }
  | { kind: "moved"; from: string; moveId: string; how: "web" | "manual" | "confirmed" }
  | { kind: "copy"; from: string };

interface RunningMove {
  moveId: string;
  from: string;
  to: string;
  /** exiting：收拾不了的意外，服务正在退出、不会自己重启（网页据此提示你重新启动 OpenDots，审查 F-01）。 */
  phase: RelocationPhase | "crashed" | "exiting";
  copiedBytes: number;
  totalBytes: number;
  error: string | null;
  startedAt: string;
  controller: AbortController;
  done: Promise<void>;
}

export interface DataDirView {
  path: string;
  source: DataDirSource;
  masterKeyFile: string;
  /** 没给 DataDirContext 时不能搬家。 */
  relocationEnabled: boolean;
  gate: string | null;
  sizes: DataDirSizes;
  /** 还没删的旧目录。 */
  previous: { moveId: string; path: string; movedAt: string; exists: boolean; bytes: number | null }[];
  /** 进行中的搬家（这个服务里），没有时是最近一次的搬家记录。 */
  relocation:
    | { active: true; moveId: string; from: string; to: string; phase: string; copiedBytes: number; totalBytes: number; error: string | null }
    | { active: false; moveId: string; from: string; to: string; state: RelocationRecord["state"]; reason: string | null; updatedAt: string }
    | null;
  /** 关口是 confirm_move 时：从哪个目录复制来的。 */
  confirmMove: { from: string } | null;
  /** 搬家像一次重启（10.3 第 1 步）：现在正在跑的 Agent、正在处理消息的 Dot。 */
  running: { agents: number; dots: number };
}

const RUNNING_AGENT = ["starting", "running", "waiting", "finishing"] as const;
const UV_MARKER = ".opendots-install.json";
const REINSTALL_FILE = ".reinstall-after-move.json";
const SIZE_TTL_MS = 60_000;

function errMsg(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

/** 两个路径是不是同一个文件（判断不了的当作是：宁可不删）。 */
function sameFile(a: string, b: string): boolean {
  if (a === b) return true;
  try {
    const sa = statSync(a, { bigint: true });
    const sb = statSync(b, { bigint: true });
    if (sa.ino !== 0n && sa.dev === sb.dev && sa.ino === sb.ino) return true;
    return realpathSync.native(a) === realpathSync.native(b);
  } catch (e) {
    return (e as NodeJS.ErrnoException).code !== "ENOENT";
  }
}

function safeReaddir(dir: string): string[] {
  try {
    return readdirSync(dir);
  } catch {
    return [];
  }
}

export class DataDirService {
  private kind: OpenKind = { kind: "disabled" };
  private app: DataDirAppLink | null = null;
  private running: RunningMove | null = null;
  /** 这次启动在 prepareOnOpen 里放到新位置的主密钥（复制来的目录选"不是，退出"时删掉，审查 E2-PR-4）。 */
  private keyPlaced: { from: string; to: string } | null = null;
  private readonly sizeCache = new Map<string, { at: number; sizes: DataDirSizes }>();
  /** 搬家标记（m6-spec 4.8）：网页搬家调 quiesce() 之前设上，之后不清（这个服务对象只会停下；新一轮的服务从 false 开始）。 */
  private movingFlag = false;

  private readonly deps: DataDirServiceDeps;

  constructor(deps: DataDirServiceDeps) {
    this.deps = deps;
  }

  get enabled(): boolean {
    return this.deps.context !== null;
  }

  /** 要你确认是不是搬家（10.6"旧路径还在，没有标记"）：app.ts 据此挡住 confirm_move。 */
  get needsConfirm(): boolean {
    return this.kind.kind === "copy";
  }

  /** 这一次启动是怎么回事（测试、日志用）。 */
  get openKind(): OpenKind["kind"] {
    return this.kind.kind;
  }

  /** 搬家标记：控制通道据此把 quiesce() 以后的 state.phase 报成 moving（不然是 stopping）。 */
  get moving(): boolean {
    return this.movingFlag;
  }

  attach(link: DataDirAppLink): void {
    this.app = link;
  }

  private ctx(): DataDirContext {
    if (!this.deps.context) throw new DataDirError("invalid_state", "这个服务没有开数据目录搬家");
    return this.deps.context;
  }

  private link(): DataDirAppLink {
    if (!this.app) throw new DataDirError("invalid_state", "服务还没准备好");
    return this.app;
  }

  private state(): DataDirState | null {
    return this.deps.store.platformState("data_dir");
  }

  // ---------- 开库之后（createOpenDots） ----------

  prepareOnOpen(): void {
    const ctx = this.deps.context;
    if (!ctx) return;
    const { paths, platform, logger } = this.deps;
    const now = () => this.deps.clock.now();
    // 同进程重启时 main.ts 没机会做第 0 步：切换只差几步的（记录还是 verified、新目录就是这里），在这里补完
    for (const rec of unfinishedRecords(ctx.configDir, platform)) {
      if (rec.state === "verified" && samePath(rec.to, paths.dataDir, platform)) {
        switchOver(rec, { configDir: ctx.configDir, now, platform });
        logger.info("补完了上次搬家的切换", { moveId: rec.moveId });
      }
    }
    const st = this.state();
    if (!st) {
      this.kind = { kind: "first" };
      return;
    }
    if (samePath(st.path, paths.dataDir, platform)) {
      this.kind = { kind: "same" };
      return;
    }
    const from = st.path;
    if (existsSync(from)) {
      let marker = null;
      try {
        marker = readMovedTo(from, platform);
      } catch {
        marker = null;
      }
      if (marker && samePath(marker.to, paths.dataDir, platform)) this.kind = { kind: "moved", from, moveId: marker.moveId, how: "web" };
      else this.kind = { kind: "copy", from };
    } else {
      // 手动搬的（旧路径不在了）。搬家记录里有对得上的（网页搬完、又把旧目录删了的）用它的编号
      const rec = listRecords(ctx.configDir, platform).find((r) => r.state === "switched" && samePath(r.to, paths.dataDir, platform) && samePath(r.from, from, platform));
      this.kind = { kind: "moved", from, moveId: rec?.moveId ?? `${ID_PREFIX.move}_${randomUUID()}`, how: "manual" };
    }
    logger.info(this.kind.kind === "copy" ? "这个数据目录可能是复制来的，等你确认" : "数据目录搬过家", { from, to: paths.dataDir, kind: this.kind });
    this.copyMasterKey(from);
  }

  /** 10.5 第 2 点：新位置没有主密钥、库里有密钥、旧目录对应的主密钥文件还在 → 独占复制一份过来。 */
  private copyMasterKey(from: string): void {
    const ctx = this.ctx();
    const { paths, db, logger } = this.deps;
    if (ctx.masterKeyFromEnv || existsSync(paths.masterKeyFile)) return;
    const secrets = db.get<{ n: number }>("SELECT count(*) AS n FROM secrets")?.n ?? 0;
    if (secrets === 0) return;
    const oldKey = ctx.masterKeyFileFor(from);
    if (sameFile(oldKey, paths.masterKeyFile)) return;
    const r = placeKeyCopy(oldKey, paths.masterKeyFile);
    if (r === "placed") {
      this.keyPlaced = { from: oldKey, to: paths.masterKeyFile };
      logger.info("数据目录搬过家：把旧目录对应的主密钥复制到了新位置", { from: oldKey, to: paths.masterKeyFile });
    }
    if (r === "missing_source") logger.warn("数据目录搬过家，可旧目录对应的主密钥文件也不在", { file: oldKey });
  }

  // ---------- 启动第 6 步一开头：善后（10.5） ----------

  async aftercare(): Promise<void> {
    const ctx = this.deps.context;
    if (!ctx || !this.app) return;
    const k = this.kind;
    if (k.kind === "first") {
      await this.submitRecord({ path: this.deps.paths.dataDir }, "cmd:datadir:first");
      this.kind = { kind: "same" };
      return;
    }
    if (k.kind === "same") {
      this.finishSwitchedRecords();
      return;
    }
    if (k.kind !== "moved") return;
    await this.aftercareMoved(ctx, k.from, k.moveId);
    this.kind = { kind: "same" };
  }

  /** 善后做完、改 done 之前崩溃过的：库里已经是这次搬家了，记录补成 done。 */
  private finishSwitchedRecords(): void {
    const ctx = this.ctx();
    const st = this.state();
    if (!st?.moveId) return;
    for (const rec of unfinishedRecords(ctx.configDir, this.deps.platform)) {
      if (rec.state === "switched" && rec.moveId === st.moveId) updateRecord(ctx.configDir, rec, { state: "done" }, this.deps.clock.now(), this.deps.platform);
    }
    const stale = join(this.deps.paths.dataDir, "acp", REINSTALL_FILE);
    if (existsSync(stale)) rmSync(stale, { force: true });
  }

  /**
   * 没删除、在数据目录里的本机 worktree 工作区。服务器上的（machineId 不为 null，m7-spec 12.5）不在本机的数据目录里，
   * 搬家时不复制、不核对、不 repair，哪怕路径碰巧和本机的数据目录同名。
   */
  private activeWorktrees(under: string): Workspace[] {
    return this.deps.store
      .find("workspaces", { machineId: null })
      .filter((w) => w.kind === "worktree" && w.status !== "removed" && w.status !== "removing" && relocatePath(w.path, under, "/") !== null);
  }

  private async aftercareMoved(ctx: DataDirContext, from: string, moveId: string): Promise<void> {
    const { paths, store, logger, platform } = this.deps;
    const git = this.deps.git();
    const to = paths.dataDir;
    // 4. 修 worktree：每个项目一次 repair
    const failures: { workspaceId: string; message: string }[] = [];
    const repaired: { oldPath: string; newPath: string }[] = [];
    const byProject = new Map<string, { ws: Workspace; newPath: string }[]>();
    for (const ws of this.activeWorktrees(from)) {
      const newPath = relocatePath(ws.path, from, to)!;
      // 建到一半的（旧位置本来就没有）不算修坏
      if (!existsSync(newPath) && ws.status !== "ready") continue;
      const list = byProject.get(ws.projectId) ?? [];
      list.push({ ws, newPath });
      byProject.set(ws.projectId, list);
    }
    for (const [projectId, list] of byProject) {
      const root = store.get("projects", projectId)?.rootPath ?? null;
      if (!root) {
        for (const x of list) failures.push({ workspaceId: x.ws.id, message: "项目不在了" });
        continue;
      }
      const res = await repairWorktrees(git, root, list.map((x) => x.newPath));
      res.forEach((r, i) => {
        const x = list[i]!;
        if (r.ok) repaired.push({ oldPath: x.ws.path, newPath: x.newPath });
        else failures.push({ workspaceId: x.ws.id, message: r.message ?? "没修好" });
      });
    }
    if (failures.length > 0) logger.warn("搬家后有 worktree 没修好", { failures });
    // 旧目录里的 worktree 副本停用：修好的把 .git 改名，改的文件名记进 MOVED-TO.json
    if (existsSync(from)) {
      const marker = readMovedTo(from, platform);
      if (marker && marker.moveId === moveId) {
        const renamed = new Set(marker.gitFilesRenamed);
        for (const r of repaired) {
          if (!existsSync(r.oldPath)) continue;
          try {
            const f = await disableOldWorktreeCopy(r.oldPath, moveId);
            if (f) renamed.add(f);
          } catch (e) {
            logger.warn("旧目录里的 worktree 副本停用不了（.git 改不了名）", { path: r.oldPath, error: errMsg(e) });
          }
        }
        if (renamed.size !== marker.gitFilesRenamed.length) writeMovedTo(from, { ...marker, gitFilesRenamed: [...renamed].sort() }, platform);
      }
    }
    // 7. 用 uv 装在数据目录里的条目：虚拟环境里写死了旧路径。删掉复制过来的安装目录（不然"安装"会当成已经装好），标成要重新安装
    const reinstall = this.uvReinstalls(from, to);
    ctx.hooks?.aftercareCrash?.("before_record");
    // 3. 记事件（投影改写读模型里的路径；决策函数处理 Agent、标出没修好的工作区和要重装的条目）
    await this.submitRecord({ path: to, from, moveId, repairFailures: failures, reinstallRuntimeIds: reinstall }, `cmd:datadir:moved:${moveId}`);
    rmSync(join(to, "acp", REINSTALL_FILE), { force: true });
    ctx.hooks?.aftercareCrash?.("before_done");
    for (const rec of listRecords(ctx.configDir, platform)) {
      if (rec.moveId === moveId && rec.state !== "done") updateRecord(ctx.configDir, rec, { state: "done" }, this.deps.clock.now(), platform);
    }
    logger.info("数据目录搬家的善后做完了", { moveId, from, to, repairFailed: failures.length, reinstall });
  }

  /** 找出 uv 装的、要重装的条目，删掉它们在新目录里的安装目录。删之前先把名单写下来（中途崩溃再来一次时还认得出）。 */
  private uvReinstalls(from: string, to: string): string[] {
    const { store, platform } = this.deps;
    const acpRoot = join(to, "acp");
    const pendingFile = join(acpRoot, REINSTALL_FILE);
    const ids = new Set<string>();
    try {
      const p = JSON.parse(readFileSync(pendingFile, "utf8")) as { runtimeIds?: unknown };
      if (Array.isArray(p.runtimeIds)) for (const x of p.runtimeIds) if (typeof x === "string") ids.add(x);
    } catch {
      // 没有
    }
    const broken: string[] = [];
    for (const id of safeReaddir(acpRoot)) {
      if (id.startsWith(".")) continue;
      for (const ver of safeReaddir(join(acpRoot, id))) {
        const dir = join(acpRoot, id, ver);
        try {
          const m = JSON.parse(readFileSync(join(dir, UV_MARKER), "utf8")) as { source?: unknown };
          if (m.source === "uvx") broken.push(dir);
        } catch {
          // 不是装好的目录、或者不是 uv 装的
        }
      }
    }
    for (const rt of store.find("agentRuntimes", {})) {
      const cmd = rt.launch?.command;
      if (!cmd) continue;
      const moved = relocatePath(cmd, from, to) ?? cmd;
      if (broken.some((d) => isInsidePath(moved, d, platform))) ids.add(rt.id);
    }
    if (broken.length > 0) {
      writeFileAtomic(pendingFile, `${JSON.stringify({ from, runtimeIds: [...ids].sort() }, null, 2)}\n`, { platform });
      for (const d of broken) rmSync(d, { recursive: true, force: true, maxRetries: 3 });
    }
    return [...ids].sort();
  }

  private async submitRecord(payload: Record<string, unknown>, commandId: string): Promise<void> {
    const out = await this.link().submit({ commandId, actor: "runtime", issuedAt: this.deps.clock.now(), body: { type: "data_dir.record", payload } as Command["body"] });
    // conflict：已经记过了（重做的时候），当作做完
    if (out.status === "rejected" && out.code !== "conflict") throw new Error(`记不下数据目录（data_dir.record）：${out.code} ${out.message}`);
  }

  // ---------- 拒绝读取、系统信息 ----------

  /** 还在的旧目录（带 MOVED-TO.json）整个拒绝读取（10.5 第 8 点）；删了就去掉。 */
  denyReadExtra(): DenyReadEntry[] {
    if (!this.deps.context) return [];
    const st = this.state();
    const out: DenyReadEntry[] = [];
    for (const p of st?.previous ?? []) {
      if (p.deletedAt !== null) continue;
      if (existsSync(join(p.path, MOVED_TO_FILE))) out.push({ path: p.path, kind: "dir" });
    }
    return out;
  }

  info(): { path: string; source: DataDirSource; masterKeyFile: string } {
    return { path: this.deps.paths.dataDir, source: this.deps.context?.source ?? "env", masterKeyFile: this.deps.paths.masterKeyFile };
  }

  private sizesOf(dir: string): DataDirSizes {
    const hit = this.sizeCache.get(dir);
    const t = Date.now();
    if (hit && t - hit.at < SIZE_TTL_MS) return hit.sizes;
    const sizes = measureDataDir(dir, this.deps.platform);
    this.sizeCache.set(dir, { at: t, sizes });
    return sizes;
  }

  view(): DataDirView {
    const { store, paths, platform } = this.deps;
    const ctx = this.deps.context;
    const st = this.state();
    const r = this.running;
    let relocation: DataDirView["relocation"] = null;
    if (r) relocation = { active: true, moveId: r.moveId, from: r.from, to: r.to, phase: r.phase, copiedBytes: r.copiedBytes, totalBytes: r.totalBytes, error: r.error };
    else if (ctx) {
      const last = listRecords(ctx.configDir, platform).filter((x) => samePath(x.from, paths.dataDir, platform) || samePath(x.to, paths.dataDir, platform)).at(-1);
      if (last) relocation = { active: false, moveId: last.moveId, from: last.from, to: last.to, state: last.state, reason: last.reason, updatedAt: last.updatedAt };
    }
    return {
      ...this.info(),
      relocationEnabled: !!ctx,
      gate: this.app?.gate.gate() ?? null,
      sizes: this.sizesOf(paths.dataDir),
      previous: (st?.previous ?? [])
        .filter((p) => p.deletedAt === null)
        .map((p) => {
          const exists = existsSync(p.path);
          return { moveId: p.moveId, path: p.path, movedAt: p.movedAt, exists, bytes: exists ? this.sizesOf(p.path).total : null };
        }),
      relocation,
      confirmMove: this.kind.kind === "copy" ? { from: this.kind.from } : null,
      running: {
        agents: store.find("agents", { status: [...RUNNING_AGENT] }).length,
        dots: store.find("dots", { status: "running" }).length,
      },
    };
  }

  // ---------- 检查、搬家、取消（10.2、10.3） ----------

  check(target: string): CheckResult {
    const ctx = this.ctx();
    const { store, paths, platform, hostEnv } = this.deps;
    return checkTarget({
      target,
      dataDir: paths.dataDir,
      source: ctx.source,
      // 服务器上的项目（m7-spec 12.5）的根目录是服务器上的路径，和本机的新位置无关。
      projects: store.find("projects", { machineId: null }).map((p) => p.rootPath),
      worktrees: this.activeWorktrees(paths.dataDir).map((w) => w.path),
      allowedDirs: store.settings().info.allowedDirs,
      configDir: ctx.configDir,
      masterKeyFile: paths.masterKeyFile,
      denyRead: (this.app?.denyRead() ?? []).map((p) => ({ path: p, kind: "dir" as const })),
      env: hostEnv,
      platform,
      sizes: this.sizesOf(paths.dataDir),
    });
  }

  startRelocation(input: { target: string; acceptWarnings: readonly string[] }): { moveId: string } {
    const ctx = this.ctx();
    const app = this.link();
    const { paths, platform, clock, logger, db } = this.deps;
    if (this.running && this.running.phase !== "failed") throw new DataDirError("conflict", "已经在搬家了");
    if (app.gate.gate() !== "open") throw new DataDirError("invalid_state", `现在不能搬家（关口是 ${app.gate.gate()}）`);
    // 大小按现在的算，不用缓存
    this.sizeCache.delete(paths.dataDir);
    const result = this.check(input.target);
    if (!result.ok) throw new DataDirError("bad_request", `不能搬到这里：${result.problems.map((p) => p.message).join("；")}`, result);
    const missing = result.warnings.filter((w) => !input.acceptWarnings.includes(w.code));
    if (missing.length > 0) throw new DataDirError("bad_request", `这些警告要你勾选：${missing.map((w) => w.message).join("；")}`, result);
    const moveId = `${ID_PREFIX.move}_${randomUUID()}`;
    const to = pathFor(platform).resolve(result.target);
    const from = paths.dataDir;
    const controller = new AbortController();
    // 进度的总数（审查 E2-HTTP-3）：要复制的普通文件（不含 logs/ 和别的跳过的），加上数据库。数据库先按现在的大小估，
    // backup() 完换成实际大小
    const filesBytes = copyTotalBytes(result.sizes.parts);
    const dbEstimate = result.sizes.parts.find((p) => p.name === DB_FILE)?.bytes ?? 0;
    const run: RunningMove = {
      moveId,
      from,
      to,
      phase: "quiescing",
      copiedBytes: 0,
      totalBytes: filesBytes + dbEstimate,
      error: null,
      startedAt: clock.now(),
      controller,
      done: Promise.resolve(),
    };
    this.running = run;
    logger.info("开始搬数据目录", { moveId, from, to, bytes: result.sizes.total });
    run.done = relocate({
      moveId,
      from,
      to,
      configDir: ctx.configDir,
      platform,
      now: () => clock.now(),
      db: db.raw,
      // 搬家标记要在 quiesce() 之前设上：quiesce() 一开始关口就变成 maintenance，控制通道这时就要报 moving（m6-spec 4.8）
      quiesce: () => {
        this.movingFlag = true;
        return app.quiesce();
      },
      worktrees: () => this.activeWorktrees(from).map((w) => w.path),
      gitStatus: async (wt) => {
        try {
          const r = await this.deps.git().repo(wt).run(["--no-optional-locks", "status", "--porcelain"], { allowCodes: [1, 128], env: { GIT_OPTIONAL_LOCKS: "0" } });
          return r.code === 0 ? null : (r.stderr || r.stdout).trim() || `git status 退出码 ${r.code}`;
        } catch (e) {
          return errMsg(e);
        }
      },
      masterKey: ctx.masterKeyFromEnv ? null : { from: paths.masterKeyFile, to: ctx.masterKeyFileFor(to) },
      newMasterKeyFile: ctx.masterKeyFromEnv ? paths.masterKeyFile : ctx.masterKeyFileFor(to),
      requestRestart: (req) => app.requestRestart(req),
      totalBytes: filesBytes,
      signal: controller.signal,
      onPhase: (p) => {
        // 核对报的是核对过的字节数，从 0 重新数（审查 F-14）：第一次核对进度要等列完新目录才来，这之前不能还挂着复制完的满数
        if (p === "verifying" && run.phase !== "verifying") run.copiedBytes = 0;
        run.phase = p;
      },
      onProgress: (p: CopyProgress) => {
        run.copiedBytes = p.copiedBytes;
        run.totalBytes = Math.max(p.totalBytes, p.copiedBytes);
      },
      log: logger,
      ...(ctx.hooks?.relocate ? { hooks: ctx.hooks.relocate } : {}),
    }).then(
      (out) => {
        if (!out.ok) run.error = out.reason;
      },
      (e: unknown) => {
        if (e instanceof SimulatedCrash) {
          run.phase = "crashed";
          run.error = e.message;
          return;
        }
        // 收拾不了的意外（切换出错又撤不回去）：退出，下次启动按搬家记录处理。阶段写 exiting（不是 failed：failed 会原地重启），
        // 网页最后看到它就知道服务已经退出、要你重新启动（审查 F-01）
        run.phase = "exiting";
        run.error = errMsg(e);
        logger.error("搬家出了意外，OpenDots 退出；下次启动会按搬家记录补完或回滚", { moveId, error: e });
        ctx.requestExit(`搬家出了意外：${errMsg(e)}`);
      },
    );
    return { moveId };
  }

  /** 测试用：等这一次搬家的流程走完（请求重启、失败或模拟崩溃）。 */
  async relocationSettled(): Promise<void> {
    await this.running?.done;
  }

  cancel(): void {
    const r = this.running;
    if (!r || !["quiescing", "copying", "verifying"].includes(r.phase)) throw new DataDirError("invalid_state", "只能在复制、核对的时候取消");
    r.controller.abort();
  }

  // ---------- 确认搬家（10.6） ----------

  async confirmMove(moved: boolean): Promise<{ moved: boolean; moveId: string | null }> {
    const ctx = this.ctx();
    const app = this.link();
    const k = this.kind;
    if (k.kind !== "copy") throw new DataDirError("invalid_state", "现在不用确认搬家");
    if (!moved) {
      // 10.6"不是，退出"什么都不改：开库时（关口之前）为它放到新位置的主密钥删掉，只删这一次放下、和旧的一模一样的那一份
      if (this.keyPlaced) {
        const placed = this.keyPlaced;
        this.keyPlaced = null;
        try {
          if (removeKeyCopy(placed.from, placed.to)) this.deps.logger.info("删掉了开库时放到新位置的主密钥", { file: placed.to });
        } catch (e) {
          this.deps.logger.warn("删不掉开库时放到新位置的主密钥", { file: placed.to, error: e });
        }
      }
      this.deps.logger.info("你选了不是搬家，OpenDots 退出", { from: k.from, here: this.deps.paths.dataDir });
      ctx.requestExit("这个数据目录是复制来的，你选了不是搬家");
      return { moved: false, moveId: null };
    }
    const moveId = `${ID_PREFIX.move}_${randomUUID()}`;
    // 原来的目录还有 OpenDots 在用时不能认（审查 E2-PR-3）：善后要往那边写 MOVED-TO.json、改 worktree 的 .git，
    // 两份同时用会互相破坏工作区（10.6）。照删旧目录（10.7）的做法拿一次它的实例锁，写完 MOVED-TO.json 再放掉
    // （写了以后那边再启动就会被拦下）；拿不到就什么都不改，关口留在 confirm_move
    let lock;
    try {
      lock = acquireInstanceLock(k.from);
    } catch (e) {
      if (e instanceof InstanceLockedError) throw new DataDirError("conflict", `原来的目录 ${k.from} 还有 OpenDots 在用，先关掉它再确认是搬家；什么都没有改`);
      throw e;
    }
    try {
      writeMovedTo(k.from, { version: 1, moveId, to: this.deps.paths.dataDir, movedAt: this.deps.clock.now(), gitFilesRenamed: [] }, this.deps.platform);
    } finally {
      lock.release();
    }
    this.kind = { kind: "moved", from: k.from, moveId, how: "confirmed" };
    this.deps.logger.info("你确认了是搬家：旧目录写了 MOVED-TO.json，接着启动", { from: k.from, moveId });
    app.gate.release("confirm_move");
    // 还锁着（口令模式）的等你解锁；没挡着的接着做第 6 步（结果看 whenOpen）
    if (!app.gate.isHeld()) app.unlock().catch(() => {});
    return { moved: true, moveId };
  }

  // ---------- 删旧目录（10.7） ----------

  async deletePrevious(moveId: string): Promise<{ deleted: boolean; failures: string[]; masterKeyDeleted: string | null }> {
    const ctx = this.ctx();
    const app = this.link();
    const { paths, platform, logger } = this.deps;
    if (app.gate.gate() !== "open") throw new DataDirError("invalid_state", `现在不能删旧目录（关口是 ${app.gate.gate()}）`);
    const st = this.state();
    const prev = st?.previous.find((p) => p.moveId === moveId) ?? null;
    if (!prev) throw new DataDirError("not_found", `没有搬家 ${moveId} 的旧目录`);
    if (prev.deletedAt !== null) throw new DataDirError("conflict", "这个旧目录已经删了");
    const old = prev.path;
    if (samePath(old, paths.dataDir, platform) || isInsidePath(paths.dataDir, old, platform)) throw new DataDirError("bad_request", "旧目录就是（或者包含）现在的数据目录，不删");
    const failures: string[] = [];
    if (existsSync(old)) {
      const marker = (() => {
        try {
          return readMovedTo(old, platform);
        } catch {
          return null;
        }
      })();
      if (!marker || marker.moveId !== moveId) throw new DataDirError("conflict", `旧目录 ${old} 里的 ${MOVED_TO_FILE} 不是这次搬家的（或者不在了），没有删`);
      // 先拿一次旧目录的实例锁再放掉：确认没有别的 OpenDots 在用
      try {
        acquireInstanceLock(old).release();
      } catch (e) {
        if (e instanceof InstanceLockedError) throw new DataDirError("conflict", `有别的 OpenDots 正在用旧目录 ${old}，没有删`);
        throw e;
      }
      removeTree(old, failures, { platform });
    }
    // 旧目录对应的主密钥文件：只在它是按 D-171 算出的默认位置、和现在的不是同一个文件、也没设环境变量时删
    let masterKeyDeleted: string | null = null;
    if (!ctx.masterKeyFromEnv) {
      const oldKey = ctx.masterKeyFileFor(old);
      if (existsSync(oldKey) && !sameFile(oldKey, paths.masterKeyFile)) {
        try {
          unlinkSync(oldKey);
          masterKeyDeleted = oldKey;
          // keys/<编号>/ 空了就一起删
          const dir = dirname(oldKey);
          if (basename(dirname(dir)) === "keys" && safeReaddir(dir).length === 0) rmdirSync(dir);
        } catch (e) {
          if (!masterKeyDeleted) failures.push(oldKey);
          else logger.warn("删不掉旧主密钥所在的空目录", { error: errMsg(e) });
        }
      }
    }
    this.sizeCache.delete(old);
    if (failures.length > 0) {
      logger.warn("旧目录没删完", { moveId, failures: failures.slice(0, 50), count: failures.length });
      return { deleted: false, failures, masterKeyDeleted };
    }
    await this.submitRecord({ path: paths.dataDir, deletedMoveId: moveId }, `cmd:datadir:deleted:${moveId}`);
    logger.info("删掉了旧数据目录", { moveId, path: old, masterKeyDeleted });
    return { deleted: true, failures: [], masterKeyDeleted };
  }
}
