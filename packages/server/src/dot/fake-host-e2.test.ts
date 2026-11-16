// SPDX-License-Identifier: GPL-3.0-or-later
// E2 块：假宿主的身份检查（m2-spec 3.2"平台怎么强制"第 2 层的简化版），和总 Dot 下单、取消、专业 Dot 更新任务单的最少语义。
// Dot 的单元测试靠它代替 core 的决策函数，这里核对它和 core 的规则一致。
import { beforeEach, describe, expect, test } from "vitest";
import type { CommandOutcome } from "@opendots/contracts";
import { toolCommand } from "./tools.ts";
import { FakeHost } from "./testing/fake-host.ts";
import { addAgent, addDot, addTurn, addWorkOrder } from "./testing/e2-fixtures.ts";

let host: FakeHost;
let chief: string;
let s1: string;
let s2: string;

beforeEach(() => {
  host = new FakeHost();
  chief = addDot(host, { name: "总 Dot", role: "chief" });
  s1 = addDot(host, { name: "前端 Dot" });
  s2 = addDot(host, { name: "后端 Dot" });
});

function rejected(out: CommandOutcome, code: string, message?: RegExp): void {
  expect(out.status).toBe("rejected");
  if (out.status !== "rejected") return;
  expect(out.code).toBe(code);
  if (message) expect(out.message).toMatch(message);
}

function ok(out: CommandOutcome): unknown {
  if (out.status !== "accepted") throw new Error(`被拒绝：${out.code} ${out.message}`);
  return out.result;
}

/** 走工具 → 命令的映射，以 Dot 的身份提交（和运行时一样）。 */
function tool(dotId: string, name: Parameters<typeof toolCommand>[0], params: unknown): CommandOutcome {
  const body = toolCommand(name, dotId, params);
  return host.runAsDot(dotId, body.type, body.payload);
}

describe("谁能发哪条命令", () => {
  test("只许用户发的命令：Dot 和运行时发都 forbidden", () => {
    rejected(host.runAsDot(s1, "dot.update", { dotId: s1, charter: "改职责" }), "forbidden", /只能由用户发/);
    rejected(host.run("dot.message.send", { dotId: s1, text: "x" }, "runtime"), "forbidden", /只能由用户发/);
    ok(host.run("dot.message.send", { dotId: s1, text: "x" }));
  });

  test("Dot 只能发 Dot 能发的命令", () => {
    rejected(host.runAsDot(s1, "dot.pause", { dotId: s1 }), "forbidden", /Dot 不能提交这条命令/);
  });

  test("actor=dot 的命令编号必须来自它的当前会话；载荷里的 dotId 必须是自己", () => {
    rejected(host.run("dot.ask_user", { dotId: s1, question: "q" }, "dot"), "forbidden", /必须来自它的会话/);
    rejected(host.runAsDot(s1, "dot.ask_user", { dotId: s2, question: "q" }), "forbidden", /不是调用方自己/);
    const noSession = addDot(host, { name: "没会话", toolsetVersion: null });
    rejected(host.runAsDot(noSession, "dot.ask_user", { dotId: noSession, question: "q" }), "forbidden", /找不到这个调用所属的会话/);
    // 正在换会话、旧会话的调用：conflict（m1-spec 3.8）。
    const old = host.dot(s1).currentSessionId!;
    host.mutate((d) => d.update("dots", s1, { rotating: true }));
    rejected(host.runAsDot(s1, "dot.ask_user", { dotId: s1, question: "q" }), "conflict", /正在换会话/);
    host.mutate((d) => d.update("dots", s1, { rotating: false, currentSessionId: "dsess_new" }));
    host.mutate((d) => d.put("dotSessions", { ...d.get("dotSessions", old)!, id: "dsess_new" }));
    rejected(host.process({ commandId: `cmd:dot:${old}:1:0`, actor: "dot", issuedAt: host.clock.now(), body: { type: "dot.ask_user", payload: { dotId: s1, question: "q", options: [], workOrderId: null } } }), "conflict", /已经结束的会话/);
  });

  test("按身份分的命令：总 Dot 不派 Agent、不办任务单；专业 Dot 不能下单、取消、建议新建 Dot", () => {
    rejected(tool(chief, "agent_spawn", { title: "t", brief: "b", workspaceId: "ws_1", preset: "read_only" }), "forbidden", /总 Dot 不能这样做/);
    rejected(tool(chief, "work_order_open", { title: "t" }), "forbidden", /总 Dot 不能这样做/);
    rejected(tool(s1, "work_order_create", { toDotId: s2, title: "t", description: "d", acceptanceCriteria: "a" }), "forbidden", /只有总 Dot 能这样做/);
    rejected(tool(s1, "dot_propose", { name: "n", charter: "c", reason: "r" }), "forbidden", /只有总 Dot 能这样做/);
    // 不是 Dot 发的，看载荷里 dotId 指的 Dot。
    rejected(host.run("work_order.open", { dotId: chief, title: "t" }), "forbidden", /总 Dot 不能这样做/);
    // 两种都行的。
    ok(tool(chief, "ask_user", { question: "要不要新建一个 Dot？" }));
    ok(tool(chief, "dot_send", { toDotId: s1, kind: "notice", title: "通知", body: "b" }));
    ok(tool(s1, "info_search", { mode: "web", question: "q" }));
  });

  test("归属：Agent、请求、任务单必须是自己的", () => {
    addAgent(host, { id: "ag_1", dotId: s1 });
    addAgent(host, { id: "ag_2", dotId: s2 });
    rejected(tool(s1, "agent_stop", { agentId: "ag_2" }), "forbidden", /不归你管/);
    rejected(tool(s1, "agent_send", { agentId: "ag_2", text: "x" }), "forbidden", /不归你管/);
    ok(tool(s1, "agent_send", { agentId: "ag_1", text: "x" }));
    const req = ok(host.run("dot.ask_user", { dotId: s2, question: "q" })) as { requestId: string };
    rejected(tool(s1, "agent_answer", { requestId: req.requestId, answer: "a" }), "forbidden", /不归你管/);
    ok(tool(s2, "agent_answer", { requestId: req.requestId, answer: "a" }));
    addWorkOrder(host, { id: "wo_2", dotId: s2 });
    rejected(tool(s1, "work_order_update", { workOrderId: "wo_2", progress: "p" }), "forbidden", /不属于你/);
    rejected(tool(s1, "plan_update", { workOrderId: "wo_2", steps: [] }), "forbidden", /不属于你/);
    rejected(tool(s1, "agent_spawn", { title: "t", brief: "b", workspaceId: "ws_1", preset: "read_only", workOrderId: "wo_2" }), "forbidden", /不属于你/);
  });
});

