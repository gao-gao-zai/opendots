// SPDX-License-Identifier: GPL-3.0-or-later
import { describe, expect, it } from "vitest";
import { dotQuotaRaw } from "../src/quota-snapshot.ts";
const scope = { sessionId: "session", brainGeneration: 1, runtimeUpdatedAt: "2026-11-19T00:00:00.000Z", loginGeneration: "login-1" };
const a = "2026-11-19T01:00:00.000Z", b = "2026-11-19T02:00:00.000Z";
const five = { status: "allowed" as const, rateLimitType: "five_hour", utilization: 0.2, resetsAt: 1_800_000_000 };
const seven = { status: "allowed_warning" as const, rateLimitType: "seven_day", utilization: 0.8 };

describe("Dot quota snapshots", () => {
  it("retains each labelled Claude window and its own observation time", () => {
    const first = dotQuotaRaw("claude", five, null, scope, a);
    const next = dotQuotaRaw("claude", seven, first, scope, b);
    expect(next).toEqual({ ...seven, windows: [{ ...five, at: a }, { ...seven, at: b }], dotObservationScope: scope });
    expect(dotQuotaRaw("claude", { ...five, utilization: 1 }, next, scope, b)).toMatchObject({ windows: [{ ...seven, at: b }, { ...five, utilization: 1, at: b }] });
  });
  it("never accumulates legacy Agent raw or another session, generation, login or runtime revision", () => {
    const first = dotQuotaRaw("claude", five, null, scope, a);
    for (const patch of [{ sessionId: "other" }, { brainGeneration: 2 }, { loginGeneration: "login-2" }, { runtimeUpdatedAt: b }]) {
      expect(dotQuotaRaw("claude", seven, first, { ...scope, ...patch }, b)).toMatchObject({ windows: [{ ...seven, at: b }] });
    }
    expect(dotQuotaRaw("claude", seven, { ...five, windows: [{ ...five, at: a }] }, scope, b)).toMatchObject({ windows: [{ ...seven, at: b }] });
  });
  it("Codex keeps both windows and strips metadata; wrong-provider and absent raw stay unknown", () => {
    const sample = { primary: { usedPercent: 10, windowDurationMins: 300, resetsAt: 1_800_000_000 }, secondary: { usedPercent: 70, windowDurationMins: 10080, resetsAt: 1_800_100_000 }, email: "private@example.com", planType: "private" };
    expect(dotQuotaRaw("codex", sample, null, scope, a)).toEqual({ primary: sample.primary, secondary: sample.secondary });
    expect(dotQuotaRaw("claude", sample, null, scope, a)).toBeNull();
    expect(dotQuotaRaw("codex", five, null, scope, a)).toBeNull();
    expect(dotQuotaRaw("codex", undefined, null, scope, a)).toBeNull();
  });
});
