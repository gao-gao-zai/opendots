// SPDX-License-Identifier: GPL-3.0-or-later
// D 块：重启对账里的信息搜集任务（m2-spec 4.8、7.8 第 1 条、场景 57 的决策函数部分）。
import { describe, expect, it } from "vitest";
import { infoCostOf } from "../src/handlers/info.ts";
import { claim, deliveriesOf, infoSetup, infoStart, mutate, result, runEffect, settle, task, usage } from "./m2-d-helpers.ts";

function restart(s: ReturnType<typeof infoSetup>["s"], firstStart = false) {
  return s.run("startup", { type: "runtime.reconcile", payload: { startedAt: s.now, firstStart } });
}

function summary(s: ReturnType<typeof infoSetup>["s"]): string {
  const n = s.state.find("notifications", { kind: "restart_summary" });
  expect(n).toHaveLength(1);
  return n[0]!.body;
}

describe("重启对账：信息搜集任务（4.8）", () => {
  it("running 的转 interrupted：取消 info.run，Dot 收到 info_failed（reason=interrupted），重启摘要里写着；用量照旧计入日花费", () => {
    const { s, dotId } = infoSetup();
    const r = infoStart(s, dotId, { question: "查一下\n多行的问题" });
    const e = runEffect(s, r.infoTaskId);
    claim(s, e);
    s.run("runtime", { type: "info.usage", payload: { infoTaskId: r.infoTaskId, usage: usage({ costUsd: 0.12 }) } });
    restart(s);
    expect(s.state.effectRows.get(e.effectId)!.status).toBe("cancelled");
    expect(task(s, r.infoTaskId)).toMatchObject({ status: "interrupted", failure: { kind: "interrupted" }, usage: { costUsd: 0.12 }, completedAt: s.now });
    const failed = deliveriesOf(s, dotId, "info_failed");
    expect(failed).toHaveLength(1);
    expect(failed[0]).toMatchObject({ source: "platform", attrs: { info: r.infoTaskId, mode: "web", reason: "interrupted" } });
    expect(failed[0]!.text).toContain("平台重启时它还在跑");
    expect(failed[0]!.text).toContain("要不要重做由你决定");
    const body = summary(s);
    expect(body).toContain("信息搜集：");
    expect(body).toContain(`「查一下 多行的问题」（${r.infoTaskId}，小点，联网）：被中断`);
    expect(infoCostOf(s.state, dotId, { from: "2000-01-01T00:00:00.000Z", to: "2100-01-01T00:00:00.000Z" })).toBeCloseTo(0.12);
  });

  it("你停止过、还没停下的转 stopped：Dot 收到 reason=stopped，不说要不要重做；摘要里写“你停止了它”", () => {
    const { s, dotId } = infoSetup();
    const r = infoStart(s, dotId);
    claim(s, runEffect(s, r.infoTaskId));
    s.run("user", { type: "info.stop", payload: { infoTaskId: r.infoTaskId } });
    restart(s);
    expect(task(s, r.infoTaskId)).toMatchObject({ status: "stopped", stopRequestedBy: "user", failure: { kind: "stopped" } });
    const failed = deliveriesOf(s, dotId, "info_failed");
    expect(failed.map((x) => x.attrs.reason)).toEqual(["stopped"]);
    expect(failed[0]!.text).toContain("用户停止了它");
    expect(failed[0]!.text).not.toContain("要不要重做");
    expect(summary(s)).toContain("你停止了它");
  });

  it("任务单结束要求停下的转 stopped，不投递，摘要里写着", () => {
    const { s, dotId } = infoSetup();
    const r = infoStart(s, dotId);
    claim(s, runEffect(s, r.infoTaskId));
    mutate(s, (d) => d.update("infoTasks", r.infoTaskId, { stopRequestedBy: "work_order" }));
    restart(s);
    expect(task(s, r.infoTaskId).status).toBe("stopped");
    expect(deliveriesOf(s, dotId, "info_failed")).toHaveLength(0);
    expect(summary(s)).toContain("任务单已经结束");
  });

  it("对账之后执行器再来的 cancelled 结果：任务已经结束，不重复投递", () => {
    const { s, dotId } = infoSetup();
    const r = infoStart(s, dotId);
    const e = runEffect(s, r.infoTaskId);
    claim(s, e);
    restart(s);
    const before = deliveriesOf(s, dotId).length;
    settle(s, e, "cancelled", null, "已被停止");
    settle(s, e, "cancelled", { status: "stopped", failure: { kind: "stopped", message: "x" }, partial: result(), usage: usage() }, "已被停止");
    expect(deliveriesOf(s, dotId).length).toBe(before);
    expect(task(s, r.infoTaskId).status).toBe("interrupted");
  });

  it("queued 的照常启动、awaiting_approval 的照常等批准；腾出来的名额在对账这条命令里就用上", () => {
    const { s, dotId } = infoSetup({ maxConcurrent: 1 });
    const live = infoStart(s, dotId, { question: "在跑" });
    claim(s, runEffect(s, live.infoTaskId));
    s.advance(1);
    const queued = infoStart(s, dotId, { question: "排着" });
    s.run("user", { type: "settings.update", payload: { patch: { info: { webRequiresApproval: true } } } });
    const waiting = infoStart(s, dotId, { question: "等批准" });
    const out = restart(s);
    expect(task(s, live.infoTaskId).status).toBe("interrupted");
    expect(task(s, queued.infoTaskId).status).toBe("running");
    expect(out.effects.map((x) => x.body)).toEqual([{ type: "info.run", payload: { infoTaskId: queued.infoTaskId } }]);
    expect(task(s, waiting.infoTaskId).status).toBe("awaiting_approval");
    expect(s.get("requests", task(s, waiting.infoTaskId).approvalRequestId!).status).toBe("pending");
  });

  it("全新的数据目录第一次启动：照样对账，不写重启摘要；没有信息搜集任务时摘要和 M1 一样", () => {
    const a = infoSetup();
    const r = infoStart(a.s, a.dotId);
    claim(a.s, runEffect(a.s, r.infoTaskId));
    restart(a.s, true);
    expect(task(a.s, r.infoTaskId).status).toBe("interrupted");
    expect(a.s.state.find("notifications", { kind: "restart_summary" })).toHaveLength(0);

    const b = infoSetup();
    restart(b.s);
    expect(summary(b.s)).not.toContain("信息搜集");
  });
});
