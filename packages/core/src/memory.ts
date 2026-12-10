// SPDX-License-Identifier: GPL-3.0-or-later
// 事件到读模型的映射（5.1 的"更新投影"），以及内存里的读模型（测试和回放用）。
// server 的 SQLite 投影用同一个 projectionOf，保证两边写法一致。
import {
  Account,
  Agent,
  AgentRuntime,
  AgentTurn,
  DEFAULT_SETTINGS,
  Dot,
  DotCompaction,
  DotMessage,
  DotSession,
  DotTurn,
  Item,
  ManagedProcess,
  Merge,
  Notification,
  Project,
  Settings,
  WorkOrder,
  Workspace,
  CODEX_RUNTIME_ID,
  checkRunOn,
  effectiveNetwork,
  type AgentPreset,
  type EffectRecord,
  type LevelRuntime,
  type EventBody,
  type SystemStatus,
} from "@opendots/contracts";
import type { DecideOutput } from "./draft.ts";
import { PATH_REWRITE_COLLECTIONS, remoteProjectIdsOf, rewriteEntityPaths, rewriteSettingsPaths } from "./path-rewrite.ts";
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

export type Projection =
  | { kind: "upsert"; collection: Collection; entity: Entities[Collection] }
  | { kind: "exclude_message"; sessionId: string; ordinal: number }
  | { kind: "settings"; settings: Settings }
  | { kind: "system"; system: SystemStatus }
  | { kind: "conflicts"; projectId: string; conflicts: { branchA: string; branchB: string; fingerprint: string }[] }
  | { kind: "secret"; name: string; deleted: boolean; ciphertext: string | null; nonce: string | null }
  /** 从读模型里删掉一个实体（runtime.deleted、model_profile.deleted；里程碑 7 的 machine.deleted）。 */
  | { kind: "delete"; collection: Collection; id: string }
  /** 平台自己的状态（m5-spec 13.4 的 platform_state 表）：vault.updated、data_dir.updated；里程碑 6 的 platform.paused、platform.resumed。 */
  /**
   * keepExisting：已经有这一行就不改（里程碑 7 的实例编号 remote_instance，m7-spec 3.4：只认第一条 remote.instance_created）。
   */
  | { kind: "platform_state"; key: PlatformStateKey; value: PlatformState[PlatformStateKey]; keepExisting?: true }
  /**
   * 数据目录搬了家（m5-spec 10.6、13.4）：读模型里存绝对路径的字段（contracts 的 ABS_PATH_REWRITE）从 from 换成 to。
   * SQLite 由 server/src/store/path-rewrite.ts 改写（E 块）；内存读模型同样要改（E 块）。
   */
  | { kind: "data_dir_moved"; moveId: string; from: string; to: string }
  | { kind: "none" };

const EVENT_COLLECTION: Partial<Record<EventBody["type"], Collection>> = {
  "project.created": "projects",
  "project.updated": "projects",
  "command_config.updated": "commandConfigs",
  "dot.created": "dots",
  "dot.updated": "dots",
  "dot_session.started": "dotSessions",
  "dot_session.ended": "dotSessions",
  "dot_session.updated": "dotSessions",
  "dot.message.appended": "dotMessages",
  "dot.turn.updated": "dotTurns",
  "delivery.updated": "deliveries",
  "work_order.updated": "workOrders",
  "workspace.updated": "workspaces",
  "agent.updated": "agents",
  "agent_turn.updated": "agentTurns",
  "item.updated": "items",
  "request.updated": "requests",
  "notification.updated": "notifications",
  "account.updated": "accounts",
  "check_run.updated": "checkRuns",
  "merge.updated": "merges",
  "process.updated": "processes",
  "dot_mail.updated": "dotMails",
  "info_task.updated": "infoTasks",
  "memory.updated": "memories",
  "memory_usage.updated": "memoryUsage",
  "memory_write.recorded": "memoryWrites",
  "memory_repo.updated": "memoryRepos",
  "user_profile.updated": "userProfile",
  "dot_compaction.updated": "dotCompactions",
  "runtime.updated": "agentRuntimes",
  // 里程碑 5（m5-spec 13.2）
  "api_token.updated": "apiTokens",
  "schedule.updated": "scheduledTasks",
  "skill_package.updated": "skillPackages",
  "model_profile.updated": "modelProfiles",
  "workflow.updated": "workflows",
  "workflow_artifact.recorded": "workflowArtifacts",
  // 里程碑 7（m7-spec 12.2）
  "machine.updated": "machines",
};

