// SPDX-License-Identifier: GPL-3.0-or-later
import { afterEach, describe, expect, it, vi } from "vitest";
import { AGENT_RESUMABLE_IDLE, DEFAULT_SETTINGS } from "@opendots/contracts";
import { decide, Draft } from "@opendots/core";
import { CommandBus } from "../bus/command-bus.ts";
import { FakeSink } from "../executor/testing.ts";
import { silentLogger } from "../executor/logger.ts";
import { InMemoryActivityTracker } from "../watchdog/activity.ts";
import { evaluateWatchdog, evaluateWatchdogAsync } from "../watchdog/rules.ts";
import { Watchdog } from "../watchdog/watchdog.ts";
import { fx } from "./fixtures.ts";
import { listFixture } from "./list-testing.ts";
import { TABLES } from "./tables.ts";

const fixtures: ReturnType<typeof listFixture>[] = [];
afterEach(() => { vi.restoreAllMocks(); fixtures.splice(0).forEach(f => f.close()); });
const now = "2026-11-15T00:00:00.000Z", old = "2026-11-14T00:00:00.000Z";
const clock = { now: () => now, nowMs: () => Date.parse(now) };
const config = () => ({ settings: DEFAULT_SETTINGS, nowMs: clock.nowMs(), activity: new InMemoryActivityTracker() });
function setup() { const f = listFixture({ orders: 0 }); fixtures.push(f); return f; }
const key = (i: number) => String(i).padStart(5, "0");

