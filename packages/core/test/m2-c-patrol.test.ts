// SPDX-License-Identifier: GPL-3.0-or-later
// C 块：模型巡检（m2-spec 5.2）和停滞检测（5.3）。CoreSim 加手动时间，命令直接提交 watchdog.fire。
import { describe, expect, it } from "vitest";
import { AGENT_MCP_SERVER_NAME, ids, type WorkOrder } from "@opendots/contracts";
import { isUntrackedAgent } from "../src/board.ts";
import { Draft } from "../src/draft.ts";
import { CoreSim, MODEL, boot, deliveries, endTurn, report, setup, spawn } from "./regress/helpers.ts";

const MIN = 60_000;

let mutations = 0;
/** 直接改读模型（造出总 Dot、总 Dot 下的单这类还建不出来的状态）。 */
function mutate(s: CoreSim, fn: (d: Draft) => void): void {
  const d = new Draft(s.state, { now: s.now, newId: (k) => s.newId(k) });
  fn(d);
  s.state.apply(d.output(), `cmd:mutate:c:${++mutations}`, s.now);
}

/** 看门狗到点：照 server 的写法用 patrol.seq 当版本。 */
function patrol(s: CoreSim, dotId: string, activity: Record<string, string> = {}, version?: number) {
  const seq = version ?? s.get("dots", dotId).patrol.seq;
  return s.run(
    "watchdog",
    { type: "watchdog.fire", payload: { rule: "model_patrol", objectId: dotId, version: seq, repeat: null, extra: { activity } } },
    `${ids.watchdog("model_patrol", dotId, seq)}:${++mutations}`,
  );
}

const types = (r: { events: readonly { type: string }[] }) => r.events.map((e) => e.type);
const texts = (s: CoreSim, dotId: string, kind: string) => deliveries(s, dotId, kind).map((x: { text: string }) => x.text);

let itemNo = 0;
function item(s: CoreSim, agentId: string, type: string, extra: Record<string, unknown> = {}) {
  const a = s.get("agents", agentId);
  const n = ++itemNo;
  return s.ingest(agentId, {
    type: "item.updated",
    turnId: a.currentTurnId,
    item: { id: `itm:codex:${agentId}:${n}`, nativeId: `n${n}`, type, status: "completed", text: null, command: null, cwd: null, exitCode: null, output: null, files: null, requestId: null, ...extra },
  });
}

function approval(s: CoreSim, agentId: string, status: "pending" | "resolved" = "pending") {
  const a = s.get("agents", agentId);
  return s.ingest(agentId, {
    type: "request.updated",
    turnId: a.currentTurnId,
    request: {
      id: `req:codex:${agentId}:1:1`,
      kind: "agent_approval",
      status,
      nativeMethod: "item/commandExecution/requestApproval",
      nativeParams: {},
      title: "跑命令",
      body: "rm -rf build",
      hasFullText: true,
      isBlocking: true,
      options: [{ id: "accept", label: "同意" }],
      itemNativeId: null,
    },
  });
}

function openWorkOrder(s: CoreSim, dotId: string, title = "补齐登录接口"): string {
  return (s.run("dot", { type: "work_order.open", payload: { dotId, title } }).result as { workOrderId: string }).workOrderId;
}

function startAgent(s: CoreSim, dotId: string, ws: string, extra: Record<string, unknown> = {}): string {
  const { agentId } = spawn(s, dotId, ws, extra);
  boot(s, agentId);
  return agentId;
}

function worktreeNamed(s: CoreSim, dotId: string, projectId: string, name: string): string {
  const r = s.run("dot", { type: "workspace.request", payload: { dotId, projectId, kind: "worktree", shortName: name } }).result as { workspaceId: string };
  const eff = s.one("workspace.create_worktree", (e) => (e.body.payload as { workspaceId: string }).workspaceId === r.workspaceId);
  s.succeed(eff, { path: `/data/worktrees/${r.workspaceId}`, branch: `opendots/${name}`, headCommit: "base1" });
  return r.workspaceId;
}

