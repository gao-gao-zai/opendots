// SPDX-License-Identifier: GPL-3.0-or-later
import { DatabaseSync } from "node:sqlite";
import { afterEach, expect, it } from "vitest";
import { Db } from "../db/database.ts";
import { StatusOutbox, statusAnchor, statusEvent, type StatusReference } from "./outbox.ts";

const databases: Db[] = [];
function fixture() {
  const db = new Db(new DatabaseSync(":memory:"), ":memory:");
  databases.push(db);
  return { db, queue: new StatusOutbox(db) };
}
function ref(key = "receipt"): StatusReference {
  return { key, epoch: "bound-owner-epoch", account: "owner", thread: "topic", eventId: "inbound",
    eventAt: Date.now(), kind: "message", target: "wo:one", revision: 2, session: "dss:one", expires: Date.now() + 120_000 };
}
afterEach(() => { for (const db of databases.splice(0)) db.close(); });

it("persists only a bounded status reference and recovers definitely unsent records", () => {
  const { db, queue } = fixture();
  const pending = ref();
  expect(queue.enqueue(pending)).toBe(true);
  const restarted = new StatusOutbox(db);
  expect(restarted.pending(pending.epoch)).toEqual([pending]);
  expect(restarted.pending("another-binding")).toEqual([]);
  expect(restarted.enqueue({ ...ref("unsafe"), text: "password=not-to-persist" } as StatusReference)).toBe(false);
  const contents = JSON.stringify(db.all("SELECT * FROM bot_status_outbox"));
  expect(contents).not.toMatch(/password|not-to-persist|callback_data|command|card|buttons/);
  expect(JSON.parse(db.get<{ reference: string }>("SELECT reference FROM bot_status_outbox")!.reference)).toEqual(pending);
});

it("claims once and never recovers sending, unknown, rejected, expired or sent records", () => {
  const { db, queue } = fixture();
  const first = ref("in-flight");
  queue.enqueue(first);
  expect(queue.begin(first.key)).toBe(true);
  expect(queue.begin(first.key)).toBe(false);
  const restarted = new StatusOutbox(db);
  expect(db.get<{ state: string }>("SELECT state FROM bot_status_outbox WHERE key=?", first.key)?.state).toBe("unknown");
  expect(restarted.pending(first.epoch)).toEqual([]);
  for (const state of ["unknown", "rejected", "expired", "sent"] as const) {
    const next = ref(state);
    expect(restarted.enqueue(next)).toBe(true);
    expect(restarted.begin(next.key)).toBe(true);
    restarted.settle(next.key, state);
    expect(new StatusOutbox(db).pending(next.epoch)).toEqual([]);
    expect(restarted.begin(next.key)).toBe(false);
    expect(restarted.enqueue(next)).toBe(false);
  }
});

it("expires old input and invalidates references on purge, revocation or rebinding", () => {
  const { db, queue } = fixture();
  const old = { ...ref(), eventAt: Date.now() - 400_000, expires: Date.now() + 60_000 };
  expect(queue.enqueue(old)).toBe(false);
  expect(queue.enqueue({ ...ref(), expires: Date.now() - 1 })).toBe(false);
  const active = ref("active");
  queue.enqueue(active);
  queue.expire(active.key);
  expect(queue.pending(active.epoch)).toEqual([]);
  queue.enqueue(ref("other"));
  queue.invalidate(active.epoch);
  expect(db.all("SELECT * FROM bot_status_outbox")).toEqual([]);
});

it("reconstructs only a reply anchor and strips inbound commands and callbacks", () => {
  const event = { kind: "callback" as const, eventId: "interaction", replyEventId: "envelope", at: Date.now(),
    account: "owner", thread: "topic", ref: "executable-old-ref", replyTo: "old-card" };
  const stored = { ...ref(), ...statusAnchor(event) };
  expect(JSON.stringify(stored)).not.toContain("executable-old-ref");
  expect(statusEvent(stored)).toEqual({ kind: "callback", ref: "", eventId: "interaction", replyEventId: "envelope",
    at: event.at, account: "owner", thread: "topic" });
});
