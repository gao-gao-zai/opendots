// SPDX-License-Identifier: GPL-3.0-or-later
// In-memory synthetic owner/device grants; no network, model or credentials.
import { randomUUID } from "node:crypto";
import { expect, it, vi } from "vitest";
import { CommandBus } from "../bus/command-bus.ts";
import { decide } from "@opendots/core";
import { openDatabase } from "../db/database.ts";
import type { VaultManager } from "../secrets/manager.ts";
import { fx } from "../store/fixtures.ts";
import { Projector } from "../store/projector.ts";
import { SqliteStore } from "../store/sqlite-store.ts";
import { dialogues } from "../managed-context/private-dialogue.ts";
import { Access, ChatWindow, Intent } from "./access.ts";

function fixture() {
  const db = openDatabase(":memory:"), store = new SqliteStore(db), projector = new Projector(db);
  const dot = fx.dot({ projectIds: [], role: "specialist", name: "离线问答负责人" });
  projector.upsert("dots", dot);
  const chat = vi.fn(async () => "合成完整回答：第一段\n第二段");
  const clock = { now: () => new Date().toISOString(), nowMs: Date.now };
  const bus = new CommandBus({ db, store, clock, decide, ids: { newId: kind => kind + "_" + randomUUID() } });
  const access = new Access({ db, store, chat, bus,
    vault: { mode: () => "passphrase" } as VaultManager,
    clock, open: () => true, redact: value => value }, "离线主控");
  const origin = "https://offline.test", target = access.info(origin).targets.find(t => t.label.includes("资料整理"))!.id;
  const join = access.join(access.issue(), "合成设备");
  const candidate = access.info(origin).candidates.find(c => c.check === join.check)!;
  access.approve({ action: "approve", id: candidate.id, check: join.check, targets: [target],
    permissions: ["talk", "control"], hours: 1, maxUsd: 1 });
  const device = access.authenticate(access.claim(join.secret)!);
  const ticket = access.snapshot(device).chatDots[0]!.ticket;
  const action = (context?: string) => Intent.parse({ op: "chat", ticket, recover: true, prompt: "普通问题", detailed: false, confirmed: true, context });
  return { access, device, ticket, chat, action, store, projector, bus, dot,
    close() { access.close(); dialogues(db).invalidate(); db.close(); } };
}

it("S4 断线后以原回执恢复整答，重复投递不产生第二次模型调用，审计无正文", async () => {
  const f = fixture();
  try {
    const id = randomUUID(), action = f.action();
    const original = await f.access.submit(f.device, id, action);
    expect(original).toMatchObject({ state: "accepted", reply: "合成完整回答：第一段\n第二段", chatTicket: f.ticket });
    expect(f.access.receipt(f.device, id, true)).toEqual(original);
    expect(await f.access.submit(f.device, id, action)).toEqual({ state: "accepted" });
    expect(f.access.receipt(f.device, id)).toEqual({ state: "accepted" });
    expect(f.chat).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(f.access.recent())).not.toMatch(/普通问题|合成完整回答/);
    await expect(f.access.submit(f.device, id, { ...action, prompt: "另一个问题" } as typeof action)).rejects.toThrow();
    expect(f.chat).toHaveBeenCalledTimes(1);
  } finally { f.close(); }
});

async function controlledOrder(f: ReturnType<typeof fixture>) {
  const created = await f.bus.submit({ actor: "user", commandId: randomUUID(), issuedAt: new Date().toISOString(),
    body: { type: "goal.create", payload: { title: "合成停止目标", items: [{ dotId: f.dot.id, title: "后台检查",
      description: "只读合成检查", criteria: ["说明依据"], scope: { kind: "materials" } }] } } });
  expect(created.status).toBe("accepted");
  return f.store.find("workOrders", {})[0]!;
}

it("S4 同版后台进度更新不阻止真实暂停，运行 Agent 进入停止流程", async () => {
  const f = fixture();
  try {
    const order = await controlledOrder(f);
    f.projector.upsert("agents", fx.agent({ id: "ag_s4_stop", dotId: f.dot.id, workOrderId: order.id, status: "running" }));
    const submit = f.bus.submitGuarded.bind(f.bus);
    vi.spyOn(f.bus, "submitGuarded").mockImplementation((command, guard) => {
      const pending = submit(command, guard);
      if (command.body.type === "work_order.control" && command.body.payload.action === "pause")
        f.projector.upsert("workOrders", { ...f.store.get("workOrders", order.id)!, progress: "新的后台进度", updatedAt: new Date().toISOString() });
      return pending;
    });
    const result = await f.access.submit(f.device, randomUUID(), Intent.parse({ op: "pause", id: order.id, revision: order.managed!.revision }));
    expect(result.state).toBe("accepted");
    expect(f.store.get("workOrders", order.id)!.managed).toMatchObject({ paused: true, revision: order.managed!.revision + 1 });
    expect(f.store.get("agents", "ag_s4_stop")).toMatchObject({ status: "stopping", archivePending: true });
    expect(f.chat).not.toHaveBeenCalled();
  } finally { f.close(); }
});

