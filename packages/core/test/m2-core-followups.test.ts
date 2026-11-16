// SPDX-License-Identifier: GPL-3.0-or-later
// 里程碑 2 收尾（core 区）：任务单的可选文字字段空串等于没给、给 Dot 看的拒绝文字不带决策编号、
// info_mcp_changed 通知去重、停止超时的 Agent 再点一次归档不重复告诉 Dot。
import { describe, expect, it } from "vitest";
import { mcpChangeFingerprint } from "../src/handlers/info.ts";
import { CoreSim, boot, deliveries, spawn } from "./regress/helpers.ts";
import { createOrder, deliveriesOf, openOrder, setupA, tryCreate, update, wo } from "./m2-a-helpers.ts";
import { claim, infoSetup, infoStart, result, runEffect, settle, tryStart, usage } from "./m2-d-helpers.ts";
import type { InfoMcpChange } from "@opendots/contracts";

const DECISION_NO = /D-\d/;

describe("work_order.create：可选的文字字段写空串等于没给", () => {
  it("deadline 写空串或只有空白：当成没给，不拒绝；dedupeKey、basedOnWorkOrderId 也一样存 null", () => {
    const a = setupA();
    const r = tryCreate(a.s, a.chief, a.spec, { deadline: "", dedupeKey: "  ", basedOnWorkOrderId: "" });
    expect(r).toMatchObject({ ok: true });
    const id = (r as { result: { workOrderId: string } }).result.workOrderId;
    expect(wo(a.s, id)).toMatchObject({ deadline: null, dedupeKey: null, basedOnWorkOrderId: null });
    const sent = deliveriesOf(a.s, a.spec, "work_order").find((x) => x.attrs.work_order === id)!;
    expect(sent.attrs.deadline).toBeUndefined();

    const r2 = tryCreate(a.s, a.chief, a.spec, { title: "另一张", deadline: "   " });
    expect(r2).toMatchObject({ ok: true });
    expect(wo(a.s, (r2 as { result: { workOrderId: string } }).result.workOrderId).deadline).toBeNull();
  });

  it("写了但解析不了、没带时区的照样拒绝", () => {
    const a = setupA();
    expect(tryCreate(a.s, a.chief, a.spec, { deadline: "明天" })).toMatchObject({ ok: false, code: "bad_request", message: expect.stringContaining("解析不了") });
    expect(tryCreate(a.s, a.chief, a.spec, { deadline: "2099-01-02T18:00:00" })).toMatchObject({ ok: false, code: "bad_request", message: expect.stringContaining("没写时区") });
  });
});

describe("给 Dot 看的拒绝文字不带决策编号（系统提示词的规则）", () => {
  const rejected = (r: { ok: boolean }, code: string, phrase: string) => {
    expect(r).toMatchObject({ ok: false, code, message: expect.stringContaining(phrase) });
    expect((r as unknown as { message: string }).message).not.toMatch(DECISION_NO);
  };

  it("任务单：总 Dot 越权、拒绝你交代的单、受阻又待拍板、blockedReason 用在不是 working 的单上", () => {
    const a = setupA();
    rejected(update(a.s, a.chief, "wo_x", { progress: "x" }), "forbidden", "总 Dot 不能这样做");
    const mine = openOrder(a.s, a.spec);
    rejected(update(a.s, a.spec, mine, { status: "rejected", rejectReason: "不想做" }), "bad_request", "用户交代的任务单不能拒绝");
    rejected(update(a.s, a.spec, mine, { blockedReason: "等接口", decisionsNeeded: ["用哪个库？"] }), "bad_request", "需要对方拍板的，请转 input_required");
    rejected(
      update(a.s, a.spec, mine, { status: "input_required", inputRequired: "要你拍板", blockedReason: "等接口" }),
      "bad_request",
      "blockedReason 只用于保持 working 的单",
    );
    // 总 Dot 派活也一样（requireRole）
    rejected(
      a.s.try("dot", { type: "agent.spawn", payload: { dotId: a.chief, workspaceId: a.rootWs, title: "t", brief: "b", preset: "read_only" } }),
      "forbidden",
      "总 Dot 不能这样做",
    );
    // 总 Dot 下发的单不受"你交代的单不能拒绝"影响
    const fromChief = createOrder(a.s, a.chief, a.spec);
    expect(update(a.s, a.spec, fromChief, { status: "rejected", rejectReason: "不归我" }).ok).toBe(true);
  });

  it("信息搜集：还没配模型、总 Dot 要读工作区", () => {
    const a = setupA();
    rejected(tryStart(a.s, a.spec), "invalid_state", "还没有配置信息搜集模型");
    a.s.run("user", { type: "settings.update", payload: { patch: { info: { model: { provider: "faux", modelId: "faux-1" }, allowedDirs: ["/tmp/docs"] } } } });
    rejected(tryStart(a.s, a.chief, { mode: "local", question: "读一下", workspaceIds: [a.rootWs] }), "forbidden", "总 Dot 不能读工作区");
  });
});

