// SPDX-License-Identifier: GPL-3.0-or-later
// 场景 66（m2-spec 9.2）：全文和原单。信息搜集结果超过 8000 字时，送进 Dot 的是前一部分，info_read 能分页看全文；
// 改派后，接手的专业 Dot 用 work_order_read 能看原单的结果和转交的报告，看不到原单的计划（3.2、4.5，第 12 节第 28 题）。
import { afterEach, describe, expect, it, vi } from "vitest";
import { Scenario, envelopeItems, type FakeAgentSession, type TurnScript } from "../src/index.ts";
import { dotItems } from "./helpers/g5-agents-info2.ts";

vi.setConfig({ testTimeout: 120_000 });

let s: Scenario | null = null;
afterEach(async () => {
  await s?.close();
  s = null;
});

const TRUNCATED_NOTE = "（结果超过 8000 字的上限，已截断。全文已保存，可用 info_read 查看）";

/** 约 4.5 万字、没有换行的结论：每段带编号，接得上才算没丢字；结尾有记号。 */
function longSummary(): string {
  const parts: string[] = [];
  for (let i = 0; i < 2400; i++) parts.push(`第${String(i).padStart(4, "0")}段：调查记录的正文写在这里。`);
  return `${parts.join("")}【全文结尾】`;
}

