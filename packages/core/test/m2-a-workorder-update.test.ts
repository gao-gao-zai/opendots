// SPDX-License-Identifier: GPL-3.0-or-later
// A 块：work_order.update 的新校验和投递（m2-spec 3.2、3.5）、取消的通知、work_order.open 的 adoptAgentIds（6.3）。
import { describe, expect, it } from "vitest";
import { accept, agentWithReport, createOrder, deliveriesOf, notificationsOf, openOrder, setupA, update, wo } from "./m2-a-helpers.ts";

function accepted() {
  const a = setupA();
  const id = createOrder(a.s, a.chief, a.spec);
  accept(a.s, a.spec, id);
  return { a, id };
}

describe("work_order.update 的字段校验", () => {
  it("rejectReason 只在拒绝时写；拒绝必须写理由", () => {
    const { a, id } = accepted();
    expect(update(a.s, a.spec, id, { progress: "x", rejectReason: "不想做" })).toMatchObject({ ok: false, code: "bad_request" });
    expect(update(a.s, a.spec, id, { status: "rejected" })).toMatchObject({ ok: false, code: "bad_request" });
    expect(update(a.s, a.spec, id, { status: "rejected", rejectReason: "  " })).toMatchObject({ ok: false, code: "bad_request" });
    expect(update(a.s, a.spec, id, { status: "rejected", rejectReason: "不归我管" }).ok).toBe(true);
    const dl = deliveriesOf(a.s, a.chief, "work_order_update").at(-1)!;
    expect(dl).toMatchObject({ source: "dot", attrs: { work_order: id, from_dot: a.spec, status: "rejected" } });
    expect(dl.text).toContain("理由：\n不归我管");
  });

  it("blockedReason 只用于保持 working 的单；受阻投给总 Dot；转 input_required 时清掉", () => {
    const { a, id } = accepted();
    expect(update(a.s, a.spec, id, { status: "completed", result: "好了", blockedReason: "等接口" })).toMatchObject({ ok: false, code: "bad_request" });
    expect(update(a.s, a.spec, id, { blockedReason: "等后端的接口" }).ok).toBe(true);
    expect(wo(a.s, id)).toMatchObject({ status: "working", blockedReason: "等后端的接口" });
    const dl = deliveriesOf(a.s, a.chief, "work_order_update").at(-1)!;
    expect(dl.text).toContain("受阻原因：\n等后端的接口");
    expect(dl.attrs.status).toBe("working");
    // 只更新进度不再投。
    const n = deliveriesOf(a.s, a.chief).length;
    expect(update(a.s, a.spec, id, { progress: "接口还没好" }).ok).toBe(true);
    expect(deliveriesOf(a.s, a.chief).length).toBe(n);
    expect(update(a.s, a.spec, id, { status: "input_required", inputRequired: "接口什么时候好？" }).ok).toBe(true);
    expect(wo(a.s, id).blockedReason).toBeNull();
  });

  it("working 时同时写受阻和待拍板的问题：拒绝（D-102）；总 Dot 下单时问你的问题不算", () => {
    const a = setupA();
    const id = createOrder(a.s, a.chief, a.spec, { decisionsNeeded: ["用哪个 UI 库？"] });
    accept(a.s, a.spec, id);
    const r = update(a.s, a.spec, id, { blockedReason: "等设计稿", decisionsNeeded: ["要不要深色模式？"] });
    expect(r).toMatchObject({ ok: false, code: "bad_request" });
    expect((r as { message: string }).message).toContain("input_required");
    expect(update(a.s, a.spec, id, { blockedReason: "等设计稿" }).ok).toBe(true);
    expect(update(a.s, a.spec, id, { decisionsNeeded: ["要不要深色模式？"] })).toMatchObject({ ok: false, code: "bad_request" });
    expect(update(a.s, a.spec, id, { blockedReason: null, decisionsNeeded: ["要不要深色模式？"] }).ok).toBe(true);
  });

  it("input_required 带待拍板的问题投给总 Dot；拿到回答转回 working 时清掉", () => {
    const { a, id } = accepted();
    expect(update(a.s, a.spec, id, { status: "input_required", decisionsNeeded: ["要不要验证码？"] })).toMatchObject({ ok: false, code: "bad_request" });
    expect(update(a.s, a.spec, id, { status: "input_required", inputRequired: "两个问题", decisionsNeeded: ["要不要验证码？"] }).ok).toBe(true);
    const dl = deliveriesOf(a.s, a.chief, "work_order_update").at(-1)!;
    expect(dl.text).toContain("需要什么：\n两个问题");
    expect(dl.text).toContain("1. 要不要验证码？");
    expect(update(a.s, a.spec, id, { status: "working" }).ok).toBe(true);
    expect(wo(a.s, id)).toMatchObject({ status: "working", decisionsNeeded: [], inputRequired: null });
  });

  it("refs.agentIds 必须是这张单上的 Agent", () => {
    const { a, id } = accepted();
    const mine = agentWithReport(a.s, a.spec, a.rootWs, id);
    expect(update(a.s, a.spec, id, { refs: { agentIds: ["ag_nope"] } })).toMatchObject({ ok: false, code: "bad_request" });
    expect(update(a.s, a.spec, id, { refs: { agentIds: [mine.agentId], branches: ["feat/x"] } }).ok).toBe(true);
    expect(wo(a.s, id).refs).toMatchObject({ agentIds: [mine.agentId], branches: ["feat/x"] });
  });
});

