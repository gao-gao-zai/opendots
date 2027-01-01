// SPDX-License-Identifier: GPL-3.0-or-later
import { afterEach, describe, expect, it, vi } from "vitest";
import { CODEX_RUNTIME_ID, DEFAULT_SETTINGS, type Account, type AgentRuntime, type PlatformQuota, type QuotaWindow } from "@opendots/contracts";
import { builtinRuntime } from "@opendots/core";
import type { ReadStore } from "../types.ts";
import { QuotaService } from "./service.ts";

const MIN = 60_000;
const T0 = Date.parse("2026-01-01T00:00:00Z");
const GENERATION_A = "00000000-0000-4000-8000-000000000001";
const GENERATION_B = "00000000-0000-4000-8000-000000000002";
const SECRET_A = "synthetic-private-reference-a";
const SECRET_B = "synthetic-private-reference-b";
const API = { label: "合成账户", provider: "deepseek", apiKeySecret: SECRET_A, baseUrl: null };
const WINDOW: QuotaWindow = { label: "5 小时", unit: "percent", remaining: 73, resetsAt: null };
const services: QuotaService[] = [];

function fixture() {
  let now = T0;
  const clock = { now: () => new Date(now).toISOString(), nowMs: () => now };
  const settings = structuredClone(DEFAULT_SETTINGS);
  settings.quotaAutoRefresh = false;
  settings.providers = [];
  settings.info.model = null;
  settings.approvalReview.enabled = false;
  const codex = builtinRuntime(CODEX_RUNTIME_ID, clock.now())!;
  codex.name = "合成 Codex";
  codex.status = { ...codex.status, state: "ready", probedAt: clock.now(), loginGeneration: GENERATION_A };
  const runtimes = [codex];
  const accounts = new Map<string, Account>();
  const secretNames = new Set([SECRET_A, SECRET_B]);
  const revisions = new Map([[SECRET_A, "synthetic-credential-revision-a"], [SECRET_B, "synthetic-credential-revision-b"]]);
  const store = {
    settings: () => settings, secretNames: () => [...secretNames],
    find: (kind: string) => kind === "agentRuntimes" ? runtimes : [],
    get: (kind: string, id: string) => kind === "accounts" ? accounts.get(id)
      : kind === "agentRuntimes" ? runtimes.find(rt => rt.id === id) : undefined,
  } as unknown as ReadStore;
  const open = vi.fn(() => true);
  const runtime = vi.fn(async (_rt: AgentRuntime, _signal: AbortSignal) => [{ ...WINDOW }]);
  const verifiedCodex = vi.fn(async (_rt: AgentRuntime, _signal: AbortSignal) => [{ ...WINDOW }]);
  const reveal = vi.fn((_name: string) => "synthetic-key-never-read-by-watch");
  const credentialRevision = vi.fn((name: string) => revisions.get(name) ?? null);
  const request = vi.fn(async () => Response.json({ is_available: true,
    balance_infos: [{ currency: "CNY", total_balance: "9.12" }], private: "synthetic-upstream-private" }));
  const create = (withRevision = true) => {
    const next = new QuotaService({ store, clock, open, runtime, verifiedCodex, reveal, request,
      ...(withRevision && { credentialRevision }), redact: text => text.replaceAll("synthetic-key-never-read-by-watch", "[hidden]") });
    services.push(next);
    return next;
  };
  let service = create();
  const watch = () => service.watchOverview().find(row => row.kind === "runtime" && row.name === codex.name)!;
  const provider = () => service.watchOverview().find(row => row.kind === "provider")!;
  const display = (kind: PlatformQuota["kind"] = "runtime") => service.overview().items.find(row =>
    row.kind === kind && (kind === "provider" || row.name === codex.name))!;
  return { get service() { return service; }, codex, runtimes, accounts, settings, revisions, secretNames, clock,
    open, runtime, verifiedCodex, reveal, credentialRevision, request, watch, provider, display, create,
    advance: (ms: number) => { now += ms; },
    restart: () => { service.stop(); service = create(); } };
}

afterEach(() => {
  for (const service of services.splice(0)) service.stop();
  vi.useRealTimers();
});

