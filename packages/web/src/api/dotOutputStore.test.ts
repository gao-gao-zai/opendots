// SPDX-License-Identifier: GPL-3.0-or-later
import { describe, expect, it } from "vitest";
import type { DotOutputFrame } from "@opendots/contracts";
import { DotOutputStore } from "./dotOutputStore.ts";

const frame = (over: Partial<DotOutputFrame> = {}): DotOutputFrame => ({
  dotId: "dot_1", sessionId: "dss_1", streamId: "stream_1", text: "你", status: "streaming", ordinal: null, ...over,
});

describe("DotOutputStore", () => {
  it("100 次会话订阅释放后无监听器，临时快照持有量有界，清空重连快照释放所有会话", () => {
    const store = new DotOutputStore({ maxChars: 64, maxStreams: 8 });
    let calls = 0;
    for (let i = 0; i < 100; i++) {
      const sessionId = `session_${i}`;
      const off = store.subscribe("dot_1", sessionId, () => calls++);
      store.apply({ type: "update", item: frame({ sessionId, text: "长".repeat(100) }) });
      expect(store.diagnostics().listeners).toBe(1);
      off();
      off();
      const before = calls;
      store.apply({ type: "update", item: frame({ sessionId, text: "离开后的新帧" }) });
      expect(calls).toBe(before);
      expect(store.diagnostics().subscribedSessions).toBe(0);
      expect(store.diagnostics().streams).toBeLessThanOrEqual(8);
      expect(store.diagnostics().sessions).toBeLessThanOrEqual(8);
      expect(store.diagnostics().chars).toBeLessThanOrEqual(8 * 64);
    }
    store.apply({ type: "snapshot", items: [] });
    expect(store.diagnostics()).toEqual({ streams: 0, sessions: 0, subscribedSessions: 0, listeners: 0, chars: 0 });
  });
  it("完整文字替换而非拼接，重复快照不重复通知，按 Dot 和会话隔离", () => {
    const store = new DotOutputStore();
    let calls = 0;
    const off = store.subscribe("dot_1", "dss_1", () => calls++);
    store.apply({ type: "update", item: frame() });
    store.apply({ type: "update", item: frame({ text: "你好" }) });
    const current = store.get("dot_1", "dss_1");
    store.apply({ type: "update", item: frame({ text: "你好" }) });
    store.apply({ type: "update", item: frame({ sessionId: "dss_2", text: "另一个会话" }) });
    store.apply({ type: "update", item: frame({ dotId: "dot_2", text: "另一个 Dot" }) });
    expect(store.get("dot_1", "dss_1")).toBe(current);
    expect(current.map((item) => item.text)).toEqual(["你好"]);
    expect(calls).toBe(2);
    off();
    store.apply({ type: "update", item: frame({ text: "再见" }) });
    expect(calls).toBe(2);
  });

  it("重连快照全量替换，空快照清掉旧回复并通知原会话", () => {
    const store = new DotOutputStore();
    store.apply({ type: "update", item: frame({ text: "断线前" }) });
    let calls = 0;
    store.subscribe("dot_1", "dss_1", () => calls++);
    store.apply({ type: "snapshot", items: [frame({ text: "断线后完整内容" }), frame({ sessionId: "dss_2" })] });
    expect(store.get("dot_1", "dss_1").map((item) => item.text)).toEqual(["断线后完整内容"]);
    store.apply({ type: "snapshot", items: [frame({ sessionId: "dss_2" })] });
    expect(store.get("dot_1", "dss_1")).toEqual([]);
    expect(calls).toBe(2);
    store.apply({ type: "snapshot", items: [] });
    expect(store.get("dot_1", "dss_2")).toEqual([]);
  });

  it("完成保留正文和 ordinal 等正式消息，discarded 删除临时内容", () => {
    const store = new DotOutputStore();
    store.apply({ type: "update", item: frame() });
    store.apply({ type: "update", item: frame({ status: "complete", ordinal: 7, text: "你好" }) });
    expect(store.get("dot_1", "dss_1")).toEqual([frame({ status: "complete", ordinal: 7, text: "你好" })]);
    store.apply({ type: "update", item: frame({ status: "discarded" }) });
    expect(store.get("dot_1", "dss_1")).toEqual([]);
  });

  it("限制文字和 stream 数量，回复更新不改变显示顺序，淘汰通知受影响的会话", () => {
    const store = new DotOutputStore({ maxChars: 5, maxStreams: 2 });
    store.apply({ type: "snapshot", items: [frame(), frame({ streamId: "stream_2" })] });
    store.apply({ type: "update", item: frame({ text: "123456789" }) });
    expect(store.get("dot_1", "dss_1").map((item) => [item.streamId, item.text])).toEqual([["stream_1", "56789"], ["stream_2", "你"]]);
    let calls = 0;
    store.subscribe("dot_1", "dss_1", () => calls++);
    store.apply({ type: "update", item: frame({ sessionId: "dss_2" }) });
    expect(store.get("dot_1", "dss_1").map((item) => item.streamId)).toEqual(["stream_2"]);
    expect(calls).toBe(1);
  });
});