describe("转交原始报告（3.5，D-60 第 2 条）", () => {
  it("交回结果时附报告：每份单独一条 source=agent，和结果在同一批；记进 forwardedReports", () => {
    const { a, id } = accepted();
    const ag = agentWithReport(a.s, a.spec, a.rootWs, id);
    const r = update(a.s, a.spec, id, { status: "completed", result: "登录页好了", forwardReports: [{ agentId: ag.agentId }] });
    expect(r.ok, JSON.stringify(r)).toBe(true);
    const kinds = deliveriesOf(a.s, a.chief).filter((x) => x.kind === "work_order_result" || x.kind === "forwarded_report");
    expect(kinds.map((x) => [x.kind, x.source])).toEqual([
      ["work_order_result", "dot"],
      ["forwarded_report", "agent"],
    ]);
    expect(kinds[1]).toMatchObject({ agentId: ag.agentId, attrs: { agent: ag.agentId, turn: ag.turnId, work_order: id, from_dot: a.spec } });
    expect(kinds[1]!.text).toContain("做了什么：改好了");
    expect(wo(a.s, id).forwardedReports).toEqual([{ agentId: ag.agentId, turnId: ag.turnId }]);
    expect(kinds[0]!.text).toContain("结果：\n登录页好了");
  });

  it("只能在转 input_required、写受阻、交回结果时附；Agent 必须在这张单上；有份数上限", () => {
    const { a, id } = accepted();
    const ag = agentWithReport(a.s, a.spec, a.rootWs, id);
    expect(update(a.s, a.spec, id, { progress: "x", forwardReports: [{ agentId: ag.agentId }] })).toMatchObject({ ok: false, code: "bad_request" });
    const loose = agentWithReport(a.s, a.spec, a.rootWs, null);
    expect(update(a.s, a.spec, id, { status: "input_required", inputRequired: "?", forwardReports: [{ agentId: loose.agentId }] })).toMatchObject({
      ok: false,
      code: "forbidden",
    });
    expect(update(a.s, a.spec, id, { blockedReason: "等", forwardReports: [{ agentId: ag.agentId, turnId: "trn_nope" }] })).toMatchObject({
      ok: false,
      code: "not_found",
    });
    a.s.run("user", { type: "settings.update", payload: { patch: { dots: { forwardedReportsMax: 1 } } } });
    const two = [{ agentId: ag.agentId }, { agentId: ag.agentId, turnId: ag.turnId }];
    expect(update(a.s, a.spec, id, { blockedReason: "等", forwardReports: two })).toMatchObject({ ok: false, code: "limit_exceeded" });
    expect(update(a.s, a.spec, id, { blockedReason: "等", forwardReports: [{ agentId: ag.agentId }] }).ok).toBe(true);
    expect(deliveriesOf(a.s, a.chief, "forwarded_report")).toHaveLength(1);
  });

  it("超过 forwardedReportMaxChars 截断，写明用 work_order_read 看全文、workOrderId 填这张单", () => {
    const { a, id } = accepted();
    const ag = agentWithReport(a.s, a.spec, a.rootWs, id);
    a.s.run("user", { type: "settings.update", payload: { patch: { dots: { forwardedReportMaxChars: 5 } } } });
    update(a.s, a.spec, id, { status: "failed", result: "没做成", forwardReports: [{ agentId: ag.agentId }] });
    const dl = deliveriesOf(a.s, a.chief, "forwarded_report")[0]!;
    expect(dl.text).toContain("已截断");
    // 总 Dot 的 work_order_read 里 workOrderId 必填：只写 forwardedReport 会先被参数校验挡回去（m2-spec 3.5）。
    expect(dl.text).toContain(`全文可用 work_order_read 查看：workOrderId 填这张任务单 "${id}"，forwardedReport 填 { agentId: "${ag.agentId}", turnId: "${ag.turnId}" }`);
    expect(dl.attrs).toMatchObject({ agent: ag.agentId, turn: ag.turnId, work_order: id, from_dot: a.spec });
  });
});

