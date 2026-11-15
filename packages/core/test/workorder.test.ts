// SPDX-License-Identifier: GPL-3.0-or-later
// 任务单和计划（2.3、design.md 6.4）：取消任务单时告诉 Dot；plan_update 的合并和校验；依赖满足时提醒 Dot（D-105）。
import { describe, expect, it } from "vitest";
import type { PlanStep, PlanStepStatus, WorkOrder } from "@opendots/contracts";
import { boot, deliveries, setup, spawn, type CoreSim } from "./regress/helpers.ts";

/** plan_update / work_order_open 传来的一步：只有标题必填。 */
type StepIn = { title: string } & Partial<Omit<PlanStep, "title">>;

function openWorkOrder(s: CoreSim, dotId: string, plan: StepIn[] = []): string {
  const r = s.run("dot", { type: "work_order.open", payload: { dotId, title: "加登录", description: "给网站加登录", plan } });
  return (r.result as { workOrderId: string }).workOrderId;
}

function planUpdate(s: CoreSim, dotId: string, workOrderId: string, steps: StepIn[]) {
  return s.try("dot", { type: "plan.update", payload: { dotId, workOrderId, steps } });
}

function plan(s: CoreSim, workOrderId: string): PlanStep[] {
  return (s.get("workOrders", workOrderId) as WorkOrder).plan;
}

/** 三步：a、b 没有依赖，c 依赖 a 和 b。 */
function threeSteps(s: CoreSim, dotId: string): string {
  return openWorkOrder(s, dotId, [
    { id: "a", title: "设计接口" },
    { id: "b", title: "写数据库迁移" },
    { id: "c", title: "写页面", dependsOn: ["a", "b"] },
  ]);
}

