// SPDX-License-Identifier: GPL-3.0-or-later
import { describe, expect, it } from "vitest";
import type { DotMessage } from "@opendots/contracts";
import { buildTranscript, textOf, toViewMessage } from "./piMessage.ts";

function msg(ordinal: number, message: unknown, over: Partial<DotMessage> = {}): DotMessage {
  const role = (message as { role?: string } | null)?.role ?? "user";
  return {
    dotId: "dot_1",
    sessionId: "dss_1",
    ordinal,
    messageId: `dmsg_${ordinal}`,
    role,
    excluded: false,
    createdAt: "2026-11-15T10:00:00Z",
    message,
    board: null,
    ...over,
  };
}

describe("toViewMessage", () => {
  it("字符串内容的 user 消息", () => {
    const v = toViewMessage(msg(0, { role: "user", content: "你好", timestamp: 1 }));
    expect(v.role).toBe("user");
    expect(v.blocks).toEqual([{ type: "text", text: "你好" }]);
    expect(textOf(v)).toBe("你好");
  });

  it("assistant 的文字、思考、工具调用和错误", () => {
    const v = toViewMessage(
      msg(1, {
        role: "assistant",
        content: [
          { type: "thinking", thinking: "想一想" },
          { type: "text", text: "我来派一个 Agent" },
          { type: "toolCall", id: "call_1", name: "agent_spawn", arguments: { title: "读代码" } },
          { type: "weird", x: 1 },
        ],
        stopReason: "error",
        errorMessage: "overloaded",
        model: "claude-x",
      }),
    );
    expect(v.blocks.map((b) => b.type)).toEqual(["thinking", "text", "toolCall", "unknown"]);
    expect(v.blocks[2]).toEqual({ type: "toolCall", id: "call_1", name: "agent_spawn", args: { title: "读代码" }, argsError: null });
    expect(v.stopReason).toBe("error");
    expect(v.errorMessage).toBe("overloaded");
    expect(v.model).toBe("claude-x");
  });

  it("消息不是对象时不报错", () => {
    const v = toViewMessage(msg(2, null as unknown, { role: "user" }));
    expect(v.role).toBe("user");
    expect(v.blocks).toEqual([]);
  });
});

describe("buildTranscript", () => {
  it("把工具结果挂到对应的工具调用下面", () => {
    const entries = buildTranscript([
      msg(2, { role: "toolResult", toolCallId: "call_1", toolName: "agent_spawn", content: [{ type: "text", text: "{\"agentId\":\"ag_1\"}" }], isError: false }),
      msg(0, { role: "user", content: "开始" }),
      msg(1, {
        role: "assistant",
        content: [
          { type: "toolCall", id: "call_1", name: "agent_spawn", arguments: {} },
          { type: "toolCall", id: "call_2", name: "agent_list", arguments: {} },
        ],
      }),
      msg(3, { role: "toolResult", toolCallId: "call_2", toolName: "agent_list", content: [{ type: "text", text: "出错" }], isError: true }),
      msg(4, { role: "toolResult", toolCallId: "call_9", toolName: "x", content: [] }),
    ]);
    expect(entries.map((e) => e.message.ordinal)).toEqual([0, 1, 4]);
    const assistant = entries[1]!;
    expect(Object.keys(assistant.results).sort()).toEqual(["call_1", "call_2"]);
    expect(assistant.results.call_2!.isError).toBe(true);
    expect(entries[2]!.message.role).toBe("toolResult");
  });
});