function secondDot(s: CoreSim, projectId: string, name = "总管"): string {
  const dotId = (s.run("user", { type: "dot.create", payload: { name, model: MODEL, projectIds: [projectId] } }).result as { dotId: string }).dotId;
  const rot = s.one("dot.session.rotate", (e) => (e.body.payload as { dotId: string }).dotId === dotId);
  s.run("runtime", { type: "dot.session.rotated", payload: { dotId, oldSessionId: null, newSession: { nonce: "efgh5678", systemPrompt: "sys", tools: [] } } });
  s.succeed(rot);
  return dotId;
}

const stall = (s: CoreSim, woId: string): WorkOrder["stall"] => s.get("workOrders", woId).stall;

describe("C 块：模型巡检什么时候到点（m2-spec 5.2）", () => {
  it("运行满一个间隔才第一次巡检；复核不通过 seq 也加一、lastAt 不动；之后按上次巡检的时间算", () => {
    const { s, dotId, rootWs } = setup();
    const agentId = startAgent(s, dotId, rootWs);
    expect(s.get("agents", agentId).runningSince).toBe(s.now);

    s.advance(14 * MIN);
    const early = patrol(s, dotId);
    expect(types(early)).toEqual(["dot.updated", "timer.skipped"]);
    expect(early.events[1]).toMatchObject({ payload: { reason: "还没到巡检时间" } });
    expect(s.get("dots", dotId).patrol).toEqual({ seq: 1, lastAt: null });
    expect(deliveries(s, dotId, "patrol")).toHaveLength(0);

    s.advance(MIN);
    const due = patrol(s, dotId);
    expect(types(due)).toContain("watchdog.fired");
    expect(s.get("dots", dotId).patrol).toEqual({ seq: 2, lastAt: s.now });
    const [p] = deliveries(s, dotId, "patrol");
    expect(p).toMatchObject({ kind: "patrol", source: "platform", attrs: { patrol: "1" }, status: "pending" });
    expect(p!.text).toMatch(/^模型巡检（第 2 次）。手下运行中的 Agent：/);
    // 巡检不动 Agent 的 updatedAt，免得把"多久没有动静"的看门狗推后
    expect(s.get("agents", agentId).updatedAt).not.toBe(s.now);
    expect(s.get("agents", agentId).patrolMark).toEqual({ turnId: s.get("agents", agentId).currentTurnId, toolCalls: 0 });

    s.advance(14 * MIN);
    patrol(s, dotId);
    expect(deliveries(s, dotId, "patrol")).toHaveLength(1);
    s.advance(MIN);
    patrol(s, dotId);
    expect(texts(s, dotId, "patrol")[1]).toMatch(/^模型巡检（第 4 次，距上次 15 分钟）/);
  });

  it("旧的版本号（已经处理过的那一次）什么都不改", () => {
    const { s, dotId, rootWs } = setup();
    startAgent(s, dotId, rootWs);
    s.advance(15 * MIN);
    patrol(s, dotId);
    const before = s.get("dots", dotId).patrol;
    const again = patrol(s, dotId, {}, 0);
    expect(types(again)).toEqual(["timer.skipped"]);
    expect(again.events[0]).toMatchObject({ payload: { reason: "已经处理过" } });
    expect(s.get("dots", dotId).patrol).toEqual(before);
  });

  it("总 Dot 不巡检；Dot 暂停、出错、上下文满时不巡检；没有运行中的 Agent 不巡检", () => {
    const { s, dotId, rootWs, projectId } = setup();
    startAgent(s, dotId, rootWs);
    s.advance(20 * MIN);
    for (const status of ["paused", "error", "context_full"] as const) {
      mutate(s, (d) => d.update("dots", dotId, { status }));
      const r = patrol(s, dotId);
      expect(r.events.at(-1)).toMatchObject({ type: "timer.skipped", payload: { reason: `Dot 处于 ${status}，不巡检` } });
    }
    mutate(s, (d) => d.update("dots", dotId, { status: "idle", role: "chief" }));
    expect(patrol(s, dotId).events.at(-1)).toMatchObject({ payload: { reason: "总 Dot 不巡检" } });
    expect(s.get("dots", dotId).patrol).toEqual({ seq: 4, lastAt: null });

    const other = secondDot(s, projectId, "空闲的");
    expect(patrol(s, other).events.at(-1)).toMatchObject({ payload: { reason: "没有运行中的 Agent" } });
    expect(deliveries(s, dotId, "patrol")).toHaveLength(0);
  });

  it("等审批的时间不算：回到 running 后从回来那一刻重新计时", () => {
    const { s, dotId, rootWs } = setup();
    const agentId = startAgent(s, dotId, rootWs);
    s.advance(10 * MIN);
    approval(s, agentId);
    expect(s.get("agents", agentId)).toMatchObject({ status: "waiting", runningSince: null });
    s.advance(60 * MIN);
    expect(patrol(s, dotId).events.at(-1)).toMatchObject({ payload: { reason: "没有运行中的 Agent" } });
    s.advance(60 * MIN);
    approval(s, agentId, "resolved");
    expect(s.get("agents", agentId)).toMatchObject({ status: "running", runningSince: s.now });
    s.advance(10 * MIN);
    expect(patrol(s, dotId).events.at(-1)).toMatchObject({ payload: { reason: "还没到巡检时间" } });
    s.advance(5 * MIN);
    patrol(s, dotId);
    expect(texts(s, dotId, "patrol")[0]).toContain("这次连续运行 15 分钟（不含等审批的时间）");
  });

  it("Dot 自己的巡检间隔优先；从 M1 升级上来没有 runningSince 时用这一轮的开始时间", () => {
    const { s, dotId, rootWs } = setup();
    const agentId = startAgent(s, dotId, rootWs);
    mutate(s, (d) => {
      d.update("dots", dotId, { patrolIntervalMin: 30 });
      d.put("agents", { ...d.get("agents", agentId)!, runningSince: null });
    });
    s.advance(20 * MIN);
    expect(patrol(s, dotId).events.at(-1)).toMatchObject({ payload: { reason: "还没到巡检时间" } });
    s.advance(10 * MIN);
    patrol(s, dotId);
    expect(texts(s, dotId, "patrol")[0]).toContain("这次连续运行 30 分钟");
  });
});