describe("任务单结束（2.4、3.5）", () => {
  it("交回结果：名下 Agent 归档，通知你 work_order_closed（带 workOrderId）", () => {
    const { a, id } = accepted();
    const ag = agentWithReport(a.s, a.spec, a.rootWs, id);
    update(a.s, a.spec, id, { status: "partially_completed", result: "做了一半" });
    expect(a.s.get("agents", ag.agentId).status).toBe("archived");
    const [n] = notificationsOf(a.s, "work_order_closed");
    expect(n).toMatchObject({ dotId: a.spec, workOrderId: id });
    expect(n!.body).toContain("结果已经交给它");
  });

  it("你交代的单完成时也通知你", () => {
    const a = setupA();
    const id = openOrder(a.s, a.spec);
    update(a.s, a.spec, id, { status: "completed", result: "好了" });
    expect(notificationsOf(a.s, "work_order_closed").map((n) => n.workOrderId)).toEqual([id]);
    expect(deliveriesOf(a.s, a.chief).filter((x) => x.attrs.work_order === id)).toEqual([]);
  });

  it("总 Dot 取消：专业 Dot 收到平台通知和一条 source=dot 的理由；名下 Agent 停下；通知你", () => {
    const { a, id } = accepted();
    const ag = agentWithReport(a.s, a.spec, a.rootWs, id);
    const r = a.s.run("dot", { type: "work_order.cancel", payload: { workOrderId: id, by: "dot", dotId: a.chief, reason: "需求变了" } });
    expect(r.result).toEqual({ workOrderId: id, status: "canceled" });
    expect(wo(a.s, id)).toMatchObject({ status: "canceled", canceledBy: "dot", result: "已取消：需求变了" });
    const notice = deliveriesOf(a.s, a.spec, "platform_notice").filter((x) => x.attrs.work_order === id);
    expect(notice).toHaveLength(1);
    expect(notice[0]!.text).toContain("总 Dot「总管」");
    expect(notice[0]!.text).not.toContain("需求变了");
    const why = deliveriesOf(a.s, a.spec, "work_order_canceled");
    expect(why).toMatchObject([{ source: "dot", text: "需求变了", attrs: { work_order: id, from_dot: a.chief } }]);
    expect(a.s.get("agents", ag.agentId).status).toBe("archived");
    expect(notificationsOf(a.s, "work_order_closed").map((n) => n.workOrderId)).toEqual([id]);
  });

  it("你取消总 Dot 下发的单：总 Dot 也收到一条平台通知；不另发 work_order_closed", () => {
    const { a, id } = accepted();
    a.s.run("user", { type: "work_order.cancel", payload: { workOrderId: id, reason: "我自己来" } });
    const toChief = deliveriesOf(a.s, a.chief, "platform_notice").filter((x) => x.attrs.work_order === id);
    expect(toChief).toHaveLength(1);
    expect(toChief[0]!.text).toContain("原因：我自己来");
    expect(deliveriesOf(a.s, a.spec, "platform_notice").filter((x) => x.attrs.work_order === id)[0]!.text).toContain("用户取消了任务单");
    expect(notificationsOf(a.s, "work_order_closed")).toEqual([]);
  });
});

describe("work_order.open 的 adoptAgentIds（6.3）", () => {
  it("把自己名下、还没挂单的 Agent 挂上；别人的、已挂单的拒绝", () => {
    const a = setupA();
    const loose = agentWithReport(a.s, a.spec, a.rootWs, null);
    const other = agentWithReport(a.s, a.spec2, a.rootWs, null);
    expect(a.s.try("dot", { type: "work_order.open", payload: { dotId: a.spec, title: "接手", adoptAgentIds: [other.agentId] } })).toMatchObject({
      ok: false,
      code: "forbidden",
    });
    const r = a.s.run("dot", { type: "work_order.open", payload: { dotId: a.spec, title: "接手", adoptAgentIds: [loose.agentId] } });
    const id = (r.result as { workOrderId: string }).workOrderId;
    expect(r.result).toEqual({ workOrderId: id, status: "working", adoptedAgentIds: [loose.agentId] });
    expect(a.s.get("agents", loose.agentId).workOrderId).toBe(id);
    expect(a.s.try("dot", { type: "work_order.open", payload: { dotId: a.spec, title: "再接", adoptAgentIds: [loose.agentId] } })).toMatchObject({
      ok: false,
      code: "invalid_state",
    });
    // 没带 adoptAgentIds 时结果和 M1 一样。
    expect(a.s.run("dot", { type: "work_order.open", payload: { dotId: a.spec, title: "新的" } }).result).not.toHaveProperty("adoptedAgentIds");
  });
});
