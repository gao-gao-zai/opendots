// SPDX-License-Identifier: GPL-3.0-or-later
// E2 块：里程碑 2 新工具到命令的映射（m2-spec 3.2、9.3"工具到命令的映射"）。
import { describe, expect, test } from "vitest";
import { ChiefDotTools, CommandBody, SpecialistDotTools } from "@opendots/contracts";
import { MEMO_TOOLS, MUTATING_TOOLS, isMutatingTool, parseToolParams, toolCommand } from "./tools.ts";

const EMPTY_REFS = { branches: [], commits: [], paths: [], agentIds: [] };

function accepted(body: CommandBody): CommandBody {
  const r = CommandBody.safeParse(body);
  expect(r.success, r.success ? "" : JSON.stringify(r.error.issues)).toBe(true);
  return body;
}

describe("新的改状态工具（m2-spec 3.2）", () => {
  test("五个新工具都算改状态的工具，查询工具不算", () => {
    for (const n of ["dot_send", "info_search", "work_order_create", "work_order_cancel", "dot_propose"]) expect(isMutatingTool(n)).toBe(true);
    for (const n of ["work_order_list", "dot_list", "dot_status", "info_read", "capabilities"]) expect(isMutatingTool(n)).toBe(false);
    // 每个改状态的工具至少在一种身份的表里；总 Dot 的三个只在总 Dot 的表里。
    for (const n of MUTATING_TOOLS) expect(Object.hasOwn(SpecialistDotTools, n) || Object.hasOwn(ChiefDotTools, n)).toBe(true);
    for (const n of ["work_order_create", "work_order_cancel", "dot_propose"]) {
      expect(Object.hasOwn(ChiefDotTools, n)).toBe(true);
      expect(Object.hasOwn(SpecialistDotTools, n)).toBe(false);
    }
  });

  test("dot_send → dot.mail.send：可选参数补默认值，转交报告没写 turnId 就不带", () => {
    const min = accepted(toolCommand("dot_send", "dot_1", { toDotId: "dot_2", kind: "help", title: "求助", body: "帮我看看" }));
    expect(min).toEqual({
      type: "dot.mail.send",
      payload: {
        dotId: "dot_1",
        toDotId: "dot_2",
        kind: "help",
        title: "求助",
        body: "帮我看看",
        workOrderId: null,
        decisionsNeeded: [],
        refs: EMPTY_REFS,
        forwardReports: [],
        replyToMailId: null,
      },
    });
    const full = accepted(
      toolCommand("dot_send", "dot_1", {
        toDotId: "dot_9",
        kind: "notice",
        title: "通知",
        body: "做完了",
        workOrderId: "wo_1",
        decisionsNeeded: ["要不要上线？"],
        refs: { branches: ["feat/x"] },
        forwardReports: [{ agentId: "ag_1" }, { agentId: "ag_2", turnId: "tu_2" }],
        replyToMailId: "mail_1",
      }),
    );
    expect(full.payload).toMatchObject({
      workOrderId: "wo_1",
      decisionsNeeded: ["要不要上线？"],
      refs: { ...EMPTY_REFS, branches: ["feat/x"] },
      forwardReports: [{ agentId: "ag_1" }, { agentId: "ag_2", turnId: "tu_2" }],
      replyToMailId: "mail_1",
    });
    expect((full.payload as { forwardReports: object[] }).forwardReports[0]).not.toHaveProperty("turnId");
  });

  test("info_search → info.start", () => {
    expect(accepted(toolCommand("info_search", "dot_1", { mode: "web", question: "查一下 X 的最新版本" }))).toEqual({
      type: "info.start",
      payload: { dotId: "dot_1", mode: "web", question: "查一下 X 的最新版本", workspaceIds: [], paths: [], workOrderId: null, dedupeKey: null },
    });
    const local = accepted(
      toolCommand("info_search", "dot_1", { mode: "local", question: "q", workspaceIds: ["ws_1"], paths: ["src/**"], workOrderId: "wo_1", dedupeKey: "k" }),
    );
    expect(local.payload).toMatchObject({ workspaceIds: ["ws_1"], paths: ["src/**"], workOrderId: "wo_1", dedupeKey: "k" });
  });

  test("work_order_create → work_order.create：dotId 是下单的总 Dot", () => {
    expect(
      accepted(toolCommand("work_order_create", "dot_chief", { toDotId: "dot_2", title: "做登录页", description: "要好看", acceptanceCriteria: "能登录" })),
    ).toEqual({
      type: "work_order.create",
      payload: {
        dotId: "dot_chief",
        toDotId: "dot_2",
        title: "做登录页",
        description: "要好看",
        acceptanceCriteria: "能登录",
        decisionsNeeded: [],
        refs: EMPTY_REFS,
        deadline: null,
        dedupeKey: null,
        basedOnWorkOrderId: null,
      },
    });
    const full = accepted(
      toolCommand("work_order_create", "dot_chief", {
        toDotId: "dot_2",
        title: "返工",
        description: "d",
        acceptanceCriteria: "a",
        decisionsNeeded: ["q"],
        refs: { commits: ["abc"] },
        deadline: "2026-11-20T18:00:00+08:00",
        dedupeKey: "k1",
        basedOnWorkOrderId: "wo_0",
      }),
    );
    expect(full.payload).toMatchObject({ deadline: "2026-11-20T18:00:00+08:00", dedupeKey: "k1", basedOnWorkOrderId: "wo_0", refs: { ...EMPTY_REFS, commits: ["abc"] } });
  });

  test("work_order_cancel → work_order.cancel：by 固定为 dot，dotId 是调用方", () => {
    expect(accepted(toolCommand("work_order_cancel", "dot_chief", { workOrderId: "wo_1", reason: "不做了" }))).toEqual({
      type: "work_order.cancel",
      payload: { workOrderId: "wo_1", reason: "不做了", by: "dot", dotId: "dot_chief" },
    });
    // 参数里写 by 也没用：工具的参数里没有它。
    const body = toolCommand("work_order_cancel", "dot_chief", { workOrderId: "wo_1", reason: "r", by: "user" });
    expect((body.payload as { by: string }).by).toBe("dot");
  });

  test("dot_propose → dot.propose", () => {
    expect(accepted(toolCommand("dot_propose", "dot_chief", { name: "后端 Dot", charter: "负责后端", reason: "没人管后端" }))).toEqual({
      type: "dot.propose",
      payload: { dotId: "dot_chief", name: "后端 Dot", charter: "负责后端", projectIds: [], reason: "没人管后端" },
    });
    expect(toolCommand("dot_propose", "dot_chief", { name: "n", charter: "c", reason: "r", projectIds: ["prj_1"] }).payload).toMatchObject({
      projectIds: ["prj_1"],
    });
  });

  test("总 Dot 的工具缺必填参数时报中文说明", () => {
    expect(() => toolCommand("work_order_create", "dot_chief", { toDotId: "dot_2", title: "t" })).toThrow(/参数不对：/);
    expect(() => toolCommand("work_order_cancel", "dot_chief", { workOrderId: "wo_1" })).toThrow(/reason/);
  });
});

