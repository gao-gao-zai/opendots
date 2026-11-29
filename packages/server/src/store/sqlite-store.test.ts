// SPDX-License-Identifier: GPL-3.0-or-later
import * as C from "@opendots/contracts";
import type { EventBody } from "@opendots/contracts";
import { Draft, MemoryState, type Collection, type StateView } from "@opendots/core";
import { afterEach, describe, expect, it } from "vitest";
import { openDatabase, type Db } from "../db/database.ts";
import { appendEvent } from "./event-log.ts";
import { fx } from "./fixtures.ts";
import { PROJECTION_SCHEMA_VERSION, Projector, ensureProjections, projectionMeta, rebuildProjections } from "./projector.ts";
import { SqliteStore } from "./sqlite-store.ts";
import { SqliteWebSessionStore } from "./web-sessions.ts";

const T = "2026-11-15T00:00:00.000Z";
const dbs: Db[] = [];
afterEach(() => {
  for (const db of dbs.splice(0)) db.close();
});

function setup() {
  const db = openDatabase(":memory:");
  dbs.push(db);
  const store = new SqliteStore(db);
  const projector = new Projector(db);
  const mem = new MemoryState();
  let n = 0;
  const emit = (...bodies: EventBody[]) =>
    db.tx(() => {
      for (const body of bodies) {
        const e = appendEvent(db, { eventId: `evt_${++n}`, body, commandId: `cmd_${n}`, occurredAt: T });
        projector.apply(e);
        mem.applyEvent(body, `cmd_${n}`);
      }
    });
  return { db, store, projector, mem, emit };
}

