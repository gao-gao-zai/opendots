// SPDX-License-Identifier: GPL-3.0-or-later
// A 块审查时补的测试：投给总 Dot 的待拍板问题只取这次写的；转交的汇报原文另存过时写明怎么看全文；
// 可选的编号和受阻原因写成空串时当成没写；名册通知里绑定的项目按集合比较；总 Dot 不能转交报告（不靠 Agent 归属挡）。
import { describe, expect, it } from "vitest";
import { Draft } from "../src/draft.ts";
import { boot, endTurn } from "./regress/helpers.ts";
import { accept, agentWithReport, createOrder, deliveriesOf, setupA, tryCreate, update, wo } from "./m2-a-helpers.ts";

describe("投给总 Dot 的待拍板问题只取专业 Dot 这次写的（m2-spec 2.2、3.5）", () => {
  it("总 Dot 下单时问专业 Dot 的问题，不在交回结果里当成「待你拍板」投回去", () => {
    const a = setupA();
    const id = createOrder(a.s, a.chief, a.spec, { decisionsNeeded: ["要不要记住密码？"] });
    accept(a.s, a.spec, id);
    expect(update(a.s, a.spec, id, { status: "completed", result: "登录页好了" }).ok).toBe(true);
    const res = deliveriesOf(a.s, a.chief, "work_order_result").at(-1)!;
    expect(res.text).toContain("结果：\n登录页好了");
    expect(res.text).not.toContain("要不要记住密码");
    expect(res.text).not.toContain("待你拍板");
    // 任务单上的字段照旧"以最近一次写的为准"，没被清掉。
    expect(wo(a.s, id).decisionsNeeded).toEqual(["要不要记住密码？"]);
  });

  it("拒绝、要求补充时同样不回投；这次写了的照常带上", () => {
    const a = setupA();
    const rej = createOrder(a.s, a.chief, a.spec, { decisionsNeeded: ["用哪个库？"] });
    expect(update(a.s, a.spec, rej, { status: "rejected", rejectReason: "不归我管" }).ok).toBe(true);
    expect(deliveriesOf(a.s, a.chief, "work_order_update").at(-1)!.text).not.toContain("用哪个库");

    const id = createOrder(a.s, a.chief, a.spec, { decisionsNeeded: ["用哪个库？"] });
    accept(a.s, a.spec, id);
    expect(update(a.s, a.spec, id, { status: "input_required", inputRequired: "设计稿在哪" }).ok).toBe(true);
    expect(deliveriesOf(a.s, a.chief, "work_order_update").at(-1)!.text).not.toContain("用哪个库");
    expect(update(a.s, a.spec, id, { status: "input_required", inputRequired: "还要一个", decisionsNeeded: ["要不要深色模式？"] }).ok).toBe(true);
    const last = deliveriesOf(a.s, a.chief, "work_order_update").at(-1)!.text;
    expect(last).toContain("待你拍板的问题：\n1. 要不要深色模式？");
    expect(last).not.toContain("用哪个库");
  });
});

describe("转交的汇报原文太长、全文另存过（AgentTurn.reportFile）", () => {
  it("存下的已经截过一次：照样写明用 work_order_read 看全文", () => {
    const a = setupA();
    const id = createOrder(a.s, a.chief, a.spec);
    accept(a.s, a.spec, id);
    const spawned = a.s.run("dot", {
      type: "agent.spawn",
      payload: { dotId: a.spec, workOrderId: id, workspaceId: a.rootWs, title: "看代码", brief: "读一遍", preset: "read_only" },
    });
    const agentId = (spawned.result as { agentId: string }).agentId;
    boot(a.s, agentId);
    const turnId = a.s.get("agents", agentId).currentTurnId!;
    a.s.run("mcp", {
      type: "agent.report.submit",
      payload: {
        agentId,
        generation: a.s.get("agents", agentId).generation,
        report: { status: "done", summary: "改了很多…（已截断，全文已保存）" },
        fullTextFile: "/data/agents/report-full.md",
      },
    });
    endTurn(a.s, agentId);
    expect(update(a.s, a.spec, id, { status: "completed", result: "好了", forwardReports: [{ agentId }] }).ok).toBe(true);
    const text = deliveriesOf(a.s, a.chief, "forwarded_report")[0]!.text;
    expect(text).toContain("做了什么：改了很多");
    expect(text).toContain(`全文可用 work_order_read 查看：workOrderId 填这张任务单 "${id}"，forwardedReport 填 { agentId: "${agentId}", turnId: "${turnId}" }`);
  });
});

