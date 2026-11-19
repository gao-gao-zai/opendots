// SPDX-License-Identifier: GPL-3.0-or-later
// C 块：按事件算的规则检查（m2-spec 5.4）——同一个错误反复出现、同一条命令连跑、连续失败的轮次，
// 同一步派了太多 Agent 的提醒，以及过了截止时间、一直没接受两条看门狗规则。
import { describe, expect, it } from "vitest";
import { AGENT_MCP_SERVER_NAME, ids } from "@opendots/contracts";
import { Draft } from "../src/draft.ts";
import { CoreSim, MODEL, boot, deliveries, endTurn, report, setup, spawn } from "./regress/helpers.ts";

const MIN = 60_000;

let mutations = 0;
function mutate(s: CoreSim, fn: (d: Draft) => void): void {
  const d = new Draft(s.state, { now: s.now, newId: (k) => s.newId(k) });
  fn(d);
  s.state.apply(d.output(), `cmd:mutate:c-rules:${++mutations}`, s.now);
}

let itemNo = 0;
function item(s: CoreSim, agentId: string, type: string, extra: Record<string, unknown> = {}, id?: string) {
  const a = s.get("agents", agentId);
  const n = ++itemNo;
  return s.ingest(agentId, {
    type: "item.updated",
    turnId: a.currentTurnId,
    item: { id: id ?? `itm:codex:${agentId}:${n}`, nativeId: `n${n}`, type, status: "completed", text: null, command: null, cwd: null, exitCode: null, output: null, files: null, requestId: null, ...extra },
  });
}
const cmd = (s: CoreSim, agentId: string, command: string, cwd = "/work/ws1") => item(s, agentId, "command", { command, cwd, exitCode: 1, output: "" });

function startAgent(s: CoreSim, dotId: string, ws: string, extra: Record<string, unknown> = {}): string {
  const { agentId } = spawn(s, dotId, ws, extra);
  boot(s, agentId);
  return agentId;
}

/** 空闲（或交过汇报）的 Agent 再开一轮。 */
let turnNo = 1;
function nextTurn(s: CoreSim, agentId: string): void {
  s.run("dot", { type: "agent.message.send", payload: { agentId, text: "继续", from: "dot" } });
  s.succeed(s.one("agent.send", (e) => (e.body.payload as { agentId: string }).agentId === agentId));
  const a = s.get("agents", agentId);
  s.ingest(agentId, { type: "turn.updated", turnId: a.currentTurnId!, status: "running", nativeTurnId: `t${++turnNo}` });
  expect(s.get("agents", agentId).status).toBe("running");
}

/** 一轮先报错、再失败（Codex 的错误通知加 turn/completed failed）。 */
function failingTurn(s: CoreSim, agentId: string, message: string): void {
  item(s, agentId, "error", { status: "failed", text: message });
  endTurn(s, agentId, "failed", { kind: "other", message });
}

const watchdogs = (s: CoreSim, dotId: string, rule?: string) =>
  deliveries(s, dotId, "watchdog").filter((x: { attrs: Record<string, string> }) => !rule || x.attrs.rule === rule);
const firedRules = (r: { events: readonly { type: string; payload: unknown }[] }) =>
  r.events.filter((e) => e.type === "watchdog.fired").map((e) => (e.payload as { rule: string }).rule);

function approveCheck(s: CoreSim, projectId: string): void {
  s.run("user", { type: "command_config.propose", payload: { projectId, kind: "check", name: "test", commandLine: "pnpm test" } });
  const cfg = s.state.find("requests", { kind: "command_config_approval" })[0]!;
  s.run("user", { type: "request.respond", payload: { requestId: cfg.id, by: "user", optionId: "approve" } });
}

function checkResult(s: CoreSim, agentId: string, status: "passed" | "failed", exitCode: number | null) {
  return s.succeed(s.one("check_run.execute", (e) => (e.body.payload as { agentId: string }).agentId === agentId), {
    status,
    results: [{ commandConfigId: null, name: "test", commandLine: "pnpm test", status, exitCode, durationMs: 10, outputTail: "", outputFile: null }],
    artifacts: [],
  });
}

