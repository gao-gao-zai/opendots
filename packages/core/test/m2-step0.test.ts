// SPDX-License-Identifier: GPL-3.0-or-later
// 里程碑 2 第 0 步的横切钩子（m2-spec 3.2、6.2、7.7、7.8、第 10 节）：认准调用方、按身份核对、先接受再干活、
// 只许你发的命令、runningSince、upcast、没有 Dot 的 Agent 的去向。
import { describe, expect, it } from "vitest";
import { Command, CommandRejected, type Agent, type CommandBodyInput, type Dot, type WorkOrder } from "@opendots/contracts";
import { USER_ONLY_COMMANDS } from "../src/decide.ts";
import { Draft } from "../src/draft.ts";
import { callerDot, deliver, deliverToAgentDot, requireAccepted, requireOwnedBy, requireRole, roleOf, nextRunningSince } from "../src/handlers/helpers.ts";
import { MemoryState, upcastEntity } from "../src/memory.ts";
import { CoreSim, MODEL, boot, endTurn, report, setup, spawn } from "./regress/helpers.ts";

function draft(s: CoreSim): Draft {
  return new Draft(s.state, { now: s.now, newId: (k) => s.newId(k) });
}

/** 直接改读模型（造出第 0 步还建不出来的状态：总 Dot、submitted 的单、没有 Dot 的 Agent）。 */
let mutations = 0;
function mutate(s: CoreSim, fn: (d: Draft) => void): void {
  const d = draft(s);
  fn(d);
  s.state.apply(d.output(), `cmd:mutate:${++mutations}`, s.now);
}

function cmdOf(actor: Command["actor"], commandId: string, body: CommandBodyInput): Command {
  return Command.parse({ commandId, actor, issuedAt: "2026-01-01T00:00:00.000Z", body });
}

function rejection(fn: () => unknown): { code: string; message: string } {
  try {
    fn();
  } catch (e) {
    if (e instanceof CommandRejected) return { code: e.code, message: e.message };
    throw e;
  }
  throw new Error("没有被拒绝");
}

function secondDot(s: CoreSim, projectId: string): string {
  const dotId = (s.run("user", { type: "dot.create", payload: { name: "第二个", model: MODEL, projectIds: [projectId] } }).result as { dotId: string }).dotId;
  const rot = s.one("dot.session.rotate", (e) => (e.body.payload as { dotId: string }).dotId === dotId);
  s.run("runtime", { type: "dot.session.rotated", payload: { dotId, oldSessionId: null, newSession: { nonce: "efgh5678", systemPrompt: "sys", tools: [] } } });
  s.succeed(rot);
  return dotId;
}

const sessionOf = (s: CoreSim, dotId: string) => s.get("dots", dotId).currentSessionId!;

