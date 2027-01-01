// SPDX-License-Identifier: GPL-3.0-or-later
import type { ConversationSuggestion } from "@opendots/contracts";
import { describe, expect, it } from "vitest";
import { ssr } from "../../test/ssr.ts";
import { links } from "../../lib/router.ts";
import { ConversationGuidance } from "./ConversationGuidance.tsx";
import { DialogueContextReview } from "./DialogueContextReview.tsx";
import { recentDialogueContext, type DialogueItem } from "./dialogue.ts";

const answered = (id: string, at: number, extra: Partial<DialogueItem> = {}): DialogueItem => ({
  id, text: "问题 " + id, answer: "回答 " + id, state: "answered", createdAt: at, updatedAt: at, ...extra,
});
describe("bounded, visible dialogue context", () => {
  it("selects at most three answered ordinary records in chronological order and never imports references", () => {
    const items = [answered("d", 4), answered("c", 2), answered("a", 1), answered("b", 2),
      answered("quoted", 6, { reference: { kind: "reply", id: "private-source" } }),
      answered("pending", 7, { state: "queued" }), answered("empty", 8, { answer: "" }),
      answered("failed", 9, { state: "failed" })];
    expect(recentDialogueContext(items).map(item => item.id)).toEqual(["c", "b", "d"]);
    expect(items[0]!.id).toBe("d");
  });
  it("allows continuous follow-ups without expanding their earlier context IDs", () => {
    const followUp = answered("next", 2, { contextIds: ["not-in-this-window"] });
    const selected = recentDialogueContext([answered("first", 1), followUp]);
    expect(selected.map(item => item.id)).toEqual(["first", "next"]);
    expect(selected.some(item => item.id === "not-in-this-window")).toBe(false);
  });
  it("shows the complete proposed question and answer while leaving ordinary questions unselected", () => {
    const items = [answered("first", 1), answered("next", 2)];
    const render = ssr();
    const ordinary = render(<DialogueContextReview items={items} selected={[]} disabled={false} onChange={() => {}} />);
    expect(ordinary).toContain("已选 0/3 条");
    expect(ordinary).not.toContain("checked=");
    expect(ordinary).toContain("问题 first");
    expect(ordinary).toContain("回答 next");
    const followUp = render(<DialogueContextReview items={items} selected={["next"]} disabled={false} onChange={() => {}} />);
    expect(followUp).toContain("已选 1/3 条");
    expect(followUp.match(/checked=""/g)).toHaveLength(1);
    expect(followUp).toContain("不展开更早上下文");
  });
});
describe("model suggestions require a separate user choice", () => {
  it("only displays an unapproved proposal and keeps original wording alongside its draft", () => {
    let selected = 0;
    const original = "请先分析可能的办法";
    const draft = "只读检查 A，禁止发布";
    const html = ssr()(<ConversationGuidance dotId="dot_1" itemId="reply-1" original={original}
      suggestion={{ kind: "proposal", draft }} onProposal={() => { selected++; }} />);
    expect(selected).toBe(0);
    expect(html).toContain(original);
    expect(html).toContain(draft);
    expect(html).toContain("核对建议计划，尚不执行");
    expect(html).not.toContain("允许这次只读检查");
  });
  it("offers the Dot form for an old explicit creation request, ignoring names supplied by the model", () => {
    const html = ssr()(<ConversationGuidance dotId="dot_1" itemId="reply-1" original="帮我建一个dot用于开发opendots"
      suggestion={{ kind: "proposal", draft: "新建一个 Dot，命名为另一个名字" }} />);
    expect(html).toContain("填写新建 Dot 表单");
    expect(html).not.toContain("核对建议计划");
    expect(html).not.toContain("另一个名字");
  });
  it("never derives a control target or URL from the model draft", () => {
    const draft = "取消 order-from-model；https://example.invalid/approve";
    const html = ssr()(<ConversationGuidance dotId="dot_1" itemId="reply-1" original="可以怎么做？"
      suggestion={{ kind: "control", draft } as unknown as ConversationSuggestion} />);
    expect(html).toContain(`href="${links.activity("dot_1")}"`);
    expect(html).not.toContain("order-from-model");
    expect(html).not.toContain('href="https://example.invalid/approve"');
    expect(html).not.toContain("确认取消");
  });
  it("keeps generated configuration values out of forms and hides actionable suggestions while disconnected", () => {
    const draft = '{"field":"maxConcurrentAgents","value":999}';
    const html = ssr()(<ConversationGuidance dotId="dot_1" itemId="reply-1" original="建议并发配置"
      suggestion={{ kind: "config_edit", draft } as unknown as ConversationSuggestion} />);
    expect(html).toContain("打开空白配置预览");
    expect(html).not.toContain("999");
    expect(html).not.toContain("<textarea");
    expect(html).not.toContain("本人批准并应用这一项");
    const blocked = ssr()(<ConversationGuidance dotId="dot_1" itemId="reply-1" original="继续"
      suggestion={{ kind: "proposal", draft }} blocked="连接已中断，请恢复后重新核对建议。" onProposal={() => {}} />);
    expect(blocked).toContain("连接已中断");
    expect(blocked).not.toContain("<button");
  });
  it("only offers validated configuration edits for a separate preview, without mounting a form or writing", () => {
    const html = ssr()(<ConversationGuidance dotId="dot_1" itemId="reply-1" original="我希望全局同时工作的 Agent 上限变成 4 个"
      suggestion={{ kind: "config_edit", edit: { field: "maxConcurrentAgents", value: 4 } }} />);
    expect(html).toContain("全局智能体并发");
    expect(html).toContain("建议值 · 4");
    expect(html).toContain("尚未应用");
    expect(html).toContain("核对建议配置");
    expect(html).not.toContain("<textarea");
    expect(html).not.toContain("本人批准并应用这一项");
  });
});