describe("C 块：同一条命令连跑（command_loop）", () => {
  it("同一轮里同一条命令连续 5 次提醒一次：投给 Dot，命令原文另起一项 source=agent；之后不再提醒", () => {
    const { s, dotId, rootWs } = setup();
    const a = startAgent(s, dotId, rootWs);
    for (let i = 0; i < 4; i++) expect(firedRules(cmd(s, a, "pnpm test"))).toEqual([]);
    const fifth = cmd(s, a, "  pnpm test  ");
    expect(firedRules(fifth)).toEqual(["command_loop"]);
    const turn = s.get("agentTurns", s.get("agents", a).currentTurnId!);
    expect(turn.repeat).toMatchObject({ count: 5, warned: true });
    expect(turn.toolCalls).toBe(5);
    const ws = watchdogs(s, dotId, "command_loop");
    expect(ws.map((x: { source: string }) => x.source)).toEqual(["platform", "agent"]);
    expect(ws[0]).toMatchObject({ agentId: a, attrs: { agent: a, rule: "command_loop" } });
    expect(ws[0]!.text).toContain("连续跑了 5 次");
    expect(ws[0]!.text).not.toContain("pnpm test");
    expect(ws[1]!.text).toBe("命令：pnpm test\n目录：/work/ws1");
    for (let i = 0; i < 3; i++) expect(firedRules(cmd(s, a, "pnpm test"))).toEqual([]);
    expect(watchdogs(s, dotId, "command_loop")).toHaveLength(2);
  });

  it("中间改了文件、跑了别的命令、换了目录：重新计数", () => {
    const { s, dotId, rootWs } = setup();
    const a = startAgent(s, dotId, rootWs);
    const turnId = s.get("agents", a).currentTurnId!;
    for (let i = 0; i < 4; i++) cmd(s, a, "pnpm test");
    item(s, a, "file_change", { files: [] });
    expect(s.get("agentTurns", turnId).repeat).toBeNull();
    for (let i = 0; i < 4; i++) cmd(s, a, "pnpm test");
    cmd(s, a, "git status");
    for (let i = 0; i < 4; i++) cmd(s, a, "pnpm test");
    cmd(s, a, "pnpm test", "/work/other");
    expect(s.get("agentTurns", turnId).repeat).toMatchObject({ count: 1 });
    expect(watchdogs(s, dotId)).toHaveLength(0);
    for (let i = 0; i < 4; i++) cmd(s, a, "pnpm test", "/work/other");
    expect(watchdogs(s, dotId, "command_loop")).toHaveLength(2);
  });

  it("submit_report（opendots）不算工具调用、不打断连跑；别的工具调用算一次、也不打断；同一条目更新不重复计", () => {
    const { s, dotId, rootWs } = setup();
    const a = startAgent(s, dotId, rootWs);
    const turnId = s.get("agents", a).currentTurnId!;
    for (let i = 0; i < 3; i++) cmd(s, a, "pnpm test");
    item(s, a, "tool_call", { tool: { server: AGENT_MCP_SERVER_NAME, name: "submit_report" } });
    item(s, a, "tool_call", { status: "in_progress", tool: { server: "docs", name: "lookup" } }, "itm:codex:x:docs");
    item(s, a, "tool_call", { status: "completed", tool: { server: "docs", name: "lookup" } }, "itm:codex:x:docs");
    expect(s.get("agentTurns", turnId).toolCalls).toBe(4);
    cmd(s, a, "pnpm test");
    expect(firedRules(cmd(s, a, "pnpm test"))).toEqual(["command_loop"]);
    expect(s.get("agentTurns", turnId).toolCalls).toBe(6);
  });

  it("新的一轮重新计数", () => {
    const { s, dotId, rootWs } = setup();
    const a = startAgent(s, dotId, rootWs);
    for (let i = 0; i < 4; i++) cmd(s, a, "pnpm test");
    report(s, a);
    endTurn(s, a);
    nextTurn(s, a);
    for (let i = 0; i < 4; i++) cmd(s, a, "pnpm test");
    expect(watchdogs(s, dotId)).toHaveLength(0);
    expect(s.get("agentTurns", s.get("agents", a).currentTurnId!).toolCalls).toBe(4);
  });
});