describe("callerDot：从命令编号认调用方（m2-spec 3.2）", () => {
  it("不是 Dot 发的命令没有调用方", () => {
    const { s, dotId } = setup();
    const c = cmdOf("user", "cmd:x", { type: "dot.ask_user", payload: { dotId, question: "q" } });
    expect(callerDot(draft(s), c)).toBeNull();
  });

  it("命令编号不是 cmd:dot:<会话>:…、或者会话不存在：forbidden", () => {
    const { s, dotId } = setup();
    expect(rejection(() => callerDot(draft(s), cmdOf("dot", "cmd:test:1", { type: "dot.ask_user", payload: { dotId, question: "q" } }))).code).toBe("forbidden");
    expect(rejection(() => callerDot(draft(s), cmdOf("dot", "cmd:dot:dss_nope:0:0", { type: "dot.ask_user", payload: { dotId, question: "q" } }))).code).toBe("forbidden");
  });

  it("认出调用方；载荷里自报的 dotId 不是自己：forbidden", () => {
    const { s, dotId, projectId } = setup();
    const other = secondDot(s, projectId);
    const sid = sessionOf(s, dotId);
    expect(callerDot(draft(s), cmdOf("dot", `cmd:dot:${sid}:0:0`, { type: "dot.ask_user", payload: { dotId, question: "q" } }))?.id).toBe(dotId);
    const r = rejection(() => callerDot(draft(s), cmdOf("dot", `cmd:dot:${sid}:0:0`, { type: "dot.ask_user", payload: { dotId: other, question: "q" } })));
    expect(r).toEqual({ code: "forbidden", message: "命令里的 dotId 不是调用方自己" });
  });

  it("正在换会话、或者属于已经结束的会话：照 M1 返回 conflict", () => {
    const { s, dotId } = setup();
    const old = sessionOf(s, dotId);
    const body: CommandBodyInput = { type: "dot.ask_user", payload: { dotId, question: "q" } };
    const d = draft(s);
    d.update("dots", dotId, { rotating: true });
    expect(rejection(() => callerDot(d, cmdOf("dot", `cmd:dot:${old}:0:0`, body))).code).toBe("conflict");
    s.run("user", { type: "dot.session.start_new", payload: { dotId } });
    const rot = s.one("dot.session.rotate");
    s.run("runtime", { type: "dot.session.rotated", payload: { dotId, oldSessionId: old, newSession: { nonce: "ijkl9012", systemPrompt: "sys", tools: [] } } });
    s.succeed(rot);
    expect(rejection(() => callerDot(draft(s), cmdOf("dot", `cmd:dot:${old}:0:0`, body)))).toEqual({ code: "conflict", message: "这个调用属于已经结束的会话" });
  });

  it("Dot 工具命令走 callerDot：编号不对的直接拒绝", () => {
    const { s, dotId, rootWs } = setup();
    const r = s.try("dot", { type: "agent.spawn", payload: { dotId, workspaceId: rootWs, title: "t", brief: "b", preset: "read_only" } }, "cmd:test:raw");
    expect(r).toMatchObject({ ok: false, code: "forbidden" });
  });

  it("动别的 Dot 的 Agent：forbidden，不是 conflict", () => {
    const { s, dotId, projectId, rootWs } = setup();
    const other = secondDot(s, projectId);
    const { agentId } = spawn(s, other, rootWs);
    const r = s.try("dot", { type: "agent.message.send", payload: { agentId, text: "停一下", from: "dot" } }, `cmd:dot:${sessionOf(s, dotId)}:5:0`);
    expect(r).toEqual({ ok: false, code: "forbidden", message: "这个 Agent 不归你管" });
    const stop = s.try("dot", { type: "agent.stop", payload: { agentId, by: "dot" } }, `cmd:dot:${sessionOf(s, dotId)}:6:0`);
    expect(stop).toMatchObject({ ok: false, code: "forbidden" });
  });
});

describe("requireRole / requireOwnedBy / requireAccepted", () => {
  it("没有 role 的 Dot 一律是专业 Dot", () => {
    const { s, dotId } = setup();
    const dot = s.get("dots", dotId);
    expect(roleOf({ role: undefined as unknown as Dot["role"] })).toBe("specialist");
    expect(roleOf(dot)).toBe("specialist");
  });

  it("按身份拒绝", () => {
    const { s, dotId } = setup();
    const d = draft(s);
    const dot = s.get("dots", dotId);
    expect(() => requireRole(d, dot, "specialist")).not.toThrow();
    expect(rejection(() => requireRole(d, dot, "chief"))).toEqual({ code: "forbidden", message: "只有总 Dot 能这样做" });
    expect(rejection(() => requireRole(d, { ...dot, role: "chief" }, "specialist")).code).toBe("forbidden");
  });

  it("总 Dot 派不了 Agent（D-104）", () => {
    const { s, dotId, rootWs } = setup();
    mutate(s, (d) => d.update("dots", dotId, { role: "chief" }));
    const r = s.try("dot", { type: "agent.spawn", payload: { dotId, workspaceId: rootWs, title: "t", brief: "b", preset: "read_only" } });
    expect(r).toMatchObject({ ok: false, code: "forbidden" });
    expect((r as { message: string }).message).toMatch(/总 Dot 不能这样做/);
  });

  it("requireOwnedBy", () => {
    const { s, dotId } = setup();
    const dot = s.get("dots", dotId);
    expect(() => requireOwnedBy(dot, dotId)).not.toThrow();
    expect(rejection(() => requireOwnedBy(dot, null))).toEqual({ code: "forbidden", message: "这个 Agent 不归你管" });
    expect(rejection(() => requireOwnedBy(dot, "dot_other", "请求")).message).toBe("这个请求不归你管");
  });

  it("先接受再干活：submitted 的单派不了 Agent、要不了工作区、改不了计划", () => {
    const { s, dotId, projectId, rootWs } = setup();
    const wo = (s.run("dot", { type: "work_order.open", payload: { dotId, title: "做事", plan: [{ id: "s1", title: "一" }] } }).result as { workOrderId: string }).workOrderId;
    const d = draft(s);
    expect(() => requireAccepted(d, s.get("workOrders", wo))).not.toThrow();
    mutate(s, (x) => x.update("workOrders", wo, { status: "submitted" as WorkOrder["status"] }));
    expect(rejection(() => requireAccepted(draft(s), s.get("workOrders", wo)))).toEqual({ code: "invalid_state", message: "先用 work_order_update 接受任务单" });
    expect(s.try("dot", { type: "agent.spawn", payload: { dotId, workOrderId: wo, workspaceId: rootWs, title: "t", brief: "b", preset: "read_only" } })).toMatchObject({ ok: false, code: "invalid_state" });
    expect(s.try("dot", { type: "workspace.request", payload: { dotId, projectId, kind: "worktree", workOrderId: wo } })).toMatchObject({ ok: false, code: "invalid_state" });
    expect(s.try("dot", { type: "plan.update", payload: { dotId, workOrderId: wo, steps: [{ id: "s1", title: "一", status: "in_progress" }] } })).toMatchObject({ ok: false, code: "invalid_state" });
  });
});

