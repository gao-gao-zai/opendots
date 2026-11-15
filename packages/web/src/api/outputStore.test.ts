// SPDX-License-Identifier: GPL-3.0-or-later
import { describe, expect, it } from "vitest";
import { OutputStore } from "./outputStore.ts";

const frame = (itemId: string, chunk: string) => ({ agentId: "ag_1", itemId, chunk, stream: "command_output" });

describe("OutputStore", () => {
  it("按条目累积输出并通知订阅者", () => {
    const store = new OutputStore();
    let calls = 0;
    const unsub = store.subscribe("itm_1", () => calls++);
    store.append(frame("itm_1", "a"));
    store.append(frame("itm_1", "b"));
    store.append(frame("itm_2", "x"));
    expect(store.get("itm_1")).toBe("ab");
    expect(calls).toBe(2);
    unsub();
    store.append(frame("itm_1", "c"));
    expect(calls).toBe(2);
  });

  it("每条只留最后一段，条目数有上限", () => {
    const store = new OutputStore({ maxChars: 5, maxItems: 2 });
    store.append(frame("itm_1", "123456789"));
    expect(store.get("itm_1")).toBe("56789");
    store.append(frame("itm_2", "b"));
    store.append(frame("itm_1", "0")); // itm_1 变成最近更新的
    store.append(frame("itm_3", "c")); // 淘汰最久没更新的 itm_2
    expect(store.get("itm_2")).toBe("");
    expect(store.get("itm_1")).toBe("67890");
    expect(store.get("itm_3")).toBe("c");
  });
});
