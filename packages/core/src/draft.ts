// SPDX-License-Identifier: GPL-3.0-or-later
// 草稿：决策函数在它上面读和写（m1-spec 5.1）。
// 写入只记在草稿里：每个实体的最终快照变成一条事件，另外收集动作、要取消的动作和返回结果。
// 决策函数是纯函数：时间和编号都从 ctx 来，不读时钟、不用随机数。
import {
  AGENT_RESUMABLE_IDLE,
  effectQueueKey,
  type EffectBody,
  type EffectRecord,
  type EventBody,
  type IdKind,
  type INFO_TASK_CONFIG_FIELDS,
  type Delivery,
  type Settings,
  type SystemStatus,
  ID_PREFIX,
} from "@opendots/contracts";
import { escapeEnvelope } from "./envelope.ts";
import {
  type Collection,
  type EffectWhere,
  type Entities,
  type FindOptions,
  type PlatformState,
  type PlatformStateKey,
  type StateView,
  type SumField,
  type Where,
  keyOf,
  matches,
  numberAt,
  sortAndLimit,
} from "./state.ts";

export interface DecideContext {
  /** Internal purge transaction only. Never populated from a client payload or report. */
  clearedEvidence?: readonly { workOrderId: string; revision: number }[];
  /** Resolve local identity only when the owner approves an existing directory.
   * Pure command fixtures supply canonical paths directly. */
  localDirectory?(path: string): string | null;
  /** 这条命令的处理时间（ISO 8601）。 */
  now: string;
  /** 分配新编号（server 用 UUIDv7，测试里用计数器）。 */
  newId(kind: IdKind): string;
}

export interface NewEffect {
  effectId: string;
  body: EffectBody;
  queueKey: string;
  availableAt: string;
}

export interface DecideOutput {
  /** Internal observation only, never persisted in a command result. */
  scheduling?: Partial<Record<"maxConcurrentAgents" | "maxConcurrentAgentsPerProject" | "maxConcurrentHostAgents" | "info.maxConcurrent" | "info.maxQueuedPerDot"
    | "workspace.initTimeoutMin" | "workspace.checkTimeoutMin" | (typeof INFO_TASK_CONFIG_FIELDS)[number], number>>;
  events: EventBody[];
  effects: NewEffect[];
  cancelEffectIds: string[];
  /** 正在执行、要标为"已被停止"的动作（4.5）。 */
  stopRequestedEffectIds: string[];
  result: unknown;
}

const SNAPSHOT_EVENT: { [C in Collection]: EventBody["type"] | ((isNew: boolean, e: Entities[C]) => EventBody["type"]) } = {
  projects: (n) => (n ? "project.created" : "project.updated"),
  commandConfigs: "command_config.updated",
  workspaces: "workspace.updated",
  dots: (n) => (n ? "dot.created" : "dot.updated"),
  dotSessions: (n, e) => (n ? "dot_session.started" : e.status === "ended" ? "dot_session.ended" : "dot_session.updated"),
  dotMessages: (n) => (n ? "dot.message.appended" : "dot.message.excluded"),
  dotTurns: "dot.turn.updated",
  deliveries: "delivery.updated",
  workOrders: "work_order.updated",
  agents: "agent.updated",
  agentTurns: "agent_turn.updated",
  items: "item.updated",
  requests: "request.updated",
  notifications: "notification.updated",
  accounts: "account.updated",
  checkRuns: "check_run.updated",
  merges: "merge.updated",
  processes: "process.updated",
  dotMails: "dot_mail.updated",
  infoTasks: "info_task.updated",
  memories: "memory.updated",
  memoryUsage: "memory_usage.updated",
  memoryWrites: "memory_write.recorded",
  memoryRepos: "memory_repo.updated",
  userProfile: "user_profile.updated",
  dotCompactions: "dot_compaction.updated",
  // 删除不是快照：处理函数用 d.emit 发 runtime.deleted（m4-spec 13.1）。
  agentRuntimes: "runtime.updated",
  // 里程碑 5（m5-spec 13.2）
  apiTokens: "api_token.updated",
  scheduledTasks: "schedule.updated",
  skillPackages: "skill_package.updated",
  modelProfiles: "model_profile.updated",
  workflows: "workflow.updated",
  workflowArtifacts: "workflow_artifact.recorded",
  // 里程碑 7（m7-spec 12.2）：删除不是快照，处理函数用 d.emit 发 machine.deleted。
  machines: "machine.updated",
};

function snapshotEvent<C extends Collection>(c: C, isNew: boolean, e: Entities[C]): EventBody {
  const event = SNAPSHOT_EVENT[c];
  const type = typeof event === "function" ? event(isNew, e) : event;
  if (type === "dot.message.excluded") {
    const m = e as Entities["dotMessages"];
    return { type, payload: { dotId: m.dotId, sessionId: m.sessionId, ordinal: m.ordinal, messageId: m.messageId } };
  }
  return { type, payload: e } as EventBody;
}

