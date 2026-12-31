// SPDX-License-Identifier: GPL-3.0-or-later
import { describe, expect, it } from "vitest";
import { CODEX_RUNTIME_ID, type Account, type AgentRuntime, type PlatformQuota } from "@opendots/contracts";
import { builtinRuntime } from "@opendots/core";
import { selectReadOnlyExecutors, type ExecutionSelectionInput } from "./select.ts";

const base = Date.parse("2026-01-01T00:00:00Z");
const iso = (offset = 0) => new Date(base + offset).toISOString();
const generation = "00000000-0000-4000-8000-000000000001";
function runtime(id = "a"): AgentRuntime {
  const rt = builtinRuntime(CODEX_RUNTIME_ID, iso())!;
  return { ...rt, id, accountId: "account:" + id, defaultModel: "demo", status: { ...rt.status, state: "ready", loginGeneration: generation,
    supportedLevels: ["read_only"], models: ["demo"], probedAt: iso() } };
}
function quota(at = iso()): PlatformQuota {
  return { id: "opaque-row", name: "合成账户", kind: "runtime", platform: "Codex", status: "ok", source: "official", at,
    windows: [{ label: "5h", remaining: 80, unit: "percent", resetsAt: null }], limitedUntil: null, refreshable: true, detail: "合成观测" };
}
function fixture(...runtimes: AgentRuntime[]): ExecutionSelectionInput {
  if (!runtimes.length) runtimes.push(runtime());
  return { nowMs: base + 60_000, runtimes, accounts: [], project: { id: "p", machineId: null },
    workspace: { id: "w", projectId: "p", machineId: null, status: "ready", kind: "project_root", workOrderId: null },
    permission: { projectIds: ["p"], readOnly: true }, authorizedRuntimeIds: runtimes.map(r => r.id),
    approvedAccounts: runtimes.map(r => ({ runtimeId: r.id, accountId: r.accountId, loginGeneration: r.status.loginGeneration ?? null })),
    quotas: runtimes.map(r => ({ runtimeId: r.id, accountId: r.accountId, loginGeneration: r.status.loginGeneration ?? null,
      sharedAccountKey: "shared:" + r.accountId, quota: quota() })), budget: { strict: false, problem: null } };
}
const codes = (input: ExecutionSelectionInput, id = "a") => selectReadOnlyExecutors(input).candidates.find(c => c.runtimeId === id)!.reasons.map(r => r.code);
function account(rt: AgentRuntime, until: string): Account {
  return { id: rt.accountId, runtimeId: rt.id, label: "合成", driver: rt.kind, limitedUntil: until,
    limitObservation: { at: iso(), loginGeneration: generation }, lastSnapshot: null, updatedAt: iso() };
}

