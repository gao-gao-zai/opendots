// SPDX-License-Identifier: GPL-3.0-or-later
// 里程碑 2 合并后网页这一块的核对（m2-integration-notes）：和 core、server 实际写出来的形状对上。
// 查询工具的分段结果、信封属性的显示、Agent 时间线的工具调用条目、还没有记录的信息搜集日志。
// 用服务端渲染跑（node 环境，没有浏览器），数据事先放进查询缓存。
import { describe, expect, it } from "vitest";
import { createElement } from "react";
import type { ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { DEFAULT_SETTINGS } from "@opendots/contracts";
// 用 core 里真正拼信封的函数，保证两边格式一致。
import { escapeEnvelope, renderItem, wrapToolContent } from "../../core/src/envelope.ts";
import { ApiRequestError } from "./api/client.ts";
import type { ApiClient } from "./api/client.ts";
import { qk } from "./api/keys.ts";
import { fetchInfoLogPage } from "./api/queries.ts";
import { ServicesContext } from "./api/services.ts";
import type { Services } from "./api/services.ts";
import { DotMessageView } from "./components/DotMessageView.tsx";
import { EnvelopeItemCard, attrLabel } from "./components/EnvelopeCards.tsx";
import { buildTranscript } from "./lib/piMessage.ts";
import { ItemView } from "./pages/agents/ItemView.tsx";
import { dot, dotMessage, item } from "./test/fixtures.ts";
import { logEntry } from "./test/m2-f-fixtures.ts";

const empty = { items: [], nextCursor: null };
const NONCE = "abcd2345";

function setup() {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity, gcTime: Infinity } } });
  qc.setQueryData(qk.settings(), DEFAULT_SETTINGS);
  qc.setQueryData(qk.dots(), { items: [{ ...dot({ id: "dot_c", name: "总 Dot" }), toolsetVersion: 2 }], nextCursor: null });
  qc.setQueryData(qk.projects(), empty);
  const never = () => new Promise<never>(() => {});
  const services = {
    api: { url: (p: string) => p, get: never, getText: never, post: never, command: never },
    live: { isLive: () => true },
    queryClient: qc,
  } as unknown as Services;
  return (el: ReactElement) =>
    renderToStaticMarkup(createElement(ServicesContext.Provider, { value: services }, createElement(QueryClientProvider, { client: qc }, el)));
}

describe("Dot 对话里查询工具的分段结果", () => {
  it("work_order_read 这类结果：每段信封各自显示成卡片，平台文字夹在中间", () => {
    // 照 server/src/dot/read-tools.ts 的 renderSeg：别的 Dot 写的段包成 source=dot、各带 end，平台段转义后原样放。
    const seg = (kind: string, attrs: Record<string, string>, text: string) => `${renderItem(NONCE, "dot", kind, attrs, text)}\n<<od:${NONCE}:end>>`;
    const result = [
      escapeEnvelope("任务单 wo_1：修登录"),
      seg("work_order_text", { from_dot: "dot_c" }, "总 Dot 写的要求"),
      escapeEnvelope("引用的原单："),
      seg("work_order_origin", { from_dot: "dot_c", work_order: "wo_0" }, "原单的内容"),
    ].join("\n");
    const [entry] = buildTranscript([
      dotMessage({
        ordinal: 1,
        role: "assistant",
        message: { role: "assistant", content: [{ type: "toolCall", id: "call_1", name: "work_order_read", arguments: { workOrderId: "wo_1" } }] },
      }),
      dotMessage({
        ordinal: 2,
        role: "toolResult",
        message: { role: "toolResult", toolCallId: "call_1", toolName: "work_order_read", content: [{ type: "text", text: result }], isError: false },
      }),
    ]);
    const out = setup()(createElement(DotMessageView, { entry: entry!, nonce: NONCE }));
    expect(out).toContain("任务单里对方写的");
    expect(out).toContain("引用的原单");
    expect(out).toContain("总 Dot 写的要求");
    expect(out).toContain("原单的内容");
    expect(out).toContain("任务单 wo_1：修登录");
    // 第二段不会带着分隔行当成文字显示
    expect(out).not.toContain(`&lt;&lt;od:${NONCE}:item`);
    expect(out.match(/class="env src-dot"/g)).toHaveLength(2);
  });

  it("只有一段的外部内容照旧显示成一张卡片", () => {
    const [entry] = buildTranscript([
      dotMessage({
        ordinal: 1,
        role: "toolResult",
        message: {
          role: "toolResult",
          toolCallId: "call_x",
          toolName: "agent_read",
          content: [{ type: "text", text: wrapToolContent(NONCE, "agent", "messages", { agent: "ag_1" }, "Agent 说的话") }],
        },
      }),
    ]);
    const out = setup()(createElement(DotMessageView, { entry: entry!, nonce: NONCE }));
    expect(out).toContain("Agent 的消息");
    expect(out).toContain("Agent 说的话");
  });
});

