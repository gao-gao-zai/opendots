// SPDX-License-Identifier: GPL-3.0-or-later
// MCP 工具列出来时对方自称的标题和提示（McpToolsResponse.tools 的可选字段 title、annotations）在信息搜集设置页上怎么显示。
import { describe, expect, it } from "vitest";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import type { McpAllowedTool } from "@opendots/contracts";
import { McpToolClaimsView } from "./InfoSettings.tsx";
import { mergeMcpTools } from "./infoSettings.ts";

/** server/src/info/mcp/index.ts 的 McpListedTool：McpAllowedTool 加上对方自称的 title、annotations。 */
type Listed = McpAllowedTool & {
  title?: string;
  annotations?: { readOnlyHint?: boolean; destructiveHint?: boolean; idempotentHint?: boolean; openWorldHint?: boolean };
};

const listed = (over: Partial<Listed> = {}): Listed => ({ name: "search", description: "搜文档", inputSchema: { type: "object" }, hash: "h1", ...over });

describe("MCP 工具的对方自称", () => {
  it("标题和四种提示都显示，会改东西的标醒目", () => {
    const out = renderToStaticMarkup(
      createElement(McpToolClaimsView, { tool: listed({ title: "删除文档", annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: false } }) }),
    );
    expect(out).toContain("对方自称：");
    expect(out).toContain("删除文档");
    expect(out).toContain('<span class="tag warn" style="margin-left:4px">不是只读</span>');
    expect(out).toContain('<span class="tag warn" style="margin-left:4px">可能删改已有的东西</span>');
    expect(out).toContain('<span class="tag" style="margin-left:4px">只在它自己的范围里</span>');
  });

  it("只读的提示照常显示，不标醒目", () => {
    const out = renderToStaticMarkup(createElement(McpToolClaimsView, { tool: listed({ annotations: { readOnlyHint: true } }) }));
    expect(out).toContain('<span class="tag" style="margin-left:4px">只读</span>');
    expect(out).not.toContain("tag warn");
  });

  it("对方没报（字段缺了）或者还没列出工具时什么都不显示", () => {
    expect(renderToStaticMarkup(createElement(McpToolClaimsView, { tool: listed() }))).toBe("");
    // 还没点"列出工具"：已勾选的那一行 listed 为 null
    const [row] = mergeMcpTools([listed()], null);
    expect(row!.listed).toBeNull();
    expect(renderToStaticMarkup(createElement(McpToolClaimsView, { tool: row!.listed }))).toBe("");
  });

  it("对方给的标题按文字显示，不当 HTML", () => {
    const out = renderToStaticMarkup(createElement(McpToolClaimsView, { tool: listed({ title: "<img src=x onerror=alert(1)>" }) }));
    expect(out).not.toContain("<img");
    expect(out).toContain("&lt;img");
  });
});
