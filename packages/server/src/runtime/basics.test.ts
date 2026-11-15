// SPDX-License-Identifier: GPL-3.0-or-later
import { expect, it } from "vitest";
import { createIdGen } from "./basics.ts";

it("同一毫秒内的编号也按生成顺序递增", () => {
  const ids = createIdGen({ now: () => "2026-01-01T00:00:00.000Z", nowMs: () => 1_767_225_600_000 });
  const list = Array.from({ length: 5000 }, () => ids.newId("agent"));
  expect(new Set(list).size).toBe(list.length);
  expect([...list].sort()).toEqual(list);
});

it("时钟回拨时编号仍然单调", () => {
  let t = 1_767_225_600_000;
  const ids = createIdGen({ now: () => new Date(t).toISOString(), nowMs: () => t });
  const a = ids.newId("agent");
  t -= 10_000;
  const b = ids.newId("agent");
  expect(b > a).toBe(true);
});
