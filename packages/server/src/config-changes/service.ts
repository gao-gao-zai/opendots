// SPDX-License-Identifier: GPL-3.0-or-later
import { randomUUID } from "node:crypto";
import {
  configBatch, CACHE_TTL_MARGIN_MIN, cacheTtlMin, CONFIG_FIELDS, configRuntimeMessage, PATROL_MIN_INTERVAL_MIN, patrolIntervalProblem, WORK_ORDER_OPEN,
  extraRead, extraPatch, extraProblem, isExtraConfigField, EXTRA_CONFIG_FIELDS, displayConfigValue,
  type ExtraConfigField, type ConfigValue, type CommandBody, type ConfigChange, type ConfigField, type ConfigGrant, type ConfigOperation, type ConfigView,
  type Agent, type Delivery, type ManagedAddress, type Settings,
} from "@opendots/contracts";
import { managedBinding, patrolIntervalMs, sha256Hex } from "@opendots/core";
import { ConfigImports } from "./imports.ts";
import { guideAvailable } from "../agent-guide/guide.ts";
import type { CommandBus } from "../bus/command-bus.ts";
import type { Db } from "../db/database.ts";
import { HttpError } from "../http/errors.ts";
import type { Clock, ReadStore, WebSessionStore } from "../types.ts";

type Deps = {
  db: Db;
  store: ReadStore;
  clock: Clock;
  sessions: WebSessionStore;
  bus: Pick<CommandBus, "submitGuarded"> & Partial<Pick<CommandBus, "lastScheduling">>;
  vault: { verifyBotOwner(passphrase: string): Promise<void> };
  open: () => boolean;
  compatible?: () => boolean;
  redactText?: (text: string) => string;
};

type Grant = ConfigGrant & { sessionId: string; owner: string; lastProposal?: string; batchItem?: string };
type Proposal = Omit<ConfigOperation, "status" | "verified" | "digest"> & {
  grantId: string; sessionId: string; deliveryId: string | null; version: number; settingsVersion: number;
  dotConfigVersion?: number;
};
type Row = { proposal: string; decision: "approved" | "rejected" | "conflict" | null };
const conflict = (): never => { throw new HttpError("conflict", "授权或配置版本已失效，请重新授权并预览"); };
const cmdId = (id: string) => "cmd:config:" + id;
const dotOverride = (field: ConfigField) => field === "patrolIntervalMin";
const interval = (field: ConfigField) => dotOverride(field) || field === "patrol.intervalMin";

const queueLabels: Record<NonNullable<Agent["queuedReason"]>, string> = {
  concurrency: "执行并发已满", account_limited: "账号受限", workspace_not_ready: "工作区未就绪",
  write_lock: "等待工作区写锁", spawn_approval: "等待启动批准", cost_cap: "达到花费上限",
  work_order_budget: "达到本单预算上限", platform_paused: "全局暂停", host_environment: "等待电脑环境就绪",
  host_concurrency: "电脑任务并发已满", host_write_lock: "等待电脑写锁", workflow_stage: "受管执行条件或工作流阶段尚未满足",
  machine_unavailable: "机器暂不可用",
};

type GlobalField = Exclude<ConfigField, "patrolIntervalMin" | ExtraConfigField>;
// 每个全局选项只读写一个确定的叶子。绝不从工具参数接收路径、对象或补丁。
const globalFields = {
  "patrol.intervalMin": {
    read: s => s.patrol.intervalMin, patch: n => ({ patrol: { intervalMin: n } }),
  },
  maxConcurrentAgents: {
    read: s => s.maxConcurrentAgents, patch: n => ({ maxConcurrentAgents: n }),
  },
  maxConcurrentHostAgents: {
    read: s => s.maxConcurrentHostAgents, patch: n => ({ maxConcurrentHostAgents: n }),
  },
  "workspace.initTimeoutMin": {
    read: s => s.workspace.initTimeoutMin, patch: n => ({ workspace: { initTimeoutMin: n } }),
  },
  "workspace.checkTimeoutMin": {
    read: s => s.workspace.checkTimeoutMin, patch: n => ({ workspace: { checkTimeoutMin: n } }),
  },
  "info.maxConcurrent": {
    read: s => s.info.maxConcurrent, patch: n => ({ info: { maxConcurrent: n } }),
  },
  "info.maxQueuedPerDot": {
    read: s => s.info.maxQueuedPerDot, patch: n => ({ info: { maxQueuedPerDot: n } }),
  },
  "info.maxModelRequests": {
    read: s => s.info.maxModelRequests, patch: n => ({ info: { maxModelRequests: n } }),
  },
  "info.maxToolCalls": {
    read: s => s.info.maxToolCalls, patch: n => ({ info: { maxToolCalls: n } }),
  },
  "info.maxPages": {
    read: s => s.info.maxPages, patch: n => ({ info: { maxPages: n } }),
  },
  "info.maxCharsRead": {
    read: s => s.info.maxCharsRead, patch: n => ({ info: { maxCharsRead: n } }),
  },
  "info.maxInputTokens": {
    read: s => s.info.maxInputTokens, patch: n => ({ info: { maxInputTokens: n } }),
  },
  "info.resultMaxChars": {
    read: s => s.info.resultMaxChars, patch: n => ({ info: { resultMaxChars: n } }),
  },
} satisfies Record<GlobalField, { read: (s: Settings) => number; patch: (n: number) => Record<string, unknown> }>;