export function projectionOf(e: EventBody): Projection {
  const c = EVENT_COLLECTION[e.type];
  if (e.type === "command_config.updated") return { kind: "upsert", collection: "commandConfigs", entity: upcastCommandConfig(e.payload) };
  if (c) return { kind: "upsert", collection: c, entity: upcastEntity(c, e.payload as Entities[Collection]) };
  switch (e.type) {
    case "dot.message.excluded":
      return { kind: "exclude_message", sessionId: e.payload.sessionId, ordinal: e.payload.ordinal };
    case "settings.updated":
      return { kind: "settings", settings: upcastSettings(e.payload) };
    case "system.updated":
      return { kind: "system", system: e.payload };
    case "conflict_check.recorded":
      return { kind: "conflicts", projectId: e.payload.projectId, conflicts: e.payload.conflicts };
    case "secret.updated":
      return { kind: "secret", ...e.payload };
    case "model_profile.deleted":
      return { kind: "delete", collection: "modelProfiles", id: e.payload.id };
    case "runtime.deleted":
      return { kind: "delete", collection: "agentRuntimes", id: e.payload.id };
    case "vault.updated":
      return { kind: "platform_state", key: "vault", value: e.payload };
    case "data_dir.updated":
      return { kind: "platform_state", key: "data_dir", value: e.payload };
    case "data_dir.moved":
      return { kind: "data_dir_moved", ...e.payload };
    // 里程碑 6（m6-spec 4.7）：全局暂停的标记放 platform_state 的 paused 行，继续以后写 null（不删行）。
    case "platform.paused":
      return { kind: "platform_state", key: "paused", value: e.payload };
    case "platform.resumed":
      return { kind: "platform_state", key: "paused", value: null };
    // 里程碑 7（m7-spec 12.2、3.4）
    case "machine.deleted":
      return { kind: "delete", collection: "machines", id: e.payload.id };
    case "remote.instance_created":
      return { kind: "platform_state", key: "remote_instance", value: { instanceId: e.payload.instanceId }, keepExisting: true };
    default:
      return { kind: "none" };
  }
}

interface ObjectSchema {
  shape: Record<string, { parse(input: unknown): unknown }>;
}

/**
 * 里程碑 2 给已有实体加的字段（m2-spec 2.2、7.7）。旧事件重放时补上默认值。
 * 默认值就是 contracts 里这些字段的 zod 默认值（`schema.shape[k].parse(undefined)`），只写在那一处：
 * SQL 迁移不回填（PROJECTION_SCHEMA_VERSION 升到 2，启动时按事件重建读模型），这里也不另写一份。
 * 已有的值（包括 null）一律不动。
 */
const M2_FIELDS: Partial<Record<Collection, { schema: ObjectSchema; keys: readonly string[] }>> = {
  dots: { schema: Dot, keys: ["role", "patrolIntervalMin", "patrol"] },
  dotSessions: { schema: DotSession, keys: ["board", "toolsetVersion"] },
  dotMessages: { schema: DotMessage, keys: ["board"] },
  workOrders: {
    schema: WorkOrder,
    keys: [
      "origin",
      "issuerDotId",
      "trigger",
      "acceptanceCriteria",
      "decisionsNeeded",
      "refs",
      "deadline",
      "deadlineWarned",
      "unacceptedWarned",
      "dedupeKey",
      "basedOnWorkOrderId",
      "rejectReason",
      "blockedReason",
      "forwardedReports",
      "stall",
      "acceptedAt",
      "closedAt",
      "canceledBy",
    ],
  },
  agents: { schema: Agent, keys: ["createdBy", "takenOverAt", "runningSince", "patrolMark", "errorStreak", "failedTurnStreak"] },
  agentTurns: { schema: AgentTurn, keys: ["toolCalls", "repeat"] },
  items: { schema: Item, keys: ["tool"] },
  notifications: { schema: Notification, keys: ["workOrderId"] },
};