describe("C 块：同一个错误反复出现（repeated_error）和连续失败的轮次（turn_failures）", () => {
  it("错误条目和随后的失败认成同一个错；同一签名连续 3 轮提醒一次，连续 3 轮失败也提醒一次；之后不再提醒", () => {
    const { s, dotId, rootWs } = setup();
    const a = startAgent(s, dotId, rootWs);
    failingTurn(s, a, "Error: ENOENT: no such file '/data/x/1.txt'\n  at foo (/a/b.js:1:2)");
    expect(s.get("agents", a)).toMatchObject({ errorStreak: { signature: "error:error: enoent: no such file '#.txt'", count: 1, warned: false }, failedTurnStreak: 1 });
    nextTurn(s, a);
    failingTurn(s, a, "Error: ENOENT: no such file '/data/x/2.txt'");
    expect(watchdogs(s, dotId)).toHaveLength(0);
    nextTurn(s, a);
    failingTurn(s, a, "Error: ENOENT: no such file '/data/y/3.txt'");
    expect(s.get("agents", a)).toMatchObject({ errorStreak: { count: 3, warned: true }, failedTurnStreak: 3 });
    const rep = watchdogs(s, dotId, "repeated_error");
    expect(rep.map((x: { source: string }) => x.source)).toEqual(["platform", "agent"]);
    expect(rep[0]!.text).toContain("同一个错误已经连续出现 3 次");
    expect(rep[1]!.text).toContain("Error: ENOENT: no such file '/data/y/3.txt'");
    const tf = watchdogs(s, dotId, "turn_failures");
    expect(tf).toHaveLength(1);
    expect(tf[0]).toMatchObject({ source: "platform", attrs: { agent: a, rule: "turn_failures" } });
    expect(tf[0]!.text).toContain("已经连续 3 轮失败了");

    nextTurn(s, a);
    failingTurn(s, a, "Error: ENOENT: no such file '/data/y/4.txt'");
    expect(watchdogs(s, dotId)).toHaveLength(3);
    expect(s.get("agents", a).failedTurnStreak).toBe(4);
  });

  it("签名不同就重新计；正常结束一轮清零连续失败，再连着失败 3 轮又提醒", () => {
    const { s, dotId, rootWs } = setup();
    const a = startAgent(s, dotId, rootWs);
    failingTurn(s, a, "error A");
    nextTurn(s, a);
    failingTurn(s, a, "error A");
    nextTurn(s, a);
    failingTurn(s, a, "error B");
    expect(s.get("agents", a).errorStreak).toMatchObject({ signature: "error:error b", count: 1 });
    expect(watchdogs(s, dotId, "repeated_error")).toHaveLength(0);
    expect(watchdogs(s, dotId, "turn_failures")).toHaveLength(1);
    nextTurn(s, a);
    report(s, a);
    endTurn(s, a);
    expect(s.get("agents", a).failedTurnStreak).toBe(0);
    for (let i = 0; i < 3; i++) {
      nextTurn(s, a);
      failingTurn(s, a, `error ${String.fromCharCode(67 + i)}`);
    }
    expect(watchdogs(s, dotId, "turn_failures")).toHaveLength(2);
  });

  it("交回 done 的汇报时清空 errorStreak", () => {
    const { s, dotId, rootWs } = setup();
    const a = startAgent(s, dotId, rootWs);
    failingTurn(s, a, "error A");
    nextTurn(s, a);
    failingTurn(s, a, "error A");
    nextTurn(s, a);
    report(s, a);
    // 汇报交了，这一轮还没结束：先不清
    expect(s.get("agents", a).errorStreak).toMatchObject({ count: 2 });
    endTurn(s, a);
    expect(s.get("agents", a).errorStreak).toBeNull();
    nextTurn(s, a);
    failingTurn(s, a, "error A");
    expect(s.get("agents", a).errorStreak).toMatchObject({ count: 1 });
  });

  it("项目检查以同样的方式失败也算；汇报说做完了、检查没过不清空；检查通过才清空", () => {
    const { s, dotId, rootWs, projectId } = setup();
    approveCheck(s, projectId);
    const a = startAgent(s, dotId, rootWs);
    for (let i = 0; i < 3; i++) {
      if (i > 0) nextTurn(s, a);
      report(s, a);
      endTurn(s, a);
      checkResult(s, a, "failed", 1);
      expect(s.get("agents", a).errorStreak).toMatchObject({ signature: "check:test:1", count: i + 1 });
    }
    const rep = watchdogs(s, dotId, "repeated_error");
    expect(rep).toHaveLength(1);
    expect(rep[0]!.text).toContain("项目检查「test」以同样的方式失败（退出码 1）已经连续出现 3 次");
    nextTurn(s, a);
    report(s, a);
    endTurn(s, a);
    expect(s.get("agents", a).errorStreak).toMatchObject({ count: 3 });
    checkResult(s, a, "passed", 0);
    expect(s.get("agents", a).errorStreak).toBeNull();
  });

  it("没有 Dot 的 Agent：提醒改成给你的通知 agent_update", () => {
    const { s, dotId, rootWs } = setup();
    const a = startAgent(s, dotId, rootWs);
    mutate(s, (d) => d.put("agents", { ...d.get("agents", a)!, dotId: null }));
    for (let i = 0; i < 5; i++) cmd(s, a, "pnpm test");
    const n = s.state.find("notifications", { agentId: a, kind: "agent_update" });
    expect(n).toHaveLength(1);
    expect(n[0]!.title).toBe("Agent「写代码」的看门狗提醒");
    expect(n[0]!.body).toContain("连续跑了 5 次");
    expect(n[0]!.body).toContain("命令：pnpm test");
    expect(watchdogs(s, dotId)).toHaveLength(0);
  });
});

