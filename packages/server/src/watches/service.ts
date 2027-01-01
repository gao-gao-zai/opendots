// SPDX-License-Identifier: GPL-3.0-or-later
import { createHash, createHmac, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import type { Dot, PlatformQuota, WatchDraft, WatchItem, WatchPage, WatchPreview, WatchRule } from "@opendots/contracts";
import type { Db } from "../db/database.ts";
import { badRequest, HttpError } from "../http/errors.ts";
import { sensitiveAnswer } from "../messaging/render.ts";
import type { Clock, ReadStore } from "../types.ts";
import { checkedZone, day, draft as parseDraft, suggest, type WatchRequest } from "./draft.ts";
import { evaluate, type WatchEvaluation, type WatchState, type WatchStatus } from "./engine.ts";
import { observation, reconcileIncidents } from "./observations.ts";

type Options = { db: Db; store: ReadStore; clock: Pick<Clock, "nowMs">; open(): boolean;
  enabled: boolean; redact(text: string): string; quota(): PlatformQuota[] };
type Row = { id: string; dotId: string; revision: number; createdAt: number; status: WatchStatus;
  draft: WatchDraft; binding: string; source: string; state: WatchState };
type JsonRow = { value_json: string };
type Notice = { notice_id: string; occurred_at: number; text: string; seen: number };
const decode = (r: JsonRow): Row => JSON.parse(r.value_json);
const hash = (data: unknown) => createHash("sha256").update(JSON.stringify(data)).digest("hex");
const conflict = () => new HttpError("conflict", "关注、来源或预览已变化，请重新核对。");
const live = (r: Row) => r.status === "active" || r.status === "paused";
const ttl = 300_000;

/** One local owner. The clock, cursors, rule and coalesced notice share a
 * single commit. No command sink, agent transport or quota refresh capability. */
export class WatchService {
  private readonly deps: Options;
  private readonly db: Db;
  private readonly signingKey = randomBytes(32);
  private timer?: ReturnType<typeof setInterval>;
  constructor(deps: Options) { this.deps = deps; this.db = deps.db; }

  private binding(dot: Dot, rule: WatchRule) {
    if (dot.archivedAt) return null;
    const scope = [dot.id, dot.createdAt, dot.role, dot.permissionCeiling, dot.responsibility,
      dot.projectIds, dot.hostMachineIds, dot.charter];
    if (rule.kind !== "event" || !rule.projectId) return hash(scope);
    const p = this.deps.store.get("projects", rule.projectId);
    if (!p || dot.role !== "chief" && !dot.projectIds.includes(p.id)) return null;
    const machine = p.machineId && this.deps.store.get("machines", p.machineId);
    if (p.machineId && (!machine || !machine.enabled || !machine.identity || machine.pendingIdentity || machine.pendingHostKeys)) return null;
    return hash([...scope, p.id, p.createdAt, p.rootPath, p.machineId, machine && machine.identity, machine && machine.hostKeys]);
  }

  private sign(owner: string, dotId: string, draft: WatchDraft, old: Row | undefined, binding: string, deadline: number) {
    const digest = createHmac("sha256", this.signingKey).update(JSON.stringify([owner, dotId, draft,
      old?.id, old?.revision, binding, deadline])).digest("hex");
    return deadline + "." + digest;
  }

  private preview(owner: string, dot: Dot, req: Extract<WatchRequest, { action: "preview" }>,
      old: Row | undefined, now: number, deadline = now + ttl): WatchPreview {
    const projects = (dot.role === "chief" ? this.deps.store.find("projects", {}) :
      dot.projectIds.map(id => this.deps.store.get("projects", id))).flatMap(p => p
      ? [{ id: p.id, name: this.deps.redact(p.name) }] : []);
    const sources = this.deps.quota();
    const proposal = req.draft ? { draft: req.draft, missing: [] as string[] }
      : suggest(req.text, req.timeZone, now, sources, projects, old?.draft);
    const parsed = parseDraft.safeParse(proposal.draft);
    if (!parsed.success) throw badRequest("请核对提醒标题、时间与阈值。");
    const draft = parsed.data;
    const { missing } = proposal;
    draft.timeZone = checkedZone(draft.timeZone);
    const rule = draft.rule;
    for (const value of [req.text, draft.title, ...(rule.kind === "quota" ? [rule.window] : [])]) {
      if (this.deps.redact(value) !== value || sensitiveAnswer(value)) throw badRequest("请移除敏感信息后再设置关注。");
    }
    if (draft.expiresAt <= now || draft.expiresAt > now + 366 * day) missing.push("有效期须在未来 366 天内。");
    const binding = this.binding(dot, rule);
    if (!binding) missing.push("请选择仍可用且已授权的项目。");
    let source = dot.role === "chief" ? "主控全部工作 · 本地汇总" : "当前 Dot 的工作 · 本地汇总";
    let quota: PlatformQuota | undefined;
    if (rule.kind === "event" && rule.projectId) {
      const project = projects.find(p => p.id === rule.projectId);
      source = project ? "本地项目 · " + project.name : "项目不可用";
    } else if (rule.kind === "quota") {
      quota = sources.find(q => q.id === rule.sourceId);
      const windows = quota?.windows.filter(w => w.label === rule.window && w.unit === rule.unit);
      if (!quota || windows?.length !== 1 || windows[0]?.unlimited) missing.push("请选择唯一的本地账户和有限额度窗口。");
      if (rule.unit === "percent" && rule.threshold > 100) missing.push("百分比阈值不能超过 100%。");
      source = quota ? quota.name + " · " + rule.window + " · 本地额度快照" : "待选择本地额度快照";
    } else if (rule.kind === "once" && (rule.at <= now || rule.at >= draft.expiresAt)) {
      missing.push("一次性提醒时间须在现在与到期时间之间。");
    }
    const nextCheckAt = rule.kind === "once" ? rule.at : rule.kind === "daily"
      ? evaluate({ ...draft, id: "preview", revision: 1, now, createdAt: now, status: "active",
        state: null, authorized: true, observe: () => { throw conflict(); } }).state.nextCheckAt : now;
    if (rule.kind === "daily" && (nextCheckAt === null || nextCheckAt >= draft.expiresAt)) missing.push("到期前没有可用的计划时点。");
    return { draft, sources, projects, source, missing, nextCheckAt,
      explanation: (old?.status === "paused" ? "保存后仍暂停。 " : "") +
        "只在本人主控显示，合并积压。不会执行任务、刷新上游或启动付费模型。离线期间可能漏查。",
      proof: binding && !missing.length ? this.sign(owner, dot.id, draft, old, binding, deadline) : null };
  }

  private read(id: string) {
    const r = this.db.get<JsonRow>("SELECT value_json FROM watch_rules WHERE id=?", id);
    return r ? decode(r) : undefined;
  }
  private persist(row: Row, notice?: WatchEvaluation["notice"]) {
    const next = live(row) ? Math.min(row.draft.expiresAt, row.state.nextCheckAt ?? Infinity) : null;
    this.db.run("INSERT INTO watch_rules VALUES(?,?,?,?) ON CONFLICT(id) DO UPDATE SET next_check=excluded.next_check,value_json=excluded.value_json",
      row.id, row.dotId, next, JSON.stringify(row));
    if (row.status === "revoked" || row.status === "paused") this.db.run("DELETE FROM watch_notices WHERE watch_id=?", row.id);
    else if (notice) this.db.run("INSERT INTO watch_notices VALUES(?,?,?,?,0) ON CONFLICT(watch_id) DO UPDATE SET notice_id=excluded.notice_id,occurred_at=excluded.occurred_at,text=excluded.text,seen=0 WHERE notice_id<>excluded.notice_id",
      row.id, notice.id, notice.at, this.deps.redact(notice.text));
  }

  private run(row: Omit<Row, "state">, state: WatchState | null, now: number, quota: () => PlatformQuota[], tick = false, authOnly = false) {
    const dot = this.deps.store.get("dots", row.dotId);
    const rule = row.draft.rule;
    const same = !!dot && this.binding(dot, rule) === row.binding;
    const checkQuota = rule.kind === "quota" && row.status === "active" && now < row.draft.expiresAt && same;
    const sample = checkQuota ? quota().find(q => q.id === rule.sourceId) : undefined;
    const authorized = same && (!checkQuota || !!sample);
    if (authorized && authOnly && now < row.draft.expiresAt) return;
    const incidents = { id: row.id, changes: new Map<string, string | null>() };
    const result = evaluate({ ...row.draft, state, now, authorized, id: row.id, revision: row.revision,
      status: row.status, createdAt: row.createdAt,
      observe: () => observation(this.db, dot!, rule, state?.suspended ? null : state, sample, now, incidents) });
    if (!tick && result.status === "revoked") throw conflict();
    const revision = row.revision + Number(tick && (!!result.notice || result.status !== row.status));
    this.persist({ ...row, revision, status: result.status, state: result.state }, result.notice);
    if (result.status === "revoked" || result.status === "expired" || state && state.ruleKey !== result.state.ruleKey) {
      this.db.run("DELETE FROM watch_issues WHERE watch_id=?", row.id);
    } else if (state?.suspended && result.status === "active" && dot && rule.kind === "event" && rule.filter === "issues") {
      reconcileIncidents(this.db, row.id, dot, rule.projectId);
    } else if (state && result.state.eventWatermark !== state.eventWatermark) {
      for (const [id, key] of incidents.changes) {
        if (!key) this.db.run("DELETE FROM watch_issues WHERE watch_id=? AND order_id=?", row.id, id);
        else this.db.run("INSERT INTO watch_issues VALUES(?,?,?) ON CONFLICT(watch_id,order_id) DO UPDATE SET fingerprint=excluded.fingerprint", row.id, id, key);
      }
    }
  }

  list(dotId?: string): WatchPage {
    const items = this.db.all<JsonRow & Partial<Notice>>("SELECT w.value_json,n.notice_id,n.occurred_at,n.text,n.seen FROM watch_rules w LEFT JOIN watch_notices n ON w.id=n.watch_id" +
      (dotId ? " WHERE w.dot_id=?" : "") + " ORDER BY n.occurred_at DESC,w.rowid DESC", ...(dotId ? [dotId] : []))
      .map((r): WatchItem => {
        const { id, dotId, revision, draft, status, source, state } = decode(r);
        const { lastCheckAt, nextCheckAt, gap, explanation } = state;
        const notice = r.notice_id ? { id: r.notice_id, at: r.occurred_at!, text: r.text!, read: !!r.seen } : null;
        return { ...draft, id, dotId, revision, status, source, lastCheckAt, nextCheckAt, gap, explanation, notice };
      });
    return { enabled: this.deps.enabled, items };
  }

  submit(owner: string, req: WatchRequest): WatchPage | WatchPreview {
    if (!this.deps.open()) throw new HttpError("locked", "请先解锁主控。");
    const now = this.deps.clock.nowMs();
    const { action, dotId } = req;
    if (!this.deps.enabled && !["pause", "read", "delete"].includes(action)) throw new HttpError("maintenance", "持续关注已关闭。");
    return this.db.tx(() => {
      // Renewing a short-lived proof does not create a different mutation.
      // Only already committed commands can short-circuit proof verification.
      const digest = hash([owner, "proof" in req ? { ...req, proof: undefined } : req]);
      const proofKey = "proof" in req ? hash(req.proof) : null;
      if (action !== "preview") {
        const receipt = this.db.get<{ request_hash: string }>("SELECT request_hash FROM watch_receipts WHERE command_id=?", req.commandId);
        if (receipt) {
          if (receipt.request_hash !== digest) throw conflict();
          return this.list(dotId);
        }
      }
      if (proofKey && this.db.get("SELECT 1 FROM watch_receipts WHERE preview_hash=?", proofKey)) throw conflict();
      const old = "id" in req && req.id ? this.read(req.id) : undefined;
      if ("id" in req && req.id ? !old || old.dotId !== dotId || old.revision !== req.revision : "revision" in req && req.revision !== undefined) throw conflict();
      const dot = this.deps.store.get("dots", dotId);
      if (action === "delete") this.db.run("DELETE FROM watch_rules WHERE id=?", req.id);
      else if (action === "read") this.db.run("UPDATE watch_notices SET seen=1 WHERE watch_id=?", req.id);
      else if (action === "pause" || action === "resume") {
        if (!old || old.status !== (action === "pause" ? "active" : "paused") || old.draft.expiresAt <= now) throw conflict();
        this.run({ ...old, revision: old.revision + 1, status: action === "pause" ? "paused" : "active" },
          old.state, now, this.deps.quota);
      } else {
        if (!dot || dot.archivedAt || old && (!live(old) || old.draft.expiresAt <= now)) throw conflict();
        if (action === "preview") return this.preview(owner, dot, req, old, now);
        if (!("proof" in req)) throw conflict();
        const deadline = Number(req.proof.split(".")[0]);
        const review = this.preview(owner, dot, { action: "preview", dotId, draft: req.draft, text: "", timeZone: req.draft.timeZone }, old, now, deadline);
        if (!review.proof || deadline <= now || deadline > now + ttl || review.proof.length !== req.proof.length ||
            !timingSafeEqual(Buffer.from(review.proof), Buffer.from(req.proof))) throw conflict();
        if (!old && (this.db.get<{ n: number }>("SELECT count(*) AS n FROM watch_rules")!.n >= 256 ||
            this.list(dotId).items.length >= 64)) throw new HttpError("limit_exceeded", "请先清理不再需要的关注。");
        const draft = review.draft;
        if (old) this.db.run("DELETE FROM watch_notices WHERE watch_id=?", old.id);
        this.run({ id: old?.id ?? randomUUID(), dotId, draft, source: review.source,
          createdAt: old?.createdAt ?? now, revision: (old?.revision ?? 0) + 1,
          status: old?.status ?? "active", binding: this.binding(dot, draft.rule)! }, old?.state ?? null, now, () => review.sources);
      }
      this.db.run("INSERT INTO watch_receipts VALUES(?,?,?,?)", req.commandId, digest, proofKey, now);
      return this.list(dotId);
    });
  }

  /** Reload the current row inside the commit. Revocation checks do not advance cursors. */
  tick(authOnly = false) {
    if (!this.deps.enabled || !this.deps.open()) return;
    const now = this.deps.clock.nowMs();
    let samples: PlatformQuota[] | undefined;
    const rows = authOnly ? this.db.all<{ id: string }>("SELECT id FROM watch_rules WHERE next_check IS NOT NULL") :
      this.db.all<{ id: string }>("SELECT id FROM watch_rules WHERE next_check<=? ORDER BY next_check,rowid LIMIT 64", now);
    for (const { id } of rows) this.db.tx(() => {
      const row = this.read(id);
      if (row && live(row)) this.run(row, row.state, now, () => samples ??= this.deps.quota(), true, authOnly);
    });
  }
  private safeTick(authOnly: boolean) {
    try { this.tick(authOnly); } catch { /* No cursor advanced on failure. Retry on the next interval. */ }
  }
  revalidate() { this.safeTick(true); }
  start() {
    if (this.timer || !this.deps.enabled) return;
    this.revalidate();
    this.safeTick(false);
    this.timer = setInterval(() => this.safeTick(false), 15_000);
    this.timer.unref();
  }
  stop() { if (this.timer) clearInterval(this.timer); delete this.timer; }
  purge(redact: (text: string) => string) {
    for (const r of this.db.all<JsonRow>("SELECT value_json FROM watch_rules")) {
      if (redact(r.value_json) !== r.value_json) this.db.run("DELETE FROM watch_rules WHERE id=?", decode(r).id);
    }
    for (const n of this.db.all<{ watch_id: string; text: string }>("SELECT watch_id,text FROM watch_notices"))
      if (redact(n.text) !== n.text) this.db.run("DELETE FROM watch_notices WHERE watch_id=?", n.watch_id);
  }
}
