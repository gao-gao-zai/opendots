// SPDX-License-Identifier: GPL-3.0-or-later
import { createHash, randomUUID } from "node:crypto";
import { managedBinding } from "@opendots/core";
import { GoalControl, type GoalExtend, type WorkOrder, WORK_ORDER_TERMINAL } from "@opendots/contracts";
import { z } from "zod";
import type { Db } from "../db/database.ts";
import type { VaultManager } from "../secrets/manager.ts";
import type { ReadStore } from "../types.ts";
import { HttpError } from "../http/errors.ts";
import type { RemotePlan } from "./remote-plan.ts";
import { remoteGoalMembers } from "./remote-goal.ts";

const id = z.string().min(1).max(256);
const questions = z.array(z.string().trim().min(1).max(500)).max(8);
const pending = z.strictObject({ title: z.string().trim().min(1).max(160),
  description: z.string().trim().min(1).max(12000),
  criteria: z.array(z.string().trim().min(1).max(1000)).min(1).max(20),
  dependsOn: z.array(z.int().min(0).max(15)).max(15), questions: questions.optional() });
const snapshot = z.strictObject({
  goalId: id, title: z.string().max(160), revisions: GoalControl.shape.revisions,
  bindings: z.array(z.strictObject({ workOrderId: id, session: id })).min(1).max(16),
  coordinator: z.strictObject({ dotId: id, sessionId: id.nullable(), generation: z.int().positive() }),
  questions, items: z.array(z.union([z.strictObject({ registered: id }), pending])).min(2).max(16),
  shared: z.boolean(),
});
export type Continuation = z.infer<typeof snapshot>;
export type ContinuationAccess = { source: string; channel: "console" | "telegram" | "qq";
  visible(order: WorkOrder): boolean; chief(id: string): boolean };
type Row = { id: string; source: string; expires: number; nonce: string; ciphertext: string;
  command: string | null; item_index: number | null };
export type ContinuationView = { id: string; version: string; expires: number; draft: Continuation; busy: boolean };
const version = (r: Row) => createHash("sha256").update(JSON.stringify([r.nonce, r.ciphertext, r.command, r.item_index])).digest("hex");
function conflict(): never { throw new HttpError("conflict", "待办、目标版本或授权已变化，请重新读取核对。"); }

/** Caller authorizes the complete goal at every read and again at queue commit.
 * A saved draft is data, never a retained permission or a retained approval. */