export class Draft implements StateView {
  readonly base: StateView;
  readonly ctx: DecideContext;
  private readonly writes = new Map<Collection, Map<string, unknown>>();
  /** 事件按第一次写入的顺序排列；同一实体多次写入，事件里放最终快照。 */
  private readonly events: { body: EventBody; key: string | null; isNew: boolean }[] = [];
  private readonly eventIndex = new Map<string, number>();
  private readonly newEffects: NewEffect[] = [];
  private readonly cancelled = new Set<string>();
  readonly stoppingEffects = new Map<string, EffectRecord>();
  private readonly settled = new Map<string, EffectRecord["status"]>();
  private settingsOverride: Settings | null = null;
  private systemOverride: SystemStatus | null = null;
  private readonly platformOverride: Partial<PlatformState> = {};
  private readonly conflicts = new Set<string>();
  result: unknown = null;
  /**
   * 这条命令的发出方是外部程序时（actor=client，m5-spec 5.7）：令牌编号和名字。decide 在处理函数前设置、之后清掉，
   * 处理函数里新建的 source=user 投递由 put 自动加 `via_client=<名字>`、正文照外部内容转义，各处理函数不用改。
   */
  viaClient: { tokenId: string; name: string } | null = null;
  /** Set only by the local managed dispatch handler for a single nested spawn. */
  requireOwnerApproval = false;
  // Eligible only in the transaction receiving the original check result. Never replay this trigger.
  failedRepairCheck?: string;
  readonly scheduling: NonNullable<DecideOutput["scheduling"]> = {};

  constructor(base: StateView, ctx: DecideContext) {
    this.base = base;
    this.ctx = ctx;
  }

  get now(): string {
    return this.ctx.now;
  }

  newId(kind: IdKind): string {
    return this.ctx.newId(kind);
  }

  // ---------- 读 ----------

  get<C extends Collection>(c: C, id: string): Entities[C] | null {
    const w = this.writes.get(c);
    if (w?.has(id)) return w.get(id) as Entities[C];
    return this.base.get(c, id);
  }

  find<C extends Collection>(c: C, where: Where<Entities[C]>, opts?: FindOptions<Entities[C]>): Entities[C][] {
    const w = this.writes.get(c) as Map<string, Entities[C]> | undefined;
    // 有写入时多读几条：被这条命令改过的行最多 w.size 条，从读模型里去掉它们之后，前 limit 条仍然都在多读的范围里
    // （读模型和 sortAndLimit 的排序一样：先按 orderBy，再按主键）。不限条数的照旧全读。
    const limit = opts?.limit !== undefined && w && w.size > 0 ? opts.limit + w.size : opts?.limit;
    const baseRows = this.base.find(c, where, { ...opts, limit });
    if (!w || w.size === 0) return baseRows;
    const out: Entities[C][] = [];
    for (const row of baseRows) if (!w.has(keyOf(c, row))) out.push(row);
    for (const row of w.values()) if (matches(row, where)) out.push(row);
    return sortAndLimit(out, opts, (e) => keyOf(c, e));
  }

  // The base view is immutable for one decision. Reapply this command's
  // changes on every pass: an approval or a stop can drain or create mail.
  private restingBase?: readonly Entities["agents"][];
  pendingRestingAgents(): Entities["agents"][] {
    const base = this.restingBase ??= this.base.pendingRestingAgents?.() ??
      this.base.find("agents", { status: AGENT_RESUMABLE_IDLE });
    const writes = this.writes.get("agents") as Map<string, Entities["agents"]> | undefined;
    const pending = (a: Entities["agents"]) => AGENT_RESUMABLE_IDLE.includes(a.status) &&
      (a.outbox.length > 0 || a.pendingAnswerRequestIds.length > 0);
    if (!writes?.size) return base.filter(pending);
    const rows = base.filter(a => !writes.has(a.id) && pending(a));
    for (const a of writes.values()) if (pending(a)) rows.push(a);
    return sortAndLimit(rows, undefined, a => a.id);
  }

  steeringAgents(): Entities["agents"][] {
    if (!this.base.pendingSteerIds) return this.find("agents", { status: "running", sessionLoaded: true });
    // Include every dirty agent, including starts and answers in this command.
    const ids = new Set(this.base.pendingSteerIds());
    for (const key of this.writes.get("agents")?.keys() ?? []) ids.add(key);
    const rows: Entities["agents"][] = [];
    for (const id of ids) {
      const agent = this.get("agents", id);
      if (agent && agent.status === "running" && agent.sessionLoaded &&
          (agent.pendingAnswerRequestIds.length || agent.outbox.length)) rows.push(agent);
    }
    return sortAndLimit(rows, undefined, agent => agent.id);
  }

