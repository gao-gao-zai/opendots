// SPDX-License-Identifier: GPL-3.0-or-later
// 里程碑 2 第 0 步的契约（m2-spec 第 2、3、7 节）：新字段的默认值、工具表按身份分开、M1 的形状照样能解析。
import { describe, expect, it } from "vitest";
import {
  Agent,
  COMMAND_ROUTES,
  ChiefDotTools,
  Command,
  CommandBody,
  DEFAULT_SETTINGS,
  DOT_TOOLS,
  Dot,
  DotMessage,
  DotSession,
  EffectBody,
  EffectResults,
  EventBody,
  ID_PREFIX,
  Item,
  Notification,
  PROBE_ROUTES,
  READ_ROUTES,
  Settings,
  SpecialistDotTools,
  SpecialistDotToolsV1,
  WorkOrder,
  cacheTtlMin,
  dotToolCommandSessionId,
  dotToolJsonSchemas,
  dotToolJsonSchemasV1,
  effectQueueKey,
  eventStream,
  ids,
  isDotToolOf,
  isProcessBound,
  patrolIntervalProblem,
  type WorkOrderDetail,
} from "../src/index.ts";

const T = "2026-11-15T00:00:00.000Z";
const MODEL = { provider: "faux", modelId: "faux-1" };

/** M1 留下的快照：没有里程碑 2 的字段。 */
const m1Dot = {
  id: "dot_1",
  name: "小点",
  charter: "",
  model: MODEL,
  projectIds: ["prj_1"],
  permissionCeiling: "workspace_write",
  orchestrationGuide: null,
  status: "idle",
  pauseReason: null,
  errorMessage: null,
  currentSessionId: "dss_1",
  rotating: false,
  usageWarned: false,
  createdAt: T,
  updatedAt: T,
};

/** 里程碑 3 两种身份都加的记忆工具（m3-spec 5.1），按顺序。 */
const V7_SPECIALIST_TOOLS = ["skill_list", "skill_read", "model_candidates", "workflow_read", "workflow_propose", "workflow_advance", "workflow_cancel"];
const V7_READ_TOOLS = ["skill_list", "skill_read", "model_candidates", "workflow_read"];
const M3_MEMORY_TOOLS = ["memory_create", "memory_update", "memory_delete", "memory_view", "memory_search"];