describe("C62/C63 due requests and active agents", () => {
  it("C62 到期稀疏时按索引筛选，跳过已处理与未到期的长历史，仍按请求主键和高水位返回", async () => {
    const f = setup();
    f.db.tx(() => {
      for (let i = 0; i < 600; i++) f.projector.upsert("requests", fx.request({ id: "history_" + key(i),
        ...(i % 2 ? { status: "resolved", createdAt: old, resolvedAt: now } : { createdAt: now }) }));
    });
    const pages = vi.spyOn(f.store, "watchdogRequestPage");
    const legacy = { find: f.store.find.bind(f.store), get: f.store.get.bind(f.store), sum: f.store.sum.bind(f.store) };
    for (const sparse of [false, true]) {
      if (sparse) {
        f.projector.upsert("requests", fx.request({ id: "c", createdAt: old }));
        f.projector.upsert("requests", fx.request({ id: "a", createdAt: old }));
        f.projector.upsert("requests", fx.request({ id: "b", kind: "agent_question", createdAt: old }));
        f.projector.upsert("requests", fx.request({ id: "z", createdAt: old }));
        const first = f.store.watchdogRequestPage("agent_approval", old, { throughId: "c", limit: 128 });
        expect(first.items.map(r => r.id)).toEqual(["a", "c"]);
        expect(first.done).toBe(true);
      }
      pages.mockClear();
      expect(await evaluateWatchdogAsync(f.store, config())).toEqual(evaluateWatchdog(legacy, config()));
      expect(pages).toHaveBeenCalledTimes(2);
    }
  });

  it("C62 索引候选恰好占满一页时不能用日期顺序代替主键顺序", () => {
    const f = setup();
    for (const id of ["d", "b", "a"]) f.projector.upsert("requests", fx.request({ id, createdAt: old }));
    f.projector.upsert("requests", fx.request({ id: "c", createdAt: now }));
    const first = f.store.watchdogRequestPage("agent_approval", old, { throughId: "d", limit: 3 });
    expect(first.done).toBe(false);
    expect(first.items.map(r => r.id)).toEqual(["a", "b"]);
    expect(first.afterId).toBe("c");
    const last = f.store.watchdogRequestPage("agent_approval", old, { afterId: first.afterId, throughId: "d", limit: 3 });
    expect(last.items.map(r => r.id)).toEqual(["d"]);
    expect(last.done).toBe(true);
  });

  it("大量到期审批、阻塞/异步问题和活跃Agent按原分组及主键顺序触发，页内不解析完整正文", async () => {
    const f = setup();
    f.db.tx(() => {
      for (let i = 319; i >= 0; i--) {
        f.projector.upsert("requests", fx.request({ id: "approval_" + key(i), kind: "agent_approval", createdAt: old, body: "x".repeat(8192) }));
        f.projector.upsert("requests", fx.request({ id: "question_" + key(i), kind: "agent_question", isBlocking: !!(i % 2), createdAt: old }));
        f.projector.upsert("agents", fx.agent({ id: "agent_" + key(i), dotId: "dot_" + i % 8, status: "running",
          runningSince: i % 3 ? old : null, currentTurnId: i % 3 ? null : "turn_" + key(i), updatedAt: old,
          lastActivityAt: i % 2 ? old : null, brief: "x".repeat(8192) }));
        if (!(i % 3)) f.projector.upsert("agentTurns", fx.agentTurn({ id: "turn_" + key(i), agentId: "agent_" + key(i), startedAt: old }));
      }
    });
    const input = config();
    const legacy = { find: f.store.find.bind(f.store), get: f.store.get.bind(f.store), sum: f.store.sum.bind(f.store) };
    const expected = evaluateWatchdog(legacy, input);
    const agents = vi.spyOn(TABLES.agents, "fromRow").mockImplementation(() => { throw Error("agent body parsed"); });
    const requests = vi.spyOn(TABLES.requests, "fromRow").mockImplementation(() => { throw Error("request body parsed"); });
    const pages = vi.spyOn(f.store, "watchdogAgentPage"), requestPages = vi.spyOn(f.store, "watchdogRequestPage");
    expect(await evaluateWatchdogAsync(f.store, input, async () => {})).toEqual(expected);
    expect(agents).not.toHaveBeenCalled(); expect(requests).not.toHaveBeenCalled();
    expect(pages.mock.calls.every(([, options]) => options.limit === 128)).toBe(true);
    expect(requestPages.mock.results.every(result => result.type === "return" && result.value.items.length <= 128)).toBe(true);
    expect(expected.filter(fire => fire.rule === "approval_waiting")).toHaveLength(320);
    expect(expected.filter(fire => fire.rule === "question_waiting")).toHaveLength(320);
  });

  it("分页让出时真实暂停先落盘；取消的后页请求不提醒，持续写入不能扩展本轮高水位", async () => {
    const f = setup();
    const managed = { goalId: "goal", goalTitle: "load", revision: 1, scope: { kind: "materials" as const }, criteria: [], dependsOn: [], paused: false, history: [] };
    f.projector.upsert("workOrders", fx.workOrder({ id: "target", status: "working", managed }));
    f.db.tx(() => { for (let i = 0; i < 300; i++) f.projector.upsert("requests", fx.request({ id: "approval_" + key(i), kind: "agent_approval", createdAt: old })); });
    let serial = 0, yields = 0;
    const bus = new CommandBus({ db: f.db, store: f.store, decide, clock, ids: { newId: kind => kind + "_" + ++serial } });
    const fires = await evaluateWatchdogAsync(f.store, config(), async () => {
      expect(f.db.inTransaction).toBe(false);
      if (++yields === 2) {
        const result = await bus.submit({ commandId: "C62-pause", actor: "user", issuedAt: now,
          body: { type: "work_order.control", payload: { workOrderId: "target", revision: 1, action: "pause" } } });
        expect(result.status).toBe("accepted");
        const request = f.store.get("requests", "approval_00250")!;
        f.projector.upsert("requests", { ...request, status: "cancelled", resolvedAt: now });
      }
      f.projector.upsert("requests", fx.request({ id: "zz_new_" + key(yields), kind: "agent_approval", createdAt: old }));
    });
    expect(f.store.get("workOrders", "target")!.managed!.paused).toBe(true);
    expect(f.store.receipt("C62-pause")!.status).toBe("accepted");
    expect(fires.filter(fire => fire.rule === "approval_waiting")).toHaveLength(299);
    expect(fires.some(fire => fire.objectId === "approval_00250" || fire.objectId.startsWith("zz_new_"))).toBe(false);
    expect((await evaluateWatchdogAsync(f.store, config(), async () => {})).some(fire => fire.objectId.startsWith("zz_new_"))).toBe(true);
  });

  it("生产消费保持一条在途，重入共用Promise；半途读失败不抹去前缀去重且未读后缀下一轮补报", async () => {
    const f = setup();
    f.db.tx(() => { for (let i = 0; i < 300; i++) f.projector.upsert("requests", fx.request({ id: "approval_" + key(i), kind: "agent_approval", createdAt: old })); });
    const sink = new FakeSink(); let active = 0, peak = 0, reentered = false;
    const submits = vi.spyOn(sink, "submit");
    const dog = new Watchdog({ store: f.store, sink, clock, activity: new InMemoryActivityTracker(), settings: () => DEFAULT_SETTINGS, logger: silentLogger });
    let tick: Promise<void>;
    sink.onSubmit = async () => { active++; peak = Math.max(peak, active); expect(dog.tick()).toBe(tick); reentered = true;
      await Promise.resolve(); active--; };
    const original = f.store.watchdogRequestPage.bind(f.store); let fail = true;
    vi.spyOn(f.store, "watchdogRequestPage").mockImplementation((kind, through, options) => {
      if (fail && kind === "agent_approval" && options.afterId !== undefined) { fail = false; throw Error("interrupted read"); }
      return original(kind, through, options);
    });
    tick = dog.tick(); expect(dog.tick()).toBe(tick); await tick;
    expect(sink.commands).toHaveLength(128);
    tick = dog.tick(); await tick;
    expect(sink.commands).toHaveLength(300); expect(new Set(sink.commands.map(command => command.commandId)).size).toBe(300);
    expect(submits).toHaveBeenCalledTimes(300);
    expect(peak).toBe(1); expect(reentered).toBe(true);
  });

  it("C63 活跃Agent与真实提醒队列并行时，独立持久写入和主控/私页/聊天/汇报读取均能推进", async () => {
    const f = setup();
    f.projector.upsert("workOrders", fx.workOrder({ id: "load_task", status: "working", managed: {
      goalId: "load_goal", goalTitle: "load", revision: 1, scope: { kind: "materials" }, criteria: [], dependsOn: [], paused: false, history: [] } }));
    f.db.tx(() => {
      for (let i = 0; i < 256; i++) {
        const id = "active_" + key(i);
        f.projector.upsert("agents", fx.agent({ id, dotId: "dot_" + i % 8, status: "running", runningSince: old, updatedAt: old }));
        f.projector.upsert("agentTurns", fx.agentTurn({ id: "turn_" + key(i), agentId: id, report: { status: "partial", summary: "report", changes: "", openIssues: "", decisionsNeeded: "" } }));
        f.projector.upsert("requests", fx.request({ id: "due_" + key(i), agentId: id, dotId: "dot_" + i % 8, kind: "agent_approval", createdAt: old }));
      }
    });
    const allow = Array.from({ length: 8 }, (_, i) => "dot_" + i), device = f.pair(allow), bot = f.bot(allow);
    let serial = 0, active = 0, peak = 0, reads = 0;
    const bus = new CommandBus({ db: f.db, store: f.store, decide, clock, ids: { newId: kind => "c63_" + kind + "_" + ++serial } });
    const dog = new Watchdog({ store: f.store, clock, settings: () => DEFAULT_SETTINGS, activity: new InMemoryActivityTracker(), logger: silentLogger,
      sink: { submit: async command => { peak = Math.max(peak, ++active); try { return await bus.submit(command); } finally { active--; } } } });
    const ticking = dog.tick(); expect(dog.tick()).toBe(ticking);
    for (let i = 0; i < 16; i++) {
      expect(f.db.inTransaction).toBe(false);
      f.db.run("UPDATE agent_turns SET payload_json=json_set(payload_json,'$.report.summary',?) WHERE turn_id='turn_00000'", "progress " + i);
      const [owner, mobile, chat, report] = await Promise.all([
        f.owner.request("/api/v1/agents?limit=40"), device.snapshot(), bot.run("/tasks"),
        f.owner.request("/api/v1/agents/active_00000/turns/turn_00000/report"),
      ]);
      expect(owner.status).toBe(200); expect(mobile.status).toBe(200); expect(chat.output.visible()).toBe(true);
      expect(report.status).toBe(200); expect(((await report.json()) as { report: { summary: string } }).report.summary).toBe("progress " + i); reads++;
    }
    await ticking; await bus.idle();
    expect(reads).toBe(16); expect(peak).toBe(1);
    expect(f.store.get("requests", "due_00255")!.reminders).toBeGreaterThan(0);
    expect(bus.pending).toBe(0);
  });

  it("Agent跨页高水位固定；未读取页的停止先可见，游标后方的新写入在下一轮补上", async () => {
    const f = setup();
    f.db.tx(() => { for (let i = 0; i < 300; i++) f.projector.upsert("agents", fx.agent({ id: "agent_" + key(i),
      dotId: "dot_0", status: "running", updatedAt: old, runningSince: old })); });
    let yields = 0;
    const fires = await evaluateWatchdogAsync(f.store, config(), async () => {
      if (++yields === 2) {
        const agent = f.store.get("agents", "agent_00250")!;
        f.projector.upsert("agents", { ...agent, status: "stopped" });
      }
      f.projector.upsert("agents", fx.agent({ id: "zz_new_" + key(yields), dotId: "dot_0", status: "running", updatedAt: old, runningSince: old }));
    });
    expect(fires.filter(fire => fire.rule === "running_silent")).toHaveLength(299);
    expect(fires.some(fire => fire.objectId === "agent_00250" || fire.objectId.startsWith("zz_new_"))).toBe(false);
    expect(fires.filter(fire => fire.rule === "model_patrol").every(fire => Object.keys(fire.extra?.activity ?? {}).every(id => !id.startsWith("zz_new_")))).toBe(true);
    expect((await evaluateWatchdogAsync(f.store, config(), async () => {})).some(fire => fire.objectId.startsWith("zz_new_"))).toBe(true);
  });
});