for (const change of ["revision", "terminal", "permission", "scope"] as const)
  it("S4 排队暂停仍拒绝 " + change + " 变化，不能停止其他对象或沿用旧授权", async () => {
    const f = fixture();
    try {
      const order = await controlledOrder(f), submit = f.bus.submitGuarded.bind(f.bus);
      vi.spyOn(f.bus, "submitGuarded").mockImplementation((command, guard) => {
        const pending = submit(command, guard);
        if (command.body.type === "work_order.control" && command.body.payload.action === "pause") {
          if (change === "revision") f.projector.upsert("workOrders", { ...order, managed: { ...order.managed!, revision: order.managed!.revision + 1 } });
          else if (change === "terminal") f.projector.upsert("workOrders", { ...order, status: "completed" });
          else if (change === "permission") f.device.permissions = f.device.permissions.filter(p => p !== "control");
          else f.device.targets = [];
        }
        return pending;
      });
      const result = await f.access.submit(f.device, randomUUID(), Intent.parse({ op: "pause", id: order.id, revision: order.managed!.revision }));
      expect(result.state).toBe("rejected");
      expect(f.store.get("workOrders", order.id)!.managed!.paused).toBe(false);
      expect(f.chat).not.toHaveBeenCalled();
    } finally { f.close(); }
  });

it("S4 回执整答在清除或设备能力变化后不可复活", async () => {
  const f = fixture();
  try {
    const id = randomUUID(); await f.access.submit(f.device, id, f.action());
    f.access.forgetAnswer(f.device, id);
    expect(f.access.receipt(f.device, id, true)).toEqual({ state: "accepted" });
    expect(await f.access.submit(f.device, id, f.action())).toEqual({ state: "accepted" });
    const changed = randomUUID(); await f.access.submit(f.device, changed, f.action());
    f.device.maxUsd = 2;
    expect(f.access.receipt(f.device, changed, true)).toEqual({ state: "accepted" });
    expect(f.chat).toHaveBeenCalledTimes(2);
  } finally { f.close(); }
});

it("S4 临时窗口清除后旧回执不能恢复窗口正文", async () => {
  const f = fixture();
  try {
    const id = randomUUID(), result = await f.access.submit(f.device, id, f.action("new"));
    expect(result.chatVersion).toBeDefined();
    f.access.chatWindow(f.device, ChatWindow.parse({ ticket: f.ticket, action: "clear", version: result.chatVersion, confirmed: true }));
    expect(f.access.receipt(f.device, id, true)).toEqual({ state: "accepted" });
    expect(f.chat).toHaveBeenCalledTimes(1);
  } finally { f.close(); }
});

it("S4 单次整答保留不超过十五分钟，内容清除也立即销毁回查正文", async () => {
  const f = fixture();
  try {
    vi.useFakeTimers({ toFake: ["Date"] });
    const id = randomUUID(), result = await f.access.submit(f.device, id, f.action());
    expect(result.answerExpires).toBeLessThanOrEqual(Date.now() + 15 * 60_000);
    vi.setSystemTime(Date.now() + 15 * 60_000 + 1);
    expect(f.access.receipt(f.device, id, true)).toEqual({ state: "accepted" });
    const second = randomUUID(); await f.access.submit(f.device, second, f.action());
    f.access.invalidateContent();
    expect(f.access.receipt(f.device, second, true)).toEqual({ state: "accepted" });
  } finally { vi.useRealTimers(); f.close(); }
});

it("S4 另一配对设备不能用原命令编号取得回答，撤权后原设备也不能读取", async () => {
  const f = fixture();
  try {
    const id = randomUUID(); await f.access.submit(f.device, id, f.action());
    expect(() => f.access.receipt({ ...f.device, id: randomUUID() }, id)).toThrow();
    f.access.revoke(f.device.id);
    expect(() => f.access.receipt(f.device, id, true)).toThrow();
  } finally { f.close(); }
});