/** 只在当前主控进程维护授权。每条操作绑定来源会话和授权随机编号，重启无权继续旧提议。 */
export class ConfigChanges {
  private readonly deps: Deps;
  private readonly grants = new Map<string, Grant>();
  private readonly local = new Map<string, string>();
  private readonly owners = new WeakMap<Delivery, string>();
  private readonly origins = new WeakMap<Delivery, string[]>();

  readonly imports: ConfigImports;

  constructor(deps: Deps) {
    this.deps = deps;
    this.imports = new ConfigImports(deps, owner => this.session(owner) && this.compatible(),
      (field, value) => {
        if (field === "patrol.intervalMin" && (typeof value !== "number" || !this.compatibleInterval(value))) return conflict();
        const settings = deps.store.settings();
        const snapshot = this.globalChange(field, value, settings);
        return { ...snapshot, version: this.settingsVersion() + ":" + (field === "patrol.intervalMin" ? this.dotConfigVersion() : "") };
      });
  }

  private settingsVersion() {
    return this.deps.db.get<{ v: number }>("SELECT coalesce(max(sequence),0) v FROM events WHERE event_type='settings.updated'")!.v;
  }

  private globalChange(field: Exclude<ConfigField, "patrolIntervalMin">, value: ConfigValue, settings: Settings) {
    if (isExtraConfigField(field)) {
      const issue = extraProblem(field, value, settings);
      if (issue) throw new HttpError("bad_request", "取值无效或与其他设置不兼容，请在主控核对字段和关联限制");
      return { before: extraRead(field, settings), patch: extraPatch(field, value) };
    }
    const before = globalFields[field].read(settings);
    if (typeof value !== "number" || !Number.isFinite(value) ||
        (field.startsWith("workspace.") && [before, value].some(n => !Number.isSafeInteger(n) || n < 1 || n > 1440)))
      throw new HttpError("bad_request", "请核对数值。工作区超时的原值与新值都须为 1–1440 整数分钟。");
    return { before, patch: globalFields[field].patch(value) };
  }

  private readonly patrol = new Map<string, { sequence: number; minutes: number }>();

  /** Only called at the interval comparison, after the patrol eligibility checks. */
  observePatrol(dotId: string, minutes: number, inherited: boolean) {
    const sample = { sequence: this.deps.store.lastSequence(), minutes };
    this.patrol.set(dotId, sample);
    if (inherited) this.patrol.set("", sample);
  }

  private runtimeStatus(p: Proposal, sequence: number): ConfigOperation["runtime"] {
    const check = (actual?: number) => actual === undefined ? "waiting" : actual === p.effectiveAfter ? "matched" : "mismatch";
    if (p.field === "patrolIntervalMin" || p.field === "patrol.intervalMin") {
      const seen = this.patrol.get(p.field === "patrolIntervalMin" ? p.dotId : "");
      if (!seen || seen.sequence < sequence) return "waiting";
      return check(seen.minutes);
    }
    const limits = this.deps.bus.lastScheduling?.(p.field);
    return limits && limits.sequence >= sequence ? check(limits.value) : "waiting";
  }