/** 一组覆盖所有集合的事件。 */
function seedEvents(): EventBody[] {
  return [
    { type: "project.created", payload: fx.project() },
    { type: "project.created", payload: fx.project({ id: "prj_2", rootPath: "/repo/two", name: "two" }) },
    { type: "command_config.updated", payload: fx.commandConfig() },
    { type: "workspace.updated", payload: fx.workspace() },
    { type: "workspace.updated", payload: fx.workspace({ id: "ws_2", path: "/wt/a", kind: "worktree", status: "creating" }) },
    { type: "dot.created", payload: fx.dot() },
    { type: "dot.created", payload: fx.dot({ id: "dot_2", name: "second", status: "paused", projectIds: ["prj_1", "prj_2"], currentSessionId: null }) },
    { type: "dot_session.started", payload: fx.dotSession() },
    { type: "dot_session.started", payload: fx.dotSession({ id: "dss_2", dotId: "dot_2" }) },
    { type: "dot.message.appended", payload: fx.dotMessage({ ordinal: 0 }) },
    { type: "dot.message.appended", payload: fx.dotMessage({ ordinal: 1, role: "assistant" }) },
    { type: "dot.message.appended", payload: fx.dotMessage({ ordinal: 2 }) },
    { type: "dot.message.appended", payload: fx.dotMessage({ ordinal: 10 }) },
    { type: "dot.message.appended", payload: fx.dotMessage({ dotId: "dot_2", sessionId: "dss_2", ordinal: 0 }) },
    { type: "dot.turn.updated", payload: fx.dotTurn({ inputTokens: 10, costUsd: 0.5 }) },
    { type: "delivery.updated", payload: fx.delivery() },
    { type: "delivery.updated", payload: fx.delivery({ id: "dlv_2", status: "delivered", sessionId: "dss_1", deliveredAt: T, source: "agent", kind: "agent_report", agentId: "ag_1" }) },
    { type: "delivery.updated", payload: fx.delivery({ id: "dlv_3", status: "held", kind: "interim", source: "agent", agentId: "ag_2", createdAt: "2026-11-15T00:00:01.000Z" }) },
    { type: "work_order.updated", payload: fx.workOrder() },
    { type: "work_order.updated", payload: fx.workOrder({ id: "wo_2", status: "working", dotId: "dot_2" }) },
    { type: "agent.updated", payload: fx.agent() },
    { type: "agent.updated", payload: fx.agent({ id: "ag_2", status: "running", network: true, generation: 3, workOrderId: "wo_1", dedupeKey: "k1", preset: "workspace_write", queuedAt: "2026-11-15T00:00:05.000Z" }) },
    { type: "agent.updated", payload: fx.agent({ id: "ag_3", status: "queued", dotId: "dot_2", workOrderId: "wo_2", queuedAt: "2026-11-15T00:00:02.000Z" }) },
    { type: "agent.updated", payload: fx.agent({ id: "ag_4", status: "stopped", nativeThreadId: "thr_9", queuedAt: "2026-11-15T00:00:02.000Z" }) },
    { type: "agent_turn.updated", payload: fx.agentTurn() },
    { type: "agent_turn.updated", payload: fx.agentTurn({ id: "agt_2", ordinal: 1, status: "completed", checkpointCommit: "abc" }) },
    { type: "item.updated", payload: fx.item() },
    { type: "item.updated", payload: fx.item({ id: "itm_2", ordinal: 1, type: "assistant_message", status: "completed", command: null }) },
    { type: "item.updated", payload: fx.item({ id: "itm_3", ordinal: 2 }) },
    { type: "request.updated", payload: fx.request() },
    { type: "request.updated", payload: fx.request({ id: "req_2", kind: "dot_question", agentId: null, responseCapability: "platform", status: "answered", isBlocking: false }) },
    { type: "notification.updated", payload: fx.notification() },
    { type: "notification.updated", payload: fx.notification({ id: "ntf_2", status: "read", readAt: T, dotId: "dot_1" }) },
    { type: "account.updated", payload: fx.account({ limitedUntil: "2026-11-16T00:00:00.000Z" }) },
    { type: "check_run.updated", payload: fx.checkRun() },
    { type: "check_run.updated", payload: fx.checkRun({ id: "chk_2", kind: "merge_check", agentId: null, mergeId: "mrg_1", status: "passed" }) },
    { type: "merge.updated", payload: fx.merge() },
    { type: "process.updated", payload: fx.process() },
    { type: "process.updated", payload: fx.process({ id: "prc_2", status: "exited", exitCode: 0, terminateReason: "stop" }) },
    // 同一实体再写一次：覆盖
    { type: "agent.updated", payload: fx.agent({ status: "starting", version: 1 }) },
    { type: "dot.message.excluded", payload: { dotId: "dot_1", sessionId: "dss_1", ordinal: 1, messageId: "x" } },
    // 里程碑 2：总 Dot、带状态板的消息、下发的单、Dot 消息、信息搜集任务。
    { type: "dot.created", payload: fx.dot({ id: "dot_3", name: "chief", role: "chief", projectIds: [], currentSessionId: null }) },
    { type: "dot_session.started", payload: fx.dotSession({ id: "dss_3", dotId: "dot_3", toolsetVersion: 2, board: { at: T, workOrders: {}, agents: {}, dots: {}, infoTasks: {}, requests: {} } }) },
    {
      type: "dot.message.appended",
      payload: fx.dotMessage({
        dotId: "dot_3",
        sessionId: "dss_3",
        ordinal: 0,
        messageId: "dmsg_b",
        board: { at: T, workOrders: { wo_3: { status: "submitted", title: "t", progress: null, inputRequired: null, blocked: false, blockedReason: null, toDotId: "dot_1", steps: {} } }, agents: {}, dots: {}, infoTasks: {}, requests: {} },
      }),
    },
    { type: "work_order.updated", payload: fx.workOrder({ id: "wo_3", origin: "dot", issuerDotId: "dot_3", dedupeKey: "k", status: "submitted" }) },
    { type: "dot_mail.updated", payload: fx.dotMail() },
    { type: "dot_mail.updated", payload: fx.dotMail({ id: "dml_2", kind: "help", fromDotId: "dot_2", toDotId: "dot_3", workOrderId: "wo_3" }) },
    { type: "info_task.updated", payload: fx.infoTask() },
    { type: "info_task.updated", payload: fx.infoTask({ id: "inf_2", mode: "local", status: "running", workOrderId: "wo_1", startedAt: T }) },
    // 里程碑 3：记忆、使用次数、写入记录、仓库、用户档案、压缩。
    { type: "memory.updated", payload: fx.memory() },
    { type: "memory.updated", payload: fx.memory({ id: "mem_2", title: "部署步骤", type: "procedure", status: "deleted", origin: "self" }) },
    { type: "memory_usage.updated", payload: fx.memoryUsage() },
    { type: "memory_write.recorded", payload: fx.memoryWrite() },
    { type: "memory_write.recorded", payload: fx.memoryWrite({ id: "mwr_p1", scope: "profile", memoryId: null, op: "profile", by: "user", byDotId: null, after: { body: "档案" } }) },
    { type: "memory_repo.updated", payload: fx.memoryRepo() },
    { type: "user_profile.updated", payload: fx.userProfile() },
    { type: "dot_compaction.updated", payload: fx.dotCompaction() },
    { type: "dot_compaction.updated", payload: fx.dotCompaction({ id: "dcp_2", status: "completed", trigger: "manual", newSessionId: "dss_9", endedAt: T, costUsd: 0.01 }) },
    // 里程碑 4：外部智能体条目（一条删掉）、跑在别的条目上的 Agent。
    { type: "runtime.updated", payload: fx.agentRuntime() },
    { type: "runtime.updated", payload: fx.agentRuntime({ id: "rt:claude", kind: "claude", name: "Claude Code", source: "builtin", accountId: "acc:claude", launch: null, claude: { auth: "subscription", configDir: null, executable: null }, status: { state: "ready", version: "2.1.0", models: ["opus"] } }) },
    { type: "runtime.updated", payload: fx.agentRuntime({ id: "rt:acp:gone", name: "gone", accountId: "acc:acp:gone" }) },
    { type: "runtime.deleted", payload: { id: "rt:acp:gone" } },
    { type: "agent.updated", payload: fx.agent({ id: "ag_5", status: "running", runtimeId: "rt:claude", driver: "claude", accountId: "acc:claude", levelRequested: "ask", effectiveNetwork: true, stateDir: "/state/ag_5", costUsd: 0.25 }) },
    { type: "skill_package.updated", payload: fx.skillPackage() },
    { type: "model_profile.updated", payload: fx.modelProfile() },
    { type: "workflow.updated", payload: fx.workflow() },
    { type: "workflow_artifact.recorded", payload: fx.workflowArtifact() },
    // 里程碑 7：服务器（一台删掉）、服务器上的项目、工作区、Agent、进程记录、远端条目。
    { type: "machine.updated", payload: fx.machine() },
    { type: "machine.updated", payload: fx.machine({ id: "mch_gone", name: "gone" }) },
    { type: "machine.deleted", payload: { id: "mch_gone" } },
    { type: "project.created", payload: fx.project({ id: "prj_r", rootPath: "/repo", machineId: "mch_1" }) },
    { type: "workspace.updated", payload: fx.workspace({ id: "ws_r", projectId: "prj_r", path: "/home/u/.opendots-remote/clients/x/worktrees/prj_r/ws_r", kind: "worktree", machineId: "mch_1" }) },
    { type: "agent.updated", payload: fx.agent({ id: "ag_r", workspaceId: "ws_r", machineId: "mch_1" }) },
    { type: "process.updated", payload: fx.process({ id: "prc_r", machineId: "mch_1", container: `remote:mch_1:${"a".repeat(32)}:scope` }) },
    { type: "runtime.updated", payload: fx.agentRuntime({ id: "rt:codex@mch_1", kind: "codex", name: "Codex@gpu-1", source: "machine", accountId: "acc:codex@mch_1", launch: null, machineId: "mch_1", remote: { executable: null, configDir: null, readUserSettings: null } }) },
  ];
}

