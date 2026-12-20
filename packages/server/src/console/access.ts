// SPDX-License-Identifier: GPL-3.0-or-later
import { dependenciesReady, managedBinding, remoteTarget, unresolvedCost, workOrderCost } from "@opendots/core";
import { randomBytes, randomUUID } from "node:crypto";
import { z } from "zod";
import { WORK_ORDER_TERMINAL, type CommandBody, type ConsoleAdmin, type ConsoleAudit, type ConsoleInfo,
  type ConsolePermission, type Delivery, type GoalScope, type Request, type WorkOrder } from "@opendots/contracts";
import type { Proposal } from "../http/goal-preview.ts";
import { remoteRuntimeVersion } from "../http/runtimes.ts";
import type { Clock, ReadStore } from "../types.ts";
import type { Db } from "../db/database.ts";
import type { VaultManager } from "../secrets/manager.ts";
import type { CommandBus } from "../bus/command-bus.ts";
import { noSecrets, remoteQuestion, sensitiveAnswer } from "../messaging/render.ts";
import { remoteCancellation } from "../managed-context/cancel.ts";
import { HttpError } from "../http/errors.ts";
import { unconfirmedOnMachine } from "../remote/workspace-machine.ts";
import { fingerprint, inScope, resources, type Target } from "./resources.ts";

export interface ConsoleDeps {
  db: Db; store: ReadStore; clock: Clock; vault: VaultManager; bus: CommandBus;
  redact(text: string): string;
  open(): boolean;
  plan?: (prompt: string, command: string, scope: GoalScope, signal: AbortSignal,
    authorized: () => boolean, chief: string) => Promise<Proposal>;
}

const uid = z.string().min(1).max(256);
const body = z.string().trim().min(1).max(4000);
const criteria = z.array(z.string().trim().min(1).max(600)).min(1).max(12);
const address = { id: uid, revision: z.int().positive() };
export const Thread = z.strictObject({ ...address, target: uid });
export const Intent = z.discriminatedUnion("op", [
  Thread.extend({ op: z.literal("ask"), text: body.max(1500) }),
  z.strictObject({ op: z.literal("plan"), target: uid, prompt: body }),
  z.strictObject({ op: z.literal("register"), proposal: z.uuid(), target: uid,
    assignments: z.array(z.strictObject({ target: uid, budget: z.number().min(.01) })).min(2).max(16) }),
  z.strictObject({ op: z.literal("respond"), ...address, request: uid, ticket: uid,
    choice: z.enum(["approve", "reject", "answer"]), text: body.max(1500).optional() }),
  z.strictObject({ op: z.literal("create"), target: uid, title: body.max(140), description: body, criteria, budget: z.number().min(.01) }),
  z.strictObject({ op: z.enum(["pause", "resume", "cancel"]), ...address }),
  z.strictObject({ op: z.literal("accept"), target: uid, ...address }),
  z.strictObject({ op: z.literal("revise"), ...address, description: body, criteria }),
  z.strictObject({ op: z.literal("request"), ...address, runtime: uid, reserveUsd: z.number().positive().max(10000).optional() }),
]);
type Intent = z.infer<typeof Intent>;
const random = () => randomBytes(32).toString("base64url");
function deny(message = "操作未获授权或目标已变更"): never { throw new HttpError("forbidden", message); }
type Pending = { id: string; label: string; expires: number; check: string; hash: string; device?: Device };
type Device = {
  id: string; label: string; expires: number; last: number; targets: string[];
  permissions: ConsolePermission[]; maxUsd: number;
  controller: AbortController; chief?: string;
};
type Approval = {
  id: string; expires: number; summary: string; device: Device; command: string;
  body: CommandBody; valid(): boolean; target: Target; action: Extract<Intent, { op: "request" }>;
};
type Draft = {
  target: string; title: string; questions: string[];
  items: Pick<Proposal["items"][number], "title" | "description" | "criteria" | "dependsOn">[];
};
type Result = { state: "accepted" | "pending" | "planning" | "rejected" | "unknown"; order?: string; draft?: Draft };
const anonymous = { id: "-", label: "未配对" };

