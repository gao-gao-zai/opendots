// SPDX-License-Identifier: GPL-3.0-or-later
// 关口（runtime/gate.ts）：阶段和挡住第 6 步的原因怎么算出关口。
import { describe, expect, it } from "vitest";
import { GateController } from "./gate.ts";

describe("GateController", () => {
  it("starting 没挡着的是 maintenance；挡着的按 confirm_move、locked 的先后显示", () => {
    const g = new GateController();
    expect(g.phase()).toBe("starting");
    expect(g.gate()).toBe("maintenance");
    g.hold("locked");
    expect(g.gate()).toBe("locked");
    g.hold("confirm_move");
    expect(g.gate()).toBe("confirm_move");
    g.release("confirm_move");
    expect(g.gate()).toBe("locked");
    expect(g.isHeld()).toBe(true);
    expect(g.isHeld("confirm_move")).toBe(false);
    g.release("locked");
    expect(g.gate()).toBe("maintenance");
  });

  it("还有挡着的不能打开；打开以后 quiesce 回到 maintenance，不再打开", () => {
    const g = new GateController();
    g.hold("locked");
    expect(() => g.open()).toThrow();
    g.release("locked");
    g.open();
    expect(g.gate()).toBe("open");
    expect(() => g.open()).toThrow();
    g.quiesce();
    expect(g.gate()).toBe("maintenance");
    expect(() => g.open()).toThrow();
    g.stopped();
    g.quiesce();
    expect(g.phase()).toBe("stopped");
  });

  it("quiesced 以后挡着的原因不再显示（关口一律 maintenance）", () => {
    const g = new GateController();
    g.hold("locked");
    g.quiesce();
    expect(g.gate()).toBe("maintenance");
  });

  it("关口变了才通知；监听器抛错不影响别的", () => {
    const g = new GateController();
    const seen: string[] = [];
    g.subscribe(() => {
      throw new Error("坏的监听器");
    });
    const off = g.subscribe((x) => seen.push(x));
    g.hold("locked");
    g.hold("locked");
    g.release("locked");
    g.open();
    off();
    g.quiesce();
    expect(seen).toEqual(["locked", "maintenance", "open"]);
  });
});
