// SPDX-License-Identifier: GPL-3.0-or-later
// 场景 141（m5-spec 6.7、12.4）：任务单的花费预算。总 Dot 下单时设预算（work_order_create 的 budgetUsd），
// 专业 Dot 在这张单下派有计量的 Claude Agent，Agent 经平台的代理调本机的假上游（一次 0.3 美元），代理按轮次记花费。
// - 到 80%：给专员投一条平台消息（每张单一次），不通知你、不投给总 Dot；
// - 到 100%：通知你（work_order_budget_reached，固定编号），投给专员和总 Dot；正在跑的这一轮不打断；
//   这张单下有计量的 Agent 的新一轮、新派出排队（work_order_budget）；不计量的（Codex）照常起；任务单不作废；
// - 专员（actor=dot）调预算被拒（只有你能调高，USER_ONLY）；
// - 你调高后调度重跑，排着的接着走；
// - 专员自己登记的单（work_order_open）在登记时也能设预算。
import { afterEach, expect, test, vi } from "vitest";
import { type ClaudeTurnScript, type FakeClaudeRunner, type Scenario, type TurnScript } from "../src/index.ts";
import { claudeScenario, untilAll, type SpawnResult } from "./m4-claude-helpers.ts";
import { CALL_USD, FakeUpstream, callModel, enableClaudeViaProxy, gate, poll, spawnHeld, type Gate } from "./m5-g-spend-helpers.ts";

vi.setConfig({ testTimeout: 60_000 });

let s: Scenario | null = null;
let up: FakeUpstream | null = null;
const gates: Gate[] = [];
afterEach(async () => {
  for (const g of gates.splice(0)) g.open();
  await s?.close();
  s = null;
  await up?.close();
  up = null;
});

function held(): Gate {
  const g = gate();
  gates.push(g);
  return g;
}

const turnsOf = (fake: FakeClaudeRunner, agentId: string) => fake.sessions.filter((x) => x.agentId === agentId).reduce((n, x) => n + x.turns.length, 0);
const notices = (sc: Scenario, dotId: string) => sc.find("deliveries", { dotId, kind: "budget_notice" });