  /** 仅本地已配对 HTTP 入口可以标记发起者。消息内容、模型参数和外部命令都不能指定。 */
  async fromWeb<T>(commandId: string, owner: string, submit: () => Promise<T>): Promise<T> {
    if (this.local.has(commandId)) return conflict();
    this.local.set(commandId, owner);
    try { return await submit(); } finally { this.local.delete(commandId); }
  }

  /** 在 bus 同步发布投递事件时固定当时可用的授权，排队中的旧消息不自动获得新权限。 */
  bind(dl: Delivery, commandId: string | null) {
    const owner = commandId && this.local.get(commandId);
    if (!owner || !dl.managed || dl.managed.audience) return;
    this.owners.set(dl, owner);
    this.origins.set(dl, this.active().filter(g => g.owner === owner && g.sessionId === dl.managed!.sessionId).map(g => g.id));
  }

  private scope(address: ManagedAddress) {
    const { store } = this.deps;
    const order = store.get("workOrders", address.workOrderId);
    const dot = order && store.get("dots", order.dotId);
    if (!order?.managed || order.managed.paused || order.managed.supersededBy || order.managed.blockedBy ||
        order.managed.originPermits?.length || !WORK_ORDER_OPEN.includes(order.status) || store.platformState("paused") ||
        !dot || dot.role === "chief" || dot.brain.kind !== "api" || !dot.model || dot.rotating || dot.compacting ||
        !["idle", "running"].includes(dot.status) || address.audience) return null;
    const binding = managedBinding(store, dot, address);
    return binding && { dot, binding };
  }

  private session(owner: string) {
    const { open, sessions, clock } = this.deps;
    return open() && Date.parse(sessions.get(owner)?.expiresAt ?? "") > clock.nowMs();
  }

  canReceive(owner: string) { return this.session(owner) && this.compatible(); }

  private compatible() { return (this.deps.compatible ?? guideAvailable)(); }

  private active() {
    for (const [id, g] of this.grants) {
      if (g.expires <= this.deps.clock.nowMs() || !this.session(g.owner) || !this.scope(g)) this.grants.delete(id);
    }
    return [...this.grants.values()];
  }

  private allowed(dl: Delivery) {
    const ids = this.origins.get(dl);
    if (!ids || !dl.managed || dl.managed.audience || !this.compatible()) return [];
    const turn = this.deps.store.get("dotTurns", "managed:" + dl.id);
    if (!turn || turn.endedAt || turn.sessionId !== dl.sessionId || turn.dotId !== dl.dotId) return [];
    return this.active().filter(g => ids.includes(g.id) && g.sessionId === dl.sessionId && g.dotId === dl.dotId);
  }

  // A paired local turn may inspect its own scheduler result without a configuration grant.
  // Never disclose another task's identity, locks, limits or account details.
  canDiagnose(dl: Delivery) {
    const owner = this.owners.get(dl);
    const turn = this.deps.store.get("dotTurns", "managed:" + dl.id);
    const binding = dl.managed && this.scope(dl.managed)?.binding;
    return !!(owner && this.session(owner) && turn && !turn.endedAt && turn.dotId === dl.dotId &&
      turn.sessionId === dl.sessionId && binding?.sessionId === dl.sessionId && binding?.dotId === dl.dotId);
  }

  diagnose(dl: Delivery) {
    if (!this.canDiagnose(dl)) return conflict();
    const order = this.deps.store.get("workOrders", dl.managed!.workOrderId)!;
    const id = order.managed!.agentId;
    const agent = id && this.deps.store.get("agents", id);
    const result = !agent || agent.workOrderId !== order.id || agent.dotId !== dl.dotId ? "本单没有可核对的当前执行器" :
      agent.status !== "queued" ? "本单当前执行器未排队" :
      agent.queuedReason ? "本单正在排队，调度器记录为" + queueLabels[agent.queuedReason] : "本单正在排队，尚无明确的调度原因";
    return result + "。不能据此推断其他瓶颈。未更改配置，未生成提议。";
  }

  fields(dl: Delivery) { return this.allowed(dl).map(g => g.field); }

