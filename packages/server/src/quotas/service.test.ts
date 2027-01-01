// SPDX-License-Identifier: GPL-3.0-or-later
import { afterEach, describe, expect, it, vi } from "vitest";
import { CLAUDE_RUNTIME_ID, CODEX_RUNTIME_ID, DEFAULT_SETTINGS, type Account, type Dot, DotBrain, type AgentRuntime, type QuotaWindow } from "@opendots/contracts";
import { builtinRuntime } from "@opendots/core";
import { QuotaService } from "./service.ts";
import type { ReadStore } from "../types.ts";

const window: QuotaWindow = { label: "5 小时", unit: "percent", remaining: 73, resetsAt: null };
const base = Date.parse("2026-01-01T00:00:00Z");
const api = { label: "团队", provider: "deepseek", apiKeySecret: "private-name", baseUrl: null };

function fixture(verified = false) {
  let now = base;
  const clock = { now: () => new Date(now).toISOString(), nowMs: () => now };
  const settings = structuredClone(DEFAULT_SETTINGS);
  const codex = builtinRuntime(CODEX_RUNTIME_ID, clock.now())!;
  codex.status = { ...codex.status, state: "ready" };
  const runtimes = [codex];
  const dots: Pick<Dot, "id" | "name" | "archivedAt" | "brain" | "model">[] = [];
  const accounts = new Map<string, Account>();
  const store = {
    settings: () => settings, secretNames: () => ["private-name"],
    find: (kind: string) => kind === "agentRuntimes" ? runtimes : kind === "dots" ? dots : [],
    get: (type: string, id: string) => type === "accounts" ? accounts.get(id) : undefined,
  } as unknown as ReadStore;
  const runtime = vi.fn(async (_rt: AgentRuntime, _signal: AbortSignal) => [window]);
  const verifiedCodex = vi.fn(async (_rt: AgentRuntime, _signal: AbortSignal) => [window]);
  const reveal = vi.fn(() => "synthetic-key");
  const request = vi.fn(async () => Response.json({
    is_available: true, balance_infos: [{ currency: "CNY", total_balance: "9.12" }], user: "not-public",
  }));
  const open = vi.fn(() => true);
  const service = new QuotaService({ store, clock, runtime, ...(verified && { verifiedCodex }), open, reveal, request, redact: s => s.replaceAll("synthetic-key", "[hidden]") });
  const row = (platform = "Codex") => service.overview().items.find(i => i.platform === platform)!;
  return { service, row, dots, accounts, runtimes, settings, codex, clock, open, reveal, runtime, verifiedCodex, request, advance: (ms: number) => { now += ms; } };
}

afterEach(() => vi.useRealTimers());