describe("工具表按身份分开（m2-spec 3.1）", () => {
  const M1_NAMES = [
    "capabilities",
    "agent_list",
    "agent_read",
    "work_order_read",
    "workspace_read",
    "agent_spawn",
    "agent_send",
    "agent_stop",
    "agent_answer",
    "workspace_request",
    "work_order_open",
    "work_order_update",
    "plan_update",
    "branch_merge",
    "ask_user",
  ];

  it("V1 是 M1 的那张表，名字和顺序不变", () => {
    expect(dotToolJsonSchemasV1().map((t) => t.name).sort()).toEqual([...M1_NAMES].sort());
    expect(Object.keys(SpecialistDotToolsV1).sort()).toEqual([...M1_NAMES].sort());
  });

  it("专业 Dot 的表是 V1 加四个新工具（里程碑 3 再在末尾加五个记忆工具），旧工具的参数都还能按旧的调法解析", () => {
    const names = Object.keys(SpecialistDotTools);
    expect(names.slice(0, Object.keys(SpecialistDotToolsV1).length)).toEqual(Object.keys(SpecialistDotToolsV1));
    expect(names.filter((n) => !M1_NAMES.includes(n) && !M3_MEMORY_TOOLS.includes(n) && !V7_SPECIALIST_TOOLS.includes(n) && n !== "schedule_request").sort()).toEqual([
      "dot_send",
      "info_read",
      "info_search",
    ]);
    // ask_user 在 V1 里就有；里程碑 2 的表里排在最后（和 dot_send 等共用一份定义），里程碑 3 的记忆工具接在后面（m3-spec 5.1），
    // 里程碑 5 的 schedule_request 在最后（m5-spec 7.3）。
    expect(names.slice(-10 - V7_SPECIALIST_TOOLS.length, -V7_SPECIALIST_TOOLS.length)).toEqual(["ask_user", "dot_send", "info_search", "info_read", ...M3_MEMORY_TOOLS, "schedule_request"]);
    const oldCalls: Record<string, unknown> = {
      agent_spawn: { title: "t", brief: "b", workspaceId: "ws_1", preset: "read_only" },
      work_order_update: { workOrderId: "wo_1", progress: "一半" },
      ask_user: { question: "要合并吗？" },
    };
    for (const [name, raw] of Object.entries(oldCalls)) {
      const def = (SpecialistDotTools as Record<string, { parameters: { safeParse(x: unknown): { success: boolean } } }>)[name]!;
      expect(def.parameters.safeParse(raw).success, name).toBe(true);
    }
  });

  it("总 Dot 的表：里程碑 2 的 13 个工具加里程碑 3 的 7 个，不派 Agent、不办任务单", () => {
    expect(Object.keys(ChiefDotTools)).toEqual([
      "capabilities",
      "agent_list",
      "work_order_create",
      "work_order_cancel",
      "work_order_list",
      "work_order_read",
      "dot_list",
      "dot_status",
      "dot_send",
      "info_search",
      "info_read",
      "dot_propose",
      "ask_user",
      // 里程碑 3（m3-spec 5.1、5.4）
      ...M3_MEMORY_TOOLS,
      "dot_memory_index",
      "user_profile_update",
      // 里程碑 5（m5-spec 7.3）
      "schedule_request",
      ...V7_READ_TOOLS,
    ]);
    for (const n of ["agent_spawn", "agent_send", "agent_stop", "agent_answer", "workspace_request", "workspace_read", "work_order_open", "plan_update", "branch_merge"]) {
      expect(isDotToolOf("chief", n), n).toBe(false);
      expect(isDotToolOf("specialist", n), n).toBe(true);
    }
    expect(isDotToolOf("chief", "toString")).toBe(false);
    expect(isDotToolOf("specialist", "hasOwnProperty")).toBe(false);
  });

  it("两种身份都一样的工具只定义一次", () => {
    for (const n of ["ask_user", "dot_send", "info_search", "info_read", "memory_create", "memory_update", "memory_delete", "memory_view", "memory_search"] as const) {
      expect(DOT_TOOLS.chief[n], n).toBe(DOT_TOOLS.specialist[n]);
    }
  });

  it("work_order_create 的说明写清成本", () => {
    expect(ChiefDotTools.work_order_create.description).toContain("成本");
    expect(ChiefDotTools.work_order_create.description).toContain("token");
  });

  it("work_order_read 的说明写明读转交报告时 workOrderId 填什么（总 Dot 的 workOrderId 必填）；V1 不变", () => {
    const rule = "任务单转交的，workOrderId 填那张单；消息转交的，填消息挂的任务单，没挂单的填空串";
    expect(ChiefDotTools.work_order_read.description).toContain(rule);
    expect(SpecialistDotTools.work_order_read.description).toContain(rule);
    expect(SpecialistDotToolsV1.work_order_read.description).not.toContain("forwardedReport");
    // 只改说明，参数结构不变：总 Dot 照样必须带 workOrderId（空串也算带了）。
    expect(ChiefDotTools.work_order_read.parameters.safeParse({ forwardedReport: { agentId: "ag_1", turnId: "t_1" } }).success).toBe(false);
    expect(ChiefDotTools.work_order_read.parameters.safeParse({ workOrderId: "", forwardedReport: { agentId: "ag_1", turnId: "t_1" } }).success).toBe(true);
  });

  it("dotToolJsonSchemas(role) 按身份给出 JSON Schema", () => {
    expect(dotToolJsonSchemas("chief").map((t) => t.name)).toEqual(Object.keys(ChiefDotTools));
    expect(dotToolJsonSchemas("specialist").map((t) => t.name)).toEqual(Object.keys(SpecialistDotTools));
    for (const t of dotToolJsonSchemas("chief")) expect((t.parameters as { type?: string }).type, t.name).toBe("object");
  });
});