  count<C extends Collection>(c: C, where: Where<Entities[C]>): number {
    let n = this.base.count(c, where);
    const w = this.writes.get(c) as Map<string, Entities[C]> | undefined;
    if (!w) return n;
    // 被这条命令改过的行：读模型里那一版符合的减掉，草稿里这一版符合的加上。
    for (const [key, row] of w) {
      const old = this.base.get(c, key);
      if (old && matches(old, where)) n--;
      if (matches(row, where)) n++;
    }
    return n;
  }

  sum<C extends Collection>(c: C, field: SumField<Entities[C]>, where: Where<Entities[C]>): number {
    let s = this.base.sum(c, field, where);
    const w = this.writes.get(c) as Map<string, Entities[C]> | undefined;
    if (!w) return s;
    // 和 count 一样：被这条命令改过的行，读模型里那一版符合的减掉它的值，草稿里这一版符合的加上。
    // 读模型里的那一版逐行 get：只有这条命令写过的几行，不随历史和结果的长短变。
    for (const [key, row] of w) {
      const old = this.base.get(c, key);
      if (old && matches(old, where)) s -= numberAt(old, field) ?? 0;
      if (matches(row, where)) s += numberAt(row, field) ?? 0;
    }
    return s;
  }

  permitCurrent(commandId: string, dotId: string): boolean {
    return this.base.permitCurrent?.(commandId, dotId) === true;
  }
  settings(): Settings {
    return this.settingsOverride ?? this.base.settings();
  }

  system(): SystemStatus | null {
    return this.systemOverride ?? this.base.system();
  }

  effects(where: EffectWhere): EffectRecord[] {
    const rows = this.base.effects(where).filter((e) => !this.cancelled.has(e.effectId)).map((e) => {
      const status = this.settled.get(e.effectId);
      return status ? { ...e, status, completedAt: this.now } : e;
    }).filter((e) => !where.status || where.status.includes(e.status));
    for (const e of this.newEffects) {
      if (this.cancelled.has(e.effectId)) continue;
      const rec: EffectRecord = {
        effectId: e.effectId,
        commandId: "",
        queueKey: e.queueKey,
        body: e.body,
        status: "pending",
        attemptCount: 0,
        stopRequested: false,
        availableAt: e.availableAt,
        lastError: null,
        createdAt: this.now,
        updatedAt: this.now,
        completedAt: null,
      };
      if (where.status && !where.status.includes("pending")) continue;
      if (where.effectId !== undefined && where.effectId !== rec.effectId) continue;
      if (where.queueKey !== undefined && where.queueKey !== rec.queueKey) continue;
      if (where.type && !where.type.includes(rec.body.type)) continue;
      rows.push(rec);
    }
    return rows.map((r) => (this.stoppingEffects.has(r.effectId) ? { ...r, stopRequested: true } : r));
  }

  conflictReported(projectId: string, a: string, b: string, fp: string): boolean {
    return this.conflicts.has(`${projectId}\0${a}\0${b}\0${fp}`) || this.base.conflictReported(projectId, a, b, fp);
  }

  lastSequence(): number {
    return this.base.lastSequence();
  }

  secretNames(): string[] {
    return this.base.secretNames();
  }

  platformState<K extends PlatformStateKey>(key: K): PlatformState[K] | null {
    // 按"这条命令里写过没有"判断，不用 ??：paused 继续以后写的是 null，不能退回读模型里原来的值。
    if (key in this.platformOverride) return this.platformOverride[key] as PlatformState[K];
    return this.base.platformState(key);
  }

  /** 这个实体是不是这条命令里新建的（读模型里原来没有）。 */
  isNewInDraft<C extends Collection>(c: C, id: string): boolean {
    return !!this.writes.get(c)?.has(id) && this.base.get(c, id) === null;
  }

  // ---------- 写 ----------

  /** 写入一个实体的新快照，产生对应的快照事件。 */
  put<C extends Collection>(c: C, e: Entities[C]): Entities[C] {
    if (c === "deliveries" && this.viaClient) e = this.markViaClient(e as Delivery) as Entities[C];
    const key = keyOf(c, e);
    let w = this.writes.get(c);
    if (!w) {
      w = new Map();
      this.writes.set(c, w);
    }
    const ek = `${c}\0${key}`;
    const idx = this.eventIndex.get(ek);
    w.set(key, e);
    if (idx === undefined) {
      // Only four event families distinguish creation from update. Fixed
      // snapshot events (including every patrol Agent mark) need no old body.
      // Keep the distinction in the mapping itself, without a read cache.
      const isNew = typeof SNAPSHOT_EVENT[c] === "function" && this.base.get(c, key) === null;
      this.eventIndex.set(ek, this.events.length);
      this.events.push({ body: snapshotEvent(c, isNew, e), key: ek, isNew });
    } else {
      const slot = this.events[idx]!;
      slot.body = snapshotEvent(c, slot.isNew, e);
    }
    return e;
  }

