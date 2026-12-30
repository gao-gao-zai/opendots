// SPDX-License-Identifier: MIT
import { describe, expect, it } from "vitest";
import { DotMapper } from "../src/dot-map.ts";
import type { SdkMessage } from "../src/sdk-types.ts";
const event = (rate_limit_info: unknown): SdkMessage => ({ type: "rate_limit_event", rate_limit_info } as SdkMessage);

describe("Dot quota observations", () => {
  it("reports quota windows without synthesizing a limit.reached from 100% or rejected status", () => {
    const mapper = new DotMapper();
    for (const status of ["allowed", "allowed_warning", "rejected"]) {
      expect(mapper.map(event({ status, utilization: 1, resetsAt: 1_800_000_000, rateLimitType: "five_hour", email: "private@example.com", accessToken: "secret" }), null)).toEqual([
        { type: "account.updated", usedPercent: 100, resetsAt: "2027-01-15T08:00:00.000Z", raw: { status, utilization: 1, resetsAt: 1_800_000_000, rateLimitType: "five_hour" } },
      ]);
    }
    expect(mapper.rateLimitResetsAt()).toBe("2027-01-15T08:00:00.000Z");
  });
  it("accepts percent utilization and milliseconds, keeps missing/invalid values unknown", () => {
    const mapper = new DotMapper();
    expect(mapper.map(event({ status: "allowed", utilization: 42, resetsAt: 1_800_000_000_000, rateLimitType: "seven_day" }), null)[0]).toMatchObject({ usedPercent: 42, resetsAt: "2027-01-15T08:00:00.000Z" });
    expect(mapper.map(event({ status: "allowed", utilization: NaN, resetsAt: Infinity, rateLimitType: "bad @type" }), null)).toEqual([
      { type: "account.updated", usedPercent: null, resetsAt: null, raw: { status: "allowed" } },
    ]);
    expect(mapper.map(event({ status: "unknown", utilization: 0.5 }), null)).toEqual([]);
  });
  it("context usage never becomes account quota", () => {
    const mapper = new DotMapper();
    mapper.map({ type: "assistant", parent_tool_use_id: null, message: { id: "a", content: [], usage: { input_tokens: 5000, output_tokens: 100 } } } as SdkMessage, null);
    const out: ReturnType<DotMapper["map"]> = [];
    mapper.flush(out);
    expect(out.some(e => e.type === "account.updated")).toBe(false);
    expect(mapper.lastRateLimit).toBeNull();
  });
});