const SCHEMAS: Record<Collection, { parse(x: unknown): unknown }> = {
  projects: C.Project,
  commandConfigs: C.CommandConfig,
  workspaces: C.Workspace,
  dots: C.Dot,
  dotSessions: C.DotSession,
  dotMessages: C.DotMessage,
  dotTurns: C.DotTurn,
  deliveries: C.Delivery,
  workOrders: C.WorkOrder,
  agents: C.Agent,
  agentTurns: C.AgentTurn,
  items: C.Item,
  requests: C.Request,
  notifications: C.Notification,
  accounts: C.Account,
  checkRuns: C.CheckRun,
  merges: C.Merge,
  processes: C.ManagedProcess,
  dotMails: C.DotMail,
  infoTasks: C.InfoTask,
  memories: C.Memory,
  memoryUsage: C.MemoryUsage,
  memoryWrites: C.MemoryWrite,
  memoryRepos: C.MemoryRepo,
  userProfile: C.UserProfile,
  dotCompactions: C.DotCompaction,
  agentRuntimes: C.AgentRuntime,
  apiTokens: C.ApiToken,
  scheduledTasks: C.ScheduledTask,
  skillPackages: C.SkillPackage,
  modelProfiles: C.ModelProfile,
  workflows: C.Workflow,
  workflowArtifacts: C.WorkflowArtifact,
  machines: C.Machine,
};

describe("fixtures", () => {
  it("样例实体都是合法的快照", () => {
    for (const body of seedEvents()) expect(C.EventBody.parse(body)).toEqual(body);
  });
});

describe("SqliteStore 和内存读模型一致", () => {
  it("每个集合 find({}) 的结果相同（含默认排序）", () => {
    const { store, mem, emit } = setup();
    emit(...seedEvents());
    for (const c of Object.keys(SCHEMAS) as Collection[]) {
      const rows = store.find(c, {});
      expect(rows, c).toEqual(mem.find(c, {}));
      for (const r of rows) expect(SCHEMAS[c].parse(r), c).toEqual(r);
    }
  });

  it("get 每个实体", () => {
    const { store, mem, emit } = setup();
    emit(...seedEvents());
    for (const c of Object.keys(SCHEMAS) as Collection[]) {
      for (const e of mem.find(c, {})) {
        const key = c === "dotMessages" ? `${(e as C.DotMessage).sessionId}:${(e as C.DotMessage).ordinal}` : (e as { id: string }).id;
        expect(store.get(c, key), `${c} ${key}`).toEqual(e);
      }
      expect(store.get(c, "nope:1")).toBeNull();
    }
  });

  const queries: [Collection, Record<string, unknown>, Record<string, unknown>?][] = [
    ["agents", { status: "queued" }],
    ["agents", { status: ["queued", "running"] }, { orderBy: "queuedAt" }],
    ["agents", { dotId: "dot_1", status: ["queued", "starting", "running"] }, { orderBy: "queuedAt", desc: true }],
    ["agents", { workOrderId: null }],
    ["agents", { workOrderId: ["wo_1", null] }],
    ["agents", { workOrderId: [] }],
    ["agents", { network: true }],
    ["agents", { network: false }, { limit: 2 }],
    ["agents", { generation: 3 }],
    ["agents", { preset: "workspace_write" }],
    ["agents", { dotId: "dot_1", dedupeKey: "k1" }],
    ["agents", {}, { orderBy: "queuedAt" }],
    ["agents", {}, { orderBy: "status", desc: true, limit: 3 }],
    ["agents", {}, { limit: 0 }],
    ["dotMessages", { sessionId: "dss_1" }],
    ["dotMessages", { sessionId: "dss_1" }, { orderBy: "ordinal", desc: true, limit: 2 }],
    ["dotMessages", { dotId: "dot_2" }],
    ["dotMessages", { excluded: true }],
    ["dotMessages", { excluded: false, role: "user" }],
    ["deliveries", { dotId: "dot_1", status: ["pending", "held"] }, { orderBy: "createdAt" }],
    ["deliveries", { sessionId: null }],
    ["deliveries", { agentId: "ag_1" }],
    ["requests", { status: "pending" }],
    ["requests", { isBlocking: false }],
    ["requests", { agentId: null }],
    ["items", { agentId: "ag_1" }, { orderBy: "ordinal", desc: true }],
    ["items", { agentId: "ag_1", status: "in_progress" }],
    ["workspaces", { projectId: "prj_1", kind: "worktree" }],
    ["dotTurns", { sessionId: "dss_1", endedAt: null }],
    ["dotTurns", { costUsd: 0.5 }],
    ["processes", { status: "running" }],
    ["processes", { exitCode: 0 }],
    ["processes", { terminateReason: null }],
    ["checkRuns", { mergeId: "mrg_1" }],
    ["merges", { projectId: "prj_1", targetBranch: "main", status: ["queued", "preparing"] }],
    ["notifications", { status: "unread" }],
    ["accounts", { limitedUntil: null }],
    ["dots", { status: ["idle", "paused"] }, { orderBy: "name" }],
    ["dots", { rotating: false }],
    ["workOrders", { dotId: "dot_2" }],
    ["commandConfigs", { projectId: "prj_1", status: "proposed" }],
    ["agentTurns", { agentId: "ag_1" }, { orderBy: "ordinal", desc: true, limit: 1 }],
    ["agents", { runtimeId: "rt:claude" }],
    ["agents", { runtimeId: "rt:codex", status: ["queued", "running"] }],
    ["agents", { effectiveNetwork: true }],
    ["agents", { levelRequested: null }],
    ["agentRuntimes", {}],
    ["agentRuntimes", { enabled: true, kind: "acp" }],
    ["agentRuntimes", { name: "Claude Code" }],
    ["accounts", { runtimeId: "rt:codex" }],
    // 里程碑 7：列里本机是空串，筛选按 null 找本机的（NULLIF）。
    ["projects", { machineId: null }],
    ["projects", { machineId: "mch_1" }],
    ["projects", { machineId: ["mch_1", null] }],
    ["workspaces", { machineId: "mch_1", status: "ready" }],
    ["agents", { machineId: null, status: ["queued", "running"] }],
    ["agents", { machineId: "mch_1" }],
    ["processes", { machineId: "mch_1" }],
    ["agentRuntimes", { machineId: "mch_1" }],
    ["agentRuntimes", { machineId: null }],
    ["machines", {}],
    ["machines", { name: "gpu-1" }],
  ];

  it.each(queries)("find %s %j %j", (c, where, opts) => {
    const { store, mem, emit } = setup();
    emit(...seedEvents());
    const got = store.find(c, where as never, opts as never);
    expect(got).toEqual(mem.find(c, where as never, opts as never));
  });

  it("dot.message.excluded 把消息标为不进入上下文", () => {
    const { store, emit } = setup();
    emit(...seedEvents());
    expect(store.get("dotMessages", "dss_1:1")?.excluded).toBe(true);
    expect(store.get("dotMessages", "dss_1:0")?.excluded).toBe(false);
  });

  it("会话编号里带冒号时，Dot 消息的键按最后一个冒号拆", () => {
    const { store, emit } = setup();
    emit({ type: "dot_session.started", payload: fx.dotSession({ id: "dss:x:1" }) });
    emit({ type: "dot.message.appended", payload: fx.dotMessage({ sessionId: "dss:x:1", ordinal: 3 }) });
    expect(store.get("dotMessages", "dss:x:1:3")).toMatchObject({ sessionId: "dss:x:1", ordinal: 3, dotId: "dot_1" });
    expect(store.get("dotMessages", "dss:x:1:x")).toBeNull();
  });

  it("不认识的字段名报错", () => {
    const { store } = setup();
    expect(() => store.find("agents", { "a') OR 1=1 --": 1 } as never)).toThrow();
    expect(() => store.find("dotMessages", { message: "x" } as never)).toThrow();
  });
});

