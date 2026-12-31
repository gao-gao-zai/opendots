// SPDX-License-Identifier: GPL-3.0-or-later
import { performance } from "node:perf_hooks";
import { createHash } from "node:crypto";
import { coordinationProjection } from "@opendots/core";
import type { StoredEvent } from "@opendots/contracts";
import type { Clock, CommandSink, EventFeed, ReadStore } from "../types.ts";
import type { Db } from "../db/database.ts";
import { CoordinationStore, type CoordinationCheck } from "./store.ts";

type Deps = { db: Db; store: ReadStore; feed: EventFeed; sink: CommandSink; clock: Clock;
  enabled(): boolean; onError(): void };

/** Event callbacks only wake a bounded consumer. The consumer coalesces current
 * facts, then checks one work object per turn of the event loop. It cannot call
 * a model or dispatch an Agent; approved execution remains in core.schedule. */
export class CoordinationRuntime {
  private readonly journal: CoordinationStore;
  private off?: () => void;
  private scheduled = false;
  private running: Promise<void> | undefined;
  private retry?: ReturnType<typeof setTimeout>;
  private bootstrapAfter = "";
  private bootstrapping = true;

  private readonly deps: Deps;
  constructor(deps: Deps) { this.deps = deps; this.journal = new CoordinationStore(deps.db); }

  start(): void {
    if (this.off) return;
    this.off = this.deps.feed.subscribe(() => this.wake());
    // Start at the current log on first install. A bounded scan of current live
    // objects replaces replaying years of historical callbacks into new work.
    this.journal.initialize(this.deps.store.lastSequence());
    this.bootstrapAfter = "";
    this.bootstrapping = true;
    this.wake();
  }

  inspect() { return { ...this.journal.snapshot(), bootstrapping: this.bootstrapping }; }

  private wake(): void {
    if (!this.off || this.scheduled || this.running || this.retry || !this.deps.enabled()) return;
    this.scheduled = true;
    setImmediate(() => {
      this.scheduled = false;
      if (!this.off || !this.deps.enabled()) return;
      this.running = this.step().catch(() => { this.deps.onError(); this.delay(); }).finally(() => {
        this.running = undefined;
        if (this.off && !this.retry && (this.bootstrapping || this.journal.cursor() < this.deps.store.lastSequence() || this.journal.hasPending())) this.wake();
      });
    });
  }

  private delay(): void {
    if (this.retry || !this.off) return;
    this.retry = setTimeout(() => { this.retry = undefined; this.wake(); }, 1000);
    this.retry.unref();
  }

  private check(workOrderId: string, sourceSequence: number): CoordinationCheck | undefined {
    const order = this.deps.store.get("workOrders", workOrderId);
    if (!order?.managed || order.managed.supersededBy) return;
    const current = coordinationProjection(this.deps.store, order);
    if (!current) return;
    return { workOrderId: current.root.id, revision: current.root.managed!.revision, dotId: current.root.dotId,
      sourceSequence: Math.max(1, sourceSequence), fingerprint: createHash("sha256").update(current.key).digest("hex") };
  }

  private affected(event: StoredEvent): string | undefined {
    const body = event.body;
    if (body.type === "work_order.updated") return body.payload.id;
    if (body.type === "agent.updated" || body.type === "agent_turn.updated") return body.payload.workOrderId ?? undefined;
    if (body.type === "check_run.updated" && body.payload.agentId) return this.deps.store.get("agents", body.payload.agentId)?.workOrderId ?? undefined;
    return;
  }

  private async step(): Promise<void> {
    const { store, db, clock, sink } = this.deps;
    const events = store.eventsAfter(this.journal.cursor(), 32);
    const checks = new Map<string, CoordinationCheck>();
    const started = performance.now();
    let consumed = this.journal.cursor();
    for (const event of events) {
      const id = this.affected(event);
      const order = id ? store.get("workOrders", id) : null;
      const rootId = order?.managed?.members?.[0] ?? id;
      if (rootId && !checks.has(rootId)) {
        const check = this.check(rootId, event.sequence);
        if (check) checks.set(check.workOrderId, check);
      }
      consumed = event.sequence;
      if (performance.now() - started >= 4) break;
    }
    if (consumed > this.journal.cursor()) this.journal.record(consumed, [...checks.values()], clock.now());
    if (this.bootstrapping) {
      const rows = db.all<{ id: string; root: string | null }>(`SELECT work_order_id AS id,
        json_extract(payload_json,'$.managed.members[0]') AS root FROM work_orders
        WHERE work_order_id>? AND status NOT IN ('completed','canceled','failed','rejected')
        AND json_extract(payload_json,'$.managed') IS NOT NULL ORDER BY work_order_id LIMIT 16`, this.bootstrapAfter);
      const discovered = new Map<string, CoordinationCheck>();
      const latest = store.lastSequence();
      for (const row of rows) {
        this.bootstrapAfter = row.id;
        const root = row.root ?? row.id;
        if (!discovered.has(root) && !checks.has(root)) {
          const check = this.check(root, latest);
          if (check) discovered.set(check.workOrderId, check);
        }
        if (performance.now() - started >= 4) break;
      }
      if (discovered.size) this.journal.record(this.journal.cursor(), [...discovered.values()], clock.now());
      if (!rows.length) this.bootstrapping = false;
    }
    if (!this.off || !this.deps.enabled()) return;
    const row = this.journal.claim();
    if (!row) return;
    try {
      const result = await sink.submit({ commandId: `cmd:coordination:${encodeURIComponent(row.workOrderId)}:${row.revision}:${row.sourceSequence}`,
        actor: "runtime", issuedAt: clock.now(), body: { type: "coordination.recheck", payload: {
          workOrderId: row.workOrderId, revision: row.revision, sourceSequence: row.sourceSequence,
        } } });
      const retry = result.status === "rejected" && result.code === "internal";
      this.journal.finish(row, clock.now(), retry);
      if (retry) this.delay();
    } catch {
      this.journal.finish(row, clock.now(), true);
      this.deps.onError();
      this.delay();
    }
  }

  async stop(): Promise<void> {
    this.off?.(); this.off = undefined;
    if (this.retry) clearTimeout(this.retry);
    this.retry = undefined;
    await this.running;
  }
}
