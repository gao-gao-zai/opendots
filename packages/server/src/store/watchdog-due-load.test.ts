// SPDX-License-Identifier: GPL-3.0-or-later
import { afterEach, describe, expect, it, vi } from "vitest";
import { DEFAULT_SETTINGS } from "@opendots/contracts";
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