it("resting mail is read once per decision, with new, changed and drained agents reapplied in ID order", () => {
  const f = setup();
  const context = { now, newId: (kind: string) => kind + "_id" };
  const message = { id: "m", text: "continue", mode: "queue", from: "user", createdAt: now } as const;
  f.db.tx(() => {
    for (let i = 0; i < 256; i++) f.projector.upsert("agents", fx.agent({ id: "quiet_" + key(i), status: "completed" }));
    AGENT_RESUMABLE_IDLE.forEach((status, i) => f.projector.upsert("agents", fx.agent({
      id: "waiting_" + i, status, ...(i % 2 ? { pendingAnswerRequestIds: ["answer"] } : { outbox: [message] }),
    })));
    for (const status of ["running", "queued", "archived"] as const) {
      f.projector.upsert("agents", fx.agent({ id: status, status, outbox: [message] }));
    }
  });
  const read = vi.spyOn(f.store, "pendingRestingAgents"), parse = vi.spyOn(TABLES.agents, "fromRow");
  const d = new Draft(f.store, context);
  const ids = () => d.pendingRestingAgents().map(a => a.id);
  expect(ids()).toEqual(["waiting_0", "waiting_1", "waiting_2", "waiting_3", "waiting_4"]);
  expect(parse).toHaveBeenCalledTimes(5);
  d.put("agents", { ...d.get("agents", "waiting_0")!, outbox: [] });
  d.put("agents", { ...d.get("agents", "waiting_1")!, pendingAnswerRequestIds: [] });
  d.put("agents", { ...d.get("agents", "waiting_2")!, status: "running" });
  d.put("agents", { ...d.get("agents", "running")!, status: "completed" });
  d.put("agents", fx.agent({ id: "added", status: "idle", archivePending: true, outbox: [message] }));
  expect(ids()).toEqual(["added", "running", "waiting_3", "waiting_4"]);
  d.put("agents", { ...d.get("agents", "quiet_00000")!, pendingAnswerRequestIds: ["new"] });
  expect(d.pendingRestingAgents()).toEqual(d.find("agents", { status: AGENT_RESUMABLE_IDLE })
    .filter(a => a.outbox.length || a.pendingAnswerRequestIds.length));
  expect(read).toHaveBeenCalledTimes(1);
  f.projector.upsert("agents", fx.agent({ id: "persisted", status: "completed", outbox: [message] }));
  const next = new Draft(f.store, context);
  const fallback = new Draft(new Proxy(f.store, {
    get: (store, key) => key === "pendingRestingAgents" ? undefined : Reflect.get(store, key),
  }), context);
  expect(next.pendingRestingAgents()[0]?.id).toBe("persisted");
  expect(next.pendingRestingAgents()).toEqual(fallback.pendingRestingAgents());
  expect(read).toHaveBeenCalledTimes(2);
});