describe("S5 QuotaService.watchOverview stable authorized sources", () => {
  it("keeps the same persisted runtime/account/login source across service restarts while display IDs rotate", () => {
    const f = fixture();
    const first = f.watch();
    const displayId = f.display().id;
    expect(first).toMatchObject({ kind: "runtime", status: "waiting", source: "none", windows: [], at: null });
    expect(first.id).toMatch(/^[0-9a-f]{64}$/);
    f.advance(5 * MIN);
    f.restart();
    expect(f.watch().id).toBe(first.id);
    expect(f.display().id).not.toBe(displayId);
    expect(f.runtime).not.toHaveBeenCalled();
    expect(f.verifiedCodex).not.toHaveBeenCalled();
    expect(f.request).not.toHaveBeenCalled();
    expect(f.reveal).not.toHaveBeenCalled();
  });

  it("does not erase a subscription merely because the same runtime was renamed or probed again", () => {
    const f = fixture();
    const id = f.watch().id;
    f.advance(MIN);
    f.codex.name = "合成新名称";
    f.codex.updatedAt = f.clock.now();
    f.codex.status.probedAt = f.clock.now();
    f.service.changed();
    expect(f.watch().id).toBe(id);
    f.restart();
    expect(f.watch().id).toBe(id);
  });

  it.each(["login generation", "account", "runtime incarnation", "execution machine"] as const)(
    "invalidates the old source and its sample after %s changes", async change => {
      const f = fixture();
      await f.service.refresh(f.display().id);
      const old = f.watch();
      expect(old).toMatchObject({ status: "ok", source: "official", windows: [{ remaining: 73 }] });
      f.advance(MIN);
      if (change === "login generation") f.codex.status.loginGeneration = GENERATION_B;
      if (change === "account") f.codex.accountId = "synthetic-account-b";
      if (change === "runtime incarnation") f.codex.createdAt = f.clock.now();
      if (change === "execution machine") f.codex.machineId = "synthetic-machine-b";
      f.service.changed();
      const current = f.watch();
      expect(current.id).not.toBe(old.id);
      expect(f.service.watchOverview().some(row => row.id === old.id)).toBe(false);
      expect(current.windows).toEqual([]);
      expect(current.at).toBeNull();
      expect(current.source).toBe("none");
      const newId = current.id;
      f.restart();
      expect(f.watch().id).toBe(newId);
      expect(f.verifiedCodex).toHaveBeenCalledTimes(1);
      expect(f.runtime).not.toHaveBeenCalled();
    });

  it("does not retain an official sample in the new process even when the stable source ID survives", async () => {
    const f = fixture();
    await f.service.refresh(f.display().id);
    const id = f.watch().id;
    expect(f.watch().status).toBe("ok");
    f.restart();
    expect(f.watch()).toMatchObject({ id, status: "waiting", source: "none", windows: [], at: null });
    expect(f.verifiedCodex).toHaveBeenCalledTimes(1);
  });

  it("keeps a provider source stable across restart and duplicate presentation rows", () => {
    const f = fixture();
    f.settings.providers = [{ ...API }, { ...API, label: "同账户别名" }];
    const first = f.provider();
    expect(f.service.watchOverview().filter(row => row.kind === "provider")).toHaveLength(1);
    f.settings.providers.reverse();
    expect(f.provider().id).toBe(first.id);
    f.restart();
    expect(f.provider().id).toBe(first.id);
    expect(f.request).not.toHaveBeenCalled();
    expect(f.reveal).not.toHaveBeenCalled();
  });

  it.each(["provider", "runtime"] as const)("invalidates %s source and cache after persisted credential revision changes", async kind => {
    const f = fixture();
    if (kind === "provider") f.settings.providers = [{ ...API }];
    else f.codex.modelApi = { upstreamUrl: "https://api.deepseek.com", secretName: SECRET_A, useProxy: false };
    const current = () => kind === "provider" ? f.provider() : f.watch();
    await f.service.refresh(f.display(kind).id);
    const first = current();
    expect(first).toMatchObject({ status: "ok", source: "official", windows: [{ remaining: 9.12, unit: "CNY" }] });
    f.revisions.set(SECRET_A, "synthetic-credential-revision-next");
    f.service.changed(SECRET_A);
    const replaced = current();
    expect(replaced.id).not.toBe(first.id);
    expect(replaced).toMatchObject({ status: "waiting", source: "none", windows: [], at: null });
    expect(f.service.watchOverview().some(row => row.id === first.id)).toBe(false);
    f.restart();
    expect(current().id).toBe(replaced.id);
    expect(f.request).toHaveBeenCalledTimes(1);
    expect(f.reveal).toHaveBeenCalledTimes(1);
    expect(f.runtime).not.toHaveBeenCalled();
  });

  it.each(["provider", "runtime"] as const)("distinguishes different %s credential references even when their revision timestamps coincide", kind => {
    const f = fixture();
    // A common update timestamp is metadata, not a unique account identity.
    f.revisions.set(SECRET_A, "same-synthetic-revision-time");
    f.revisions.set(SECRET_B, "same-synthetic-revision-time");
    if (kind === "provider") f.settings.providers = [{ ...API }];
    else f.codex.modelApi = { upstreamUrl: "https://api.deepseek.com", secretName: SECRET_A, useProxy: false };
    const current = () => kind === "provider" ? f.provider() : f.watch();
    const first = current().id;
    if (kind === "provider") f.settings.providers[0]!.apiKeySecret = SECRET_B;
    else f.codex.modelApi!.secretName = SECRET_B;
    f.service.changed();
    expect(current().id).not.toBe(first);
    expect(f.service.watchOverview().some(row => row.id === first)).toBe(false);
    expect(f.request).not.toHaveBeenCalled();
    expect(f.reveal).not.toHaveBeenCalled();
  });

  it("binds a provider watch to its approved endpoint instead of silently following a reconfiguration", () => {
    const f = fixture();
    f.settings.providers = [{ ...API }];
    const id = f.provider().id;
    f.settings.providers[0]!.baseUrl = "https://api.deepseek.com/v1";
    f.service.changed();
    expect(f.provider().id).not.toBe(id);
    expect(f.service.watchOverview().some(row => row.id === id)).toBe(false);
    expect(f.request).not.toHaveBeenCalled();
    expect(f.reveal).not.toHaveBeenCalled();
  });

  it("does not invent a stable provider identity when credential revision metadata is unavailable", () => {
    const f = fixture();
    f.settings.providers = [{ ...API }];
    f.revisions.delete(SECRET_A);
    expect(f.service.watchOverview().filter(row => row.kind === "provider")).toEqual([]);
    const noMetadataHook = f.create(false);
    expect(noMetadataHook.watchOverview().filter(row => row.kind === "provider")).toEqual([]);
    expect(f.request).not.toHaveBeenCalled();
    expect(f.reveal).not.toHaveBeenCalled();
  });
});

