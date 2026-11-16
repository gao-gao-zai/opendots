// SPDX-License-Identifier: GPL-3.0-or-later
// 上下文估算（m3-spec 7.1、10.3）：没有读数时含系统提示词和工具集。
// estimateContextTokens 只吃消息：pi-ai 1.5.2 把系统提示词和工具声明放在消息开头那条 system 消息里
// （createInitialSystemMessage，Agent 建状态时放进去），所以整段估算就含了它们。下面也钉住这个依赖：
// pi 改了这一点，压缩后新会话第一次请求前的硬上限检查会少算一两万 token。
import { describe, expect, test } from "vitest";
import { Agent, type StreamFn } from "@earendil-works/pi-agent-core";
import {
  createAssistantMessageEventStream,
  createInitialSystemMessage,
  fauxAssistantMessage,
  type Message,
  type Tool,
  type TranscriptContext,
} from "@earendil-works/pi-ai";
import { estimateContextTokens, estimateTextTokens } from "./stream.ts";
import { createFaux } from "./testing/faux.ts";

const PROMPT = `# 你的角色\n${"你是测试用的 Dot，负责很多事情。".repeat(200)}`;
const TOOLS = [
  {
    name: "memory_view",
    description: "读一条记忆的全文。".repeat(20),
    parameters: { type: "object", properties: { memoryId: { type: "string", description: "记忆编号" } }, required: ["memoryId"] },
  },
  { name: "agent_list", description: "列出 Agent。".repeat(20), parameters: { type: "object", properties: { status: { type: "string" } } } },
] as unknown as Tool[];

describe("estimateContextTokens（m3-spec 10.3）", () => {
  test("没有读数时整段估算，含系统提示词和工具集", () => {
    const system = createInitialSystemMessage(PROMPT, TOOLS)!;
    const user: Message = { role: "user", content: [{ type: "text", text: "你好" }], timestamp: 1 };
    const floor = estimateTextTokens(PROMPT) + estimateTextTokens(JSON.stringify(TOOLS));
    expect(estimateContextTokens([system, user])).toBeGreaterThanOrEqual(floor);
    expect(estimateContextTokens([system, user])).toBeGreaterThan(estimateContextTokens([user]) + floor - 1);
  });

  test("有读数时从读数接着算，不再加系统提示词", () => {
    const system = createInitialSystemMessage(PROMPT, TOOLS)!;
    const reply = fauxAssistantMessage("好的");
    reply.usage = { input: 5000, output: 10, cacheRead: 0, cacheWrite: 0, totalTokens: 5010, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } };
    const user: Message = { role: "user", content: [{ type: "text", text: "下一条" }], timestamp: 2 };
    const est = estimateContextTokens([system, { role: "user", content: [{ type: "text", text: "你好" }], timestamp: 1 }, reply, user]);
    expect(est).toBe(5010 + estimateTextTokens(JSON.stringify(user)));
  });

  test("pi Agent 发请求时，上下文的消息开头是带系统提示词和工具声明的 system 消息（估算依赖这一点）", async () => {
    const { faux, streamSimple } = createFaux();
    faux.setResponses([fauxAssistantMessage("好的")]);
    let seen: TranscriptContext | null = null;
    const streamFn: StreamFn = (model, context, options) => {
      seen = context;
      return streamSimple(model, context, options) ?? createAssistantMessageEventStream();
    };
    const tools = TOOLS.map((t) => ({ ...t, label: t.name, execute: async () => ({ content: [{ type: "text" as const, text: "" }], details: {} }) }));
    const agent = new Agent({ initialState: { systemPrompt: PROMPT, model: faux.getModel(), tools }, streamFn });
    await agent.prompt({ role: "user", content: [{ type: "text", text: "你好" }], timestamp: 1 });
    const ctx = seen as TranscriptContext | null;
    expect(ctx).not.toBeNull();
    const first = ctx!.messages[0] as { role: string; content: unknown; toolsAdded?: { name: string }[] };
    expect(first.role).toBe("system");
    expect(first.content).toBe(PROMPT);
    expect(first.toolsAdded?.map((t) => t.name)).toEqual(TOOLS.map((t) => t.name));
    const floor = estimateTextTokens(PROMPT) + estimateTextTokens(JSON.stringify(TOOLS));
    expect(estimateContextTokens(ctx!.messages as Message[])).toBeGreaterThanOrEqual(floor);
  });
});