it("C63 steering index includes dirty starts and answers and drops stopped or drained agents", () => {
  const f = setup();
  const agent = (id: string) => fx.agent({ id, sessionLoaded: true, status: "running", pendingAnswerRequestIds: ["answer"] });
  for (const id of ["keep", "drain", "stop"]) f.projector.upsert("agents", agent(id));
  f.projector.upsert("agents", { ...agent("unloaded"), sessionLoaded: false });
  f.projector.upsert("agents", { ...agent("clean"), pendingAnswerRequestIds: [] });
  const probe = vi.spyOn(f.db, "all");
  expect(f.store.pendingSteerIds()).toEqual(["drain", "keep", "stop"]);
  const sql = probe.mock.calls[0]![0];
  expect(f.db.all<{ detail: string }>("EXPLAIN QUERY PLAN " + sql).map(row => row.detail).join(" ")).toContain("agents_pending_steer");
  probe.mockRestore();
  const d = new Draft(f.store, { now, newId: kind => kind + "_id" });
  d.put("agents", { ...agent("stop"), status: "stopped" });
  d.put("agents", { ...agent("drain"), pendingAnswerRequestIds: [] });
  d.put("agents", agent("clean"));
  d.put("agents", agent("new"));
  expect(d.steeringAgents().map(a => a.id)).toEqual(["clean", "keep", "new"]);
});

