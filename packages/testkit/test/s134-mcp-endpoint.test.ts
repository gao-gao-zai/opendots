// SPDX-License-Identifier: GPL-3.0-or-later
// 场景 134（m5-spec 12.4、5.4、5.8）：/mcp 端点和命令编号。
// - 无状态：不经 initialize 直接调；不发会话编号；只接 POST；网页的 Cookie 不认；
// - 按档位的工具列表：只读档只有读工具，调写工具不提交命令；可操作档和管理档一样；
// - clientRequestId 幂等（命令编号 cmd:ext:<tokenId>:mcp:<它>），和 REST 的编号分开；
// - 带 Origin 403（同源的也一样）；查询串带令牌 400；commandId 以 cmd: 开头 400。
import { ids } from "@opendots/contracts";
import { afterEach, expect, test } from "vitest";
import { Scenario, fauxAssistantMessage } from "../src/index.ts";
import { activeToken, bearer, browser, mcp, rpc, send, tool, toolNames } from "./m5-d-token-helpers.ts";

let s: Scenario | null = null;
afterEach(async () => {
  await s?.close();
  s = null;
});

const READ_TOOLS = ["opendots_overview", "opendots_dot_read", "opendots_work_orders", "opendots_agents", "opendots_inbox", "opendots_projects", "opendots_wait", "opendots_quotas"];
const WRITE_TOOLS = ["opendots_dot_send", "opendots_dot_control", "opendots_agent_create", "opendots_agent_send", "opendots_agent_control", "opendots_answer", "opendots_work_order_cancel"];

