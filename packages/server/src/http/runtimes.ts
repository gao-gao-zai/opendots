// SPDX-License-Identifier: GPL-3.0-or-later
// 外部智能体条目的接口（m4-spec 11.1）：列出条目和检测结果、加改删、重新检测、安装，以及官方 ACP 注册表（后台缓存 10 分钟）。
// 写接口照 COMMAND_ROUTES 的办法转成命令（registerCommandRoutes 一起注册），读接口在这里。
// 路由表先放在这里，合并后挪进 contracts/routes.ts 的 COMMAND_ROUTES、READ_ROUTES（那个文件不归后台接线这一块）。
import type { AgentRuntime, CommandRoute } from "@opendots/contracts";
import { allRuntimes, builtinRuntime } from "@opendots/core";
import type { Hono } from "hono";
import { BrainCheckUnavailable } from "../dot/brain-hooks.ts";
import type { HttpAppDeps } from "./deps.ts";
import type { Db } from "../db/database.ts";
import { HttpError, notFound } from "./errors.ts";

// 内置 Codex 可没有独立的执行器记录。私聊和私网派发均须在命令入队后再次核对。
export function remoteRuntimeVersion({ store, db }: { store: HttpAppDeps["store"]; db: Db }, id: string) {
  return [store.get("agentRuntimes", id), store.settings().codex,
    db.get("SELECT MAX(sequence) AS generation FROM events WHERE event_type IN ('secret.updated','vault.updated')")];
}

export const RUNTIME_COMMAND_ROUTES: readonly CommandRoute[] = [
  { method: "POST", path: "/runtimes", command: "runtime.create", params: {}, tokenScope: "web" },
  { method: "PATCH", path: "/runtimes/:id", command: "runtime.update", params: { id: "runtimeId" }, tokenScope: "web" },
  { method: "DELETE", path: "/runtimes/:id", command: "runtime.delete", params: { id: "runtimeId" }, tokenScope: "web" },
  { method: "POST", path: "/runtimes/:id/probe", command: "runtime.probe", params: { id: "runtimeId" }, tokenScope: "web" },
  { method: "POST", path: "/runtimes/:id/install", command: "runtime.install", params: { id: "runtimeId" }, tokenScope: "web" },
];

/**
 * 读接口：/runtimes → { items: AgentRuntime[], nextCursor: null }；/runtimes/:id → AgentRuntime；
 * /runtimes/:id/install → { runtimeId, last: 最近一次安装的结果 | null }（带 needsChecksumConfirm，m4-spec 4.7）；
 * /acp-registry → { items: 注册表条目[] }；/agents/:id/model-usage → { agentId, usage: 用量 | null }（经代理的外部智能体，m4-spec 9.2 第 6 条）。
 */
export const RUNTIME_READ_ROUTES = [
  "/runtimes",
  "/runtimes/:id",
  "/runtimes/:id/install",
  "/runtimes/:id/user-instructions",
  "/acp-registry",
  "/agents/:id/model-usage",
] as const;

/**
 * 不是命令的写接口（auth.ts 登记成只认网页；改状态的请求照样校验 Origin、过关口）：
 * POST /runtimes/:id/dot-tool-check → { runtimeId, dotToolCheck }：强制重跑 Codex 的自带工具核对（m5-spec 3.3 的"重新核对"），
 * 按各个 Codex 大脑的 Dot 实际用的模型各核对一次，等核对完（每次几秒，最长约 2 分钟）再返回存下的结论。
 */
export const RUNTIME_ACTION_ROUTES = [{ method: "POST", path: "/runtimes/:id/dot-tool-check" }] as const;

/**
 * 所有条目（GET /runtimes、GET /system 的 runtimes，m4-spec 7.3、11.1）：已有的加上还没补齐的内置条目（core 的 allRuntimes），
 * 内置的在前，其余按建立时间排。
 */
export function listRuntimes(store: HttpAppDeps["store"], now: string): AgentRuntime[] {
  return allRuntimes(store, now);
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
  app.get(`${prefix}/runtimes`, (c) => c.json({ items: listRuntimes(deps.store, deps.clock.now()), nextCursor: null }));
  app.get(`${prefix}/runtimes/:id`, (c) => {
    const id = c.req.param("id");
    const rt = deps.store.get("agentRuntimes", id) ?? builtinRuntime(id, deps.clock.now());
    if (!rt) throw notFound("没有这个外部智能体条目");
    return c.json(rt);
  });
  // 最近一次安装的结果：只在内存里，平台重启后为 null；条目不存在的 404
  app.get(`${prefix}/runtimes/:id/install`, (c) => {
    const id = c.req.param("id");
    if (!deps.store.get("agentRuntimes", id) && !builtinRuntime(id, deps.clock.now())) throw notFound("没有这个外部智能体条目");
    return c.json({ runtimeId: id, last: deps.lastInstall?.(id) ?? null });
  });
  // 当 Dot 的大脑时会被带进上下文的用户级说明文件（m5-spec 2.16，D-314）：Codex 条目每次现查 CODEX_HOME；别的条目为 null
  app.get(`${prefix}/runtimes/:id/user-instructions`, async (c) => {
    const id = c.req.param("id");
    const rt = deps.store.get("agentRuntimes", id) ?? builtinRuntime(id, deps.clock.now());
    if (!rt) throw notFound("没有这个外部智能体条目");
    const userInstructions = rt.kind === "codex" && deps.externalDots ? await deps.externalDots.brainUserInstructions("codex") : null;
    return c.json({ runtimeId: id, userInstructions });
  });
  // 重新核对（RUNTIME_ACTION_ROUTES）：不看存着的结论，直接重跑；结论照常写进条目的状态（runtime.probe_result）
  app.post(`${prefix}/runtimes/:id/dot-tool-check`, async (c) => {
    const id = c.req.param("id");
    const rt = deps.store.get("agentRuntimes", id) ?? builtinRuntime(id, deps.clock.now());
    if (!rt) throw notFound("没有这个外部智能体条目");
    if (rt.kind !== "codex") throw new HttpError("bad_request", "只有 Codex 当 Dot 的大脑时要核对自带工具");
    if (!deps.externalDots) throw new HttpError("invalid_state", "Dot 的外部大脑还没有接上");
    try {
      return c.json({ runtimeId: id, dotToolCheck: await deps.externalDots.recheckToolCheck("codex") });
    } catch (e) {
      if (e instanceof BrainCheckUnavailable) throw new HttpError("invalid_state", e.message);
      throw e;
    }
  });
  // /agents/:id/model-usage 与其他 Agent 详情一起在 reads.ts 检查可见性。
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
