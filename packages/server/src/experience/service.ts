// SPDX-License-Identifier: GPL-3.0-or-later
import { createHash, randomUUID } from "node:crypto";
import type { Dot, ExperienceAddress, ExperienceContextItem, ExperienceDecision, ExperiencePage, ExperiencePreviewRequest, ExperienceRecord, ExperienceScope, ExperienceState } from "@opendots/contracts";
import { managedBinding } from "@opendots/core";
import type { Db } from "../db/database.ts";
import { HttpError } from "../http/errors.ts";
import { sensitiveAnswer } from "../messaging/render.ts";
import type { Clock, ReadStore } from "../types.ts";
import { directRestrictions, restrictionLabels, type RestrictionCode } from "./restrictions.ts";

const hash = (data: unknown) => createHash("sha256").update(JSON.stringify(data)).digest("hex");
const notice = "经验只用于本轮建议，不是执行、联网、发布或费用授权；当前明确禁令仍然有效。";
const changed = () => new HttpError("conflict", "来源、范围或版本已变化，请重新预览并核对。");
type Source = { id: string; dot_id: string; generation: number; session_id: string | null; version: number; text: string; label: string; state: "live" | "deleted"; created_ms: number; updated_ms: number };
type Row = { id: string; dot_id: string; generation: number; session_id: string | null; scope_json: string; scope_key: string; scope_label: string; title: string; body: string; source_id: string; source_version: number; state: ExperienceState; version: number; expires_ms: number; created_ms: number; updated_ms: number };
type Limit = { id: string; scope_json: string; scope_key: string; code: RestrictionCode };
export interface ExperienceSnapshot {
  items: ExperienceContextItem[]; restrictions: string[]; refs: string[]; fingerprint: string; valid(): boolean;
}
export interface ExperienceOptions {
  db: Db; store: ReadStore; clock: Pick<Clock, "nowMs">; redact(text: string): string; enabled?: () => boolean;
}

/** Local owner advice only. No execution method, credential read, model request or external query. */
export class ExperienceService {
  private readonly listeners = new Set<() => void>();
  private readonly deps: ExperienceOptions;
  constructor(deps: ExperienceOptions) { this.deps = deps; }
  enabled() { return this.deps.enabled?.() ?? true; }
  subscribe(listener: () => void) { this.listeners.add(listener); return () => { this.listeners.delete(listener); }; }
  private changed() { for (const listener of this.listeners) { try { listener(); } catch { /* A reader cannot roll back a committed removal. */ } } }
  private requireEnabled() { if (!this.enabled()) throw new HttpError("maintenance", "长期经验当前未启用。"); }

