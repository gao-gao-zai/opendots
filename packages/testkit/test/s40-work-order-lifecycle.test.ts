// SPDX-License-Identifier: GPL-3.0-or-later
// 场景 40（m2-spec 9.2；2.4、3.4、3.5，D-58、D-60）：总 Dot 下任务单 → 专业 Dot 接受 → 派 Agent → 交回结果，附 Agent 原始报告
// → 总 Dot 在同一批里收到结果和原样转交的报告（source=agent）；接受时总 Dot 不被单独唤醒，下一批的状态更新里写着；
// work_order 投递带 trigger。
import { afterEach, describe, expect, it, vi } from "vitest";
import { Scenario, allText, fauxAssistantMessage, fauxToolCall, type TurnScript } from "../src/index.ts";
import { batchesWith, dotBatches, itemOf } from "./helpers/g1-workorders.ts";

// 要跑真的 git 和假 Codex 进程；整套测试并行、机器负载高时单个用例会超过默认的 30 秒。
vi.setConfig({ testTimeout: 120_000 });

let s: Scenario | null = null;
afterEach(async () => {
  await s?.close();
  s = null;
});

const REPORT = {
  status: "done" as const,
  summary: "登录页做好了：加了 /login 路由和表单校验",
  changes: "src/login.ts、src/routes.ts",
  openIssues: "还没写退出登录",
};

/** Agent 的一轮：说一句、交汇报、结束。 */
const script: TurnScript = async (sess) => {
  sess.message("开始写登录页");
  await sess.submitReport(REPORT);
  sess.endTurn("completed");
};