  /** 以实际配置命令的事件序号检测 ABA。普通对话更新 Dot 运行状态不导致配置提议自失效。 */
  private snapshot(g: Pick<ConfigGrant, "field" | "dotId">) {
    const { db, store } = this.deps;
    const dot = store.get("dots", g.dotId);
    if (!dot?.model) return conflict();
    const settings = store.settings();
    const settingsVersion = this.settingsVersion();
    const version = !dotOverride(g.field) ? settingsVersion : db.get<{ v: number }>(
      `SELECT coalesce(max(e.sequence),0) v FROM events e JOIN command_receipts r ON e.command_id=r.command_id
       WHERE e.stream_id=? AND e.event_type='dot.updated' AND r.command_type='dot.update'`, g.dotId)!.v;
    const value = g.field === "patrolIntervalMin" ? dot.patrolIntervalMin :
      isExtraConfigField(g.field) ? extraRead(g.field, settings) : globalFields[g.field].read(settings);
    const effective = dotOverride(g.field) && value === null ? settings.patrol.intervalMin : value;
    const ttl = cacheTtlMin(dot.model);
    return { version, settingsVersion, value, effective, model: dot.model, interval: settings.patrol.intervalMin,
      min: interval(g.field) ? PATROL_MIN_INTERVAL_MIN : g.field === "info.maxPages" ? 0 : 1,
      max: g.field.startsWith("workspace.") ? 1440 : dotOverride(g.field) && ttl !== null ? ttl - CACHE_TTL_MARGIN_MIN : null };
  }

  /** 全局巡检涉及其他继承者。配置改后改回也要重新预览，不能把对象清单发给本任务。 */
  private dotConfigVersion() {
    return this.deps.db.get<{ v: number }>(
      "SELECT coalesce(max(result_sequence),0) v FROM command_receipts WHERE command_type IN ('dot.create','dot.update','dot.archive')")!.v;
  }

  private compatibleInterval(minutes: number) {
    return this.deps.store.find("dots", {}).every(dot => {
      if (dot.archivedAt || dot.role === "chief" || dot.patrolIntervalMin != null) return true;
      // 同时遵循 settings.update 的 API 模型约束和 dot.update 的 Claude 大脑约束。
      if (dot.model && patrolIntervalProblem(minutes, dot.model)) return false;
      return dot.brain.kind !== "claude" || !patrolIntervalProblem(minutes, { provider: "anthropic" });
    });
  }

  /** 当前授权可核对同一任务会话的旧操作。先核对受众，其他任务和不存在的编号给出相同拒绝。 */
  // Keep a pointer on the live grant only. Re-pairing, re-granting and
  // restarting must never make an older proposal the implicit target.
  followUp(dl: Delivery, field?: ConfigField): string {
    const grants = this.allowed(dl).filter(g => !field || field === g.field);
    if (grants.length !== 1 || !grants[0]?.lastProposal)
      return "当前授权无法唯一确定最近的操作。请在主控的「常规 → AI 方案与回执」按原操作编号核对。未修改配置。";
    const g = grants[0];
    return this.receipt(dl, g.field, g.lastProposal!);
  }

  receipt(dl: Delivery, field: ConfigField, id: string): string {
    const g = this.allowed(dl).find(g => g.field === field);
    if (!g) return conflict();
    const row = this.get(id);
    const p = JSON.parse(row.proposal) as Proposal;
    if (p.id !== id || p.sessionId !== g.sessionId || p.workOrderId !== g.workOrderId || p.revision !== g.revision ||
        p.dotId !== g.dotId || p.field !== g.field) return conflict();
    const op = this.describe(row);
    const state = { pending: "尚未批准", expired: "提议已过期", rejected: "已拒绝", conflict: "授权或配置版本失效", saved: "已保存" };
    const actual = this.snapshot(g);
    const label = (value: ConfigValue, effective: ConfigValue) => dotOverride(field) && value === null ?
      "继承全局值 " + effective : displayConfigValue(field, value);
    const check = op.status !== "saved" ? "未应用这项提议" :
      !op.verified ? "当前配置或版本与写后记录不一致" :
      "当前配置与写后版本一致，" + configRuntimeMessage(op);
    const follow = op.status === "pending" ? "请本人核对差异，批准或拒绝。"
      : op.status === "saved" && op.verified ? "需要恢复时在主控生成恢复提议，再单独批准；同字段授权和版本必须仍然有效。"
      : "先核对当前值和原操作，不能沿用过期差异或覆盖后续修改。";
    return "操作 " + id + " · " + field + " · " + state[op.status] + "。提议值 " + label(op.after, op.effectiveAfter) +
      "，当前读回 " + label(actual.value, actual.effective) + "。" + check + "。" + follow;
  }