describe("信封属性的显示（core 实际写进 attrs 的）", () => {
  it("看门狗规则、巡检序号、停滞次数、项目和时间显示成中文", () => {
    const render = setup();
    const watchdog = render(createElement(EnvelopeItemCard, { item: { source: "platform", kind: "watchdog", attrs: { agent: "ag_1", rule: "command_loop" }, text: "x" } }));
    expect(watchdog).toContain("同一条命令反复跑");
    // patrol 是处理时的 seq（加一之前），正文写"第 seq+1 次"
    const patrol = render(createElement(EnvelopeItemCard, { item: { source: "platform", kind: "patrol", attrs: { patrol: "2" }, text: "x" } }));
    expect(patrol).toContain("第 3 次");
    const stall = render(createElement(EnvelopeItemCard, { item: { source: "platform", kind: "stall_detected", attrs: { work_order: "wo_1", patrols: "3" }, text: "x" } }));
    expect(stall).toContain("连续 3 次巡检");
    expect(stall).toContain('href="#/work-orders/wo_1"');
    const conflict = render(createElement(EnvelopeItemCard, { item: { source: "platform", kind: "conflict_warning", attrs: { project: "prj_1" }, text: "x" } }));
    expect(conflict).toContain("项目");
    expect(conflict).toContain("prj_1");
    // 认不出的规则原样显示
    const unknown = render(createElement(EnvelopeItemCard, { item: { source: "platform", kind: "watchdog", attrs: { rule: "new_rule" }, text: "x" } }));
    expect(unknown).toContain("new_rule");
  });

  it("from_dot：source=dot 的并进'来自'，转交的报告里是经哪个 Dot 转交", () => {
    expect(attrLabel({ source: "dot" }, "from_dot")).toBe("来自");
    expect(attrLabel({ source: "agent" }, "from_dot")).toBe("经 Dot 转交");
    expect(attrLabel({ source: "platform" }, "rule")).toBe("规则");
    expect(attrLabel({ source: "platform" }, "bogus")).toBe("bogus");
    const out = setup()(
      createElement(EnvelopeItemCard, { item: { source: "agent", kind: "forwarded_report", attrs: { agent: "ag_1", from_dot: "dot_c" }, text: "报告" } }),
    );
    expect(out).toContain("来自 Agent");
    expect(out).toContain("经 Dot 转交");
    expect(out).toContain("总 Dot");
  });
});

describe("Agent 时间线的工具调用条目", () => {
  it("正文直接显示，旁边是工具名和状态", () => {
    const out = setup()(
      createElement(ItemView, {
        item: item({ type: "tool_call", status: "failed", command: null, cwd: null, text: "调用 MCP 工具 github.search：403", tool: { server: "github", name: "search" } }),
      }),
    );
    expect(out).toContain("调用 MCP 工具 github.search：403");
    expect(out).toContain("<code>github.search</code>");
    expect(out).toContain("失败");
    expect(out).not.toContain("<summary>内容</summary>");
  });

  it("联网搜索没有 server；OpenDots 自己的报告工具标明不算工具调用次数", () => {
    const render = setup();
    const ws = render(createElement(ItemView, { item: item({ type: "tool_call", status: "completed", text: "网页搜索：q0", tool: { server: null, name: "web_search" } }) }));
    expect(ws).toContain("<code>web_search</code>");
    const report = render(
      createElement(ItemView, { item: item({ type: "tool_call", status: "completed", text: null, tool: { server: "opendots", name: "submit_report" } }) }),
    );
    expect(report).toContain("opendots.submit_report");
    expect(report).toContain("不算进工具调用次数");
  });
});

describe("信息搜集任务还没有记录", () => {
  const api = (get: ApiClient["get"]): ApiClient => ({ url: (p: string) => p, get, getText: () => Promise.resolve(""), post: get, command: get }) as unknown as ApiClient;

  it("服务端回 404（还没开始跑，没有日志文件）时当作空的一页", async () => {
    const notYet = api(() => Promise.reject(new ApiRequestError(404, "not_found", "信息搜集任务 info_1 还没有记录")));
    await expect(fetchInfoLogPage(notYet, "info_1", null)).resolves.toEqual({ items: [], nextCursor: null });
  });

  it("别的错误照样报出来；正常的一页原样返回", async () => {
    const broken = api(() => Promise.reject(new ApiRequestError(500, "internal", "坏了")));
    await expect(fetchInfoLogPage(broken, "info_1", null)).rejects.toThrow("坏了");
    const seen: unknown[] = [];
    const page = { items: [logEntry({ seq: 1 })], nextCursor: "1" };
    const ok = api(((path: string, query: unknown) => {
      seen.push([path, query]);
      return Promise.resolve(page);
    }) as ApiClient["get"]);
    await expect(fetchInfoLogPage(ok, "info 1", "5")).resolves.toEqual(page);
    expect(seen).toEqual([["/info-tasks/info%201/log", { after: "5", limit: expect.any(Number) }]]);
  });
});
