// SPDX-License-Identifier: GPL-3.0-or-later
// 在服务器上 clone（m7-spec 第 10 节，L1 块）：本机这一头的 project.clone 动作和进度。
//
// - 动作经这台机器连着的助手发 `project.clone`，助手 clone 到同级临时目录再改名（10.3）；进度经事件 clone.progress 回来，
//   记在内存里（CloneTracker），网页轮询 GET /api/v1/machines/:id/clones 画进度条（照 GET /runtimes/:id/install 的做法，重启后清空）。
// - 成功：动作结果是服务器上 realpath 过的目录和默认分支，core 照 project.create 登记成项目（results.ts）。
//   规格写的是"本机跑 ws.probeProject 再提交 project.create"：ws.probeProject 归 D1 块还没做，project.create 又只许你发，
//   所以由助手在 clone 时一起回 realpath 和 HEAD 的分支，登记放在动作结果里（交付说明写了）。
// - 失败、断线：不重试（EffectFatalError），原因里带 stderr 的末尾（打码后）。机器没连着时也直接失败，不等它连上再 clone。
// 本文件不碰本机的 fs、path、child_process（12.4 第 5 条）。
import { randomBytes } from "node:crypto";
import type { EffectRecord, EffectResultOf } from "@opendots/contracts";
import { cloneProgressEvtSchema, ConnectionClosedError, type Evt, type Op, redactUrlUserinfo, RemoteOpError, type RequestOptions } from "@opendots/remote-helper/protocol";
import { type Clock, EffectFatalError, type EffectHandler, type ReadStore } from "../types.ts";

/** 网页看到的一次 clone。 */
export interface CloneStatus {
  /** 动作编号。 */
  effectId: string;
  /** 发 project.clone 的那条命令的编号（网页按它认出自己发的那一次）。 */
  commandId: string;
  machineId: string;
  /** 地址（用户信息打码）。 */
  url: string;
  targetPath: string;
  state: "running" | "succeeded" | "failed";
  /** git --progress 的阶段（"Receiving objects" 之类）。 */
  phase: string | null;
  percent: number | null;
  /** 失败的原因（stderr 的末尾，打码后）。 */
  message: string | null;
  /** 成功时 clone 好的目录（服务器上 realpath 过）。 */
  rootPath: string | null;
  startedAt: string;
  updatedAt: string;
}

/**
 * clone 好了以后登记得怎么样（core 的 projectCloneResult 处理动作结果时登记，可能不登记，审查 EDGE-3）：
 * pending：助手回了结果，core 还没处理完；registered：登记成了项目；existing：这个目录早就是一个项目，没有重复登记；
 * not_registered：没登记（服务器在这期间删了、目录不合格等，原因见 project_clone 通知）。
 */
export type CloneRegistration = "pending" | "registered" | "existing" | "not_registered";

/** GET /machines/:id/clones 给网页的一次 clone：内存里的进度，加上按读模型算的登记情况（没成功的两项都是 null）。 */
export interface CloneStatusView extends CloneStatus {
  registration: CloneRegistration | null;
  /** registered、existing 时是那个项目。 */
  projectId: string | null;
}

/**
 * 按读模型算登记情况：动作还没结束（core 还没处理结果）是 pending；结束了按 (机器, 目录) 找项目，
 * 在 clone 回结果之后才建的算这次登记的，之前就有的算 existing，没有就是 not_registered。
 */
export function cloneView(store: Pick<ReadStore, "effects" | "find">, s: CloneStatus): CloneStatusView {
  if (s.state !== "succeeded" || s.rootPath === null) return { ...s, registration: null, projectId: null };
  if (store.effects({ effectId: s.effectId, status: ["pending", "running"] }).length > 0) return { ...s, registration: "pending", projectId: null };
  const p = store.find("projects", { machineId: s.machineId, rootPath: s.rootPath })[0];
  if (p === undefined) return { ...s, registration: "not_registered", projectId: null };
  return { ...s, registration: p.createdAt >= s.updatedAt ? "registered" : "existing", projectId: p.id };
}

/** 每台机器在内存里留最近几次。 */
const KEEP_PER_MACHINE = 20;

/** clone 的进度（只在内存里，平台重启后清空）。 */
export class CloneTracker {
  private readonly items = new Map<string, CloneStatus>();
  private readonly clock: Pick<Clock, "now">;

  constructor(clock: Pick<Clock, "now">) {
    this.clock = clock;
  }

  start(s: Pick<CloneStatus, "effectId" | "commandId" | "machineId" | "url" | "targetPath">): void {
    const now = this.clock.now();
    this.items.delete(s.effectId);
    this.items.set(s.effectId, { ...s, state: "running", phase: null, percent: null, message: null, rootPath: null, startedAt: now, updatedAt: now });
    const mine = [...this.items.values()].filter((x) => x.machineId === s.machineId);
    for (const old of mine.slice(0, Math.max(0, mine.length - KEEP_PER_MACHINE))) this.items.delete(old.effectId);
  }

