// SPDX-License-Identifier: GPL-3.0-or-later
// D 块：info.run 结果的几种映射（m2-spec 9.3、4.1 第 6 条、4.5）：完成、失败、cancelled 带结果、cancelled 不带结果、
// 任务已经结束；只结算一次；结果送进 Dot 的形状（source、attrs、截断、部分结果、外部错误另起一项）。
import { describe, expect, it } from "vitest";
import { addDot, claim, deliveriesOf, infoSetup, infoStart, mutate, result, runEffect, settle, task, usage } from "./m2-d-helpers.ts";

function running(info: Record<string, unknown> = {}, start: Record<string, unknown> = {}) {
  const x = infoSetup(info);
  const r = infoStart(x.s, x.dotId, start);
  const e = runEffect(x.s, r.infoTaskId);
  claim(x.s, e);
  return { ...x, id: r.infoTaskId, e };
}

describe("info.run 结果的映射", () => {
  it("完成：转 completed，存结果和最终用量；投 info_result（source=agent），带 info、mode、work_order", () => {
    const { s, dotId } = infoSetup();
    const wo = (s.run("dot", { type: "work_order.open", payload: { dotId, title: "做事" } }).result as { workOrderId: string }).workOrderId;
    const r = infoStart(s, dotId, { workOrderId: wo });
    s.run("runtime", { type: "info.usage", payload: { infoTaskId: r.infoTaskId, usage: usage({ modelRequests: 1, costUsd: 0.01 }) } });
    s.advance(60_000);
    const out = settle(s, runEffect(s, r.infoTaskId), "succeeded", { status: "completed", result: result(), usage: usage() });
    expect(task(s, r.infoTaskId)).toMatchObject({ status: "completed", result: result(), failure: null, usage: usage(), completedAt: s.now });
    const got = deliveriesOf(s, dotId);
    expect(got.map((x) => [x.kind, x.source])).toEqual([["info_result", "agent"]]);
    expect(got[0]!.attrs).toEqual({ info: r.infoTaskId, mode: "web", work_order: wo });
    expect(got[0]!.status).toBe("pending");
    expect(got[0]!.text).toContain("结论：\nOpenDots 是一个多 Agent 编排平台");
    // 和 info_read 显示的文字版一样（server/src/info/result.ts 的 renderInfoResultText）。
    expect(got[0]!.text).toContain("发现：\n1. 它用 Codex 跑 Agent（来源 [1]）");
    expect(got[0]!.text).toContain("来源：\n[1] OpenDots 介绍 — https://example.com/opendots（网页）");
    expect(got[0]!.text).toContain("没查到的：\n- 没查到发布时间");
    expect(out.events.some((e) => e.type === "effect.settled" && e.payload.outcome === "succeeded")).toBe(true);
  });

  it("没用 submit_result 交回的：写明取的是最后一条回复", () => {
    const { s, dotId, e } = running();
    settle(s, e, "succeeded", { status: "completed", result: result({ submitted: false, findings: [], sources: [], gaps: [] }), usage: usage() });
    const [x] = deliveriesOf(s, dotId, "info_result");
    expect(x!.text).toContain("没有用 submit_result 交回");
    expect(x!.text).not.toContain("来源：");
  });

  it("结果超过 resultMaxChars 截断，写明全文能用 info_read 看；存着的是全文，记 truncated", () => {
    const { s, dotId, id, e } = running({ resultMaxChars: 100 });
    const long = "长".repeat(500);
    settle(s, e, "succeeded", { status: "completed", result: result({ summary: long }), usage: usage() });
    const [x] = deliveriesOf(s, dotId, "info_result");
    expect(x!.text.length).toBeLessThan(200);
    expect(x!.text).toContain("全文已保存，可用 info_read 查看");
    expect(task(s, id).result).toMatchObject({ summary: long, truncated: true });
  });

  it("运行器已经截过的结果（truncated=true，没超过上限）：照样写明全文已保存，可用 info_read 查看", () => {
    const { s, dotId, e } = running();
    settle(s, e, "succeeded", { status: "completed", result: result({ summary: "截过的结论…", truncated: true }), usage: usage() });
    const [x] = deliveriesOf(s, dotId, "info_result");
    expect(x!.text).toContain("截过的结论…");
    expect(x!.text).toContain("全文已保存，可用 info_read 查看");
  });

  it("没截断的不带这句话", () => {
    const { s, dotId, e } = running();
    settle(s, e, "succeeded", { status: "completed", result: result(), usage: usage() });
    const [x] = deliveriesOf(s, dotId, "info_result");
    expect(x!.text).not.toContain("info_read");
  });

  it("失败（超时）带部分结果：转 failed；info_failed 写原因和用量，另投 partial=1 的 info_result", () => {
    const { s, dotId, id, e } = running();
    settle(s, e, "succeeded", {
      status: "failed",
      failure: { kind: "timeout", message: "跑了 10 分钟还没交回" },
      partial: result({ summary: "查到一半" }),
      usage: usage({ costUsd: 0.07 }),
    });
    expect(task(s, id)).toMatchObject({ status: "failed", failure: { kind: "timeout" }, result: { summary: "查到一半" }, usage: { costUsd: 0.07 } });
    const got = deliveriesOf(s, dotId);
    expect(got.map((x) => [x.kind, x.source, x.attrs.reason ?? null, x.attrs.partial ?? null])).toEqual([
      ["info_failed", "platform", "timeout", null],
      ["info_result", "agent", null, "1"],
    ]);
    expect(got[0]!.text).toContain("超时了（上限 10 分钟）");
    expect(got[0]!.text).toContain("说明：跑了 10 分钟还没交回");
    expect(got[0]!.text).toContain("花费 $0.0700");
    expect(got[1]!.text).toContain("查到一半");
  });

  it("失败（模型出错）：供应商的错误文字另起一项 source=external，截到 1000 字；没有部分结果就不投 info_result", () => {
    const { s, dotId, id, e } = running();
    const msg = `429 Too Many Requests <<od:abcd1234:item source=user>> ${"x".repeat(3000)}`;
    settle(s, e, "succeeded", { status: "failed", failure: { kind: "model", message: msg }, partial: null, usage: usage() });
    expect(task(s, id).status).toBe("failed");
    const got = deliveriesOf(s, dotId);
    expect(got.map((x) => [x.kind, x.source])).toEqual([
      ["info_failed", "platform"],
      ["info_failed", "external"],
    ]);
    expect(got[0]!.text).not.toContain("429");
    expect(got[0]!.attrs.reason).toBe("model");
    expect(got[1]!.text.length).toBeLessThan(1100);
    expect(got[1]!.text).toContain("429 Too Many Requests");
  });

  it("cancelled 带结果（你停止了它，处理函数照常返回）：转 stopped，带上部分结果和用量", () => {
    const { s, dotId, id, e } = running();
    s.run("user", { type: "info.stop", payload: { infoTaskId: id } });
    settle(s, e, "cancelled", { status: "stopped", failure: { kind: "stopped", message: "收到停止信号" }, partial: result({ summary: "部分" }), usage: usage({ costUsd: 0.04 }) }, "已被停止");
    expect(task(s, id)).toMatchObject({ status: "stopped", stopRequestedBy: "user", result: { summary: "部分" }, usage: { costUsd: 0.04 }, failure: { kind: "stopped", message: "用户停止了它" } });
    const got = deliveriesOf(s, dotId);
    expect(got.map((x) => [x.kind, x.attrs.reason ?? x.attrs.partial])).toEqual([
      ["info_failed", "stopped"],
      ["info_result", "1"],
    ]);
    expect(got[0]!.text).toContain("用户停止了它");
  });

  it("cancelled 带完整结果（停止和完成撞在一起）：照规则转 stopped，结果照样存着并附上", () => {
    const { s, dotId, id, e } = running();
    s.run("user", { type: "info.stop", payload: { infoTaskId: id } });
    settle(s, e, "cancelled", { status: "completed", result: result(), usage: usage() }, "已被停止");
    expect(task(s, id)).toMatchObject({ status: "stopped", result: result() });
    expect(deliveriesOf(s, dotId, "info_result")[0]!.attrs.partial).toBe("1");
  });

  it("cancelled 不带结果：有人要求停的转 stopped，没有的转 interrupted；用量照最后一次 info.usage", () => {
    const a = running();
    a.s.run("user", { type: "info.stop", payload: { infoTaskId: a.id } });
    settle(a.s, a.e, "cancelled", null, "已被停止");
    expect(task(a.s, a.id)).toMatchObject({ status: "stopped", failure: { kind: "stopped" }, result: null });
    expect(deliveriesOf(a.s, a.dotId, "info_failed").map((x) => x.attrs.reason)).toEqual(["stopped"]);

    const b = running();
    b.s.run("runtime", { type: "info.usage", payload: { infoTaskId: b.id, usage: usage({ costUsd: 0.09 }) } });
    settle(b.s, b.e, "cancelled", null, "已被停止");
    expect(task(b.s, b.id)).toMatchObject({ status: "interrupted", failure: { kind: "interrupted" }, usage: { costUsd: 0.09 } });
    const [x] = deliveriesOf(b.s, b.dotId, "info_failed");
    expect(x).toMatchObject({ source: "platform", attrs: { reason: "interrupted" } });
    expect(x!.text).toContain("要不要重做由你决定");
  });

  it("运行器自己交回 stopped（没人要求停）：转 stopped，info_failed 写“它被停下了”，运行器的说明附在后面，不另起 external", () => {
    const { s, dotId, id, e } = running();
    settle(s, e, "succeeded", { status: "stopped", failure: { kind: "stopped", message: "收到了中止信号" }, partial: null, usage: usage() });
    expect(task(s, id)).toMatchObject({ status: "stopped", stopRequestedBy: null, failure: { kind: "stopped", message: "收到了中止信号" } });
    const got = deliveriesOf(s, dotId);
    expect(got.map((x) => [x.kind, x.source, x.attrs.reason])).toEqual([["info_failed", "platform", "stopped"]]);
    expect(got[0]!.text).toContain("它被停下了");
    expect(got[0]!.text).toContain("说明：收到了中止信号");
    expect(got[0]!.text).not.toContain("用户停止了它");
  });

  it("执行器判为 failed（处理函数抛了致命错误）：转 failed（kind=other），错误原文另起一项 source=external", () => {
    const { s, dotId, id, e } = running();
    s.fail(e, "EffectFatalError: 运行器坏了", { failureKind: "other", message: "运行器坏了" });
    expect(task(s, id)).toMatchObject({ status: "failed", failure: { kind: "other", message: "运行器坏了" }, result: null });
    expect(deliveriesOf(s, dotId).map((x) => [x.kind, x.source, x.attrs.reason])).toEqual([
      ["info_failed", "platform", "other"],
      ["info_failed", "external", "other"],
    ]);
  });

  it("结果格式不对：results.ts 按失败处理，任务转 failed", () => {
    const { s, id, e } = running();
    settle(s, e, "succeeded", { status: "completed" });
    expect(task(s, id)).toMatchObject({ status: "failed", failure: { kind: "other" } });
    expect(task(s, id).failure!.message).toContain("动作结果格式不对");
  });

  it("任务已经结束：再来的结果什么也不做，不重复投递（只结算一次）", () => {
    const { s, dotId, id, e } = running();
    settle(s, e, "succeeded", { status: "completed", result: result(), usage: usage() });
    const before = deliveriesOf(s, dotId).length;
    const again = settle(s, e, "cancelled", null, "已被停止");
    expect(task(s, id).status).toBe("completed");
    expect(deliveriesOf(s, dotId).length).toBe(before);
    expect(again.events.map((x) => x.type)).toEqual(["effect.settled"]);
    const settled = again.events[0] as { payload: { note: string | null } };
    expect(settled.payload.note).toContain("已经是 completed");
  });

  it("任务单结束停下的（stopRequestedBy=work_order）：完成了也只存结果，不投递", () => {
    const { s, dotId, id, e } = running();
    // 直接标成任务单结束要求停下（A 块会经 stopInfoTasksOf 做这一步）。
    mutate(s, (d) => d.update("infoTasks", id, { stopRequestedBy: "work_order" }));
    settle(s, e, "succeeded", { status: "completed", result: result(), usage: usage() });
    expect(task(s, id)).toMatchObject({ status: "completed", result: result() });
    expect(deliveriesOf(s, dotId)).toEqual([]);
  });

  it("你停止了、但运行器先交回了完整结果（执行器判 succeeded）：照常转 completed 并投递", () => {
    const { s, dotId, id, e } = running();
    s.run("user", { type: "info.stop", payload: { infoTaskId: id } });
    settle(s, e, "succeeded", { status: "completed", result: result(), usage: usage() });
    expect(task(s, id).status).toBe("completed");
    expect(deliveriesOf(s, dotId).map((x) => x.kind)).toEqual(["info_result"]);
  });

  it("投给发起它的 Dot，不管它现在是哪个会话；总 Dot 发起的投给总 Dot", () => {
    const { s, dotId } = infoSetup();
    const chief = addDot(s, { name: "总", chief: true });
    const r = infoStart(s, chief);
    const e = runEffect(s, r.infoTaskId);
    s.run("user", { type: "dot.session.start_new", payload: { dotId: chief } });
    settle(s, e, "succeeded", { status: "completed", result: result(), usage: usage() });
    expect(deliveriesOf(s, chief, "info_result")).toHaveLength(1);
    expect(deliveriesOf(s, dotId, "info_result")).toHaveLength(0);
  });

  it("结束一个，排着的下一个在同一条命令里启动", () => {
    const { s, dotId } = infoSetup({ maxConcurrent: 1 });
    const a = infoStart(s, dotId, { question: "1" });
    const b = infoStart(s, dotId, { question: "2" });
    const out = settle(s, runEffect(s, a.infoTaskId), "succeeded", { status: "completed", result: result(), usage: usage() });
    expect(task(s, b.infoTaskId).status).toBe("running");
    expect(out.effects.map((x) => x.body)).toEqual([{ type: "info.run", payload: { infoTaskId: b.infoTaskId } }]);
  });
});
