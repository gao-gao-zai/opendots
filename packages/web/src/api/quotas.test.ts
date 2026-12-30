// SPDX-License-Identifier: GPL-3.0-or-later
import { describe, expect, it } from "vitest";
import { DEFAULT_SETTINGS } from "@opendots/contracts";
import type { StoredEvent } from "@opendots/contracts";
import { createApiClient } from "./client.ts";
import { quotaCalls } from "./quotas.ts";
import { qk } from "./keys.ts";
import { planCacheOps } from "./cacheUpdates.ts";
import { runtime, stored } from "../test/fixtures.ts";

describe("quota API", () => {
  it("reads cached overview with GET and explicitly refreshes all or one without commandId", async () => {
    const calls: { url: string; init?: RequestInit }[] = [];
    const api = createApiClient({ fetch: (async (url: string, init?: RequestInit) => {
      calls.push({ url, init });
      return new Response(JSON.stringify({ items: [] }), { status: 200 });
    }) as unknown as typeof fetch });
    await quotaCalls.read(api);
    await quotaCalls.read(api, "dot:a/b");
    await quotaCalls.refresh(api);
    await quotaCalls.refresh(api, "provider:a/b");
    expect(calls.map(call => [call.url, call.init?.method ?? "GET", call.init?.body])).toEqual([
      ["/api/v1/quotas", "GET", undefined],
      ["/api/v1/quotas?dotId=dot%3Aa%2Fb", "GET", undefined],
      ["/api/v1/quotas/refresh", "POST", "{}"],
      ["/api/v1/quotas/refresh", "POST", '{"id":"provider:a/b"}'],
    ]);
  });
  it("account, runtime, settings and secret events invalidate the cached overview", () => {
    const events = [
      { body: { type: "account.updated", payload: { id: "acc:codex" } } } as StoredEvent,
      stored({ type: "runtime.updated", payload: runtime() }),
      stored({ type: "runtime.deleted", payload: { id: "rt:codex" } }),
      stored({ type: "settings.updated", payload: DEFAULT_SETTINGS }),
      stored({ type: "secret.updated", payload: { name: "key", deleted: false, ciphertext: "x", nonce: "y" } }),
    ];
    for (const event of events) expect(planCacheOps(event)).toContainEqual({ op: "invalidate", key: qk.quotas() });
  });
});