  /** Only the original local text can specify fields. The batch is a preview, never a write grant. */
  previewBatch(dl: Delivery): string {
    const changes = configBatch(dl.text);
    if (!changes?.length) return "请逐项写明 2 至 4 个不同的字段和目标值。未生成提议。";
    const grants = this.allowed(dl);
    if (!changes.every(({ field }) => grants.some(g => g.field === field)))
      return "请在主控为本单逐项授权全部字段后重新预览。未生成提议。";
    // Do not advance in-memory receipt pointers until the entire preview commits.
    const prepared: [Grant, string][] = [];
    try {
      const lines = this.deps.db.tx(() => changes.map(({ field, value }) => {
        const g = grants.find(g => g.field === field)!;
        const s = this.snapshot(g);
        const label = CONFIG_FIELDS[field].label;
        if (s.value === value || (s.value === null && value === s.effective))
          return label + " 已为该值，不生成提议。";
        const p = this.propose(g, value, dl.id, null, false);
        prepared.push([g, p.id]);
        return label + " · " + displayConfigValue(field, p.effectiveBefore) + " → " + displayConfigValue(field, p.effectiveAfter) +
          " · 提议 " + p.id + "。" + CONFIG_FIELDS[field].impact;
      }));
      for (const [g, id] of prepared) g.lastProposal = g.batchItem = id;
      return [...lines, "尚未更改配置。可在主控逐项批准或拒绝，版本变化后须重新预览剩余项。"].join("\n");
    } catch (e) {
      if (!(e instanceof HttpError)) throw e;
      return "未生成任何提议。请核对各项取值和授权。" + e.message;
    }
  }

  tool(dl: Delivery, field: ConfigField, after?: ConfigValue): string {
    const g = this.allowed(dl).find(g => g.field === field);
    if (!g) return conflict();
    const s = this.snapshot(g);
    if (after === undefined) {
      if (isExtraConfigField(field)) return field + " 保存值 " + displayConfigValue(field, s.value) + "，来源为全局设置。" +
        EXTRA_CONFIG_FIELDS[field].hint + "。配置版本 " + s.version + "。未更改配置。" + CONFIG_FIELDS[field].impact;
      const source = !dotOverride(field) ? "全局设置" : s.value === null ? "继承全局 patrol.intervalMin" : "当前专业 Dot 覆盖";
      return field + " 生效值 " + s.effective + "，来源为" + source + "。最小值 " + s.min +
        (s.max === null ? "" : "，最大值 " + s.max) + "。仅提议整数" + CONFIG_FIELDS[field].unit +
        (field === "patrol.intervalMin" ? "，还需满足沿用默认值的模型缓存约束" : "") +
        "。配置版本 " + s.version + "，全局版本 " + s.settingsVersion + "。未更改配置。" + CONFIG_FIELDS[field].impact;
    }
    if (after === s.value || (s.value === null && after === s.effective)) return "已为该值，没有差异，未生成提议。";
    const p = this.propose(g, after, dl.id, null);
    return "已生成提议 " + p.id + "，" + field + (isExtraConfigField(field) ? " 保存值 " : " 生效值 ") +
      displayConfigValue(field, p.effectiveBefore) + " → " + displayConfigValue(field, p.effectiveAfter) +
      "。" + CONFIG_FIELDS[field].impact + "尚未更改配置，请在主控的本单对话展开「授权与回执」，核对并单独批准。";
  }

