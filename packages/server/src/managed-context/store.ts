// SPDX-License-Identifier: GPL-3.0-or-later
import { randomUUID } from "node:crypto";
import { WORK_ORDER_OPEN, type ManagedAddress, type ManagedBinding, type ManagedContextView, type ManagedMemory, type ManagedMemoryAction } from "@opendots/contracts";
import { managedBinding, sha256Hex } from "@opendots/core";
import type { Db } from "../db/database.ts";
import { HttpError } from "../http/errors.ts";
import { matchesAll, searchTerms } from "../memory/search.ts";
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

  private visible(b: ManagedBinding, id: string | null = null): ManagedMemory[] {
    return this.db.all<ManagedMemory>(`SELECT id, layer, title, body, source_id AS sourceId
      FROM managed_memories WHERE dot_id=? AND generation=? AND
      ((layer='task' AND audience_id=?) OR (layer='resource' AND audience_id=?) OR
       (layer IN ('personal','role') AND audience_id=?)) AND (? IS NULL OR id=?) ORDER BY rowid DESC`,
      b.dotId, b.generation, b.sessionId, b.scopeId, b.dotId, id, id);
  }

  read(dotId: string, address: ManagedAddress, q = "", beforeId?: string): ManagedContextView {
    const b = this.binding(dotId, address);
    const terms = searchTerms(q);
    const memories = b.audience ? [] : this.visible(b).filter(m => matchesAll({ ...m, description: "" }, terms)).slice(0, 100);
    const rows = this.store.find("deliveries", { dotId, sessionId: b.sessionId }, { orderBy: "createdAt" });
    const end = beforeId ? rows.findIndex(row => row.id === beforeId) + 1 : rows.length;
    const messages: ManagedContextView["messages"] = rows.slice(Math.max(0, end - 100), end)
      .filter(row => row.managed?.sessionId === b.sessionId && row.status === "delivered")
      .map(row => ({
        id: row.id, text: row.text,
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
      const id = action.kind === "delete" ? action.id : randomUUID();
      if (action.kind === "delete") {
        if (!this.visible(b, id).length) throw new HttpError("not_found", "找不到可访问的记忆");
        this.db.run("DELETE FROM managed_memories WHERE id=?", id);
      } else {
        if (this.visible(b).length >= 500) throw new HttpError("limit_exceeded", "当前范围记忆已满");
        const source = action.kind === "share" ? this.visible(b, action.sourceId)[0] : null;
        if (action.kind === "share" && (!source || source.sourceId || !action.confirmed)) {
          throw new HttpError("not_found", "找不到可共享的记忆");
        }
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