describe("S2 read-only execution selection", () => {
  it("returns a passive directory without choosing or mutating any input", () => {
    const input = fixture();
    const before = structuredClone(input);
    const result = selectReadOnlyExecutors(input);
    expect(result.eligibleRuntimeIds).toEqual(["a"]);
    expect(result.candidates[0]).toMatchObject({ status: "eligible", reasons: [] });
    expect(result).not.toHaveProperty("selectedRuntimeId");
    result.candidates[0]!.quota!.windows[0]!.remaining = 0;
    expect(input).toEqual(before);
  });

  it.each(["remote", "foreign", "not_ready", "merge", "dedicated"])("rejects %s workspace scope", variant => {
    const input = fixture();
    if (variant === "remote") input.workspace!.machineId = "remote";
    if (variant === "foreign") input.workspace!.projectId = "other";
    if (variant === "not_ready") input.workspace!.status = "initializing";
    if (variant === "merge") input.workspace!.kind = "merge_temp";
    if (variant === "dedicated") input.workspace!.workOrderId = "another-order";
    expect(codes(input)).toContain("scope");
    expect(selectReadOnlyExecutors(input).eligibleRuntimeIds).toEqual([]);
  });

  it("filters real isolation, current login, permissions and hard budget before quota preferences", () => {
    const input = fixture(runtime("a"), runtime("b"));
    input.preferredRuntimeId = "a";
    input.runtimes[0]!.kind = "claude";
    input.runtimes[1]!.status.state = "needs_auth";
    input.permission.projectIds = [];
    input.budget.strict = true;
    expect(codes(input)).toEqual(expect.arrayContaining(["isolation", "permission", "hard_budget"]));
    expect(codes(input, "b")).toContain("login");
    expect(selectReadOnlyExecutors(input).eligibleRuntimeIds).toEqual([]);
  });

  it("does not silently replace an unavailable named executor with broader isolation", () => {
    const input = fixture(runtime("a"), runtime("b"));
    input.preferredRuntimeId = "a";
    input.runtimes[0]!.enabled = false;
    input.runtimes[1]!.kind = "claude";
    expect(selectReadOnlyExecutors(input).eligibleRuntimeIds).toEqual([]);
    expect(codes(input)).toContain("disabled");
    expect(codes(input, "b")).toContain("isolation");
  });

  it("keeps strict caps and existing budget reservations separate from upstream balances", () => {
    const input = fixture();
    input.budget.problem = "同一目标的剩余预算不足，请核对其他任务的预留";
    expect(codes(input)).toContain("budget");
    expect(selectReadOnlyExecutors(input).eligibleRuntimeIds).toEqual([]);
    input.budget = { strict: true, problem: null };
    expect(codes(input)).toContain("hard_budget");
  });

  it("requires an approved current identity and refuses changing accounts", () => {
    const input = fixture(runtime("a"), runtime("b"));
    input.refusedAccountSwitch = input.approvedAccounts[0];
    input.quotas[0]!.quota.windows[0]!.remaining = 0;
    expect(codes(input, "b")).toContain("account_switch_refused");
    expect(selectReadOnlyExecutors(input).eligibleRuntimeIds).toEqual([]);
    input.refusedAccountSwitch = undefined;
    input.approvedAccounts = [];
    expect(codes(input, "b")).toContain("account_approval");
    expect(selectReadOnlyExecutors(input).candidates.find(c => c.runtimeId === "b")!.status).toBe("confirmation_required");
  });

  it("invalidates both approval and old quota when account login generation changes", () => {
    const input = fixture();
    input.runtimes[0]!.status.loginGeneration = "00000000-0000-4000-8000-000000000002";
    expect(codes(input)).toEqual(expect.arrayContaining(["account_changed", "quota_unknown"]));
    expect(selectReadOnlyExecutors(input).eligibleRuntimeIds).toEqual([]);
  });

  it("rejects a quota sample from before reconfiguration even if pinned to the current identity", () => {
    const input = fixture();
    input.runtimes[0]!.updatedAt = iso(30_000);
    expect(codes(input)).toContain("account_changed");
  });

  it("keeps shared-account windows distinct and never offsets an exhausted window", () => {
    const input = fixture(runtime("a"), runtime("b"));
    input.quotas.forEach(q => {
      q.sharedAccountKey = "one-account";
      q.quota.windows.push({ label: "week", remaining: 0, unit: "requests", resetsAt: iso(3_600_000) });
    });
    const result = selectReadOnlyExecutors(input);
    expect(result.sharedAccounts).toHaveLength(1);
    expect(result.sharedAccounts[0]!.runtimeIds).toEqual(["a", "b"]);
    expect(result.sharedAccounts[0]!.quota.windows.map(w => w.remaining)).toEqual([80, 0]);
    expect(result.eligibleRuntimeIds).toEqual([]);
    expect(codes(input, "b")).toContain("quota_exhausted");
  });

  it("uses the newest whole sample for all executor views of a shared account", () => {
    const input = fixture(runtime("a"), runtime("b"));
    input.quotas.forEach(q => q.sharedAccountKey = "one-account");
    input.quotas[1]!.quota = quota(iso(30_000));
    input.quotas[1]!.quota.windows[0]!.remaining = 0;
    expect(codes(input)).toContain("quota_exhausted");
    expect(selectReadOnlyExecutors(input).eligibleRuntimeIds).toEqual([]);
  });

  it("waits for evidence when simultaneous shared observations conflict", () => {
    const input = fixture(runtime("a"), runtime("b"));
    input.quotas.forEach(q => q.sharedAccountKey = "one-account");
    input.quotas[1]!.quota.windows[0]!.remaining = 3;
    expect(codes(input)).toContain("quota_unknown");
    expect(selectReadOnlyExecutors(input).eligibleRuntimeIds).toEqual([]);
  });

  it("propagates a generation-valid account limit to shared executor views", () => {
    const input = fixture(runtime("a"), runtime("b"));
    input.quotas.forEach(q => q.sharedAccountKey = "one-account");
    input.accounts = [account(input.runtimes[0]!, iso(120_000))];
    expect(codes(input, "b")).toContain("limited");
    expect(selectReadOnlyExecutors(input).eligibleRuntimeIds).toEqual([]);
    input.nowMs = base + 120_000;
    expect(codes(input, "b")).toContain("reset_wait");
    input.quotas[0]!.quota = quota(iso(120_001));
    input.nowMs++;
    expect(selectReadOnlyExecutors(input).eligibleRuntimeIds).toEqual(["a", "b"]);
  });

  it("waits after the reset boundary until a new sample arrives", () => {
    const input = fixture();
    input.quotas[0]!.quota.windows[0]!.resetsAt = iso(60_000);
    expect(codes(input)).toContain("reset_wait");
    input.quotas[0]!.quota = quota(iso(60_000));
    expect(selectReadOnlyExecutors(input).eligibleRuntimeIds).toEqual(["a"]);
    input.accounts = [account(input.runtimes[0]!, iso(60_000))];
    expect(codes(input)).toContain("reset_wait");
    input.nowMs++;
    input.quotas[0]!.quota = quota(iso(60_001));
    expect(selectReadOnlyExecutors(input).eligibleRuntimeIds).toEqual(["a"]);
  });

  it.each(["old", "none", "reported", "missing", "unknown", "future", "unsupported"])("keeps %s evidence distinct from zero and unlimited", variant => {
    const input = fixture();
    const q = input.quotas[0]!.quota;
    if (variant === "old") input.nowMs = base + 20 * 60_000;
    if (variant === "none") q.source = "none";
    if (variant === "reported") q.source = "reported";
    if (variant === "missing") input.quotas = [];
    if (variant === "unknown") q.windows[0]!.remaining = null;
    if (variant === "future") q.at = iso(120_000);
    if (variant === "unsupported") q.status = "unsupported";
    expect(selectReadOnlyExecutors(input).eligibleRuntimeIds).toEqual([]);
    expect(codes(input)).toContain(variant === "old" ? "quota_stale" : "quota_unknown");
  });

  it("accepts explicit unlimited but does not turn a known zero into unlimited", () => {
    const input = fixture();
    input.quotas[0]!.quota.windows[0] = { label: "explicit", unit: "requests", remaining: null, unlimited: true, resetsAt: null };
    expect(selectReadOnlyExecutors(input).eligibleRuntimeIds).toEqual(["a"]);
    input.quotas[0]!.quota.windows[0]!.remaining = 0;
    expect(codes(input)).toContain("quota_exhausted");
  });

  it("ranks named, role default, model, freshness, queue, comparable prices, then stable ID", () => {
    const input = fixture(runtime("z"), runtime("c"), runtime("a"), runtime("b"));
    input.preferredRuntimeId = "z";
    input.defaultRuntimeId = "c";
    input.queued = new Map([["a", 2], ["b", 0]]);
    expect(selectReadOnlyExecutors(input).eligibleRuntimeIds).toEqual(["z", "c", "b", "a"]);
    input.preferredRuntimeId = undefined;
    input.defaultRuntimeId = undefined;
    input.queued = new Map();
    expect(selectReadOnlyExecutors(input).eligibleRuntimeIds).toEqual(["a", "b", "c", "z"]);
    input.quotas[0]!.quota.at = iso(30_000);
    expect(selectReadOnlyExecutors(input).eligibleRuntimeIds[0]).toBe("z");
  });

  it("keeps unsupported requested models unavailable and does not treat unknown prices as free", () => {
    const input = fixture(runtime("a"), runtime("b"), runtime("c"));
    input.runtimes[0]!.price = null;
    input.runtimes[1]!.price = { inputPerM: 5, outputPerM: 5, cacheReadPerM: 0, cacheWritePerM: 0 };
    input.runtimes[2]!.price = { inputPerM: 1, outputPerM: 1, cacheReadPerM: 0, cacheWritePerM: 0 };
    expect(selectReadOnlyExecutors(input).eligibleRuntimeIds).toEqual(["c", "b", "a"]);
    input.requestedModel = "not-installed";
    expect(codes(input)).toContain("model");
    expect(selectReadOnlyExecutors(input).eligibleRuntimeIds).toEqual([]);
  });
});
