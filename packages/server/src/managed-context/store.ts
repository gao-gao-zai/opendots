// SPDX-License-Identifier: GPL-3.0-or-later
import { randomUUID } from "node:crypto";
import { decodeStepDraft, stepDraftMatches, stepPlanProblem, WORK_ORDER_OPEN, type Delivery, type ManagedAddress, type ManagedBinding, type ManagedContextView, type ManagedMemory, type ManagedMemoryAction, type MemoryShareDraft, type OwnerMemory, type OwnerMemoryPage } from "@opendots/contracts";
import { managedBinding, sha256Hex } from "@opendots/core";
import type { Db } from "../db/database.ts";
import { HttpError } from "../http/errors.ts";
import { canUseFts, ftsQuery, matchesAll, searchTerms } from "../memory/search.ts";
import type { ReadStore } from "../types.ts";

// A separate prefix keeps pre-023 Dot-wide audiences unchanged. User input never supplies a resource ID.
const resourceAudience = (b: ManagedBinding) => "scope:" + b.scopeId;
const shareTargetColumn = `CASE WHEN source_id IS NULL THEN NULL WHEN audience_id=dot_id THEN 'dot'
  WHEN audience_id LIKE 'scope:%' THEN 'resource' END AS shareTarget`;

/** 一个数据库对应一个个人实例。当前只支持本机本人，每份共享副本仅该专业 Dot 可用。 */
export class ManagedContexts {
  // Only pending preview fingerprints live in memory. Confirming consumes the token,
  // so replaying a revoked copy requires a fresh preview, including after restart.
  private readonly previews = new Map<string, string>();
  // Concrete tool-name marker, never supplied by model prose. Loss on restart is fail-closed.
  private readonly stepDraftSources = new Map<string, string>();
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
    return this.versions(id);
  }

  private versions(id: string) {
    return this.db.all<Pick<ManagedMemory, "title" | "body" | "version">>(
      "SELECT title,body,version FROM managed_memory_history WHERE memory_id=? ORDER BY version DESC", id);
  }

  // Owner-only archive. Neither the runtime nor ordinary Dot APIs can query this list.
  ownerPage(dotId: string | undefined, q: string, offset: number): OwnerMemoryPage {
    const where = dotId ? ["m.dot_id=?"] : [];
    const terms = searchTerms(q);
    where.push(...terms.map(() => "(instr(lower(m.title), lower(?)) OR instr(lower(m.body), lower(?)))"));
    const rows = this.db.all<Omit<OwnerMemory, "dotName" | "state">>(`SELECT m.id, m.dot_id AS dotId, m.generation,
      m.layer,m.title,m.body,m.version,m.source_id AS sourceId,${shareTargetColumn},o.work_order_id AS workOrderId,
      o.revision,o.session_id AS sessionId,o.scope_kind AS scopeKind,o.resource_id AS resourceId,o.source_version AS sourceVersion
      FROM managed_memories m LEFT JOIN managed_memory_origin o ON o.memory_id=m.id
      ${where.length ? "WHERE " + where.join(" AND ") : ""} ORDER BY m.rowid DESC LIMIT 31 OFFSET ?`,
      ...(dotId ? [dotId] : []), ...terms.flatMap(t => [t, t]), offset);
    return {
      more: rows.length > 30,
      items: rows.slice(0, 30).map(row => {
        const dot = this.store.get("dots", row.dotId);
        const state = dot?.archivedAt ? "archived" : !row.sessionId ? "legacy" :
          this.currentOrigin(row.dotId, row.id) ? "current" : "history";
        return { ...row, dotName: dot?.name ?? row.dotId, state, sessionId: state === "current" ? row.sessionId : null };
      }),
    };
  }

  // Even a resource shared between revisions may only be changed while its source is current.
  private currentOrigin(dotId: string, id: string) {
    const origin = this.db.get<Required<Pick<ManagedAddress, "workOrderId" | "revision" | "sessionId">>>(
      "SELECT work_order_id AS workOrderId, revision, session_id AS sessionId FROM managed_memory_origin WHERE memory_id=?", id);
    const dot = this.store.get("dots", dotId);
    const order = origin && this.store.get("workOrders", origin.workOrderId);
    return !!(origin && dot && order?.managed && !order.managed.supersededBy && !order.managed.paused &&
      !order.managed.blockedBy && WORK_ORDER_OPEN.includes(order.status) && managedBinding(this.store, dot, origin));
  }

  ownerHistory(id: string) {
    if (!this.db.get("SELECT 1 FROM managed_memories WHERE id=?", id)) throw new HttpError("not_found", "找不到记忆");
    return this.versions(id);
  }

  ownerDelete(id: string, version: number, commandId: string) {
    return this.db.tx(() => {
      const fingerprint = sha256Hex(JSON.stringify(["owner-delete", id, version]));
      const receipt = this.db.get<{ fingerprint: string }>("SELECT fingerprint FROM managed_memory_receipts WHERE command_id=?", commandId);
      if (receipt) {
        if (receipt.fingerprint !== fingerprint) throw new HttpError("conflict", "命令编号已被使用");
        return { id };
      }
      this.remove(id, version);
      this.db.run("INSERT INTO managed_memory_receipts VALUES (?,?,?)", commandId, fingerprint, id);
      return { id };
    });
  }

  private remove(id: string, version: number) {
    if (!Number.isSafeInteger(version) || version < 1) throw new HttpError("bad_request", "需要记忆版本");
    if (!this.db.run("DELETE FROM managed_memories WHERE id=? AND version=?", id, version).changes)
      throw new HttpError("conflict", "记忆已更新或删除，请刷新后重新核对");
    // A normal FTS DELETE leaves old trigrams in shadow segments. Rebuild after cascades.
    this.db.exec("INSERT INTO managed_memory_fts(managed_memory_fts) VALUES('rebuild')");
  }

  preview(dotId: string, address: ManagedAddress, draft: MemoryShareDraft) {
    const { title, body, digest } = this.candidate(dotId, address, draft);
    const preview = randomUUID();
    if (this.previews.size >= 256) this.previews.delete(this.previews.keys().next().value!);
    this.previews.set(preview, digest);
    return { title, body, preview };
  }

  private candidate(dotId: string, address: ManagedAddress, draft: MemoryShareDraft) {
    const b = this.binding(dotId, address);
    const order = this.store.get("workOrders", b.workOrderId)!;
    const source = !b.audience && this.visible(b, draft.sourceId)[0];
    if (!source || source.sourceId || !this.currentOrigin(dotId, source.id) || !WORK_ORDER_OPEN.includes(order.status) ||
        order.managed?.paused || order.managed?.blockedBy || order.managed?.supersededBy)
      throw new HttpError("not_found", "找不到可共享的记忆");
    if (source.version !== draft.sourceVersion) throw new HttpError("conflict", "来源记忆已变化，请重新预览并确认共享");
    if (draft.target === "resource" && order.managed!.scope.kind === "materials")
      throw new HttpError("bad_request", "资料任务没有可以跨单共享的项目或设备");
    const origin = this.db.get<{ workOrderId: string }>(
      "SELECT work_order_id AS workOrderId FROM managed_memory_origin WHERE memory_id=?", source.id)!;
    const original = this.store.get("workOrders", origin.workOrderId)!;
    const scope = original.managed!.scope;
    const project = scope.kind === "project" ? this.store.get("projects", scope.projectId) : null;
    const machine = scope.kind === "host" ? scope.machineId : project?.machineId;
    const identifiers = [original.title, original.id, original.managed!.goalTitle, project?.rootPath, project?.name, project?.id,
      machine, machine && this.store.get("machines", machine)?.name].filter((v): v is string => !!v).sort((a, b) => b.length - a.length);
    const clean = (text: string) => {
      let out = this.redact(text).replace(/‹secret:[^›]*›/gu, "〔密钥〕")
        .replace(/(?:https?:\/\/|[a-z]:[\\/]|[\\/])[^\s，。；]+/giu, "〔地址〕")
        .replace(/[\w.+-]+@[\w.-]+\.[a-z]+/giu, "〔邮箱〕");
      for (const value of identifiers) out = out.replaceAll(value, "〔已隐去〕");
      return out;
    };
    const { title, body } = draft.content ?? source;
    const content = { title: clean(title), body: clean(body) };
    if (content.title.length > 160 || content.body.length > 8192)
      throw new HttpError("bad_request", "脱敏后内容过长，请缩短后重试");
    const digest = sha256Hex(JSON.stringify([
      b.sessionId, source.id, source.version, draft.layer, draft.target,
      draft.target === "resource" ? resourceAudience(b) : dotId, content.title, content.body,
    ]));
    return { ...content, digest };
  }

  private visible(b: ManagedBinding, id: string | null = null, terms: string[] = []): ManagedMemory[] {
    const indexed = terms.length > 0 && canUseFts(terms);
    return this.db.all<ManagedMemory>(`SELECT id, layer, title, body, version, source_id AS sourceId, ${shareTargetColumn}
      FROM managed_memories WHERE dot_id=? AND generation=? AND
      ((layer='task' AND audience_id=?) OR (layer='resource' AND audience_id=?) OR
       (layer IN ('personal','role') AND (audience_id=? OR (source_id IS NOT NULL AND audience_id=? AND
         EXISTS (SELECT 1 FROM managed_memory_origin WHERE memory_id=managed_memories.id AND scope_kind IN ('project','host'))))))
      AND (? IS NULL OR id=?)
      ${indexed ? "AND id IN (SELECT memory_id FROM managed_memory_fts WHERE managed_memory_fts MATCH ?)" : ""}
      ORDER BY rowid DESC`,
      b.dotId, b.generation, b.sessionId, b.scopeId, b.dotId, resourceAudience(b), id, id, ...(indexed ? [ftsQuery(terms)] : []));
  }

  markStepDraft(request: Delivery, text: string): void {
    const b = request.managed;
    const draft = decodeStepDraft(text);
    if (!b || b.audience || request.kind !== "user_message" || request.userInputSource !== "user" ||
        !draft || !stepDraftMatches(draft, b)) return;
    if (this.stepDraftSources.size >= 256) this.stepDraftSources.delete(this.stepDraftSources.keys().next().value!);
    this.stepDraftSources.set(request.id, sha256Hex(text));
  }

  read(dotId: string, address: ManagedAddress, q = "", beforeId?: string): ManagedContextView {
    const b = this.binding(dotId, address);
    const terms = searchTerms(q);
    const memories = b.audience ? [] : this.visible(b, null, terms).filter(m => matchesAll({ ...m, description: "" }, terms)).slice(0, 100);
    if (!beforeId) {
      for (const memory of memories) memory.editable = !memory.sourceId && this.currentOrigin(dotId, memory.id);
    }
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
    const stepDrafts: NonNullable<ManagedContextView["stepDrafts"]> = [];
    if (!beforeId && !b.audience) for (const row of rows.slice(Math.max(0, end - 100), end)) {
      const requestId = row.attrs.reply_to;
      if (!requestId || row.source !== "platform" || row.kind !== "platform_notice" || row.status !== "delivered" ||
          row.managed?.sessionId !== b.sessionId || this.stepDraftSources.get(requestId) !== sha256Hex(row.text)) continue;
      const request = this.store.get("deliveries", requestId);
      const turn = this.store.get("dotTurns", "managed:" + requestId);
      if (!request?.managed || request.status !== "delivered" || request.kind !== "user_message" ||
          request.userInputSource !== "user" || request.dotId !== b.dotId || request.sessionId !== b.sessionId ||
          !turn?.endedAt || turn.errorKind || turn.toolCalls !== 1 || turn.modelRequests !== 1 ||
          turn.dotId !== b.dotId || turn.sessionId !== b.sessionId || turn.purpose !== "batch") continue;
      const draft = decodeStepDraft(row.text);
      const order = this.store.get("workOrders", b.workOrderId);
      if (draft && order && stepDraftMatches(draft, b) && stepDraftMatches(draft, request.managed) && !stepPlanProblem(order, draft.proposal))
        stepDrafts.push({ messageId: row.id, requestId, draft });
    }
    return { ...b, itemId: b.workOrderId, memories, messages, ...(!beforeId && !b.audience && { stepDrafts }) };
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
      if (action.kind !== "delete" && (!WORK_ORDER_OPEN.includes(order.status) || order.managed?.paused || order.managed?.supersededBy || order.managed?.blockedBy)) {
        throw new HttpError("invalid_state", "当前任务不能保存或共享记忆");
      }
      const id = "id" in action ? action.id : randomUUID();
      if (action.kind === "delete") {
        const old = this.visible(b, id)[0];
        if (!old) throw new HttpError("not_found", "找不到可访问的记忆");
        this.remove(id, action.version);
      } else if (action.kind === "edit" || action.kind === "restore") {
        const old = this.visible(b, id)[0];
        if (!old || !this.currentOrigin(dotId, id)) throw new HttpError("not_found", "找不到可编辑的记忆");
        if (old.sourceId) throw new HttpError("forbidden", "请先撤销共享，再从来源重新预览并确认副本");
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
        if (action.kind === "share") {
          const checked = this.candidate(dotId, address, { sourceId: action.sourceId, sourceVersion: action.sourceVersion,
            layer: action.layer, target: action.target, content: { title: action.title, body: action.body } });
          if (this.previews.get(action.preview) !== checked.digest || checked.title !== action.title || checked.body !== action.body)
            throw new HttpError("conflict", "候选内容或受众已变化，请重新预览");
        }
        const audience = action.kind === "share" ? (action.target === "resource" ? resourceAudience(b) : dotId)
          : action.layer === "task" ? b.sessionId : b.scopeId;
        this.db.run(`INSERT INTO managed_memories (id,dot_id,generation,layer,audience_id,source_id,title,body)
          VALUES (?,?,?,?,?,?,?,?)`, id, dotId, b.generation, action.layer, audience, source?.id ?? null,
          this.redact(action.title), this.redact(action.body));
        const scope = order.managed!.scope;
        this.db.run(`INSERT INTO managed_memory_origin
          (memory_id,work_order_id,revision,session_id,scope_kind,resource_id,source_version) VALUES (?,?,?,?,?,?,?)`,
          id, b.workOrderId, b.revision, b.sessionId, scope.kind,
          scope.kind === "project" ? scope.projectId : scope.kind === "host" ? scope.machineId : null, source?.version ?? null);
      }
      this.db.run("INSERT INTO managed_memory_receipts (command_id,fingerprint,memory_id) VALUES (?,?,?)", commandId, fingerprint, id);
      if (action.kind === "share") this.previews.delete(action.preview);
      return { id };
    });
  }
}