describe("只许你发的命令（USER_ONLY_COMMANDS）", () => {
  it("包含 m2-spec 3.2 表里的八条", () => {
    for (const t of ["agent.create", "agent.handover", "agent.archive", "workspace.create", "info.stop", "dot.create", "dot.update", "settings.update"] as const) {
      expect(USER_ONLY_COMMANDS.has(t), t).toBe(true);
    }
    // Dot 工具和运行时提交的命令不能在里面。
    for (const t of ["agent.spawn", "agent.message.send", "agent.stop", "request.respond", "request.cancel", "workspace.request", "work_order.open", "work_order.update", "plan.update", "branch.merge", "dot.ask_user", "dot.pause", "dot.session.rotated", "dot.message.append", "dot.turn.record", "system.status"] as const) {
      expect(USER_ONLY_COMMANDS.has(t), t).toBe(false);
    }
  });

  it("别的身份提交一律 forbidden", () => {
    const { s, dotId } = setup();
    const sid = sessionOf(s, dotId);
    expect(s.try("dot", { type: "dot.create", payload: { name: "x", model: MODEL } }, `cmd:dot:${sid}:0:0`)).toMatchObject({ ok: false, code: "forbidden" });
    expect(s.try("runtime", { type: "settings.update", payload: { patch: {} } })).toMatchObject({ ok: false, code: "forbidden" });
    expect(s.try("dot", { type: "agent.create", payload: { workspaceId: "ws_1", title: "t", brief: "b", preset: "read_only" } })).toMatchObject({ ok: false, code: "forbidden" });
    expect(s.try("user", { type: "settings.update", payload: { patch: {} } }).ok).toBe(true);
  });

  it("work_order.cancel：Dot 只能以自己的身份取消", () => {
    const { s, dotId } = setup();
    const wo = (s.run("dot", { type: "work_order.open", payload: { dotId, title: "做事" } }).result as { workOrderId: string }).workOrderId;
    expect(s.try("dot", { type: "work_order.cancel", payload: { workOrderId: wo } })).toMatchObject({ ok: false, code: "forbidden" });
    expect(s.try("user", { type: "work_order.cancel", payload: { workOrderId: wo } }).ok).toBe(true);
  });
});