/**
 * 里程碑 3 给已有实体加的字段（m3-spec 2.2）。写法同 M2_FIELDS：默认值取 contracts 的 zod 默认值，
 * 迁移 006 不回填（PROJECTION_SCHEMA_VERSION 升到 5，启动时按事件重建读模型）。
 */
const M3_FIELDS: Partial<Record<Collection, { schema: ObjectSchema; keys: readonly string[] }>> = {
  dots: { schema: Dot, keys: ["compacting"] },
  dotSessions: { schema: DotSession, keys: ["compactionId", "parentSessionId", "seedCount", "contextTokensEstimated", "compactFailures"] },
  dotTurns: { schema: DotTurn, keys: ["purpose"] },
  // 整体审查后加的（restart-emergency-coveredfrom-lost）：之前的 dot_compaction.updated 事件没有它。PROJECTION_SCHEMA_VERSION 随之升到 6。
  dotCompactions: { schema: DotCompaction, keys: ["coveredFrom"] },
};

/**
 * 里程碑 4 给已有实体加的字段（m4-spec 2.4、3.4、6.1、13.2）。写法同 M2_FIELDS：迁移 007 不回填（PROJECTION_SCHEMA_VERSION 升到 7，
 * 启动时按事件重建读模型），老事件（没有 runtimeId）投影成 rt:codex、Codex 的能力常量，行为和现在一样（第 15 节第 13 条）。
 * effectiveNetwork 例外：老数据照 Codex 的规则算（完全访问为 true，其余等于 network），不是 zod 的默认值 false（见 M4_DERIVED）。
 */
const M4_FIELDS: Partial<Record<Collection, { schema: ObjectSchema; keys: readonly string[] }>> = {
  agents: { schema: Agent, keys: ["driver", "runtimeId", "levelRequested", "capabilities", "stateDir", "costUsd"] },
  accounts: { schema: Account, keys: ["driver", "runtimeId"] },
  // 没有沙箱时等你确认的合并（m4-spec 第 10 节），老事件补 null。
  merges: { schema: Merge, keys: ["checkSkip"] },
};

/**
 * 里程碑 5 给已有实体加的字段（m5-spec 13.4）。写法同 M2_FIELDS：迁移 009～012 不回填（PROJECTION_SCHEMA_VERSION 升到 8，
 * 启动时按事件重建读模型）。老事件：Dot 是 API 大脑、上限按全局（inherit）；压缩是平台做的（opendots）；
 * Agent 的汇报服务名是 opendots（老的 Agent 照旧，新建的才用 opendots_agent）；轮次没有花费记录；会话的大脑代数为 0。
 */
const M5_FIELDS: Partial<Record<Collection, { schema: ObjectSchema; keys: readonly string[] }>> = {
  dots: { schema: Dot, keys: ["brain", "budget", "pausedPeriod", "pausedUntil", "capOverride"] },
  dotSessions: {
    schema: DotSession,
    keys: ["brain", "nativeThreadId", "nativeThreadPending", "contextWindow", "autoCompactLimit", "baseOverheadTokens", "usage", "reseedPending", "brainGeneration"],
  },
  dotTurns: { schema: DotTurn, keys: ["costSource"] },
  dotCompactions: { schema: DotCompaction, keys: ["by"] },
  workOrders: { schema: WorkOrder, keys: ["budget"] },
  agents: { schema: Agent, keys: ["reportServerName", "createdViaTokenId"] },
  agentTurns: { schema: AgentTurn, keys: ["dotId", "workOrderId", "spend"] },
};

