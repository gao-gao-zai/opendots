// SPDX-License-Identifier: GPL-3.0-or-later
// C 块：MCP 工具、动态工具、联网搜索翻成 tool_call 条目（m2-spec 2.2）。条目的样子照 0.169.0 的生成类型。
import { describe, expect, it } from "vitest";
import { OPENDOTS_TOOL_SERVER } from "@opendots/contracts";
import type { ThreadItem } from "./protocol.ts";
import { WEB_SEARCH_TOOL, translateItem } from "./translate.ts";

const item = (x: Record<string, unknown>) => x as unknown as ThreadItem;

describe("C 块：tool_call 条目", () => {
  it("MCP 工具：server 和 tool 原样记下，报告服务的 server 是 opendots", () => {
    const started = translateItem("ag", item({ type: "mcpToolCall", id: "m1", server: "opendots", tool: "submit_report", status: "inProgress", error: null }), "started");
    expect(started).toMatchObject({ id: "itm:codex:ag:m1", type: "tool_call", status: "in_progress", tool: { server: OPENDOTS_TOOL_SERVER, name: "submit_report" } });
    const failed = translateItem("ag", item({ type: "mcpToolCall", id: "m2", server: "github", tool: "search", status: "failed", error: { message: "403" } }), "completed");
    expect(failed).toMatchObject({ type: "tool_call", status: "failed", text: "调用 MCP 工具 github.search：403", tool: { server: "github", name: "search" } });
  });

  it("动态工具：namespace 当 server，success 为 false 时算失败", () => {
    expect(translateItem("ag", item({ type: "dynamicToolCall", id: "d1", namespace: "browser", tool: "open", status: "completed", success: true }), "completed")).toMatchObject({
      type: "tool_call",
      status: "completed",
      text: "调用工具 browser.open",
      tool: { server: "browser", name: "open" },
    });
    expect(translateItem("ag", item({ type: "dynamicToolCall", id: "d2", namespace: null, tool: "open", status: "completed", success: false }), "completed")).toMatchObject({
      status: "failed",
      text: "调用工具 open",
      tool: { server: null, name: "open" },
    });
    expect(translateItem("ag", item({ type: "dynamicToolCall", id: "d3", namespace: null, tool: "open", status: "inProgress", success: null }), "started")?.status).toBe("in_progress");
  });

  it("联网搜索：工具名 web_search，说明按动作写", () => {
    const ws = (action: unknown, query = "q0") => translateItem("ag", item({ type: "webSearch", id: "w", query, action, results: null }), "completed");
    expect(ws(null)).toMatchObject({ type: "tool_call", status: "completed", text: "网页搜索：q0", tool: { server: null, name: WEB_SEARCH_TOOL } });
    expect(ws({ type: "search", query: "a", queries: null })?.text).toBe("网页搜索：a");
    expect(ws({ type: "search", query: null, queries: ["a", "b"] })?.text).toBe("网页搜索：a；b");
    expect(ws({ type: "search", query: null, queries: null })?.text).toBe("网页搜索：q0");
    expect(ws({ type: "openPage", url: "https://example.org" })?.text).toBe("打开网页：https://example.org");
    expect(ws({ type: "findInPage", url: "https://example.org", pattern: "x" })?.text).toBe("在网页里查找「x」：https://example.org");
    expect(ws({ type: "other" })?.text).toBe("网页搜索：q0");
    expect(translateItem("ag", item({ type: "webSearch", id: "w", query: "", action: null, results: null }), "started")?.status).toBe("in_progress");
  });

  it("别的条目不带 tool", () => {
    expect(translateItem("ag", item({ type: "agentMessage", id: "a", text: "hi" }), "completed")).not.toHaveProperty("tool");
    expect(translateItem("ag", item({ type: "imageView", id: "i", path: "/x.png" }), "completed")).not.toHaveProperty("tool");
  });
});