describe("可选的编号、受阻原因写成空串", () => {
  it("work_order.create 的 dedupeKey、basedOnWorkOrderId 存成 null", () => {
    const a = setupA();
    const r = tryCreate(a.s, a.chief, a.spec, { dedupeKey: "", basedOnWorkOrderId: "" });
    expect(r.ok, JSON.stringify(r)).toBe(true);
    const id = (r as { result: { workOrderId: string } }).result.workOrderId;
    expect(wo(a.s, id)).toMatchObject({ dedupeKey: null, basedOnWorkOrderId: null });
    expect(deliveriesOf(a.s, a.spec, "work_order")[0]!.attrs).not.toHaveProperty("based_on");
  });

  it("dot.mail.send 的 workOrderId、replyToMailId 存成 null", () => {
    const a = setupA();
    const r = a.s.run("dot", {
      type: "dot.mail.send",
      payload: { dotId: a.spec, toDotId: a.chief, kind: "notice", title: "进展", body: "", workOrderId: "", replyToMailId: "" },
    });
    const mailId = (r.result as { mailId: string }).mailId;
    expect(a.s.get("dotMails", mailId)).toMatchObject({ workOrderId: null, replyToMailId: null, depth: 0 });
  });

  it("blockedReason 写空串等于清掉：存 null，不投受阻", () => {
    const a = setupA();
    const id = createOrder(a.s, a.chief, a.spec);
    accept(a.s, a.spec, id);
    expect(update(a.s, a.spec, id, { blockedReason: "等接口" }).ok).toBe(true);
    const n = deliveriesOf(a.s, a.chief, "work_order_update").length;
    expect(update(a.s, a.spec, id, { blockedReason: "  " }).ok).toBe(true);
    expect(wo(a.s, id).blockedReason).toBeNull();
    expect(deliveriesOf(a.s, a.chief, "work_order_update")).toHaveLength(n);
    // 交回结果时写空串的受阻原因不算"带了 blockedReason"。
    expect(update(a.s, a.spec, id, { status: "completed", result: "好了", blockedReason: "" }).ok).toBe(true);
  });
});

describe("名册通知：绑定的项目按集合比较（m2-spec 3.6 第 4 条）", () => {
  it("项目列表写了重复的编号、长度没变但少了一个项目，照样通知", () => {
    const a = setupA();
    const p2 = (
      a.s.run("user", {
        type: "project.create",
        payload: { name: "second", rootPath: "/tmp/second", isGitRepo: true, defaultBranch: "main" },
      }).result as { projectId: string }
    ).projectId;
    a.s.run("user", { type: "dot.update", payload: { dotId: a.spec, projectIds: [a.projectId, p2] } });
    const count = () => deliveriesOf(a.s, a.chief, "platform_notice").filter((x) => x.attrs.dot === a.spec).length;
    const before = count();
    a.s.run("user", { type: "dot.update", payload: { dotId: a.spec, projectIds: [a.projectId, a.projectId] } });
    expect(count()).toBe(before + 1);
    expect(deliveriesOf(a.s, a.chief, "platform_notice").at(-1)!.text).toContain("绑定的项目改成");
    // 只是去掉重复、换顺序：集合没变，不通知。
    a.s.run("user", { type: "dot.update", payload: { dotId: a.spec, projectIds: [a.projectId] } });
    expect(count()).toBe(before + 1);
  });
});

describe("dot.mail.send：只有专业 Dot 能转交原始报告（m2-spec 3.5）", () => {
  it("就算 Agent 记在总 Dot 名下，总 Dot 也不能转交", () => {
    const a = setupA();
    const id = createOrder(a.s, a.chief, a.spec);
    accept(a.s, a.spec, id);
    const ag = agentWithReport(a.s, a.spec, a.rootWs, id);
    // 正常走不到：总 Dot 派不了 Agent。这里直接改归属，单测这条身份检查本身。
    const d = new Draft(a.s.state, { now: a.s.now, newId: (k) => a.s.newId(k) });
    d.update("agents", ag.agentId, { dotId: a.chief });
    a.s.state.apply(d.output(), "cmd:mutate:review-owner", a.s.now);
    const r = a.s.try("dot", {
      type: "dot.mail.send",
      payload: { dotId: a.chief, toDotId: a.spec, kind: "notice", title: "转给你", body: "", forwardReports: [{ agentId: ag.agentId }] },
    });
    expect(r).toMatchObject({ ok: false, code: "forbidden" });
    expect((r as { message: string }).message).toContain("只有专业 Dot");
  });
});
