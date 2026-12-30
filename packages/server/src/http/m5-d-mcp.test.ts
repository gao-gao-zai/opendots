// SPDX-License-Identifier: GPL-3.0-or-later
// 里程碑 5 D 块：/mcp（m5-spec 5.8）。无状态、按档位的工具列表（固定文字）、clientRequestId 幂等、只接 POST、
// 带 Origin 403、查询串带令牌 400、关口、吊销和关闭时 opendots_wait 立即返回。
import { afterEach, describe, expect, it } from "vitest";
import { API, tokenHarness, type TokenHarness } from "./m5-d-harness.ts";
import { mcpToolNames } from "./mcp-endpoint.ts";
import { CODEX_RUNTIME_ID, codexCapabilities } from "@opendots/contracts";
import { builtinRuntime } from "@opendots/core";

const open: TokenHarness[] = [];
async function harness(over: Parameters<typeof tokenHarness>[0] = {}): Promise<TokenHarness> {
  const h = await tokenHarness(over);
  open.push(h);
  return h;
}
afterEach(async () => {
  for (const h of open.splice(0)) await h.svc.stop();
});

let rpcId = 0;
interface Tool {
  name: string;
  description: string;
  annotations: Record<string, boolean>;
}
interface ToolResult {
  content: { type: string; text: string }[];
  isError?: boolean;
}

async function rpc(h: TokenHarness, token: string, method: string, params?: unknown): Promise<{ status: number; body: { result?: unknown; error?: { message: string } } }> {
  const res = await h.mcp(token, { jsonrpc: "2.0", id: ++rpcId, method, ...(params === undefined ? {} : { params }) });
  return { status: res.status, body: (await res.json()) as never };
}

async function tools(h: TokenHarness, token: string): Promise<Tool[]> {
  const r = await rpc(h, token, "tools/list");
  expect(r.status).toBe(200);
  return (r.body.result as { tools: Tool[] }).tools;
}

async function call(h: TokenHarness, token: string, name: string, args: Record<string, unknown> = {}): Promise<ToolResult> {
  const r = await rpc(h, token, "tools/call", { name, arguments: args });
  expect(r.status).toBe(200);
  return r.body.result as ToolResult;
}

const textOf = (r: ToolResult) => r.content.map((c) => c.text).join("\n");

async function seedDot(h: TokenHarness, name = "写作点"): Promise<string> {
  return ((await h.sink.user({ type: "dot.create", payload: { name, model: { provider: "faux", modelId: "faux-1" } } })) as { dotId: string }).dotId;
}

describe("/mcp 的端点（5.8）", () => {
  it("无状态：不经 initialize 直接 tools/list、tools/call；不发会话编号", async () => {
    const h = await harness();
    const { token } = await h.activeToken("read");
    const res = await h.mcp(token, { jsonrpc: "2.0", id: 1, method: "tools/list" });
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toContain("application/json");
    expect(res.headers.get("mcp-session-id")).toBeNull();
    expect(res.headers.get("cache-control")).toBe("no-store");
    const init = await rpc(h, token, "initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t", version: "1" } });
    expect((init.body.result as { serverInfo: { name: string } }).serverInfo.name).toBe("opendots");
  });

  it("只接 POST：GET、DELETE、PUT 回 405（带 Allow），不开流", async () => {
    const h = await harness();
    const { token } = await h.activeToken("read");
    for (const m of ["GET", "DELETE", "PUT"]) {
      const res = await h.bearer(m, "/mcp", token);
      expect(res.status, m).toBe(405);
      expect(res.headers.get("allow")).toBe("POST");
    }
  });

  it("带 Origin 403；查询串带令牌 400；没有令牌、令牌不对 401；Accept 不全 406；请求体不是 JSON 400", async () => {
    const h = await harness();
    const { token } = await h.activeToken("read");
    const list = { jsonrpc: "2.0", id: 1, method: "tools/list" };
    expect((await h.mcp(token, list, { origin: "http://127.0.0.1:4100" })).status).toBe(403);
    expect((await h.request("POST", `/mcp?token=${token}`, { cookie: null, origin: null, body: list })).status).toBe(400);
    expect((await h.request("POST", "/mcp?access_token=x", { cookie: null, origin: null, body: list })).status).toBe(400);
    const none = await h.mcp(null, list);
    expect(none.status).toBe(401);
    expect(none.headers.get("www-authenticate")).toContain("invalid_token");
    expect((await h.mcp(`odt_${"x".repeat(43)}`, list)).status).toBe(401);
    // 网页会话的 Cookie 不认
    expect((await h.request("POST", "/mcp", { origin: null, body: list, headers: { Accept: "application/json, text/event-stream" } })).status).toBe(401);
    expect((await h.mcp(token, list, { headers: { Accept: "application/json" } })).status).toBe(406);
    expect((await h.mcp(token, "{oops")).status).toBe(400);
  });

  it("关口：锁定、等确认搬家 423，维护 503", async () => {
    let gate: "open" | "locked" | "confirm_move" | "maintenance" = "open";
    const h = await harness({ gate: () => gate });
    const { token } = await h.activeToken("read");
    const list = { jsonrpc: "2.0", id: 1, method: "tools/list" };
    gate = "locked";
    expect((await h.mcp(token, list)).status).toBe(423);
    gate = "confirm_move";
    expect((await h.mcp(token, list)).status).toBe(423);
    gate = "maintenance";
    expect((await h.mcp(token, list)).status).toBe(503);
    gate = "open";
    expect((await h.mcp(token, list)).status).toBe(200);
  });
});