describe("范围条件和 count：SqliteStore、内存读模型、草稿三者一致", () => {
  /** T 之后 h 小时。 */
  const H = (h: number) => new Date(Date.parse(T) + h * 3_600_000).toISOString();
  function seeded() {
    const s = setup();
    s.emit(
      ...seedEvents(),
      { type: "dot.turn.updated", payload: fx.dotTurn({ id: "dtn_2", startedAt: H(-30), costUsd: 1 }) },
      { type: "dot.turn.updated", payload: fx.dotTurn({ id: "dtn_3", startedAt: H(5), costUsd: 2 }) },
      { type: "dot.turn.updated", payload: fx.dotTurn({ id: "dtn_4", dotId: "dot_2", sessionId: "dss_2", startedAt: H(6), costUsd: 4 }) },
      { type: "dot.turn.updated", payload: fx.dotTurn({ id: "dtn_5", startedAt: H(24), costUsd: 8 }) },
      { type: "info_task.updated", payload: fx.infoTask({ id: "inf_3", status: "completed", startedAt: H(-2), completedAt: H(-1) }) },
      // 同一时间建的两张单：按主键排。
      { type: "work_order.updated", payload: fx.workOrder({ id: "wo_5", origin: "dot", issuerDotId: "dot_3", basedOnWorkOrderId: "wo_4", status: "working", createdAt: H(1) }) },
      { type: "work_order.updated", payload: fx.workOrder({ id: "wo_4", origin: "dot", issuerDotId: "dot_3", basedOnWorkOrderId: "wo_3", status: "completed", createdAt: H(1) }) },
      { type: "agent.updated", payload: fx.agent({ id: "ag_5", status: "archived" }) },
    );
    return s;
  }

  const queries: [Collection, Record<string, unknown>, Record<string, unknown>?][] = [
    ["dotTurns", { dotId: "dot_1", startedAt: { gte: T, lt: H(24) } }],
    ["dotTurns", { dotId: "dot_1", startedAt: { gte: H(-48), lt: H(48) } }, { orderBy: "startedAt", desc: true }],
    ["dotTurns", { startedAt: { gte: H(5) } }, { orderBy: "startedAt" }],
    ["dotTurns", { startedAt: { lt: H(5) } }],
    ["dotTurns", { endedAt: {} }],
    ["dotTurns", { dotId: "dot_1" }, { orderBy: "startedAt", desc: true, limit: 1 }],
    ["infoTasks", { dotId: "dot_1", startedAt: { gte: H(-24), lt: H(24) } }],
    ["infoTasks", { startedAt: {} }],
    ["infoTasks", { dotId: "dot_1", status: [...C.INFO_TASK_ACTIVE] }],
    ["workOrders", { basedOnWorkOrderId: ["wo_3", "wo_4"] }],
    ["workOrders", { basedOnWorkOrderId: null }],
    ["workOrders", { issuerDotId: "dot_3" }, { orderBy: "createdAt", desc: true, limit: 2 }],
    ["workOrders", { issuerDotId: "dot_3", status: [...C.WORK_ORDER_OPEN] }],
    ["workOrders", { status: [...C.WORK_ORDER_OPEN] }, { orderBy: "createdAt" }],
    ["workOrders", { status: [...C.WORK_ORDER_TERMINAL] }],
    ["workOrders", { createdAt: { gte: H(1), lt: H(2) } }],
    ["agents", { status: [...C.AGENT_NOT_ARCHIVED] }, { orderBy: "createdAt" }],
    ["agents", { dotId: "dot_1", status: [...C.AGENT_NOT_ARCHIVED] }],
    ["agents", { workOrderId: "wo_1", status: "running" }],
    ["agents", { generation: { gte: 1, lt: 4 } }],
    ["dots", { createdAt: { gte: T } }],
  ];

  it.each(queries)("find %s %j %j", (c, where, opts) => {
    const { store, mem } = seeded();
    expect(store.find(c, where as never, opts as never)).toEqual(mem.find(c, where as never, opts as never));
  });

  it("范围是 gte ≤ 值 < lt，值为 null 的不算", () => {
    const { store } = seeded();
    expect(store.find("dotTurns", { dotId: "dot_1", startedAt: { gte: T, lt: H(24) } }).map((t) => t.id)).toEqual(["dtn_1", "dtn_3"]);
    expect(store.find("infoTasks", { startedAt: {} }).map((t) => t.id)).toEqual(["inf_2", "inf_3"]);
    expect(store.find("workOrders", { issuerDotId: "dot_3" }, { orderBy: "createdAt", desc: true }).map((w) => w.id)).toEqual(["wo_5", "wo_4", "wo_3"]);
  });

  it("count 和 find(...).length 一样，SQLite 和内存一致", () => {
    const { store, mem } = seeded();
    for (const [c, where] of queries) {
      const n = mem.find(c, where as never).length;
      expect(store.count(c, where as never), `${c} ${JSON.stringify(where)}`).toBe(n);
      expect(mem.count(c, where as never), `${c} ${JSON.stringify(where)}`).toBe(n);
    }
    expect(store.count("agents", {})).toBe(mem.find("agents", {}).length);
    expect(store.count("dotMessages", { dotId: "dot_1" })).toBe(mem.find("dotMessages", { dotId: "dot_1" }).length);
  });

  it("草稿的 find、count 算上这条命令里改过的行（改了状态的、新建的）", () => {
    const { store, mem } = seeded();
    for (const base of [store, mem]) {
      const d = new Draft(base, { now: H(3), newId: (k) => `${k}_new` });
      d.put("workOrders", { ...base.get("workOrders", "wo_5")!, status: "completed" });
      d.put("workOrders", fx.workOrder({ id: "wo_6", origin: "dot", issuerDotId: "dot_3", status: "submitted", createdAt: H(2) }));
      const open = { issuerDotId: "dot_3", status: [...C.WORK_ORDER_OPEN] } as const;
      expect(d.find("workOrders", open).map((w) => w.id)).toEqual(["wo_3", "wo_6"]);
      expect(d.count("workOrders", open)).toBe(2);
      expect(d.count("workOrders", { issuerDotId: "dot_3", status: [...C.WORK_ORDER_TERMINAL] })).toBe(2);
      expect(d.count("workOrders", { issuerDotId: "dot_3" })).toBe(d.find("workOrders", { issuerDotId: "dot_3" }).length);
      expect(d.find("workOrders", { issuerDotId: "dot_3" }, { orderBy: "createdAt", desc: true, limit: 2 }).map((w) => w.id)).toEqual(["wo_6", "wo_5"]);
    }
  });

  it("004 的索引列从实体填好：dot_turns.dot_id、work_orders.created_at、work_orders.based_on_work_order_id", () => {
    const { db } = seeded();
    expect(db.get("SELECT dot_id, started_at FROM dot_turns WHERE dot_turn_id = 'dtn_4'")).toEqual({ dot_id: "dot_2", started_at: H(6) });
    expect(db.get("SELECT created_at, based_on_work_order_id FROM work_orders WHERE work_order_id = 'wo_5'")).toEqual({ created_at: H(1), based_on_work_order_id: "wo_4" });
    expect(db.get("SELECT created_at, based_on_work_order_id FROM work_orders WHERE work_order_id = 'wo_1'")).toEqual({ created_at: T, based_on_work_order_id: null });
  });

  describe("sum（日花费求和，第三轮审查 storage-1）", () => {
    const usage = (costUsd: number, inputTokens = 0) => ({ ...C.emptyInfoUsage(), costUsd, inputTokens });
    function withCosts() {
      const s = seeded();
      s.emit(
        { type: "dot.turn.updated", payload: fx.dotTurn({ id: "dtn_6", startedAt: H(7), costUsd: null, toolCalls: 3 }) },
        { type: "info_task.updated", payload: fx.infoTask({ id: "inf_4", status: "completed", startedAt: H(1), completedAt: H(2), usage: usage(0.25, 7) }) },
        { type: "info_task.updated", payload: fx.infoTask({ id: "inf_5", dotId: "dot_2", status: "failed", startedAt: H(3), completedAt: H(4), usage: usage(1.5, 11) }) },
      );
      return s;
    }
    const sums: [Collection, string, Record<string, unknown>][] = [
      ["dotTurns", "costUsd", { dotId: "dot_1", startedAt: { gte: T, lt: H(24) } }],
      ["dotTurns", "costUsd", { dotId: "dot_1" }],
      ["dotTurns", "costUsd", {}],
      ["dotTurns", "costUsd", { dotId: "dot_9" }],
      ["dotTurns", "inputTokens", { dotId: "dot_1" }],
      // 没有单独列的字段按 json_extract 取。
      ["dotTurns", "toolCalls", { startedAt: { gte: H(-48) } }],
      ["infoTasks", "usage.costUsd", { dotId: "dot_1", startedAt: { gte: H(-24), lt: H(24) } }],
      ["infoTasks", "usage.costUsd", { status: [...C.INFO_TASK_TERMINAL] }],
      ["infoTasks", "usage.costUsd", { dotId: "dot_9" }],
      ["infoTasks", "usage.inputTokens", { dotId: "dot_1" }],
    ];
    /** 对照：把 find 出来的行逐行相加，不是数的不算。 */
    const byRows = (view: Pick<StateView, "find">, c: Collection, field: string, where: Record<string, unknown>) =>
      view.find(c, where as never).reduce((a, r) => {
        const v = field.split(".").reduce<unknown>((o, k) => (o as Record<string, unknown> | null | undefined)?.[k], r);
        return a + (typeof v === "number" ? v : 0);
      }, 0);
    const sumOf = (view: Pick<StateView, "sum">, c: Collection, field: string, where: Record<string, unknown>) =>
      (view.sum as (c: Collection, f: string, w: object) => number)(c, field, where);

    it.each(sums)("%s %s %j：SQLite 和内存都等于逐行相加", (c, field, where) => {
      const { store, mem } = withCosts();
      const expected = byRows(mem, c, field, where);
      expect(sumOf(store, c, field, where)).toBeCloseTo(expected, 12);
      expect(sumOf(mem, c, field, where)).toBeCloseTo(expected, 12);
      expect(byRows(store, c, field, where)).toBeCloseTo(expected, 12);
    });

    it("null 不算，一行都没有是 0", () => {
      const { store, mem } = withCosts();
      for (const view of [store, mem]) {
        // dtn_1 0.5 + dtn_3 2；dtn_6 的花费是 null；dtn_5 在范围外（lt 不含）。
        expect(view.sum("dotTurns", "costUsd", { dotId: "dot_1", startedAt: { gte: T, lt: H(24) } })).toBe(2.5);
        expect(view.sum("dotTurns", "costUsd", { dotId: "dot_9" })).toBe(0);
        expect(view.sum("infoTasks", "usage.costUsd", { dotId: "dot_1", startedAt: { gte: H(-24), lt: H(24) } })).toBe(0.25);
        expect(view.sum("infoTasks", "usage.costUsd", { status: "stopped" })).toBe(0);
      }
    });

    it("草稿的 sum 算上这条命令里改过的行：改了值的、改得不再符合条件的、新符合条件的、新建的", () => {
      const { store, mem } = withCosts();
      for (const base of [store, mem]) {
        const d = new Draft(base, { now: H(8), newId: (k) => `${k}_new` });
        d.put("dotTurns", { ...base.get("dotTurns", "dtn_3")!, costUsd: 20 });
        d.put("dotTurns", { ...base.get("dotTurns", "dtn_5")!, startedAt: H(9) });
        d.put("dotTurns", { ...base.get("dotTurns", "dtn_4")!, dotId: "dot_1" });
        d.put("dotTurns", { ...base.get("dotTurns", "dtn_1")!, dotId: "dot_2" });
        d.put("dotTurns", { ...base.get("dotTurns", "dtn_6")!, costUsd: 0.125 });
        d.put("dotTurns", fx.dotTurn({ id: "dtn_7", startedAt: H(2), costUsd: 0.0625 }));
        d.put("infoTasks", { ...base.get("infoTasks", "inf_4")!, usage: usage(3) });
        d.put("infoTasks", { ...base.get("infoTasks", "inf_2")!, startedAt: null });
        d.put("infoTasks", fx.infoTask({ id: "inf_6", status: "running", startedAt: H(5), usage: usage(0.5) }));
        // 同一行写两次：只算最后一版。
        d.put("infoTasks", { ...d.get("infoTasks", "inf_6")!, usage: usage(0.75) });
        for (const [c, field, where] of sums) expect(sumOf(d, c, field, where), `${c} ${field} ${JSON.stringify(where)}`).toBeCloseTo(byRows(d, c, field, where), 12);
        // dtn_3 20 + dtn_5 8 + dtn_4 4 + dtn_6 0.125 + dtn_7 0.0625；dtn_1 挪去了 dot_2。
        expect(d.sum("dotTurns", "costUsd", { dotId: "dot_1", startedAt: { gte: T, lt: H(24) } })).toBe(32.1875);
        expect(d.sum("infoTasks", "usage.costUsd", { dotId: "dot_1", startedAt: { gte: H(-24), lt: H(24) } })).toBe(3.75);
      }
    });

    it("005 的列从实体填好：info_tasks.cost_usd", () => {
      const { db } = withCosts();
      expect(db.all("SELECT info_task_id, cost_usd FROM info_tasks ORDER BY info_task_id")).toEqual([
        { info_task_id: "inf_1", cost_usd: 0 },
        { info_task_id: "inf_2", cost_usd: 0 },
        { info_task_id: "inf_3", cost_usd: 0 },
        { info_task_id: "inf_4", cost_usd: 0.25 },
        { info_task_id: "inf_5", cost_usd: 1.5 },
      ]);
    });
  });
});