  private owner(dotId: string, address: ExperienceAddress): Dot {
    const dot = this.deps.store.get("dots", dotId);
    if (!dot || dot.archivedAt || (dot.contextGeneration ?? 1) !== address.contextGeneration || dot.currentSessionId !== address.sessionId) throw changed();
    return dot;
  }
  /** Compression preserves one conversation; an explicit new conversation has no compaction parent. */
  private conversation(dot: Dot) {
    let id = dot.currentSessionId;
    const seen = new Set<string>();
    for (let n = 0; id && n < 64; n++) {
      if (seen.has(id)) throw changed();
      seen.add(id);
      const session = this.deps.store.get("dotSessions", id);
      if (!session || session.dotId !== dot.id || !session.compactionId || !session.parentSessionId) return id;
      id = session.parentSessionId;
    }
    if (id && seen.size >= 64) throw changed();
    return id;
  }
  private scope(dot: Dot, scope: ExperienceScope): { key: string; label: string } {
    if (scope.kind === "personal") return { key: hash(["personal", dot.id]), label: "个人偏好 · 此 Dot 的已授权会话" };
    if (scope.kind === "conversation") return { key: hash(["conversation", this.conversation(dot)]), label: "当前对话（包含压缩接续）" };
    if (scope.kind === "task") {
      const binding = managedBinding(this.deps.store, dot, scope);
      if (!binding || binding.audience) throw changed();
      const order = this.deps.store.get("workOrders", scope.workOrderId)!;
      if (order.managed?.supersededBy) throw changed();
      const projectKey = order.managed?.scope.kind === "project"
        ? this.scope(dot, { kind: "project", projectId: order.managed.scope.projectId }).key : null;
      return { key: hash(["task", binding.sessionId, binding.scopeId, projectKey]), label: "当前工作 · " + order.title + " · 第 " + scope.revision + " 版" };
    }
    const project = this.deps.store.get("projects", scope.projectId);
    if (!project || dot.role !== "chief" && !dot.projectIds.includes(project.id)) throw changed();
    const machine = project.machineId === null ? null : this.deps.store.get("machines", project.machineId);
    if (project.machineId !== null && (!machine?.enabled || !machine.identity || machine.pendingIdentity || machine.pendingHostKeys)) throw changed();
    return { key: hash(["project", project.id, project.createdAt, project.rootPath, project.machineId, machine?.identity, machine?.hostKeys]), label: "项目 · " + project.name + "（" + project.id + "）" };
  }
  /** Unavailable projects cannot become the implicit context of an unrelated question. */
  projects(dot: Dot) {
    const projects = dot.role === "chief" ? this.deps.store.find("projects", {})
      : dot.projectIds.map(id => this.deps.store.get("projects", id));
    return projects.flatMap<{ id: string; name: string; unavailable: boolean }>(p => {
      if (!p) return [];
      try { this.scope(dot, { kind: "project", projectId: p.id }); }
      catch {
        // Preserve ambiguity when another configured project goes offline.
        return projects.length > 1 ? [{ id: p.id, name: this.deps.redact(p.name), unavailable: true }] : [];
      }
      return [{ id: p.id, name: this.deps.redact(p.name), unavailable: false }];
    });
  }
  /** A derived check may narrow its target, never transfer a project's
   * advice to a different project or promote task-only facts to a new job. */
  permitsPlan(dotId: string, refs: readonly string[], projectId: string) {
    if (!this.active(dotId, refs)) return false;
    return refs.every(ref => {
      if (ref.startsWith("limit:")) return true;
      const row = this.deps.db.get<Row>("SELECT * FROM experiences WHERE id=? AND dot_id=?", ref.split(":")[1]!, dotId);
      if (!row) return false;
      const scope: ExperienceScope = JSON.parse(row.scope_json);
      return scope.kind === "project" ? scope.projectId === projectId : scope.kind !== "task";
    });
  }
  private current(row: Row, dot: Dot): boolean {
    try {
      if (row.dot_id !== dot.id || row.generation !== (dot.contextGeneration ?? 1) || dot.archivedAt) return false;
      return this.scope(dot, JSON.parse(row.scope_json)).key === row.scope_key;
    } catch { return false; }
  }
  private source(row: Row): Source | undefined { return this.deps.db.get<Source>("SELECT * FROM experience_sources WHERE id=?", row.source_id); }
  private live(row: Row, dot: Dot): boolean {
    const source = this.source(row);
    return row.state === "saved" && this.current(row, dot) && !!source && source.state === "live" && source.version === row.source_version && source.dot_id === dot.id && source.generation === row.generation;
  }
  private ref(row: Row) { return "experience:" + row.id + ":" + row.version + ":" + row.source_version; }
  private limitRows(dot: Dot): Limit[] {
    return this.deps.db.all<Limit>("SELECT id,scope_json,scope_key,code FROM experience_limits WHERE dot_id=? AND generation=? ORDER BY id", dot.id, dot.contextGeneration ?? 1);
  }
  private limits(dot: Dot, keys?: ReadonlySet<string>) {
    return this.limitRows(dot).filter(row => {
      try { return (!keys || keys.has(row.scope_key)) && this.scope(dot, JSON.parse(row.scope_json)).key === row.scope_key; }
      catch { return false; }
    });
  }
  private record(row: Row, dot: Dot): ExperienceRecord {
    const source = this.source(row);
    const invalid = !this.current(row, dot) || !source || source.state !== "live" || source.version !== row.source_version || row.state === "preview" && this.deps.clock.nowMs() >= row.expires_ms;
    const state = invalid && (row.state === "saved" || row.state === "preview") ? "invalidated" : row.state;
    const visible = !invalid && state !== "invalidated" && source?.state === "live";
    return { id: row.id, version: row.version, state, title: visible ? row.title : "", body: visible ? row.body : "",
      scope: JSON.parse(row.scope_json), scopeLabel: visible ? row.scope_label : "原范围已不可用",
      source: { id: row.source_id, version: source?.version ?? row.source_version, text: visible ? source?.text ?? "" : "", label: visible ? source?.label ?? "" : "来源已不可用" },
      expiresAt: row.expires_ms, createdAt: row.created_ms, updatedAt: row.updated_ms, notice,
      currentRestriction: this.limits(dot, new Set([row.scope_key, this.scope(dot, { kind: "conversation" }).key])).map(l => restrictionLabels[l.code]).join("；") || null };
  }
  list(dotId: string, address: ExperienceAddress): ExperiencePage {
    const dot = this.owner(dotId, address);
    if (!this.enabled()) return { enabled: false, items: [] };
    // Current saved entries must stay manageable even after many rejected drafts.
    const rows = this.deps.db.all<Row>("SELECT * FROM experiences WHERE dot_id=? AND generation=? ORDER BY CASE WHEN state IN ('preview','saved') THEN 0 ELSE 1 END,created_ms DESC,id LIMIT 500", dotId, address.contextGeneration);
    return { enabled: true, items: rows.map(row => this.record(row, dot)) };
  }
  private clean(text: string) {
    if (this.deps.redact(text) !== text || sensitiveAnswer(text) || /\bodchat-/i.test(text)) throw new HttpError("bad_request", "请移除来源和经验中的敏感内容。");
    return text;
  }
  /** Call only after authenticating a direct owner statement. This records restrictions, never permissions. */
  observe(dotId: string, address: ExperienceAddress, text: string, scope: ExperienceScope = { kind: "conversation" }) {
    this.requireEnabled();
    const dot = this.owner(dotId, address), bound = this.scope(dot, scope);
    this.clean(text);
    const codes = directRestrictions(text);
    let added = false;
    this.deps.db.tx(() => {
      for (const code of codes) added = !!this.deps.db.run("INSERT OR IGNORE INTO experience_limits(id,dot_id,generation,scope_json,scope_key,code,created_ms) VALUES(?,?,?,?,?,?,?)",
        randomUUID(), dotId, address.contextGeneration, JSON.stringify(scope), bound.key, code, this.deps.clock.nowMs()).changes || added;
    });
    if (added) this.changed();
    return codes.map(code => restrictionLabels[code]);
  }
  preview(dotId: string, request: ExperiencePreviewRequest): ExperienceRecord {
    this.requireEnabled();
    const dot = this.owner(dotId, request.address), bound = this.scope(dot, request.scope);
    for (const value of [request.title, request.body, request.sourceText]) this.clean(value);
    // The statement remains a current restriction even if this preview is later rejected.
    // Declining a proposed long-term scope must not apply today's ban
    // to unrelated future conversations. Only confirmed advice follows it.
    this.observe(dotId, request.address, request.sourceText);
    const result = this.deps.db.tx(() => {
      if (request.previousId) {
        const old = this.deps.db.get<Row>("SELECT * FROM experiences WHERE id=? AND dot_id=? AND generation=?", request.previousId, dotId, request.address.contextGeneration);
        if (!old || old.state !== "preview" || old.session_id !== request.address.sessionId) throw changed();
        this.invalidateSource(old.source_id);
      }
      for (const { source_id } of this.deps.db.all<{ source_id: string }>(
        "SELECT source_id FROM experiences WHERE dot_id=? AND state='preview' AND expires_ms<=?", dotId, this.deps.clock.nowMs()))
        this.invalidateSource(source_id);
      const count = this.deps.db.get<{ n: number }>("SELECT count(*) AS n FROM experiences WHERE dot_id=? AND generation=? AND state IN ('preview','saved')", dotId, request.address.contextGeneration)?.n ?? 0;
      if (count >= 500) throw new HttpError("limit_exceeded", "经验和待确认草案已达到 500 条，请先清理。");
      const id = randomUUID(), sourceId = randomUUID(), at = this.deps.clock.nowMs();
      this.deps.db.run("INSERT INTO experience_sources VALUES(?,?,?,?,?,?,?,?,?,?)", sourceId, dotId, request.address.contextGeneration, request.address.sessionId, 1, request.sourceText,
        "本人在主控明确提供的陈述", "live", at, at);
      const row: Row = { id, dot_id: dotId, generation: request.address.contextGeneration, session_id: request.address.sessionId,
        scope_json: JSON.stringify(request.scope), scope_key: bound.key, scope_label: bound.label, title: request.title, body: request.body,
        source_id: sourceId, source_version: 1, state: "preview", version: 1, expires_ms: at + 15 * 60_000, created_ms: at, updated_ms: at };
      this.deps.db.run("INSERT INTO experiences VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)", row.id, row.dot_id, row.generation, row.session_id, row.scope_json, row.scope_key, row.scope_label,
        row.title, row.body, row.source_id, row.source_version, row.state, row.version, row.expires_ms, row.created_ms, row.updated_ms);
      return this.record(row, dot);
    });
    this.changed();
    return result;
  }
  private receipt(commandId: string, dotId: string, fingerprint: string, target: string, kind: string) {
    const old = this.deps.db.get<{ fingerprint: string; dot_id: string; target_id: string; kind: string }>("SELECT * FROM experience_receipts WHERE command_id=?", commandId);
    if (old && (old.fingerprint !== fingerprint || old.dot_id !== dotId || old.target_id !== target || old.kind !== kind)) throw new HttpError("conflict", "命令编号已被其他操作使用。");
    return !!old;
  }
  decide(dotId: string, id: string, decision: ExperienceDecision): ExperienceRecord {
    this.requireEnabled();
    const dot = this.owner(dotId, decision.address), fingerprint = hash([id, decision]);
    const result = this.deps.db.tx(() => {
      const row = this.deps.db.get<Row>("SELECT * FROM experiences WHERE id=? AND dot_id=? AND generation=?", id, dotId, decision.address.contextGeneration);
      if (!row) throw new HttpError("not_found", "找不到经验。");
      if (this.receipt(decision.commandId, dotId, fingerprint, id, decision.action)) return this.record(row, dot);
      if (row.version !== decision.version) throw changed();
      if (decision.action === "save" && (row.state !== "preview" || row.session_id !== decision.address.sessionId || this.deps.clock.nowMs() >= row.expires_ms || !this.current(row, dot))) throw changed();
      const source = this.source(row);
      if (decision.action === "save" && (!source || source.state !== "live" || source.version !== row.source_version)) throw changed();
      if (decision.action === "reject" && row.state !== "preview" || decision.action === "revoke" && row.state !== "saved") throw changed();
      const next = { ...row, state: ({ save: "saved", reject: "rejected", revoke: "revoked" } as const)[decision.action], version: row.version + 1, updated_ms: this.deps.clock.nowMs() };
      // Revocation cannot be undone through this endpoint. A new preview and owner decision are required.
      this.deps.db.run("UPDATE experiences SET state=?,version=?,updated_ms=? WHERE id=?", next.state, next.version, next.updated_ms, id);
      this.deps.db.run("INSERT INTO experience_receipts VALUES(?,?,?,?,?)", decision.commandId, fingerprint, dotId, id, decision.action);
      return this.record(next, dot);
    });
    this.changed();
    return result;
  }
  private invalidateSource(id: string) {
    const at = this.deps.clock.nowMs();
    this.deps.db.run("UPDATE experience_sources SET state='deleted',text='',label='',version=version+1,updated_ms=? WHERE id=? AND state='live'", at, id);
    this.deps.db.run("UPDATE experiences SET state='invalidated',title='',body='',scope_label='来源已不可用',version=version+1,updated_ms=? WHERE source_id=? AND state<>'invalidated'", at, id);
  }
  deleteSource(dotId: string, id: string, address: ExperienceAddress, version: number, commandId: string) {
    this.requireEnabled(); this.owner(dotId, address);
    const fingerprint = hash([id, address, version, "delete-source"]);
    const result = this.deps.db.tx(() => {
      const source = this.deps.db.get<Source>("SELECT * FROM experience_sources WHERE id=? AND dot_id=? AND generation=?", id, dotId, address.contextGeneration);
      if (!source) throw new HttpError("not_found", "找不到来源。");
      if (!this.receipt(commandId, dotId, fingerprint, id, "delete-source")) {
        if (source.version !== version || source.state !== "live") throw changed();
        this.invalidateSource(id);
        this.deps.db.run("INSERT INTO experience_receipts VALUES(?,?,?,?,?)", commandId, fingerprint, dotId, id, "delete-source");
      }
      return { id, version: this.deps.db.get<{ version: number }>("SELECT version FROM experience_sources WHERE id=?", id)!.version, state: "deleted" as const };
    });
    this.changed(); return result;
  }
  /** Persistent dependency validation for derived answers, plans, summaries and explicit quotations. */
  active(dotId: string, refs: readonly string[]): boolean {
    if (!refs.length) return true;
    if (!this.enabled() || refs.length > 64) return false;
    const dot = this.deps.store.get("dots", dotId);
    if (!dot || dot.archivedAt) return false;
    return refs.every(ref => {
      if (ref.startsWith("limit:")) {
        const id = ref.slice(6);
        return this.limits(dot).some(row => row.id === id);
      }
      const match = /^experience:([^:]+):(\d+):(\d+)$/u.exec(ref);
      if (!match) return false;
      const row = this.deps.db.get<Row>("SELECT * FROM experiences WHERE id=? AND dot_id=?", match[1]!, dotId);
      return !!row && row.version === Number(match[2]) && row.source_version === Number(match[3]) && this.live(row, dot);
    });
  }
  /** Cheap, read-only snapshot. Explicit resource selection is required when several projects are possible. */
  context(dotId: string, address: ExperienceAddress, selected?: ExperienceScope | null): ExperienceSnapshot {
    const empty = (): ExperienceSnapshot => ({ items: [], restrictions: [], refs: [], fingerprint: hash([]), valid: () => !this.enabled() });
    if (!this.enabled()) return empty();
    const dot = this.owner(dotId, address), scopes: ExperienceScope[] = [{ kind: "conversation" }, { kind: "personal" }];
    if (selected?.kind === "task") {
      // Quotation grants the coordinator a few facts, never the assignee's experience.
      // The dialogue route validates the quotation independently on every read.
      const order = this.deps.store.get("workOrders", selected.workOrderId);
      if (!order?.managed || order.managed.revision !== selected.revision || order.managed.supersededBy) throw changed();
      if (order.dotId === dot.id) {
        scopes.push(selected);
        if (order.managed.scope.kind === "project") scopes.push({ kind: "project", projectId: order.managed.scope.projectId });
      } else if (order.managed.coordination?.coordinatorId !== dot.id) throw changed();
    } else if (selected) scopes.push(selected);
    else if (selected === undefined) {
      const projects = this.projects(dot);
      if (projects.length === 1) scopes.push({ kind: "project", projectId: projects[0]!.id });
    }
    const keys = new Set(scopes.map(scope => this.scope(dot, scope).key));
    const rows = this.deps.db.all<Row>("SELECT * FROM experiences WHERE dot_id=? AND generation=? AND state='saved' ORDER BY updated_ms DESC,id LIMIT 500", dotId, address.contextGeneration)
      .filter(row => keys.has(row.scope_key) && this.live(row, dot)).slice(0, 12);
    const limits = this.limits(dot, keys);
    // Reserve space for current restrictions first. Bound the actual serialized payload,
    // including escapes and metadata. Keep complete entries and their dependencies.
    const restrictions = [...new Set([...limits.map(row => restrictionLabels[row.code]),
      ...rows.flatMap(row => directRestrictions(this.source(row)!.text).map(code => restrictionLabels[code]))])];
    const refs = limits.map(row => "limit:" + row.id);
    const items: ExperienceContextItem[] = [];
    let remaining = 24_000 - JSON.stringify({ items, restrictions }).length;
    for (const row of rows) {
      const source = this.source(row)!;
      const item: ExperienceContextItem = { id: row.id, title: row.title, body: row.body, scope: JSON.parse(row.scope_json),
        source: { id: row.source_id, version: row.source_version, label: source.label } };
      const cost = JSON.stringify(item).length + (items.length ? 1 : 0);
      if (cost <= remaining) { remaining -= cost; items.push(item); }
      else if (!directRestrictions(source.text).length) continue;
      refs.push(this.ref(row));
    }
    const fingerprint = hash([address, keys.size ? [...keys].sort() : [], refs]);
    return { items, restrictions, refs, fingerprint, valid: () => {
      try { return this.context(dotId, address, selected).fingerprint === fingerprint && this.active(dotId, refs); }
      catch { return false; }
    } };
  }
  /** Purge caller supplies its existing redactor; affected derivatives become unreadable immediately. */
  purge(redact: (text: string) => string): number {
    const ids = new Set<string>();
    for (const source of this.deps.db.all<Source>("SELECT * FROM experience_sources WHERE state='live'"))
      if (redact(source.text) !== source.text || redact(source.label) !== source.label) ids.add(source.id);
    for (const row of this.deps.db.all<Row>("SELECT * FROM experiences WHERE state<>'invalidated'"))
      if (redact(row.title) !== row.title || redact(row.body) !== row.body || redact(row.scope_label) !== row.scope_label) ids.add(row.source_id);
    this.deps.db.tx(() => { for (const id of ids) this.invalidateSource(id); });
    if (ids.size) this.changed();
    return ids.size;
  }
  stop() { this.listeners.clear(); }
}
