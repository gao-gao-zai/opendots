// SPDX-License-Identifier: GPL-3.0-or-later
// 直接给演示模型回放消息，固定工具结果和下一张工单的相对顺序。
import { normalizeContext, type AssistantMessage, type Message, type ToolResultMessage } from "@earendil-works/pi-ai";
import { expect, it } from "vitest";
import { DotDirector, call, has, itemOf, say } from "../e2e/demo-ui/director.ts";
import { FauxDotModel, textOf } from "../src/index.ts";

const keeper = "dot_keeper";
function order(id: string, title: string): Message {
  const content = `<<od:demo:item source=dot kind=work_order work_order=${id}>>\n${title}\n<<od:demo:end>>`;
  return { role: "user", content, timestamp: 0 };
}

function results(reply: AssistantMessage): ToolResultMessage[] {
  return reply.content.filter((b) => b.type === "toolCall").map((b) => ({
    role: "toolResult", toolCallId: b.id, toolName: b.name,
    content: [{ type: "text", text: "{}" }], isError: false, timestamp: 0,
  }));
}

async function begin() {
  const model = new FauxDotModel();
  const director = new DotDirector(model);
  director.direct(keeper);
  director.on(keeper, "接多币种", has("work_order", { text: "多币种" }),
    say("先拆计划。", call("work_order_update", {}), call("plan_update", {})),
    (_ctx, batch) => say("", call("workspace_request", { workOrderId: itemOf(batch, "work_order")!.attrs.work_order })),
    say("已申请。"),
  );
  const history: Message[] = [order("wo_A", "多币种")];
  async function ask(...next: Message[]) {
    history.push(...next);
    const ctx = normalizeContext({ systemPrompt: "你是 OpenDots 里的专业 Dot「仓库管家」（dot_keeper）。", messages: history });
    const reply = await (await model.streamSimple(model.model, ctx, {})).result();
    history.push(reply);
    return reply;
  }
  const tools = results(await ask());
  expect(tools).toHaveLength(2);
  return { ask, tools, director };
}

it.each([false, true])("工具结果后插入未匹配的第二单=%s，工作区始终绑定第一单", async (insert) => {
  const { ask, tools, director } = await begin();
  const reply = await ask(...tools, ...(insert ? [order("wo_B", "IndexedDB")] : []));
  expect(reply.content).toContainEqual(expect.objectContaining({ type: "toolCall", name: "workspace_request", arguments: { workOrderId: "wo_A" } }));
  expect(textOf(await ask(...results(reply)))).toBe("已申请。");
  expect(director.fired).toEqual(["接多币种"]);
});

it("插话命中另一条规则时优先执行新规则", async () => {
  const { ask, tools, director } = await begin();
  director.on(keeper, "接第二单", has("work_order", { text: "IndexedDB" }), say("先接第二单。"));
  expect(textOf(await ask(...tools, order("wo_B", "IndexedDB")))).toBe("先接第二单。");
  expect(director.fired).toEqual(["接多币种", "接第二单"]);
});

it("上一轮已回复，独立新一轮不沿用历史工具结果", async () => {
  const { ask, tools } = await begin();
  expect(textOf(await ask(...tools, say("本轮结束。"), order("wo_B", "IndexedDB")))).toBe("收到。");
});

it("另一调用的工具结果不能触发原单的下一步", async () => {
  const { ask, tools } = await begin();
  expect(textOf(await ask({ ...tools[0]!, toolCallId: "other" }, order("wo_B", "IndexedDB")))).toBe("收到。");
});

it("直接收到其他调用的结果也不续演，迟到的旧结果不能重启已结束的剧本", async () => {
  const { ask, tools } = await begin();
  expect(textOf(await ask({ ...tools[0]!, toolCallId: "other" }))).toBe("好的。");
  expect(textOf(await ask(...tools))).toBe("好的。");
});