describe("工具列表（5.8）", () => {
  it("按档位给：只读档只有读工具；可操作档和管理档一样（没有管理档的工具）", async () => {
    const h = await harness();
    const ro = (await h.activeToken("read")).token;
    const op = (await h.activeToken("operate")).token;
    const admin = (await h.activeToken("admin")).token;
    expect((await tools(h, ro)).map((t) => t.name)).toEqual(mcpToolNames("read"));
    expect((await tools(h, op)).map((t) => t.name)).toEqual(mcpToolNames("operate"));
    expect(await tools(h, admin)).toEqual(await tools(h, op));
    expect(mcpToolNames("operate")).toHaveLength(15);
  });

  it("同一档位的列表和说明是固定文字：Dot 名单变了、换个令牌都不变", async () => {
    const h = await harness();
    const a = (await h.activeToken("operate")).token;
    const before = JSON.stringify(await tools(h, a));
    await seedDot(h, "新来的点");
    const b = (await h.activeToken("operate")).token;
    expect(JSON.stringify(await tools(h, b))).toBe(before);
    expect(before).not.toContain("新来的点");
  });

  it("读工具标 readOnlyHint；停止、归档、取消标 destructiveHint；都标 openWorldHint: false", async () => {
    const h = await harness();
    const op = (await h.activeToken("operate")).token;
    const list = await tools(h, op);
    for (const t of list) {
      expect(t.annotations.openWorldHint, t.name).toBe(false);
      expect(t.annotations.readOnlyHint, t.name).toBe(mcpToolNames("read").includes(t.name));
    }
    const destructive = list.filter((t) => t.annotations.destructiveHint).map((t) => t.name);
    expect(destructive.sort()).toEqual(["opendots_agent_control", "opendots_work_order_cancel"]);
  });

  it("只读令牌调写工具：没有这个工具，不提交命令", async () => {
    const h = await harness();
    const ro = (await h.activeToken("read")).token;
    const dotId = await seedDot(h);
    const before = h.sink.commands.length;
    const r = await call(h, ro, "opendots_dot_send", { dotId, text: "你好" });
    expect(r.isError).toBe(true);
    expect(h.sink.commands.length).toBe(before);
  });
});

