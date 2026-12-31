// SPDX-License-Identifier: GPL-3.0-or-later
import { expect, it } from "vitest";
import { FairQueue } from "./fair-queue.ts";
const turn = () => new Promise<void>(resolve => setImmediate(resolve));
function latch() { let open!: () => void; const done = new Promise<void>(resolve => { open = resolve; }); return { done, open }; }

it("keeps a flow serial, rotates waiting flows, and bounds independent model requests", async () => {
  const queue = new FairQueue(2, 8, 32), first = latch(), second = latch();
  const started: string[] = [];
  const job = (key: string, flow: string, done = Promise.resolve()) => ({ key, flow, run: async () => { started.push(key); await done; } });
  queue.add(job("a1", "a", first.done)); queue.add(job("a2", "a"));
  queue.add(job("b1", "b", second.done)); queue.add(job("c1", "c"));
  await turn(); expect(started).toEqual(["a1", "b1"]);
  expect(queue.snapshot()).toEqual({ running: 2, queued: 2 });
  first.open(); await turn(); await turn();
  expect(started.slice(0, 3)).toEqual(["a1", "b1", "c1"]);
  second.open(); await turn(); await turn();
  expect(started).toEqual(["a1", "b1", "c1", "a2"]);
});

it("deduplicates receipt identities, cancels unstarted work, and never retries a failed job", async () => {
  const queue = new FairQueue(1, 2, 2), gate = latch(); let calls = 0;
  const first = { key: "first", flow: "a", run: async () => { calls++; await gate.done; throw Error("possibly billed"); } };
  expect(queue.add(first)).toBe(true); expect(queue.add(first)).toBe(true);
  expect(queue.add({ key: "cancelled", flow: "a", run: async () => { calls += 100; } })).toBe(true);
  expect(queue.add({ key: "overflow", flow: "b", run: async () => {} })).toBe(false);
  await turn(); expect(queue.cancel("first")).toBe(false); expect(queue.cancel("cancelled")).toBe(true);
  gate.open(); await turn(); await turn();
  expect(calls).toBe(1); expect(queue.snapshot()).toEqual({ running: 0, queued: 0 });
});

it("drops unsent jobs, waits for final usage and closes admission during shutdown", async () => {
  const queue = new FairQueue(), live = latch();
  let sent = 0, discarded = 0, drained = false;
  queue.add({ key: "active", flow: "dot", run: async () => { sent++; await live.done; } });
  queue.add({ key: "queued", flow: "dot", run: async () => { sent++; }, discard: () => { discarded++; } });
  await turn();
  const done = queue.stop();
  expect(queue.stop()).toBe(done);
  void done.then(() => { drained = true; });
  await turn();
  expect(queue.signal.aborted).toBe(true);
  expect(queue.deadline.aborted).toBe(false);
  expect(queue.add({ key: "other", flow: "other", run: async () => { sent++; } })).toBe(false);
  expect({ sent, discarded, drained }).toEqual({ sent: 1, discarded: 1, drained: false });
  live.open(); await done;
  expect(queue.snapshot()).toEqual({ running: 0, queued: 0 });
});