const HOST_FIELDS: Partial<Record<Collection, { schema: ObjectSchema; keys: readonly string[] }>> = {
  agents: { schema: Agent, keys: ["hostEnvironment", "nativeThreadEnvironmentGeneration"] },
  dots: { schema: Dot, keys: ["allowHostAgents"] },
};

const SKILL_WORKFLOW_FIELDS: Partial<Record<Collection, { schema: ObjectSchema; keys: readonly string[] }>> = {
  dots: { schema: Dot, keys: ["skillIds", "workflowPolicy"] },
  dotSessions: { schema: DotSession, keys: ["skillSnapshot", "replyStyleVersion"] },
  agents: { schema: Agent, keys: ["workflowId", "workflowOperationId", "workflowRole"] },
  workOrders: { schema: WorkOrder, keys: ["executionPolicy"] },
};

/**
 * 里程碑 7 给已有实体加的字段（m7-spec 12.3、12.5）。写法同 M2_FIELDS：迁移 015 的新列默认空串（本机），
 * PROJECTION_SCHEMA_VERSION 升到 11，启动时按事件重建读模型；老事件补 machineId: null（本机）、hostMachineIds: []、remote: null。
 */
const M7_FIELDS: Partial<Record<Collection, { schema: ObjectSchema; keys: readonly string[] }>> = {
  projects: { schema: Project, keys: ["machineId"] },
  workspaces: { schema: Workspace, keys: ["machineId"] },
  agents: { schema: Agent, keys: ["machineId"] },
  agentRuntimes: { schema: AgentRuntime, keys: ["machineId", "remote"] },
  processes: { schema: ManagedProcess, keys: ["machineId"] },
  dots: { schema: Dot, keys: ["hostMachineIds"] },
};

/** 内置轻量助手（D-356～D-363）：迁移 016 给 agent_runtimes 加 builtin_json，PROJECTION_SCHEMA_VERSION 升到 12。 */
const BUILTIN_RUNTIME_FIELDS: Partial<Record<Collection, { schema: ObjectSchema; keys: readonly string[] }>> = {
  agentRuntimes: { schema: AgentRuntime, keys: ["builtin"] },
};

/** 默认值要从同一个实体的别的字段推出来的新字段（zod 的默认值做不到）。 */
const M4_DERIVED: Partial<Record<Collection, Record<string, (row: Record<string, unknown>) => unknown>>> = {
  // 老数据都是 Codex 派的：实际联网照新派的 Agent 一样用 effectiveNetwork 算（m4-spec 3.4、D-259）。
  // 完全访问关不住网，一律 true；只读、工作区可写的就是联网开关。
  agents: { effectiveNetwork: (row) => effectiveNetwork(LEGACY_CODEX, row.preset as AgentPreset, row.network === true) },
};

/** 老事件里的 Agent 都在 Codex 上（m4-spec 13.2）：算实际联网只看种类。 */
const LEGACY_CODEX: LevelRuntime = { id: CODEX_RUNTIME_ID, kind: "codex", launch: null };

