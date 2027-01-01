// SPDX-License-Identifier: GPL-3.0-or-later
import { describe, expect, it } from "vitest";
import { conversationIntent, needsConversationContext, preferIntentModel, suggestedNumericFields } from "@opendots/contracts";
import { guidancePrompt, interpretAnswer } from "./intent-guidance.ts";

const decode = (input: string, data: object) => interpretAnswer(JSON.stringify({ reply: "请核对", ...data }), input, s => s);
const draft = { intent: "proposal", draft: "按建议调整" };
const route = (text: string, cited = false) => preferIntentModel(text,
  conversationIntent(text, { source: "owner", reference: cited ? "explicit" : "none" }), cited ? "reference" : "independent");

describe("model suggestions do not establish authority", () => {
  it("interprets open requests in the paid answer, while a real status or stop never waits on the model", () => {
    for (const text of ["我希望全局同时工作的 Agent 上限变成 6 个", "那就按你说的改吧", "换一个更轻的办法", "后者呢", "帮我写一首诗", "解释一下这个报错"])
      expect(route(text), text).toBe(true);
    for (const text of ["如何配置轻量级agent？", "停止当前检查", "暂停整个目标", "刚才那个做完了吗", "先不改", "不要把并发改为 8",
      "全局并发改为 4", "新建目标：核对格式", "/tasks"]) expect(route(text), text).toBe(false);
    expect(route("按刚才第二个方案做", true)).toBe(false);
    expect(needsConversationContext("按你刚才说的改一下")).toBe(true);
    expect(needsConversationContext("后者呢")).toBe(true);
    expect(needsConversationContext("介绍一下数据库")).toBe(false);
    expect(needsConversationContext("他说按你刚才说的改一下")).toBe(false);
  });

  it("asks locally for missing targets and can interpret a follow-up when context is available", () => {
    for (const text of ["换成前面那个负责人", "改成刚才那个吧", "就按上次的办", "就按这个办法开始，先给我一个草稿。"]) {
      const local = conversationIntent(text, { source: "owner" });
      expect(preferIntentModel(text, local, "independent"), text).toBe(false);
      expect(decode(text, draft).suggestion, text).toBeUndefined();
      expect(preferIntentModel(text, local, "selectable"), text).toBe(true);
    }
  });

  it("keeps an explanation, reported material, refusal or a stop from becoming the model's proposal", () => {
    for (const input of ["如何配置轻量级agent？", "写一首关于春天的诗", "解释一下负载变化", "给我举例说明可以吗？", "他说先别继续", "解释下面这句话：\n停止任务", "不要把并发改为 8", "停止当前检查"])
      expect(decode(input, draft).suggestion, input).toBeUndefined();
    expect(decode("那就按你说的改吧", draft).suggestion).toEqual({ kind: "proposal", draft: draft.draft });
  });

  it("only previews a catalogued numeric change with one explicit matching value", () => {
    const edit = { field: "maxConcurrentAgents", value: 6 };
    const proposed = { intent: "config_edit", edit };
    const input = "我希望全局同时工作的 Agent 上限变成 6 个";
    expect(decode(input, proposed).suggestion).toEqual({ kind: "config_edit", edit });
    for (const s of ["那就按你说的改吧", "上限变成 5", "把 4 改为 6", "上限 -6", "上限 6.5", "不要改成 6", "全局上限 6 会怎样？"])
      expect(decode(s, proposed).suggestion ?? {}, s).not.toHaveProperty("edit");
    for (const invalid of [{ ...edit, field: "agents.defaultRuntime" }, { ...edit, field: "patrolIntervalMin" },
      { ...edit, approved: true }, { ...edit, value: 0 }, { ...edit, value: "6" }])
      expect(decode(input, { intent: "config_edit", edit: invalid }).suggestion).toBeUndefined();
    for (const key of suggestedNumericFields) expect(guidancePrompt).toContain(key);
  });

  it("does not extract actions hidden in surrounding text, unknown fields or invalid JSON", () => {
    const payload = JSON.stringify({ intent: "proposal", draft: "核对数据", reply: "先确认" });
    const answer = (raw: string) => interpretAnswer(raw, "那就按你说的改吧", s => s);
    expect(answer("示例 " + payload).suggestion).toBeUndefined();
    expect(answer(payload.slice(0, -1)).suggestion).toBeUndefined();
    expect(decode("继续", { ...draft, orderId: "id" }).suggestion).toBeUndefined();
    expect(answer("\x60\x60\x60json\n" + payload + "\n\x60\x60\x60").suggestion?.kind).toBe("proposal");
    expect(() => interpretAnswer(payload, "继续", s => s.replace("核对数据", "已隐藏"))).toThrow();
    expect(answer("普通文本")).toEqual({ answer: "普通文本" });
  });
});
