// SPDX-License-Identifier: GPL-3.0-or-later
// review: you pause the Dot while the memory-flush turn of a compaction (or the native compaction turn) is running
import { expect, test } from "vitest";
import { setup, usage } from "./review-a-env.ts";

async function toCompaction(env: Awaited<ReturnType<typeof setup>>) {
  env.send("one");
  await env.settle();
  const s = env.driver.session;
  s.emit({ type: "turn.started" });
  s.confirm();
  await env.settle();
  s.emit({ type: "item", item: { kind: "assistant_text", nativeId: "a1", text: "ok", tool: null, data: null } });
  s.emit(usage(170_000));
  s.emit({ type: "turn.ended", status: "completed", errorKind: null, message: null });
  await env.settle();
  return env.host.store.find("dotCompactions", { dotId: env.dotId })[0]!.id;
}

test("pause during the memory-flush turn interrupts the brain (m5-spec 2.14: pausing always interrupt())", async () => {
  const env = await setup();
  const id = await toCompaction(env);
  const s = env.driver.session;
  const run = env.rt.compact(id);
  await env.settle();
  expect(s.last().text).toContain("kind=compaction_flush");
  s.emit({ type: "turn.started" });
  s.confirm();
  await env.settle();
  // the flush turn is running (Codex keeps sampling); you pause the Dot
  env.host.run("user", { type: "dot.pause", payload: { dotId: env.dotId } } as never);
  await env.settle();
  await env.settle();
  expect(env.host.store.get("dots", env.dotId)!.status).toBe("paused");
  expect({ interrupted: s.calls.includes("interrupt"), closed: s.closed }).toEqual({ interrupted: true, closed: true });
  void run.catch(() => undefined);
  await env.rt.stop({ crash: true });
});

test("pause during the native compaction turn interrupts the brain", async () => {
  const env = await setup();
  const id = await toCompaction(env);
  const s = env.driver.session;
  const run = env.rt.compact(id);
  await env.settle();
  s.emit({ type: "turn.started" });
  s.confirm();
  await env.settle();
  s.emit({ type: "turn.ended", status: "completed", errorKind: null, message: null });
  await env.settle();
  expect(s.calls).toContain("compact");
  s.emit({ type: "turn.started" });
  await env.settle();
  const before = s.calls.filter((c) => c === "interrupt").length;
  env.host.run("user", { type: "dot.pause", payload: { dotId: env.dotId } } as never);
  await env.settle();
  await env.settle();
  expect(env.host.store.get("dots", env.dotId)!.status).toBe("paused");
  expect({ interrupted: s.calls.filter((c) => c === "interrupt").length > before, closed: s.closed }).toEqual({ interrupted: true, closed: true });
  void run.catch(() => undefined);
  await env.rt.stop({ crash: true });
});