/** 补上里程碑 2～7 的新字段（m2-spec 7.7、m3-spec 2.2、m4-spec 13.2、m5-spec 13.4、m7-spec 12.5）。字段都在时原样返回同一个对象。 */
export function upcastEntity<C extends Collection>(c: C, e: Entities[C]): Entities[C] {
  const row = e as Record<string, unknown>;
  let out: Record<string, unknown> | null = null;
  for (const spec of [M2_FIELDS[c], M3_FIELDS[c], M4_FIELDS[c], M5_FIELDS[c], HOST_FIELDS[c], SKILL_WORKFLOW_FIELDS[c], M7_FIELDS[c], BUILTIN_RUNTIME_FIELDS[c]]) {
    if (!spec) continue;
    for (const k of spec.keys) {
      if ((out ?? row)[k] !== undefined) continue;
      out ??= { ...row };
      out[k] = spec.schema.shape[k]!.parse(undefined);
    }
  }
  if (c === "agents") {
    if ((out ?? row).executionKind === undefined) {
      if (typeof row.workspaceId !== "string" || !row.workspaceId.trim()) throw new Error("旧 Agent 缺少合法工作区，不能推断为电脑任务");
      out ??= { ...row };
      out.executionKind = "workspace";
    }
    // Old capability snapshots only claimed workspace support, even for Codex.
    const capabilities = (out ?? row).capabilities as Record<string, unknown> | undefined;
    if (capabilities && !(row.capabilities as Record<string, unknown> | undefined)?.execution) {
      out ??= { ...row };
      out.capabilities = { ...capabilities, execution: { hostReadOnly: false, hostWorkspaceWrite: false, hostFullAccess: false } };
    }
  }
  const derived = M4_DERIVED[c];
  if (derived) {
    for (const [k, f] of Object.entries(derived)) {
      if ((out ?? row)[k] !== undefined) continue;
      out ??= { ...row };
      out[k] = f(out);
    }
  }
  return (out ?? e) as Entities[C];
}

/** 旧的 settings.updated 没有里程碑 2 的设置项（m2-spec 7.6）：按 Settings 补默认值。解析不了的原样返回。 */
function upcastSettings(s: Settings): Settings {
  const parsed = Settings.safeParse(s);
  return parsed.success ? parsed.data : s;
}

/** 早期的命令快照没有 runOn（6.4）：重放时补上，检查命令用默认值，初始化命令为 null。 */
function upcastCommandConfig(cfg: Entities["commandConfigs"]): Entities["commandConfigs"] {
  if ((cfg as { runOn?: unknown }).runOn !== undefined) return cfg;
  return { ...cfg, runOn: checkRunOn(cfg) };
}

/** 内存读模型。测试里代替 SQLite；apply() 的写法和 server 的事务一致。 */
export class MemoryState implements StateView {
  private readonly tables = new Map<Collection, Map<string, unknown>>();
  private _settings: Settings = DEFAULT_SETTINGS;
  private _system: SystemStatus | null = null;
  readonly effectRows = new Map<string, EffectRecord>();
  private readonly conflictKeys = new Set<string>();
  private readonly secrets = new Map<string, { ciphertext: string | null; nonce: string | null }>();
  private readonly platform: Partial<PlatformState> = {};
  sequence = 0;
  readonly log: { sequence: number; commandId: string | null; body: EventBody }[] = [];

  private table<C extends Collection>(c: C): Map<string, Entities[C]> {
    let t = this.tables.get(c);
    if (!t) {
      t = new Map();
      this.tables.set(c, t);
    }
    return t as Map<string, Entities[C]>;
  }

  get<C extends Collection>(c: C, id: string): Entities[C] | null {
    return this.table(c).get(id) ?? null;
  }

  find<C extends Collection>(c: C, where: Where<Entities[C]>, opts?: FindOptions<Entities[C]>): Entities[C][] {
    const rows = [...this.table(c).values()].filter((r) => matches(r, where));
    return sortAndLimit(rows, opts, (e) => keyOf(c, e));
  }

  count<C extends Collection>(c: C, where: Where<Entities[C]>): number {
    let n = 0;
    for (const r of this.table(c).values()) if (matches(r, where)) n++;
    return n;
  }

  sum<C extends Collection>(c: C, field: SumField<Entities[C]>, where: Where<Entities[C]>): number {
    let s = 0;
    for (const r of this.table(c).values()) if (matches(r, where)) s += numberAt(r, field) ?? 0;
    return s;
  }

  settings(): Settings {
    return this._settings;
  }

  system(): SystemStatus | null {
    return this._system;
  }

  effects(where: EffectWhere): EffectRecord[] {
    const statuses = where.status ?? ["pending", "running"];
    return [...this.effectRows.values()].filter(
      (e) =>
        statuses.includes(e.status) &&
        (where.effectId === undefined || e.effectId === where.effectId) &&
        (where.queueKey === undefined || e.queueKey === where.queueKey) &&
        (!where.type || where.type.includes(e.body.type)),
    );
  }

