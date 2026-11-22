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