describe("新命令的占位（各块填）", () => {
  it("一律 bad_request 未实现", () => {
    const { s, dotId, projectId } = setup();
    const sid = sessionOf(s, dotId);
    const cases: [Command["actor"], CommandBodyInput][] = [
      ["dot", { type: "dot.mail.send", payload: { dotId, toDotId: "dot_x", kind: "notice", title: "t", body: "" } }],
      ["dot", { type: "work_order.create", payload: { dotId, toDotId: "dot_x", title: "t", description: "", acceptanceCriteria: "a" } }],
      ["dot", { type: "dot.propose", payload: { dotId, name: "n", charter: "c", reason: "r" } }],
      ["dot", { type: "info.start", payload: { dotId, mode: "web", question: "q" } }],
      ["runtime", { type: "info.usage", payload: { infoTaskId: "inf_1", usage: {} } }],
      ["user", { type: "info.stop", payload: { infoTaskId: "inf_1" } }],
      ["user", { type: "agent.create", payload: { workspaceId: "ws_1", title: "t", brief: "b", preset: "read_only" } }],
      ["user", { type: "agent.handover", payload: { agentId: "ag_1", dotId } }],
      ["user", { type: "agent.archive", payload: { agentId: "ag_1" } }],
      ["user", { type: "workspace.create", payload: { projectId } }],
    ];
    for (const [actor, body] of cases) {
      const r = s.try(actor, body, actor === "dot" ? `cmd:dot:${sid}:${body.type}:0` : undefined);
      expect(r, body.type).toMatchObject({ ok: false, code: "bad_request" });
      expect((r as { message: string }).message, body.type).toMatch(/^未实现/);
    }
  });

  it("身份建好后不能改；巡检间隔按缓存有效期核对", () => {
    const { s, dotId } = setup();
    expect(s.try("user", { type: "dot.update", payload: { dotId, role: "chief" } })).toMatchObject({ ok: false, code: "bad_request" });
    expect(s.try("user", { type: "dot.update", payload: { dotId, patrolIntervalMin: 4 } })).toMatchObject({ ok: false, code: "bad_request" });
    const openai = { provider: "openai", modelId: "gpt" };
    expect(s.try("user", { type: "dot.create", payload: { name: "x", model: openai, patrolIntervalMin: 26 } })).toMatchObject({ ok: false, code: "bad_request" });
    expect(s.try("user", { type: "dot.create", payload: { name: "x", model: openai } }).ok).toBe(true);
    // 改设置里的默认间隔：没设自己间隔的 OpenAI Dot 不满足了，拒绝。
    expect(s.try("user", { type: "settings.update", payload: { patch: { patrol: { intervalMin: 40 } } } })).toMatchObject({ ok: false, code: "bad_request" });
    expect(s.try("user", { type: "settings.update", payload: { patch: { patrol: { intervalMin: 20 } } } }).ok).toBe(true);
  });

  it("plan.update 没有提醒时结果和 M1 一样（stepAgentWarning 的空实现）", () => {
    const { s, dotId } = setup();
    const wo = (s.run("dot", { type: "work_order.open", payload: { dotId, title: "做事", plan: [{ id: "s1", title: "一" }] } }).result as { workOrderId: string }).workOrderId;
    const r = s.run("dot", { type: "plan.update", payload: { dotId, workOrderId: wo, steps: [{ id: "s1", title: "一", status: "in_progress" }] } }).result;
    expect(r).toEqual({ workOrderId: wo, steps: [{ id: "s1", title: "一", status: "in_progress" }] });
  });
});

describe("runningSince（m2-spec 2.2）", () => {
  it("进入 starting/running/finishing 时记下，跑完清掉", () => {
    const { s, dotId, rootWs } = setup();
    const t0 = s.now;
    const { agentId } = spawn(s, dotId, rootWs);
    expect(s.get("agents", agentId)).toMatchObject({ status: "starting", runningSince: t0 });
    s.advance(60_000);
    boot(s, agentId);
    expect(s.get("agents", agentId)).toMatchObject({ status: "running", runningSince: t0 });
    report(s, agentId);
    endTurn(s, agentId);
    const a = s.get("agents", agentId);
    expect(["finishing", "idle", "completed"]).toContain(a.status);
    if (a.status !== "finishing") expect(a.runningSince).toBeNull();
  });

  it("nextRunningSince", () => {
    const now = "2026-01-01T00:10:00.000Z";
    expect(nextRunningSince({ status: "queued", runningSince: null }, "starting", now)).toBe(now);
    expect(nextRunningSince({ status: "running", runningSince: "T0" }, "finishing", now)).toBe("T0");
    expect(nextRunningSince({ status: "finishing", runningSince: "T0" }, "idle", now)).toBeNull();
  });
});