describe("取消任务单", () => {
  it("名下没有 Agent：给 Dot 投一条平台通知，写明谁取消的、原因，任务单转为已取消", () => {
    const { s, dotId } = setup();
    const wo = openWorkOrder(s, dotId);
    s.run("user", { type: "work_order.cancel", payload: { workOrderId: wo, reason: "需求变了" } });
    expect(s.get("workOrders", wo)).toMatchObject({ status: "canceled", result: "已取消：需求变了" });
    const notes = deliveries(s, dotId, "platform_notice");
    expect(notes).toHaveLength(1);
    expect(notes[0]).toMatchObject({ source: "platform", status: "pending", attrs: { work_order: wo }, agentId: null });
    expect(notes[0]!.text).toContain("用户取消了任务单「加登录」");
    expect(notes[0]!.text).toContain("原因：需求变了");
    expect(notes[0]!.text).toContain("没有还在用的 Agent");
    expect(deliveries(s, dotId, "agent_stopped")).toHaveLength(0);
  });

  it("不带原因也照样通知；已经结束的任务单不能再取消，也不会再通知", () => {
    const { s, dotId } = setup();
    const wo = openWorkOrder(s, dotId);
    s.run("user", { type: "work_order.cancel", payload: { workOrderId: wo } });
    const text = deliveries(s, dotId, "platform_notice")[0]!.text;
    expect(text).not.toContain("原因");
    const again = s.try("user", { type: "work_order.cancel", payload: { workOrderId: wo } });
    expect(again).toMatchObject({ ok: false, code: "invalid_state" });
    expect(deliveries(s, dotId, "platform_notice")).toHaveLength(1);
  });

  it("名下有在跑的 Agent：通知里写\"正在停止\"，停下后再投一条\"Agent 已停止\"，原因是你取消了任务单，然后归档", () => {
    const { s, dotId, rootWs } = setup();
    const wo = openWorkOrder(s, dotId);
    const { agentId } = spawn(s, dotId, rootWs, { workOrderId: wo });
    boot(s, agentId);
    s.run("process", {
      type: "process.started",
      payload: { processId: "prc_1", ownerKind: "agent", ownerId: agentId, agentId, generation: 1, pid: 42, startedAtOs: "x", commandLine: "codex", container: "cg" },
    });
    s.run("user", { type: "work_order.cancel", payload: { workOrderId: wo } });

    expect(s.get("agents", agentId)).toMatchObject({ status: "stopping", archivePending: true });
    const notice = deliveries(s, dotId, "platform_notice");
    expect(notice).toHaveLength(1);
    expect(notice[0]!.text).toContain(`${agentId}「写代码」：正在停止`);
    // 还没停下：这时不投"Agent 已停止"，也不另投"你操作了 Agent"。
    expect(deliveries(s, dotId, "agent_stopped")).toHaveLength(0);
    expect(deliveries(s, dotId, "user_agent_action")).toHaveLength(0);

    s.run("process", { type: "process.exited", payload: { processId: "prc_1", exitCode: null, terminateReason: "stop" } });
    expect(s.get("agents", agentId).status).toBe("archived");
    const stopped = deliveries(s, dotId, "agent_stopped");
    expect(stopped).toHaveLength(1);
    expect(stopped[0]!.text).toContain("用户取消了任务单");
    expect(deliveries(s, dotId, "platform_notice")).toHaveLength(1);
  });

  it("排队的 Agent 当场停下：不另投\"Agent 已停止\"，没发出去的消息并进取消通知", () => {
    const { s, dotId, rootWs } = setup();
    const wo = openWorkOrder(s, dotId);
    const first = spawn(s, dotId, rootWs, { workOrderId: wo, title: "先跑的" });
    boot(s, first.agentId);
    // 同一工作区只有一个可写的 Agent：第二个排队。
    const waiting = spawn(s, dotId, rootWs, { workOrderId: wo, title: "排队的" });
    expect(waiting.status).toBe("queued");
    s.run("dot", { type: "agent.message.send", payload: { agentId: waiting.agentId, text: "记得写测试", from: "dot" } });

    s.run("user", { type: "work_order.cancel", payload: { workOrderId: wo, reason: "不做了" } });
    expect(s.get("agents", waiting.agentId).status).toBe("archived");
    const text = deliveries(s, dotId, "platform_notice")[0]!.text;
    expect(text).toContain(`${waiting.agentId}「排队的」：还没在跑，已停止并归档`);
    expect(text).toContain("记得写测试");
    // 排队的那个不再单独投"Agent 已停止"。
    expect(deliveries(s, dotId, "agent_stopped").filter((x) => x.agentId === waiting.agentId)).toHaveLength(0);
    expect(text).toContain(`${first.agentId}「先跑的」：正在停止`);
  });

  it("已经停下的 Agent：直接归档，通知里写\"已归档\"，不再投\"Agent 已停止\"", () => {
    const { s, dotId, rootWs } = setup();
    const wo = openWorkOrder(s, dotId);
    const first = spawn(s, dotId, rootWs);
    boot(s, first.agentId);
    const { agentId } = spawn(s, dotId, rootWs, { workOrderId: wo });
    s.run("user", { type: "agent.stop", payload: { agentId, by: "user" } });
    expect(s.get("agents", agentId).status).toBe("stopped");
    const stoppedBefore = deliveries(s, dotId, "agent_stopped").length;

    s.run("user", { type: "work_order.cancel", payload: { workOrderId: wo } });
    expect(s.get("agents", agentId).status).toBe("archived");
    const text = deliveries(s, dotId, "platform_notice")[0]!.text;
    expect(text).toContain(`${agentId}「写代码」：已归档`);
    // 不属于这张任务单的 Agent 不受影响，也不出现在通知里。
    expect(text).not.toContain(first.agentId);
    expect(s.get("agents", first.agentId).status).toBe("running");
    expect(deliveries(s, dotId, "agent_stopped")).toHaveLength(stoppedBefore);
  });

  it("Dot 自己交回结果时照旧：不投取消通知", () => {
    const { s, dotId } = setup();
    const wo = openWorkOrder(s, dotId);
    s.run("dot", { type: "work_order.update", payload: { dotId, workOrderId: wo, status: "completed", result: "好了" } });
    expect(deliveries(s, dotId, "platform_notice")).toHaveLength(0);
  });
});