test("场景 141：任务单预算 80% 投给专员；100% 通知你、投给专员和总 Dot、新一轮新派出排队 work_order_budget；专员调高被拒；你调高后接着跑", async () => {
  up = await FakeUpstream.start();
  const g0 = held();
  const g1 = held();
  // 「写登录页」：第一轮调三次模型（0.9 美元，过 80%）；第二轮（"接着做"）调一次（1.2 美元，到 100%），停在闸门上看它没被打断。
  const claude: ClaudeTurnScript = async (sess, turn) => {
    if (turn.text.includes("写登录页")) {
      await g0.wait();
      for (let i = 0; i < 3; i++) expect(await callModel(sess)).toBe(200);
    } else if (turn.text.includes("接着做")) {
      expect(await callModel(sess)).toBe(200);
      await g1.wait();
    }
    await sess.submitReport({ summary: "做了一部分" });
    sess.endTurn("completed");
  };
  // Codex Agent（订阅，不计量）：交报告就结束
  const codexScript: TurnScript = async (sess) => {
    await sess.submitReport({ status: "done", summary: "查完了" });
    sess.endTurn("completed");
  };
  const made = await claudeScenario({ script: claude, scenario: { chief: true, dots: [{ name: "后端", charter: "管后端" }], script: codexScript } });
  s = made.sc;
  const sc = made.sc;
  const fake = made.fake;
  const chief = sc.chiefDotId;
  const be = sc.dotId;
  await enableClaudeViaProxy(sc, fake, up.url);

  // 总 Dot 下单，预算 1 美元；专员接单
  const { workOrderId: woId } = await sc.issueWorkOrder({ title: "加登录", description: "给网站加登录页", budgetUsd: 1 });
  expect(sc.get("workOrders", woId)).toMatchObject({ dotId: be, issuerDotId: chief, budget: { costUsd: 1, warned: false, reached: false } });
  await sc.dotTool("work_order_update", { workOrderId: woId, status: "working" });
  const rootWs = sc.find("workspaces", { kind: "project_root" })[0]!.id;

  // ---- 第一轮：三次请求 0.9 美元，到 80% ----
  const a = await spawnHeld(sc, fake, { title: "写登录页", workspaceId: rootWs, preset: "read_only", workOrderId: woId });
  expect(sc.get("agents", a.agentId).workOrderId).toBe(woId);
  await g0.reached;
  g0.open();
  await poll("三次请求转发完", () => up!.requests === 3);
  await untilAll(sc, fake, "第一轮做完、记完账", () => sc.get("agentTurns", a.turnId).status === "completed" && sc.get("agentTurns", a.turnId).spend?.complete === true);
  expect(sc.get("agentTurns", a.turnId).spend!.costUsd).toBeCloseTo(3 * CALL_USD, 10);
  expect(sc.get("workOrders", woId).budget).toEqual({ costUsd: 1, warned: true, reached: false });
  // 投给专员一条（提醒省着用或上报），只投给它；不通知你
  const warn = notices(sc, be);
  expect(warn).toHaveLength(1);
  expect(warn[0]).toMatchObject({ source: "platform", attrs: { work_order: woId } });
  expect(warn[0]!.text).toContain("80%");
  expect(notices(sc, chief)).toHaveLength(0);
  expect(sc.find("notifications", { kind: "work_order_budget_reached" })).toHaveLength(0);

  // ---- 第二轮：再一次请求，1.2 美元，到 100%（这一轮还在跑） ----
  await sc.run("user", { type: "agent.message.send", payload: { agentId: a.agentId, text: "接着做", from: "user" } });
  await g1.reached;
  const t1 = sc.get("agents", a.agentId).currentTurnId!;
  expect(t1).not.toBe(a.turnId);
  await sc.waitFor("第二轮第一次记账", () => sc.get("agentTurns", t1).spend?.seq === 1);
  await sc.settle();
  expect(sc.get("workOrders", woId).budget).toEqual({ costUsd: 1, warned: true, reached: true });
  // 通知你一次（固定编号），写明任务单
  const reached = sc.find("notifications", { kind: "work_order_budget_reached" });
  expect(reached).toHaveLength(1);
  expect(reached[0]).toMatchObject({ id: `ntf:wobudget:${woId}:100`, workOrderId: woId, dotId: be });
  // 投给专员和总 Dot
  expect(notices(sc, be)).toHaveLength(2);
  expect(notices(sc, chief)).toHaveLength(1);
  expect(notices(sc, chief)[0]).toMatchObject({ attrs: { work_order: woId } });
  // 正在跑的这一轮不打断；任务单不作废
  expect(a.sess.interrupts).toEqual([]);
  expect(sc.get("agentTurns", t1).status).toBe("running");
  expect(sc.get("workOrders", woId).status).toBe("working");
  g1.open();
  await untilAll(sc, fake, "第二轮照常做完", () => sc.get("agentTurns", t1).status === "completed" && sc.get("agentTurns", t1).spend?.complete === true);

  // ---- 到了预算：有计量的新一轮、新派出排队；不计量的照常起 ----
  await sc.run("user", { type: "agent.message.send", payload: { agentId: a.agentId, text: "再做一点", from: "user" } });
  const b = await sc.dotTool<SpawnResult>("agent_spawn", { title: "写测试", brief: "写测试，完成后用 submit_report 汇报。", workspaceId: rootWs, preset: "read_only", agent: "claude", workOrderId: woId });
  await sc.run("user", { type: "request.respond", payload: { requestId: b.approvalRequestId!, by: "user", optionId: "approve", text: null } });
  const c = await sc.dotTool<SpawnResult>("agent_spawn", { title: "查文档", brief: "查文档，完成后用 submit_report 汇报。", workspaceId: rootWs, preset: "read_only", workOrderId: woId });
  await untilAll(sc, fake, "有计量的排队、不计量的起来", () => sc.get("agents", a.agentId).status === "queued" && sc.get("agents", b.agentId).status === "queued" && !!sc.codex.session(c.agentId));
  expect(sc.get("agents", a.agentId)).toMatchObject({ status: "queued", queuedReason: "work_order_budget" });
  expect(sc.get("agents", b.agentId)).toMatchObject({ status: "queued", queuedReason: "work_order_budget" });
  expect(turnsOf(fake, a.agentId)).toBe(2);
  expect(fake.sessions.some((x) => x.agentId === b.agentId)).toBe(false);
  expect(sc.get("agents", c.agentId).queuedReason).toBeNull();
  expect(up.requests).toBe(4);

  // ---- 专员调预算：被拒（只有你能调） ----
  const byDot = await sc.try("dot", { type: "work_order.set_budget", payload: { workOrderId: woId, costUsd: 5 } });
  expect(byDot).toMatchObject({ status: "rejected", code: "forbidden" });
  await sc.settle();
  expect(sc.get("workOrders", woId).budget).toEqual({ costUsd: 1, warned: true, reached: true });
  expect(sc.get("agents", a.agentId).status).toBe("queued");
  expect(sc.get("agents", b.agentId).status).toBe("queued");

  // ---- 你调高：调度重跑，排着的接着走；提醒重新算 ----
  await sc.run("user", { type: "work_order.set_budget", payload: { workOrderId: woId, costUsd: 3 } });
  await untilAll(sc, fake, "排着的两个都起来了", () => turnsOf(fake, a.agentId) === 3 && turnsOf(fake, b.agentId) >= 1);
  expect(sc.get("agents", a.agentId).queuedReason).toBeNull();
  expect(sc.get("agents", b.agentId).queuedReason).toBeNull();
  expect(sc.get("workOrders", woId)).toMatchObject({ status: "working", budget: { costUsd: 3, warned: false, reached: false } });
  // 1.2 美元没到新预算的 80%：不再提醒，也没有新的通知
  expect(notices(sc, be)).toHaveLength(2);
  expect(sc.find("notifications", { kind: "work_order_budget_reached" })).toHaveLength(1);

  // 专员自己登记的单（work_order_open）也能在登记时设预算
  const own = await sc.dotTool<{ workOrderId: string }>("work_order_open", { title: "整理日志", description: "把日志格式统一一下", budgetUsd: 0.5 });
  expect(sc.get("workOrders", own.workOrderId)).toMatchObject({ dotId: be, origin: "user", budget: { costUsd: 0.5, warned: false, reached: false } });
});
