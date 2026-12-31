// SPDX-License-Identifier: GPL-3.0-or-later
import { expect, it } from "vitest";
import { openDatabase } from "../db/database.ts";
import { CoordinationStore, type CoordinationCheck } from "./store.ts";
const now = "2026-11-15T00:00:00.000Z";
const row = (workOrderId: string, dotId = "a", fingerprint = "fact"): CoordinationCheck => ({ workOrderId, dotId, fingerprint, revision: 1, sourceSequence: 10 });

it("commits work with its cursor, coalesces identical facts and retains a changed fact when an older check finishes", () => {
  const db = openDatabase(":memory:");
  try {
    const store = new CoordinationStore(db); store.initialize(5);
    store.record(10, [row("one")], now); const first = store.claim()!;
    store.record(11, [row("one")], now); store.finish(first, now);
    expect(store.snapshot()).toEqual({ sequence: 11, pending: 0, running: 0 });
    store.record(12, [{ ...row("one", "a", "changed"), sourceSequence: 12 }], now);
    store.finish(first, now);
    expect(store.snapshot().pending).toBe(1);
    expect(() => store.record(13, [{ ...row("invalid"), revision: 0 }], now)).toThrow();
    expect(store.cursor()).toBe(12);
  } finally { db.close(); }
});

it("recovers an interrupted claim and rotates Dots durably instead of letting a busy Dot take the queue", () => {
  const db = openDatabase(":memory:");
  try {
    let store = new CoordinationStore(db); store.initialize(1);
    store.record(10, [row("a-one"), row("a-two"), row("b-one", "b")], now);
    expect(store.claim()!.workOrderId).toBe("a-one");
    store = new CoordinationStore(db); store.initialize(999);
    expect(store.cursor()).toBe(10);
    expect(store.claim()!.workOrderId).toBe("b-one");
    expect(store.claim()!.workOrderId).toBe("a-two");
  } finally { db.close(); }
});

it("rotates ten thousand pending records without duplicate claims or a lost wake after restart", () => {
  const db = openDatabase(":memory:");
  try {
    let store = new CoordinationStore(db); store.initialize(1);
    const many = Array.from({ length: 10_000 }, (_, i) => row("order-" + i, "dot-" + (i % 8)));
    store.record(10, many, now);
    const seen = new Set<string>();
    for (let i = 0; i < 4; ++i) {
      const round = new Set<string>();
      for (let j = 0; j < 8; ++j) {
        const claim = store.claim()!;
        round.add(claim.dotId); seen.add(claim.workOrderId);
        store.finish(claim, now);
      }
      expect(round.size).toBe(8);
      store = new CoordinationStore(db); store.initialize(20);
    }
    expect(seen.size).toBe(32);
    expect(store.snapshot()).toEqual({ sequence: 10, pending: 9968, running: 0 });
  } finally { db.close(); }
});
