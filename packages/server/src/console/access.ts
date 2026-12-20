// SPDX-License-Identifier: GPL-3.0-or-later
import { dependenciesReady, workOrderCost } from "@opendots/core";
import { randomBytes, randomUUID } from "node:crypto";
import { z } from "zod";
import { WORK_ORDER_TERMINAL, type CommandBody, type ConsoleAdmin, type ConsoleAudit, type ConsoleInfo,
  type ConsolePermission, type WorkOrder } from "@opendots/contracts";
import type { Clock, ReadStore } from "../types.ts";
import type { Db } from "../db/database.ts";
import type { VaultManager } from "../secrets/manager.ts";
import type { CommandBus } from "../bus/command-bus.ts";
import { HttpError } from "../http/errors.ts";
import { fingerprint, inScope, resources, type Target } from "./resources.ts";

export interface ConsoleDeps {
  db: Db; store: ReadStore; clock: Clock; vault: VaultManager; bus: CommandBus;
  redact(text: string): string;
  open(): boolean;
}

const uid = z.string().min(1).max(256);
const body = z.string().trim().min(1).max(4000);
const criteria = z.array(z.string().trim().min(1).max(600)).min(1).max(12);
const address = { id: uid, revision: z.int().positive() };
export const Intent = z.discriminatedUnion("op", [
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
};
type Approval = {
  id: string; expires: number; summary: string; device: Device; command: string;
  body: CommandBody; valid(): boolean; target: Target; action: Intent;
};
type Result = { state: "accepted" | "pending" | "rejected" | "unknown"; order?: string };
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
  private receipts = new Map<string, { digest: string; result: Result }>();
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
    for (const [key, d] of this.devices) if (d.expires <= now) this.devices.delete(key);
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
    return !!device && this.live(device) && device.permissions.includes("request") &&
      this.targets(device).some(t => t.dotId === dotId && t.scope.kind !== "materials");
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
  close() {
    this.active = false;
    this.invite = undefined;
    for (const d of this.devices.values()) this.audit(d, "stop", "入口已关闭");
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
    candidate.device = { id: candidate.id, label: candidate.label, last: Date.now(), expires: Date.now() + input.hours * 3600000,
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
    for (const [k, d] of this.devices) if (d.id === id) { this.devices.delete(k); this.audit(d, "revoke", "已撤销"); }
    for (const [k, p] of this.waiting) if (p.id === id) { this.waiting.delete(k); this.audit(p, "reject", "已拒绝"); }
    this.clean();
  }
  authenticate(token: string) {
    const d = this.devices.get(fingerprint(token));
    if (!d || !this.live(d)) throw new HttpError("unauthorized", "请重新配对");
    d.last = Date.now();
    return d;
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
      const agent = m.agentId && store.get("agents", m.agentId);
      const source = this.deps.db.get<{ label: string }>(
        "SELECT label FROM console_audit WHERE operation='create' AND target=? AND outcome='accepted' ORDER BY seq DESC LIMIT 1", w.id);
      return [{
        id: w.id, title: redact(w.title), target: t.id, revision: m.revision, status: w.status, paused: m.paused,
        closed: WORK_ORDER_TERMINAL.includes(w.status), spent: workOrderCost(store, w.id), budget: w.budget.costUsd, source: source?.label ?? "主控或其他入口",
        agent: agent && agent.workOrderId === w.id && agent.dotId === w.dotId ? agent.status : null,
        accepted: !!m.accepted, blocked: !!m.blockedBy,
        ready: !m.blockedBy && dependenciesReady(store, m), reserve: m.goalBudgetUsd !== undefined, strict: !!m.strictBudget,
        criteria: m.criteria.map(c => ({ title: redact(c.title), status: c.status, evidence: c.evidence && redact(c.evidence).slice(0, 500) })),
      }];
    });
    return {
      label: this.label, instance: this.instance, device: d.label, at: Date.now(), expires: d.expires, maxUsd: d.maxUsd,
      permissions: d.permissions, orders, targets: targets.map(t => ({ id: t.id, label: redact(t.label), ready: t.ready,
        runtimes: d.permissions.includes("request") ? t.runtimes.map(r => ({ id: r.id, name: redact(r.name) })) : [] })),
    };
  }
  private prepare(d: Device, action: Intent) {
    if (!this.live(d)) deny();
    const targets = this.targets(d);
    let body: CommandBody;
    let target: Target;
    let order: WorkOrder | null = null;
    if (action.op === "create") {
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
      const permission = action.op === "request" || action.op === "revise" || action.op === "accept" ? action.op : "control";
      if (!d.permissions.includes(permission)) deny();
      if (action.op !== "pause" && action.op !== "cancel" &&
        (!target.ready || !order.budget.costUsd || order.budget.reached || workOrderCost(this.deps.store, order.id) >= order.budget.costUsd || order.budget.costUsd > d.maxUsd)) deny("机器未就绪或预算不符");
      if (action.op === "request") {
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
        body = { type: "work_order.cancel", payload: { workOrderId: order.id, by: "user", dotId: null, reason: "已配对的设备取消" } };
      } else if (action.op === "revise") {
        if (!order.managed.paused) deny("请先暂停任务");
        body = { type: "work_order.control", payload: { ...address, action: "revise", description: action.description, criteria: action.criteria } };
      } else body = { type: "work_order.control", payload: { ...address, action: action.op } };
    }
    // 内置执行器可能没有独立记录。仍绑定模型设置和密钥变化，不沿用旧批准。
    const execution = body.type === "work_order.dispatch" && [
      this.deps.store.get("agentRuntimes", body.payload.runtimeId),
      this.deps.store.settings().codex,
      this.deps.db.get("SELECT MAX(sequence) AS generation FROM events WHERE event_type IN ('secret.updated','vault.updated')"),
    ];
    const stamp = fingerprint([target.id, order, execution, this.deps.store.get("dots", target.dotId)?.contextGeneration]);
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
    return this.receipts.get("cmd:console:" + d.id + ":" + id)?.result ?? { state: "unknown" };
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
      return previous.result;
    }
    if (this.receipts.size >= 5000) deny("请在主控重启入口");
    this.receipts.set(command, { digest, result: { state: "unknown" } });
    try {
      const { body, target, order, stamp } = this.prepare(d, action);
      const valid = () => {
        try { return this.live(d) && this.prepare(d, action).stamp === stamp; }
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
      const result = await this.commit(a.device, a.command, a.body, a.action, a.target, () => a.valid() && session());
      if (result.state !== "accepted") throw new HttpError("conflict", "派发未生效，请重新核对当前状态");
      return result;
    } catch (e) {
      this.finish(a.command, { state: "rejected" });
      this.audit(a.device, "verify", "主控验证失败", a.command);
      throw e;
    }
  }
  private async commit(d: Device, command: string, body: CommandBody, action: Intent, target: Target, valid: () => boolean) {
    const result = await this.deps.bus.submitGuarded({ actor: "user", commandId: command, issuedAt: this.deps.clock.now(), body }, valid);
    const state = result.status === "accepted" ? "accepted" : "rejected";
    const order = action.op === "create" ?
      (result.status === "accepted" ? (result.result as { workOrderIds?: string[] })?.workOrderIds?.[0] : undefined) : action.id;
    this.audit(d, action.op, state, command, order, target.machine, action.op === "create" ? 1 : action.revision);
    if (!this.live(d)) deny();
    return this.finish(command, { state, order });
  }
}