  private propose(g: Grant, after: ConfigValue, deliveryId: string | null, restoreOf: string | null, remember = true) {
    const s = this.snapshot(g);
    if (!this.compatible() || after === s.value) return conflict();
    if (isExtraConfigField(g.field)) {
      this.globalChange(g.field, after, this.deps.store.settings());
    } else {
      if (after === null ? !dotOverride(g.field) :
        typeof after !== "number" || (!Number.isSafeInteger(after) && !(restoreOf && interval(g.field) && Number.isFinite(after))) ||
          after < s.min) return conflict();
      if (g.field !== "patrolIntervalMin") this.globalChange(g.field, after, this.deps.store.settings());
    }
    const effectiveAfter = dotOverride(g.field) && after === null ? s.interval : after;
    if (dotOverride(g.field)) {
      if (typeof effectiveAfter !== "number") return conflict();
      const problem = patrolIntervalProblem(effectiveAfter, s.model);
      if (problem) throw new HttpError("bad_request", problem);
    } else if (g.field === "patrol.intervalMin" && (typeof effectiveAfter !== "number" || !this.compatibleInterval(effectiveAfter))) {
      throw new HttpError("bad_request", "默认巡检间隔不符合缓存约束，请在主控检查沿用默认值的专业 Dot。");
    }
    const p: Proposal = {
      id: randomUUID(), grantId: g.id, sessionId: g.sessionId, dotId: g.dotId, workOrderId: g.workOrderId, revision: g.revision,
      field: g.field, before: s.value, after, effectiveBefore: s.effective, effectiveAfter, version: s.version,
      settingsVersion: s.settingsVersion, deliveryId, restoreOf, expires: Math.min(g.expires, this.deps.clock.nowMs() + 180_000),
      ...(g.field === "patrol.intervalMin" ? { dotConfigVersion: this.dotConfigVersion() } : {}),
    };
    this.deps.db.run("INSERT INTO config_changes (id,proposal) VALUES (?,?)", p.id, JSON.stringify(p));
    if (remember) g.lastProposal = p.id;
    return p;
  }

  private get(id: string) {
    const row = this.deps.db.get<Row>("SELECT proposal,decision FROM config_changes WHERE id=?", id);
    if (!row) return conflict();
    return row;
  }

  private describe(row: Row, owner?: string): ConfigOperation {
    const p = JSON.parse(row.proposal) as Proposal;
    const { id, workOrderId, revision, dotId, field, before, after, effectiveBefore, effectiveAfter, expires, restoreOf } = p;
    const result: ConfigOperation = {
      id, digest: sha256Hex(row.proposal), workOrderId, revision, dotId, field, before, after, effectiveBefore,
      effectiveAfter, expires, restoreOf, verified: false, status: "conflict",
    };
    if (row.decision === "approved") {
      const receipt = this.deps.db.get<{ status: string }>("SELECT status FROM command_receipts WHERE command_id=?", cmdId(p.id));
      if (receipt?.status === "accepted") {
        result.status = "saved";
        const dot = this.deps.store.get("dots", dotId);
        if (dot?.model) {
          const s = this.snapshot(p);
          const effective = dotOverride(field) ? patrolIntervalMs(dot, s.interval) / 60_000 : s.value;
          result.verified = s.value === after && effective === effectiveAfter && this.writtenVersion(p) === s.version;
          if (result.verified && !isExtraConfigField(field)) result.runtime = this.runtimeStatus(p, dotOverride(field) && after === null
            ? Math.max(s.version, s.settingsVersion) : s.version);
        }
      }
    } else if (row.decision) result.status = row.decision;
    else if (expires <= this.deps.clock.nowMs()) result.status = "expired";
    else if (this.grants.has(p.grantId) && this.compatible()) {
      const s = this.snapshot(p);
      if (s.version === p.version && s.settingsVersion === p.settingsVersion && s.value === p.before &&
          s.effective === p.effectiveBefore &&
          (field !== "patrol.intervalMin" ||
           (p.dotConfigVersion === this.dotConfigVersion() && typeof effectiveAfter === "number" && this.compatibleInterval(effectiveAfter)))) result.status = "pending";
    }
    const grant = this.grants.get(p.grantId);
    if (owner && result.status === "conflict" && !row.decision && !restoreOf && p.deliveryId &&
        grant?.owner === owner && grant.batchItem === id && grant.lastProposal === id &&
        grant.sessionId === p.sessionId && grant.revision === revision && grant.field === field &&
        grant.workOrderId === workOrderId && grant.dotId === dotId && this.compatible()) {
      const actual = this.snapshot(grant);
      if (actual.value !== after && !(actual.value === null && actual.effective === after))
        result.canRepreview = true;
    }
    return result;
  }

  private writtenVersion(p: Proposal) {
    return this.deps.db.get<{ sequence: number }>(
      "SELECT sequence FROM events WHERE command_id=? AND event_type=? ORDER BY sequence DESC LIMIT 1",
      cmdId(p.id), dotOverride(p.field) ? "dot.updated" : "settings.updated")?.sequence;
  }

  operation(id: string, owner?: string): ConfigOperation {
    this.active();
    return this.describe(this.get(id), owner);
  }