describe("工具（5.8）", () => {
  it("读取额度纯读、只允许主控主动刷新，分页不截断 JSON", async () => {
    const calls: (string | undefined)[] = [];
    const id = "0".repeat(24);
    const h = await harness({ quotas: {
      refresh: async key => { calls.push(key); },
      overview: dotId => ({ ...(dotId === "dot:a" && { currentId: id }), at: "2026-01-01T00:00:00Z", automatic: false, intervalSeconds: 600, refreshing: false,
        items: Array.from({ length: 103 }, (_, i) => ({
          id: i.toString(16).padStart(24, "0"), name: "synthetic-" + i,
          platform: "Codex", kind: "runtime" as const, source: "official" as const, status: "ok" as const,
          detail: "上次查询", refreshable: true, limitedUntil: null, at: "2026-01-01T00:00:00Z",
          windows: [{ label: "周", remaining: 75, unit: "percent" as const, resetsAt: null }],
        })),
      }),
    } });
    expect(await (await h.request("GET", API + "/quotas?dotId=dot%3Aa")).json()).toMatchObject({ currentId: id });
    expect(await (await h.request("GET", API + "/quotas")).json()).not.toHaveProperty("currentId");
    const { token } = await h.activeToken("read");
    let offset = 0;
    const seen: string[] = [];
    while (offset < 103) {
      const result = await call(h, token, "opendots_quotas", { offset, platform: "Codex" });
      expect(result.isError).toBeFalsy();
      const page = JSON.parse(textOf(result));
      expect(page.items.length).toBeGreaterThan(0);
      seen.push(...page.items.map((row: { name: string }) => row.name));
      if (page.nextOffset === null) break;
      expect(page.nextOffset).toBeGreaterThan(offset);
      offset = page.nextOffset;
    }
    expect(offset).toBeGreaterThan(0);
    expect(seen).toEqual(Array.from({ length: 103 }, (_, i) => "synthetic-" + i));
    expect((await h.request("POST", API + "/quotas/refresh", { body: { url: "https://invalid.example" } })).status).toBe(400);
    expect((await h.request("POST", API + "/quotas/refresh", { body: { id: "f".repeat(24) } })).status).toBe(400);
    expect(calls).toEqual([]);
    expect((await h.request("POST", API + "/quotas/refresh", { body: { id } })).status).toBe(200);
    expect((await h.request("POST", API + "/quotas/refresh", { body: {} })).status).toBe(200);
    expect(calls).toEqual([id, undefined]);
  });

  it("可操作MCP在零项目环境显式创建电脑任务；缺少或冲突目标都拒绝", async () => {
    const h = await harness();
    const rt = builtinRuntime(CODEX_RUNTIME_ID, h.clock.now())!;
    h.store.append({ type: "runtime.updated", payload: { ...rt, status: { ...rt.status, state: "ready", version: "0.171.0-alpha.13", capabilities: codexCapabilities() } } });
    const { token } = await h.activeToken("operate");
    const base = { title: "查询容量", brief: "查询并汇报磁盘容量" };
    const created = await call(h, token, "opendots_agent_create", { ...base, target: { kind: "host" } });
    expect(created.isError).toBeFalsy();
    expect(h.store.find("agents", {})).toEqual([expect.objectContaining({ executionKind: "host", workspaceId: null, preset: "read_only" })]);
    expect(h.store.find("projects", {})).toEqual([]);
    expect(h.store.find("workspaces", {})).toEqual([]);
    for (const fields of [{}, { target: { kind: "host" }, workspaceId: "ws_other" }]) {
      expect((await call(h, token, "opendots_agent_create", { ...base, ...fields })).isError).toBe(true);
    }
    expect(h.store.find("agents", {})).toHaveLength(1);
  });
  it("概况、看 Dot、收件箱、项目：读读模型写成文字", async () => {
    const h = await harness();
    const ro = (await h.activeToken("read")).token;
    const dotId = await seedDot(h, "调研点");
    expect(textOf(await call(h, ro, "opendots_overview"))).toContain(`${dotId}「调研点」`);
    expect(textOf(await call(h, ro, "opendots_dot_read", { dotId }))).toContain("调研点");
    expect((await call(h, ro, "opendots_dot_read", { dotId: "dot_nope" })).isError).toBe(true);
    // 领取通知是未读的
    expect(textOf(await call(h, ro, "opendots_inbox", { action: "list" }))).toContain("api_token_claimed");
    expect(textOf(await call(h, ro, "opendots_projects"))).toContain("外部智能体条目");
    expect(textOf(await call(h, ro, "opendots_work_orders", { action: "list" }))).toContain("没有任务单");
    expect(textOf(await call(h, ro, "opendots_agents", { action: "list" }))).toContain("没有 Agent");
  });

  it("clientRequestId 幂等：命令编号 cmd:ext:<tokenId>:mcp:<它>，同一个再来返回原结果，不重复执行；没给就不去重", async () => {
    const h = await harness();
    const { token, tokenId } = await h.activeToken("operate", { name: "我的 Codex" });
    const dotId = await seedDot(h);
    const r1 = await call(h, token, "opendots_dot_send", { dotId, text: "第一句", clientRequestId: "req-1" });
    expect(r1.isError).toBeFalsy();
    expect(h.sink.commands.at(-1)).toMatchObject({ actor: "client", commandId: `cmd:ext:${tokenId}:mcp:req-1` });
    const r2 = await call(h, token, "opendots_dot_send", { dotId, text: "第一句", clientRequestId: "req-1" });
    expect(textOf(r2)).toContain("已经提交过了");
    const viaClient = () => h.store.find("deliveries", { dotId }).filter((d) => d.attrs.via_client === "我的 Codex");
    expect(viaClient()).toHaveLength(1);
    await call(h, token, "opendots_dot_send", { dotId, text: "再说一句" });
    await call(h, token, "opendots_dot_send", { dotId, text: "再说一句" });
    expect(viaClient()).toHaveLength(3);
    // MCP 和 REST 的编号分开：REST 用同一个 commandId 不冲突
    expect((await h.bearer("POST", `${API}/dots/${dotId}/messages`, token, { body: { commandId: "req-1", text: "REST" } })).status).toBe(200);
    expect(viaClient()).toHaveLength(4);
  });

  it("命令被拒时 isError，带原因；clientRequestId 以 cmd: 开头的拒绝", async () => {
    const h = await harness();
    const { token } = await h.activeToken("operate");
    const r = await call(h, token, "opendots_dot_send", { dotId: "dot_nope", text: "x" });
    expect(r.isError).toBe(true);
    expect(textOf(r)).toContain("被拒绝（not_found）");
    const bad = await call(h, token, "opendots_dot_control", { dotId: "dot_nope", action: "pause", clientRequestId: "cmd:wd:x" });
    expect(bad.isError).toBe(true);
    expect(textOf(bad)).toContain("cmd:");
  });

  it("控制 Dot：pause 用路由固定的 reason=user", async () => {
    const h = await harness();
    const { token } = await h.activeToken("operate");
    const dotId = await seedDot(h);
    const r = await call(h, token, "opendots_dot_control", { dotId, action: "pause" });
    expect(r.isError).toBeFalsy();
    expect(h.sink.commands.at(-1)!.body).toMatchObject({ type: "dot.pause", payload: { dotId, reason: "user" } });
    expect(h.store.get("dots", dotId)!.status).toBe("paused");
  });
});

