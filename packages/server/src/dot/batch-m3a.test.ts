// SPDX-License-Identifier: GPL-3.0-or-later
// 里程碑 3 A 块：memory_changed 算平台通知，只有它（和 platform_notice）的一批可以用 system 角色（m3-spec 6.3）。
import { expect, test } from "vitest";
import type { Model } from "@earendil-works/pi-ai";
import type { Delivery } from "@opendots/contracts";
import { batchIsPlatformOnly } from "@opendots/core";
import { batchRole } from "./batch.ts";
import { createFaux } from "./testing/faux.ts";

function dlv(id: string, x: Partial<Delivery>): Delivery {
  return {
    id,
    dotId: "dot_1",
    sessionId: null,
    status: "held",
    kind: "memory_changed",
    source: "platform",
    attrs: { memory: "mem_1" },
    text: `正文 ${id}`,
    agentId: null,
    droppedReason: null,
    createdAt: "2026-11-17T10:00:00.000Z",
    deliveredAt: null,
    ...x,
  };
}

const model = createFaux().faux.getModel();
const withSystem = { ...model, compat: { supportsMidConvoSystemMessages: true } } as unknown as Model<any>;

test("只有 memory_changed 的一批：模型支持中途 system 消息时用 system，否则 user", () => {
  const batch = [dlv("d1", {}), dlv("d2", { attrs: { memory: "mem_2" } })];
  expect(batchIsPlatformOnly(batch)).toBe(true);
  expect(batchRole(batch, withSystem)).toBe("system");
  expect(batchRole(batch, model)).toBe("user");
});

test("memory_changed 和 platform_notice 混在一起也算；夹了别的（包括 source 不是 platform 的、档案全文）就是 user", () => {
  const notice = dlv("d0", { kind: "platform_notice", attrs: {} });
  expect(batchRole([notice, dlv("d1", {})], withSystem)).toBe("system");
  expect(batchRole([dlv("d1", {}), dlv("d2", { kind: "user_message", source: "user", attrs: {} })], withSystem)).toBe("user");
  expect(batchRole([dlv("d1", { source: "dot" })], withSystem)).toBe("user");
  expect(batchRole([notice, dlv("d3", { kind: "user_profile", source: "user", attrs: { profile_rev: "1" } })], withSystem)).toBe("user");
  expect(batchIsPlatformOnly([])).toBe(false);
});