describe("新实体字段的默认值（m2-spec 2.2）", () => {
  it("M1 的 Dot 解析成专业 Dot，没有自己的巡检间隔", () => {
    const d = Dot.parse(m1Dot);
    expect(d.role).toBe("specialist");
    expect(d.patrolIntervalMin).toBeNull();
    expect(d.patrol).toEqual({ seq: 0, lastAt: null });
  });

  it("M1 的会话是 toolsetVersion 1、没有状态板；M1 的消息也没有状态板", () => {
    const s = DotSession.parse({ id: "dss_1", dotId: "dot_1", status: "active", nonce: "n", systemPrompt: "p", tools: [], startedAt: T, endedAt: null, lastContextTokens: null });
    expect(s.toolsetVersion).toBe(1);
    expect(s.board).toBeNull();
    const m = DotMessage.parse({ dotId: "dot_1", sessionId: "dss_1", ordinal: 0, messageId: "m", role: "user", excluded: false, createdAt: T, message: {} });
    expect(m.board).toBeNull();
  });

  it("M1 的任务单来源为你，新字段都有空值", () => {
    const w = WorkOrder.parse({ id: "wo_1", dotId: "dot_1", origin: "user", title: "t", description: "", status: "working", plan: [], progress: null, inputRequired: null, result: null, createdAt: T, updatedAt: T });
    expect(w).toMatchObject({
      origin: "user",
      issuerDotId: null,
      trigger: null,
      acceptanceCriteria: null,
      decisionsNeeded: [],
      refs: { agentIds: [], branches: [], commits: [], paths: [] },
      deadline: null,
      dedupeKey: null,
      basedOnWorkOrderId: null,
      rejectReason: null,
      blockedReason: null,
      forwardedReports: [],
      acceptedAt: null,
      closedAt: null,
      canceledBy: null,
    });
    expect(w.stall.count).toBe(0);
  });

  it("Agent 的 dotId 可以为空；M1 的 Agent 是 Dot 建的", () => {
    const base = {
      id: "ag_1", dotId: null, workOrderId: null, workspaceId: "ws_1", accountId: "acc_1", driver: "codex", status: "queued", title: "t", brief: "b",
      model: null, reasoningEffort: null, preset: "read_only", network: false, changeScope: null, allowSharedWrite: false, dedupeKey: null,
      nativeThreadId: null, generation: 0, sessionLoaded: false, startCommit: null, currentTurnId: null, turnCount: 0, briefSent: false,
      outbox: [], pendingAnswerRequestIds: [], queuedReason: null, spawnApprovalRequestId: null, queuedAt: null, pendingIntent: "start",
      queuedFrom: null, finishing: null, interruptRequested: false, limited: null, stopping: null, stopReason: null, failReason: null,
      archivePending: false, usage: null, lastActivityAt: null, idleSince: null, version: 0, createdAt: T, updatedAt: T,
    };
    const a = Agent.parse(base);
    expect(a.dotId).toBeNull();
    expect(a).toMatchObject({ createdBy: "dot", takenOverAt: null, runningSince: null, patrolMark: null, errorStreak: null, failedTurnStreak: 0 });
  });

  it("Item 加了 tool_call 和 tool", () => {
    const it = Item.parse({
      id: "itm_1", agentId: "ag_1", turnId: null, ordinal: 0, type: "tool_call", status: "completed", nativeId: null, text: null, command: null,
      cwd: null, exitCode: null, outputTail: null, outputFile: null, files: null, requestId: null, createdAt: T, updatedAt: T,
    });
    expect(it.tool).toBeNull();
  });
});

describe("通知挂上任务单（m2-spec 5.3、5.4）", () => {
  it("M1 的通知照样能解析，workOrderId 为 null；新的通知可以带上任务单", () => {
    const m1 = { id: "ntf_1", kind: "restart_summary", status: "unread", dotId: null, agentId: null, title: "t", body: "b", createdAt: T, readAt: null };
    expect(Notification.parse(m1).workOrderId).toBeNull();
    expect(Notification.parse({ ...m1, kind: "work_order_stalled", workOrderId: "wo_1" }).workOrderId).toBe("wo_1");
  });
});

describe("设置（m2-spec 7.6）", () => {
  it("默认值", () => {
    expect(DEFAULT_SETTINGS.patrol).toEqual({ intervalMin: 15, stallPatrols: 3 });
    expect(DEFAULT_SETTINGS.rules.stepAgentsWarn).toBe(4);
    expect(DEFAULT_SETTINGS.dots.boardMaxChars).toBe(12000);
    expect(DEFAULT_SETTINGS.info.model).toBeNull();
    expect(DEFAULT_SETTINGS.defaultChiefOrchestrationGuide).toBeNull();
  });

  it("M1 存下的设置照样能解析，新的一组取默认值", () => {
    const m1 = { maxConcurrentAgents: 3, watchdog: { runningSilentMin: 20 } };
    const s = Settings.parse(m1);
    expect(s.maxConcurrentAgents).toBe(3);
    expect(s.patrol.intervalMin).toBe(15);
  });

  it("巡检间隔小于 5 分钟拒绝", () => {
    expect(Settings.safeParse({ patrol: { intervalMin: 4 } }).success).toBe(false);
    expect(Settings.safeParse({ patrol: { intervalMin: 5 } }).success).toBe(true);
  });
});

