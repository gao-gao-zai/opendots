// SPDX-License-Identifier: GPL-3.0-or-later
// 流式输出的脱敏（第 15 节第 17 条）：完整的值换掉；切在两个片段之间的值也认；只在尾巴像某个值的开头时才留，
// 最多留那个值的长度减一；条目结束、进程退出时放出来；不同条目、不同 Agent 互不影响。
import { describe, expect, it } from "vitest";
import { MemoryOutputFeed } from "../runtime/basics.ts";
import type { OutputChunk } from "../types.ts";
import { heldTailStart, RedactingOutputFeed } from "./output-redact.ts";
import { createRedactor } from "./redact.ts";

const TOKEN = "odp_tok_ABCDEFGHIJKLMNOPQRSTUVWXYZ0123";
const KEY = "sk-live-9876543210";

function setup(values: string[] = [TOKEN, KEY]) {
  const inner = new MemoryOutputFeed();
  const got: OutputChunk[] = [];
  inner.subscribeOutput((c) => got.push(c));
  const redactor = createRedactor(values.map((value, i) => ({ name: `s${i}`, value })));
  const feed = new RedactingOutputFeed({ inner, redactText: (t) => redactor.text(t), secretValues: () => values });
  const send = (chunk: string, itemId = "itm_1", agentId = "ag_1") => feed.publishOutput({ agentId, itemId, chunk, stream: "command_output" });
  const text = (itemId = "itm_1") => got.filter((c) => c.itemId === itemId).map((c) => c.chunk).join("");
  return { feed, got, send, text };
}

describe("流式输出的脱敏", () => {
  it("整个值在一个片段里：换成占位符，不留尾巴", () => {
    const t = setup();
    t.send(`ANTHROPIC_API_KEY=${TOKEN}\n`);
    expect(t.got).toEqual([{ agentId: "ag_1", itemId: "itm_1", chunk: "ANTHROPIC_API_KEY=‹secret:s0›\n", stream: "command_output" }]);
  });

  it("值切在两个片段之间（几种切法）：推出去的文字拼起来也没有原文", () => {
    for (let cut = 1; cut < TOKEN.length; cut += 5) {
      const t = setup();
      t.send(`x=${TOKEN.slice(0, cut)}`);
      t.send(`${TOKEN.slice(cut)} y`);
      expect(t.text()).toBe("x=‹secret:s0› y");
      // 推出去的每一段都不含值的开头一大截
      for (const c of t.got) expect(c.chunk.includes(TOKEN.slice(0, Math.max(cut, 4)))).toBe(false);
    }
  });

  it("值切成三段也认", () => {
    const t = setup();
    t.send(`a ${KEY.slice(0, 3)}`);
    t.send(KEY.slice(3, 9));
    t.send(`${KEY.slice(9)} b`);
    expect(t.text()).toBe("a ‹secret:s1› b");
  });

  it("尾巴不像任何值的开头时一个字都不留", () => {
    const t = setup();
    t.send("hello world\n");
    expect(t.got.map((c) => c.chunk)).toEqual(["hello world\n"]);
  });

  it("留着的尾巴在条目结束、进程退出时放出来；不同条目互不影响", () => {
    const t = setup();
    t.send("tail sk-li");
    t.send("other odp_", "itm_2");
    expect(t.text()).toBe("tail ");
    expect(t.text("itm_2")).toBe("other ");
    t.feed.endItem("ag_1", "itm_1");
    expect(t.text()).toBe("tail sk-li");
    expect(t.text("itm_2")).toBe("other ");
    t.feed.endAgent("ag_1");
    expect(t.text("itm_2")).toBe("other odp_");
    // 放完就没有了：再结束一次不重复推
    t.feed.endAgent("ag_1");
    expect(t.got).toHaveLength(4);
  });

  it("留的最多是那个值的长度减一", () => {
    expect(heldTailStart(`ab${KEY.slice(0, -1)}`, [KEY])).toBe(2);
    expect(heldTailStart(`ab${KEY}`, [KEY])).toBe(2 + KEY.length);
    expect(heldTailStart("abc", ["abc"])).toBe(3);
    // 太短的值（少于 4 个字）不脱敏，也不为它留尾巴
    expect(heldTailStart("xab", ["abc"])).toBe(3);
  });
});