describe("C 块：同一步派了太多 Agent（stepAgentWarning）", () => {
  it("plan_update 给某一步加到第 4 个 Agent 时提醒；只改别的字段不重复提醒", () => {
    const { s, dotId } = setup();
    const wo = (s.run("dot", { type: "work_order.open", payload: { dotId, title: "做事" } }).result as { workOrderId: string }).workOrderId;
    const up = (agentIds: string[], notes: string | null = null) =>
      s.run("dot", { type: "plan.update", payload: { dotId, workOrderId: wo, steps: [{ id: "st_1", title: "修登录", status: "in_progress", agentIds, notes }, { id: "st_2", title: "写文档" }] } })
        .result as { warnings?: string[] };
    expect(up(["ag_1", "ag_2", "ag_3"])).not.toHaveProperty("warnings");
    const r = up(["ag_1", "ag_2", "ag_3", "ag_4"]);
    expect(r.warnings).toHaveLength(1);
    expect(r.warnings![0]).toContain("第 1 步「修登录」（st_1）已经有 4 个 Agent 负责了");
    expect(up(["ag_1", "ag_2", "ag_3", "ag_4"], "改个备注")).not.toHaveProperty("warnings");
    expect(up(["ag_1", "ag_2", "ag_3", "ag_4", "ag_5"]).warnings).toHaveLength(1);
  });

  it("agent_spawn：正好一步在进行中、新 Agent 算上就到第 4 个时提醒；几步同时进行时不提醒", () => {
    const { s, dotId, rootWs } = setup();
    const wo = (s.run("dot", { type: "work_order.open", payload: { dotId, title: "做事" } }).result as { workOrderId: string }).workOrderId;
    const plan = (second: "pending" | "in_progress") =>
      s.run("dot", {
        type: "plan.update",
        payload: { dotId, workOrderId: wo, steps: [{ id: "st_1", title: "修登录", status: "in_progress", agentIds: ["ag_1", "ag_2", "ag_3"] }, { id: "st_2", title: "写文档", status: second }] },
      });
    plan("pending");
    const r = spawn(s, dotId, rootWs, { workOrderId: wo, preset: "read_only" }) as { warning?: string };
    expect(r.warning).toContain("这个新 Agent 如果也是做这一步的，就是第 4 个了");
    plan("in_progress");
    expect(spawn(s, dotId, rootWs, { workOrderId: wo, preset: "read_only" })).not.toHaveProperty("warning");
  });
});