describe("索引列", () => {
  it("从实体填好", () => {
    const { db, emit } = setup();
    emit(...seedEvents());
    expect(db.get("SELECT dot_id, work_order_id, workspace_id, account_id, driver, status, dedupe_key, native_thread_id FROM agents WHERE agent_id = 'ag_2'")).toEqual({
      dot_id: "dot_1",
      work_order_id: "wo_1",
      workspace_id: "ws_1",
      account_id: "acc_1",
      driver: "codex",
      status: "running",
      dedupe_key: "k1",
      native_thread_id: null,
    });
    expect(db.get("SELECT dot_id, dot_session_id, status, kind, source, delivered_at FROM deliveries WHERE delivery_id = 'dlv_2'")).toEqual({
      dot_id: "dot_1",
      dot_session_id: "dss_1",
      status: "delivered",
      kind: "agent_report",
      source: "agent",
      delivered_at: T,
    });
    expect(db.get("SELECT agent_id, turn_id, ordinal, type, status FROM items WHERE item_id = 'itm_2'")).toEqual({
      agent_id: "ag_1",
      turn_id: "agt_1",
      ordinal: 1,
      type: "assistant_message",
      status: "completed",
    });
    expect(db.get("SELECT nonce, system_prompt, tools_json FROM dot_sessions WHERE dot_session_id = 'dss_1'")).toEqual({
      nonce: "n0nce",
      system_prompt: "you are dot",
      tools_json: JSON.stringify(fx.dotSession().tools),
    });
    expect(db.get("SELECT message_json, excluded FROM dot_messages WHERE dot_session_id = 'dss_1' AND ordinal = 1")).toEqual({
      message_json: JSON.stringify(fx.dotMessage().message),
      excluded: 1,
    });
    expect(db.all("SELECT project_id FROM dot_projects WHERE dot_id = 'dot_2' ORDER BY project_id")).toEqual([
      { project_id: "prj_1" },
      { project_id: "prj_2" },
    ]);
    expect(db.get("SELECT input_tokens, cost_usd FROM dot_turns")).toEqual({ input_tokens: 10, cost_usd: 0.5 });
  });

  it("dot 的项目列表改了，dot_projects 跟着改", () => {
    const { db, emit } = setup();
    emit({ type: "dot.created", payload: fx.dot({ projectIds: ["prj_1", "prj_2"] }) });
    emit({ type: "dot.updated", payload: fx.dot({ projectIds: ["prj_2"] }) });
    expect(db.all("SELECT project_id FROM dot_projects")).toEqual([{ project_id: "prj_2" }]);
  });
});

