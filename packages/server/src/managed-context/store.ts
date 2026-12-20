// SPDX-License-Identifier: GPL-3.0-or-later
import { randomUUID } from "node:crypto";
import { WORK_ORDER_OPEN, type ManagedAddress, type ManagedBinding, type ManagedContextView, type ManagedMemory, type ManagedMemoryAction } from "@opendots/contracts";
import { managedBinding, sha256Hex } from "@opendots/core";
import type { Db } from "../db/database.ts";
import { HttpError } from "../http/errors.ts";
import { canUseFts, ftsQuery, matchesAll, searchTerms } from "../memory/search.ts";
import type { ReadStore } from "../types.ts";

/** 一个数据库对应一个个人实例。当前只支持本机本人，每份共享副本仅该专业 Dot 可用。 */
export class ManagedContexts {
  private readonly db: Db;
  private readonly store: ReadStore;
  private readonly redact: (text: string) => string;

  constructor(db: Db, store: ReadStore, redact: (text: string) => string) {
    this.db = db;
    this.store = store;
    this.redact = redact;
  }

  private binding(dotId: string, address: ManagedAddress): ManagedBinding {
    const dot = this.store.get("dots", dotId);
    const binding = dot && managedBinding(this.store, dot, address);
    if (!binding) throw new HttpError("not_found", "找不到可访问的会话");
    return binding;
  }

  pending() {
    return this.db.all<{ id: string }>("SELECT delivery_id AS id FROM managed_pending ORDER BY rowid");
  }

  discard(id: string) {
    this.db.run("DELETE FROM managed_pending WHERE delivery_id=?", id);
  }

  history(dotId: string, address: ManagedAddress, id: string) {
    const b = this.binding(dotId, address);
    if (b.audience || !this.visible(b, id).length) throw new HttpError("not_found", "找不到可访问的记忆");
    return this.db.all<Pick<ManagedMemory, "title" | "body" | "version">>(
      "SELECT title,body,version FROM managed_memory_history WHERE memory_id=? ORDER BY version DESC", id);
  }

  private visible(b: ManagedBinding, id: string | null = null, terms: string[] = []): ManagedMemory[] {
    const indexed = terms.length > 0 && canUseFts(terms);
    return this.db.all<ManagedMemory>(`SELECT id, layer, title, body, version, source_id AS sourceId
      FROM managed_memories WHERE dot_id=? AND generation=? AND
      ((layer='task' AND audience_id=?) OR (layer='resource' AND audience_id=?) OR
       (layer IN ('personal','role') AND audience_id=?)) AND (? IS NULL OR id=?)
      ${indexed ? "AND id IN (SELECT memory_id FROM managed_memory_fts WHERE managed_memory_fts MATCH ?)" : ""}
      ORDER BY rowid DESC`,
      b.dotId, b.generation, b.sessionId, b.scopeId, b.dotId, id, id, ...(indexed ? [ftsQuery(terms)] : []));
  }

  read(dotId: string, address: ManagedAddress, q = "", beforeId?: string): ManagedContextView {
    const b = this.binding(dotId, address);
    const terms = searchTerms(q);
    const memories = b.audience ? [] : this.visible(b, null, terms).filter(m => matchesAll({ ...m, description: "" }, terms)).slice(0, 100);
    const rows = this.store.find("deliveries", { dotId, sessionId: b.sessionId }, { orderBy: "createdAt" });
    const end = beforeId ? rows.findIndex(row => row.id === beforeId) + 1 : rows.length;
    const replied = new Set(rows.slice(Math.max(0, end - 100), end)
      .filter(r => r.status === "delivered" && r.managed?.sessionId === b.sessionId)
      .map(r => r.attrs.reply_to).filter(Boolean));
    const requestState = (id: string) => {
      if (beforeId || b.audience || replied.has(id)) return undefined;
      const turn = this.store.get("dotTurns", "managed:" + id);
      if (turn) return turn.endedAt ? "unknown" as const : "started" as const;
      return this.db.get("SELECT 1 FROM managed_pending WHERE delivery_id=?", id) ? "queued" as const : "skipped" as const;
    };
    const messages: ManagedContextView["messages"] = rows.slice(Math.max(0, end - 100), end)
      .filter(row => row.managed?.sessionId === b.sessionId && row.status === "delivered")
      .map(row => ({
        id: row.id, text: row.text,
        ...(row.kind === "user_message" && { requestState: requestState(row.id) }),
        kind: row.kind === "user_message" ? "user" : row.attrs.reply_to ? "reply" : row.source === "agent" ? "report" : "wake",
      }));
    return { ...b, itemId: b.workOrderId, memories, messages };
  }

