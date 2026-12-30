// SPDX-License-Identifier: GPL-3.0-or-later
import { describe, expect, it } from "vitest";
import { AccountQuotaSample, ClaudeQuotaSample, CodexQuotaSample } from "../src/account-quota.ts";

describe("passive quota whitelist", () => {
  it("strips private fields recursively and retains Codex numeric balances", () => {
    const value = CodexQuotaSample.parse({ primary: { usedPercent: 20, resetsAt: 1_800_000_000, secret: "hidden" }, secondary: null, credits: { hasCredits: true, unlimited: false, balance: "12.50", accountId: "private" }, email: "private@example.com" });
    expect(value).toEqual({ primary: { usedPercent: 20, resetsAt: 1_800_000_000 }, secondary: null, credits: { hasCredits: true, unlimited: false, balance: "12.50" } });
    expect(CodexQuotaSample.safeParse({ primary: null, secondary: null, credits: { hasCredits: true, unlimited: false, balance: "not-a-number" } }).success).toBe(false);
  });
  it("accepts old Claude info shape, strips unknown fields and rejects nonfinite/context samples", () => {
    expect(ClaudeQuotaSample.parse({ status: "allowed", rateLimitType: "five_hour", utilization: 0.2, email: "private@example.com", contextTokens: 123 })).toEqual({ status: "allowed", rateLimitType: "five_hour", utilization: 0.2 });
    expect(AccountQuotaSample.safeParse({ contextTokens: 100, window: 1000 }).success).toBe(false);
    expect(ClaudeQuotaSample.safeParse({ status: "allowed", utilization: Infinity }).success).toBe(false);
    expect(ClaudeQuotaSample.safeParse({ status: "allowed", rateLimitType: "email@example.com" }).success).toBe(false);
  });
});