describe("QuotaService", () => {
  it("S7 X08 two Dots share a depleted account until a new sample and neither inherits it after a login switch", async () => {
    const f = fixture(true);
    f.codex.status.loginGeneration = "00000000-0000-4000-8000-000000000001";
    const ids = ["specialist-a", "specialist-b"];
    for (const id of ids) f.dots.push({ id, name: id, brain: DotBrain.parse({ kind: "codex", runtimeId: f.codex.id }), model: null });
    const read = (id: string) => {
      const view = f.service.overview(id);
      return view.items.find(row => row.id === view.currentId)!;
    };
    const selection = () => f.service.selectionOverview().find(row => row.runtimeId === f.codex.id)!;
    const key = selection().sharedAccountKey;
    f.verifiedCodex.mockResolvedValueOnce([{ ...window, remaining: 0, resetsAt: new Date(base + 60_000).toISOString() }]);
    await Promise.all(ids.map(id => f.service.refresh(read(id).id)));
    expect(f.verifiedCodex).toHaveBeenCalledTimes(1);
    expect(ids.map(id => read(id).windows[0]!.remaining)).toEqual([0, 0]);
    expect(selection().quota.windows[0]!.remaining).toBe(0);
    f.advance(60_000);
    expect(ids.map(id => read(id).windows[0]?.remaining ?? null)).toEqual([null, null]);
    expect(selection().quota.windows[0]?.remaining ?? null).toBeNull();
    expect(f.verifiedCodex).toHaveBeenCalledTimes(1);
    await f.service.refresh(read(ids[1]!).id);
    expect(ids.map(id => read(id).windows[0]!.remaining)).toEqual([73, 73]);
    expect(selection().sharedAccountKey).toBe(key);
    f.codex.status.loginGeneration = "00000000-0000-4000-8000-000000000002";
    expect(selection().sharedAccountKey).not.toBe(key);
    expect(selection().quota.windows).toEqual([]);
    for (const id of ids) expect(read(id).windows).toEqual([]);
    expect(f.verifiedCodex).toHaveBeenCalledTimes(2);
    expect(f.reveal).not.toHaveBeenCalled();
    expect(f.runtime).not.toHaveBeenCalled();
  });

  it("joins runtime identity to the same passive cached projection without probes or secret reads", async () => {
    const f = fixture(true);
    f.codex.status.loginGeneration = "00000000-0000-4000-8000-000000000002";
    const current = () => f.service.selectionOverview().find(r => r.runtimeId === f.codex.id)!;
    expect(current()).toMatchObject({ runtimeId: f.codex.id, accountId: f.codex.accountId,
      loginGeneration: f.codex.status.loginGeneration, quota: { status: "waiting", source: "none", windows: [] } });
    expect(f.runtime).not.toHaveBeenCalled();
    expect(f.request).not.toHaveBeenCalled();
    expect(f.reveal).not.toHaveBeenCalled();
    await f.service.refresh(f.row().id);
    const row = current();
    expect(row.quota).toMatchObject({ at: f.row().at, windows: f.row().windows, status: "ok", source: "official" });
    row.quota.windows[0]!.remaining = 0;
    expect(current().quota.windows[0]!.remaining).toBe(73);
    const oldKey = row.sharedAccountKey;
    f.codex.status.loginGeneration = "00000000-0000-4000-8000-000000000001";
    expect(current().sharedAccountKey).not.toBe(oldKey);
    expect(current().quota.windows).toEqual([]);
    expect(f.runtime).not.toHaveBeenCalled();
    expect(f.verifiedCodex).toHaveBeenCalledTimes(1);
    f.open.mockReturnValue(false);
    expect(f.service.selectionOverview()).toEqual([]);
    f.open.mockReturnValue(true);
    f.service.stop();
    expect(f.service.selectionOverview()).toEqual([]);
  });

  it.each([false, true])("keeps ordinary CLI results display-only when login identity is not proven (hook=%s)", async verified => {
    const f = fixture(verified);
    // No generation: even an installed verifier cannot bind the read to an approval.
    await f.service.refresh(f.row().id);
    expect(f.row()).toMatchObject({ source: "official", status: "ok", windows: [{ remaining: 73 }] });
    expect(f.service.selectionOverview().find(r => r.runtimeId === f.codex.id)!.quota)
      .toMatchObject({ source: "none", status: "waiting", windows: [], at: null });
    expect(f.verifiedCodex).not.toHaveBeenCalled();
    expect(f.runtime).toHaveBeenCalledTimes(1);
  });

  it("does not trust ordinary CLI results merely because store loginGeneration is populated", async () => {
    const f = fixture();
    f.codex.status.loginGeneration = "00000000-0000-4000-8000-000000000001";
    await f.service.refresh(f.row().id);
    expect(f.row().source).toBe("official");
    expect(f.service.selectionOverview().find(r => r.runtimeId === f.codex.id)!.quota.source).toBe("none");
  });

  it("does not attribute cached A samples or late A session reports to the newly probed account B", async () => {
    const f = fixture(true);
    f.codex.status.loginGeneration = "00000000-0000-4000-8000-000000000001";
    await f.service.refresh(f.row().id);
    expect(f.service.selectionOverview().find(r => r.runtimeId === f.codex.id)!.quota.source).toBe("official");
    const generationB = "00000000-0000-4000-8000-000000000002";
    f.advance(1000);
    f.codex.status.loginGeneration = generationB;
    f.codex.status.probedAt = f.clock.now();
    f.advance(1000);
    const at = f.clock.now();
    f.accounts.set(f.codex.accountId, { id: f.codex.accountId, runtimeId: f.codex.id, driver: "codex", label: "account B",
      updatedAt: at, limitedUntil: null, lastSnapshot: { at, usedPercent: 1, resetsAt: null, raw: null } });
    // Receipt time is after B's probe, but this report has no originating identity proof.
    expect(f.row()).toMatchObject({ source: "reported", status: "ok", windows: [{ remaining: 99 }] });
    const selection = f.service.selectionOverview().find(r => r.runtimeId === f.codex.id)!;
    expect(selection.loginGeneration).toBe(generationB);
    expect(selection.quota).toMatchObject({ source: "none", status: "waiting", windows: [], at: null });
    expect(f.runtime).not.toHaveBeenCalled();
    expect(f.verifiedCodex).toHaveBeenCalledTimes(1);
  });

  it("keeps newer passive reports on the display while selection uses only verified official evidence", async () => {
    const f = fixture(true);
    f.codex.status.loginGeneration = "00000000-0000-4000-8000-000000000001";
    await f.service.refresh(f.row().id);
    f.advance(1000);
    const at = f.clock.now();
    f.accounts.set(f.codex.accountId, { id: f.codex.accountId, runtimeId: f.codex.id, driver: "codex", label: "local",
      updatedAt: at, limitedUntil: null, lastSnapshot: { at, usedPercent: 1, resetsAt: null, raw: null } });
    expect(f.row()).toMatchObject({ source: "reported", windows: [{ remaining: 99 }] });
    expect(f.service.selectionOverview().find(r => r.runtimeId === f.codex.id)!.quota)
      .toMatchObject({ source: "official", windows: [{ remaining: 73 }] });
    f.advance(1_200_000);
    expect(f.service.selectionOverview().find(r => r.runtimeId === f.codex.id)!.quota.status).toBe("stale");
  });

  it.each(["generation", "account", "updatedAt", "probedAt", "codexHome", "revision"])("rejects in-flight verified results after %s changes", async change => {
    const f = fixture(true);
    const original = "00000000-0000-4000-8000-000000000001";
    f.codex.status.loginGeneration = original;
    const deferred = Promise.withResolvers<QuotaWindow[]>();
    f.verifiedCodex.mockImplementationOnce(() => deferred.promise);
    const job = f.service.refresh(f.row().id);
    await Promise.resolve();
    expect(f.verifiedCodex).toHaveBeenCalledTimes(1);
    f.advance(1000);
    if (change === "generation") f.codex.status.loginGeneration = "00000000-0000-4000-8000-000000000002";
    if (change === "account") f.codex.accountId = "account:B";
    if (change === "updatedAt") f.codex.updatedAt = f.clock.now();
    if (change === "probedAt") f.codex.status.probedAt = f.clock.now();
    if (change === "codexHome") f.settings.codex.codexHome = "/different-profile";
    if (change === "revision") f.service.changed();
    expect(f.verifiedCodex.mock.calls[0]![0].status.loginGeneration).toBe(original);
    deferred.resolve([window]);
    await job;
    expect(f.service.selectionOverview().find(r => r.runtimeId === f.codex.id)!.quota)
      .toMatchObject({ source: "none", status: "waiting", windows: [] });
    expect(f.runtime).not.toHaveBeenCalled();
  });

  it("does not fall back to an unverified CLI read when account verification fails", async () => {
    const f = fixture(true);
    f.codex.status.loginGeneration = "00000000-0000-4000-8000-000000000001";
    f.verifiedCodex.mockRejectedValueOnce(new Error("identity mismatch"));
    await f.service.refresh(f.row().id);
    expect(f.row().status).toBe("error");
    expect(f.runtime).not.toHaveBeenCalled();
    expect(f.service.selectionOverview().find(r => r.runtimeId === f.codex.id)!.quota.source).toBe("none");
  });

  it("admits pinned official API samples and invalidates them after secret replacement", async () => {
    const f = fixture();
    f.codex.modelApi = { upstreamUrl: "https://api.deepseek.com", secretName: "private-name", useProxy: false };
    const row = f.service.overview().items.find(r => r.kind === "runtime" && r.name === f.codex.name)!;
    await f.service.refresh(row.id);
    const current = () => f.service.selectionOverview().find(r => r.runtimeId === f.codex.id)!.quota;
    expect(current()).toMatchObject({ status: "ok", source: "official", windows: [{ remaining: 9.12 }] });
    f.service.changed("private-name");
    expect(current()).toMatchObject({ status: "waiting", source: "none", windows: [] });
    expect(f.runtime).not.toHaveBeenCalled();
  });

  it("does not bless an API response if its secret version changes while in flight", async () => {
    const f = fixture();
    f.codex.modelApi = { upstreamUrl: "https://api.deepseek.com", secretName: "private-name", useProxy: false };
    const deferred = Promise.withResolvers<Response>();
    f.request.mockImplementationOnce(() => deferred.promise);
    const row = f.service.overview().items.find(r => r.kind === "runtime" && r.name === f.codex.name)!;
    const job = f.service.refresh(row.id);
    await Promise.resolve();
    expect(f.request).toHaveBeenCalledTimes(1);
    f.service.changed("private-name");
    deferred.resolve(Response.json({ is_available: true, balance_infos: [{ currency: "CNY", total_balance: "42" }] }));
    await job;
    expect(f.service.selectionOverview().find(r => r.runtimeId === f.codex.id)!.quota)
      .toMatchObject({ source: "none", status: "waiting", windows: [] });
  });

  it("gives shared API executor views one opaque account key without publishing secret identities", () => {
    const f = fixture();
    f.codex.modelApi = { upstreamUrl: "https://api.deepseek.com", secretName: "private-name", useProxy: false };
    const second = structuredClone(f.codex);
    second.id = "rt:second";
    second.accountId = "account:second";
    f.runtimes.push(second);
    const rows = f.service.selectionOverview().filter(r => [f.codex.id, second.id].includes(r.runtimeId));
    expect(rows).toHaveLength(2);
    expect(rows[0]!.sharedAccountKey).toBe(rows[1]!.sharedAccountKey);
    expect(rows[0]!.quota.id).not.toBe(rows[1]!.quota.id);
    expect(JSON.stringify(rows)).not.toMatch(/private-name|synthetic-key|api\.deepseek\.com/);
    expect(f.request).not.toHaveBeenCalled();
    expect(f.reveal).not.toHaveBeenCalled();
    f.service.changed("private-name");
    expect(f.service.selectionOverview().find(r => r.runtimeId === f.codex.id)!.sharedAccountKey).not.toBe(rows[0]!.sharedAccountKey);
  });

  it("matches a Dot by account identity, even for identical names, overrides and shared models", () => {
    const f = fixture();
    const second = { ...api, apiKeySecret: "different-secret" };
    f.settings.providers = [api, second, { ...api }];
    const model = { provider: api.provider, baseUrl: null, apiKeySecret: null, modelId: "demo", reasoning: null, contextWindow: null };
    const common = { name: api.label, brain: DotBrain.parse({ kind: "api" }), model };
    f.dots.push({ ...common, id: "a" }, { ...common, id: "b", model: { ...model, apiKeySecret: second.apiKeySecret } },
      { ...common, id: "c" }, { ...common, id: "override", model: { ...model, baseUrl: "https://openrouter.ai/api/v1" } });
    const overview = f.service.overview();
    const providers = overview.items.filter(i => i.kind === "provider");
    expect(overview).not.toHaveProperty("currentId");
    expect(f.service.overview("a").currentId).toBe(providers[0]!.id);
    expect(f.service.overview("b").currentId).toBe(providers[1]!.id);
    expect(f.service.overview("c").currentId).toBe(providers[0]!.id);
    const overridden = f.service.overview("override");
    expect(overridden.items.find(i => i.id === overridden.currentId)).toMatchObject({ status: "unavailable", refreshable: false });
    expect(JSON.stringify(overridden)).not.toMatch(/different-secret|private-name|openrouter\.ai/);
    expect(f.request).not.toHaveBeenCalled();
    expect(f.reveal).not.toHaveBeenCalled();
  });

  it("follows the current local brain and never guesses a missing or archived account", () => {
    const f = fixture();
    const local = { ...f.codex, id: "another" };
    f.runtimes.push(local, { ...local, id: "remote", machineId: "m" });
    const external = (runtimeId: string) => DotBrain.parse({ kind: "codex", runtimeId });
    f.dots.push({ id: "a", name: "demo", brain: external(local.id), model: null });
    const current = () => f.service.overview("a").currentId;
    const rows = f.service.overview().items.filter(i => i.platform === "Codex");
    expect(current()).toBe(rows[1]!.id);
    f.dots[0]!.brain = external(CODEX_RUNTIME_ID);
    expect(current()).toBe(rows[0]!.id);
    for (const id of ["remote", "missing", CLAUDE_RUNTIME_ID]) {
      f.dots[0]!.brain = external(id);
      expect(current()).toBeNull();
    }
    f.dots[0]!.brain = external(local.id);
    f.open.mockReturnValue(false);
    expect(current()).toBeNull();
    f.open.mockReturnValue(true);
    f.dots[0]!.archivedAt = f.clock.now();
    expect(current()).toBeNull();
    expect(f.service.overview("missing").currentId).toBeNull();
    expect(f.runtime).not.toHaveBeenCalled();
  });

  it("snapshot reads are passive, hide secrets and never send an unrecognized provider key", async () => {
    const f = fixture();
    f.settings.providers = [
      { ...api, label: "synthetic-key" }, { ...api, baseUrl: "https://custom.invalid/v1" },
      { ...api, apiKeySecret: null }, { ...api, provider: "openai" },
    ];
    f.service.sync();
    expect(f.service.overview().items.filter(i => i.kind === "provider").map(i => i.status)).toEqual(["waiting", "unsupported", "unavailable", "unsupported"]);
    expect(f.request).not.toHaveBeenCalled();
    expect(f.reveal).not.toHaveBeenCalled();
    await f.service.refresh(f.row("DeepSeek").id);
    expect(f.row("DeepSeek")).toMatchObject({ status: "ok", source: "official", windows: [{ remaining: 9.12, unit: "CNY" }] });
    expect(f.runtime).not.toHaveBeenCalled();
    expect(f.request).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(f.service.overview())).not.toMatch(/private-name|synthetic-key|not-public|custom\.invalid/);
    f.service.changed("private-name");
    expect(f.row("DeepSeek").windows).toEqual([]);
    f.open.mockReturnValue(false);
    await f.service.refresh();
    expect(f.service.overview().items).toEqual([]);
    expect(f.request).toHaveBeenCalledTimes(1);
  });

  it("covers model overrides without forwarding an inherited key to another endpoint", async () => {
    const f = fixture();
    f.settings.providers = [api];
    f.settings.info.model = { provider: "deepseek", modelId: "example", baseUrl: "https://openrouter.ai/api/v1",
      apiKeySecret: null, reasoning: null, contextWindow: null };
    expect(f.row("OpenRouter")).toMatchObject({ refreshable: false, status: "unavailable" });
    f.settings.info.model = { ...f.settings.info.model, baseUrl: null };
    expect(f.service.overview().items.filter(item => item.kind === "provider")).toHaveLength(1);
    f.settings.info.model = { ...f.settings.info.model, provider: "openrouter", apiKeySecret: "private-name" };
    expect(f.row("OpenRouter")).toMatchObject({ refreshable: true, name: "信息搜集" });
    expect(f.reveal).not.toHaveBeenCalled();
  });

  it("deduplicates manual refreshes, including a shared executor and provider credential", async () => {
    const f = fixture();
    f.settings.providers = [api];
    const rt = builtinRuntime(CLAUDE_RUNTIME_ID, f.clock.now())!;
    rt.enabled = true;
    rt.modelApi = { upstreamUrl: "https://api.deepseek.com", secretName: "private-name", useProxy: true };
    f.runtimes.push(rt);
    await Promise.all([f.service.refresh(), f.service.refresh(), f.service.refresh(f.row().id)]);
    expect(f.request).toHaveBeenCalledTimes(1);
    expect(f.runtime).toHaveBeenCalledTimes(1);
    expect(f.row("Claude").windows).toEqual(f.row("DeepSeek").windows);
    expect(f.row().windows).toEqual([window]);
    expect(f.service.overview().refreshing).toBe(false);
  });

  it("retains the last observation on failure, hides elapsed windows and never infers recovery", async () => {
    const f = fixture();
    const resetsAt = new Date(base + 60_000).toISOString();
    f.runtime.mockResolvedValueOnce([{ ...window, resetsAt }]);
    await f.service.refresh();
    f.advance(30_000);
    f.runtime.mockRejectedValueOnce(new Error("private-name"));
    await f.service.refresh();
    expect(f.row()).toMatchObject({ status: "stale", at: new Date(base).toISOString(), windows: [{ remaining: 73 }] });
    expect(f.row().detail).not.toContain("private-name");
    f.advance(30_000);
    expect(f.row()).toMatchObject({ status: "stale", windows: [{ remaining: null }] });
    f.codex.status.loginGeneration = "019a9000-0000-7000-8000-000000000001";
    expect(f.row()).toMatchObject({ status: "waiting", at: null, windows: [] });
  });

  it("prefers a newer sparse observation, without carrying a prior login's restriction", async () => {
    const f = fixture();
    f.runtime.mockResolvedValueOnce([window, { ...window, label: "7 天" }]);
    await f.service.refresh();
    f.advance(1_000);
    const at = f.clock.now();
    const id = f.codex.accountId;
    f.accounts.set(id, { id, driver: "codex", runtimeId: f.codex.id, label: "local",
      limitedUntil: new Date(base + 60_000).toISOString(),
      limitObservation: { at, loginGeneration: "019a9000-0000-7000-8000-000000000002" }, updatedAt: at,
      lastSnapshot: { usedPercent: 100, resetsAt: null, raw: null, at } });
    expect(f.row()).toMatchObject({ source: "reported", windows: [{ remaining: 0 }], limitedUntil: null });
    f.codex.status.loginGeneration = "019a9000-0000-7000-8000-000000000002";
    expect(f.row().limitedUntil).toBe(new Date(base + 60_000).toISOString());
    f.codex.status.loginGeneration = "019a9000-0000-7000-8000-000000000003";
    expect(f.row().limitedUntil).toBeNull();
  });

  it("avoids applying a late result to a replacement account or a different destination", async () => {
    const f = fixture();
    const deferred = Promise.withResolvers<QuotaWindow[]>();
    f.runtime.mockImplementationOnce(() => deferred.promise);
    const job = f.service.refresh();
    await Promise.resolve();
    expect(f.runtime).toHaveBeenCalledTimes(1);
    f.settings.codex.codexHome = "/other-profile";
    f.service.changed();
    deferred.resolve([window]);
    await job;
    expect(f.row().windows).toEqual([]);
    f.codex.status.state = "needs_auth";
    expect(f.row().refreshable).toBe(false);
  });

  it("uses passive Claude and remote observations only without launching a local CLI", async () => {
    const f = fixture();
    const rt = builtinRuntime(CLAUDE_RUNTIME_ID, f.clock.now())!;
    rt.enabled = true;
    rt.modelApi = null;
    rt.source = "machine";
    f.runtimes.push(rt);
    const at = f.clock.now();
    f.accounts.set(rt.accountId, {
      id: rt.accountId, runtimeId: rt.id, label: "not-public", updatedAt: at, limitedUntil: new Date(base + 1000).toISOString(),
      lastSnapshot: { usedPercent: 61, resetsAt: null, raw: { rateLimitType: "five_hour", private: "not-public" }, at }, driver: "claude",
    });
    expect(f.row("Claude")).toMatchObject({ status: "ok", source: "reported", refreshable: false, windows: [{ remaining: 39 }] });
    expect(JSON.stringify(f.row("Claude"))).not.toContain("not-public");
    f.advance(1_200_000);
    expect(f.row("Claude")).toMatchObject({ status: "stale", limitedUntil: null });
    rt.updatedAt = f.clock.now();
    await f.service.refresh(f.row("Claude").id);
    expect(f.row("Claude").windows).toEqual([]);
    expect(f.runtime).not.toHaveBeenCalled();
  });

  it("persists opt-in through the settings model, coalesces ticks and stops polling on disable", async () => {
    vi.useFakeTimers();
    const f = fixture();
    f.service.sync();
    await vi.advanceTimersByTimeAsync(600_000);
    expect(f.runtime).not.toHaveBeenCalled();
    f.settings.quotaAutoRefresh = true;
    f.service.sync();
    f.service.sync();
    await vi.advanceTimersByTimeAsync(0);
    expect(f.runtime).toHaveBeenCalledTimes(1);
    f.advance(600_000);
    await vi.advanceTimersByTimeAsync(600_000);
    expect(f.runtime).toHaveBeenCalledTimes(2);
    f.settings.quotaAutoRefresh = false;
    f.service.sync();
    f.advance(600_000);
    await vi.advanceTimersByTimeAsync(600_000);
    expect(f.runtime).toHaveBeenCalledTimes(2);
    f.service.stop();
  });

  it("aborts probes and never starts queued work after shutdown", async () => {
    const f = fixture();
    let aborted = false;
    f.runtime.mockImplementationOnce((_rt, signal) => new Promise((_, reject) => {
      signal.addEventListener("abort", () => { aborted = true; reject(new Error("aborted")); });
    }));
    const done = f.service.refresh();
    await Promise.resolve();
    f.service.stop();
    await done;
    expect(aborted).toBe(true);
    expect(f.service.overview().items).toEqual([]);
  });
});