describe("缓存有效期（m2-spec 5.2，D-143 第 4 点）", () => {
  it("cacheTtlMin", () => {
    expect(cacheTtlMin({ provider: "anthropic" })).toBe(60);
    expect(cacheTtlMin({ provider: "openai" })).toBe(30);
    expect(cacheTtlMin({ provider: "faux" })).toBeNull();
  });

  it("间隔至少比有效期短 5 分钟，有效期未知时不校验", () => {
    expect(patrolIntervalProblem(15, { provider: "openai" })).toBeNull();
    expect(patrolIntervalProblem(25, { provider: "openai" })).toBeNull();
    expect(patrolIntervalProblem(26, { provider: "openai" })).toMatch(/太长/);
    expect(patrolIntervalProblem(55, { provider: "anthropic" })).toBeNull();
    expect(patrolIntervalProblem(56, { provider: "anthropic" })).toMatch(/太长/);
    expect(patrolIntervalProblem(500, { provider: "faux" })).toBeNull();
  });
});

describe("命令（m2-spec 3.2、第 7 节）", () => {
  const parse = (body: unknown) => CommandBody.parse(body);

  it("M1 的命令照样能解析，新字段取默认值", () => {
    const c = parse({ type: "dot.create", payload: { name: "a", model: MODEL } });
    expect(c.payload).toMatchObject({ role: "specialist", patrolIntervalMin: null, proposalRequestId: null });
    const cancel = parse({ type: "work_order.cancel", payload: { workOrderId: "wo_1" } });
    expect(cancel.payload).toMatchObject({ by: "user", dotId: null, reason: "" });
    const open = parse({ type: "work_order.open", payload: { dotId: "dot_1", title: "t" } });
    expect(open.payload).toMatchObject({ adoptAgentIds: [] });
    const rot = parse({ type: "dot.session.rotated", payload: { dotId: "dot_1", oldSessionId: null, newSession: { nonce: "n", systemPrompt: "p", tools: [] } } });
    expect(rot.payload).toMatchObject({ newSession: { board: null, toolsetVersion: 1 } });
  });

  it("第 7 节的新命令都有类型", () => {
    const bodies: unknown[] = [
      { type: "dot.propose", payload: { dotId: "dot_c", name: "前端", charter: "做前端", reason: "没人管前端" } },
      { type: "dot.mail.send", payload: { dotId: "dot_1", toDotId: "dot_2", kind: "help", title: "求助", body: "怎么办" } },
      { type: "work_order.create", payload: { dotId: "dot_c", toDotId: "dot_1", title: "t", description: "d", acceptanceCriteria: "a" } },
      { type: "workspace.create", payload: { projectId: "prj_1" } },
      { type: "agent.create", payload: { workspaceId: "ws_1", title: "t", brief: "b", preset: "full_access" } },
      { type: "agent.handover", payload: { agentId: "ag_1", dotId: "dot_1" } },
      { type: "agent.archive", payload: { agentId: "ag_1" } },
      { type: "info.start", payload: { dotId: "dot_1", mode: "web", question: "q" } },
      { type: "info.usage", payload: { infoTaskId: "inf_1", usage: {} } },
      { type: "info.stop", payload: { infoTaskId: "inf_1" } },
      { type: "watchdog.fire", payload: { rule: "model_patrol", objectId: "dot_1", version: 0 } },
      { type: "watchdog.fire", payload: { rule: "work_order_deadline", objectId: "wo_1", version: 0 } },
      { type: "watchdog.fire", payload: { rule: "work_order_unaccepted", objectId: "wo_1", version: 0, extra: { activity: { ag_1: T } } } },
    ];
    for (const b of bodies) expect(CommandBody.safeParse(b).success, JSON.stringify(b)).toBe(true);
    // 上限：标题 200 字、待拍板的问题最多 10 条。
    expect(CommandBody.safeParse({ type: "dot.mail.send", payload: { dotId: "a", toDotId: "b", kind: "notice", title: "x".repeat(201), body: "" } }).success).toBe(false);
    expect(
      CommandBody.safeParse({ type: "work_order.create", payload: { dotId: "a", toDotId: "b", title: "t", description: "", acceptanceCriteria: "", decisionsNeeded: Array(11).fill("q") } }).success,
    ).toBe(false);
  });

  it("Dot 工具调用的命令编号里带会话编号", () => {
    expect(dotToolCommandSessionId(ids.dotToolCommand("dss_1", 3, 0))).toBe("dss_1");
    expect(dotToolCommandSessionId("cmd:test:1")).toBeNull();
    expect(Command.parse({ commandId: ids.infoUsage("inf_1", 2), actor: "runtime", issuedAt: T, body: { type: "info.stop", payload: { infoTaskId: "inf_1" } } }).commandId).toBe("cmd:info:inf_1:2");
    expect(ID_PREFIX.dotMail).toBe("dml");
    expect(ID_PREFIX.infoTask).toBe("inf");
  });
});

