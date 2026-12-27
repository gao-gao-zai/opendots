// SPDX-License-Identifier: GPL-3.0-or-later
import { z } from "zod";
import type { BotEvent } from "@opendots/contracts";
import type { Db } from "../db/database.ts";
import type { Receipt } from "./transport.ts";

const opaque = z.string().min(1).max(512);
const reference = z.strictObject({
  key: opaque, epoch: opaque, account: opaque, thread: z.string().max(512),
  eventId: opaque, eventAt: z.number().finite(), replyEventId: opaque.optional(),
  kind: z.enum(["message", "callback"]), target: opaque, revision: z.int().positive(),
  session: opaque, expires: z.number().finite(),
});
const observation = reference.extend({
  slot: opaque, message: opaque, stamp: opaque, sequence: z.int().nonnegative(),
});
export type Observation = z.infer<typeof observation>;
export type StatusReference = z.infer<typeof reference>;

/** Only a reconstructable status reference survives. Never store cards, input,
 * answers, callbacks, permissions, credentials or executable command bodies. */
export class StatusOutbox {
  private db: Db;
  constructor(db: Db) {
    this.db = db;
    db.exec(`CREATE TABLE IF NOT EXISTS bot_observations(
      epoch TEXT NOT NULL, slot TEXT NOT NULL, reference TEXT NOT NULL, expires INTEGER NOT NULL,
      PRIMARY KEY(epoch,slot));
      CREATE TABLE IF NOT EXISTS bot_status_outbox(
      key TEXT PRIMARY KEY, epoch TEXT NOT NULL, expires INTEGER NOT NULL,
      state TEXT NOT NULL, reference TEXT NOT NULL
    ); CREATE INDEX IF NOT EXISTS bot_status_queue ON bot_status_outbox(epoch,state,expires);`);
    // A process can stop between the network call and its receipt. Such work
    // must never become queued again, even if the platform did not reply.
    db.run("UPDATE bot_status_outbox SET state='unknown' WHERE state='sending'");
    db.run("DELETE FROM bot_status_outbox WHERE expires < ?", Date.now() - 30 * 86400_000);
  }
  enqueue(value: StatusReference) {
    const parsed = reference.safeParse(value);
    if (!parsed.success || parsed.data.expires <= Date.now() ||
        parsed.data.expires > parsed.data.eventAt + 300_000 || parsed.data.eventAt > Date.now() + 30_000) return false;
    const count = this.db.get<{ n: number }>(
      "SELECT COUNT(*) n FROM bot_status_outbox WHERE epoch=? AND state='queued' AND expires>?", value.epoch, Date.now());
    if ((count?.n ?? 0) >= 64) return false;
    return !!this.db.run("INSERT OR IGNORE INTO bot_status_outbox(key,epoch,expires,state,reference) VALUES(?,?,?,'queued',?)",
      value.key, value.epoch, value.expires, JSON.stringify(parsed.data)).changes;
  }
  pending(epoch: string): StatusReference[] {
    this.db.run("UPDATE bot_status_outbox SET state='expired' WHERE state='queued' AND expires<=?", Date.now());
    return this.db.all<{ key: string; reference: string }>(
      "SELECT key,reference FROM bot_status_outbox WHERE epoch=? AND state='queued' AND expires>? ORDER BY rowid LIMIT 64",
      epoch, Date.now()).flatMap(row => {
      try {
        const parsed = reference.safeParse(JSON.parse(row.reference));
        if (parsed.success && parsed.data.key === row.key && parsed.data.epoch === epoch &&
            parsed.data.expires <= parsed.data.eventAt + 300_000) return [parsed.data];
      } catch { /* A malformed private record cannot authorize delivery. */ }
      this.db.run("UPDATE bot_status_outbox SET state='expired' WHERE key=? AND state='queued'", row.key);
      return [];
    });
  }
  begin(key: string) {
    return !!this.db.run("UPDATE bot_status_outbox SET state='sending' WHERE key=? AND state='queued' AND expires>?",
      key, Date.now()).changes;
  }
  settle(key: string, state: Receipt["state"]) {
    this.db.run("UPDATE bot_status_outbox SET state=? WHERE key=? AND state='sending'", state, key);
  }
  expire(key: string) {
    this.db.run("UPDATE bot_status_outbox SET state='expired' WHERE key=? AND state='queued'", key);
  }
  // A watch is not a retry: it points at a confirmed delivery and a fingerprint
  // of a restricted projection. Consume before sending, re-arm only on success.
  observe(value: Observation) {
    const parsed = observation.safeParse(value);
    if (!parsed.success || value.expires <= Date.now() || value.expires > value.eventAt + 86400_000) return false;
    this.db.run("INSERT OR REPLACE INTO bot_observations(epoch,slot,reference,expires) VALUES(?,?,?,?)",
      value.epoch, value.slot, JSON.stringify(parsed.data), value.expires);
    return true;
  }
  forget(epoch: string, slot: string) {
    return !!this.db.run("DELETE FROM bot_observations WHERE epoch=? AND slot=?", epoch, slot).changes;
  }
  observations(epoch: string): Observation[] {
    this.db.run("DELETE FROM bot_observations WHERE expires<=?", Date.now());
    return this.db.all<{ slot: string; reference: string; expires: number }>(
      "SELECT slot,reference,expires FROM bot_observations WHERE epoch=? ORDER BY rowid DESC", epoch
    ).flatMap((row, index) => {
      try {
        const v = observation.parse(JSON.parse(row.reference));
        if (index < 32 && v.epoch === epoch && v.slot === row.slot && v.expires === row.expires &&
            v.expires <= v.eventAt + 86400_000 && this.db.get(
              "SELECT 1 FROM bot_receipts WHERE key=? AND thread=? AND epoch=? AND state='sent' AND message=? AND target=? AND revision=?",
              v.key, v.thread, epoch, v.message, v.target, v.revision)) return [v];
      } catch { /* invalid reference */ }
      this.forget(epoch, row.slot);
      return [];
    });
  }
  invalidate(epoch: string) {
    this.db.run("DELETE FROM bot_observations WHERE epoch=?", epoch);
    this.db.run("DELETE FROM bot_status_outbox WHERE epoch=?", epoch);
  }
}

export function statusAnchor(e: BotEvent): Pick<StatusReference,
    "account" | "thread" | "eventId" | "eventAt" | "replyEventId" | "kind"> {
  return { account: e.account, thread: e.thread, eventId: e.eventId, eventAt: e.at,
    ...(e.replyEventId && { replyEventId: e.replyEventId }), kind: e.kind === "message" ? "message" : "callback" };
}

export function statusEvent(r: StatusReference): BotEvent {
  const peer = { account: r.account, thread: r.thread, eventId: r.eventId, at: r.eventAt,
    ...(r.replyEventId && { replyEventId: r.replyEventId }) };
  return r.kind === "message" ? { ...peer, kind: "message", text: "" } : { ...peer, kind: "callback", ref: "" };
}