it("C63 model patrol groups held messages by Agent and records only changed turn markers", () => {
  const f = setup();
  for (let n = 0; n < 130; n++) {
    const id = "ag_patrol_" + key(n), turnId = "turn_patrol_" + key(n);
    f.projector.upsert("agents", fx.agent({ id, dotId: "dot_1", status: "running", currentTurnId: turnId,
      runningSince: old, updatedAt: old, patrolMark: { turnId, toolCalls: 1 } }));
    f.projector.upsert("agentTurns", fx.agentTurn({ id: turnId, agentId: id, toolCalls: n === 129 ? 2 : 1 }));
    if (n < 2) f.projector.upsert("deliveries", fx.delivery({ id: "held_" + n, dotId: "dot_1",
      kind: "interim", status: "held", source: "agent", agentId: id, attrs: { folded_before: String(n + 1) } }));
  }
  const dot = f.store.get("dots", "dot_1")!;
  const find = vi.spyOn(f.store, "find");
  const out = decide(f.store, { commandId: "patrol", actor: "watchdog", issuedAt: now,
    body: { type: "watchdog.fire", payload: { rule: "model_patrol", objectId: dot.id, version: dot.patrol?.seq ?? 0,
      repeat: null, extra: { activity: {} } } } }, { now, newId: kind => kind + "_id" });
  const changes = out.events.filter(e => e.type === "agent.updated");
  expect(changes).toHaveLength(1);
  expect(changes[0]).toMatchObject({ payload: { id: "ag_patrol_00129", patrolMark: { toolCalls: 2 } } });
  expect(find.mock.calls.filter(([c]) => c === "deliveries")).toHaveLength(1);
  const delivery = out.events.find(e => e.type === "delivery.updated" && e.payload.kind === "patrol");
  expect(delivery).toMatchObject({ payload: { text: expect.stringMatching(/ag_patrol_00000.*中间消息 1 条.*\n- ag_patrol_00001.*中间消息 1 条/u) } });
});