  change(dotId: string, address: ManagedAddress, commandId: string, action: ManagedMemoryAction): { id: string } {
    return this.db.tx(() => {
      const b = this.binding(dotId, address);
      if (b.audience) throw new HttpError("forbidden", "私聊不能操作受管记忆");
      const fingerprint = sha256Hex(JSON.stringify([b.sessionId, action]));
      const receipt = this.db.get<{ fingerprint: string; id: string }>(
        "SELECT fingerprint, memory_id AS id FROM managed_memory_receipts WHERE command_id=?", commandId);
      if (receipt) {
        if (receipt.fingerprint !== fingerprint) throw new HttpError("conflict", "命令编号已被使用");
        return { id: receipt.id };
      }
      const order = this.store.get("workOrders", b.workOrderId)!;
      if (action.kind !== "delete" && (!WORK_ORDER_OPEN.includes(order.status) || order.managed?.paused)) {
        throw new HttpError("invalid_state", "当前任务不能保存或共享记忆");
      }
      const id = "id" in action ? action.id : randomUUID();
      if (action.kind === "delete") {
        if (!this.visible(b, id).length) throw new HttpError("not_found", "找不到可访问的记忆");
        this.db.run("DELETE FROM managed_memories WHERE id=?", id);
      } else if (action.kind === "edit" || action.kind === "restore") {
        const old = this.visible(b, id)[0];
        if (!old) throw new HttpError("not_found", "找不到可访问的记忆");
        if (old.version !== action.version) throw new HttpError("conflict", "记忆已更新，请重新核对");
        const next = action.kind === "edit" ? action : this.history(dotId, b, id).find(h => h.version === action.from);
        if (!next) throw new HttpError("not_found", "找不到这个历史版本");
        const title = this.redact(next.title);
        const body = this.redact(next.body);
        if (title !== old.title || body !== old.body) {
          this.db.run("INSERT INTO managed_memory_history VALUES (?,?,?,?)", id, old.version, old.title, old.body);
          this.db.run("DELETE FROM managed_memory_history WHERE memory_id=? AND version<=?", id, old.version - 20);
          this.db.run("UPDATE managed_memories SET title=?, body=?, version=version+1 WHERE id=?", title, body, id);
        }
      } else {
        if (this.visible(b).length >= 500) throw new HttpError("limit_exceeded", "当前范围记忆已满");
        const source = action.kind === "share" ? this.visible(b, action.sourceId)[0] : null;
        if (action.kind === "share" && (!source || source.sourceId || !action.confirmed)) {
          throw new HttpError("not_found", "找不到可共享的记忆");
        }
        if (action.kind === "share" && source?.version !== action.sourceVersion)
          throw new HttpError("conflict", "来源记忆已变化，请重新预览并确认共享");
        const audience = action.layer === "task" ? b.sessionId : action.layer === "resource" ? b.scopeId : dotId;
        this.db.run(`INSERT INTO managed_memories (id,dot_id,generation,layer,audience_id,source_id,title,body)
          VALUES (?,?,?,?,?,?,?,?)`, id, dotId, b.generation, action.layer, audience, source?.id ?? null,
          this.redact(action.title), this.redact(action.body));
      }
      this.db.run("INSERT INTO managed_memory_receipts (command_id,fingerprint,memory_id) VALUES (?,?,?)", commandId, fingerprint, id);
      return { id };
    });
  }
}