describe("opendots_wait（5.8、5.11）", () => {
  it("等到新动静就返回摘要和新游标；游标之前已经有的立即返回；到时间返回「还没有」", async () => {
    const h = await harness();
    const ro = (await h.activeToken("read")).token;
    const from = h.store.lastSequence();
    const waiting = call(h, ro, "opendots_wait", { timeoutSec: 10 });
    await new Promise((r) => setTimeout(r, 20));
    await h.activeToken("read", { name: "第二个" });
    const got = textOf(await waiting);
    expect(got).toContain("新通知");
    expect(got).toMatch(/afterSequence=\d+/);
    expect(textOf(await call(h, ro, "opendots_wait", { afterSequence: from, timeoutSec: 1 }))).toContain("新通知");
    const t0 = Date.now();
    expect(textOf(await call(h, ro, "opendots_wait", { timeoutSec: 1 }))).toContain("还没有");
    expect(Date.now() - t0).toBeGreaterThanOrEqual(900);
  });

  it("令牌被吊销：在等的立即返回错误（1 秒内）", async () => {
    const h = await harness();
    const { token, tokenId } = await h.activeToken("read");
    const waiting = call(h, token, "opendots_wait", { timeoutSec: 50 });
    await new Promise((r) => setTimeout(r, 20));
    expect(h.svc.connectionCount(tokenId)).toBe(1);
    const t0 = Date.now();
    await h.request("POST", `${API}/api-tokens/${tokenId}/revoke`, { body: { commandId: "rv" } });
    const r = await waiting;
    expect(Date.now() - t0).toBeLessThan(1000);
    expect(r.isError).toBe(true);
    expect(textOf(r)).toContain("吊销");
    expect(h.svc.connectionCount(tokenId)).toBe(0);
    expect((await h.mcp(token, { jsonrpc: "2.0", id: 1, method: "tools/list" })).status).toBe(401);
  });

  it("平台关闭：在等的返回「OpenDots 正在关闭」", async () => {
    const h = await harness();
    const { token } = await h.activeToken("read");
    const waiting = call(h, token, "opendots_wait", { timeoutSec: 50 });
    await new Promise((r) => setTimeout(r, 20));
    await h.svc.stop();
    const r = await waiting;
    expect(r.isError).toBe(true);
    expect(textOf(r)).toBe("OpenDots 正在关闭");
  });
});
