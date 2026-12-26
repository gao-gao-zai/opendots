// SPDX-License-Identifier: GPL-3.0-or-later
import { expect, it } from "vitest";
import { managedAgentProblem } from "../src/index.ts";
import { boot, setup } from "./regress/helpers.ts";

function fixture() {
  const { s, dotId, projectId, rootWs } = setup();
  const item = { dotId, title: "发布准备", description: "核对产物", criteria: ["有证据"],
    scope: { kind: "project" as const, projectId, workspaceId: rootWs } };
  const { workOrderIds: [a, b] } = s.run("user", { type: "goal.create", payload: { title: "交付", items: [item, item] } }).result as { workOrderIds: [string, string] };
  const send = (text: string, audience?: string, revision = 1) => s.try("user", { type: "dot.message.send", payload: {
    dotId, text, managed: { workOrderId: a, revision, ...(audience ? { audience } : {}) },
  } }, audience ? `cmd:${audience.split(":")[0]}:question` : undefined);
  return { s, dotId, a, b, send };
}

it("R06 old question clients cannot deliver an explicit stop/restriction to the model before pausing the exact task", () => {
  for (const text of ["先别继续", "先别继续，是否已经发出？", "先别继续，会影响其他项目吗？",
    "先别继续，其他任务已经暂停", "先别继续，“暂停其他任务”是什么意思？", "不要发布了，只打包", "先别写代码，解释一下方案", "先别写代码，解释一下 `build` 的结果",
    "只分析不写代码，是否已经发出？", "仅研究不执行，能否解释一下？", "只分析，不修改文件，是否可行？", "把发布改成只打包", "改派给电脑助手"]) {
    const { s, a, b, send } = fixture();
    s.run("user", { type: "work_order.dispatch", payload: { workOrderId: a, revision: 1, runtimeId: "rt:codex", preset: "read_only" } });
    const agent = s.get("agents", s.get("workOrders", a).managed!.agentId!);
    expect(send(text), text).toMatchObject({ ok: true, result: { workOrderId: a, paused: true, stoppedBeforeMessage: true } });
    expect(s.get("workOrders", a).managed).toMatchObject({ paused: true, revision: 2 });
    expect(s.get("workOrders", b).managed).toMatchObject({ paused: false, revision: 1 });
    expect(managedAgentProblem(s.state, agent, s.now)).toBeTruthy();
    expect(s.state.find("deliveries", { kind: "user_message" })).toHaveLength(0);
  }
});

it("an old isolated session cannot stop a different revision, and a confirmed pause does not create another revision", () => {
  const { s, a, send } = fixture();
  expect(send("先别继续", undefined, 2)).toMatchObject({ ok: false });
  expect(s.get("workOrders", a).managed!.paused).toBe(false);
  expect(send("先别继续")).toMatchObject({ ok: true });
  expect(send("先别继续", undefined, 1)).toMatchObject({ ok: false });
  expect(send("先别继续", undefined, 2)).toMatchObject({ ok: false, code: "conflict" });
  expect(s.get("workOrders", a).managed!.revision).toBe(2);
  expect(s.state.find("deliveries", { kind: "user_message" })).toHaveLength(0);
});

it("the pause receipt does not claim that a running executor has stopped", () => {
  const { s, a, send } = fixture();
  s.run("user", { type: "work_order.dispatch", payload: { workOrderId: a, revision: 1, runtimeId: "rt:codex", preset: "read_only" } });
  const id = s.get("workOrders", a).managed!.agentId!;
  boot(s, id);
  expect(send("先别继续")).toMatchObject({ ok: true });
  expect(s.get("agents", id).status).toBe("stopping");
  expect(s.get("workOrders", a).managed!.paused).toBe(true);
});

it("query-only audiences, ambiguous references and additions cannot turn a message into control authority", () => {
  for (const audience of ["bot:" + "a".repeat(64), "console:" + "b".repeat(64)]) {
    const { s, a, send } = fixture();
    expect(send("先别写代码，解释一下方案", audience)).toMatchObject({ ok: false, code: "bad_request" });
    expect(s.get("workOrders", a).managed!.paused).toBe(false);
    expect(s.state.find("deliveries", { kind: "user_message" })).toHaveLength(0);
  }
  for (const text of ["暂停整个目标", "暂停 A 然后取消 B", "补充一条要求：先核对来源"]) {
    const { s, a, send } = fixture();
    expect(send(text)).toMatchObject({ ok: false, code: "bad_request" });
    expect(s.get("workOrders", a).managed!.paused).toBe(false);
    expect(s.state.find("deliveries", { kind: "user_message" })).toHaveLength(0);
  }
});

it("ordinary questions, queries, examples and configuration messages retain the original isolated delivery", () => {
  for (const text of ["你好", "解释一下方案", "刚才那个版本发了吗？", "举例“先别做”", "如果暂停会怎样？", "把全局并发设为 4", "把本单巡检间隔改为 30 分钟"]) {
    const { s, a, send } = fixture();
    expect(send(text), text).toMatchObject({ ok: true, result: { deliveryId: expect.any(String) } });
    expect(s.get("workOrders", a).managed!.paused).toBe(false);
    expect(s.state.find("deliveries", { kind: "user_message" })).toHaveLength(1);
  }
});
