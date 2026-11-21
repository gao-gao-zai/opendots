// SPDX-License-Identifier: GPL-3.0-or-later
// review: account_limit pause whose resumesAt equals the one of an earlier pause that already auto-resumed
import { expect, test } from "vitest";
import type { CommandBodyInput } from "@opendots/contracts";
import { CoreHost, codexReady, createCodexDot } from "../testing/core-host.ts";
import { DotLimitTimers } from "./limit-timer.ts";

test("hitting the limit again right after the auto-resume (provider still reports the same reset time) still auto-resumes", async () => {
  const host = new CoreHost();
  codexReady(host);
  const dotId = createCodexDot(host);
  const pending: { fn: () => void; ms: number }[] = [];
  const timers = new DotLimitTimers({
    store: host.store,
    sink: host,
    feed: host,
    clock: host.clock,
    scheduler: { setTimeout: (fn: () => void, ms: number) => (pending.push({ fn, ms }), pending.length), clearTimeout: () => undefined },
    logger: { warn: () => {}, error: () => {} },
  });
  timers.start();
  const at = "2026-11-19T02:00:00.000Z";
  host.run("runtime", { type: "dot.pause", payload: { dotId, reason: "account_limit", resumesAt: at } } as CommandBodyInput);
  host.clock.advance(60 * 60 * 1000);
  pending.splice(0).forEach((t) => t.fn());
  await new Promise((r) => setTimeout(r, 5));
  expect(host.store.get("dots", dotId)!.status).toBe("idle");
  // The first request after the resume is still refused by the provider (its window flips a few seconds late) and Codex
  // reports the same resets_at again: the runtime pauses with the same resumesAt (already in the past).
  host.clock.advance(2_000);
  host.run("runtime", { type: "dot.pause", payload: { dotId, reason: "account_limit", resumesAt: at } } as CommandBodyInput);
  expect(host.store.get("dots", dotId)).toMatchObject({ status: "paused", pauseReason: "account_limit", pausedUntil: at });
  host.clock.advance(60_000);
  pending.splice(0).forEach((t) => t.fn());
  await new Promise((r) => setTimeout(r, 5));
  expect({ status: host.store.get("dots", dotId)!.status, armed: timers.armedTimers().length }).toEqual({ status: "idle", armed: 0 });
  timers.stop();
});
