// SPDX-License-Identifier: GPL-3.0-or-later
import type { Db } from "../db/database.ts";

export interface CoordinationCheck {
  workOrderId: string;
  revision: number;
  dotId: string;
  fingerprint: string;
  sourceSequence: number;
}
type Pending = CoordinationCheck & { state: "pending" | "running" | "checked" };
const fields = "work_order_id AS workOrderId,revision,dot_id AS dotId,fingerprint,source_sequence AS sourceSequence,state";

/** Cursor and durable work identities share a transaction. No request text,
 * authorization, model output or executable action lives in this journal. */
export class CoordinationStore {
  private readonly db: Db;
  constructor(db: Db) { this.db = db; }

  initialize(sequence: number): void {
    this.db.run("INSERT OR IGNORE INTO coordination_consumer(consumer,last_sequence) VALUES('duties',?)", sequence);
    this.db.run("UPDATE coordination_pending SET state='pending' WHERE state='running'");
  }

  cursor(): number {
    return this.db.get<{ sequence: number }>("SELECT last_sequence AS sequence FROM coordination_consumer WHERE consumer='duties'")?.sequence ?? 0;
  }

  record(sequence: number, checks: readonly CoordinationCheck[], now: string): void {
    this.db.tx(() => {
      for (const dot of new Set(checks.map(c => c.dotId)))
        this.db.run("INSERT OR IGNORE INTO coordination_rotation(dot_id,last_served) VALUES(?,0)", dot);
      for (const c of checks) this.db.run(`INSERT INTO coordination_pending
        (work_order_id,revision,dot_id,fingerprint,source_sequence,state,enqueued_at) VALUES(?,?,?,?,?,'pending',?)
        ON CONFLICT(work_order_id) DO UPDATE SET revision=excluded.revision,dot_id=excluded.dot_id,
        fingerprint=excluded.fingerprint,source_sequence=excluded.source_sequence,state='pending',enqueued_at=excluded.enqueued_at,checked_at=NULL
        WHERE coordination_pending.dot_id<>excluded.dot_id OR coordination_pending.fingerprint<>excluded.fingerprint OR coordination_pending.revision<>excluded.revision`,
        c.workOrderId, c.revision, c.dotId, c.fingerprint, c.sourceSequence, now);
      this.db.run("UPDATE coordination_consumer SET last_sequence=MAX(last_sequence,?) WHERE consumer='duties'", sequence);
    });
  }

  claim(): Pending | undefined {
    if (!this.hasPending()) return;
    return this.db.tx(() => {
      // Skip idle Dots by indexed existence probes. Never group every waiting
      // order again to select a single item from a long backlog.
      const flow = this.db.get<{ dotId: string }>(`SELECT r.dot_id AS dotId FROM coordination_rotation r
        WHERE EXISTS (SELECT 1 FROM coordination_pending p WHERE p.state='pending' AND p.dot_id=r.dot_id)
        ORDER BY r.last_served,r.dot_id LIMIT 1`);
      if (!flow) return;
      const row = this.db.get<Pending>(`SELECT ${fields} FROM coordination_pending
        WHERE state='pending' AND dot_id=? ORDER BY last_served,enqueued_at,work_order_id LIMIT 1`, flow.dotId)!;
      const served = this.db.get<{ next: number }>("SELECT COALESCE(MAX(last_served),0)+1 AS next FROM coordination_rotation")!.next;
      this.db.run("INSERT INTO coordination_rotation(dot_id,last_served) VALUES(?,?) ON CONFLICT(dot_id) DO UPDATE SET last_served=excluded.last_served", flow.dotId, served);
      this.db.run("UPDATE coordination_pending SET state='running',last_served=? WHERE work_order_id=?", served, row.workOrderId);
      return { ...row, state: "running" };
    });
  }

  finish(row: CoordinationCheck, now: string, retry = false): void {
    this.db.run(`UPDATE coordination_pending SET state=?,checked_at=?
      WHERE work_order_id=? AND revision=? AND fingerprint=? AND source_sequence=? AND state='running'`,
      retry ? "pending" : "checked", retry ? null : now, row.workOrderId, row.revision, row.fingerprint, row.sourceSequence);
  }

  hasPending() {
    return !!this.db.get("SELECT 1 FROM coordination_pending WHERE state='pending' LIMIT 1");
  }

  snapshot() {
    const counts = this.db.all<{ state: string; count: number }>("SELECT state,COUNT(*) AS count FROM coordination_pending WHERE state IN ('pending','running') GROUP BY state");
    return { sequence: this.cursor(), pending: counts.find(row => row.state === "pending")?.count ?? 0,
      running: counts.find(row => row.state === "running")?.count ?? 0 };
  }
}