export class RemoteContinuations {
  private db: Db;
  private vault: Pick<VaultManager, "encrypt" | "decrypt">;
  private store: ReadStore;
  constructor(db: Db, vault: Pick<VaultManager, "encrypt" | "decrypt">, store: ReadStore) {
    this.db = db;
    this.vault = vault;
    this.store = store;
  }
  private clean() { this.db.run("DELETE FROM remote_continuations WHERE expires<=?", Date.now()); }
  private decode(row: Row) { return snapshot.parse(JSON.parse(this.vault.decrypt(row.ciphertext, row.nonce))); }
  private group(draft: Continuation, access: ContinuationAccess) {
    const first = this.store.get("workOrders", draft.revisions[0]!.workOrderId);
    const orders = first && remoteGoalMembers(this.store, first, o => access.visible(o));
    const c = draft.coordinator, chief = this.store.get("dots", c.dotId);
    if (!orders || !chief || !access.chief(chief.id) || chief.role !== "chief" || chief.archivedAt || chief.rotating ||
        chief.compacting || chief.brain.kind !== "api" || !chief.model ||
        !["idle", "running"].includes(chief.status) || chief.currentSessionId !== c.sessionId ||
        (chief.contextGeneration ?? 1) !== c.generation ||
        orders.length !== draft.revisions.length || orders.some(o => o.managed!.goalId !== draft.goalId ||
          !draft.revisions.some(v => v.workOrderId === o.id && v.revision === o.managed!.revision) ||
          o.managed!.coordination?.coordinatorId !== c.dotId ||
          o.managed!.coordination?.origin.dotId !== c.dotId ||
          o.managed!.coordination?.origin.sessionId !== c.sessionId ||
          o.managed!.coordination?.remotePlan?.generation !== c.generation)) conflict();
    const registered = draft.items.flatMap(i => "registered" in i ? [i.registered] : []);
    if (new Set(registered).size !== registered.length || registered.length !== orders.length ||
        draft.bindings.length !== orders.length || new Set(draft.bindings.map(b => b.workOrderId)).size !== orders.length ||
        orders.some(o => !registered.includes(o.id) || !draft.bindings.some(b => b.workOrderId === o.id &&
          b.session === this.binding(o)))) conflict();
    return orders;
  }
  private binding(order: WorkOrder) {
    const dot = this.store.get("dots", order.dotId);
    const binding = dot && order.managed && managedBinding(this.store, dot,
      { workOrderId: order.id, revision: order.managed.revision });
    if (!binding) return conflict();
    return binding.sessionId;
  }
  private row(key: string) { this.clean(); return this.db.get<Row>("SELECT * FROM remote_continuations WHERE id=?", key); }
  private readRow(row: Row, access: ContinuationAccess): ContinuationView {
    let draft: Continuation;
    try { draft = this.decode(row); } catch { return conflict(); }
    if (row.source !== access.source && !draft.shared) conflict();
    // If the process stopped after an accepted command, reconcile its original
    // receipt. Never submit the old command or infer that an unknown one failed.
    if (row.command) {
      const receipt = this.store.receipt(row.command);
      if (receipt?.status === "accepted") {
        const added = (receipt.result as { workOrderId?: string } | null)?.workOrderId;
        const index = row.item_index;
        if (!added || index === null || !draft.items[index] || "registered" in draft.items[index]!) conflict();
        const old = draft.revisions;
        const order = this.store.get("workOrders", added);
        if (!order?.managed || order.managed.goalId !== draft.goalId || order.managed.revision !== 1 ||
            !order.managed.members || order.managed.members.length !== old.length + 1 ||
            old.some(v => !order.managed!.members!.includes(v.workOrderId) ||
              this.store.get("workOrders", v.workOrderId)?.managed?.revision !== v.revision)) conflict();
        draft.items[index] = { registered: added };
        draft.revisions = [...old, { workOrderId: added, revision: 1 }];
        draft.bindings.push({ workOrderId: added, session: this.binding(order) });
        this.group(draft, access);
        const sealed = this.vault.encrypt(JSON.stringify(draft));
        this.db.run("UPDATE remote_continuations SET ciphertext=?,nonce=?,command=NULL,item_index=NULL WHERE id=? AND command=?",
          sealed.ciphertext, sealed.nonce, row.id, row.command);
        row = this.row(row.id)!;
      } else if (receipt?.status === "rejected") {
        this.db.run("UPDATE remote_continuations SET command=NULL,item_index=NULL WHERE id=? AND command=?", row.id, row.command);
        row = this.row(row.id)!;
      }
    }
    this.group(draft, access);
    return { id: row.id, version: version(row), expires: row.expires, draft, busy: !!row.command };
  }
  read(key: string, access: ContinuationAccess) {
    const row = this.row(key);
    if (!row) return conflict();
    return this.readRow(row, access);
  }
  list(access: ContinuationAccess) {
    this.clean();
    return this.db.all<Row>("SELECT * FROM remote_continuations ORDER BY expires DESC LIMIT 128").flatMap(row => {
      try { const v = this.readRow(row, access); return [{ id: v.id, version: v.version, expires: v.expires,
        title: v.draft.title, remaining: v.draft.items.filter(i => !("registered" in i)).length, busy: v.busy }]; }
      catch { return []; }
    });
  }
  save(plan: RemotePlan, registered: { index: number; order: string }[], access: ContinuationAccess, shared: boolean) {
    this.clean();
    const first = registered[0] && this.store.get("workOrders", registered[0].order);
    const orders = first && remoteGoalMembers(this.store, first, o => access.visible(o));
    const coordination = first?.managed?.coordination, origin = coordination?.origin;
    if (!orders || !origin || !coordination.remotePlan || coordination.coordinatorId !== origin.dotId ||
        !registered.length || registered.length >= plan.items.length || new Set(registered.map(i => i.index)).size !== registered.length ||
        registered.some(i => !Number.isInteger(i.index) || i.index < 0 || i.index >= plan.items.length) ||
        plan.items.some((i, n) => i.dependsOn.some(p => !Number.isInteger(p) || p < 0 || p >= n))) conflict();
    const map = new Map(registered.map(i => [i.index, i.order]));
    const draft = snapshot.parse({ goalId: first!.managed!.goalId, title: plan.title,
      coordinator: { ...origin, generation: coordination.remotePlan.generation },
      revisions: orders.map(o => ({ workOrderId: o.id, revision: o.managed!.revision })),
      bindings: orders.map(o => ({ workOrderId: o.id, session: this.binding(o) })),
      // Answers are deliberately not retained; unanswered questions are reviewed again.
      questions: plan.globalQuestions ?? plan.questions,
      items: plan.items.map((item, index) => map.has(index) ? { registered: map.get(index)! } : item), shared });
    this.group(draft, access);
    if (Buffer.byteLength(JSON.stringify(draft)) > 256 * 1024) conflict();
    const existing = this.db.all<Row>("SELECT * FROM remote_continuations WHERE source=?", access.source)
      .find(row => { try { return this.decode(row).goalId === draft.goalId; } catch { return false; } });
    if (existing) {
      const view = this.readRow(existing, access);
      if (view.draft.shared !== shared && !view.busy) {
        const sealed = this.vault.encrypt(JSON.stringify({ ...view.draft, shared }));
        this.db.run("UPDATE remote_continuations SET nonce=?,ciphertext=? WHERE id=? AND command IS NULL",
          sealed.nonce, sealed.ciphertext, existing.id);
        return this.read(existing.id, access);
      }
      return view;
    }
    if ((this.db.get<{ n: number }>("SELECT COUNT(*) n FROM remote_continuations WHERE source=?", access.source)?.n ?? 0) >= 12) conflict();
    if ((this.db.get<{ n: number }>("SELECT COUNT(*) n FROM remote_continuations")?.n ?? 0) >= 128) conflict();
    const key = randomUUID(), sealed = this.vault.encrypt(JSON.stringify(draft));
    this.db.run("INSERT INTO remote_continuations(id,source,expires,nonce,ciphertext) VALUES(?,?,?,?,?)",
      key, access.source, Date.now() + 7 * 86400_000, sealed.nonce, sealed.ciphertext);
    return this.read(key, access);
  }
  prepare(key: string, expected: string, access: ContinuationAccess, index: number, answers: string[], globalAnswers: string[],
      assignment: GoalExtend["item"], ownerGeneration: number): GoalExtend {
    const view = this.read(key, access), draft = view.draft, item = draft.items[index];
    if (view.version !== expected || view.busy || !item || "registered" in item ||
        !Number.isInteger(index) || item.dependsOn.some(i => !("registered" in draft.items[i]!))) conflict();
    const answered = (qs: string[], as: string[]) => qs.length === as.length && as.every(a => !!a.trim() && a.length <= 1000);
    if (!answered(item.questions ?? [], answers) || !answered(draft.questions, globalAnswers)) conflict();
    const orders = this.group(draft, access);
    if (!orders.some(o => !WORK_ORDER_TERMINAL.includes(o.status) && !o.managed!.paused && !o.managed!.blockedBy)) conflict();
    const clarification = [...draft.questions.map((q, i) => q + "：" + globalAnswers[i]!.trim()),
      ...(item.questions ?? []).map((q, i) => q + "：" + answers[i]!.trim())];
    const description = item.description + (clarification.length ? "\n\n本人补充（仅本项）：\n" + clarification.join("\n") : "");
    if (description.length > 12000) conflict();
    const { dotId, scope, expectedRemoteTarget, budgetUsd } = assignment;
    return { goalId: draft.goalId, revisions: draft.revisions,
      conversation: { dotId: draft.coordinator.dotId, sessionId: draft.coordinator.sessionId },
      consent: { chiefId: draft.coordinator.dotId, generation: draft.coordinator.generation, confirmed: true },
      remotePlan: { channel: access.channel, generation: draft.coordinator.generation, confirmed: true },
      ownerGeneration, item: { dotId, scope, expectedRemoteTarget, budgetUsd, title: item.title, description, criteria: item.criteria },
      dependsOn: item.dependsOn.map(i => (draft.items[i] as { registered: string }).registered) };
  }
  reserve(key: string, expected: string, command: string, index: number, access: ContinuationAccess) {
    const view = this.read(key, access);
    if (view.version !== expected || view.busy || this.store.receipt(command) ||
        this.db.get("SELECT 1 FROM remote_continuations WHERE command=?", command)) conflict();
    if (!this.db.run("UPDATE remote_continuations SET command=?,item_index=? WHERE id=? AND command IS NULL AND ciphertext=?",
      command, index, key, this.row(key)!.ciphertext).changes) conflict();
  }
  // A queue guard can reject before writing any receipt. Only a definite
  // rejection releases the reservation; unknown delivery stays reconcilable.
  rejected(key: string, command: string) {
    if (this.store.receipt(command)?.status === "accepted") return;
    this.db.run("UPDATE remote_continuations SET command=NULL,item_index=NULL WHERE id=? AND command=?", key, command);
  }
  /** Guard reservation identity without replaying the stored operation. */
  reserved(key: string, command: string, access: ContinuationAccess) {
    const row = this.row(key);
    if (!row || row.command !== command) return false;
    try { const draft = this.decode(row); if (row.source !== access.source && !draft.shared) return false;
      this.group(draft, access); return true; } catch { return false; }
  }
  remove(key: string, expected: string, access: ContinuationAccess) {
    const view = this.read(key, access);
    if (view.version !== expected || view.busy) conflict();
    this.db.run("DELETE FROM remote_continuations WHERE id=?", key);
  }
  invalidateSource(source: string) { this.db.run("DELETE FROM remote_continuations WHERE source=?", source); }
  invalidateAll() { this.db.run("DELETE FROM remote_continuations"); }
}

/** Source contains only a revocable binding reference, no account/token/text. */
export const botContinuationSource = (platform: string, epoch: string) => "bot:" + platform + ":" + epoch;
export function invalidateBotContinuations(db: Db, platform: string, epoch: string) {
  db.run("DELETE FROM remote_continuations WHERE source LIKE ?", botContinuationSource(platform, epoch) + ":%");
}