describe("C 块：巡检摘要（m2-spec 5.2）", () => {
  it("运行时长、自上次巡检的工具调用次数、中间消息条数、最后一次动静；submit_report 不算工具调用", () => {
    const { s, dotId, rootWs } = setup();
    const agentId = startAgent(s, dotId, rootWs);
    const turnId = s.get("agents", agentId).currentTurnId!;
    item(s, agentId, "command", { command: "pnpm test", cwd: "/w", exitCode: 1, output: "" });
    item(s, agentId, "file_change", { files: [] });
    item(s, agentId, "tool_call", { tool: { server: AGENT_MCP_SERVER_NAME, name: "submit_report" } });
    item(s, agentId, "assistant_message", { text: "先看看测试" });
    expect(s.get("agentTurns", turnId).toolCalls).toBe(2);

    s.advance(15 * MIN);
    patrol(s, dotId, { [agentId]: new Date(Date.parse(s.now) - MIN).toISOString() });
    const first = texts(s, dotId, "patrol")[0]!;
    expect(first).toContain(`- ${agentId}「写代码」[running] 没有任务单：这次连续运行 15 分钟（不含等审批的时间）`);
    expect(first).toContain("自上次巡检调用工具 2 次（这一轮共 2 次）");
    expect(first).toContain("新的中间消息 1 条，随本批送达");
    expect(first).toContain("最后一次动静在 1 分钟前");
    expect(first).toContain("没有问题就直接结束这一轮");
    expect(first).not.toContain("任务单进展");

    item(s, agentId, "tool_call", { tool: { server: "docs", name: "lookup" } });
    s.advance(15 * MIN);
    patrol(s, dotId);
    const second = texts(s, dotId, "patrol")[1]!;
    expect(second).toContain("自上次巡检调用工具 1 次（这一轮共 3 次）");
    expect(second).not.toContain("最后一次动静");
  });

  it("交接过来、还没登记进任务单的写\"交接过来、未挂任务单\"；Dot 自己没挂单派的写\"没有任务单\"，不写\"未挂任务单\"（和状态板、dot_status 同一个条件）", () => {
    const { s, dotId, rootWs } = setup();
    const own = startAgent(s, dotId, rootWs, { title: "自己派的", preset: "read_only" });
    const handed = startAgent(s, dotId, rootWs, { title: "交过来的" });
    // 交接过来的：直接改读模型造出来（agent.handover 只收你建的 Agent）。
    mutate(s, (d) => {
      const a = d.get("agents", handed)!;
      d.put("agents", { ...a, createdBy: "user", takenOverAt: s.now });
    });
    s.advance(15 * MIN);
    patrol(s, dotId);
    const text = texts(s, dotId, "patrol")[0]!;
    expect(text).toContain(`- ${handed}「交过来的」[running] 交接过来、未挂任务单：`);
    expect(text).toContain(`- ${own}「自己派的」[running] 没有任务单：`);
    expect(text).not.toContain(`- ${own}「自己派的」[running] 交接过来`);
    // "未挂任务单"只出现在交接过来的那一行（core 的 isUntrackedAgent）
    for (const id of [own, handed]) {
      const line = text.split("\n").find((l) => l.startsWith(`- ${id}「`))!;
      expect(line.includes("未挂任务单"), id).toBe(isUntrackedAgent(s.get("agents", id)));
    }
  });

  it("收尾中的写第几步；在等你的单独列出，不算运行中", () => {
    const { s, dotId, rootWs, projectId } = setup();
    s.run("user", { type: "command_config.propose", payload: { projectId, kind: "check", name: "test", commandLine: "pnpm test" } });
    const cfg = s.state.find("requests", { kind: "command_config_approval" })[0]!;
    s.run("user", { type: "request.respond", payload: { requestId: cfg.id, by: "user", optionId: "approve" } });
    const a = startAgent(s, dotId, rootWs);
    const b = startAgent(s, dotId, rootWs, { preset: "read_only", title: "查资料" });
    s.advance(5 * MIN);
    report(s, a);
    endTurn(s, a);
    expect(s.get("agents", a).finishing?.step).toBe(4);
    approval(s, b);
    s.advance(12 * MIN);
    patrol(s, dotId);
    const text = texts(s, dotId, "patrol")[0]!;
    expect(text).toContain(`- ${a}「写代码」[finishing] 没有任务单：收尾第 4 步（项目检查），已 12 分钟。`);
    expect(text).toContain(`在等你的（不算运行中）：${b}「查资料」等审批 12 分钟。`);
    expect(text).not.toContain(`- ${b}`);
  });

  it("Agent 很多时每个只留一行，整条不超过 4000 字", () => {
    const { s, dotId, rootWs } = setup({ maxAgents: 40 });
    for (let i = 0; i < 30; i++) startAgent(s, dotId, rootWs, { preset: "read_only", title: `第 ${i} 个任务：${"很长的标题".repeat(20)}` });
    s.advance(15 * MIN);
    patrol(s, dotId);
    const text = texts(s, dotId, "patrol")[0]!;
    expect(text.length).toBeLessThanOrEqual(4100);
    expect(text).toContain("运行 15 分钟，工具 0 次，中间消息 0 条");
  });
});

