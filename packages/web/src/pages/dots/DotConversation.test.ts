// SPDX-License-Identifier: GPL-3.0-or-later
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { describe, expect, it } from "vitest";
import type { DotMessage, DotOutputFrame } from "@opendots/contracts";
import { DotOutputStore } from "../../api/dotOutputStore.ts";
import { qk } from "../../api/keys.ts";
import { ServicesContext, type Services } from "../../api/services.ts";
import { dotMessage } from "../../test/fixtures.ts";
import { DotConversation } from "./DotConversation.tsx";

const frame = (over: Partial<DotOutputFrame> = {}): DotOutputFrame => ({
  dotId: "dot_1", sessionId: "dss_1", streamId: "stream_1", text: "正在生成的回答", status: "streaming", ordinal: null, ...over,
});

function setup(items: DotOutputFrame[]) {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity, gcTime: Infinity } } });
  const dotOutput = new DotOutputStore();
  dotOutput.apply({ type: "snapshot", items });
  const never = () => new Promise<never>(() => {});
  const services = { dotOutput, queryClient: qc, api: { get: never } } as unknown as Services;
  const setMessages = (messages: DotMessage[]) => qc.setQueryData(qk.dotMessages("dot_1", "dss_1"), { pages: [{ items: messages, nextCursor: null }], pageParams: [null] });
  setMessages([]);
  const render = (showPending = true) => renderToStaticMarkup(createElement(ServicesContext.Provider, { value: services },
    createElement(QueryClientProvider, { client: qc }, createElement(DotConversation, { dotId: "dot_1", sessionId: "dss_1", nonce: null, showPending }))));
  return { dotOutput, setMessages, render };
}

describe("DotConversation 的临时回答", () => {
  it("流式阶段保留完整长正文和换行，分块呈现纯文本；完成后恢复 Markdown", () => {
    const prefix = "## 流式标题\n\n- **强调** 与 `代码`\n\n";
    const text = prefix + "长正文保持可读\n下一行仍保留\n".repeat(8000) + "结束标记";
    expect(text.length).toBeLessThanOrEqual(200_000);
    const t = setup([frame({ text })]);
    const streaming = t.render();
    expect(streaming).toContain('aria-busy="true"');
    expect(streaming).toContain('<div class="cv-stream-text"><span>');
    expect(streaming).toContain("</span><span>");
    expect(streaming.replaceAll("</span><span>", "")).toContain("<span>" + text + "</span>");
    t.dotOutput.apply({ type: "snapshot", items: [frame({ text: "新快照".repeat(4000) })] });
    expect(t.render()).not.toContain("结束标记");
    expect(streaming).not.toContain('class="cv-markdown"');
    expect(streaming).not.toContain("<h2>");
    expect(streaming).not.toContain("<strong>");
    t.dotOutput.apply({ type: "update", item: frame({ text, status: "complete", ordinal: 12 }) });
    const complete = t.render();
    expect(complete).toContain('aria-busy="false"');
    expect(complete).not.toContain('class="cv-stream-text"');
    expect(complete).toContain('<div class="cv-markdown">');
    expect(complete).toContain("<h2>流式标题</h2>");
    expect(complete).toContain("<strong>强调</strong>");
    expect(complete).toContain("<code>代码</code>");
    expect(complete).toContain("结束标记");
  });

  it("短回答在流式阶段也保留 Markdown", () => {
    const t = setup([frame({ text: "**正在解答**" })]);
    expect(t.render()).toContain("<strong>正在解答</strong>");
  });

  it("未完成的 HTML 和 URL 仍是安全可选择的原始文字，不隐藏正文或自动加载外部内容", () => {
    const text = "前文".repeat(4200) + '<script>alert("未执行")</script>\n![图](https://example.invalid/a.png)';
    const t = setup([frame({ text })]);
    const streaming = t.render();
    expect(streaming).toContain('&lt;script&gt;alert(&quot;未执行&quot;)&lt;/script&gt;');
    expect(streaming).toContain('![图](https://example.invalid/a.png)');
    expect(streaming).not.toContain("<script>");
    expect(streaming).not.toContain("<img");
    expect(streaming).not.toContain("<a ");
  });

  it("当前会话用现有回答气泡逐次替换正文，旧会话和其他 Dot 不显示", () => {
    const t = setup([frame(), frame({ dotId: "dot_2", text: "别的 Dot" }), frame({ sessionId: "dss_2", text: "别的会话" })]);
    const first = t.render();
    expect(first).toContain('class="cv-dot" aria-busy="true"');
    expect(first).toContain('class="cv-dot-body"');
    expect(first).toContain("正在生成的回答");
    expect(first).not.toContain("别的 Dot");
    expect(first).not.toContain("别的会话");
    expect(t.render(false)).not.toContain("正在生成的回答");
    t.dotOutput.apply({ type: "update", item: frame({ text: "完整的新版回答" }) });
    expect(t.render()).toContain("完整的新版回答");
    expect(t.render()).not.toContain("正在生成的回答");
  });

  it("complete 在正式消息到来前保留，正式 ordinal 到来后不出现两个回答", () => {
    const text = "只有一个最终回答";
    const t = setup([frame({ text, status: "complete", ordinal: 3 })]);
    expect(t.render()).toContain(text);
    t.setMessages([dotMessage({ ordinal: 3, role: "assistant", message: { role: "assistant", content: [{ type: "text", text }], timestamp: 0 } })]);
    expect(t.render().split(text)).toHaveLength(2);
    expect(t.render()).not.toContain('aria-busy="false"');
    // 正式消息先到，随后才收到 complete，也不能重新露出草稿。
    t.dotOutput.apply({ type: "snapshot", items: [] });
    t.dotOutput.apply({ type: "update", item: frame({ text, status: "complete", ordinal: 3 }) });
    expect(t.render().split(text)).toHaveLength(2);
  });

  it("discarded 和重连的空快照都移除临时气泡", () => {
    const t = setup([frame()]);
    t.dotOutput.apply({ type: "update", item: frame({ status: "discarded" }) });
    expect(t.render()).not.toContain("正在生成的回答");
    t.dotOutput.apply({ type: "update", item: frame() });
    expect(t.render()).toContain("正在生成的回答");
    t.dotOutput.apply({ type: "snapshot", items: [] });
    expect(t.render()).not.toContain("正在生成的回答");
  });

  it("正式消息先于 complete 帧到达时，仍在 streaming 的同一回答也立即隐藏", () => {
    const text = "正式回答已经到了";
    const t = setup([frame({ text })]);
    t.setMessages([dotMessage({ ordinal: 8, role: "assistant", message: { role: "assistant", content: [{ type: "text", text }], timestamp: 0, opendots: { streamId: "stream_1" } } })]);
    expect(t.render().split(text)).toHaveLength(2);
    expect(t.render()).not.toContain('aria-busy="true"');
  });
});