describe("info_mcp_changed 去重（m2-spec 4.3 第 4 条）", () => {
  const CHANGE: InfoMcpChange[] = [
    { serverId: "mcp_1", serverLabel: "工单系统", tools: [{ name: "search_tickets", reason: "changed" }, { name: "get_ticket", reason: "missing" }] },
  ];

  /** 跑完一个联网任务，执行器交回这些 MCP 变化。 */
  function runWith(s: CoreSim, dotId: string, mcpChanged: InfoMcpChange[], question = "查一下工单系统") {
    const r = infoStart(s, dotId, { question });
    const e = runEffect(s, r.infoTaskId);
    claim(s, e);
    settle(s, e, "succeeded", { status: "completed", result: result(), usage: usage(), mcpChanged });
    return r.infoTaskId;
  }
  const notices = (s: CoreSim) => s.state.find("notifications", { kind: "info_mcp_changed" }, { orderBy: "createdAt" });

  it("你重新确认之前，每个任务都报同一处变化：已经有同样内容的未读通知就不再发", () => {
    const { s, dotId } = infoSetup();
    const first = runWith(s, dotId, CHANGE);
    s.advance(60_000);
    // 同样的变化：工具的先后、服务名不一样也认得出（服务名是你起的，会改）
    const second = runWith(s, dotId, [{ ...CHANGE[0]!, serverLabel: "工单（改了名）", tools: [...CHANGE[0]!.tools].reverse() }], "再查一次");
    const n = notices(s);
    expect(n).toHaveLength(1);
    expect(n[0]!.id.startsWith(`ntf:mcp:${mcpChangeFingerprint(CHANGE)}:`)).toBe(true);
    expect(n[0]!.body).toContain(first);
    // 第二个任务照常结束、结果照常投给 Dot
    expect(s.get("infoTasks", second).status).toBe("completed");
    expect(deliveries(s, dotId, "info_result")).toHaveLength(2);
  });

  it("变化不一样（多了一个工具、原因变了、换了服务）照样发；你读过了还没去确认的，下一个任务再发一条", () => {
    const { s, dotId } = infoSetup();
    runWith(s, dotId, CHANGE);
    runWith(s, dotId, [{ ...CHANGE[0]!, tools: [...CHANGE[0]!.tools, { name: "list_tickets", reason: "changed" }] }]);
    runWith(s, dotId, [{ ...CHANGE[0]!, tools: [{ name: "search_tickets", reason: "missing" }, { name: "get_ticket", reason: "missing" }] }]);
    runWith(s, dotId, [{ ...CHANGE[0]!, serverId: "mcp_2" }]);
    expect(notices(s)).toHaveLength(4);

    for (const n of notices(s)) s.run("user", { type: "notification.read", payload: { notificationId: n.id } });
    runWith(s, dotId, CHANGE);
    const all = notices(s);
    expect(all).toHaveLength(5);
    expect(all.filter((n) => n.status === "unread")).toHaveLength(1);
    // 新的这条又有了未读的，再来一次同样的变化不再发
    runWith(s, dotId, CHANGE);
    expect(notices(s)).toHaveLength(5);
  });

  it("指纹只看服务编号、工具名和原因", () => {
    const a = mcpChangeFingerprint(CHANGE);
    expect(mcpChangeFingerprint([{ ...CHANGE[0]!, serverLabel: "别的名字" }])).toBe(a);
    expect(mcpChangeFingerprint([...CHANGE, ...CHANGE])).toBe(a);
    expect(mcpChangeFingerprint([{ ...CHANGE[0]!, tools: [CHANGE[0]!.tools[0]!] }])).not.toBe(a);
    expect(mcpChangeFingerprint([{ serverId: "mcp_1", serverLabel: "x", tools: [] }])).not.toBe(mcpChangeFingerprint([{ serverId: "mcp_2", serverLabel: "x", tools: [] }]));
  });
});

describe("停止超时的 Agent 再点一次归档（4.5、6.4）", () => {
  it("再结束一次进程树，但不再给 Dot 投一条同样的说明", () => {
    const a = setupA();
    const { agentId } = spawn(a.s, a.spec, a.rootWs);
    boot(a.s, agentId);
    a.s.run("user", { type: "agent.stop", payload: { agentId, by: "user" } });
    const v = a.s.get("agents", agentId).version;
    a.s.run("watchdog", { type: "watchdog.fire", payload: { rule: "stopping_timeout", objectId: agentId, version: v, repeat: null, extra: { activity: {} } } });
    expect(a.s.get("agents", agentId).stopping?.timedOut).toBe(true);

    a.s.run("user", { type: "agent.archive", payload: { agentId } });
    const notes = () => deliveriesOf(a.s, a.spec, "user_agent_action").filter((x) => x.text.includes("停止已经超时"));
    expect(notes()).toHaveLength(1);
    const terminates = a.s.pending("process.terminate").length;
    const again = a.s.run("user", { type: "agent.archive", payload: { agentId } });
    expect(again.result).toEqual({ agentId, status: "stopping" });
    expect(a.s.pending("process.terminate").length).toBe(terminates + 1);
    expect(notes()).toHaveLength(1);
  });
});