  progress(effectId: string, phase: string, percent: number | null): void {
    const s = this.items.get(effectId);
    if (s === undefined || s.state !== "running") return;
    this.items.set(effectId, { ...s, phase, percent, updatedAt: this.clock.now() });
  }

  finish(effectId: string, r: { ok: true; rootPath: string } | { ok: false; message: string }): void {
    const s = this.items.get(effectId);
    if (s === undefined) return;
    this.items.set(effectId, {
      ...s,
      state: r.ok ? "succeeded" : "failed",
      percent: r.ok ? 100 : s.percent,
      message: r.ok ? null : r.message,
      rootPath: r.ok ? r.rootPath : null,
      updatedAt: this.clock.now(),
    });
  }

  /** 这台机器上的，新的在前。 */
  list(machineId: string): CloneStatus[] {
    return [...this.items.values()].filter((s) => s.machineId === machineId).reverse();
  }

  get(effectId: string): CloneStatus | null {
    return this.items.get(effectId) ?? null;
  }
}

/** 连着的会话里 clone 要用的两样（LocalMuxSession 的子集，测试换成假的）。 */
export interface CloneSession {
  request(op: Op, params: unknown, opts?: RequestOptions): Promise<unknown>;
  onEvent(listener: (evt: Evt) => void): () => void;
}

export interface ProjectCloneDeps {
  store: Pick<ReadStore, "get">;
  /** 这台机器连着的会话（握手过了、身份对得上）；没连着为 null。 */
  session: (machineId: string) => CloneSession | null;
  tracker: CloneTracker;
  redact?: (s: string) => string;
  /** 运行记录编号（助手那头 runs/<编号>.json）：每次尝试一个新的。 */
  newCloneId?: () => string;
}

/** 错误码 → 给人看的前缀。 */
const CODE_TEXT: Record<string, string> = {
  target_exists: "目标目录已经存在、又不是空目录",
  parent_missing: "目标目录的父目录不存在",
  bad_target: "目标目录不合格",
  git_not_found: "服务器上找不到 git",
  clone_failed: "clone 失败",
  rename_failed: "clone 好了，但没能改名成目标目录",
  bad_params: "地址、分支或目标目录不合格",
  cancelled: "clone 被取消了",
};

export function createProjectCloneHandler(deps: ProjectCloneDeps): EffectHandler<"project.clone"> {
  const redact = (s: string): string => redactUrlUserinfo(deps.redact ? deps.redact(s) : s);
  return async (e: EffectRecord & { body: { type: "project.clone" } }, ctx) => {
    const { machineId, url, targetPath, branch } = e.body.payload;
    const m = deps.store.get("machines", machineId);
    if (!m) throw new EffectFatalError("other", `服务器 ${machineId} 已经删了`);
    const fail = (message: string): never => {
      deps.tracker.finish(e.effectId, { ok: false, message });
      throw new EffectFatalError("git", message);
    };
    deps.tracker.start({ effectId: e.effectId, commandId: e.commandId, machineId, url: redactUrlUserinfo(url), targetPath });
    const session = deps.session(machineId);
    if (session === null) return fail(`服务器 ${m.name} 没连着，clone 没开始；连上后再发一次`);
    const cloneId = deps.newCloneId?.() ?? `clone_${randomBytes(8).toString("hex")}`;
    const off = session.onEvent((evt) => {
      if (evt.event !== "clone.progress") return;
      const r = cloneProgressEvtSchema.safeParse(evt);
      if (!r.success || r.data.cloneId !== cloneId) return;
      deps.tracker.progress(e.effectId, redact(r.data.phase).slice(0, 100), r.data.percent);
    });
    try {
      // 结果按 OP_SCHEMAS 校验过（助手不可信：不合格按协议错误断开）
      const res = (await session.request("project.clone", { cloneId, url, targetPath, branch }, { signal: ctx.signal })) as EffectResultOf<"project.clone">;
      deps.tracker.finish(e.effectId, { ok: true, rootPath: res.rootPath });
      return { rootPath: res.rootPath, defaultBranch: res.defaultBranch };
    } catch (err) {
      if (err instanceof EffectFatalError) throw err;
      if (err instanceof RemoteOpError) {
        const head = CODE_TEXT[err.code] ?? `clone 没成（${err.code}）`;
        return fail(redact(`${head}：${err.message}`).slice(0, 4000));
      }
      if (err instanceof ConnectionClosedError) {
        return fail(`和服务器 ${m.name} 的连接断了，clone 没做完。服务器那头会删掉临时目录（来不及的下次连上时删），目标目录没动；不自动重试。`);
      }
      if (ctx.signal.aborted) return fail("clone 被停下了");
      return fail(redact(`clone 出错：${err instanceof Error ? err.message : String(err)}`).slice(0, 4000));
    } finally {
      off();
    }
  };
}
