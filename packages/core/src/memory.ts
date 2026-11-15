// SPDX-License-Identifier: GPL-3.0-or-later
// 事件到读模型的映射（5.1 的"更新投影"），以及内存里的读模型（测试和回放用）。
// server 的 SQLite 投影用同一个 projectionOf，保证两边写法一致。
import {
  DEFAULT_SETTINGS,
  checkRunOn,
  type EffectRecord,
  type EventBody,
  type Settings,
  type SystemStatus,
} from "@opendots/contracts";
import type { DecideOutput } from "./draft.ts";
import {
  type Collection,
  type EffectWhere,
  type Entities,
  type FindOptions,
  type StateView,
  type Where,
  keyOf,
  matches,
  sortAndLimit,
} from "./state.ts";

export type Projection =
  | { kind: "upsert"; collection: Collection; entity: Entities[Collection] }
  | { kind: "exclude_message"; sessionId: string; ordinal: number }
  | { kind: "settings"; settings: Settings }
  | { kind: "system"; system: SystemStatus }
  | { kind: "conflicts"; projectId: string; conflicts: { branchA: string; branchB: string; fingerprint: string }[] }
  | { kind: "secret"; name: string; deleted: boolean; ciphertext: string | null; nonce: string | null }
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
};

export function projectionOf(e: EventBody): Projection {
  const c = EVENT_COLLECTION[e.type];
  if (e.type === "command_config.updated") return { kind: "upsert", collection: "commandConfigs", entity: upcastCommandConfig(e.payload) };
  if (c) return { kind: "upsert", collection: c, entity: e.payload as Entities[Collection] };
  switch (e.type) {
    case "dot.message.excluded":
      return { kind: "exclude_message", sessionId: e.payload.sessionId, ordinal: e.payload.ordinal };
    case "settings.updated":
      return { kind: "settings", settings: e.payload };
    case "system.updated":
      return { kind: "system", system: e.payload };
    case "conflict_check.recorded":
      return { kind: "conflicts", projectId: e.payload.projectId, conflicts: e.payload.conflicts };
    case "secret.updated":
      return { kind: "secret", ...e.payload };
    default:
      return { kind: "none" };
  }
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