describe("场景 66：全文和原单", () => {
  it("场景 66：信息搜集结果超过 8000 字：送进 Dot 的是前一部分并写明已截断，info_read 分页能看全文", async () => {
    s = await Scenario.create();
    const sc = s;
    await sc.info.enable({ sources: [] });
    const summary = longSummary();
    expect(summary.length).toBeGreaterThan(40_000);
    sc.info.model.when("长问题").submit({ summary });
    const id = (await sc.info.start("长问题：把 opendots 的历史全部整理一遍")).infoTaskId;
    await sc.settle();
    expect(sc.info.task(id).status).toBe("completed");

    // 全文另存在任务目录里（result.md），一个字不少。
    const full = sc.info.resultFiles(id)!.text;
    expect(full).toBe(`结论：\n${summary}`);

    // 送进 Dot 的是前 8000 字，后面写明截断了、可以用 info_read 看全文。
    const ds = sc.deliveries({ kind: "info_result" }).filter((d) => d.attrs.info === id);
    expect(ds).toHaveLength(1);
    expect(ds[0]!.source).toBe("agent");
    expect(ds[0]!.text).toBe(`${full.slice(0, 8000)}…\n${TRUNCATED_NOTE}`);
    expect(ds[0]!.text).not.toContain("【全文结尾】");
    const got = dotItems(sc, sc.dotId).filter((i) => i.kind === "info_result" && i.attrs.info === id);
    expect(got).toHaveLength(1);
    expect(got[0]!.source).toBe("agent");
    expect(got[0]!.text).toBe(ds[0]!.text);
    expect(sc.info.task(id).result?.truncated).toBe(true);

    // info_read：每页约 3 万字，两页拼起来就是全文。
    const p1 = await sc.dotTool<{ text: string }>("info_read", { infoTaskId: id });
    expect(p1.text).toContain(`信息搜集 ${id}（web，completed）`);
    expect(p1.text).toContain("（第 1/2 页，下一页请带 page=2）");
    const r1 = envelopeItems(p1.text).filter((i) => i.kind === "info_result");
    expect(r1).toHaveLength(1);
    expect(r1[0]!.source).toBe("agent");
    expect(r1[0]!.attrs.info).toBe(id);
    expect(r1[0]!.text).toBe(full.slice(0, 30_000));

    const p2 = await sc.dotTool<{ text: string }>("info_read", { infoTaskId: id, page: 2 });
    expect(p2.text).toContain("（第 2/2 页，已经是最后一页）");
    const r2 = envelopeItems(p2.text).filter((i) => i.kind === "info_result");
    expect(r2).toHaveLength(1);
    expect(r2[0]!.source).toBe("agent");
    expect(r1[0]!.text + r2[0]!.text).toBe(full);
    expect(r2[0]!.text.endsWith("【全文结尾】")).toBe(true);

    const p3 = await sc.dotTool<{ text: string }>("info_read", { infoTaskId: id, page: 3 });
    expect(p3.text).toContain("只有 2 页，没有第 3 页");
  });

  it("场景 66：改派后，接手的专业 Dot 用 work_order_read 能看原单的结果和转交的报告，看不到原单的计划", async () => {
    const REPORT = "排查结果：登录失败是因为会话 Cookie 的 SameSite 设错了。改了一半，剩下的回调页还没动。";
    const script: TurnScript = async (sess: FakeAgentSession) => {
      sess.message("查完了。");
      await sess.submitReport({ status: "partial", summary: REPORT });
      sess.endTurn("completed");
    };
    s = await Scenario.create({
      chief: true,
      script,
      dots: [
        { key: "a", name: "甲点", charter: "管登录模块" },
        { key: "b", name: "乙点", charter: "管前端页面" },
      ],
    });
    const sc = s;
    const a = sc.dots.a!;
    const b = sc.dots.b!;
    const root = sc.find("workspaces", { kind: "project_root" })[0]!.id;

    // 总 Dot 给甲点下原单；甲点接受、定计划、派 Agent、交回部分结果并转交 Agent 的报告。
    const wo1 = await sc.issueWorkOrder({
      title: "修好登录",
      toDotId: a,
      description: "原单的说明：只给办理方看",
      acceptanceCriteria: "原单的验收标准：登录能用",
    });
    await sc.dotTool("work_order_update", { workOrderId: wo1.workOrderId, status: "working", progress: "原单的进度：开始排查" }, { dotId: a });
    await sc.dotTool(
      "plan_update",
      { workOrderId: wo1.workOrderId, steps: [{ title: "原单计划第一步：查日志" }, { title: "原单计划第二步：改回调页" }] },
      { dotId: a },
    );
    await sc.dotTool(
      "agent_spawn",
      { title: "查登录", brief: "查登录失败的原因。完成后用 submit_report 汇报。", workspaceId: root, preset: "read_only", workOrderId: wo1.workOrderId },
      { dotId: a },
    );
    const agent = sc.one("agents", { title: "查登录" });
    await sc.until("Agent 交回汇报", () => sc.get("agents", agent.id).status === "completed");
    const turn = sc.one("agentTurns", { agentId: agent.id });
    await sc.dotTool(
      "work_order_update",
      {
        workOrderId: wo1.workOrderId,
        status: "partially_completed",
        result: "原单的结果：Cookie 已修，回调页没改",
        forwardReports: [{ agentId: agent.id, turnId: turn.id }],
      },
      { dotId: a },
    );
    expect(sc.get("workOrders", wo1.workOrderId).status).toBe("partially_completed");

    // 办理方自己看原单：计划、说明都在（下面对照接手方看不到的就是这些）。
    const own = await sc.dotTool<{ text: string }>("work_order_read", { workOrderId: wo1.workOrderId }, { dotId: a });
    expect(own.text).toContain("原单计划第一步：查日志");
    expect(own.text).toContain("原单的说明：只给办理方看");

    // 总 Dot 改派：开新单给乙点，引用原单。
    const wo2 = await sc.issueWorkOrder({ title: "接着修好登录", toDotId: b, basedOnWorkOrderId: wo1.workOrderId, acceptanceCriteria: "回调页也改好" });
    expect(sc.get("workOrders", wo2.workOrderId).basedOnWorkOrderId).toBe(wo1.workOrderId);
    const mine = await sc.dotTool<{ text: string }>("work_order_read", { workOrderId: wo2.workOrderId }, { dotId: b });
    expect(mine.text).toContain(`引用的原单：${wo1.workOrderId}（可以用 work_order_read 查看）`);

    // 接手方看原单：结果和转交的报告清单在，计划、说明、验收标准、进度都看不到。
    const origin = await sc.dotTool<{ text: string }>("work_order_read", { workOrderId: wo1.workOrderId }, { dotId: b });
    const text = origin.text;
    expect(text).toContain("（这是你办理的任务单引用的原单：只能看结果、待决策问题、引用和转交的报告）");
    expect(text).toContain("结果：原单的结果：Cookie 已修，回调页没改");
    expect(text).toContain("转交的报告（1 份，读全文请带 forwardedReport: { agentId, turnId }）：");
    expect(text).toContain(`- Agent ${agent.id} 第 ${turn.ordinal} 轮（turnId ${turn.id}）`);
    expect(text).not.toContain("原单计划第一步");
    expect(text).not.toContain("原单计划第二步");
    expect(text).not.toContain("计划：");
    expect(text).not.toContain("计划进度");
    expect(text).not.toContain("原单的说明");
    expect(text).not.toContain("原单的验收标准");
    expect(text).not.toContain("原单的进度");
    const originItems = envelopeItems(text);
    expect(originItems.length).toBeGreaterThan(0);
    expect(originItems.every((i) => i.kind === "work_order_origin" && i.attrs.work_order === wo1.workOrderId)).toBe(true);
    expect(originItems.find((i) => i.text.includes("结果：原单的结果"))!.source).toBe("dot");

    // 转交的报告能读全文（source=agent）。
    const rep = await sc.dotTool<{ text: string }>(
      "work_order_read",
      { workOrderId: wo1.workOrderId, forwardedReport: { agentId: agent.id, turnId: turn.id } },
      { dotId: b },
    );
    const repItems = envelopeItems(rep.text).filter((i) => i.kind === "forwarded_report");
    expect(repItems).toHaveLength(1);
    expect(repItems[0]!.source).toBe("agent");
    expect(repItems[0]!.attrs).toMatchObject({ agent: agent.id, turn: turn.id, work_order: wo1.workOrderId });
    expect(repItems[0]!.text).toContain(REPORT);
  });
});