describe("C 块：停滞检测（m2-spec 5.3）", () => {
  it("连续 3 次巡检没有进展：提醒专业 Dot、通知你；再 3 次升到第二次提醒；之后不再提醒；通知只留一条", () => {
    const { s, dotId, rootWs } = setup();
    const wo = openWorkOrder(s, dotId);
    startAgent(s, dotId, rootWs, { workOrderId: wo });
    s.advance(15 * MIN);
    patrol(s, dotId);
    expect(stall(s, wo)).toEqual({ count: 1, level: 0, lastCheckedAt: s.now, lastErrorSignature: null });
    expect(texts(s, dotId, "patrol")[0]).toContain(`- ${wo}「补齐登录接口」：没有新提交，也没有新结论。连续没有实质进展：1/3。`);
    s.advance(15 * MIN);
    patrol(s, dotId);
    expect(deliveries(s, dotId, "stall_detected")).toHaveLength(0);
    s.advance(15 * MIN);
    patrol(s, dotId);
    expect(stall(s, wo)).toMatchObject({ count: 0, level: 1 });
    const [first] = deliveries(s, dotId, "stall_detected");
    expect(first).toMatchObject({ source: "platform", attrs: { work_order: wo, patrols: "3" } });
    expect(first!.text).toContain("用 plan_update 重新规划");
    expect(first!.text).toContain("平台不会自动取消任务单，也不会停掉 Agent");
    expect(texts(s, dotId, "patrol")[2]).toContain("已发出停滞提醒");
    const notes = () => s.state.find("notifications", { workOrderId: wo, kind: "work_order_stalled" });
    expect(notes()).toHaveLength(1);
    mutate(s, (d) => d.put("notifications", { ...notes()[0]!, status: "read", readAt: s.now }));

    for (let i = 0; i < 3; i++) {
      s.advance(15 * MIN);
      patrol(s, dotId);
    }
    expect(stall(s, wo)).toMatchObject({ count: 0, level: 2 });
    expect(deliveries(s, dotId, "stall_detected")).toHaveLength(2);
    expect(texts(s, dotId, "stall_detected")[1]).toContain("这是第二次提醒");
    expect(notes()).toHaveLength(1);
    expect(notes()[0]).toMatchObject({ status: "unread", readAt: null });
    expect(notes()[0]!.body).toContain("这是第二次");

    for (let i = 0; i < 4; i++) {
      s.advance(15 * MIN);
      patrol(s, dotId);
    }
    expect(stall(s, wo)).toMatchObject({ count: 0, level: 2, lastCheckedAt: s.now });
    expect(deliveries(s, dotId, "stall_detected")).toHaveLength(2);
    expect(texts(s, dotId, "patrol").at(-1)).toContain("已经提醒并上报过，有了实质进展之前不再提醒");
  });

  it("只改计划不算进展；交回 done 的汇报算，计数和级别清零", () => {
    const { s, dotId, rootWs } = setup();
    const wo = openWorkOrder(s, dotId);
    startAgent(s, dotId, rootWs, { workOrderId: wo });
    for (let i = 0; i < 3; i++) {
      s.advance(15 * MIN);
      s.run("dot", { type: "plan.update", payload: { dotId, workOrderId: wo, steps: [{ title: `第 ${i} 版计划`, status: "done" }] } });
      patrol(s, dotId);
    }
    expect(stall(s, wo)).toMatchObject({ count: 0, level: 1 });

    s.advance(15 * MIN);
    const b = startAgent(s, dotId, rootWs, { workOrderId: wo, preset: "read_only", title: "查资料" });
    report(s, b);
    endTurn(s, b);
    expect(s.get("agents", b).status).toBe("completed");
    patrol(s, dotId);
    expect(stall(s, wo)).toEqual({ count: 0, level: 0, lastCheckedAt: s.now, lastErrorSignature: null });
    expect(texts(s, dotId, "patrol").at(-1)).toContain(`- ${wo}「补齐登录接口」：自上次巡检有done 或 partial 的汇报 1 份。连续没有实质进展：0/3。`);
  });

  it("总 Dot 下的单：第二次停滞时再上报总 Dot；第一次不上报", () => {
    const { s, dotId, rootWs, projectId } = setup();
    const chief = secondDot(s, projectId);
    mutate(s, (d) => d.update("dots", chief, { role: "chief" }));
    const wo = openWorkOrder(s, dotId);
    mutate(s, (d) => d.update("workOrders", wo, { origin: "dot", issuerDotId: chief }));
    startAgent(s, dotId, rootWs, { workOrderId: wo });
    for (let i = 0; i < 3; i++) {
      s.advance(15 * MIN);
      patrol(s, dotId);
    }
    expect(deliveries(s, chief, "stall_detected")).toHaveLength(0);
    expect(texts(s, dotId, "stall_detected")[0]).toContain("这张单是总 Dot 下发的，会转给总 Dot");
    for (let i = 0; i < 3; i++) {
      s.advance(15 * MIN);
      patrol(s, dotId);
    }
    const up = deliveries(s, chief, "stall_detected");
    expect(up).toHaveLength(1);
    expect(up[0]).toMatchObject({ source: "platform", attrs: { work_order: wo, dot: dotId } });
    expect(up[0]!.text).toContain("work_order_cancel");
    expect(texts(s, dotId, "stall_detected")[1]).toContain("已经上报给下单的总 Dot");
  });

  it("名下的 Agent 都在等额度：冻结，不加一也不清零", () => {
    const { s, dotId, rootWs } = setup();
    const wo = openWorkOrder(s, dotId);
    startAgent(s, dotId, rootWs, { title: "别的活" }); // 让 Dot 有运行中的 Agent，巡检照常
    const b = startAgent(s, dotId, rootWs, { workOrderId: wo, preset: "read_only" });
    s.advance(15 * MIN);
    patrol(s, dotId);
    expect(stall(s, wo).count).toBe(1);
    s.advance(5 * MIN);
    endTurn(s, b, "failed", { kind: "usage_limit", message: "额度用完了" });
    expect(s.get("agents", b).status).toBe("limited");
    for (let i = 0; i < 3; i++) {
      s.advance(15 * MIN);
      patrol(s, dotId);
    }
    expect(stall(s, wo).count).toBe(1);
    expect(deliveries(s, dotId, "stall_detected")).toHaveLength(0);
    expect(texts(s, dotId, "patrol").at(-1)).toContain("名下的 Agent 都在等你、等额度或等名额，这次不计数");
    // 等额度失败的那一轮也不算连续失败
    expect(s.get("agents", b).failedTurnStreak).toBe(0);
  });

  it("名下还有跑完一轮、在等 Dot 下一步的 idle Agent：不冻结，照常计数", () => {
    const { s, dotId, rootWs } = setup();
    const wo = openWorkOrder(s, dotId);
    startAgent(s, dotId, rootWs, { title: "别的活" });
    const b = startAgent(s, dotId, rootWs, { workOrderId: wo, preset: "read_only" });
    const c = startAgent(s, dotId, rootWs, { workOrderId: wo, preset: "read_only", title: "查资料" });
    s.advance(5 * MIN);
    endTurn(s, b, "failed", { kind: "usage_limit", message: "额度用完了" });
    endTurn(s, c, "failed", { kind: "other", message: "boom" });
    expect([s.get("agents", b).status, s.get("agents", c).status]).toEqual(["limited", "idle"]);
    s.advance(10 * MIN);
    patrol(s, dotId);
    expect(stall(s, wo)).toMatchObject({ count: 1, lastErrorSignature: "error:boom" });
    // 这段时间没再出错（c 又开了一轮，还在跑）：沿用上次记下的签名
    s.run("dot", { type: "agent.message.send", payload: { agentId: c, text: "继续", from: "dot" } });
    s.succeed(s.one("agent.send", (e) => (e.body.payload as { agentId: string }).agentId === c));
    s.ingest(c, { type: "turn.updated", turnId: s.get("agents", c).currentTurnId!, status: "running", nativeTurnId: "t2" });
    s.advance(15 * MIN);
    patrol(s, dotId);
    expect(stall(s, wo)).toMatchObject({ count: 2, lastErrorSignature: "error:boom" });
  });

  it("一直在提交、一直报同一个错：不算进展；换了个错就算", () => {
    const { s, dotId, rootWs, projectId } = setup({ maxAgents: 10 });
    const wo = openWorkOrder(s, dotId);
    startAgent(s, dotId, rootWs, { title: "别的活", preset: "read_only" });
    /** 在新 worktree 里跑一轮：报错、失败、检查点提交成功。 */
    const failingTurn = (name: string, message: string, commit: string) => {
      const ws = worktreeNamed(s, dotId, projectId, name);
      const a = startAgent(s, dotId, ws, { workOrderId: wo });
      item(s, a, "error", { status: "failed", text: message });
      endTurn(s, a, "failed", { kind: "other", message });
      s.succeed(s.one("checkpoint.commit", (e) => (e.body.payload as { agentId: string }).agentId === a), {
        commit,
        skipped: null,
        head: commit,
        excludedLarge: [],
        excludedArtifacts: [],
      });
      expect(s.get("agents", a).status).toBe("idle");
      expect(s.get("agentTurns", s.get("agents", a).currentTurnId!).checkpointCommit).toBe(commit);
      return a;
    };
    s.advance(5 * MIN);
    failingTurn("w1", "Error: build failed in /data/worktrees/ws_1/src/a.ts at line 12", "c1");
    s.advance(10 * MIN);
    patrol(s, dotId);
    const sig = "error:error: build failed in a.ts at line #";
    expect(stall(s, wo)).toMatchObject({ count: 0, lastErrorSignature: sig });

    s.advance(5 * MIN);
    failingTurn("w2", "Error: build failed in /data/worktrees/ws_2/src/a.ts at line 13", "c2");
    s.advance(10 * MIN);
    patrol(s, dotId);
    expect(stall(s, wo)).toMatchObject({ count: 1, lastErrorSignature: sig });
    expect(texts(s, dotId, "patrol").at(-1)).toContain("有新的检查点提交，但一直报同一个错，不算进展。连续没有实质进展：1/3。");

    s.advance(5 * MIN);
    failingTurn("w3", "TypeError: x is undefined", "c3");
    s.advance(10 * MIN);
    patrol(s, dotId);
    expect(stall(s, wo)).toMatchObject({ count: 0, lastErrorSignature: "error:typeerror: x is undefined" });
  });

  it("一轮刚结束、检查点还没出来：这次不计数，下次连同它一起看", () => {
    const { s, dotId, rootWs, projectId } = setup();
    const wo = openWorkOrder(s, dotId);
    startAgent(s, dotId, rootWs, { title: "别的活", preset: "read_only" });
    const ws = worktreeNamed(s, dotId, projectId, "w1");
    const a = startAgent(s, dotId, ws, { workOrderId: wo });
    s.advance(15 * MIN);
    endTurn(s, a);
    expect(s.get("agents", a).finishing?.step).toBe(2);
    patrol(s, dotId);
    expect(stall(s, wo)).toEqual({ count: 0, level: 0, lastCheckedAt: null, lastErrorSignature: null });
    expect(texts(s, dotId, "patrol").at(-1)).toContain("有一轮刚结束，结果还没出来，这次不计数");
    s.succeed(s.one("checkpoint.commit"), { commit: "c1", skipped: null, head: "c1", excludedLarge: [], excludedArtifacts: [] });
    s.advance(15 * MIN);
    patrol(s, dotId);
    expect(stall(s, wo)).toMatchObject({ count: 0, lastCheckedAt: s.now });
    expect(texts(s, dotId, "patrol").at(-1)).toContain("自上次巡检有新的检查点提交 1 个");
  });

  it("撞额度失败的轮次整轮不看：反复撞额度、照样有提交，不算一直报同一个错（D-96）", () => {
    const { s, dotId, rootWs, projectId } = setup({ maxAgents: 10 });
    const wo = openWorkOrder(s, dotId);
    startAgent(s, dotId, rootWs, { title: "别的活", preset: "read_only" });
    // 挂在单上、一直在跑的 Agent：名下不全是等额度的，不冻结。
    startAgent(s, dotId, rootWs, { workOrderId: wo, preset: "read_only", title: "查资料" });
    const LIMIT = "You've hit your usage limit. Try again at 3:05 PM.";
    /** 在新 worktree 里跑一轮：Codex 先发额度错误的通知，这一轮因为额度受限失败，检查点提交成功。 */
    const limitedTurn = (name: string, commit: string) => {
      const ws = worktreeNamed(s, dotId, projectId, name);
      const a = startAgent(s, dotId, ws, { workOrderId: wo });
      item(s, a, "error", { status: "failed", text: LIMIT });
      endTurn(s, a, "failed", { kind: "usage_limit", message: LIMIT });
      s.succeed(s.one("checkpoint.commit", (e) => (e.body.payload as { agentId: string }).agentId === a), {
        commit,
        skipped: null,
        head: commit,
        excludedLarge: [],
        excludedArtifacts: [],
      });
      expect(s.get("agents", a).status).toBe("limited");
      return a;
    };
    s.advance(5 * MIN);
    limitedTurn("w1", "c1");
    s.advance(10 * MIN);
    patrol(s, dotId);
    expect(stall(s, wo)).toMatchObject({ count: 0, lastErrorSignature: null });

    s.advance(5 * MIN);
    const a2 = limitedTurn("w2", "c2");
    s.advance(10 * MIN);
    patrol(s, dotId);
    expect(stall(s, wo)).toMatchObject({ count: 0, lastErrorSignature: null });
    expect(texts(s, dotId, "patrol").at(-1)).toContain("自上次巡检有新的检查点提交 1 个");
    // 规则检查也不算（noteTurnOutcome 同一条规则）。
    expect(s.get("agents", a2)).toMatchObject({ errorStreak: null, failedTurnStreak: 0 });
  });

  it("一轮结束没汇报、平台在追问：这次不计数，追问交回 done 的汇报算进展", () => {
    const { s, dotId, rootWs } = setup();
    const wo = openWorkOrder(s, dotId);
    startAgent(s, dotId, rootWs, { title: "别的活", preset: "read_only" });
    const a = startAgent(s, dotId, rootWs, { workOrderId: wo });
    s.advance(15 * MIN);
    endTurn(s, a);
    // 收尾第 3 步开了追问的那一轮：Agent 回到 running，finishing 已经清掉。
    const cur = s.get("agents", a);
    expect(cur).toMatchObject({ status: "running", finishing: null });
    expect(s.get("agentTurns", cur.currentTurnId!).kind).toBe("followup");
    patrol(s, dotId);
    expect(stall(s, wo)).toEqual({ count: 0, level: 0, lastCheckedAt: null, lastErrorSignature: null });
    expect(texts(s, dotId, "patrol").at(-1)).toContain("有一轮刚结束，结果还没出来，这次不计数");

    s.succeed(s.one("agent.followup_report"));
    report(s, a);
    endTurn(s, a);
    expect(s.get("agents", a).status).toBe("completed");
    s.advance(15 * MIN);
    patrol(s, dotId);
    expect(stall(s, wo)).toMatchObject({ count: 0, lastCheckedAt: s.now });
    expect(texts(s, dotId, "patrol").at(-1)).toContain("自上次巡检有done 或 partial 的汇报 1 份");
  });

  it("追问只等一次巡检：追问的那一轮跨过一次巡检还没交回，下一次照常计数", () => {
    const { s, dotId, rootWs } = setup();
    const wo = openWorkOrder(s, dotId);
    startAgent(s, dotId, rootWs, { title: "别的活", preset: "read_only" });
    const a = startAgent(s, dotId, rootWs, { workOrderId: wo });
    s.advance(15 * MIN);
    endTurn(s, a);
    const followup = s.get("agents", a).currentTurnId!;
    expect(s.get("agentTurns", followup).kind).toBe("followup");
    patrol(s, dotId);
    expect(stall(s, wo)).toMatchObject({ count: 0, lastCheckedAt: null });
    expect(texts(s, dotId, "patrol").at(-1)).toContain("有一轮刚结束，结果还没出来，这次不计数");

    // 追问的那一轮一直在跑（Agent 在追问里接着干活）：它不晚于上次巡检开始，这次不再当成"结果还没出来"。
    s.advance(15 * MIN);
    patrol(s, dotId);
    expect(s.get("agents", a)).toMatchObject({ status: "running", currentTurnId: followup });
    expect(stall(s, wo)).toMatchObject({ count: 1, lastCheckedAt: s.now });
    expect(texts(s, dotId, "patrol").at(-1)).toContain("没有新提交，也没有新结论。连续没有实质进展：1/3。");
    s.advance(15 * MIN);
    patrol(s, dotId);
    expect(stall(s, wo)).toMatchObject({ count: 2 });
  });

  it("submitted 和 input_required 的单不在检查范围里", () => {
    const { s, dotId, rootWs } = setup();
    const wo = openWorkOrder(s, dotId);
    startAgent(s, dotId, rootWs, { workOrderId: wo });
    mutate(s, (d) => d.update("workOrders", wo, { status: "input_required", inputRequired: "要你拍板" }));
    for (let i = 0; i < 3; i++) {
      s.advance(15 * MIN);
      patrol(s, dotId);
    }
    expect(stall(s, wo).count).toBe(0);
    expect(texts(s, dotId, "patrol").at(-1)).not.toContain("任务单进展");
  });
});
