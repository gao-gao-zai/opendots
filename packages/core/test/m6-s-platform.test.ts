// SPDX-License-Identifier: GPL-3.0-or-later
// 里程碑 6 S 块（m6-spec 4.7）：全局暂停的骨架。只有你能发 platform.pause、platform.resume；暂停标记在读模型
// （内存读模型和草稿）里按 platform.paused、platform.resumed 记，继续以后是 null，不会退回原来的值。决策函数本身由 C 块实现。
import { describe, expect, it } from "vitest";
import type { EventBody } from "@opendots/contracts";
import { DOT_COMMANDS, USER_ONLY_COMMANDS } from "../src/decide.ts";
import { Draft } from "../src/draft.ts";
import { MemoryState, projectionOf } from "../src/memory.ts";
import { CoreSim } from "../src/testing.ts";

const SINCE = "2026-11-20T00:00:00.000Z";
const paused: EventBody = { type: "platform.paused", payload: { since: SINCE, by: "tray" } };
const resumed: EventBody = { type: "platform.resumed", payload: { at: "2026-11-20T01:00:00.000Z", by: "web" } };

describe("platform.pause、platform.resume 的权限（m6-spec 4.7）", () => {
  it("只许你发：在 USER_ONLY_COMMANDS 里，不在 DOT_COMMANDS 里", () => {
    for (const t of ["platform.pause", "platform.resume"] as const) {
      expect(USER_ONLY_COMMANDS.has(t), t).toBe(true);
      expect(DOT_COMMANDS.has(t), t).toBe(false);
    }
  });

  it("别的身份提交一律 forbidden；你提交的交给处理函数", () => {
    const s = new CoreSim();
    for (const type of ["platform.pause", "platform.resume"] as const) {
      for (const actor of ["runtime", "watchdog", "timer", "executor"] as const) {
        expect(s.try(actor, { type, payload: {} }), `${type} ${actor}`).toMatchObject({ ok: false, code: "forbidden" });
      }
      expect(s.try("user", { type, payload: {} }), type).not.toMatchObject({ code: "forbidden" });
    }
  });
});

describe("暂停标记的读模型（platform_state 的 paused 行）", () => {
  it("投影：paused 写快照，resumed 写 null", () => {
    expect(projectionOf(paused)).toEqual({ kind: "platform_state", key: "paused", value: { since: SINCE, by: "tray" } });
    expect(projectionOf(resumed)).toEqual({ kind: "platform_state", key: "paused", value: null });
  });

  it("内存读模型：没记过是 null，暂停后是 {since, by}，继续以后又是 null", () => {
    const m = new MemoryState();
    expect(m.platformState("paused")).toBeNull();
    m.applyEvent(paused, "cmd_1");
    expect(m.platformState("paused")).toEqual({ since: SINCE, by: "tray" });
    m.applyEvent(resumed, "cmd_2");
    expect(m.platformState("paused")).toBeNull();
  });

  it("草稿里继续了的，读到 null，不退回读模型里原来的暂停", () => {
    const m = new MemoryState();
    m.applyEvent(paused, "cmd_1");
    const d = new Draft(m, { now: SINCE, newId: () => "x" });
    expect(d.platformState("paused")).toEqual({ since: SINCE, by: "tray" });
    d.emit(resumed);
    expect(d.platformState("paused")).toBeNull();
    d.emit(paused);
    expect(d.platformState("paused")).toEqual({ since: SINCE, by: "tray" });
    // 别的键照旧读读模型
    expect(d.platformState("vault")).toBeNull();
  });
});