  conflictReported(projectId: string, a: string, b: string, fp: string): boolean {
    return this.conflictKeys.has(`${projectId}\0${a}\0${b}\0${fp}`);
  }

  lastSequence(): number {
    return this.sequence;
  }

  secretNames(): string[] {
    return [...this.secrets.keys()];
  }

  platformState<K extends PlatformStateKey>(key: K): PlatformState[K] | null {
    return (this.platform[key] as PlatformState[K] | undefined) ?? null;
  }

  applyEvent(body: EventBody, commandId: string | null = null): void {
    this.sequence += 1;
    this.log.push({ sequence: this.sequence, commandId, body });
    const p = projectionOf(body);
    switch (p.kind) {
      case "upsert":
        this.table(p.collection).set(keyOf(p.collection, p.entity), p.entity);
        break;
      case "exclude_message": {
        const t = this.table("dotMessages");
        const k = `${p.sessionId}:${p.ordinal}`;
        const m = t.get(k);
        if (m) t.set(k, { ...m, excluded: true });
        break;
      }
      case "settings":
        this._settings = p.settings;
        break;
      case "system":
        this._system = p.system;
        break;
      case "conflicts":
        for (const x of p.conflicts) this.conflictKeys.add(`${p.projectId}\0${x.branchA}\0${x.branchB}\0${x.fingerprint}`);
        break;
      case "secret":
        if (p.deleted) this.secrets.delete(p.name);
        else this.secrets.set(p.name, { ciphertext: p.ciphertext, nonce: p.nonce });
        break;
      case "delete":
        this.table(p.collection).delete(p.id);
        break;
      case "platform_state":
        if (p.keepExisting && this.platform[p.key] !== undefined) break;
        (this.platform as Record<string, unknown>)[p.key] = p.value;
        break;
      case "data_dir_moved":
        // 按 contracts 的 ABS_PATH_REWRITE 改写内存里的实体和设置（和 server/src/store/path-rewrite.ts 用同一份纯函数）。
        const ctx = { remoteProjectIds: remoteProjectIdsOf(this.table("projects").values()) };
        for (const c of PATH_REWRITE_COLLECTIONS) {
          const t = this.table(c);
          for (const [k, e] of t) {
            const next = rewriteEntityPaths(c, e, p.from, p.to, ctx);
            if (next) t.set(k, next);
          }
        }
        this._settings = rewriteSettingsPaths(this._settings, p.from, p.to) ?? this._settings;
        break;
      case "none":
        break;
    }
  }

  /** 把一次决策的输出写进内存（等同于 server 的一个事务）。 */
  apply(out: DecideOutput, commandId: string, now: string): void {
    for (const e of out.events) this.applyEvent(e, commandId);
    for (const id of out.cancelEffectIds) {
      const r = this.effectRows.get(id);
      if (r && (r.status === "pending" || r.status === "running")) this.effectRows.set(id, { ...r, status: "cancelled", updatedAt: now, completedAt: now });
    }
    for (const id of out.stopRequestedEffectIds) {
      const r = this.effectRows.get(id);
      if (r) this.effectRows.set(id, { ...r, stopRequested: true, updatedAt: now });
    }
    for (const e of out.effects) {
      this.effectRows.set(e.effectId, {
        effectId: e.effectId,
        commandId,
        queueKey: e.queueKey,
        body: e.body,
        status: "pending",
        attemptCount: 0,
        stopRequested: false,
        availableAt: e.availableAt,
        lastError: null,
        createdAt: now,
        updatedAt: now,
        completedAt: null,
      });
    }
  }

  /** 测试用：把动作标成执行中或已结束。 */
  setEffectStatus(effectId: string, status: EffectRecord["status"], now: string): void {
    const r = this.effectRows.get(effectId);
    if (r) this.effectRows.set(effectId, { ...r, status, updatedAt: now, completedAt: status === "pending" || status === "running" ? null : now });
  }
}