it("巡检稀疏百 Dot 只走一次 Agent 物理页，保持同步规则顺序、活动与间隔回调", async () => {
  const f = setup();
  f.db.tx(() => {
    for (let i = 99; i >= 0; i--) f.projector.upsert("dots", fx.dot({ id: "patrol_" + key(i),
      status: i % 2 ? "running" : "idle", patrolIntervalMin: i % 2 ? 30 : null }));
    for (let i = 0; i < 1025; i++) f.projector.upsert("agents", fx.agent({ id: "sparse_" + key(i),
      dotId: "patrol_00099", status: "stopped", brief: "x".repeat(8192) }));
    for (let i = 0; i < 20; i++) f.projector.upsert("agents", fx.agent({ id: "sparse_" + key(i * 40),
      dotId: "patrol_" + key(i), status: "running", runningSince: i === 0 ? now : old,
      updatedAt: now, lastActivityAt: old }));
    // The same Dot spans distant pages. The late page establishes due, while
    // activity must include both its earlier (not due) and later Agent.
    f.projector.upsert("agents", fx.agent({ id: "sparse_01024", dotId: "patrol_00000", status: "starting",
      runningSince: null, currentTurnId: "sparse_turn", updatedAt: now, lastActivityAt: old }));
    f.projector.upsert("agentTurns", fx.agentTurn({ id: "sparse_turn", agentId: "sparse_01024", startedAt: old }));
  });
  const input = config();
  input.activity.touch("sparse_00000", Date.parse(now));
  const legacy = { find: f.store.find.bind(f.store), get: f.store.get.bind(f.store), sum: f.store.sum.bind(f.store) };
  const expectedChecks = vi.fn(), actualChecks = vi.fn();
  const expected = evaluateWatchdog(legacy, { ...input, onPatrolCheck: expectedChecks });
  const fromRow = vi.spyOn(TABLES.agents, "fromRow").mockImplementation(() => { throw Error("agent body parsed"); });
  const pages = vi.spyOn(f.store, "watchdogAgentPage");
  const fires = await evaluateWatchdogAsync(f.store, { ...input, onPatrolCheck: actualChecks }, async () => {
    expect(f.db.inTransaction).toBe(false);
  });
  expect(fires).toEqual(expected);
  expect(actualChecks.mock.calls).toEqual(expectedChecks.mock.calls);
  expect(fires.filter(fire => fire.rule === "model_patrol")).toHaveLength(20);
  expect(fires.find(fire => fire.objectId === "patrol_00000")).toMatchObject({ extra: { activity: {
    sparse_00000: now, sparse_01024: old,
  } } });
  const patrolPages = pages.mock.calls.filter(([statuses]) => statuses.includes("starting"));
  expect(patrolPages).toHaveLength(Math.ceil(1025 / 128));
  expect(patrolPages.every(([, options, dotId]) => options.limit === 128 && options.throughId === "sparse_01024" && dotId === undefined)).toBe(true);
  // The four ordinary Agent rule groups and one patrol scan each read N/128.
  expect(pages).toHaveBeenCalledTimes(5 * Math.ceil(1025 / 128));
  expect(fromRow).not.toHaveBeenCalled();
});

it("巡检页内分组保留受管、总 Dot、空 Dot、暂停和未到期间隔语义", async () => {
  const f = setup();
  const managed = { goalId: "goal", goalTitle: "load", revision: 1, scope: { kind: "materials" as const }, criteria: [], dependsOn: [], paused: false, history: [] };
  f.projector.upsert("workOrders", fx.workOrder({ id: "patrol_managed", status: "working", managed }));
  f.projector.upsert("workflows", fx.workflow({ id: "patrol_workflow", managedRevision: 1 }));
  for (const dot of [
    fx.dot({ id: "patrol_empty" }), fx.dot({ id: "patrol_total", role: "chief" }),
    fx.dot({ id: "patrol_compacting", compacting: true }),
    fx.dot({ id: "patrol_recent", patrol: { seq: 3, lastAt: now } }),
    fx.dot({ id: "patrol_managed" }), fx.dot({ id: "patrol_future", patrolIntervalMin: 60 * 48 }),
    fx.dot({ id: "patrol_paused", status: "paused" }), fx.dot({ id: "patrol_valid", status: "idle" }),
  ]) f.projector.upsert("dots", dot);
  for (const [id, dotId, refs] of [
    ["a_order", "patrol_managed", { workOrderId: "patrol_managed" }],
    ["b_workflow", "patrol_managed", { workflowId: "patrol_workflow" }],
    ["c_total", "patrol_total", {}], ["d_future", "patrol_future", {}],
    ["e_paused", "patrol_paused", {}], ["f_valid", "patrol_valid", {}],
    ["g_compacting", "patrol_compacting", {}],
    ["h_recent", "patrol_recent", {}], ["i_finishing", "patrol_valid", { status: "finishing" }],
  ] as const) f.projector.upsert("agents", fx.agent({ id, dotId, status: "running", runningSince: old, updatedAt: now, ...refs }));
  const input = config(), expectedChecks = vi.fn(), actualChecks = vi.fn();
  const legacy = { find: f.store.find.bind(f.store), get: f.store.get.bind(f.store), sum: f.store.sum.bind(f.store) };
  const expected = evaluateWatchdog(legacy, { ...input, onPatrolCheck: expectedChecks });
  expect(await evaluateWatchdogAsync(f.store, { ...input, onPatrolCheck: actualChecks }, async () => {})).toEqual(expected);
  expect(actualChecks.mock.calls).toEqual(expectedChecks.mock.calls);
  expect(expected.filter(fire => fire.rule === "model_patrol").map(fire => fire.objectId)).toEqual(["patrol_valid"]);
});

