// SPDX-License-Identifier: GPL-3.0-or-later
import { createElement } from "react";
import { describe, expect, it } from "vitest";
import type { ActivityItem, ActivityPage } from "@opendots/contracts";
import { createApiClient } from "./client.ts";
import { fetchActivity, resolveActivity, useActivity } from "./activity.ts";
import { activityContinuation, activityEventInvalidates, activityKey, activityResolveKey, activityRows, activityScope } from "./activityState.ts";
import { qk } from "./keys.ts";
import { workOrder } from "../test/m2-f-fixtures.ts";
import { ssr } from "../test/ssr.ts";

const item = (over: Partial<ActivityItem> = {}): ActivityItem => ({
  kind: "order", id: "order-1", dotId: "dot-1", title: "相同标题", bucket: "attention", status: "input_required",
  updatedAt: "2027-01-01T12:00:00.000Z", next: "请核对", orderId: "order-1", revision: 2, ...over,
});
const page = (items: ActivityItem[]): ActivityPage => ({ items,
  counts: { attention: 1, running: 0, watching: 0, done: 0 }, nextCursor: null,
  checkedAt: "2027-01-01T12:00:00.000Z", sequence: 12,
});

describe("activity scope and scalar identity", () => {
  it("normalizes all-visible scope without silently dropping the current Dot", () => {
    expect(activityScope({})).toEqual({ all: true });
    expect(activityScope({ all: false })).toEqual({ all: true });
    expect(activityScope({ dotId: "dot-1" })).toEqual({ dotId: "dot-1" });
    expect(activityScope({ dotId: "dot-1", all: true })).toEqual({ dotId: "dot-1", all: true });
  });

  it("keeps highest revision, then newest update, without merging matching titles or kinds", () => {
    const current = item();
    const newest = item({ updatedAt: "2027-01-02T12:00:00.000Z" });
    const another = item({ id: "another", orderId: "another" });
    const request = item({ kind: "request", requestId: "request-1" });
    expect(activityRows([current, item({ revision: 1, updatedAt: "2027-01-03T12:00:00.000Z" }), newest, another, request]))
      .toEqual([newest, another, request]);
  });

  it("does not collapse identical dialogue identifiers belonging to different Dots", () => {
    const a = item({ kind: "dialogue", id: "same-message", dotId: "dot-a", orderId: undefined, revision: undefined });
    const b = { ...a, dotId: "dot-b", title: "另一 Dot 的本人问答" };
    const latest = { ...a, updatedAt: "2027-01-02T12:00:00.000Z" };
    expect(activityRows([a, b, latest])).toEqual([latest, b]);
  });

  it("only a concrete owner, order and positive safe revision enable continuation", () => {
    expect(activityContinuation(item())).toEqual({ dotId: "dot-1", kind: "order", id: "order-1", orderId: "order-1", revision: 2 });
    for (const over of [{ dotId: null }, { orderId: undefined }, { revision: undefined }, { revision: 0 },
      { revision: -1 }, { revision: 1.5 }, { revision: Number.MAX_SAFE_INTEGER + 1 }]) {
      expect(activityContinuation(item(over))).toBeNull();
    }
  });

  it("isolates scope, search, bucket, pages and resolved objects in cache keys", () => {
    const query = { dotId: "dot-1", bucket: "attention" as const, q: "决定", limit: 40 };
    for (const change of [{ dotId: "dot-2" }, { all: true }, { bucket: "done" as const }, { q: "另一项" }, { cursor: "next" }])
      expect(activityKey({ ...query, ...change })).not.toEqual(activityKey(query));
    expect(activityResolveKey({ dotId: "dot-1" }, item())).not.toEqual(activityResolveKey({ dotId: "dot-2" }, item()));
    expect(activityResolveKey({}, item())).not.toEqual(activityResolveKey({}, item({ kind: "request" })));
  });
});

describe("activity transport and projection", () => {
  it("uses scoped read-only POSTs, never a command, with exact resolve identity", async () => {
    const calls: { url: string; init?: RequestInit }[] = [];
    const api = createApiClient({ fetch: (async (url: string, init?: RequestInit) => {
      calls.push({ url, init });
      return new Response(JSON.stringify(url.endsWith("/query") ? page([item()]) : { item: item() }),
        { headers: { "content-type": "application/json" } });
    }) as typeof fetch, newCommandId: () => { throw new Error("projection must not allocate command IDs"); } });
    await expect(fetchActivity(api, { bucket: "done", q: "本人问答", cursor: "next", limit: 40 })).resolves.toEqual(page([item()]));
    await expect(resolveActivity(api, { dotId: "dot-1", all: true }, item())).resolves.toEqual({ item: item() });
    expect(calls.map(call => call.url)).toEqual(["/api/v1/activity/query", "/api/v1/activity/resolve"]);
    expect(calls.map(call => call.init?.method)).toEqual(["POST", "POST"]);
    expect(JSON.parse(String(calls[0]!.init!.body))).toEqual({ bucket: "done", q: "本人问答", cursor: "next", limit: 40, all: true });
    expect(JSON.parse(String(calls[1]!.init!.body))).toEqual({ dotId: "dot-1", all: true, kind: "order", id: "order-1" });
  });

  it("reads only the matching activity projection instead of a full order cache", () => {
    const query = { dotId: "dot-1", bucket: "attention" as const, q: "", limit: 40 };
    const render = ssr(qc => {
      qc.setQueryData(qk.workOrders(), { items: [workOrder({ title: "UNSCOPED FULL BODY" })], nextCursor: null });
      qc.setQueryData(activityKey(query), page([item({ title: "SCOPED PROJECTION" })]));
      qc.setQueryData(activityKey({ ...query, dotId: "dot-2" }), page([item({ title: "OTHER DOT" })]));
    });
    function Probe() { return useActivity(query).data?.items[0]?.title ?? ""; }
    const html = render(createElement(Probe));
    expect(html).toContain("SCOPED PROJECTION");
    expect(html).not.toContain("UNSCOPED");
    expect(html).not.toContain("OTHER DOT");
  });

  it("refreshes business projections while ignoring streaming output and heartbeats", () => {
    for (const type of ["work_order.updated", "agent_turn.updated", "request.resolved", "goal.updated", "schedule.updated", "dot_session.updated",
      "dialogue.updated", "conversation_plan.updated", "source.deleted", "settings.updated", "data.purged"])
      expect(activityEventInvalidates(type), type).toBe(true);
    for (const type of ["heartbeat", "work_order.output", "dot.streaming", "agent.output", "account.updated"])
      expect(activityEventInvalidates(type), type).toBe(false);
  });
});
