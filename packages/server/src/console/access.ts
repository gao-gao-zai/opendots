// SPDX-License-Identifier: GPL-3.0-or-later
import { dependenciesReady, managedBinding, remoteTarget, workOrderCost } from "@opendots/core";
import { randomBytes, randomUUID } from "node:crypto";
import { setImmediate as yieldToLoop } from "node:timers/promises";
import { z } from "zod";
import { activityBucket, activityReason, naturalExact, naturalCandidates, conversationIntent, needsConversationContext, preferIntentModel, type ConversationSuggestion, GoalControl, OrderControl, OrderDispatch, OrderReview, runtimeDefaultModel, WORK_ORDER_TERMINAL, type CommandBody, type ConsoleAdmin, type ConsoleAudit, type ConsoleInfo,
  type ConsolePermission, type Delivery, type GoalScope, type Request, type WorkOrder } from "@opendots/contracts";
import type { Messaging } from "../messaging/service.ts";
import { candidateKey, challenge, verifyAssertion, type RegisteredKey, type Confirmation, type Enrollment } from "./passkey.ts";
import type { Proposal } from "../http/goal-preview.ts";
import { listRuntimes, remoteRuntimeVersion } from "../http/runtimes.ts";
import type { Clock, ReadStore } from "../types.ts";
import type { Db } from "../db/database.ts";
import type { VaultManager } from "../secrets/manager.ts";
import type { CommandBus } from "../bus/command-bus.ts";
import { noSecrets, remoteQuestion, sensitiveAnswer } from "../messaging/render.ts";
import { canRemoteAmend, remoteAmendPayload, RemoteStructure, remoteStructurePayload } from "../managed-context/remote-revision.ts";
import { remoteGoalControl } from "../managed-context/remote-goal.ts";
import { remoteSpawnApproval } from "../managed-context/remote-approval.ts";
import { remoteCancellation } from "../managed-context/cancel.ts";
import { remoteSteps, dispatchSteps, remoteStepAttempt, stepWritable } from "../managed-context/steps.ts";
import { HttpError } from "../http/errors.ts";
import { executionState, recoveryPending, reviewProof, shortCode, recordOrderSources, initOrderSources, questionPhase } from "./order-summary.ts";
import { dispatchBudgetAvailable, fingerprint, inScope, listBudget, listView, resources, type Target } from "./resources.ts";
import { matchesWindow, orderBatches, PAGE_SIZE, scanInSlices, type OrderBatch, type WindowRequest } from "./order-window.ts";
import { listExecution, listSummary } from "./list-summary.ts";
import { remotePlan, selectRemotePlan, type RemotePlan } from "../managed-context/remote-plan.ts";
import { dialogues } from "../managed-context/private-dialogue.ts";
import { RemoteContinuations, type ContinuationAccess } from "../managed-context/remote-continuation.ts";

export interface ConsoleDeps {
  db: Db; store: ReadStore; clock: Clock; vault: VaultManager; bus: CommandBus;
  redact(text: string): string;
  open(): boolean;
  messaging?: () => Pick<Messaging, "dispatchVerifications" | "isBotAudienceCurrent">;
  chat?: import("../http/goal-preview.ts").PrivateChat;
  plan?: (prompt: string, command: string, scope: GoalScope, signal: AbortSignal,
    authorized: () => boolean, chief: string) => Promise<Proposal>;
}

