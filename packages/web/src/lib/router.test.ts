// SPDX-License-Identifier: GPL-3.0-or-later
import { describe, expect, it } from "vitest";
import { hrefFor, links, parseHash } from "./router.ts";
import type { Route } from "./router.ts";

describe("parseHash", () => {
  it("默认是 Dot 对话页", () => {
    expect(parseHash("")).toEqual({ page: "dots", dotId: null, sessionId: null, creating: false });
    expect(parseHash("#/")).toEqual({ page: "dots", dotId: null, sessionId: null, creating: false });
    expect(parseHash("#/nowhere")).toEqual({ page: "dots", dotId: null, sessionId: null, creating: false });
  });

  it("各个页面", () => {
    expect(parseHash("#/dots/new")).toEqual({ page: "dots", dotId: null, sessionId: null, creating: true });
    expect(parseHash("#/dots/dot_1/sessions/dss_2")).toEqual({ page: "dots", dotId: "dot_1", sessionId: "dss_2", creating: false });
    expect(parseHash("#/agents?dot=dot_1&status=running")).toEqual({
      page: "agents",
      agentId: null,
      filter: { dotId: "dot_1", status: "running" },
    });
    expect(parseHash("#/inbox")).toEqual({ page: "inbox" });
    expect(parseHash("#/settings/projects/prj_1")).toEqual({ page: "settings", section: "projects", itemId: "prj_1" });
    expect(parseHash("#/settings/bogus")).toEqual({ page: "settings", section: "general", itemId: null });
  });

  it("带冒号的确定性编号来回不变", () => {
    const routes: Route[] = [
      { page: "agents", agentId: "ag:codex:x/y", filter: { workOrderId: "wo_1" } },
      { page: "dots", dotId: "dot_1", sessionId: "dss:1", creating: false },
      { page: "settings", section: "dots", itemId: "dot_9" },
      { page: "inbox" },
    ];
    for (const r of routes) expect(parseHash(hrefFor(r))).toEqual(r);
  });

  it("常用链接", () => {
    expect(links.dot("dot_1")).toBe("#/dots/dot_1");
    expect(links.agents({ dotId: "dot_1" })).toBe("#/agents?dot=dot_1");
    expect(links.settings("codex")).toBe("#/settings/codex");
  });
});


describe("quota settings route", () => {
  it("opens and round-trips the quota overview", () => {
    const route = { page: "settings", section: "quotas", itemId: null } as const;
    expect(links.settings("quotas")).toBe("#/settings/quotas");
    expect(parseHash(hrefFor(route))).toEqual(route);
  });
});