describe("C 块：过了截止时间、一直没接受（m2-spec 5.4）", () => {
  const fire = (s: CoreSim, rule: "work_order_deadline" | "work_order_unaccepted", woId: string) =>
    s.run("watchdog", { type: "watchdog.fire", payload: { rule, objectId: woId, version: 0, repeat: null } }, `${ids.watchdog(rule, woId, 0)}:${++mutations}`);

  function chiefAndOrder(s: CoreSim, projectId: string, dotId: string) {
    const chief = (s.run("user", { type: "dot.create", payload: { name: "总管", model: MODEL, projectIds: [projectId] } }).result as { dotId: string }).dotId;
    mutate(s, (d) => d.update("dots", chief, { role: "chief" }));
    const wo = (s.run("dot", { type: "work_order.open", payload: { dotId, title: "补齐登录接口" } }).result as { workOrderId: string }).workOrderId;
    mutate(s, (d) => d.update("workOrders", wo, { origin: "dot", issuerDotId: chief }));
    return { chief, wo };
  }

  it("过了截止时间：投给办理的 Dot 和下单的总 Dot，通知你；只提醒一次；没到、已经结束的不提醒", () => {
    const { s, dotId, projectId } = setup();
    const { chief, wo } = chiefAndOrder(s, projectId, dotId);
    const deadline = new Date(Date.parse(s.now) + 60 * MIN).toISOString();
    mutate(s, (d) => d.update("workOrders", wo, { deadline }));
    expect(fire(s, "work_order_deadline", wo).events.map((e) => e.type)).toEqual(["timer.skipped"]);
    s.advance(60 * MIN);
    const r = fire(s, "work_order_deadline", wo);
    expect(r.events.map((e) => e.type)).toContain("watchdog.fired");
    expect(s.get("workOrders", wo).deadlineWarned).toBe(true);
    const mine = watchdogs(s, dotId, "work_order_deadline");
    expect(mine).toHaveLength(1);
    expect(mine[0]).toMatchObject({ source: "platform", attrs: { work_order: wo, rule: "work_order_deadline" } });
    expect(mine[0]!.text).toContain("已经过了截止时间");
    expect(watchdogs(s, chief, "work_order_deadline")).toHaveLength(1);
    const n = s.state.find("notifications", { kind: "work_order_overdue" });
    expect(n).toHaveLength(1);
    expect(n[0]).toMatchObject({ workOrderId: wo, dotId });
    expect(fire(s, "work_order_deadline", wo).events.map((e) => e.type)).toEqual(["timer.skipped"]);

    const other = (s.run("dot", { type: "work_order.open", payload: { dotId, title: "别的" } }).result as { workOrderId: string }).workOrderId;
    mutate(s, (d) => d.update("workOrders", other, { deadline, status: "completed", result: "做完了" }));
    expect(fire(s, "work_order_deadline", other).events.map((e) => e.type)).toEqual(["timer.skipped"]);
    // 你交代的单只投给办理的 Dot
    const third = (s.run("dot", { type: "work_order.open", payload: { dotId, title: "第三张" } }).result as { workOrderId: string }).workOrderId;
    mutate(s, (d) => d.update("workOrders", third, { deadline }));
    fire(s, "work_order_deadline", third);
    expect(watchdogs(s, dotId, "work_order_deadline")).toHaveLength(2);
    expect(watchdogs(s, chief, "work_order_deadline")).toHaveLength(1);
  });

  it("一直没接受：投给办理的 Dot，通知你；只提醒一次；接受之后不提醒", () => {
    const { s, dotId, projectId } = setup();
    const { wo } = chiefAndOrder(s, projectId, dotId);
    mutate(s, (d) => d.update("workOrders", wo, { status: "submitted" }));
    s.advance(120 * MIN);
    fire(s, "work_order_unaccepted", wo);
    expect(s.get("workOrders", wo).unacceptedWarned).toBe(true);
    const mine = watchdogs(s, dotId, "work_order_unaccepted");
    expect(mine).toHaveLength(1);
    expect(mine[0]!.text).toContain("已经下发超过 2 小时，还没有接受");
    expect(s.state.find("notifications", { kind: "work_order_unaccepted", workOrderId: wo })).toHaveLength(1);
    expect(fire(s, "work_order_unaccepted", wo).events.map((e) => e.type)).toEqual(["timer.skipped"]);

    const { wo: accepted } = chiefAndOrder(s, projectId, dotId);
    expect(fire(s, "work_order_unaccepted", accepted).events.map((e) => e.type)).toEqual(["timer.skipped"]);
  });
});