  view(owner?: string): ConfigView {
    const grants = this.active().map(({ id, workOrderId, revision, dotId, field, expires }) => ({ id, workOrderId, revision, dotId, field, expires }));
    const operations = this.deps.db.all<Row>("SELECT proposal,decision FROM config_changes ORDER BY rowid DESC LIMIT 100").map(r => this.describe(r, owner));
    return { grants, operations, compatible: this.compatible() };
  }

  async change(input: ConfigChange, owner: string, connected: () => boolean) {
    const { db, clock, vault, bus } = this.deps;
    const valid = () => connected() && this.session(owner);
    if (!valid()) return conflict();
    const active = this.active();
    if (input.action === "grant") {
      const scope = this.scope(input);
      if (!scope || !this.compatible()) throw new HttpError("forbidden", "需要可用手册和可对话的受管任务单，限 API 专业 Dot");
      for (const g of active) if (g.workOrderId === input.workOrderId && g.field === input.field) this.grants.delete(g.id);
      const id = randomUUID();
      this.grants.set(id, { id, owner, workOrderId: input.workOrderId, revision: input.revision, field: input.field,
        dotId: scope.dot.id, sessionId: scope.binding.sessionId, expires: clock.nowMs() + 900_000 });
      return;
    }
    if (input.action === "revoke") { this.grants.delete(input.id); return; }
    const row = this.get(input.id);
    const p = JSON.parse(row.proposal) as Proposal;
    if (input.action === "reject") {
      if (!db.run("UPDATE config_changes SET decision='rejected',decided_at=? WHERE id=? AND decision IS NULL", clock.nowMs(), p.id).changes) return conflict();
      return;
    }
    if (input.action === "repreview") {
      // The client may only identify the original difference. The field and
      // requested value come from that record and require a new approval.
      const grant = this.grants.get(p.grantId);
      const op = this.describe(row, owner);
      if (!grant || !op.canRepreview || input.digest !== op.digest) return conflict();
      const replacement = db.tx(() => {
        if (!db.run("UPDATE config_changes SET decision='conflict',decided_at=? WHERE id=? AND decision IS NULL",
          clock.nowMs(), p.id).changes) return conflict();
        return this.propose(grant, p.after, p.deliveryId, null, false);
      });
      grant.lastProposal = grant.batchItem = replacement.id;
      return;
    }
    if (input.action === "restore") {
      const g = active.find(g => g.owner === owner && g.sessionId === p.sessionId && g.field === p.field &&
        g.workOrderId === p.workOrderId && g.revision === p.revision && g.dotId === p.dotId);
      if (!g || this.describe(row).status !== "saved") return conflict();
      const s = this.snapshot(g);
      if (this.writtenVersion(p) !== s.version || s.value !== p.after) return conflict();
      this.propose(g, p.before, null, p.id);
      return;
    }
    const mayApply = () => {
      if (!valid() || !this.active().some(g => g.id === p.grantId && g.owner === owner)) return false;
      const op = this.describe(this.get(p.id));
      return op.status === "pending" && op.digest === input.digest;
    };
    if (!mayApply()) return conflict();
    let body: CommandBody;
    if (p.field === "patrolIntervalMin") {
      if (p.after !== null && typeof p.after !== "number") return conflict();
      body = { type: "dot.update", payload: { dotId: p.dotId, patrolIntervalMin: p.after } };
    } else {
      if (!input.passphrase) throw new HttpError("forbidden", "全局变更需要本次密钥库口令验证");
      await vault.verifyBotOwner(input.passphrase);
      body = { type: "settings.update", payload: { patch: this.globalChange(p.field, p.after, this.deps.store.settings()).patch } };
    }
    // guard 与领域决定、事件、投影和回执在同一 BEGIN IMMEDIATE 内执行。失败回滚不留下已消费的授权。
    const outcome = await bus.submitGuarded({ actor: "user", commandId: cmdId(p.id), issuedAt: clock.now(), body }, () =>
      mayApply() && !this.deps.store.receipt(cmdId(p.id)) &&
      db.run("UPDATE config_changes SET decision='approved',decided_at=? WHERE id=? AND decision IS NULL", clock.nowMs(), p.id).changes === 1);
    if (outcome.status !== "accepted" || outcome.duplicate) return conflict();
  }
}