describe("总 Dot 下发的任务单", () => {
  function create(extra: Record<string, unknown> = {}): string {
    const r = ok(tool(chief, "work_order_create", { toDotId: s1, title: "做登录页", description: "d", acceptanceCriteria: "能登录", ...extra }));
    return (r as { workOrderId: string }).workOrderId;
  }

  test("下单：办理的是专业 Dot，状态 submitted，截止时间存成 UTC；同一个去重键返回同一张", () => {
    const id = create({ deadline: "2026-11-20T18:00:00+08:00", dedupeKey: "k1" });
    const wo = host.state.get("workOrders", id)!;
    expect(wo).toMatchObject({ dotId: s1, origin: "dot", issuerDotId: chief, status: "submitted", acceptanceCriteria: "能登录", deadline: "2026-11-20T10:00:00.000Z" });
    expect(ok(tool(chief, "work_order_create", { toDotId: s1, title: "又一次", description: "d", acceptanceCriteria: "a", dedupeKey: "k1" }))).toMatchObject({
      workOrderId: id,
      deduplicated: true,
    });
    rejected(tool(chief, "work_order_create", { toDotId: chief, title: "t", description: "d", acceptanceCriteria: "a" }), "bad_request", /只能下给专业 Dot/);
  });

  test("先接受再干活：submitted 时不能派活、改计划、交结果；接受后可以", () => {
    const id = create();
    rejected(tool(s1, "agent_spawn", { title: "t", brief: "b", workspaceId: "ws_1", preset: "read_only", workOrderId: id }), "invalid_state", /先用 work_order_update 接受任务单/);
    rejected(tool(s1, "plan_update", { workOrderId: id, steps: [] }), "invalid_state", /先用 work_order_update 接受任务单/);
    rejected(tool(s1, "work_order_update", { workOrderId: id, status: "completed", result: "r" }), "invalid_state", /先用 work_order_update 接受任务单/);
    ok(tool(s1, "work_order_update", { workOrderId: id, status: "working" }));
    expect(host.state.get("workOrders", id)!.acceptedAt).not.toBeNull();
    ok(tool(s1, "agent_spawn", { title: "t", brief: "b", workspaceId: "ws_1", preset: "read_only", workOrderId: id }));
  });

  test("拒绝：只能在接受之前，要写理由", () => {
    const id = create();
    rejected(tool(s1, "work_order_update", { workOrderId: id, status: "rejected" }), "bad_request", /rejectReason/);
    ok(tool(s1, "work_order_update", { workOrderId: id, status: "rejected", rejectReason: "不归我管" }));
    expect(host.state.get("workOrders", id)).toMatchObject({ status: "rejected", rejectReason: "不归我管" });
    expect(host.state.get("workOrders", id)!.closedAt).not.toBeNull();
    const id2 = create();
    ok(tool(s1, "work_order_update", { workOrderId: id2, status: "working" }));
    rejected(tool(s1, "work_order_update", { workOrderId: id2, status: "rejected", rejectReason: "r" }), "invalid_state", /还没接受的任务单能拒绝/);
  });

  test("更新的新字段：受阻原因可以清掉，待决策问题和引用以最近一次为准，转交的报告累计", () => {
    const id = create();
    ok(tool(s1, "work_order_update", { workOrderId: id, status: "working" }));
    addAgent(host, { id: "ag_1", dotId: s1, workOrderId: id });
    addAgent(host, { id: "ag_2", dotId: s2 });
    addTurn(host, { id: "tu_1", agentId: "ag_1", ordinal: 1, report: { status: "done", summary: "s", changes: "", openIssues: "", decisionsNeeded: "" } });
    addTurn(host, { id: "tu_2", agentId: "ag_1", ordinal: 2 });
    ok(tool(s1, "work_order_update", { workOrderId: id, blockedReason: "等账号", decisionsNeeded: ["A 还是 B？"], refs: { branches: ["feat/x"] }, forwardReports: [{ agentId: "ag_1" }] }));
    expect(host.state.get("workOrders", id)).toMatchObject({
      blockedReason: "等账号",
      decisionsNeeded: ["A 还是 B？"],
      refs: { branches: ["feat/x"], commits: [], paths: [], agentIds: [] },
      forwardedReports: [{ agentId: "ag_1", turnId: "tu_1" }],
    });
    ok(tool(s1, "work_order_update", { workOrderId: id, blockedReason: null, forwardReports: [{ agentId: "ag_1", turnId: "tu_2" }, { agentId: "ag_1", turnId: "tu_1" }] }));
    expect(host.state.get("workOrders", id)).toMatchObject({
      blockedReason: null,
      decisionsNeeded: ["A 还是 B？"],
      forwardedReports: [
        { agentId: "ag_1", turnId: "tu_1" },
        { agentId: "ag_1", turnId: "tu_2" },
      ],
    });
    rejected(tool(s1, "work_order_update", { workOrderId: id, forwardReports: [{ agentId: "ag_2" }] }), "forbidden", /不归你管/);
    rejected(tool(s1, "work_order_update", { workOrderId: id, status: "completed" }), "bad_request", /result/);
    ok(tool(s1, "work_order_update", { workOrderId: id, status: "completed", result: "好了" }));
    expect(host.state.get("workOrders", id)!.closedAt).not.toBeNull();
    rejected(tool(s1, "work_order_update", { workOrderId: id, progress: "p" }), "invalid_state", /已经结束/);
  });

  test("取消：总 Dot 只能以自己的身份取消自己下发的；你随时可以取消", () => {
    const id = create();
    addWorkOrder(host, { id: "wo_user", dotId: s1 });
    rejected(tool(s1, "work_order_cancel", { workOrderId: id, reason: "r" }), "forbidden", /只有总 Dot 能这样做/);
    rejected(tool(chief, "work_order_cancel", { workOrderId: "wo_user", reason: "r" }), "forbidden", /不是你下发的/);
    rejected(host.runAsDot(chief, "work_order.cancel", { workOrderId: id, reason: "r", by: "user", dotId: chief }), "forbidden", /以自己的身份/);
    ok(tool(chief, "work_order_cancel", { workOrderId: id, reason: "不做了" }));
    expect(host.state.get("workOrders", id)).toMatchObject({ status: "canceled", canceledBy: "dot" });
    ok(host.run("work_order.cancel", { workOrderId: "wo_user", reason: "" }));
    expect(host.state.get("workOrders", "wo_user")).toMatchObject({ status: "canceled", canceledBy: "user" });
  });
});