it("巡检后页读取失败后下一轮重试，保留固定高水位且不持有事务", async () => {
  const f = setup();
  f.db.tx(() => { for (let i = 0; i < 260; i++) f.projector.upsert("agents", fx.agent({ id: "patrol_" + key(i),
    dotId: "dot_1", status: "starting", runningSince: old, updatedAt: now, lastActivityAt: old })); });
  const read = f.store.watchdogAgentPage.bind(f.store);
  let fail = true;
  const pages = vi.spyOn(f.store, "watchdogAgentPage").mockImplementation((statuses, options, dotId) => {
    expect(f.db.inTransaction).toBe(false);
    if (fail && statuses.includes("starting") && options.afterId !== undefined) {
      fail = false; throw Error("interrupted patrol read");
    }
    return read(statuses, options, dotId);
  });
  await expect(evaluateWatchdogAsync(f.store, config(), async () => {})).rejects.toThrow("interrupted patrol read");
  pages.mockClear();
  let appended = false;
  const fires = await evaluateWatchdogAsync(f.store, config(), async () => {
    expect(f.db.inTransaction).toBe(false);
    if (!appended && pages.mock.calls.some(([statuses]) => statuses.includes("starting"))) {
      appended = true;
      f.projector.upsert("agents", fx.agent({ id: "zz_after_watermark", dotId: "dot_1", status: "starting", runningSince: old, updatedAt: now, lastActivityAt: old }));
    }
  });
  expect(appended).toBe(true);
  const patrol = fires.find(fire => fire.rule === "model_patrol")!;
  expect(Object.keys(patrol.extra!.activity!)).toHaveLength(260);
  expect(patrol.extra!.activity).not.toHaveProperty("zz_after_watermark");
  const patrolPages = pages.mock.calls.filter(([statuses]) => statuses.includes("starting"));
  expect(patrolPages).toHaveLength(3);
  expect(patrolPages.every(([, options]) => options.throughId === "patrol_00259")).toBe(true);
  const next = await evaluateWatchdogAsync(f.store, config(), async () => {});
  expect(next.find(fire => fire.rule === "model_patrol")!.extra!.activity).toHaveProperty("zz_after_watermark");
});

it("C67 patrol writes the full Agent snapshot, keeping indexes correct on fallback and rollback", () => {
  const f = setup();
  const first = fx.agent({ id: "ag_mark", dotId: "dot_1", status: "running", workOrderId: null,
    patrolMark: { turnId: "turn", toolCalls: 1 } });
  const run = vi.spyOn(f.db, "run");
  f.projector.upsert("agents", first);
  run.mockClear();
  const marked = { ...first, patrolMark: { turnId: "turn", toolCalls: 2 } };
  f.projector.upsert("agents", marked);
  expect(run.mock.calls.some(([q]) => q.startsWith("INSERT INTO agents "))).toBe(false);
  expect(f.store.get("agents", first.id)).toEqual(marked);
  expect(() => f.db.tx(() => {
    f.projector.upsert("agents", first);
    throw new Error("rollback");
  })).toThrow("rollback");
  expect(f.store.get("agents", first.id)).toEqual(marked);
  const reassigned = { ...marked, status: "stopped" as const, workOrderId: "changed" };
  f.projector.upsert("agents", reassigned);
  expect(f.store.find("agents", { status: "stopped", workOrderId: "changed" })).toEqual([reassigned]);
  expect(f.store.find("agents", { status: "running" })).toEqual([]);
});
