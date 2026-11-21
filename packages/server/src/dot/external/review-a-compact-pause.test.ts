// SPDX-License-Identifier: GPL-3.0-or-later
// review: compaction stopped at a phase by the spend cap (m5-spec 2.12 "resume from the stopped phase") never continues on an external-brain Dot
import { expect, test } from "vitest";
import { FakeBrainDriver } from "../testing/fake-brain.ts";
import { setup, usage } from "./review-a-env.ts";

test("cap reached at the start of a compaction phase: after resume the compaction continues from that phase", async () => {
  const driver = new FakeBrainDriver("codex");
  driver.result = { costSource: "agent_reported" };
  const env = await setup({ driver, settings: { runaway: { dailyCostUsd: 10 } } });
  env.send("one");
  await env.settle();
  const s = driver.session;
  s.emit({ type: "turn.started" });
  s.confirm();
  await env.settle();
  s.emit({ type: "item", item: { kind: "assistant_text", nativeId: "a1", text: "ok", tool: null, data: null } });
  s.emit(usage(170_000));
  s.emit({ type: "turn.ended", status: "completed", errorKind: null, message: null, costUsd: 1 });
  await env.settle();
  const c = env.host.store.find("dotCompactions", { dotId: env.dotId })[0]!;
  expect(c).toMatchObject({ trigger: "threshold", status: "saving_memory" });
  // the cap is lowered before the compaction action runs: the phase start check pauses the Dot, the record stays in its phase
  env.host.run("user", { type: "settings.update", payload: { patch: { runaway: { dailyCostUsd: 0.5 } } } } as never);
  const effectsBefore = env.host.effects.filter((e) => e.type === "dot.compact").length;
  await env.rt.compact(c.id);
  await env.settle();
  expect(env.host.store.get("dots", env.dotId)).toMatchObject({ status: "paused", compacting: true });
  expect(env.host.store.get("dotCompactions", c.id)!.status).toBe("saving_memory");
  // you raise the cap and resume
  env.host.run("user", { type: "settings.update", payload: { patch: { runaway: { dailyCostUsd: 100 } } } } as never);
  if (env.host.store.get("dots", env.dotId)!.status === "paused") env.host.run("user", { type: "dot.resume", payload: { dotId: env.dotId } } as never);
  await env.settle();
  await env.settle();
  const dot = env.host.store.get("dots", env.dotId)!;
  const newCompactEffects = env.host.effects.filter((e) => e.type === "dot.compact").length - effectsBefore;
  const flushSent = s.accepted().some((d) => d.text.includes("kind=compaction_flush"));
  // something must pick the compaction up again: a new dot.compact action, or the runtime continuing the phase itself
  expect({ status: dot.status, compacting: dot.compacting, resumed: newCompactEffects > 0 || flushSent }).toEqual({ status: "idle", compacting: true, resumed: true });
  await env.rt.stop();
});