  /**
   * 外部程序发的话（m5-spec 5.7）：这条命令里新建的 source=user 投递加 via_client，正文转义信封标记
   * （外部程序能经读接口读到会话的标记和原文）。读模型里原来就有的投递不动；转义重复做结果不变。
   */
  private markViaClient(dl: Delivery): Delivery {
    if (dl.source !== "user" || this.base.get("deliveries", dl.id) !== null) return dl;
    return { ...dl, attrs: { ...dl.attrs, via_client: this.viaClient!.name }, text: escapeEnvelope(dl.text) };
  }

  /** 改一个实体：读出当前快照，套用修改，写回。 */
  update<C extends Collection>(c: C, id: string, patch: Partial<Entities[C]> | ((e: Entities[C]) => Partial<Entities[C]>)): Entities[C] {
    const cur = this.get(c, id);
    if (!cur) throw new Error(`update: ${c} ${id} 不存在`);
    const p = typeof patch === "function" ? patch(cur) : patch;
    const next = { ...cur, ...p } as Entities[C];
    if ("updatedAt" in (next as object)) (next as { updatedAt: string }).updatedAt = this.now;
    return this.put(c, next);
  }

  /** 非快照事件（effect.settled、timer.skipped 等），按产生顺序追加。 */
  emit(body: EventBody): void {
    if (body.type === "effect.settled" && (body.payload.outcome === "succeeded" || body.payload.outcome === "failed" || body.payload.outcome === "cancelled")) this.settled.set(body.payload.effectId, body.payload.outcome);
    if (body.type === "settings.updated") this.settingsOverride = body.payload;
    if (body.type === "system.updated") this.systemOverride = body.payload;
    if (body.type === "vault.updated") this.platformOverride.vault = body.payload;
    if (body.type === "data_dir.updated") this.platformOverride.data_dir = body.payload;
    // 里程碑 6（m6-spec 4.7）：全局暂停的标记。
    if (body.type === "platform.paused") this.platformOverride.paused = body.payload;
    if (body.type === "platform.resumed") this.platformOverride.paused = null;
    // 里程碑 7（m7-spec 3.4）：实例编号只认第一条，和投影一样（memory.ts 的 keepExisting）。
    if (body.type === "remote.instance_created" && this.platformState("remote_instance") === null) this.platformOverride.remote_instance = body.payload;
    if (body.type === "conflict_check.recorded") {
      for (const x of body.payload.conflicts) this.conflicts.add(`${body.payload.projectId}\0${x.branchA}\0${x.branchB}\0${x.fingerprint}`);
    }
    this.events.push({ body, key: null, isNew: false });
  }

  /** 产生一个待执行动作，返回动作编号。 */
  effect(body: EffectBody, opts?: { availableAt?: string; effectId?: string }): string {
    const effectId = opts?.effectId ?? this.newId("effect");
    this.newEffects.push({ effectId, body, queueKey: effectQueueKey(body, effectId), availableAt: opts?.availableAt ?? this.now });
    return effectId;
  }

  /** 取消动作：还没执行的直接取消；正在执行的标为"已被停止"（4.5）。 */
  cancelEffect(rec: EffectRecord, opts?: { force?: boolean }): void {
    if (rec.status === "succeeded" || rec.status === "failed" || rec.status === "cancelled") return;
    // force：重启对账时，上一次运行留下的 running 记录直接取消（5.8 第 5 步）。
    if (rec.status === "running" && !opts?.force) {
      this.stoppingEffects.set(rec.effectId, rec);
    } else this.cancelled.add(rec.effectId);
  }

  get eventCount(): number {
    return this.events.length;
  }

  output(): DecideOutput {
    const newIds = new Set(this.newEffects.map((e) => e.effectId));
    return {
      events: this.events.map((e) => e.body),
      effects: this.newEffects.filter((e) => !this.cancelled.has(e.effectId)),
      cancelEffectIds: [...this.cancelled].filter((id) => !newIds.has(id)),
      stopRequestedEffectIds: [...this.stoppingEffects.keys()],
      result: this.result,
    };
  }
}

export function isIdOf(kind: IdKind, id: string): boolean {
  const p = ID_PREFIX[kind];
  return id.startsWith(`${p}_`) || id.startsWith(`${p}:`);
}
