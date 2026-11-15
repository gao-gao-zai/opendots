// SPDX-License-Identifier: GPL-3.0-or-later
// 极简的 hash 路由：#/dots/<id>、#/agents/<id>?dot=…、#/inbox、#/settings/<section>。
import { useMemo, useSyncExternalStore } from "react";

export const SETTINGS_SECTIONS = ["general", "providers", "projects", "workspaces", "codex", "dots", "purge"] as const;
export type SettingsSection = (typeof SETTINGS_SECTIONS)[number];

export interface AgentFilter {
  dotId?: string;
  workOrderId?: string;
  status?: string;
}

export type Route =
  | { page: "dots"; dotId: string | null; sessionId: string | null; creating: boolean }
  | { page: "agents"; agentId: string | null; filter: AgentFilter }
  | { page: "inbox" }
  | { page: "settings"; section: SettingsSection; itemId: string | null };

const DEFAULT_ROUTE: Route = { page: "dots", dotId: null, sessionId: null, creating: false };

function dec(s: string | undefined): string | null {
  if (!s) return null;
  try {
    return decodeURIComponent(s);
  } catch {
    return null;
  }
}

export function parseHash(hash: string): Route {
  const raw = hash.replace(/^#/, "");
  const [pathPart = "", queryPart = ""] = raw.split("?", 2);
  const parts = pathPart.split("/").filter(Boolean);
  const q = new URLSearchParams(queryPart);
  switch (parts[0]) {
    case undefined:
    case "dots": {
      if (parts[1] === "new") return { page: "dots", dotId: null, sessionId: null, creating: true };
      const dotId = dec(parts[1]);
      const sessionId = parts[2] === "sessions" ? dec(parts[3]) : null;
      return { page: "dots", dotId, sessionId, creating: false };
    }
    case "agents": {
      const filter: AgentFilter = {};
      const dotId = q.get("dot");
      const workOrderId = q.get("wo");
      const status = q.get("status");
      if (dotId) filter.dotId = dotId;
      if (workOrderId) filter.workOrderId = workOrderId;
      if (status) filter.status = status;
      return { page: "agents", agentId: dec(parts[1]), filter };
    }
    case "inbox":
      return { page: "inbox" };
    case "settings": {
      const s = parts[1] as SettingsSection | undefined;
      const section = s && (SETTINGS_SECTIONS as readonly string[]).includes(s) ? s : "general";
      return { page: "settings", section, itemId: dec(parts[2]) };
    }
    default:
      return DEFAULT_ROUTE;
  }
}

const enc = encodeURIComponent;

export function hrefFor(route: Route): string {
  switch (route.page) {
    case "dots":
      if (route.creating) return "#/dots/new";
      if (!route.dotId) return "#/dots";
      return route.sessionId ? `#/dots/${enc(route.dotId)}/sessions/${enc(route.sessionId)}` : `#/dots/${enc(route.dotId)}`;
    case "agents": {
      const q = new URLSearchParams();
      if (route.filter.dotId) q.set("dot", route.filter.dotId);
      if (route.filter.workOrderId) q.set("wo", route.filter.workOrderId);
      if (route.filter.status) q.set("status", route.filter.status);
      const qs = q.toString();
      const base = route.agentId ? `#/agents/${enc(route.agentId)}` : "#/agents";
      return qs ? `${base}?${qs}` : base;
    }
    case "inbox":
      return "#/inbox";
    case "settings":
      return route.itemId ? `#/settings/${route.section}/${enc(route.itemId)}` : `#/settings/${route.section}`;
  }
}

/** 常用链接。 */
export const links = {
  dots: () => "#/dots",
  newDot: () => "#/dots/new",
  dot: (dotId: string, sessionId?: string | null) =>
    hrefFor({ page: "dots", dotId, sessionId: sessionId ?? null, creating: false }),
  agent: (agentId: string) => hrefFor({ page: "agents", agentId, filter: {} }),
  agents: (filter: AgentFilter = {}) => hrefFor({ page: "agents", agentId: null, filter }),
  inbox: () => "#/inbox",
  settings: (section: SettingsSection, itemId?: string | null) =>
    hrefFor({ page: "settings", section, itemId: itemId ?? null }),
};

function subscribe(cb: () => void): () => void {
  window.addEventListener("hashchange", cb);
  return () => window.removeEventListener("hashchange", cb);
}

function snapshot(): string {
  return window.location.hash;
}

export function useRoute(): Route {
  const hash = useSyncExternalStore(subscribe, snapshot, () => "");
  return useMemo(() => parseHash(hash), [hash]);
}

export function navigate(href: string): void {
  if (window.location.hash !== href) window.location.hash = href;
}
