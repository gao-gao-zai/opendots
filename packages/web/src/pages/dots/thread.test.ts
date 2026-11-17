// SPDX-License-Identifier: GPL-3.0-or-later
// 对话里折起来的行怎么收拾（tidyFolds）和时间范围怎么写（rangeText）。
import { describe, expect, it } from "vitest";
import { tidyFolds } from "./thread.ts";
import type { ThreadBlock, ThreadEvent, ToolCallBlock } from "./thread.ts";
import { rangeText } from "./Thread.tsx";

/** 本地时间 2026-11-18 的某个时刻，转成 ISO。 */
const at = (h: number, m: number, day = 18) => new Date(2026, 10, day, h, m).toISOString();
const NOW = new Date(2026, 10, 18, 12, 0);

const thinking = (key: string, t: string): ThreadEvent => ({ kind: "thinking", key, at: t, excluded: false, text: "想一想", redacted: false });
/** 还没返回结果的工具调用：不算"安静"，照常占一行。 */
const openCall = (key: string, t: string): ThreadEvent => ({ kind: "call", key, at: t, excluded: false, call: {} as ToolCallBlock, result: undefined });
const events = (key: string, evs: ThreadEvent[]): ThreadBlock => ({ type: "events", key, events: evs });
const reply = (key: string, t: string): ThreadBlock => ({ type: "dot", key, at: t, excluded: false, text: "好的", dispatch: [], model: null, ops: [] });
const day = (key: string, t: string): ThreadBlock => ({ type: "day", key, at: t });

describe("tidyFolds", () => {
  it("紧挨在回复前面、只有思考的一组挂到回复上，不再单占一行", () => {
    const out = tidyFolds([events("e1", [thinking("t1", at(9, 14))]), reply("d1", at(9, 15))]);
    expect(out.map((b) => b.type)).toEqual(["dot"]);
    const d = out[0] as Extract<ThreadBlock, { type: "dot" }>;
    expect(d.ops.map((e) => e.key)).toEqual(["t1"]);
  });

  it("两条你的消息之间的几组并成一行，放在第一组的位置；回复的位置不动", () => {
    const out = tidyFolds([
      events("e1", [openCall("c1", at(9, 14))]),
      reply("d1", at(9, 20)),
      events("e2", [openCall("c2", at(9, 31))]),
    ]);
    expect(out.map((b) => b.type)).toEqual(["events", "dot"]);
    const row = out[0] as Extract<ThreadBlock, { type: "events" }>;
    expect(row.events.map((e) => e.key)).toEqual(["c1", "c2"]);
  });

  it("隔着日期分隔的不并", () => {
    const out = tidyFolds([events("e1", [openCall("c1", at(23, 50, 17))]), day("day", at(0, 10)), events("e2", [openCall("c2", at(0, 10))])]);
    expect(out.map((b) => b.type)).toEqual(["events", "day", "events"]);
  });
});

describe("rangeText", () => {
  it("同一天：开头写日期，结尾只写钟点", () => {
    expect(rangeText(at(9, 14), at(9, 31), NOW)).toBe("今天 09:14 – 09:31");
  });
  it("同一分钟只写一个", () => {
    expect(rangeText(at(9, 14), at(9, 14), NOW)).toBe("今天 09:14");
  });
  it("跨天两头都写日期", () => {
    expect(rangeText(at(23, 50, 17), at(0, 10), NOW)).toBe("11月17日 23:50 – 今天 00:10");
  });
});