describe("S5 QuotaService.watchOverview passive quota snapshots", () => {
  it("does not enable auto refresh, open the vault, start a CLI, or install a polling timer", async () => {
    vi.useFakeTimers();
    const f = fixture();
    f.settings.providers = [{ ...API }];
    expect(vi.getTimerCount()).toBe(0);
    for (let i = 0; i < 4; i++) f.service.watchOverview();
    expect(f.settings.quotaAutoRefresh).toBe(false);
    // Even an existing opt-in is not a reason for a passive read to call sync().
    f.settings.quotaAutoRefresh = true;
    f.service.watchOverview();
    f.advance(20 * MIN);
    await vi.advanceTimersByTimeAsync(20 * MIN);
    f.service.watchOverview();
    expect(vi.getTimerCount()).toBe(0);
    expect(f.runtime).not.toHaveBeenCalled();
    expect(f.verifiedCodex).not.toHaveBeenCalled();
    expect(f.request).not.toHaveBeenCalled();
    expect(f.reveal).not.toHaveBeenCalled();
  });

  it("reads an authorized account report without exposing raw data or sharing mutable windows", () => {
    const f = fixture();
    const at = f.clock.now();
    const snapshot = { at, usedPercent: 61, resetsAt: null,
      raw: { rateLimitType: "five_hour", private: "synthetic-private-raw-report" } };
    f.accounts.set(f.codex.accountId, { id: f.codex.accountId, runtimeId: f.codex.id, driver: "codex", label: "synthetic-account-label",
      limitedUntil: null, updatedAt: at, lastSnapshot: snapshot });
    const first = f.watch();
    expect(first).toMatchObject({ status: "ok", source: "reported", at, windows: [{ remaining: 39, unit: "percent" }] });
    first.windows[0]!.remaining = 0;
    expect(f.watch().windows[0]!.remaining).toBe(39);
    expect(snapshot.usedPercent).toBe(61);
    expect(JSON.stringify(f.service.watchOverview())).not.toMatch(/synthetic-private-raw-report|synthetic-account-label/);
    expect(f.runtime).not.toHaveBeenCalled();
    expect(f.verifiedCodex).not.toHaveBeenCalled();
    expect(f.request).not.toHaveBeenCalled();
    expect(f.reveal).not.toHaveBeenCalled();
  });

  it("marks an old quota sample stale instead of refreshing or inferring recovery", async () => {
    const f = fixture();
    await f.service.refresh(f.display().id);
    const id = f.watch().id;
    f.advance(20 * MIN);
    expect(f.watch()).toMatchObject({ id, status: "stale", source: "official", windows: [{ remaining: 73 }] });
    expect(f.verifiedCodex).toHaveBeenCalledTimes(1);
    expect(f.runtime).not.toHaveBeenCalled();
    expect(f.request).not.toHaveBeenCalled();
    expect(f.reveal).not.toHaveBeenCalled();
  });

  it("hides an elapsed quota window while waiting for a new authorized sample", async () => {
    const f = fixture();
    f.verifiedCodex.mockResolvedValueOnce([{ ...WINDOW, resetsAt: new Date(T0 + MIN).toISOString() }]);
    await f.service.refresh(f.display().id);
    const id = f.watch().id;
    f.advance(MIN);
    expect(f.watch()).toMatchObject({ id, status: "stale", windows: [{ remaining: null, unlimited: false }] });
    expect(f.verifiedCodex).toHaveBeenCalledTimes(1);
    expect(f.request).not.toHaveBeenCalled();
  });

  it("does not expose sources or read metadata after the startup gate closes or service stops", () => {
    const f = fixture();
    f.settings.providers = [{ ...API }];
    expect(f.service.watchOverview().length).toBeGreaterThan(0);
    f.credentialRevision.mockClear();
    f.open.mockReturnValue(false);
    expect(f.service.watchOverview()).toEqual([]);
    expect(f.credentialRevision).not.toHaveBeenCalled();
    f.open.mockReturnValue(true);
    f.service.stop();
    expect(f.service.watchOverview()).toEqual([]);
    expect(f.credentialRevision).not.toHaveBeenCalled();
    expect(f.runtime).not.toHaveBeenCalled();
    expect(f.request).not.toHaveBeenCalled();
    expect(f.reveal).not.toHaveBeenCalled();
  });

  it("does not persist a display-only login without an account generation", () => {
    const f = fixture();
    const id = f.watch().id;
    delete f.codex.status.loginGeneration;
    expect(f.service.watchOverview().filter(row => row.kind === "runtime")).toEqual([]);
    expect(f.display().id).not.toBe(id);
    expect(f.runtime).not.toHaveBeenCalled();
  });

  it("removes disabled and unsupported runtime sources rather than remapping their saved IDs", () => {
    const f = fixture();
    const id = f.watch().id;
    f.codex.enabled = false;
    expect(f.service.watchOverview().some(row => row.id === id)).toBe(false);
    f.codex.enabled = true;
    f.codex.modelApi = { upstreamUrl: "https://synthetic-unapproved.invalid/v1", secretName: SECRET_A, useProxy: false };
    expect(f.service.watchOverview().some(row => row.id === id)).toBe(false);
    expect(f.request).not.toHaveBeenCalled();
    expect(f.reveal).not.toHaveBeenCalled();
  });

  it("never publishes account IDs, login generations, credential references, endpoint URLs or revision metadata", () => {
    const f = fixture();
    f.settings.providers = [{ ...API }];
    f.codex.modelApi = { upstreamUrl: "https://api.deepseek.com", secretName: SECRET_A, useProxy: false };
    const serialized = JSON.stringify(f.service.watchOverview());
    for (const privateValue of [f.codex.accountId, GENERATION_A, SECRET_A, SECRET_B, "https://api.deepseek.com",
      "synthetic-credential-revision-a", "synthetic-key-never-read-by-watch"])
      expect(serialized).not.toContain(privateValue);
    expect(f.request).not.toHaveBeenCalled();
    expect(f.reveal).not.toHaveBeenCalled();
  });

  it("does not attribute an in-flight response from the prior credential to its replacement watch source", async () => {
    const f = fixture();
    f.settings.providers = [{ ...API }];
    const oldId = f.provider().id;
    const deferred = Promise.withResolvers<Response>();
    f.request.mockImplementationOnce(() => deferred.promise);
    const refreshing = f.service.refresh(f.display("provider").id);
    await Promise.resolve();
    expect(f.request).toHaveBeenCalledTimes(1);
    f.revisions.set(SECRET_A, "synthetic-new-credential-in-flight");
    f.service.changed(SECRET_A);
    deferred.resolve(Response.json({ is_available: true, balance_infos: [{ currency: "CNY", total_balance: "42" }] }));
    await refreshing;
    expect(f.provider().id).not.toBe(oldId);
    expect(f.provider()).toMatchObject({ status: "waiting", source: "none", windows: [], at: null });
    expect(f.service.watchOverview().some(row => row.id === oldId)).toBe(false);
    expect(f.request).toHaveBeenCalledTimes(1);
    expect(f.runtime).not.toHaveBeenCalled();
  });
});