describe("其他读取", () => {
  it("settings：没有时用默认值；更新后补齐默认值；system 存在保留键下", () => {
    const { store, emit, db } = setup();
    expect(store.settings()).toEqual(C.DEFAULT_SETTINGS);
    expect(store.system()).toBeNull();
    const s = { ...C.DEFAULT_SETTINGS, maxConcurrentAgents: 7 };
    emit({ type: "settings.updated", payload: s });
    expect(store.settings()).toEqual(s);
    expect(store.settings()).toBe(store.settings());
    const sys: C.SystemStatus = { codex: { version: "0.169.0", loggedIn: true, models: ["gpt-a"], windowsSandbox: null, message: null }, updatedAt: T };
    emit({ type: "system.updated", payload: sys });
    expect(store.system()).toEqual(sys);
    expect(store.settings()).toEqual(s);
    // 旧版本存下的设置缺了某些键：补默认值
    db.run("DELETE FROM settings WHERE key = 'watchdog'");
    expect(store.settings().watchdog).toEqual(C.DEFAULT_SETTINGS.watchdog);
    expect(store.settings().maxConcurrentAgents).toBe(7);
  });

  it("settings：早先存下的 dots 段没有回复链层数和待处理建议数（D-181）：按默认值补，别的项原样，不整个退回默认设置", () => {
    const { store, emit, db } = setup();
    emit({ type: "settings.updated", payload: { ...C.DEFAULT_SETTINGS, maxConcurrentAgents: 7 } });
    const oldDots = { mailPerPairPerHour: 5, dotWakesPerHour: 30, workOrdersPerHour: 20, boardMaxChars: 12000, forwardedReportMaxChars: 8000, forwardedReportsMax: 5 };
    db.run("UPDATE settings SET value_json = ? WHERE key = 'dots'", JSON.stringify(oldDots));
    expect(store.settings().dots).toEqual({ ...oldDots, mailMaxDepth: 8, pendingProposalsMax: 3 });
    expect(store.settings().maxConcurrentAgents).toBe(7);
  });

  it("conflict_check.recorded 写进 conflict_reports", () => {
    const { store, emit } = setup();
    emit({
      type: "conflict_check.recorded",
      payload: { projectId: "prj_1", conflicts: [{ branchA: "a", branchB: "b", files: ["x"], fingerprint: "fp" }] },
    });
    emit({
      type: "conflict_check.recorded",
      payload: { projectId: "prj_1", conflicts: [{ branchA: "a", branchB: "b", files: ["x"], fingerprint: "fp" }] },
    });
    expect(store.conflictReported("prj_1", "a", "b", "fp")).toBe(true);
    expect(store.conflictReported("prj_1", "b", "a", "fp")).toBe(false);
  });

  it("secret.updated 写入和删除 secrets 行（base64 → BLOB）", () => {
    const { store, emit, db } = setup();
    const ct = Buffer.from("cipher").toString("base64");
    const nonce = Buffer.from("nonce-12byte").toString("base64");
    emit({ type: "secret.updated", payload: { name: "B", deleted: false, ciphertext: ct, nonce } });
    emit({ type: "secret.updated", payload: { name: "A", deleted: false, ciphertext: ct, nonce } });
    expect(store.secretNames()).toEqual(["A", "B"]);
    const row = db.get<{ ciphertext: Uint8Array; nonce: Uint8Array }>("SELECT ciphertext, nonce FROM secrets WHERE secret_id = 'A'");
    expect(Buffer.from(row!.ciphertext).toString()).toBe("cipher");
    expect(Buffer.from(row!.nonce).toString()).toBe("nonce-12byte");
    emit({ type: "secret.updated", payload: { name: "A", deleted: true, ciphertext: null, nonce: null } });
    expect(store.secretNames()).toEqual(["B"]);
  });

  it("effects：默认 pending + running，按写入顺序；可按排队键和种类筛选", () => {
    const { store, db } = setup();
    const ins = (id: string, type: string, payload: unknown, status: string, queue: string) =>
      db.run(
        "INSERT INTO effects (effect_id, command_id, queue_key, effect_type, payload_json, status, available_at, created_at, updated_at) VALUES (?, 'c', ?, ?, ?, ?, ?, ?, ?)",
        id,
        queue,
        type,
        JSON.stringify(payload),
        status,
        T,
        T,
        T,
      );
    ins("eff_z", "dot.wake", { dotId: "dot_1" }, "pending", "dot:dot_1");
    ins("eff_a", "agent.interrupt", { agentId: "ag_1", turnId: "t" }, "running", "agent:ag_1");
    ins("eff_m", "dot.wake", { dotId: "dot_1" }, "succeeded", "dot:dot_1");
    expect(store.effects({}).map((e) => e.effectId)).toEqual(["eff_z", "eff_a"]);
    expect(store.effects({ queueKey: "agent:ag_1" }).map((e) => e.effectId)).toEqual(["eff_a"]);
    expect(store.effects({ type: ["dot.wake"], status: ["pending", "succeeded"] }).map((e) => e.effectId)).toEqual(["eff_z", "eff_m"]);
    expect(store.effects({ effectId: "eff_m", status: ["pending", "succeeded"] }).map((e) => e.effectId)).toEqual(["eff_m"]);
    expect(store.effects({ effectId: "eff_nope", status: ["pending", "running", "succeeded"] })).toEqual([]);
    expect(store.effects({})[1]).toEqual({
      effectId: "eff_a",
      commandId: "c",
      queueKey: "agent:ag_1",
      body: { type: "agent.interrupt", payload: { agentId: "ag_1", turnId: "t" } },
      status: "running",
      attemptCount: 0,
      stopRequested: false,
      availableAt: T,
      lastError: null,
      createdAt: T,
      updatedAt: T,
      completedAt: null,
    });
    expect(store.effect("eff_m")?.status).toBe("succeeded");
    expect(store.effect("nope")).toBeNull();
  });

  it("receipt", () => {
    const { store, db } = setup();
    expect(store.receipt("c1")).toBeNull();
    db.run(
      "INSERT INTO command_receipts (command_id, command_type, status, result_sequence, result_json, error, accepted_at) VALUES ('c1', 'dot.create', 'accepted', 5, ?, NULL, ?)",
      JSON.stringify({ dotId: "dot_1" }),
      T,
    );
    expect(store.receipt("c1")).toEqual({
      commandId: "c1",
      commandType: "dot.create",
      status: "accepted",
      resultSequence: 5,
      result: { dotId: "dot_1" },
      error: null,
    });
  });

  it("eventsAfter / lastSequence / 流版本", () => {
    const { store, emit } = setup();
    expect(store.lastSequence()).toBe(0);
    emit(...seedEvents());
    const all = store.eventsAfter(0, 1000);
    expect(all.map((e) => e.sequence)).toEqual(all.map((_, i) => i + 1));
    expect(store.lastSequence()).toBe(all.length);
    expect(all[0]).toMatchObject({ eventId: "evt_1", streamKind: "project", streamId: "prj_1", streamVersion: 1, commandId: "cmd_1" });
    expect(all[0]!.body).toEqual(seedEvents()[0]);
    const agentStream = store.eventsAfter(0, 1000, [{ kind: "agent", id: "ag_1" }]);
    expect(agentStream.map((e) => e.streamVersion)).toEqual(agentStream.map((_, i) => i + 1));
    expect(agentStream.every((e) => e.streamKind === "agent" && e.streamId === "ag_1")).toBe(true);
    const two = store.eventsAfter(0, 1000, [
      { kind: "dot", id: "dot_2" },
      { kind: "project", id: "prj_2" },
    ]);
    expect(new Set(two.map((e) => `${e.streamKind}:${e.streamId}`))).toEqual(new Set(["dot:dot_2", "project:prj_2"]));
    expect(store.eventsAfter(3, 2).map((e) => e.sequence)).toEqual([4, 5]);
    expect(store.eventsAfter(0, 5, []).length).toBe(5);
  });

  it("dotMessages / items 分页", () => {
    const { store, emit } = setup();
    emit(...seedEvents());
    expect(store.dotMessages("dss_1", -1, 10).map((m) => m.ordinal)).toEqual([0, 1, 2, 10]);
    expect(store.dotMessages("dss_1", 0, 2).map((m) => m.ordinal)).toEqual([1, 2]);
    expect(store.dotMessages("dss_1", 0, 2)[0]?.dotId).toBe("dot_1");
    expect(store.items("ag_1", 0, 10).map((i) => i.id)).toEqual(["itm_2", "itm_3"]);
    expect(store.items("ag_1", -1, 1).map((i) => i.id)).toEqual(["itm_1"]);
  });
});