describe("plan_update 的合并和校验", () => {
  it("带编号的步骤沿用原来的字段，没传的不变；不带编号的是新步骤；没列出的删掉", () => {
    const { s, dotId } = setup();
    const wo = openWorkOrder(s, dotId, [
      { id: "a", title: "设计", notes: "先看现有接口" },
      { id: "b", title: "实现", dependsOn: ["a"] },
    ]);
    expect(plan(s, wo).map((x) => x.status)).toEqual(["pending", "pending"]);
    const r = planUpdate(s, dotId, wo, [
      { id: "a", title: "设计接口", status: "done", agentIds: ["ag_1"] },
      { title: "写文档" },
    ]);
    expect(r.ok).toBe(true);
    const steps = plan(s, wo);
    expect(steps).toHaveLength(2);
    expect(steps[0]).toEqual({ id: "a", title: "设计接口", status: "done", dependsOn: [], agentIds: ["ag_1"], notes: "先看现有接口" });
    expect(steps[1]).toMatchObject({ title: "写文档", status: "pending", dependsOn: [], agentIds: [], notes: null });
    expect(steps[1]!.id).toMatch(/^stp_/);
    expect(r.ok && r.result).toEqual({ workOrderId: wo, steps: steps.map((x) => ({ id: x.id, title: x.title, status: x.status })) });
  });

  it("依赖指向不存在的步骤、依赖自己、绕成环、编号重复：都拒绝，计划不变", () => {
    const { s, dotId } = setup();
    const wo = threeSteps(s, dotId);
    const before = plan(s, wo);
    const bad: [StepIn[], string][] = [
      [[{ id: "a", title: "设计", dependsOn: ["zz"] }], "不存在"],
      [[{ id: "a", title: "设计", dependsOn: ["a"] }], "不能依赖自己"],
      [[{ id: "a", title: "设计", dependsOn: ["b"] }, { id: "b", title: "迁移", dependsOn: ["a"] }], "绕成了环"],
      [[{ id: "a", title: "设计" }, { id: "a", title: "又一个" }], "重复"],
    ];
    for (const [steps, msg] of bad) {
      const r = planUpdate(s, dotId, wo, steps);
      expect(r).toMatchObject({ ok: false, code: "bad_request" });
      expect(!r.ok && r.message).toContain(msg);
    }
    expect(plan(s, wo)).toEqual(before);
  });

  it("登记任务单时附带的计划同样校验", () => {
    const { s, dotId } = setup();
    const r = s.try("dot", {
      type: "work_order.open",
      payload: { dotId, title: "x", plan: [{ id: "a", title: "一", dependsOn: ["b"] }, { id: "b", title: "二", dependsOn: ["a"] }] },
    });
    expect(r).toMatchObject({ ok: false, code: "bad_request" });
    expect(s.state.find("workOrders", {})).toHaveLength(0);
  });

  it("别人的任务单、已经结束的任务单不能改计划", () => {
    const { s, dotId } = setup();
    const wo = openWorkOrder(s, dotId);
    const other = (s.run("user", { type: "dot.create", payload: { name: "别的", model: { provider: "faux", modelId: "faux-1" }, projectIds: [] } }).result as { dotId: string }).dotId;
    s.run("runtime", { type: "dot.session.rotated", payload: { dotId: other, oldSessionId: null, newSession: { nonce: "efgh5678", systemPrompt: "sys", tools: [] } } });
    expect(planUpdate(s, other, wo, [{ title: "x" }])).toMatchObject({ ok: false, code: "forbidden" });
    s.run("user", { type: "work_order.cancel", payload: { workOrderId: wo } });
    expect(planUpdate(s, dotId, wo, [{ title: "x" }])).toMatchObject({ ok: false, code: "invalid_state" });
  });
});

