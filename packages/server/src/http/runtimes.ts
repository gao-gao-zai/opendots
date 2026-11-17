// SPDX-License-Identifier: GPL-3.0-or-later
// 外部智能体条目的接口（m4-spec 11.1）：列出条目和检测结果、加改删、重新检测、安装，以及官方 ACP 注册表（后台缓存 10 分钟）。
// 写接口照 COMMAND_ROUTES 的办法转成命令（registerCommandRoutes 一起注册），读接口在这里。
// 路由表先放在这里，合并后挪进 contracts/routes.ts 的 COMMAND_ROUTES、READ_ROUTES（那个文件不归后台接线这一块）。
import type { AgentRuntime, CommandRoute } from "@opendots/contracts";
import type { Hono } from "hono";
import type { HttpAppDeps } from "./deps.ts";
import { HttpError, notFound } from "./errors.ts";

export const RUNTIME_COMMAND_ROUTES: readonly CommandRoute[] = [
  { method: "POST", path: "/runtimes", command: "runtime.create", params: {} },
  { method: "PATCH", path: "/runtimes/:id", command: "runtime.update", params: { id: "runtimeId" } },
  { method: "DELETE", path: "/runtimes/:id", command: "runtime.delete", params: { id: "runtimeId" } },
  { method: "POST", path: "/runtimes/:id/probe", command: "runtime.probe", params: { id: "runtimeId" } },
  { method: "POST", path: "/runtimes/:id/install", command: "runtime.install", params: { id: "runtimeId" } },
];

/**
 * 读接口：/runtimes → { items: AgentRuntime[], nextCursor: null }；/runtimes/:id → AgentRuntime；/acp-registry → { items: 注册表条目[] }；
 * /agents/:id/model-usage → { agentId, usage: 用量 | null }（经代理的外部智能体，m4-spec 9.2 第 6 条）。
 */
export const RUNTIME_READ_ROUTES = ["/runtimes", "/runtimes/:id", "/acp-registry", "/agents/:id/model-usage"] as const;

/** GET /system 里每个条目的状态摘要（m4-spec 11.1）。 */
export interface RuntimeSummary {
  id: string;
  kind: AgentRuntime["kind"];
  name: string;
  enabled: boolean;
  state: AgentRuntime["status"]["state"];
  version: string | null;
  versionMessage: string | null;
  message: string | null;
  probedAt: string | null;
}

export function runtimeSummary(rt: AgentRuntime): RuntimeSummary {
  return {
    id: rt.id,
    kind: rt.kind,
    name: rt.name,
    enabled: rt.enabled,
    state: rt.status.state,
    version: rt.status.version,
    versionMessage: rt.status.versionMessage,
    message: rt.status.message,
    probedAt: rt.status.probedAt,
  };
}

/** 条目按建立时间排（内置的在前）。 */
export function listRuntimes(store: HttpAppDeps["store"]): AgentRuntime[] {
  return store.find("agentRuntimes", {}, { orderBy: "createdAt" });
}

export const ACP_REGISTRY_TTL_MS = 10 * 60 * 1000;

/**
 * 官方 ACP 注册表的缓存（m4-spec 11.1）：只在你打开"从注册表添加"时拉，成功的结果留 10 分钟；
 * 同时来的几个请求共用一次拉取；拉取失败不缓存，下次再试。
 */
export function createAcpRegistryCache(deps: { fetchRegistry: () => Promise<unknown[]>; nowMs: () => number; ttlMs?: number }): () => Promise<unknown[]> {
  const ttl = deps.ttlMs ?? ACP_REGISTRY_TTL_MS;
  let cached: { at: number; items: unknown[] } | null = null;
  let inflight: Promise<unknown[]> | null = null;
  return () => {
    if (cached && deps.nowMs() - cached.at < ttl) return Promise.resolve(cached.items);
    if (inflight) return inflight;
    const p = deps.fetchRegistry().then(
      (items) => {
        cached = { at: deps.nowMs(), items };
        inflight = null;
        return items;
      },
      (e: unknown) => {
        inflight = null;
        throw e;
      },
    );
    inflight = p;
    return p;
  };
}

/** prefix 是 API_PREFIX（从 app.ts 传进来：commands.ts 要引用这里的路由表，这里不反过来引用它）。 */
export function registerRuntimeReadRoutes(app: Hono, deps: HttpAppDeps, prefix: string): void {
  app.get(`${prefix}/runtimes`, (c) => c.json({ items: listRuntimes(deps.store), nextCursor: null }));
  app.get(`${prefix}/runtimes/:id`, (c) => {
    const rt = deps.store.get("agentRuntimes", c.req.param("id"));
    if (!rt) throw notFound("没有这个外部智能体条目");
    return c.json(rt);
  });
  // 代理读到的用量：只在内存里，平台重启后从零算；没经代理的（Codex、关了代理的）为 null
  app.get(`${prefix}/agents/:id/model-usage`, (c) => {
    const agentId = c.req.param("id");
    if (!deps.store.get("agents", agentId)) throw notFound("没有这个 Agent");
    return c.json({ agentId, usage: deps.modelUsage?.(agentId) ?? null });
  });
  app.get(`${prefix}/acp-registry`, async (c) => {
    if (!deps.acpRegistry) throw notFound("没有接上 ACP 注册表");
    try {
      return c.json({ items: await deps.acpRegistry(), nextCursor: null });
    } catch (e) {
      deps.logger?.warn("拉取 ACP 注册表失败", { error: e instanceof Error ? e.message : String(e) });
      throw new HttpError("invalid_state", `拉取 ACP 注册表失败：${e instanceof Error ? e.message : String(e)}`);
    }
  });
}