const uid = z.string().min(1).max(256);
const body = z.string().trim().min(1).max(4000);
const criteria = z.array(z.string().trim().min(1).max(600)).min(1).max(12);
const address = { id: uid, revision: z.int().positive() };
export const ChatWindow = z.discriminatedUnion("action", [
  z.strictObject({ ticket: uid, action: z.literal("read") }),
  z.strictObject({ ticket: uid, action: z.literal("history"), version: z.uuid() }),
  z.strictObject({ ticket: uid, action: z.literal("inspect"), code: uid }),
  z.strictObject({ ticket: uid, action: z.literal("take"), code: uid, version: z.uuid().optional(), confirmed: z.literal(true) }),
  z.strictObject({ ticket: uid, action: z.enum(["clear", "share", "link", "extend"]), version: z.uuid(), confirmed: z.literal(true) }),
]);
export const Thread = z.strictObject({ ...address, target: uid });
export const Intent = z.discriminatedUnion("op", [
  Thread.extend({ op: z.literal("ask"), text: body.max(1500) }),
  z.strictObject({ op: z.literal("chat"), ticket: uid, understand: z.literal(true).optional(), recover: z.literal(true).optional(), context: z.union([z.literal("new"), z.uuid()]).optional(), prompt: body.max(1500), detailed: z.boolean(), confirmed: z.literal(true) }),
  z.strictObject({ op: z.literal("plan"), target: uid, prompt: body }),
  z.strictObject({ op: z.literal("register"), proposal: z.uuid(), target: uid,
    answers: z.array(body.max(1000)).max(8).optional(),
    assignments: z.array(z.strictObject({ index: z.int().min(0).max(15).optional(),
      answers: z.array(body.max(1000)).max(8).optional(), target: uid, budget: z.number().min(.01) })).min(1).max(16) }),
  z.strictObject({ op: z.literal("respond"), ...address, request: uid, ticket: uid,
    choice: z.enum(["approve", "reject", "answer"]), text: body.max(1500).optional() }),
  z.strictObject({ op: z.literal("create"), target: uid, title: body.max(140), description: body, criteria, budget: z.number().min(.01) }),
  z.strictObject({ op: z.enum(["pause", "resume", "cancel"]), ...address }),
  z.strictObject({ op: z.literal("goalControl"), ...address, target: uid, ticket: uid,
    action: GoalControl.shape.action, confirmed: z.literal(true), revisions: GoalControl.shape.revisions }),
  z.strictObject({ op: z.literal("accept"), target: uid, ...address }),
  z.strictObject({ op: z.literal("amend"), ...address, description: body }),
  z.strictObject({ op: z.literal("revise"), ...address, description: body, criteria }),
  RemoteStructure.safeExtend({ op: z.literal("structure"), ...address }),
  z.strictObject({ op: z.literal("request"), ...address, stepId: uid.optional(), runtime: uid, preset: z.enum(["read_only", "workspace_write"]).optional(), reserveUsd: z.number().positive().max(10000).optional() }),
  z.strictObject({ op: z.literal("review"), ...address, criterionId: uid, status: z.enum(["passed", "failed"]), evidence: body.max(500) }),
  z.strictObject({ op: z.literal("confirmStep"), ...address, stepId: uid, turnId: uid, failure: body.max(500).optional() }),
  z.strictObject({ op: z.literal("dot"), id: uid, ticket: uid, choice: z.enum(["pause", "resume"]) }),
]);
export const ContinuationAction = z.discriminatedUnion("action", [
  z.strictObject({ action: z.literal("list") }),
  z.strictObject({ action: z.literal("read"), id: z.uuid() }),
  z.strictObject({ action: z.literal("save"), receipt: z.uuid(), shared: z.boolean(), confirmed: z.literal(true) }),
  z.strictObject({ action: z.literal("remove"), id: z.uuid(), version: z.string().length(64) }),
  z.strictObject({ action: z.literal("append"), id: z.uuid(), version: z.string().length(64), command: z.uuid(),
    index: z.int().min(0).max(15), target: uid, budget: z.number().positive().max(10000),
    answers: z.array(body.max(1000)).max(8), globalAnswers: z.array(body.max(1000)).max(8), confirmed: z.literal(true) }),
]);
type Intent = z.infer<typeof Intent>;
type Decision = Extract<Intent, { op: "request" | "review" | "confirmStep" | "dot" | "respond" }>;
const random = () => randomBytes(32).toString("base64url");
function deny(message = "操作未获授权或目标已变更"): never { throw new HttpError("forbidden", message); }
type Pending = { id: string; label: string; expires: number; check: string; hash: string; device?: Device };
type Device = {
  id: string; label: string; expires: number; last: number; targets: string[];
  permissions: ConsolePermission[]; maxUsd: number;
  controller: AbortController; chief?: string;
  key?: RegisteredKey & { trusted: boolean; expires: number };
  prompt?: ReturnType<typeof challenge>;
  preferred?: string;
};
type Approval = {
  id: string; expires: number; summary: string; device: Device; command: string;
  bot?: ReturnType<Messaging["dispatchVerifications"]>[number];
  body: CommandBody; valid(): boolean; target: Target; action: Decision; context: string;
};
type Draft = RemotePlan & { target: string };
type Result = { reply?: string; suggestion?: ConversationSuggestion; chatTicket?: string; answerExpires?: number; chatVersion?: string; chatExpires?: number; state: "accepted" | "pending" | "planning" | "rejected" | "unknown"; order?: string; draft?: Draft;
  registered?: { index: number; order: string }[];
  remaining?: NonNullable<ReturnType<typeof selectRemotePlan>>["remaining"] };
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
  private receipts = new Map<string, { digest: string; result: Result; dispatch?: string; inbox?: boolean; botAudience?: string; question?: string;
    answerForgotten?: boolean; answer?: { ticket: string; expires: number; result: Result; valid(): boolean; timer?: ReturnType<typeof setTimeout> };
    pendingPlan?: { plan: RemotePlan; registered: { index: number; order: string }[]; expires: number } }>();
  private drafts = new Map<string, { command: string; expires: number; draft: Draft;
    origin: { dotId: string; sessionId: string | null; generation: number }; used?: boolean }>();
  constructor(deps: ConsoleDeps, label: string) {
    this.deps = deps;
    this.label = label;
    initOrderSources(deps.db);
    deps.db.exec(`CREATE TABLE IF NOT EXISTS console_audit (
      seq INTEGER PRIMARY KEY, instance TEXT NOT NULL, device TEXT NOT NULL, label TEXT NOT NULL,
      operation TEXT NOT NULL, at INTEGER NOT NULL, target TEXT NOT NULL, outcome TEXT NOT NULL,
      command TEXT NOT NULL, machine TEXT NOT NULL, revision INTEGER);
      CREATE INDEX IF NOT EXISTS console_audit_created ON console_audit(target, seq DESC)
        WHERE operation='create' AND outcome='accepted'`);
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
    for (const receipt of this.receipts.values()) if (receipt.answer && receipt.answer.expires <= now) this.dropAnswer(receipt);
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
      this.audit(a.device, a.action.op, "验证过期或权限变更", a.command);
    }
  }
  /** 未启动的派发必须再次确认原设备和可操作的 Dot。关闭或重启即作废。 */
  permitCurrent(commandId: string, dotId: string): boolean {
    const match = /^cmd:console:([a-f0-9-]{36}):([a-f0-9-]{36})$/.exec(commandId);
    if (!match || !this.live()) return false;
    const device = [...this.devices.values()].find(d => d.id === match[1]);
    const permit = this.receipts.get(commandId);
    const target = permit?.dispatch;
    return !!device && !!permit && !!target &&
      (!permit.botAudience || !!this.deps.messaging?.().isBotAudienceCurrent(dotId, permit.botAudience)) && this.live(device) && device.permissions.includes(permit?.inbox ? "inbox" : "request") &&
      this.targets(device).some(t => t.id === target && t.dotId === dotId && t.scope.kind !== "materials");
  }
  private targets(d?: Device) {
    const list = resources(this.deps.store, this.deps.clock.now());
    return d ? list.filter(t => d.targets.includes(t.id)) : list;
  }
  // Resolve display information only after filtering by the pinned target.
  // Never feed absolute paths back into a planner prompt or a chat card.
  private targetLabel(target: Target, device?: Device) {
    const s = target.scope;
    if ((device && !device.permissions.includes("directory")) || s.kind !== "project" || !s.workspaceId) return target.label;
    const ws = this.deps.store.get("workspaces", s.workspaceId);
    if (!ws?.path || ws.projectId !== s.projectId || (ws.machineId ?? "local") !== target.machine ||
        noSecrets.test(ws.path) || this.deps.redact(ws.path) !== ws.path || /[\r\n\u202a-\u202e\u2066-\u2069]/u.test(ws.path))
      return target.label;
    return target.label + " · 目录 " + ws.path;
  }
  info(origin: string | null): ConsoleInfo {
    this.clean();
    return {
      origin, candidates: [...this.waiting.values()].filter(p => !p.device)
        .map(({ id, label, check, expires }) => ({ id, label, check, expires })),
      devices: [...this.devices.values(), ...[...this.waiting.values()].flatMap(p => p.device ? [p.device] : [])].map(({ id, label, permissions, targets, expires, last, key }) =>
        ({ id, label, permissions, targets, expires, last,
          passkey: key && key.expires > Date.now() ? { fingerprint: key.fingerprint, trusted: key.trusted } : undefined })),
      targets: origin ? this.targets().map(t => ({ id: t.id, label: this.targetLabel(t) })) : [],
      approvals: [...this.approvals.values()].map(({ id, summary, expires }) => ({ id, summary, expires })),
      recent: this.recent(),
    };
  }
  // 设备授权与幂等回执继续有效，含原文的草案、审批及尚在生成的提案全部作废。
  invalidateContent() {
    dialogues(this.deps.db).invalidate();
    this.ticketKey = random();
    this.content.abort();
    this.content = new AbortController();
    this.drafts.clear();
    // Keep the command digest and outcome for idempotency, never a second copy of purged text.
    for (const receipt of this.receipts.values()) {
      this.dropAnswer(receipt);
      delete receipt.pendingPlan;
      const { state, order } = receipt.result;
      receipt.result = order ? { state, order } : { state };
    }
    this.continuationStore().invalidateAll();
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
    for (const receipt of this.receipts.values()) this.dropAnswer(receipt);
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
    if (input.permissions.includes("write") && !input.permissions.includes("request"))
      deny("请同时选择派发申请权限");
    if (input.permissions.includes("verify") && !input.permissions.some(p => p === "request" || p === "review" || p === "dotControl" || p === "inbox"))
      deny("请先选择可独立核验的派发、待办、验收或整位 Dot 控制权限");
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
    for (const [command, receipt] of this.receipts) if (command.startsWith("cmd:console:" + id + ":")) this.dropAnswer(receipt);
    this.continuationStore().invalidateSource("console:" + id);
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
    if (!this.deps.plan || dot?.brain.kind !== "api" || !dot.model || dot.rotating || dot.compacting ||
        !["idle", "running"].includes(dot.status)) return;
    return { id: dot.id, sessionId: dot.currentSessionId, generation: dot.contextGeneration ?? 1,
      key: fingerprint([dot.id, dot.currentSessionId, dot.contextGeneration ?? 1, dot.model]) };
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
      return [{ user, question: fingerprint([b.sessionId, question]), text: noSecrets.test(redact(row.text)) ? "（敏感内容已隐藏）" : redact(row.text).slice(0, 8000),
        phase: user ? questionPhase(store, row.id, b.sessionId) : undefined, at: row.createdAt }];
    });
    return { messages };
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
    let needsVerification = false;
    let sourceVersion: string | undefined;
    if (r.kind === "spawn_approval") {
      const approval = remoteSpawnApproval(store, this.deps.clock.now(), w, r, a,
        source => !!inScope(store, targets, source));
      if (!approval || approval.target.id !== t.id || w.plan.length && !d.permissions.includes("steps") ||
          a.preset === "workspace_write" && !this.canWrite(d, t)) return;
      summary = approval.summary;
      needsVerification = approval.needsVerification;
      sourceVersion = approval.sourceVersion;
    } else if (remoteQuestion(store, a, r)) {
      summary = r.body;
    } else return;
    if (!summary || summary.length > 4000 || [summary, w.title, t.label].some(v => noSecrets.test(v) || redact(v) !== v)) return;
    const stamp = fingerprint([this.ticketKey, expires, d.id, t.id, t.label, summary, needsVerification, sourceVersion, w, r, a, store.get("dots", w.dotId),
      remoteRuntimeVersion(this.deps, a.runtimeId)]);
    return { id, revision: m.revision, request: r.id, ticket: expires + "." + stamp, target: t.id,
      title: w.title, budget: w.budget.costUsd, summary, approval: r.kind === "spawn_approval", needsVerification };
  }
  private canWrite(d: Device, t: Target) {
    return d.permissions.includes("write") && d.permissions.includes("request") &&
      t.scope.kind === "project" && !!t.scope.workspaceId &&
      ["workspace_write", "full_access"].includes(this.deps.store.get("dots", t.dotId)?.permissionCeiling ?? "");
  }
  private ready(target: Target, view: Pick<ReadStore, "get"> = this.deps.store) {
    const dot = view.get("dots", target.dotId);
    return target.ready && !!dot && !dot.rotating && !dot.compacting && (dot.status === "idle" || dot.status === "running");
  }
  private selectable(d: Device, target: Target) {
    return this.ready(target) && (d.permissions.includes("create") || (!!d.chief && d.chief === this.chief()?.key));
  }
  // 限本次配对，只记目标指纹。建单、提案和受管问答仍各自核验完整请求。
  prefer(d: Device, target: string | null) {
    if (!this.live(d) || !(d.permissions.includes("create") || d.permissions.includes("plan"))) deny();
    if (target === null) delete d.preferred;
    else {
      const next = this.targets(d).find(t => t.id === target);
      if (!next || !this.selectable(d, next)) deny("目标已变更或负责人不可用，请重新选择");
      d.preferred = next.id;
    }
  }
  private dotControl(d: Device, id: string) {
    if (!d.permissions.includes("dotControl")) return;
    const dot = this.deps.store.get("dots", id);
    if (!dot || dot.archivedAt || dot.role === "chief") return;
    const held = this.deps.store.platformState("paused");
    const resume = dot.status === "paused" && dot.pauseReason === "user" && !dot.pausedPeriod && !dot.pausedUntil &&
      !dot.platformHeldFrom && !held;
    if (resume ? this.deps.vault.mode() !== "passphrase" : dot.status !== "idle" && dot.status !== "running") return;
    return { id, ticket: fingerprint([this.ticketKey, d.id, dot, held]), choice: resume ? "resume" as const : "pause" as const,
      label: this.deps.redact(dot.name) };
  }
  /** Resolve only inside the live device view. This method never submits a
   * command or calls a model. A page containing one row is not proof of uniqueness. */
  naturalPreview(d: Device, text: string, current?: z.infer<typeof Thread>, chosen = false) {
    if (!this.live(d)) deny();
    const route = conversationIntent(text, { source: "owner", reference: current ? "explicit" : "none" });
    // A semantic hint only opens the existing confirmed question. Explicit
    // references and deterministic controls retain their original local path.
    if (!current && preferIntentModel(text, route, "independent"))
      return { kind: "answer" as const, contextNeeded: needsConversationContext(text) };
    if (route.kind !== "control" && route.kind !== "fact") return route;
    const operation = route.operation;
    if (this.deps.redact(text) !== text || noSecrets.test(text)) deny("请勿在任务要求中填写密钥或口令");
    const read = (query: string) => this.snapshot(d, { offset: 0, query, filter: "all" });
    let view = read(current?.id ?? operation.address);
    let rows = view.orders.filter(w => !this.deps.store.get("workOrders", w.id)?.managed?.supersededBy);
    let selected: string | null = null;
    let message = "请核对任务、版本、负责人和执行机，再确认本次操作。";
    if (current) {
      const row = rows.find(w => w.id === current.id && w.target === current.target && w.revision === current.revision);
      if (!row || !chosen && operation.address && !naturalExact(row, operation.address))
        deny("当前任务、引用版本或本次对象不一致，请重新选择，未执行操作");
      rows = [row]; selected = row.id;
    } else {
      // Exact matches may outrank fuzzy matches only after the full result has
      // been read. Never infer uniqueness from a truncated filtered page.
      rows = naturalCandidates(rows, operation.address);
      if (!view.page?.more && rows.length === 1 && (!operation.address || naturalExact(rows[0]!, operation.address))) selected = rows[0]!.id;
      if (!rows.length) {
        view = read(""); rows = view.orders.filter(w => !this.deps.store.get("workOrders", w.id)?.managed?.supersededBy);
        message = "未精确定位本次对象。请选择获准任务；尚未执行操作。";
      } else if (!selected) message = "尚未精确匹配或存在多个候选。请选择本次任务，不会自动选择最近一项。";
    }
    // Return only authorized, redacted rows; selection is still a new preview.
    view = { ...view, orders: rows };
    const row = selected && rows.find(w => w.id === selected);
    const order = row && this.deps.store.get("workOrders", row.id);
    const canCancel = !!order && !!remoteCancellation(this.deps.store, order, w => !!inScope(this.deps.store, this.targets(d), w));
    return { kind: "operation", operation, selected, message, view, canCancel };
  }
  // A sparse recovery filter or deep offset can require visiting the entire
  // list. Give pending control commands a turn between batches. Carry only
  // provisional IDs forward, never a permission, proof or rendered result.
  async orderPage(d: Device, page: WindowRequest, signal?: AbortSignal) {
    if (signal?.aborted) return null;
    if (!scanInSlices(page)) return this.snapshot(d, page);
    if (!this.live(d)) deny();
    const { db, store, redact } = this.deps;
    const targets = this.targets(d);
    const labels = new Map(targets.map(t => [t.id, redact(this.targetLabel(t, d))]));
    const selected: string[] = [];
    const matches = new Set<string>();
    let skip = page.offset;
    for (const { visible, settled } of orderBatches(store, targets, { page, labels, redact, groupRecovery: true })) {
      const summary = page.query ? listSummary(db, visible.map(({ w }) => w.id)) : undefined;
      const states = page.filter === "check" ? listExecution(db, store, visible) : undefined;
      for (const { w, t } of visible) {
        const state = states?.get(w.id);
        if (!page.query && page.filter === "check") {
          if (state?.needsCheck || state?.costPending || !t.ready) matches.add(w.id);
          continue;
        }
        const source = summary?.source(w.id);
        if (!matchesWindow(page, {
          id: w.id, code: shortCode(w.id), title: redact(w.title),
          source: source ? redact(source.label) + " · " + source.device.slice(0, 8) : summary?.channel(w.id) ?? "",
          closed: WORK_ORDER_TERMINAL.includes(w.status), paused: w.managed!.paused,
          needsCheck: !!state?.needsCheck, costPending: !!state?.costPending,
        }, t, labels.get(t.id)!)) continue;
        matches.add(w.id);
      }
      for (const id of settled ?? visible.map(({ w }) => w.id)) {
        if (!matches.delete(id)) continue;
        if (skip) { skip--; continue; }
        selected.push(id);
        if (selected.length > PAGE_SIZE) break;
      }
      if (selected.length > PAGE_SIZE) break;
      await yieldToLoop();
      if (signal?.aborted) return null;
      if (!this.live(d)) deny();
    }
    // Like any moving offset, concurrent edits can shorten a page. Recompute
    // the scope, filter, more flag and pinned conversation in one fresh read.
    return this.renderSnapshot(d, page, selected);
  }
  snapshot(d: Device, page?: WindowRequest) {
    return this.renderSnapshot(d, page);
  }
  private renderSnapshot(d: Device, page?: WindowRequest, selected?: string[]) {
    if (!this.live(d)) deny();
    this.clean();
    const { store, redact } = this.deps;
    const targets = this.targets(d);
    const permissions = this.deps.vault.mode() === "passphrase" ? d.permissions :
      d.permissions.filter(p => !["request", "write", "review", "verify"].includes(p));
    const preferenceLost = !!d.preferred && !targets.some(t => t.id === d.preferred && this.selectable(d, t));
    if (preferenceLost) delete d.preferred;
    const withinBudget = listBudget(store);
    const labels = new Map(targets.map(t => [t.id, redact(this.targetLabel(t, d))]));
    const makeRows = ({ visible, view }: OrderBatch) => {
      const summary = listSummary(this.deps.db, visible.map(({ w }) => w.id));
      const execution = listExecution(this.deps.db, store, visible, summary);
      return visible.map(({ w, t }) => {
        const m = w.managed!;
        const source = summary.source(w.id);
        const dot = view.get("dots", w.dotId);
        const steps = remoteSteps(w);
        const showSteps = !!steps?.length && d.permissions.includes("steps");
        const canDispatch = permissions.includes("request") && w.status === "working" && !m.paused && !!steps &&
          (w.plan.length ? showSteps : !m.agentId && m.criteria.every(c => c.status === "pending")) &&
          !!w.budget.costUsd && w.budget.costUsd <= d.maxUsd && withinBudget(w);
        const choices = canDispatch && showSteps ? dispatchSteps(w) : [];
        return {
          activity: activityBucket(w.status, m.paused, activityReason(w), execution.get(w.id)?.needsCheck || execution.get(w.id)?.costPending),
          id: w.id, code: shortCode(w.id), title: redact(w.title), target: t.id, revision: m.revision, status: w.status, paused: m.paused,
          onController: !steps || (!!w.plan.length && !showSteps),
          ownerReady: this.ready(t, view), canDispatch,
          canAmend: m.paused && permissions.includes("revise") && (!w.plan.length || showSteps) && canRemoteAmend(w),
          canStructure: m.paused && permissions.includes("revise") && permissions.includes("steps") && canRemoteAmend(w),
          description: permissions.includes("revise") ? redact(w.description) : undefined,
          lockedRules: m.criteria.some(c => c.rule?.checkName || c.rule?.applicableWhen),
          steps: showSteps ? w.plan.map(s => ({
            id: s.id, title: redact(s.title), status: s.status, kind: s.managed!.kind, dependsOn: s.dependsOn,
            dispatch: choices.includes(s), write: choices.includes(s) && stepWritable(w, s.id),
            turnId: s.managed?.proof?.turnId, proofHead: s.managed?.proof?.proofHead, checkRunId: s.managed?.proof?.checkRunId,
          })) : [],
          attempt: showSteps ? remoteStepAttempt(store, w) : null,
          closed: WORK_ORDER_TERMINAL.includes(w.status), budget: w.budget.costUsd,
          source: source ? redact(source.label) + " · " + source.device.slice(0, 8) : summary.channel(w.id),
          canAsk: d.permissions.includes("ask") && dot?.brain.kind === "api" && !!dot.model,
          ...execution.get(w.id)!,
          accepted: !!m.accepted, blocked: !!m.blockedBy,
          ready: !m.blockedBy && dependenciesReady(view, m), reserve: m.goalBudgetUsd !== undefined, strict: !!m.strictBudget,
          criteria: m.criteria.map(c => ({ id: c.id, title: redact(c.title), status: c.status,
            rule: permissions.includes("revise") ? { checkName: c.rule?.checkName && redact(c.rule.checkName),
              applicableWhen: c.rule?.applicableWhen && redact(c.rule.applicableWhen) } : undefined,
            ...((c.evidenceClearedAt || c.evidenceExpiredAt) ? { evidence: c.evidenceClearedAt ? "证据已清除，当前无法复核" : "证据已标记过期，当前无法复核" } : {
              evidence: c.evidence && redact(c.evidence).slice(0, 500),
              source: c.source, reviewedAt: c.reviewedAt, commit: c.checkpointCommit, proofHead: c.proofHead,
              tree: c.checkTree, check: c.checkRunId,
            }) })),
        };
      });
    };
    const orders: ReturnType<typeof makeRows> = [];
    let skip = selected ? 0 : page?.offset ?? 0;
    let more = false;
    batches: for (const batch of orderBatches(store, targets, page && { page, labels, redact }, selected)) {
      const rows = makeRows(batch);
      for (const [i, row] of rows.entries()) {
        if (page) {
          const target = batch.visible[i]!.t;
          if (!matchesWindow(page, row, target, labels.get(target.id)!)) continue;
          if (skip) { skip--; continue; }
          if (orders.length === PAGE_SIZE) { more = true; break batches; }
        }
        orders.push(row);
      }
    }
    // A conversation can stay open while the current page changes. Its address
    // only locates the row. Recheck the session and scope before returning it.
    const thread = page?.thread;
    let pinned: (typeof orders)[number] | undefined;
    if (thread && permissions.includes("ask") && !orders.some(o => o.id === thread.id)) {
      const w = store.get("workOrders", thread.id);
      const t = w?.id === thread.id && w.managed?.revision === thread.revision && inScope(store, targets, w);
      if (t && t.id === thread.target) pinned = makeRows({ visible: [{ w, t }], view: listView(store, [w]) })[0];
    }
    if (!this.live(d)) deny();
    return {
      label: this.label, instance: this.instance, device: d.label, deviceId: d.id, at: Date.now(), expires: d.expires, maxUsd: d.maxUsd,
      passkey: permissions.includes("verify") ? {
        registered: !!d.key && d.key.expires > Date.now(), trusted: !!d.key?.trusted,
        approvals: this.deviceApprovals(d).map(({ id, summary, expires, command }) =>
          ({ id, summary, expires, receipt: command ? command.split(":").at(-1) : undefined })),
      } : undefined,
      inbox: d.permissions.includes("inbox") ? store.find("requests", { status: "pending" }).flatMap(r => {
        const item = this.pending(d, targets, r);
        return item ? [item] : [];
      }) : [],
      chatDots: this.chatDots(d).map(({ ticket, label }) => ({ ticket, label })),
      canPlan: !!d.chief && d.chief === this.chief()?.key,
      preferred: d.preferred ?? null, preferenceLost,
      dotControls: [...new Set(targets.map(t => t.dotId))].flatMap(id => this.dotControl(d, id) ?? []),
      permissions, orders, ...(page && { page: { offset: page.offset, size: PAGE_SIZE, more }, pinned }),
      targets: targets.map(t => ({ id: t.id, label: labels.get(t.id)!, ready: t.ready,
        dotStatus: store.get("dots", t.dotId)?.status, selectable: this.selectable(d, t),
        canWrite: permissions.includes("write") && this.canWrite(d, t), runtimes: permissions.includes("request") ? t.runtimes.map(r => ({ id: r.id, name: redact(r.name) })) : [] })),
    };
  }
  private goalPreview(d: Device, input: z.infer<typeof Thread>, expires = (Math.floor(Date.now() / 60_000) + 3) * 60_000) {
    if (!this.live(d) || !Number.isSafeInteger(expires) || expires <= Date.now()) deny();
    const targets = this.targets(d), w = this.deps.store.get("workOrders", input.id);
    const t = w && inScope(this.deps.store, targets, w);
    if (!w?.managed || w.managed.revision !== input.revision || !t || t.id !== input.target) deny();
    const preview = remoteGoalControl(this.deps.store, w, o => !!inScope(this.deps.store, targets, o), o => {
      const target = inScope(this.deps.store, targets, o);
      if (!target || !this.ready(target) || !o.budget.costUsd || o.budget.costUsd > d.maxUsd || o.budget.reached ||
          workOrderCost(this.deps.store, o.id) >= o.budget.costUsd) return false;
      const state = executionState(this.deps.store, o, target.machine);
      return !state.needsCheck && !state.costPending;
    });
    if (!preview) deny("成员、依赖或授权不完整，请回主控核对整个目标，未执行操作");
    const ticket = expires + "." + fingerprint([this.ticketKey, d.id, d.targets, d.permissions, d.maxUsd, expires,
      input.id, input.revision, input.target, preview.version, preview.actions]);
    return { preview, targets, ticket };
  }
  goalImpact(d: Device, input: z.infer<typeof Thread>) {
    const { preview, targets, ticket } = this.goalPreview(d, input);
    const safe = (text: string) => { const out = this.deps.redact(text); return noSecrets.test(out) ? "（敏感内容已隐藏）" : out; };
    return { title: safe(preview.orders[0]!.managed!.goalTitle), readonly: true,
      message: "整目标控制影响全部成员及依赖；暂停优先冻结新派发并请求停止，在途动作仍需核实，已发生费用和改动保留。恢复不会沿用失效的执行批准。",
      ticket, revisions: preview.revisions, actions: d.permissions.includes("control") ? preview.actions : [],
      members: preview.orders.map(order => { const target = inScope(this.deps.store, targets, order)!;
        const state = executionState(this.deps.store, order, target.machine);
        const impact = preview.impact.get(order.id)!;
        return { code: shortCode(order.id), title: safe(order.title), revision: order.managed!.revision,
          status: order.status, paused: order.managed!.paused, target: safe(this.targetLabel(target, d)),
          dependsOn: order.managed!.dependsOn.map(shortCode), inFlight: impact.agents > 0 || impact.processes > 0 || impact.merges > 0,
          stopping: impact.stopping, agents: impact.agents, processes: impact.processes, merges: impact.merges, applying: impact.applying,
          needsCheck: state.needsCheck, costPending: state.costPending,
          spent: workOrderCost(this.deps.store, order.id) };
      }) };
  }
  private prepare(d: Device, action: Exclude<Intent, { op: "plan" | "chat" }>) {
    if (!this.live(d)) deny();
    const targets = this.targets(d);
    let body: CommandBody;
    let target: Target;
    let order: WorkOrder | null = null;
    if (action.op === "goalControl") {
      if (!d.permissions.includes("control")) deny();
      const { preview, ticket } = this.goalPreview(d, action, Number(action.ticket.split(".")[0]));
      if (ticket !== action.ticket || fingerprint(preview.revisions) !== fingerprint(action.revisions)) deny("目标或影响已变化，请重新预览");
      const body = preview.command(action.action);
      const order = preview.orders.find(o => o.id === action.id)!;
      const target = inScope(this.deps.store, targets, order)!;
      if (!body) deny("当前目标不能整体执行此操作，请回主控核对");
      return { body, order, target, stamp: ticket };
    } else if (action.op === "dot") {
      const t = targets.find(t => t.dotId === action.id);
      const control = t && this.dotControl(d, action.id);
      if (!t || !control || control.ticket !== action.ticket || action.choice !== control.choice) deny();
      body = action.choice === "resume" ? { type: "dot.resume", payload: { dotId: t.dotId } } :
        { type: "dot.pause", payload: { dotId: t.dotId, reason: "user", dotTurnId: null } };
      return { target: t, order, stamp: control.ticket, body };
    } else if (action.op === "register") {
      const plan = this.drafts.get(d.id);
      if (!plan || plan.command !== "cmd:console:" + d.id + ":" + action.proposal || plan.expires <= Date.now() ||
          !d.permissions.includes("create") || !d.permissions.includes("plan") || !d.chief || d.chief !== this.chief()?.key ||
          plan.draft.target !== action.target) deny("提案已失效或仍有待确认问题");
      const original = targets.find(t => t.id === action.target);
      if (!original || !this.selectable(d, original)) deny();
      target = original;
      const selection = action.assignments.map((assignment, i) => ({ ...assignment, index: assignment.index ?? i }));
      if ([...(action.answers ?? []), ...selection.flatMap(s => s.answers ?? [])].some(answer =>
        this.deps.redact(answer) !== answer || sensitiveAnswer(answer))) deny("请勿在澄清答案中填写密钥或验证口令");
      const reviewed = selectRemotePlan(plan.draft, selection, action.answers);
      if (!reviewed) deny("请回答所选项的问题，并连同全部前置项核对；其余事项保留待办");
      const items = reviewed.items.map((item, i) => {
        const assignment = selection[i]!;
        const t = targets.find(t => t.id === assignment.target);
        if (!t || !this.selectable(d, t) || assignment.budget > d.maxUsd) deny();
        const expectedRemoteTarget = remoteTarget(this.deps.store, t.scope);
        if (expectedRemoteTarget === null) deny();
        return { ...item, scope: t.scope, dotId: t.dotId, expectedRemoteTarget, budgetUsd: assignment.budget };
      });
      body = { type: "goal.create", payload: { title: plan.draft.title, items, origin: {
        dotId: plan.origin.dotId, sessionId: plan.origin.sessionId,
        remotePlan: { channel: "console", generation: plan.origin.generation, confirmed: true },
        manualItems: items.map((_, i) => i),
      } } };
    } else if (action.op === "create") {
      const t = targets.find(t => t.id === action.target);
      if (!t || !d.permissions.includes("create") || !this.selectable(d, t) || action.budget > d.maxUsd) deny();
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
      const reviewing = action.op === "review" || action.op === "confirmStep";
      const permission = reviewing ? "review" : action.op === "amend" || action.op === "structure" ? "revise" : action.op === "request" || action.op === "revise" || action.op === "accept" || action.op === "ask" ? action.op : "control";
      if (!d.permissions.includes(permission)) deny();
      if (!reviewing && action.op !== "pause" && action.op !== "cancel" &&
        (!target.ready || !order.budget.costUsd || order.budget.reached || workOrderCost(this.deps.store, order.id) >= order.budget.costUsd || order.budget.costUsd > d.maxUsd)) deny("机器未就绪或预算不符");
      const steps = remoteSteps(order);
      if (action.op === "structure" && (!steps || !d.permissions.includes("steps"))) deny("结构修订需步骤权限，专用工作流须回主控处理");
      if ((action.op === "request" || action.op === "revise" || action.op === "amend" || reviewing) && (!steps || (steps.length && !d.permissions.includes("steps"))))
        deny("请在主控逐步核对计划、修订和派发");
      if (action.op === "revise" && (recoveryPending(order) || order.managed.criteria.some(c => c.rule?.checkName || c.rule?.applicableWhen)))
        deny("请先在主控核实原轮次和验收规则");
      if (action.op === "resume" || action.op === "request" || reviewing) {
        const status = executionState(this.deps.store, order, t.machine);
        if (!target.ready || status.needsCheck || status.costPending) deny("请先在主控核对执行机、收尾和费用");
        if (reviewing && status.reviewPending) deny("请等本次执行结束后再核对");
        if ((reviewing || action.op === "request") && (!this.ready(t) || order.status !== "working")) deny();
      }
      if (reviewing) {
        const m = order.managed;
        if (m.paused || m.blockedBy || !dependenciesReady(this.deps.store, m)) deny();
        if (action.op === "confirmStep") {
          const attempt = remoteStepAttempt(this.deps.store, order);
          if (!attempt || attempt.stepId !== action.stepId || attempt.turnId !== action.turnId) deny();
          body = { type: "work_order.control", payload: { ...address, action: "confirm_step",
            stepId: attempt.stepId, turnId: attempt.turnId, failure: action.failure } };
        } else {
          if (order.plan.some(s => s.status !== "done" || s.managed?.proof?.revision !== m.revision) ||
              !m.criteria.some(c => c.id === action.criterionId && c.status === "pending")) deny();
          body = { type: "work_order.review", payload: { ...address, criterionId: action.criterionId,
            status: action.status, evidence: action.evidence } };
        }
      } else if (action.op === "ask") {
        const binding = this.conversation(d, action);
        if (order.managed.paused || order.managed.blockedBy || !dependenciesReady(this.deps.store, order.managed)) deny();
        body = { type: "dot.message.send", payload: { dotId: t.dotId, text: this.deps.redact(action.text),
          managed: { ...address, sessionId: binding.sessionId, audience: binding.audience } } };
      } else if (action.op === "request") {
        const m = order.managed;
        if (!t.runtimes.some(r => r.id === action.runtime) || m.paused || m.blockedBy || m.strictBudget ||
            (order.plan.length ? !dispatchSteps(order).some(s => s.id === action.stepId) :
              action.stepId || m.agentId || m.criteria.some(c => c.status !== "pending")) ||
            !dependenciesReady(this.deps.store, m)) deny();
        const reserveUsd = action.reserveUsd;
        if (m.goalBudgetUsd === undefined ? reserveUsd !== undefined :
            !reserveUsd || reserveUsd > Math.min(m.goalBudgetUsd, order.budget.costUsd ?? 0, d.maxUsd)) deny("请核对预留金额");
        if (!dispatchBudgetAvailable(this.deps.store, order, reserveUsd)) deny("预算不足或费用待核对");
        const preset = action.preset ?? "read_only";
        if (preset === "workspace_write" && (!this.canWrite(d, t) || !stepWritable(order, action.stepId)))
          deny("此设备、项目或步骤未获工作区写入权限");
        body = { type: "work_order.dispatch", payload: { ...address, runtimeId: action.runtime, preset, reserveUsd, stepId: action.stepId } };
      } else if (action.op === "accept") {
        const dot = this.deps.store.get("dots", t.dotId);
        if (!dot || action.target !== t.id || order.managed.accepted || order.managed.paused || order.managed.blockedBy) deny();
        body = { type: "work_order.control", payload: { ...address, action: "accept", dotId: t.dotId, generation: dot.contextGeneration ?? 1 } };
      } else if (action.op === "cancel") {
        const cancel = remoteCancellation(this.deps.store, order, o => !!inScope(this.deps.store, targets, o));
        if (!cancel) deny("任务涉及其他权限或依赖，请回主控核对取消范围");
        body = cancel;
      } else if (action.op === "amend") {
        const payload = remoteAmendPayload(order, action.description);
        if (!payload) deny("请先暂停并核实任务，填写不同的新要求。验收规则和步骤仍由主控维护。");
        body = { type: "work_order.control", payload };
      } else if (action.op === "structure") {
        const { op: _op, id: _id, revision: _revision, ...draft } = action;
        const payload = remoteStructurePayload(order, draft);
        if (!payload) deny("请先暂停并核实原轮次，完整填写步骤、依赖与验收规则");
        body = { type: "work_order.control", payload };
      } else if (action.op === "revise") {
        if (!order.managed.paused) deny("请先暂停任务");
        body = { type: "work_order.control", payload: { ...address, action: "revise", description: action.description,
          criteria: action.criteria, steps: steps?.length ? steps : undefined } };
      } else body = { type: "work_order.control", payload: { ...address, action: action.op } };
    }
    // 内置执行器可能没有独立记录。仍绑定模型设置和密钥变化，不沿用旧批准。
    const execution = body.type === "work_order.dispatch" && remoteRuntimeVersion(this.deps, body.payload.runtimeId);
    const proof = order && (action.op === "review" || action.op === "confirmStep") &&
      { attempt: remoteStepAttempt(this.deps.store, order), ...reviewProof(this.deps.store, order) };
    // A stop still pins the exact current revision, scope and device grant.
    // Background progress within that revision must not invalidate a queued stop.
    const stamp = action.op === "pause" ? fingerprint([target.id, body, d.targets, d.permissions, d.maxUsd, d.expires]) :
      fingerprint([target.id, order, body, execution, proof, this.deps.store.get("dots", target.dotId)?.contextGeneration]);
    return { target, body, stamp, order };
  }
  private finish(command: string, result: Result) {
    const receipt = this.receipts.get(command);
    if (receipt) receipt.result = result;
    return result;
  }
  private dropAnswer(receipt: { answer?: { timer?: ReturnType<typeof setTimeout> } }) {
    if (receipt.answer?.timer) clearTimeout(receipt.answer.timer);
    delete receipt.answer;
  }
  receipt(d: Device, id: string, recover = false) {
    if (!this.live(d)) deny();
    this.clean();
    const command = "cmd:console:" + d.id + ":" + id;
    const plan = this.drafts.get(d.id);
    if (plan?.command === command && !plan.used && d.chief && d.chief === this.chief()?.key && this.targets(d).some(t => t.id === plan.draft.target && this.selectable(d, t)))
      return { state: "accepted", draft: plan.draft } as const;
    const receipt = this.receipts.get(command);
    if (recover && receipt?.answer) {
      try {
        if (receipt.answer.expires > Date.now() && receipt.answer.valid()) return receipt.answer.result;
      } catch { /* The original device, window or model grant is no longer valid. */ }
      this.dropAnswer(receipt);
    }
    return receipt?.result ?? { state: "unknown" } as const;
  }
  forgetAnswer(d: Device, id: string) {
    if (!this.live(d)) deny();
    const receipt = this.receipts.get("cmd:console:" + d.id + ":" + id);
    if (receipt) { receipt.answerForgotten = true; this.dropAnswer(receipt); }
  }
  private chatDots(d: Device) {
    if (!this.deps.chat || !d.permissions.includes("talk") || !this.live(d) || this.deps.store.platformState("paused")) return [];
    const ids = new Set(this.targets(d).filter(t => this.ready(t)).map(t => t.dotId));
    const chief = this.chief();
    if (chief && d.permissions.includes("plan") && chief.key === d.chief) ids.add(chief.id);
    return [...ids].flatMap(id => {
      const dot = this.deps.store.get("dots", id);
      if (!dot || !["idle", "running"].includes(dot.status) || dot.archivedAt || dot.compacting || dot.rotating || dot.brain.kind !== "api" ||
          !dot.model || (dot.role === "chief" && (!d.chief || d.chief !== chief?.key || !d.permissions.includes("plan")))) return [];
      return [{ id, label: (dot.role === "chief" ? "总 Dot · " : "专业 Dot · ") + this.deps.redact(dot.name),
        ticket: fingerprint([this.ticketKey, d.id, id, dot.name, dot.role, dot.model, dot.currentSessionId, dot.contextGeneration]) }];
    });
  }
  private chatAccess(d: Device, ticket: string) {
    const dotId = this.chatDots(d).find(t => t.ticket === ticket)?.id;
    if (!dotId) deny();
    const stamp = () => fingerprint([ticket, d.permissions, d.targets, d.maxUsd, d.expires]);
    const grant = stamp();
    // Both console pairing and bot binding belong to this main controller's single owner.
    return { audience: "console:" + d.id, owner: "local-owner", grant, dotId, expires: d.expires, redact: this.deps.redact,
      live: () => stamp() === grant && this.chatDots(d).some(t => t.ticket === ticket && t.id === dotId) };
  }
  chatWindow(d: Device, action: z.infer<typeof ChatWindow>) {
    const access = this.chatAccess(d, action.ticket), slots = dialogues(this.deps.db);
    if (action.action === "inspect") return { window: null, offer: slots.inspect(access, action.code) };
    if (action.action === "clear") slots.clear(access, action.version);
    // Older clients without a preview version receive a conflict and must review the offer again.
    if (action.action === "take") slots.take(access, action.code, action.version ?? "");
    if (action.action === "extend") slots.extend(access, action.version);
    const history = action.action === "history" ? slots.history(access, action.version) : undefined;
    const code = action.action === "share" ? slots.share(access, action.version) :
      action.action === "link" ? slots.link(access, action.version) : undefined;
    this.audit(d, "chat." + action.action, "accepted");
    return { window: slots.read(access) ?? null, code, history };
  }
  private async talk(d: Device, command: string, action: Extract<Intent, { op: "chat" }>): Promise<Result> {
    if (!this.deps.chat || !action.confirmed) deny();
    const access = this.chatAccess(d, action.ticket);
    const current = action.context ? dialogues(this.deps.db).begin(access, action.context, action.prompt) : undefined;
    const signal = AbortSignal.any([d.controller.signal, this.content.signal, AbortSignal.timeout(60_000)]);
    const valid = () => !signal.aborted && access.live() && (!current || current.valid());
    this.finish(command, { state: "planning" });
    try {
      const understood: { suggestion?: ConversationSuggestion } = {};
      const reply = await this.deps.chat(access.dotId, action.prompt, action.detailed, command, signal, valid, current?.history,
        action.understand ? next => { understood.suggestion = next; } : undefined);
      if (!valid()) deny();
      const suggestion = understood.suggestion;
      const chatVersion = current?.finish(reply);
      const chatExpires = current ? dialogues(this.deps.db).read(access)?.expires : undefined;
      if (!action.recover) {
        this.audit(d, "chat", "accepted", command);
        this.finish(command, { state: "accepted" });
        return { state: "accepted", reply, chatVersion, chatExpires, ...(suggestion ? { suggestion } : {}) };
      }
      const expires = Math.min(Date.now() + 15 * 60_000, d.expires, chatExpires ?? Infinity);
      const result: Result = { state: "accepted", reply, chatTicket: action.ticket, answerExpires: expires, chatVersion, chatExpires };
      const receipt = this.receipts.get(command)!;
      if (receipt.answerForgotten) return this.finish(command, { state: "accepted" });
      // Keep the full answer volatile and recheck its original grant on every read.
      // Window answers disappear when cleared, superseded, unlinked or revoked.
      receipt.answer = { ticket: action.ticket, expires, result, valid: () => access.live() && this.deps.redact(reply) === reply && !sensitiveAnswer(reply) &&
        (!chatVersion || dialogues(this.deps.db).read(access)?.version === chatVersion) };
      receipt.answer.timer = setTimeout(() => this.dropAnswer(receipt), Math.max(0, expires - Date.now()));
      receipt.answer.timer.unref();
      this.audit(d, "chat", "accepted", command);
      this.finish(command, { state: "accepted" });
      // Suggestions are fresh, advisory UI data. Neither retrying the command
      // nor recovering its answer replays a suggested next step.
      const recovered = this.receipt(d, command.split(":").at(-1)!, true);
      return { ...recovered, ...("reply" in recovered && recovered.reply && suggestion ? { suggestion } : {}) };
    } catch { return deny("未得到可用回答，请核对权限和用量。"); }
    finally { current?.cancel(); }
  }
  private async preview(d: Device, command: string, action: Extract<Intent, { op: "plan" }>): Promise<Result> {
    const chief = this.chief();
    const target = this.targets(d).find(t => t.id === action.target);
    if (!chief || !this.deps.plan || !target || !this.selectable(d, target) || !d.permissions.includes("plan") || chief.key !== d.chief) deny();
    const signal = AbortSignal.any([this.content.signal, d.controller.signal,
      AbortSignal.timeout(Math.max(0, Math.min(60000, d.expires - Date.now())))]);
    const valid = () => this.live(d) && !signal.aborted && this.chief()?.key === d.chief &&
      this.targets(d).some(t => t.id === target.id && this.selectable(d, t));
    this.finish(command, { state: "planning" });
    let proposal: Proposal;
    try {
      proposal = await this.deps.plan(action.prompt, command, target.scope, signal, valid, chief.id);
    } catch { deny("总 Dot 未返回有效提案，请核对状态与用量。未创建任务。"); }
    if (!valid()) deny();
    // 不向浏览器转交模型指定的收件人、资源或任何授权信息。只短暂保留本设备最后一次提案。
    const draft = { ...remotePlan(proposal), target: target.id };
    this.drafts.set(d.id, { command, draft, expires: Date.now() + 180_000,
      origin: { dotId: chief.id, sessionId: chief.sessionId, generation: chief.generation } });
    this.audit(d, "plan", "accepted", command, target.id, target.machine);
    this.finish(command, { state: "accepted" });
    return { state: "accepted", draft };
  }
  private decisionSummary(d: Device, target: Target, order: WorkOrder | null, action: Decision) {
    const lines = ["私网设备 " + d.label + " · " + d.id.slice(0, 8)];
    if (action.op === "dot") {
      lines.push("恢复整个 Dot · " + this.deps.store.get("dots", action.id)?.name + " · " + action.id,
        "将唤醒全部入口的积压工作，包括此设备不可见的任务。可能恢复巡检、调用模型和产生费用。");
    } else {
      if (!order) deny();
      if (action.op === "respond") {
        const request = this.deps.store.get("requests", action.request);
        const card = request && this.pending(d, this.targets(d), request, Number(action.ticket.split(".")[0]));
        if (!card || !card.approval || !card.needsVerification || card.ticket !== action.ticket) deny();
        const summary = lines.concat(this.targetLabel(target, d), order.id, "版本 " + action.revision,
          "批准原审批 " + action.request, card.summary).join("\n");
        if (noSecrets.test(summary) || this.deps.redact(summary) !== summary) deny("无法完整显示操作依据，请在主控核对");
        return summary;
      }
      lines.push(this.targetLabel(target, d), order.id, "版本 " + action.revision, order.title);
      if (action.op === "request") {
        const rt = listRuntimes(this.deps.store, this.deps.clock.now()).find(r => r.id === action.runtime);
        if (!rt) deny("执行器已变化，请重新核对");
        const model = runtimeDefaultModel(rt, this.deps.store.settings().codex.defaultModel);
        lines.push(order.description, order.managed!.criteria.map(c => c.title).join("\n"), action.runtime, "模型 · " + (model ?? "驱动默认模型"),
          (action.preset === "workspace_write" ? "允许工作区写入" : "只读") + " · 执行器断网 · 预算 USD " + order.budget.costUsd,
          action.reserveUsd ? "预留 USD " + action.reserveUsd + "，实际费用可能更高" : "无预留");
        if (action.stepId) lines.push("仅派发步骤 " + action.stepId + " · " + order.plan.find(s => s.id === action.stepId)?.title);
      } else if (action.op === "confirmStep") {
        const attempt = remoteStepAttempt(this.deps.store, order);
        if (!attempt) deny();
        lines.push("核对步骤 " + action.stepId + " · " + order.plan.find(s => s.id === action.stepId)?.title,
          "轮次 " + attempt.turnId + " · " + attempt.status,
          [attempt.report, attempt.checkRunId, attempt.checkStatus, attempt.proofHead, attempt.checkTree].filter(Boolean).join(" · "),
          action.failure ? "失败 · " + action.failure : "确认通过，允许后续步骤");
      } else {
        const criterion = order.managed!.criteria.find(c => c.id === action.criterionId)!;
        lines.push("人工验收 " + criterion.id + " · " + criterion.title, action.status === "passed" ? "通过" : "失败",
          action.evidence, "通过全部验收项会结束任务。");
      }
    }
    const summary = lines.join("\n");
    if (noSecrets.test(summary) || this.deps.redact(summary) !== summary) deny("无法完整显示操作依据，请在主控核对");
    return summary;
  }
  async submit(d: Device, id: string, action: Intent): Promise<Result> {
    if (!this.live(d)) deny();
    if (/odchat-[a-f0-9-]{30,}/i.test(JSON.stringify(action))) deny("交接码只能用于接收临时问答");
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
      if (action.op === "chat") return await this.talk(d, command, action);
      if (action.op === "plan") return await this.preview(d, command, action);
      const { signal } = this.content;
      const { body, target, order, stamp } = this.prepare(d, action);
      const valid = () => {
        try { return !signal.aborted && this.live(d) && this.prepare(d, action).stamp === stamp; }
        catch { return false; }
      };
      if (action.op === "request" || action.op === "review" || action.op === "confirmStep" ||
          (action.op === "dot" && action.choice === "resume") ||
          (action.op === "respond" && action.choice === "approve" && this.pending(d, this.targets(d),
            this.deps.store.get("requests", action.request)!, Number(action.ticket.split(".")[0]))?.needsVerification)) {
        if (this.deps.vault.mode() !== "passphrase" || this.approvals.size >= 32) deny("主控暂不能核验");
        const expires = Date.now() + 180000;
        const key = randomUUID();
        const summary = this.decisionSummary(d, target, order, action);
        this.approvals.set(key, { id: key, command, body, target, action, summary, device: d, expires, context: stamp, valid: () => Date.now() < expires && valid() });
        this.audit(d, action.op, "待本人验证", command, action.id, action.op === "dot" ? "" : target.machine, order?.managed?.revision);
        return this.finish(command, { state: "pending" });
      }
      const proposal = action.op === "register" ? this.drafts.get(d.id)?.draft : undefined;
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
      const remaining = action.op === "register" ? selectRemotePlan(this.drafts.get(d.id)!.draft,
        action.assignments.map((a, i) => ({ ...a, index: a.index ?? i })), action.answers)!.remaining : undefined;
      const result = await this.commit(d, command, body, action, target, valid);
      if (action.op === "register" && result.state === "accepted" && proposal && !signal.aborted) {
        const order = result.order && this.deps.store.get("workOrders", result.order);
        const members = order && order.managed?.members;
        const registered = action.assignments.flatMap((a, i) => members?.[i] ? [{ index: a.index ?? i, order: members[i]! }] : []);
        if (remaining?.length) this.receipts.get(command)!.pendingPlan = {
          plan: proposal, registered, expires: Date.now() + 180_000 };
        return this.finish(command, { ...result, remaining, registered });
      }
      return result;
    } catch (e) {
      this.finish(command, { state: "rejected" });
      this.audit(d, action.op, e instanceof HttpError ? e.message : "拒绝", command);
      throw e;
    }
  }
  private continuationStore() { return new RemoteContinuations(this.deps.db, this.deps.vault, this.deps.store); }
  private continuationAccess(d: Device): ContinuationAccess {
    if (!this.live(d) || !d.permissions.includes("create") || !d.permissions.includes("plan") ||
        !d.chief || d.chief !== this.chief()?.key) deny("请重新配对并核对登记和总 Dot 权限");
    return { source: "console:" + d.id, channel: "console",
      visible: order => this.live(d) && !!inScope(this.deps.store, this.targets(d), order),
      chief: id => this.live(d) && this.chief()?.id === id && d.chief === this.chief()?.key };
  }
  async continuations(d: Device, action: z.infer<typeof ContinuationAction>) {
    const access = this.continuationAccess(d), saved = this.continuationStore();
    const display = (view: ReturnType<RemoteContinuations["read"]>) => ({ id: view.id, version: view.version,
      expires: view.expires, busy: view.busy, goalId: view.draft.goalId, title: view.draft.title,
      questions: view.draft.questions, items: view.draft.items });
    if (action.action === "list") return { drafts: saved.list(access) };
    if (action.action === "read") return display(saved.read(action.id, access));
    if (action.action === "save") {
      const receipt = this.receipts.get("cmd:console:" + d.id + ":" + action.receipt);
      const pending = receipt?.pendingPlan;
      if (!pending || pending.expires <= Date.now() || receipt?.result.state !== "accepted") deny("原登记回执已失效，请重新核对");
      return display(saved.save(pending.plan, pending.registered, access, action.shared));
    }
    if (action.action === "remove") { saved.remove(action.id, action.version, access); return { removed: true }; }
    if ([...action.answers, ...action.globalAnswers].some(a => this.deps.redact(a) !== a || sensitiveAnswer(a))) deny("请勿填写密钥或验证口令");
    const t = this.targets(d).find(t => t.id === action.target);
    const owner = t && this.deps.store.get("dots", t.dotId);
    if (!t || !owner || !this.selectable(d, t) || action.budget > d.maxUsd) deny();
    const expectedRemoteTarget = remoteTarget(this.deps.store, t.scope);
    if (expectedRemoteTarget === null) deny();
    const payload = saved.prepare(action.id, action.version, access, action.index, action.answers, action.globalAnswers,
      { dotId: t.dotId, scope: t.scope, expectedRemoteTarget, budgetUsd: action.budget, title: "待核对", description: "待核对", criteria: ["待核对"] },
      owner.contextGeneration ?? 1);
    const command = "cmd:console:" + d.id + ":append:" + action.command;
    saved.reserve(action.id, action.version, command, action.index, access);
    const signal = this.content.signal;
    const valid = () => {
      try { const current = this.continuationAccess(d); return !signal.aborted && saved.reserved(action.id, command, current) &&
        this.targets(d).some(target => target.id === t.id && this.selectable(d, target)) &&
        remoteTarget(this.deps.store, t.scope) === expectedRemoteTarget; } catch { return false; }
    };
    const result = await this.deps.bus.submitGuarded({ actor: "user", issuedAt: this.deps.clock.now(), commandId: command,
      body: { type: "goal.extend", payload } }, valid);
    if (result.status === "rejected") saved.rejected(action.id, command);
    if (!this.live(d)) deny();
    const view = saved.read(action.id, this.continuationAccess(d));
    const order = result.status === "accepted" ? (result.result as { workOrderId: string }).workOrderId : undefined;
    if (order) { recordOrderSources(this.deps.db, [order], "console"); this.audit(d, "create", "accepted", command, order, t.machine, 1); }
    return { state: result.status, order, continuation: display(view) };
  }
  private deviceApprovals(d: Device): Approval[] {
    if (!this.live(d) || !d.permissions.includes("verify") || !d.key?.trusted || this.deps.vault.mode() !== "passphrase") return [];
    const list = [...this.approvals.values()].filter(a => a.device === d && a.valid());
    for (const bot of this.deps.messaging?.().dispatchVerifications() ?? []) {
      try {
        const original = bot.body;
        let action: Decision;
        if (original.type === "work_order.dispatch") {
          const { workOrderId: id, revision, runtimeId: runtime, preset, reserveUsd, stepId } = original.payload;
          action = { op: "request", id, revision, runtime, preset, reserveUsd, stepId };
        } else if (original.type === "work_order.review") {
          const { workOrderId: id, revision, criterionId, status, evidence } = original.payload;
          if (status !== "passed" && status !== "failed") continue;
          action = { op: "review", id, revision, criterionId, status, evidence };
        } else if (original.type === "work_order.control" && original.payload.action === "confirm_step") {
          const { workOrderId: id, revision, stepId, turnId, failure } = original.payload;
          action = { op: "confirmStep", id, revision, stepId, turnId, failure };
        } else if (original.type === "request.respond") {
          if (original.payload.by !== "user" || original.payload.optionId !== "approve" || original.payload.text !== null) continue;
          const request = this.deps.store.get("requests", original.payload.requestId);
          const card = request && this.pending(d, this.targets(d), request, bot.expires);
          if (!card?.approval || !card.needsVerification) continue;
          action = { op: "respond", id: card.id, revision: card.revision, request: card.request, ticket: card.ticket, choice: "approve" };
        } else if (original.type === "dot.resume") {
          const control = this.dotControl(d, original.payload.dotId);
          if (!control || control.choice !== "resume") continue;
          action = { op: "dot", id: control.id, ticket: control.ticket, choice: "resume" };
        } else continue;
        if (!Intent.safeParse(action).success) continue;
        const { stamp, target, body } = this.prepare(d, action);
        if (!bot.valid() || body.type !== original.type || target.dotId !== bot.dotId) continue;
        if (original.type === "request.respond" && fingerprint(body) !== fingerprint(original)) continue;
        const schema = original.type === "work_order.dispatch" ? OrderDispatch :
          original.type === "work_order.review" ? OrderReview : original.type === "work_order.control" ? OrderControl : null;
        if (schema && fingerprint(schema.parse(body.payload)) !== fingerprint(schema.parse(original.payload))) continue;
        const valid = () => {
          try { return bot.valid() && this.prepare(d, action).stamp === stamp; } catch { return false; }
        };
        const source = bot.id.startsWith("telegram.") ? "Telegram" : "QQ";
        const summary = source + " 本人私聊 · " + bot.id.split(".")[1] + "\n" +
          (action.op === "dot" ? "" : this.targetLabel(target, d) + "\n") + bot.summary;
        if (this.deps.redact(summary) !== summary) continue;
        list.push({ id: bot.id, command: "", bot, device: d, body, action, target, summary, context: stamp, expires: bot.expires, valid });
      } catch { /* 任务不在本设备的当前授权内。 */ }
    }
    return list;
  }
  private stamp(d: Device, a: Approval) {
    return fingerprint([this.instance, d.id, d.key?.fingerprint, d.targets, d.permissions, d.maxUsd, d.expires,
      a.id, a.command, a.bot?.identity, a.target.id, a.body, a.context, a.summary, a.expires, this.ticketKey]);
  }
  begin(d: Device, origin: string, action: string) {
    this.clean();
    if (!this.live(d) || !d.permissions.includes("verify") || this.deps.vault.mode() !== "passphrase") deny();
    const item = this.deviceApprovals(d).find(v => v.id === action);
    if (action === "enroll" ? d.key && d.key.expires > Date.now() : !item) deny();
    const stamp = item ? this.stamp(d, item) : "enroll";
    const expires = Math.min(d.expires, item?.expires ?? Infinity, Date.now() + 120_000);
    d.prompt = challenge(origin, d.id, stamp, expires);
    return { challenge: d.prompt.challenge, rpId: d.prompt.rpId, credential: item ? d.key!.id : undefined, expires };
  }
  enroll(d: Device, origin: string, input: z.infer<typeof Enrollment>) {
    const prompt = d.prompt;
    delete d.prompt;
    if (!this.live(d) || !d.permissions.includes("verify") || !prompt || prompt.stamp !== "enroll" ||
        d.key && d.key.expires > Date.now()) deny();
    const key = candidateKey(input.proof.id, input.spki);
    verifyAssertion(key, input.proof, origin, d.id, prompt);
    d.key = { ...key, trusted: false, expires: Math.min(d.expires, Date.now() + 180_000) };
    this.audit(d, "enroll", "已证明持有凭据，待主控核对指纹");
  }
  async trust(input: Extract<ConsoleAdmin, { action: "trust" }>, session: () => boolean) {
    const d = [...this.devices.values()].find(v => v.id === input.id);
    const key = d?.key;
    if (!d || !key || key.trusted || key.expires <= Date.now() || key.fingerprint !== input.fingerprint ||
        !this.live(d) || !d.permissions.includes("verify") || !session()) deny();
    await this.deps.vault.verifyBotOwner(input.passphrase);
    if (d.key !== key || key.trusted || key.expires <= Date.now() || !session() || !this.live(d)) deny();
    key.trusted = true;
    key.expires = d.expires;
    this.audit(d, "trust", "主控已核对并信任通行密钥");
  }
  async confirm(d: Device, origin: string, input: z.infer<typeof Confirmation>) {
    const prompt = d.prompt;
    delete d.prompt;
    const a = this.deviceApprovals(d).find(v => v.id === input.action);
    if (!prompt || !a || !d.key?.trusted || prompt.stamp !== this.stamp(d, a) || !a.valid()) deny();
    if (a.bot && this.receipts.size >= 5000) deny();
    // 与主控核验共享同一待办。在任何异步调用之前消费，失败也不能重复使用。
    const notify = a.bot?.consume();
    if (a.bot) {
      a.command = "cmd:console:" + d.id + ":" + randomUUID();
      this.receipts.set(a.command, { digest: fingerprint(a.action), result: { state: "pending" }, botAudience: a.bot.audience });
    } else this.approvals.delete(a.id);
    const receipt = this.receipts.get(a.command)!;
    let ok = false;
    try {
      verifyAssertion(d.key, input.proof, origin, d.id, prompt);
      if (a.action.op === "request" || a.action.op === "respond") receipt.dispatch = a.target.id;
      if (a.action.op === "respond") receipt.inbox = true;
      this.audit(d, "verify", (a.bot ? "私聊" : "设备") + a.action.op + "已核验", a.command, a.action.id,
        a.action.op === "dot" ? "" : a.target.machine, a.action.op === "dot" ? undefined : a.action.revision);
      const result = await this.commit(d, a.command, a.body, a.action, a.target,
        () => this.live(d) && !!d.key?.trusted && Date.now() < prompt.expires && a.valid());
      ok = result.state === "accepted";
      return result;
    } catch (e) {
      delete receipt.dispatch;
      this.finish(a.command, { state: "rejected" });
      this.audit(d, "verify", "验证或提交失败", a.command);
      throw e;
    } finally { notify?.(ok); }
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
      if (a.action.op === "request" || a.action.op === "respond") this.receipts.get(a.command)!.dispatch = a.target.id;
      if (a.action.op === "respond") this.receipts.get(a.command)!.inbox = true;
      const result = await this.commit(a.device, a.command, a.body, a.action, a.target, () => a.valid() && session());
      if (result.state !== "accepted") throw new HttpError("conflict", "操作未生效，请重新核对当前状态");
      return result;
    } catch (e) {
      const receipt = this.receipts.get(a.command);
      if (receipt) delete receipt.dispatch;
      this.finish(a.command, { state: "rejected" });
      this.audit(a.device, "verify", "主控验证失败", a.command);
      throw e;
    }
  }
  private async commit(d: Device, command: string, body: CommandBody, action: Exclude<Intent, { op: "plan" | "chat" }>, target: Target, valid: () => boolean) {
    const result = await this.deps.bus.submitGuarded({ actor: "user", commandId: command, issuedAt: this.deps.clock.now(), body }, valid);
    const state = result.status === "accepted" ? "accepted" : "rejected";
    const ids = result.status === "accepted" ? (result.result as { workOrderIds?: string[] })?.workOrderIds : undefined;
    const creating = action.op === "create" || action.op === "register";
    const order = creating ? ids?.[0] : action.op === "dot" ? undefined : action.id;
    if (creating && ids?.length) recordOrderSources(this.deps.db, ids, "console");
    if (action.op === "register" && ids?.length) {
      const targets = this.targets(d);
      ids.forEach((id, i) => this.audit(d, "create", state, command, id,
        targets.find(t => t.id === action.assignments[i]?.target)?.machine, 1));
    } else if (action.op === "dot") this.audit(d, "dot." + action.choice, state, command, action.id);
    else this.audit(d, action.op, state, command, order, target.machine, creating ? 1 : action.revision);
    if (state !== "accepted") delete this.receipts.get(command)?.dispatch;
    if (!this.live(d)) deny();
    return this.finish(command, { state, order });
  }
}
