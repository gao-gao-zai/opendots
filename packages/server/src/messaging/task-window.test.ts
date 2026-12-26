// SPDX-License-Identifier: GPL-3.0-or-later
import { expect, it, vi } from "vitest";
import { managedBinding } from "@opendots/core";
import { listFixture } from "../store/list-testing.ts";
import { TABLES } from "../store/tables.ts";
import { shortCode } from "../console/order-summary.ts";

it("S10 large list builds only the page, maintains tie order and rejects stale continuations", async () => {
  const f = listFixture({ orders: 1600, bodyBytes: 40 });
  const allow = Array.from({ length: 8 }, (_, i) => "dot_" + i);
  const bot = f.bot(allow);
  const expected = f.store.find("workOrders", { "managed.revision": { gte: 1 } }, { orderBy: "updatedAt", desc: true });
  const parse = vi.spyOn(TABLES.workOrders, "fromRow");
  try {
    let result = await bot.run("/tasks");
    expect(parse.mock.calls.length).toBeLessThanOrEqual(32);
    for (let i = 0; i < 9; i++) {
      const { card } = result.output;
      expect(card.buttons.slice(0, 4).map(b => b.label)).toEqual(expected.slice(4 * i, 4 * i + 4).map(w => shortCode(w.id) + " · " + w.title));
      result = await bot.run("", { ref: card.buttons.at(-1)!.ref, replyTo: result.message });
    }
    const last = expected.at(-1)!;
    const searched = await bot.run("/tasks " + shortCode(last.id).toLowerCase());
    expect(searched.output.card.buttons[0]!.label).toContain(last.title);
    expect((await bot.run("/tasks 不匹配")).output.card.buttons).toHaveLength(0);
    f.projector.upsert("workOrders", last);
    expect(result.output.visible()).toBe(true);
    f.projector.upsert("workOrders", { ...last, description: "invisible change" });
    expect(result.output.visible()).toBe(false);
    expect((await bot.run("", { ref: result.output.card.buttons.at(-1)!.ref, replyTo: result.message })).output.card.title).toContain("失效");
    const refreshed = await bot.run("/tasks");
    bot.binding.allow.pop();
    expect(refreshed.output.visible()).toBe(false);
  } finally { parse.mockRestore(); f.close(); }
});

it("S10 a large filtered page hides revoked assignments, checks the chosen target and expires on scope rotation", async () => {
  const f = listFixture({ orders: 1400, bodyBytes: 8 });
  try {
    const bot = f.bot(Array.from({ length: 8 }, (_, i) => "dot_" + i));
    const first = await bot.run("/tasks 离线任务 101");
    expect(first.output.card.buttons.length).toBeGreaterThan(0);
    const picked = await bot.run("", { ref: first.output.card.buttons[0]!.ref, replyTo: first.message });
    const w = f.store.get("workOrders", picked.output.target!)!;
    expect(w.title).toContain("离线任务 101");
    const dot = f.store.get("dots", w.dotId)!;
    f.projector.upsert("dots", { ...dot, contextGeneration: (dot.contextGeneration ?? 1) + 1 });
    expect(first.output.visible()).toBe(false);
    expect(picked.output.visible()).toBe(false);
  } finally { f.close(); }
});

it("S10 private natural status, selection and correction share the bounded authorized window", async () => {
  const f = listFixture({ orders: 1400, bodyBytes: 32 });
  const parse = vi.spyOn(TABLES.workOrders, "fromRow");
  try {
    const bot = f.bot(Array.from({ length: 8 }, (_, i) => "dot_" + i));
    const page = await bot.run("有哪些任务？");
    expect(page.output.card.buttons.at(-1)?.label).toBe("下一页");
    expect(parse.mock.calls.length).toBeLessThanOrEqual(32);
    const short = page.output.card.buttons[0]!.label.slice(0, 8);
    const direct = await bot.run("/status " + short);
    expect(direct.output.target).toBeTruthy();
    expect((await bot.run(short + " 的进度")).output.target).toBe(direct.output.target);
    expect((await bot.run(short.toLowerCase() + "的验收证据")).output.target).toBe(direct.output.target);
    const amend = await bot.run("修改一下验收要求");
    expect(amend.output.card.title).toContain("选择要修改的任务");
    expect(amend.output.card.buttons.at(-1)?.label).toBe("下一页");
    expect(f.store.get("workOrders", direct.output.target!)!.managed!.revision).toBe(1);
  } finally { parse.mockRestore(); f.close(); }
});

it("S10 revoked shared evidence expires both the selected page and a later continuation in a large list", async () => {
  const f = listFixture({ orders: 1800, bodyBytes: 16 });
  try {
    const w = f.store.get("workOrders", "wo_000001")!;
    const dot = f.store.get("dots", w.dotId)!;
    const criterion = { id: "proof", title: "原始验收", status: "passed" } as const;
    const source = { ...w, managed: { ...w.managed!, criteria: [criterion] } };
    f.projector.upsert("workOrders", source);
    const b = managedBinding(f.store, dot, { workOrderId: source.id, revision: 1 })!;
    // Material scopes are unique per task. Bind the recipient separately.
    const recipient = { ...w, id: "downstream", title: "仅看下游", updatedAt: "2026-11-15T00:00:03.000Z" };
    f.projector.upsert("workOrders", recipient);
    const target = managedBinding(f.store, dot, { workOrderId: recipient.id, revision: 1 })!;
    const downstream = { ...recipient,
      managed: { ...w.managed!, dependsOn: [source.id], inputs: [{ workOrderId: source.id, revision: 1,
        criterionId: criterion.id, summary: "交付记录", scopeId: target.scopeId, generation: target.generation,
        sourceSessionId: b.sessionId, sharedAt: w.createdAt }] } };
    f.projector.upsert("workOrders", downstream);
    const bot = f.bot(Array.from({ length: 8 }, (_, i) => "dot_" + i));
    const first = await bot.run("/tasks");
    expect(first.output.card.buttons[0]!.label).toContain(downstream.title);
    const next = await bot.run("", { ref: first.output.card.buttons.at(-1)!.ref, replyTo: first.message });
    expect(next.output.visible()).toBe(true);
    f.projector.upsert("workOrders", { ...source, managed: { ...source.managed,
      criteria: [{ ...criterion, evidenceClearedAt: w.createdAt }] } });
    expect(first.output.visible()).toBe(false);
    expect(next.output.visible()).toBe(false);
    expect((await bot.run("", { ref: next.output.card.buttons.at(-1)!.ref, replyTo: next.message })).output.card.title).toContain("失效");
    expect((await bot.run("/tasks 仅看下游")).output.card.buttons).toHaveLength(0);
  } finally { f.close(); }
});
