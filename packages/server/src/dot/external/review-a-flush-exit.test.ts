// SPDX-License-Identifier: GPL-3.0-or-later
// review: the brain process exits during the memory-flush turn of a compaction
import { expect, test } from "vitest";
import { setup, usage } from "./review-a-env.ts";

test("process exit during the memory-flush turn: the flush is cut short, the compaction is not failed with a TypeError", async () => {
  const env = await setup();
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
  const id = env.host.store.find("dotCompactions", { dotId: env.dotId })[0]!.id;
  const run = env.rt.compact(id).catch((e) => e);
  await env.settle();
  expect(s.last().text).toContain("kind=compaction_flush");
  s.emit({ type: "turn.started" });
  s.confirm();
  await env.settle();
  s.emit({ type: "exited", code: 137, reason: "killed" });
  await env.settle();
  await env.settle();
  const c = env.host.store.get("dotCompactions", id)!;
  const info = { status: c.status, error: (c as { error?: unknown }).error ?? null, log: env.logger.lines.filter((l) => l.includes("压缩")).join(" / ") };
  expect(info.status, JSON.stringify(info)).not.toBe("failed");
  void run;
  await env.rt.stop({ crash: true });
});