export class Access {
  private deps: ConsoleDeps;
  private label: string;
  private active = true;
  private instance = randomUUID();
  private invite?: { hash: string; expires: number };
  private waiting = new Map<string, Pending>();
  private devices = new Map<string, Device>();
  private approvals = new Map<string, Approval>();
  private ticketKey = random();
  private content = new AbortController();
  private receipts = new Map<string, { digest: string; result: Result; dispatch?: string; inbox?: boolean; question?: string }>();
  private drafts = new Map<string, { command: string; expires: number; draft: Draft; used?: boolean }>();
  constructor(deps: ConsoleDeps, label: string) {
    this.deps = deps;
    this.label = label;
    deps.db.exec(`CREATE TABLE IF NOT EXISTS console_audit (
      seq INTEGER PRIMARY KEY, instance TEXT NOT NULL, device TEXT NOT NULL, label TEXT NOT NULL,
      operation TEXT NOT NULL, at INTEGER NOT NULL, target TEXT NOT NULL, outcome TEXT NOT NULL,
      command TEXT NOT NULL, machine TEXT NOT NULL, revision INTEGER)`);
  }
  private audit(d: { id: string; label: string }, action: string, outcome: string, command = "", target = "", machine = "", revision?: number) {
    if (!this.deps.open()) return;
    this.deps.db.run("INSERT INTO console_audit(instance,device,label,operation,at,target,outcome,command,machine,revision) VALUES(?,?,?,?,?,?,?,?,?,?)",
      this.instance, d.id, this.deps.redact(d.label), action, Date.now(), target, outcome, command, machine, revision ?? null);
  }
  recent(): ConsoleAudit[] {
    return this.deps.db.all<ConsoleAudit>("SELECT device,label,operation,at,target,outcome,command,machine,revision FROM console_audit ORDER BY seq DESC LIMIT 40");
  }
  private clean() {
    const now = Date.now();
    for (const [key, p] of this.waiting) if (p.expires <= now) this.waiting.delete(key);
    for (const [key, d] of this.devices) if (d.expires <= now) {
      this.devices.delete(key);
      d.controller.abort();
      this.drafts.delete(d.id);
    }
    for (const [key, p] of this.drafts) if (p.expires <= now) this.drafts.delete(key);
    for (const [key, a] of this.approvals) if (!a.valid()) {
      this.approvals.delete(key);
      this.finish(a.command, { state: "rejected" });
      this.audit(a.device, "request", "验证过期或权限变更", a.command);
    }
  }
  /** 未启动的派发必须再次确认原设备和可操作的 Dot。关闭或重启即作废。 */
  permitCurrent(commandId: string, dotId: string): boolean {
    const match = /^cmd:console:([a-f0-9-]{36}):([a-f0-9-]{36})$/.exec(commandId);
    if (!match || !this.live()) return false;
    const device = [...this.devices.values()].find(d => d.id === match[1]);
    const permit = this.receipts.get(commandId);
    const target = permit?.dispatch;
    return !!device && !!target && this.live(device) && device.permissions.includes(permit?.inbox ? "inbox" : "request") &&
      this.targets(device).some(t => t.id === target && t.dotId === dotId && t.scope.kind !== "materials");
  }
  private targets(d?: Device) {
    const list = resources(this.deps.store, this.deps.clock.now());
    return d ? list.filter(t => d.targets.includes(t.id)) : list;
  }
  info(origin: string | null): ConsoleInfo {
    this.clean();
    return {
      origin, candidates: [...this.waiting.values()].filter(p => !p.device)
        .map(({ id, label, check, expires }) => ({ id, label, check, expires })),
      devices: [...this.devices.values(), ...[...this.waiting.values()].flatMap(p => p.device ? [p.device] : [])].map(({ id, label, permissions, targets, expires, last }) =>
        ({ id, label, permissions, targets, expires, last })),
      targets: origin ? this.targets().map(({ id, label }) => ({ id, label })) : [],
      approvals: [...this.approvals.values()].map(({ id, summary, expires }) => ({ id, summary, expires })),
      recent: this.recent(),
    };
  }
  // 设备授权与幂等回执继续有效，含原文的草案、审批及尚在生成的提案全部作废。
  invalidateContent() {
    this.ticketKey = random();
    this.content.abort();
    this.content = new AbortController();
    this.drafts.clear();
    this.clean();
  }
  close() {
    this.active = false;
    this.invite = undefined;
    for (const d of this.devices.values()) {
      d.controller.abort();
      this.audit(d, "stop", "入口已关闭");
    }
    this.drafts.clear();
    this.waiting.clear();
    this.devices.clear();
    this.approvals.clear();
    this.receipts.clear();
  }
  private live(d?: Device) {
    return this.active && this.deps.open() && (!d || d.expires > Date.now() && [...this.devices.values()].includes(d));
  }
  issue() {
    this.clean();
    if (!this.live() || this.waiting.size + this.devices.size >= 32) deny();
    const token = randomBytes(16).toString("hex");
    this.invite = { hash: fingerprint(token), expires: Date.now() + 180_000 };
    return token;
  }
  join(token: string, label: string) {
    if (!this.live() || !this.invite || this.invite.expires <= Date.now() || this.invite.hash !== fingerprint(token)) {
      this.audit(anonymous, "join", "邀请无效");
      deny("邀请无效或已过期");
    }
    this.invite = undefined;
    const secret = random();
    const id = randomUUID();
    const check = randomBytes(5).toString("hex");
    const hash = fingerprint(secret);
    this.waiting.set(hash, { hash, id, check, label, expires: Date.now() + 180_000 });
    this.audit({ id, label }, "join", "待确认");
    return { secret, check };
  }
  approve(input: Extract<ConsoleAdmin, { action: "approve" }>) {
    this.clean();
    const candidate = [...this.waiting.values()].find(p => p.id === input.id && p.check === input.check);
    const targets = this.targets();
    if (!this.live() || !candidate || candidate.device || input.targets.some(id => !targets.some(t => t.id === id))) deny();
    const chief = input.permissions.includes("plan") ? this.chief() : undefined;
    if (input.permissions.includes("plan") && !chief) deny("请先配置使用 API 模型的总 Dot，或取消提案权限");
    candidate.device = { id: candidate.id, label: candidate.label, last: Date.now(), expires: Date.now() + input.hours * 3600000,
      controller: new AbortController(), chief: chief?.key,
      targets: input.targets, permissions: input.permissions, maxUsd: input.maxUsd };
    this.audit(candidate, "approve", "主控确认 · " + (input.permissions.join(",") || "只读"), "", input.targets.join(","));
  }
  claim(secret: string) {
    this.clean();
    const key = fingerprint(secret);
    const p = this.waiting.get(key);
    if (!this.live() || !p) deny("设备申请已失效");
    if (!p.device) return null;
    this.waiting.delete(key);
    const token = random();
    this.devices.set(fingerprint(token), p.device);
    this.audit(p.device, "claim", "已配对");
    return token;
  }
  revoke(id: string) {
    for (const [k, d] of this.devices) if (d.id === id) {
      this.devices.delete(k);
      d.controller.abort();
      this.drafts.delete(id);
      this.audit(d, "revoke", "已撤销");
    }
    for (const [k, p] of this.waiting) if (p.id === id) { this.waiting.delete(k); this.audit(p, "reject", "已拒绝"); }
    this.clean();
  }
  authenticate(token: string) {
    const d = this.devices.get(fingerprint(token));
    if (!d || !this.live(d)) throw new HttpError("unauthorized", "请重新配对");
    d.last = Date.now();
    return d;
  }
  private chief() {
    const dot = this.deps.store.find("dots", { role: "chief" }).find(t => !t.archivedAt);
    if (!this.deps.plan || dot?.brain.kind !== "api" || !dot.model) return;
    return { id: dot.id, key: fingerprint([dot.id, dot.contextGeneration, dot.model]) };
  }
  private audience(t: Target) {
    // 共享仅限本次入口内明确授权同一目标问答的设备。工单和修订由 managedBinding 继续隔离。
    return "console:" + fingerprint([this.instance, t.id]);
  }
  private conversation(d: Device, input: z.infer<typeof Thread>) {
    if (!this.live(d) || !d.permissions.includes("ask")) deny();
    const { store } = this.deps;
    const order = store.get("workOrders", input.id);
    if (!order?.managed || order.managed.revision !== input.revision) deny();
    const t = inScope(store, this.targets(d), order);
    if (!t || t.id !== input.target) deny();
    const dot = store.get("dots", t.dotId);
    const binding = dot && managedBinding(store, dot, {
      workOrderId: order.id, revision: input.revision, audience: this.audience(t),
    });
    if (!binding) deny();
    return binding;
  }
  /** 除共享的会话身份外，每轮在调用模型和写回复时还须复核原始设备。 */
  questionSignal(command: string, dl: Delivery): AbortSignal | undefined {
    const target = this.receipts.get(command)?.question;
    const d = [...this.devices.values()].find(device => command.startsWith("cmd:console:" + device.id + ":"));
    if (!target || !d || !dl.managed) return;
    try {
      const b = this.conversation(d, { id: dl.managed.workOrderId, revision: dl.managed.revision, target });
      if (dl.dotId === b.dotId && dl.sessionId === b.sessionId && dl.managed.audience === b.audience) return d.controller.signal;
    } catch { return; }
  }
  thread(d: Device, input: z.infer<typeof Thread>) {
    const b = this.conversation(d, input);
    const { store, redact } = this.deps;
    const rows = store.find("deliveries", { dotId: b.dotId, sessionId: b.sessionId, status: "delivered" },
      { orderBy: "createdAt", desc: true, limit: 40 }).reverse();
    const messages = rows.flatMap(row => {
      if (row.managed?.audience !== b.audience || row.managed?.sessionId !== b.sessionId) return [];
      const user = row.source === "user" && row.kind === "user_message";
      if (!user && !(row.kind === "platform_notice" && row.source === "platform" && row.attrs.reply_to)) return [];
      const question = user ? row.id : row.attrs.reply_to;
      if (typeof question !== "string") return [];
      return [{ user, question: fingerprint([b.sessionId, question]), text: redact(row.text).slice(0, 8000), at: row.createdAt }];
    });
    return { messages };
  }
  private execution(w: WorkOrder, t: Target) {
    const { store } = this.deps;
    const m = w.managed!;
    const agent = m.agentId ? store.get("agents", m.agentId) : null;
    const current = agent && agent.workOrderId === w.id && agent.dotId === w.dotId ? agent : null;
    const turns = store.find("agentTurns", { workOrderId: w.id });
    const needsCheck = !!m.changedHead || !!current?.stopping?.timedOut ||
      (!!m.agentId && (!current || (current.machineId ?? "local") !== t.machine)) ||
      turns.some(turn => turn.agentId === current?.id && (turn.finishLost || turn.recoveryCheckpointEffectId)) ||
      (!!current && store.find("processes", { agentId: current.id }).some(p => p.abandoned ||
        (p.status === "running" && !!p.machineId && unconfirmedOnMachine(store.get("machines", p.machineId), p))));
    return { agent: current?.status ?? null, needsCheck, costPending: turns.some(unresolvedCost) };
  }
  // Never project request.data, runtime parameters or the raw executor brief.
  private pending(d: Device, targets: Target[], r: Request, expires = (Math.floor(Date.now() / 60_000) + 3) * 60_000) {
    const { store, redact } = this.deps;
    if (!Number.isSafeInteger(expires) || expires <= Date.now() || !d.permissions.includes("inbox") || r.status !== "pending" || !r.dotId ||
        r.responseCapability === "not_resumable") return;
    const a = r.agentId ? store.get("agents", r.agentId) : null;
    const data = r.data as { workOrderId?: unknown; noSandboxRisk?: unknown } | null;
    if (!a?.workOrderId || a.dotId !== r.dotId || data?.workOrderId != null && data.workOrderId !== a.workOrderId) return;
    const id = a.workOrderId;
    const w = store.get("workOrders", id);
    const m = w?.managed;
    if (!w || !m || w.dotId !== r.dotId || w.status !== "working" || m.paused || m.blockedBy ||
        !dependenciesReady(store, m) || !w.budget.costUsd || w.budget.costUsd > d.maxUsd ||
        w.budget.reached || workOrderCost(store, id) >= w.budget.costUsd || m.agentId !== a.id) return;
    const t = inScope(store, targets, w);
    if (!t?.ready) return;
    let summary: string;
    if (r.kind === "spawn_approval") {
      if (w.plan.length || r.responseCapability !== "platform" || a.spawnApprovalRequestId !== r.id ||
          a.status !== "queued" || a.executionKind !== "workspace" || a.preset !== "read_only" ||
          (a.levelRequested ?? a.preset) !== "read_only" || a.network || a.effectiveNetwork ||
          a.brief !== w.description + "\n\n验收要求\n" + w.acceptanceCriteria ||
          a.allowSharedWrite || a.machineId || t.scope.kind !== "project" || !a.workspaceId ||
          a.workspaceId !== t.scope.workspaceId || data?.noSandboxRisk || w.budget.costUsd > 1 ||
          m.strictBudget || m.inputs?.length || !t.runtimes.some(rt => rt.id === a.runtimeId)) return;
      const status = this.execution(w, t);
      if (status.needsCheck || status.costPending) return;
      summary = ["本机项目 · 只读 · 执行器断网", a.id, a.runtimeId, w.description,
        "验收 · " + m.criteria.map(c => c.title).join("；")].join("\n");
    } else if (remoteQuestion(store, a, r)) {
      summary = r.body;
    } else return;
    if (!summary || summary.length > 4000 || [summary, w.title, t.label].some(v => noSecrets.test(v) || redact(v) !== v)) return;
    const stamp = fingerprint([this.ticketKey, expires, d.id, t.id, t.label, w, r, a, store.get("dots", w.dotId)?.status,
      remoteRuntimeVersion(this.deps, a.runtimeId)]);
    return { id, revision: m.revision, request: r.id, ticket: expires + "." + stamp, target: t.id,
      title: w.title, budget: w.budget.costUsd, summary, approval: r.kind === "spawn_approval" };
  }
  snapshot(d: Device) {
    if (!this.live(d)) deny();
    this.clean();
    const { store, redact } = this.deps;
    const targets = this.targets(d);
    const orders = store.find("workOrders", {}, { orderBy: "updatedAt", desc: true }).flatMap(w => {
      if (!w.managed) return [];
      const t = inScope(store, targets, w);
      if (!t) return [];
      const m = w.managed;
      const source = this.deps.db.get<{ label: string; device: string }>(
        "SELECT label,device FROM console_audit WHERE operation='create' AND target=? AND outcome='accepted' ORDER BY seq DESC LIMIT 1", w.id);
      const dot = store.get("dots", w.dotId);
      return [{
        id: w.id, title: redact(w.title), target: t.id, revision: m.revision, status: w.status, paused: m.paused,
        onController: w.plan.length > 0 || w.executionPolicy.strategy === "workflow",
        closed: WORK_ORDER_TERMINAL.includes(w.status), spent: workOrderCost(store, w.id), budget: w.budget.costUsd,
        source: source ? redact(source.label) + " · " + source.device.slice(0, 8) : "主控或其他入口",
        canAsk: d.permissions.includes("ask") && dot?.brain.kind === "api" && !!dot.model,
        ...this.execution(w, t),
        accepted: !!m.accepted, blocked: !!m.blockedBy,
        ready: !m.blockedBy && dependenciesReady(store, m), reserve: m.goalBudgetUsd !== undefined, strict: !!m.strictBudget,
        criteria: m.criteria.map(c => ({ id: c.id, title: redact(c.title), status: c.status,
          evidence: c.evidenceClearedAt ? "证据已清除，当前无法复核" : c.evidence && redact(c.evidence).slice(0, 500),
          source: c.source, reviewedAt: c.reviewedAt, commit: c.checkpointCommit, tree: c.checkTree, check: c.checkRunId })),
      }];
    });
    return {
      label: this.label, instance: this.instance, device: d.label, deviceId: d.id, at: Date.now(), expires: d.expires, maxUsd: d.maxUsd,
      inbox: d.permissions.includes("inbox") ? store.find("requests", { status: "pending" }).flatMap(r => {
        const item = this.pending(d, targets, r);
        return item ? [item] : [];
      }) : [],
      canPlan: !!d.chief && d.chief === this.chief()?.key,
      permissions: d.permissions, orders, targets: targets.map(t => ({ id: t.id, label: redact(t.label), ready: t.ready,
        runtimes: d.permissions.includes("request") ? t.runtimes.map(r => ({ id: r.id, name: redact(r.name) })) : [] })),
    };
  }
  private prepare(d: Device, action: Exclude<Intent, { op: "plan" }>) {
    if (!this.live(d)) deny();
    const targets = this.targets(d);
    let body: CommandBody;
    let target: Target;
    let order: WorkOrder | null = null;
    if (action.op === "register") {
      const plan = this.drafts.get(d.id);
      if (!plan || plan.command !== "cmd:console:" + d.id + ":" + action.proposal || plan.expires <= Date.now() ||
          !d.permissions.includes("create") || !d.permissions.includes("plan") || !d.chief || d.chief !== this.chief()?.key ||
          plan.draft.questions.length || plan.draft.items.length !== action.assignments.length ||
          plan.draft.target !== action.target) deny("提案已失效或仍有待确认问题");
      const original = targets.find(t => t.id === action.target);
      if (!original?.ready) deny();
      target = original;
      const items = plan.draft.items.map((item, i) => {
        const assignment = action.assignments[i]!;
        const t = targets.find(t => t.id === assignment.target);
        if (!t?.ready || assignment.budget > d.maxUsd) deny();
        const expectedRemoteTarget = remoteTarget(this.deps.store, t.scope);
        if (expectedRemoteTarget === null) deny();
        return { ...item, scope: t.scope, dotId: t.dotId, expectedRemoteTarget, budgetUsd: assignment.budget };
      });
      body = { type: "goal.create", payload: { title: plan.draft.title, items } };
    } else if (action.op === "create") {
      const t = targets.find(t => t.id === action.target);
      if (!t?.ready || !d.permissions.includes("create") || action.budget > d.maxUsd) deny();
      target = t;
      const { title, description, criteria, budget } = action;
      body = { type: "goal.create", payload: { title, items: [
        { dotId: t.dotId, title, description, criteria, budgetUsd: budget, scope: t.scope },
      ] } };
    } else {
      order = this.deps.store.get("workOrders", action.id);
      if (!order?.managed || order.managed.revision !== action.revision || WORK_ORDER_TERMINAL.includes(order.status)) deny();
      const t = inScope(this.deps.store, targets, order);
      if (!t) deny();
      target = t;
      const address = { workOrderId: order.id, revision: action.revision };
      if (action.op === "respond") {
        const r = this.deps.store.get("requests", action.request);
        const card = r && this.pending(d, targets, r, Number(action.ticket.split(".")[0]));
        if (!card || card.id !== order.id || card.ticket !== action.ticket ||
            (card.approval ? action.choice === "answer" || action.text !== undefined :
              action.choice !== "answer" || !action.text || this.deps.redact(action.text) !== action.text ||
              sensitiveAnswer(action.text))) deny();
        body = { type: "request.respond", payload: { requestId: action.request, by: "user",
          optionId: action.choice === "answer" ? null : action.choice, text: action.text ?? null } };
        return { body, order, target, stamp: card.ticket };
      }
      const permission = action.op === "request" || action.op === "revise" || action.op === "accept" || action.op === "ask" ? action.op : "control";
      if (!d.permissions.includes(permission)) deny();
      if (action.op !== "pause" && action.op !== "cancel" &&
        (!target.ready || !order.budget.costUsd || order.budget.reached || workOrderCost(this.deps.store, order.id) >= order.budget.costUsd || order.budget.costUsd > d.maxUsd)) deny("机器未就绪或预算不符");
      if ((action.op === "request" || action.op === "revise") && (order.plan.length || order.executionPolicy.strategy === "workflow"))
        deny("请在主控逐步核对计划、修订和派发");
      if (action.op === "resume" || action.op === "request") {
        const status = this.execution(order, t);
        if (status.needsCheck || status.costPending) deny("请先在主控核对执行机、收尾和费用");
      }
      if (action.op === "ask") {
        const binding = this.conversation(d, action);
        if (order.managed.paused || order.managed.blockedBy || !dependenciesReady(this.deps.store, order.managed)) deny();
        body = { type: "dot.message.send", payload: { dotId: t.dotId, text: this.deps.redact(action.text),
          managed: { ...address, sessionId: binding.sessionId, audience: binding.audience } } };
      } else if (action.op === "request") {
        const m = order.managed;
        if (!t.runtimes.some(r => r.id === action.runtime) || m.paused || m.agentId || m.blockedBy || m.strictBudget ||
            !dependenciesReady(this.deps.store, m)) deny();
        const reserveUsd = action.reserveUsd;
        if (m.goalBudgetUsd === undefined ? reserveUsd !== undefined :
            !reserveUsd || reserveUsd > Math.min(m.goalBudgetUsd, order.budget.costUsd ?? 0, d.maxUsd)) deny("请核对预留金额");
        body = { type: "work_order.dispatch", payload: { ...address, runtimeId: action.runtime, preset: "read_only", reserveUsd } };
      } else if (action.op === "accept") {
        const dot = this.deps.store.get("dots", t.dotId);
        if (!dot || action.target !== t.id || order.managed.accepted || order.managed.paused || order.managed.blockedBy) deny();
        body = { type: "work_order.control", payload: { ...address, action: "accept", dotId: t.dotId, generation: dot.contextGeneration ?? 1 } };
      } else if (action.op === "cancel") {
        const cancel = remoteCancellation(this.deps.store, order, o => !!inScope(this.deps.store, targets, o));
        if (!cancel) deny("任务涉及其他权限或依赖，请回主控核对取消范围");
        body = cancel;
      } else if (action.op === "revise") {
        if (!order.managed.paused) deny("请先暂停任务");
        body = { type: "work_order.control", payload: { ...address, action: "revise", description: action.description, criteria: action.criteria } };
      } else body = { type: "work_order.control", payload: { ...address, action: action.op } };
    }
    // 内置执行器可能没有独立记录。仍绑定模型设置和密钥变化，不沿用旧批准。
    const execution = body.type === "work_order.dispatch" && remoteRuntimeVersion(this.deps, body.payload.runtimeId);
    const stamp = fingerprint([target.id, order, body, execution, this.deps.store.get("dots", target.dotId)?.contextGeneration]);
    return { target, body, stamp, order };
  }
  private finish(command: string, result: Result) {
    const receipt = this.receipts.get(command);
    if (receipt) receipt.result = result;
    return result;
  }
  receipt(d: Device, id: string) {
    if (!this.live(d)) deny();
    this.clean();
    const command = "cmd:console:" + d.id + ":" + id;
    const plan = this.drafts.get(d.id);
    if (plan?.command === command && !plan.used && d.chief && d.chief === this.chief()?.key && this.targets(d).some(t => t.id === plan.draft.target))
      return { state: "accepted", draft: plan.draft } as const;
    return this.receipts.get(command)?.result ?? { state: "unknown" } as const;
  }
  private async preview(d: Device, command: string, action: Extract<Intent, { op: "plan" }>): Promise<Result> {
    const chief = this.chief();
    const target = this.targets(d).find(t => t.id === action.target);
    if (!chief || !this.deps.plan || !target?.ready || !d.permissions.includes("plan") || chief.key !== d.chief) deny();
    const signal = AbortSignal.any([this.content.signal, d.controller.signal,
      AbortSignal.timeout(Math.max(0, Math.min(60000, d.expires - Date.now())))]);
    const valid = () => this.live(d) && !signal.aborted && this.chief()?.key === d.chief &&
      this.targets(d).some(t => t.id === target.id && t.ready);
    this.finish(command, { state: "planning" });
    let proposal: Proposal;
    try {
      proposal = await this.deps.plan(action.prompt, command, target.scope, signal, valid, chief.id);
    } catch { deny("总 Dot 未返回有效提案，请核对状态与用量。未创建任务。"); }
    if (!valid()) deny();
    // 不向浏览器转交模型指定的收件人、资源或任何授权信息。只短暂保留本设备最后一次提案。
    const draft = { title: proposal.title, questions: proposal.questions, target: target.id,
      items: proposal.items.map(({ title, description, criteria, dependsOn }) => ({ title, description, criteria, dependsOn })) };
    this.drafts.set(d.id, { command, draft, expires: Date.now() + 180_000 });
    this.audit(d, "plan", "accepted", command, target.id, target.machine);
    this.finish(command, { state: "accepted" });
    return { state: "accepted", draft };
  }
  async submit(d: Device, id: string, action: Intent): Promise<Result> {
    if (!this.live(d)) deny();
    this.clean();
    const command = "cmd:console:" + d.id + ":" + id;
    const digest = fingerprint(action);
    const previous = this.receipts.get(command);
    if (previous) {
      if (previous.digest !== digest) {
        this.audit(d, action.op, "同编号参数不一致", command);
        deny("命令编号已用于其他操作");
      }
      return this.receipt(d, id);
    }
    if (this.receipts.size >= 5000) deny("请在主控重启入口");
    this.receipts.set(command, { digest, result: { state: "unknown" } });
    try {
      if (action.op === "plan") return await this.preview(d, command, action);
      const { signal } = this.content;
      const { body, target, order, stamp } = this.prepare(d, action);
      const valid = () => {
        try { return !signal.aborted && this.live(d) && this.prepare(d, action).stamp === stamp; }
        catch { return false; }
      };
      if (action.op === "request" && order) {
        if (this.deps.vault.mode() !== "passphrase" || this.approvals.size >= 32) deny("主控暂不能核验");
        const expires = Date.now() + 180000;
        const key = randomUUID();
        const summary = this.deps.redact([d.label, target.label, order.id, "版本 " + action.revision, order.title, order.description,
          order.acceptanceCriteria, action.runtime, "只读 · 执行器断网 · 预算 USD " + order.budget.costUsd,
          action.reserveUsd ? "预留 USD " + action.reserveUsd + "，实际费用可能更高" : "无预留"].join(" · "));
        this.approvals.set(key, { id: key, command, body, target, action, summary, device: d, expires, valid: () => Date.now() < expires && valid() });
        this.audit(d, action.op, "待主控验证", command, order.id, target.machine, action.revision);
        return this.finish(command, { state: "pending" });
      }
      if (action.op === "register") {
        // Reserve synchronously, before enqueue. Different command IDs cannot consume one proposal twice.
        const plan = this.drafts.get(d.id)!;
        if (plan.used) deny("提案已使用");
        plan.used = true;
      }
      if (action.op === "respond" && action.choice === "approve") {
        const permit = this.receipts.get(command)!;
        permit.inbox = true;
        permit.dispatch = target.id;
      }
      if (action.op === "ask") this.receipts.get(command)!.question = target.id;
      return await this.commit(d, command, body, action, target, valid);
    } catch (e) {
      this.finish(command, { state: "rejected" });
      this.audit(d, action.op, e instanceof HttpError ? e.message : "拒绝", command);
      throw e;
    }
  }
  async verify(id: string, passphrase: string, session: () => boolean) {
    this.clean();
    const a = this.approvals.get(id);
    if (!a || !a.valid() || !session()) deny();
    this.approvals.delete(id);
    this.audit(a.device, "verify", "本机开始核验", a.command);
    try {
      await this.deps.vault.verifyBotOwner(passphrase);
      if (!a.valid() || !session()) deny();
      this.receipts.get(a.command)!.dispatch = a.target.id;
      const result = await this.commit(a.device, a.command, a.body, a.action, a.target, () => a.valid() && session());
      if (result.state !== "accepted") throw new HttpError("conflict", "派发未生效，请重新核对当前状态");
      return result;
    } catch (e) {
      const receipt = this.receipts.get(a.command);
      if (receipt) delete receipt.dispatch;
      this.finish(a.command, { state: "rejected" });
      this.audit(a.device, "verify", "主控验证失败", a.command);
      throw e;
    }
  }
  private async commit(d: Device, command: string, body: CommandBody, action: Exclude<Intent, { op: "plan" }>, target: Target, valid: () => boolean) {
    const result = await this.deps.bus.submitGuarded({ actor: "user", commandId: command, issuedAt: this.deps.clock.now(), body }, valid);
    const state = result.status === "accepted" ? "accepted" : "rejected";
    const ids = result.status === "accepted" ? (result.result as { workOrderIds?: string[] })?.workOrderIds : undefined;
    const creating = action.op === "create" || action.op === "register";
    const order = creating ? ids?.[0] : action.id;
    if (action.op === "register" && ids?.length) {
      const targets = this.targets(d);
      ids.forEach((id, i) => this.audit(d, "create", state, command, id,
        targets.find(t => t.id === action.assignments[i]?.target)?.machine, 1));
    } else this.audit(d, action.op, state, command, order, target.machine, creating ? 1 : action.revision);
    if (state !== "accepted") delete this.receipts.get(command)?.dispatch;
    if (!this.live(d)) deny();
    return this.finish(command, { state, order });
  }
}