describe("upcast：M1 的快照补上新字段的默认值（m2-spec 7.7）", () => {
  const T = "2026-01-01T00:00:00.000Z";
  const m1Dot = {
    id: "dot_1", name: "小点", charter: "", model: MODEL, projectIds: [], permissionCeiling: "workspace_write", orchestrationGuide: null,
    status: "idle", pauseReason: null, errorMessage: null, currentSessionId: null, rotating: false, usageWarned: false, createdAt: T, updatedAt: T,
  };

  it("按事件重放时补上", () => {
    const m = new MemoryState();
    m.applyEvent({ type: "dot.created", payload: m1Dot as unknown as Dot });
    expect(m.get("dots", "dot_1")).toMatchObject({ role: "specialist", patrolIntervalMin: null, patrol: { seq: 0, lastAt: null } });
  });

  it("什么都不缺时原样返回", () => {
    const { s, dotId } = setup();
    const dot = s.get("dots", dotId);
    expect(upcastEntity("dots", dot)).toBe(dot);
    const filled = upcastEntity("dots", m1Dot as unknown as Dot);
    expect(filled).not.toBe(m1Dot);
    expect(filled.role).toBe("specialist");
    expect((m1Dot as Record<string, unknown>).role).toBeUndefined();
  });

  it("M1 的设置补上新的一组", () => {
    const m = new MemoryState();
    m.applyEvent({ type: "settings.updated", payload: { maxConcurrentAgents: 2 } as never });
    expect(m.settings().patrol.intervalMin).toBe(15);
    expect(m.settings().maxConcurrentAgents).toBe(2);
  });
});

describe("没有 Dot 的 Agent（m2-spec 6.2）", () => {
  function userAgent(s: CoreSim, dotId: string, rootWs: string, patch: Partial<Agent> = {}): Agent {
    const { agentId } = spawn(s, dotId, rootWs);
    const a = { ...s.get("agents", agentId), id: "ag_user", dotId: null, createdBy: "user" as const, ...patch };
    mutate(s, (d) => d.put("agents", a));
    return s.get("agents", "ag_user");
  }

  it("deliver() 没有 dotId 报内部错误", () => {
    const { s } = setup();
    expect(() => deliver(draft(s), { dotId: null as unknown as string, kind: "agent_report", source: "platform", text: "x" })).toThrow(/内部错误/);
  });

  it("改成给你的通知；检查结果并进汇报那条；中间消息和你自己的操作丢掉", () => {
    const { s, dotId, rootWs } = setup();
    const a = userAgent(s, dotId, rootWs);
    const before = s.state.find("deliveries", {}).length;
    const d = draft(s);
    deliverToAgentDot(d, a, "agent_report", "platform", "交回了汇报：改好了");
    deliverToAgentDot(d, a, "check_result", "platform", "项目检查通过");
    deliverToAgentDot(d, a, "interim", "agent", "中间消息");
    deliverToAgentDot(d, a, "user_agent_action", "user", "你操作了");
    s.state.apply(d.output(), "cmd:mutate:report", s.now);
    expect(s.state.find("deliveries", {}).length).toBe(before);
    const ns = s.state.find("notifications", { agentId: a.id, kind: "agent_update" });
    expect(ns).toHaveLength(1);
    expect(ns[0]!.title).toContain("交回了汇报");
    expect(ns[0]!.body).toContain("改好了");
    expect(ns[0]!.body).toContain("项目检查通过");
  });

  it("停止时改成通知，不投递", () => {
    const { s, dotId, rootWs } = setup();
    const a = userAgent(s, dotId, rootWs, { status: "idle", sessionLoaded: false });
    const before = s.state.find("deliveries", {}).length;
    s.run("user", { type: "agent.stop", payload: { agentId: a.id, by: "user" } });
    expect(s.get("agents", a.id).status).toBe("stopped");
    expect(s.state.find("deliveries", {}).length).toBe(before);
    expect(s.state.find("notifications", { agentId: a.id, kind: "agent_update" }).map((n) => n.title)).toEqual([`Agent「${a.title}」已停止`]);
  });

  it("重启对账：写进重启摘要，按 Agent 分段，不产生投递（7.8 第 2 条）", () => {
    const { s, dotId, rootWs } = setup();
    const a = userAgent(s, dotId, rootWs, {
      status: "idle",
      sessionLoaded: false,
      outbox: [{ id: "msg_1", text: "接着做第二步", mode: "queue", from: "user", createdAt: s.now }],
    });
    const before = s.state.find("deliveries", {}).length;
    s.run("startup", { type: "runtime.reconcile", payload: { startedAt: s.now } });
    expect(s.state.find("deliveries", {}).filter((x) => x.agentId === a.id || x.text.includes("接着做第二步"))).toEqual([]);
    expect(s.state.find("deliveries", {}).length).toBeGreaterThanOrEqual(before);
    const summary = s.state.find("notifications", { kind: "restart_summary" })[0]!;
    expect(summary.body).toContain(`你直接管的 Agent「${a.title}」（${a.id}）：`);
    expect(summary.body).toContain("接着做第二步");
  });
});
