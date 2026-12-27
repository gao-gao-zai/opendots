// SPDX-License-Identifier: GPL-3.0-or-later
import { expect, it, vi } from "vitest";
import { Dialogues } from "./private-dialogue.ts";

const owner = { audience: "console:one", dotId: "dot", live: () => true, redact: (s: string) => s };
const second = { ...owner, audience: "bot:topic" };
it("C49 同一版本只保留一个计费入口，过期、撤销及清除不允许迟到回答或复用交接码", () => {
  const slots = new Dialogues();
  vi.useFakeTimers();
  try {
    let live = true;
    const first = { ...owner, live: () => live };
    const pending = slots.begin(first, "new", "问题");
    expect(() => slots.begin(first, "new", "另一个问题")).toThrow();
    const v = pending.finish("回答");
    const code = slots.share(first, v);
    expect(() => slots.take({ ...second, dotId: "other" }, code)).toThrow();
    vi.advanceTimersByTime(180_001);
    expect(() => slots.take(second, code)).toThrow();
    slots.take(second, slots.share(first, v));
    const old = slots.read(second)!;
    expect(() => slots.share(second, old.version)).toThrow();
    const active = slots.begin(second, old.version, "重复");
    live = false;
    expect(active.valid()).toBe(false);
    expect(() => active.finish("迟到")).toThrow();
    expect(slots.read(second)).toBeUndefined();
    live = true;
    const late = slots.begin(second, "new", "临时");
    slots.invalidate();
    expect(() => late.finish("晚到")).toThrow();
    expect(slots.read(second)).toBeUndefined();
  } finally { slots.invalidate(); vi.useRealTimers(); }
});

it("C49 只保留最新三轮，不滚动延长首次授权，不接受旧版本", () => {
  const slots = new Dialogues();
  vi.useFakeTimers();
  try {
    let version = "new";
    for (let i = 0; i < 5; i++) {
      const next = slots.begin(owner, version, "问题" + i);
      expect(next.history.map(h => h.answer)).toEqual(Array.from({ length: i }, (_, j) => "回答" + j).slice(-3));
      const previous = version;
      version = next.finish("回答" + i);
      expect(() => slots.begin(owner, previous, "重放")).toThrow();
      vi.advanceTimersByTime(150_000);
    }
    expect(slots.read(owner)?.turns).toBe(3);
    vi.advanceTimersByTime(150_000);
    expect(slots.read(owner)).toBeUndefined();
  } finally { slots.invalidate(); vi.useRealTimers(); }
});