describe("work_order_update、work_order_open 的新参数（m2-spec 3.2）", () => {
  test("新参数照传；没写的不带，旧的调法命令和 M1 一样", () => {
    expect(toolCommand("work_order_update", "dot_1", { workOrderId: "wo_1", progress: "一半了" })).toEqual({
      type: "work_order.update",
      payload: { dotId: "dot_1", workOrderId: "wo_1", progress: "一半了" },
    });
    const body = accepted(
      toolCommand("work_order_update", "dot_1", {
        workOrderId: "wo_1",
        status: "rejected",
        rejectReason: "不归我管",
        decisionsNeeded: ["给谁？"],
        refs: { paths: ["docs/a.md"] },
        forwardReports: [{ agentId: "ag_1" }],
      }),
    );
    expect(body.payload).toEqual({
      dotId: "dot_1",
      workOrderId: "wo_1",
      status: "rejected",
      rejectReason: "不归我管",
      decisionsNeeded: ["给谁？"],
      refs: { ...EMPTY_REFS, paths: ["docs/a.md"] },
      forwardReports: [{ agentId: "ag_1" }],
    });
  });

  test("blockedReason 写 null 是清掉，照样传下去", () => {
    expect(toolCommand("work_order_update", "dot_1", { workOrderId: "wo_1", blockedReason: "等审批" }).payload).toMatchObject({ blockedReason: "等审批" });
    const cleared = accepted(toolCommand("work_order_update", "dot_1", { workOrderId: "wo_1", blockedReason: null }));
    expect(cleared.payload).toHaveProperty("blockedReason", null);
  });

  test("work_order_open 带 adoptAgentIds，没写是空数组", () => {
    expect(toolCommand("work_order_open", "dot_1", { title: "t" }).payload).toMatchObject({ adoptAgentIds: [] });
    expect(accepted(toolCommand("work_order_open", "dot_1", { title: "t", adoptAgentIds: ["ag_1"] })).payload).toMatchObject({ adoptAgentIds: ["ag_1"] });
  });
});

describe("查询工具的分类（D-140、m2-spec 3.2）", () => {
  test("总 Dot 的查询工具都能缓存；capabilities 不缓存", () => {
    for (const n of ["agent_list", "work_order_read", "work_order_list", "dot_list", "dot_status", "info_read"]) expect(MEMO_TOOLS).toContain(n);
    expect(MEMO_TOOLS).not.toContain("capabilities");
    expect(MEMO_TOOLS).not.toContain("workspace_read");
  });

  test("总 Dot 的 work_order_read 不带编号：报错并指向 work_order_list", () => {
    expect(() => parseToolParams("chief", "work_order_read", {})).toThrow(/work_order_list/);
    // 专业 Dot 不带编号照样能过（列出在办的，M1）。
    expect(parseToolParams("specialist", "work_order_read", {})).toEqual({});
    expect(parseToolParams("chief", "work_order_read", { workOrderId: "wo_1", forwardedReport: { agentId: "ag_1", turnId: "tu_1" }, page: 2 })).toEqual({
      workOrderId: "wo_1",
      forwardedReport: { agentId: "ag_1", turnId: "tu_1" },
      page: 2,
    });
  });
});