describe("场景 40：总 Dot 下单、专业 Dot 接受、派 Agent、交回结果并附原始报告", () => {
  it("场景 40：完整走一遍任务单，总 Dot 同一批收到结果和原样转交的报告；接受不单独唤醒总 Dot；work_order 投递带 trigger", async () => {
    s = await Scenario.create({ chief: true, dots: [{ name: "后端", charter: "管后端" }], script });
    const sc = s;
    const chief = sc.chiefDotId;
    const be = sc.dotId;

    // ---- 总 Dot 下任务单（由你的消息引起：你让它调 work_order_create） ----
    const wo = await sc.issueWorkOrder({ title: "加登录", description: "给网站加登录页", acceptanceCriteria: "能登录、密码错时有提示" });
    expect(wo).toMatchObject({ status: "submitted" });
    const woId = wo.workOrderId;
    expect(sc.get("workOrders", woId)).toMatchObject({
      dotId: be,
      origin: "dot",
      issuerDotId: chief,
      status: "submitted",
      acceptanceCriteria: "能登录、密码错时有提示",
      trigger: "user",
      acceptedAt: null,
    });
    // 专业 Dot 收到 source=dot kind=work_order 的投递，attrs 带 trigger（3.4、3.5）。
    const woDelivery = sc.one("deliveries", { dotId: be, kind: "work_order" });
    expect(woDelivery).toMatchObject({ source: "dot", status: "delivered", attrs: { work_order: woId, from_dot: chief, trigger: "user" } });
    const woItem = itemOf(batchesWith(sc, be, "work_order").at(-1)!, "work_order")!;
    expect(woItem).toMatchObject({ source: "dot", attrs: { work_order: woId, from_dot: chief, trigger: "user" } });
    // 正文：标题、描述、验收标准（3.5 的表）。
    expect(woItem.text).toContain(`任务单「加登录」（${woId}）`);
    expect(woItem.text).toContain("描述：\n给网站加登录页");
    expect(woItem.text).toContain("验收标准：\n能登录、密码错时有提示");

    // 总 Dot 再收到一批（你问它进展）：基线里有了这张 submitted 的单。
    await sc.tell("现在怎么样了", { dotId: chief });
    await sc.settle();
    const seenSubmitted = dotBatches(sc, chief).at(-1)!;
    expect(itemOf(seenSubmitted, "status_update")?.text).toContain(`新任务单 ${woId} [submitted]`);

    // ---- 专业 Dot 接受：不给总 Dot 投递，不单独唤醒它 ----
    const chiefRequests = sc.model.for(chief).requests.length;
    const chiefDeliveries = sc.find("deliveries", { dotId: chief }).length;
    const accepted = await sc.dotTool("work_order_update", { workOrderId: woId, status: "working", progress: "开始拆登录页" });
    expect(accepted).toMatchObject({ workOrderId: woId, status: "working" });
    await sc.settle();
    const afterAccept = sc.get("workOrders", woId);
    expect(afterAccept.status).toBe("working");
    expect(afterAccept.acceptedAt).not.toBeNull();
    expect(sc.find("deliveries", { dotId: chief })).toHaveLength(chiefDeliveries);
    expect(sc.model.for(chief).requests).toHaveLength(chiefRequests);

    // 总 Dot 的下一批：状态更新里写着接受（submitted → working），不带专业 Dot 写的进度句子（3.3）。
    await sc.tell("登录那张单怎么样了", { dotId: chief });
    await sc.settle();
    const next = dotBatches(sc, chief).at(-1)!;
    expect(next.request).toBe(chiefRequests);
    const update = itemOf(next, "status_update");
    expect(update).toMatchObject({ source: "platform" });
    expect(update!.text).toContain(`任务单 ${woId}：从 submitted 到 working`);
    expect(update!.text).not.toContain("开始拆登录页");

    // ---- 接受之后派 Agent ----
    const ws = await sc.dotTool<{ workspaceId: string }>("workspace_request", { projectId: sc.projectId, kind: "worktree", shortName: "login", workOrderId: woId });
    expect(ws.workspaceId).toMatch(/^ws_/);
    await sc.until("worktree 建好", () => sc.get("workspaces", ws.workspaceId).status === "ready");
    const spawned = await sc.dotTool<{ agentId: string }>("agent_spawn", {
      title: "写登录页",
      brief: "写登录页。完成后用 submit_report 汇报。",
      workspaceId: ws.workspaceId,
      preset: "workspace_write",
      workOrderId: woId,
    });
    const agentId = spawned.agentId;
    expect(agentId).toMatch(/^ag_/);
    await sc.until("Agent 交回汇报", () => sc.find("deliveries", { dotId: be, kind: "agent_report", agentId }).length === 1);
    const turn = sc.one("agentTurns", { agentId });
    expect(turn.report).toMatchObject({ summary: REPORT.summary });
    expect(sc.get("agents", agentId).workOrderId).toBe(woId);

    // 总 Dot 收到结果那一批时，照这一批（没有你的消息）再下一张单：trigger 记 other（3.4）。
    let followUp = false;
    sc.model.for(chief).fallback = (ctx) => {
      if (followUp || !allText(ctx).includes("kind=work_order_result")) return fauxAssistantMessage("好的。");
      followUp = true;
      return fauxAssistantMessage(
        fauxToolCall("work_order_create", { toDotId: be, title: "补退出登录", description: "原始报告里说还没写退出登录", acceptanceCriteria: "能退出登录" }),
      );
    };

    // ---- 交回结果，附 Agent 的原始报告（forwardReports 省略 turnId：取最近一份有汇报的轮次） ----
    const before = sc.find("deliveries", { dotId: chief }).length;
    const branch = sc.get("workspaces", ws.workspaceId).branch!;
    const done = await sc.dotTool("work_order_update", {
      workOrderId: woId,
      status: "completed",
      result: "登录页做好了，验收标准都满足",
      refs: { branches: [branch], agentIds: [agentId] },
      forwardReports: [{ agentId }],
    });
    expect(done).toMatchObject({ workOrderId: woId, status: "completed" });
    await sc.settle();
    const closed = sc.get("workOrders", woId);
    expect(closed).toMatchObject({ status: "completed", result: "登录页做好了，验收标准都满足", forwardedReports: [{ agentId, turnId: turn.id }] });
    expect(closed.closedAt).not.toBeNull();

    // 总 Dot 收到两条投递：结果（source=dot）和原样转交的报告（source=agent）。
    const toChief = sc.find("deliveries", { dotId: chief });
    const result = sc.one("deliveries", { dotId: chief, kind: "work_order_result" });
    const forwarded = sc.one("deliveries", { dotId: chief, kind: "forwarded_report" });
    expect(toChief.slice(before).map((d) => d.kind).sort()).toEqual(["forwarded_report", "work_order_result"]);
    expect(result).toMatchObject({ source: "dot", status: "delivered", attrs: { work_order: woId, from_dot: be, status: "completed" } });
    expect(result.text).toContain("结果：\n登录页做好了，验收标准都满足");
    // 正文带引用（3.5 的表："结果、待决策问题、引用"）：分支和 Agent 编号。
    expect(result.text).toContain(`引用：\n- 分支：${branch}\n- Agent：${agentId}`);
    expect(forwarded).toMatchObject({ source: "agent", status: "delivered", agentId, attrs: { agent: agentId, turn: turn.id, work_order: woId, from_dot: be } });
    // 原样转交：Agent 写的汇报原文都在，不经过专业 Dot 改写。
    for (const part of [REPORT.summary, REPORT.changes, REPORT.openIssues]) expect(forwarded.text).toContain(part);
    expect(forwarded.deliveredAt).toBe(result.deliveredAt);

    // 同一批：同一次模型请求里，结果在前、转交的报告跟着，都是信封里的一项；报告标 source=agent。
    const resultBatches = batchesWith(sc, chief, "work_order_result", { work_order: woId });
    expect(resultBatches).toHaveLength(1);
    const batch = resultBatches[0]!;
    const resItem = itemOf(batch, "work_order_result")!;
    const repItem = itemOf(batch, "forwarded_report")!;
    expect(resItem).toMatchObject({ source: "dot", attrs: { work_order: woId, from_dot: be, status: "completed" } });
    expect(repItem).toMatchObject({ source: "agent", attrs: { agent: agentId, turn: turn.id, work_order: woId, from_dot: be } });
    for (const part of [REPORT.summary, REPORT.changes, REPORT.openIssues]) expect(repItem.text).toContain(part);
    expect(batch.items.indexOf(resItem)).toBeLessThan(batch.items.indexOf(repItem));
    expect(new Set(batch.items.map((i) => i.nonce)).size).toBe(1);
    // 这一批的状态更新写着这张单结束了。
    expect(itemOf(batch, "status_update")?.text).toContain(`任务单 ${woId} 已结束：completed`);

    // ---- 总 Dot 在结果那一批里下的新单：那一批里没有你的消息，trigger 是 other ----
    expect(followUp).toBe(true);
    const second = sc.find("workOrders", { issuerDotId: chief }).find((w) => w.id !== woId)!;
    expect(second).toMatchObject({ title: "补退出登录", status: "submitted", trigger: "other" });
    const secondBatch = batchesWith(sc, be, "work_order", { work_order: second.id });
    expect(secondBatch).toHaveLength(1);
    expect(itemOf(secondBatch[0]!, "work_order")).toMatchObject({ source: "dot", attrs: { work_order: second.id, from_dot: chief, trigger: "other" } });
    expect(sc.find("deliveries", { dotId: be, kind: "work_order" }).map((d) => d.attrs.trigger)).toEqual(["user", "other"]);
  });
});