describe("事件和动作（m2-spec 7.3、7.4）", () => {
  it("新事件归到 Dot 的事件流", () => {
    const mail = EventBody.parse({
      type: "dot_mail.updated",
      payload: { id: "dml_1", fromDotId: "dot_1", toDotId: "dot_2", kind: "notice", workOrderId: null, replyToMailId: null, depth: 0, title: "t", body: "", decisionsNeeded: [], refs: {}, forwardedReports: [], deliveryId: "dlv_1", createdAt: T },
    });
    expect(eventStream(mail)).toEqual({ kind: "dot", id: "dot_2" });
  });

  it("info.run：绑定进程、按任务排队，结果分三种", () => {
    const body = EffectBody.parse({ type: "info.run", payload: { infoTaskId: "inf_1" } });
    expect(isProcessBound("info.run")).toBe(true);
    expect(effectQueueKey(body, "eff_1")).toBe("info:inf_1");
    const usage = { modelRequests: 1 };
    expect(EffectResults["info.run"].safeParse({ status: "completed", result: { summary: "s", findings: [], sources: [], gaps: [], submitted: true, truncated: false }, usage }).success).toBe(true);
    expect(EffectResults["info.run"].safeParse({ status: "failed", failure: { kind: "timeout", message: "超时" }, partial: null, usage }).success).toBe(true);
    expect(EffectResults["info.run"].safeParse({ status: "stopped", failure: { kind: "stopped", message: "停了" }, partial: null, usage }).success).toBe(true);
    expect(EffectResults["info.run"].safeParse({ status: "running", usage }).success).toBe(false);
  });
});

describe("路由（m2-spec 3.2、8.1）", () => {
  it("取消任务单的 HTTP 路由固定 by=user", () => {
    const r = COMMAND_ROUTES.find((x) => x.path === "/work-orders/:id/cancel")!;
    expect(r.fixed).toEqual({ by: "user" });
  });

  it("新的写接口和读接口", () => {
    const cmds = COMMAND_ROUTES.map((r) => r.command);
    for (const c of ["agent.create", "agent.handover", "agent.archive", "workspace.create", "info.stop"]) expect(cmds, c).toContain(c);
    for (const r of ["/dots/hierarchy", "/dot-mails", "/info-tasks", "/info-tasks/:id", "/info-tasks/:id/log", "/info-tasks/:id/pages/:n"]) {
      expect(READ_ROUTES as readonly string[], r).toContain(r);
    }
    // /dots/hierarchy 要排在 /dots/:id 前面，不然会被当成编号。
    expect(READ_ROUTES.indexOf("/dots/hierarchy")).toBeLessThan(READ_ROUTES.indexOf("/dots/:id"));
    expect(PROBE_ROUTES.length).toBeGreaterThan(0);
  });

  it("任务单详情带上名下的 Agent、信息搜集任务和 Dot 消息（WorkOrderDetail）", () => {
    // 只是类型：字段对不上时 typecheck 报错。
    const detail = (wo: WorkOrder): WorkOrderDetail => ({ ...wo, agents: [], infoTasks: [], dotMails: [] });
    expect(Object.keys(detail({} as WorkOrder)).sort()).toEqual(["agents", "dotMails", "infoTasks"]);
  });
});