test("场景 134：/mcp 无状态、只接 POST、不认 Cookie；按档位的工具列表；只读令牌调写工具不提交", async () => {
  s = await Scenario.create({ http: true });
  const sc = s;
  const web = await browser(sc);
  const ro = await activeToken(web, sc, "read", "看板");
  const op = await activeToken(web, sc, "operate", "终端Codex");
  const admin = await activeToken(web, sc, "admin", "管家");

  // 不经 initialize 直接 tools/list；响应是 JSON，没有会话编号
  const list = await mcp(sc, ro.token, rpc("tools/list"));
  expect(list.status).toBe(200);
  expect(list.headers.get("content-type")).toContain("application/json");
  expect(list.headers.get("mcp-session-id")).toBeNull();
  const init = await mcp(sc, ro.token, rpc("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "s134", version: "1" } }));
  expect(init.json.result.serverInfo.name).toBe("opendots");
  expect(init.headers.get("mcp-session-id")).toBeNull();
  // 只接 POST
  for (const method of ["GET", "DELETE"]) {
    const r = await send(sc, method, "/mcp", { headers: { Authorization: `Bearer ${ro.token}`, Accept: "application/json, text/event-stream" } });
    expect(r.status, method).toBe(405);
    expect(r.headers.get("allow")).toBe("POST");
  }
  // 网页会话的 Cookie 不认
  expect((await send(sc, "POST", "/mcp", { headers: { Cookie: web.cookie, Accept: "application/json, text/event-stream" }, body: rpc("tools/list") })).status).toBe(401);

  expect(await toolNames(sc, ro.token)).toEqual(READ_TOOLS);
  expect(await toolNames(sc, op.token)).toEqual([...READ_TOOLS, ...WRITE_TOOLS]);
  expect(await toolNames(sc, admin.token)).toEqual([...READ_TOOLS, ...WRITE_TOOLS]);

  const quotas = await tool(sc, ro.token, "opendots_quotas", { platform: "codex" });
  expect(quotas.isError).toBeFalsy();
  expect(JSON.parse(quotas.text)).toMatchObject({
    automatic: false, refreshing: false, intervalSeconds: 600,
    items: [{ platform: "Codex", kind: "runtime", windows: [] }], nextOffset: null,
  });
  const snapshot = await send(sc, "GET", "/api/v1/quotas", { headers: { Authorization: `Bearer ${ro.token}` } });
  expect(snapshot.status).toBe(200);
  expect(snapshot.json.items).toEqual(expect.arrayContaining(JSON.parse(quotas.text).items));
  const forbidden = await send(sc, "POST", "/api/v1/quotas/refresh", { headers: { Authorization: `Bearer ${admin.token}` }, body: {} });
  expect(forbidden.status).toBe(403);

  // 只读令牌调写工具：没有这个工具，不提交命令
  const before = sc.app.store.lastSequence();
  const denied = await tool(sc, ro.token, "opendots_dot_send", { dotId: sc.dotId, text: "你好" });
  expect(denied.isError).toBe(true);
  await sc.settle();
  expect(sc.app.store.lastSequence()).toBe(before);
  expect(sc.deliveries({ dotId: sc.dotId, source: "user" })).toHaveLength(0);
  // 读工具照常
  expect((await tool(sc, ro.token, "opendots_overview")).text).toContain(sc.dotId);
});

test("场景 134：clientRequestId 幂等，和 REST 的编号分开；不给就不去重", async () => {
  s = await Scenario.create({ http: true });
  const sc = s;
  const web = await browser(sc);
  const op = await activeToken(web, sc, "operate", "终端Codex");
  sc.model.script(fauxAssistantMessage("收到。"), fauxAssistantMessage("又收到。"), fauxAssistantMessage("REST 也收到。"));

  const first = await tool(sc, op.token, "opendots_dot_send", { dotId: sc.dotId, text: "第一句", clientRequestId: "req-1" });
  expect(first.isError).toBe(false);
  const receipt = () => sc.app.db.raw.prepare("SELECT status FROM command_receipts WHERE command_id = ?").get(ids.clientMcpCommand(op.tokenId, "req-1"));
  expect(receipt()).toEqual({ status: "accepted" });
  const again = await tool(sc, op.token, "opendots_dot_send", { dotId: sc.dotId, text: "第一句", clientRequestId: "req-1" });
  expect(again.isError).toBe(false);
  expect(again.text).toContain("这条已经提交过了");
  await sc.settle();
  expect(sc.deliveries({ dotId: sc.dotId, source: "user" })).toHaveLength(1);

  // 不给 clientRequestId：每次都是新命令
  await tool(sc, op.token, "opendots_dot_send", { dotId: sc.dotId, text: "第二句" });
  // REST 用同一个 req-1 不冲突（cmd:ext:<id>:api:req-1）
  expect((await bearer(sc, op.token, "POST", `/dots/${sc.dotId}/messages`, { commandId: "req-1", text: "REST 这句" })).status).toBe(200);
  await sc.until("三句都送到", () => sc.deliveries({ dotId: sc.dotId, source: "user" }).length === 3);
  expect(sc.deliveries({ dotId: sc.dotId, source: "user" }).map((d) => d.text)).toEqual(["第一句", "第二句", "REST 这句"]);
  // clientRequestId 以 cmd: 开头的拒绝
  const bad = await tool(sc, op.token, "opendots_dot_send", { dotId: sc.dotId, text: "冒充", clientRequestId: "cmd:wd:x" });
  expect(bad.isError).toBe(true);
  expect(sc.deliveries({ dotId: sc.dotId, source: "user" })).toHaveLength(3);
});

test("场景 134：带 Origin 403（同源的也一样）；查询串带令牌 400；commandId 以 cmd: 开头 400", async () => {
  s = await Scenario.create({ http: true });
  const sc = s;
  const web = await browser(sc);
  const op = await activeToken(web, sc, "operate", "终端Codex");

  // 带 Origin：/mcp、REST、领取都 403（网页上的脚本不能拿令牌发请求）
  for (const origin of [web.origin, "https://evil.example"]) {
    expect((await mcp(sc, op.token, rpc("tools/list"), { Origin: origin })).status, origin).toBe(403);
    expect((await bearer(sc, op.token, "GET", "/dots", undefined, { Origin: origin })).status, origin).toBe(403);
    expect((await send(sc, "POST", "/api/v1/api-tokens/claim", { headers: { Origin: origin }, body: { code: "AAAA-BBBB-CCCC" } })).status, origin).toBe(403);
  }
  // 查询串带令牌：400，不管令牌对不对
  for (const path of [`/mcp?token=${op.token}`, `/api/v1/dots?access_token=${op.token}`, `/api/v1/events?token=${op.token}`]) {
    const r = await send(sc, path.startsWith("/mcp") ? "POST" : "GET", path, { headers: { Accept: "application/json, text/event-stream" }, ...(path.startsWith("/mcp") ? { body: rpc("tools/list") } : {}) });
    expect(r.status, path).toBe(400);
  }

  // commandId 以 cmd: 开头：外部程序 400（冒充平台的编号）；网页上也 400
  const before = sc.app.store.lastSequence();
  for (const commandId of ["cmd:wd:x", `cmd:ext:${op.tokenId}:api:x`, "cmd:x"]) {
    const r = await bearer(sc, op.token, "POST", `/dots/${sc.dotId}/messages`, { commandId, text: "冒充" });
    expect(r.status, commandId).toBe(400);
  }
  expect((await web.call("POST", `/dots/${sc.dotId}/messages`, { commandId: "cmd:watchdog:x", text: "冒充" })).status).toBe(400);
  // 太长的（超过 400 个字符）也 400
  expect((await bearer(sc, op.token, "POST", `/dots/${sc.dotId}/messages`, { commandId: "x".repeat(401), text: "长" })).status).toBe(400);
  await sc.settle();
  expect(sc.app.store.lastSequence()).toBe(before);
});