describe("计划依赖满足提醒（D-105）", () => {
  it("最后一个依赖完成时提醒一次，列出可以开始的步骤和它的依赖", () => {
    const { s, dotId } = setup();
    const wo = threeSteps(s, dotId);
    planUpdate(s, dotId, wo, [{ id: "a", title: "设计接口", status: "done" }, { id: "b", title: "写数据库迁移" }, { id: "c", title: "写页面" }]);
    expect(deliveries(s, dotId, "plan_dependency_ready")).toHaveLength(0);
    planUpdate(s, dotId, wo, [{ id: "a", title: "设计接口" }, { id: "b", title: "写数据库迁移", status: "done" }, { id: "c", title: "写页面" }]);
    const ready = deliveries(s, dotId, "plan_dependency_ready");
    expect(ready).toHaveLength(1);
    expect(ready[0]).toMatchObject({ source: "platform", status: "pending", attrs: { work_order: wo, steps: "c" } });
    expect(ready[0]!.text).toContain("第 3 步「写页面」（c）");
    expect(ready[0]!.text).toContain("第 1 步「设计接口」（a）、第 2 步「写数据库迁移」（b）");
    expect(ready[0]!.text).toContain("由你决定");
  });

  it("之后不相关的计划更新不再提醒；依赖退回再完成时再提醒一次", () => {
    const { s, dotId } = setup();
    const wo = threeSteps(s, dotId);
    const all = (sa: PlanStepStatus, sb: PlanStepStatus, sc: PlanStepStatus = "pending", notes?: string) => [
      { id: "a", title: "设计接口", status: sa },
      { id: "b", title: "写数据库迁移", status: sb },
      { id: "c", title: "写页面", status: sc, ...(notes ? { notes } : {}) },
    ];
    planUpdate(s, dotId, wo, all("done", "done"));
    expect(deliveries(s, dotId, "plan_dependency_ready")).toHaveLength(1);
    // 依赖一直是完成状态：只改备注、原样再提交一遍，都不提醒。
    planUpdate(s, dotId, wo, all("done", "done", "pending", "等设计评审"));
    planUpdate(s, dotId, wo, all("done", "done"));
    expect(deliveries(s, dotId, "plan_dependency_ready")).toHaveLength(1);
    // 依赖退回、再完成：依赖重新全部完成，再提醒一次。
    planUpdate(s, dotId, wo, all("done", "in_progress"));
    expect(deliveries(s, dotId, "plan_dependency_ready")).toHaveLength(1);
    planUpdate(s, dotId, wo, all("done", "done"));
    const ready = deliveries(s, dotId, "plan_dependency_ready");
    expect(ready).toHaveLength(2);
    expect(ready.map((x) => x.attrs.steps)).toEqual(["c", "c"]);
  });

  it("提醒过的步骤又加了新依赖：新依赖完成时再提醒", () => {
    const { s, dotId } = setup();
    const wo = threeSteps(s, dotId);
    planUpdate(s, dotId, wo, [
      { id: "a", title: "设计接口", status: "done" },
      { id: "b", title: "写数据库迁移", status: "done" },
      { id: "c", title: "写页面" },
    ]);
    expect(deliveries(s, dotId, "plan_dependency_ready")).toHaveLength(1);
    // 还缺一步：新加 x，c 改成也依赖 x。这时 c 又在等依赖，不提醒。
    planUpdate(s, dotId, wo, [
      { id: "a", title: "设计接口" },
      { id: "b", title: "写数据库迁移" },
      { id: "x", title: "补鉴权中间件" },
      { id: "c", title: "写页面", dependsOn: ["a", "b", "x"] },
    ]);
    expect(deliveries(s, dotId, "plan_dependency_ready")).toHaveLength(1);
    planUpdate(s, dotId, wo, [
      { id: "a", title: "设计接口" },
      { id: "b", title: "写数据库迁移" },
      { id: "x", title: "补鉴权中间件", status: "done" },
      { id: "c", title: "写页面" },
    ]);
    const ready = deliveries(s, dotId, "plan_dependency_ready");
    expect(ready).toHaveLength(2);
    expect(ready[1]!.attrs.steps).toBe("c");
    expect(ready[1]!.text).toContain("第 3 步「补鉴权中间件」（x）");
  });

  it("一次更新让几步同时可以开始：合成一条；已经开始或做完的步骤不提醒", () => {
    const { s, dotId } = setup();
    const wo = openWorkOrder(s, dotId, [
      { id: "a", title: "设计" },
      { id: "b", title: "后端", dependsOn: ["a"] },
      { id: "c", title: "前端", dependsOn: ["a"] },
      { id: "d", title: "文档", dependsOn: ["a"], status: "in_progress" },
    ]);
    planUpdate(s, dotId, wo, [
      { id: "a", title: "设计", status: "done" },
      { id: "b", title: "后端" },
      { id: "c", title: "前端", status: "blocked" },
      { id: "d", title: "文档" },
    ]);
    const ready = deliveries(s, dotId, "plan_dependency_ready");
    expect(ready).toHaveLength(1);
    expect(ready[0]!.attrs.steps).toBe("b,c");
    expect(ready[0]!.text).not.toContain("文档");
  });

  it("跳过的依赖也算完成", () => {
    const { s, dotId } = setup();
    const wo = threeSteps(s, dotId);
    planUpdate(s, dotId, wo, [{ id: "a", title: "设计接口", status: "done" }, { id: "b", title: "写数据库迁移", status: "skipped" }, { id: "c", title: "写页面" }]);
    expect(deliveries(s, dotId, "plan_dependency_ready")).toHaveLength(1);
  });

  it("新加的步骤依赖本来就完成了、或者只是改了依赖列表：不提醒", () => {
    const { s, dotId } = setup();
    const wo = threeSteps(s, dotId);
    planUpdate(s, dotId, wo, [{ id: "a", title: "设计接口", status: "done" }, { id: "b", title: "写数据库迁移" }, { id: "c", title: "写页面" }]);
    // 新加一步，依赖已经完成的 a。
    planUpdate(s, dotId, wo, [
      { id: "a", title: "设计接口" },
      { id: "b", title: "写数据库迁移" },
      { id: "c", title: "写页面" },
      { id: "e", title: "写接口文档", dependsOn: ["a"] },
    ]);
    // c 去掉对 b 的依赖：依赖都完成了，但没有哪个依赖是这次才完成的。
    planUpdate(s, dotId, wo, [
      { id: "a", title: "设计接口" },
      { id: "b", title: "写数据库迁移" },
      { id: "c", title: "写页面", dependsOn: ["a"] },
      { id: "e", title: "写接口文档" },
    ]);
    // 登记时依赖就已经完成的也不提醒。
    openWorkOrder(s, dotId, [{ id: "x", title: "一", status: "done" }, { id: "y", title: "二", dependsOn: ["x"] }]);
    expect(deliveries(s, dotId, "plan_dependency_ready")).toHaveLength(0);
  });

  it("没有依赖的步骤从不提醒", () => {
    const { s, dotId } = setup();
    const wo = openWorkOrder(s, dotId, [{ id: "a", title: "一" }, { id: "b", title: "二" }]);
    planUpdate(s, dotId, wo, [{ id: "a", title: "一", status: "done" }, { id: "b", title: "二" }]);
    expect(deliveries(s, dotId, "plan_dependency_ready")).toHaveLength(0);
  });
});