describe("重建（D-129）", () => {
  it("清空读模型后重放全部事件，结果相同", () => {
    const { store, emit, db } = setup();
    emit(...seedEvents());
    emit({ type: "settings.updated", payload: { ...C.DEFAULT_SETTINGS, maxConcurrentAgents: 2 } });
    emit({ type: "conflict_check.recorded", payload: { projectId: "prj_1", conflicts: [{ branchA: "a", branchB: "b", files: [], fingerprint: "f" }] } });
    const snapshot = () => {
      const out: Record<string, unknown> = {};
      for (const c of Object.keys(SCHEMAS) as Collection[]) out[c] = store.find(c, {});
      out.settings = store.settings();
      out.conflict = store.conflictReported("prj_1", "a", "b", "f");
      out.dotProjects = db.all("SELECT * FROM dot_projects ORDER BY dot_id, project_id");
      return out;
    };
    const before = snapshot();
    db.run("DELETE FROM agents");
    db.run("UPDATE dots SET payload_json = '{}'");
    expect(rebuildProjections(db)).toBe(store.lastSequence());
    expect(snapshot()).toEqual(before);
    expect(projectionMeta(db)).toEqual({ schemaVersion: PROJECTION_SCHEMA_VERSION, lastSequence: store.lastSequence() });
    // web_sessions 不是投影，不受影响
  });

  it("ensureProjections 只在落后或版本不对时重建", () => {
    const { emit, db } = setup();
    expect(ensureProjections(db)).toBe(true);
    expect(ensureProjections(db)).toBe(false);
    emit({ type: "project.created", payload: fx.project() });
    expect(ensureProjections(db)).toBe(false);
    db.run("INSERT INTO events (event_id, stream_kind, stream_id, stream_version, event_type, command_id, occurred_at, payload_json) VALUES ('evt_x', 'project', 'prj_9', 1, 'project.created', NULL, ?, ?)", T, JSON.stringify(fx.project({ id: "prj_9", rootPath: "/r9" })));
    expect(ensureProjections(db)).toBe(true);
    expect(new SqliteStore(db).get("projects", "prj_9")?.rootPath).toBe("/r9");
  });

  it("重建不动 web_sessions", () => {
    const { db } = setup();
    const ws = new SqliteWebSessionStore(db);
    ws.put({ sessionHash: "h", createdAt: T, expiresAt: T, lastSeenAt: T });
    rebuildProjections(db);
    expect(ws.get("h")).not.toBeNull();
  });
});

describe("SqliteWebSessionStore", () => {
  it("put / get / touch / delete / deleteExpired", () => {
    const { db } = setup();
    const ws = new SqliteWebSessionStore(db);
    expect(ws.get("h1")).toBeNull();
    ws.put({ sessionHash: "h1", createdAt: T, expiresAt: "2026-12-15T00:00:00.000Z", lastSeenAt: T });
    ws.put({ sessionHash: "h2", createdAt: T, expiresAt: "2026-11-15T00:00:01.000Z", lastSeenAt: T });
    ws.touch("h1", "2026-11-15T01:00:00.000Z");
    expect(ws.get("h1")).toEqual({ sessionHash: "h1", createdAt: T, expiresAt: "2026-12-15T00:00:00.000Z", lastSeenAt: "2026-11-15T01:00:00.000Z" });
    expect(ws.deleteExpired("2026-11-16T00:00:00.000Z")).toBe(1);
    expect(ws.get("h2")).toBeNull();
    ws.delete("h1");
    expect(ws.get("h1")).toBeNull();
  });
});
