// SPDX-License-Identifier: GPL-3.0-or-later
// 场景 52（m2-spec 9.2）：规则检查。同一错误 3 次、同一命令连跑 5 次、连续失败 3 轮，各提醒一次；中间改了文件时命令连跑重新计数；
// `submit_report` 不计入工具调用、不打断命令连跑；同一步第 4 个 Agent 时工具结果里有提醒；过了截止时间提醒一次；
// `submitted` 超过 2 小时提醒一次（5.4）。
import { AGENT_MCP_SERVER_NAME } from "@opendots/contracts";
import { afterEach, describe, expect, it, vi } from "vitest";
import { Scenario } from "../src/index.ts";
import {
  HOUR,
  MIN,
  errorItem,
  fileChangeItem,
  openAllGates,
  openWorkOrder,
  quietM1Watchdog,
  rootWs,
  sendFromDot,
  spawn,
  toolCallItem,
  updateWorkOrder,
} from "./helpers/g3-board-patrol.ts";

vi.setConfig({ testTimeout: 120_000 });

let s: Scenario | null = null;
afterEach(async () => {
  openAllGates();
  await s?.close();
  s = null;
});

const holdTurn = () => {};

/** 某条规则投给 Dot 的提醒（kind=watchdog，attrs.rule）。 */
function ruleAlerts(sc: Scenario, rule: string, dotId = sc.dotId) {
  return sc.deliveries({ dotId, kind: "watchdog" }).filter((d) => d.attrs.rule === rule);
}

function fired(sc: Scenario, rule: string, objectId: string): number {
  return sc.events("watchdog.fired").filter((e) => {
    const p = e.payload as { rule: string; objectId: string };
    return p.rule === rule && p.objectId === objectId;
  }).length;
}

async function runningAgent(sc: Scenario, title: string, workOrderId: string | null = null): Promise<string> {
  const a = await spawn(sc, { title, workOrderId });
  await sc.until(`${title} 在跑`, () => sc.get("agents", a).status === "running" && sc.codex.session(a)?.activeTurnId != null);
  return a;
}

/** Dot 给停下的 Agent 发一条消息，开下一轮。 */
async function nextTurn(sc: Scenario, agentId: string, text: string): Promise<void> {
  const before = sc.get("agents", agentId).currentTurnId;
  await sendFromDot(sc, agentId, text);
  await sc.until("下一轮开始", () => {
    const a = sc.get("agents", agentId);
    return a.status === "running" && a.currentTurnId !== before && sc.codex.session(agentId)?.activeTurnId != null;
  });
}

/** 这个时刻（毫秒）写成带 +08:00 时区的时间。 */
function at8(msUtc: number): string {
  return `${new Date(msUtc + 8 * HOUR).toISOString().slice(0, 19)}+08:00`;
}

describe("场景 52：规则检查", () => {
  it("同一个错误连续出现 3 次提醒一次（行号这类数字不算不同），第 4 次不再提醒；提醒投给 Dot，错误原文另起一项 source=agent", async () => {
    s = await Scenario.create({ script: holdTurn });
    const sc = s;
    await quietM1Watchdog(sc);
    const a = await runningAgent(sc, "修编译");

    for (const line of [12, 13, 14, 15]) {
      if (line !== 12) await nextTurn(sc, a, "再试一次");
      const sess = sc.codex.session(a)!;
      errorItem(sess, `编译失败：src/app.ts 第 ${line} 行缺分号`);
      await sess.submitReport({ status: "blocked", summary: "还是编译不过" });
      sess.endTurn("completed");
      await sc.settle();
      await sc.until("这一轮收尾做完", () => sc.get("agents", a).status === "completed");
      const n = line - 11;
      const want = n >= 3 ? 1 : 0;
      expect(ruleAlerts(sc, "repeated_error").filter((d) => d.source === "platform"), `第 ${n} 次`).toHaveLength(want);
      expect(fired(sc, "repeated_error", a)).toBe(want);
      expect(sc.get("agents", a).errorStreak).toMatchObject({ count: n, warned: n >= 3 });
    }
    const alerts = ruleAlerts(sc, "repeated_error");
    expect(alerts.map((d) => d.source)).toEqual(["platform", "agent"]);
    expect(alerts[0]!.text).toBe(
      "Agent「修编译」同一个错误已经连续出现 3 次，可能在兜圈子。可以用 agent_read 看看它在做什么，用 agent_send 给它换个思路，或者用 agent_stop 停掉。",
    );
    expect(alerts[0]!.attrs).toMatchObject({ rule: "repeated_error", agent: a });
    expect(alerts[1]!.text).toBe("最近一次的错误：\n编译失败：src/app.ts 第 14 行缺分号");
    // 投给了 Dot：两项都送进了一批。
    expect(alerts.every((d) => sc.get("deliveries", d.id).status === "delivered")).toBe(true);
  });

  it("同一条命令连续跑 5 次提醒一次，第 6 次不再提醒；submit_report 不计入工具调用、不打断连跑；中间改了文件就重新计数", async () => {
    s = await Scenario.create({ script: holdTurn });
    const sc = s;
    await quietM1Watchdog(sc);
    const a = await runningAgent(sc, "跑测试");
    const sess = sc.codex.session(a)!;
    const turnOf = () => sc.get("agentTurns", sc.get("agents", a).currentTurnId!);

    for (let i = 0; i < 4; i++) sess.command("npm test", "completed", "1 failed");
    await sc.settle();
    expect(ruleAlerts(sc, "command_loop")).toHaveLength(0);
    expect(turnOf()).toMatchObject({ toolCalls: 4, repeat: { count: 4, warned: false } });

    // 中间交了一次汇报（Codex 记成 opendots_agent 服务的工具调用）：不算工具调用，不打断连跑。
    toolCallItem(sess, AGENT_MCP_SERVER_NAME, "submit_report");
    await sess.submitReport({ status: "partial", summary: "还有一个用例没过" });
    await sc.settle();
    expect(turnOf()).toMatchObject({ toolCalls: 4, repeat: { count: 4, warned: false } });
    expect(sc.find("items", { agentId: a, type: "tool_call" })).toHaveLength(1);

    sess.command("npm test", "completed", "1 failed");
    await sc.settle();
    const alerts = ruleAlerts(sc, "command_loop");
    expect(alerts.map((d) => d.source)).toEqual(["platform", "agent"]);
    expect(alerts[0]!.text).toBe(
      "Agent「跑测试」在这一轮里把同一条命令连续跑了 5 次，中间没有改文件，可能在兜圈子。可以用 agent_read 看看它在做什么，用 agent_send 纠正，或者用 agent_stop 停掉。",
    );
    expect(alerts[1]!.text).toBe(`命令：npm test\n目录：${sess.input.cwd}`);
    expect(alerts.every((d) => sc.get("deliveries", d.id).status === "delivered")).toBe(true);
    expect(fired(sc, "command_loop", a)).toBe(1);
    expect(turnOf()).toMatchObject({ toolCalls: 5, repeat: { count: 5, warned: true } });

    // 第 6 次：不再提醒。
    sess.command("npm test", "completed", "1 failed");
    await sc.settle();
    expect(ruleAlerts(sc, "command_loop")).toHaveLength(2);
    expect(fired(sc, "command_loop", a)).toBe(1);

    // 另一个 Agent：跑 3 次、改一个文件、再跑 4 次——中间改了文件，重新计数，不提醒；再跑一次才是连续 5 次。
    const b = await runningAgent(sc, "修测试");
    const sb = sc.codex.session(b)!;
    for (let i = 0; i < 3; i++) sb.command("npm test", "completed");
    fileChangeItem(sb, "src/app.test.ts");
    for (let i = 0; i < 4; i++) sb.command("npm test", "completed");
    await sc.settle();
    expect(ruleAlerts(sc, "command_loop").filter((d) => d.agentId === b)).toHaveLength(0);
    expect(sc.get("agentTurns", sc.get("agents", b).currentTurnId!)).toMatchObject({ toolCalls: 8, repeat: { count: 4 } });
    sb.command("npm test", "completed");
    await sc.settle();
    expect(ruleAlerts(sc, "command_loop").filter((d) => d.agentId === b && d.source === "platform")).toHaveLength(1);
    expect(fired(sc, "command_loop", b)).toBe(1);
  });

  it("连续 3 轮失败提醒一次（每轮的错误各不相同，不算同一错误），第 4 轮不再提醒", async () => {
    s = await Scenario.create({ script: holdTurn });
    const sc = s;
    await quietM1Watchdog(sc);
    const a = await runningAgent(sc, "跑迁移");
    const reasons = ["数据库连不上", "磁盘满了", "进程被杀掉了", "超时了"];
    for (const [i, why] of reasons.entries()) {
      if (i > 0) await nextTurn(sc, a, "再跑一次");
      sc.codex.session(a)!.endTurn("failed", { kind: "other", message: why });
      await sc.settle();
      await sc.until("这一轮收尾做完", () => !["running", "finishing"].includes(sc.get("agents", a).status));
      const n = i + 1;
      expect(sc.get("agents", a).failedTurnStreak).toBe(n);
      expect(ruleAlerts(sc, "turn_failures"), `第 ${n} 轮`).toHaveLength(n >= 3 ? 1 : 0);
    }
    const [alert] = ruleAlerts(sc, "turn_failures");
    expect(alert).toMatchObject({ source: "platform", attrs: { rule: "turn_failures", agent: a } });
    expect(alert!.text).toBe("Agent「跑迁移」已经连续 3 轮失败了。可以用 agent_read 看看每一轮失败的原因，必要时换个做法，或者用 agent_stop 停掉。");
    expect(fired(sc, "turn_failures", a)).toBe(1);
    expect(sc.get("deliveries", alert!.id).status).toBe("delivered");
    expect(ruleAlerts(sc, "repeated_error")).toHaveLength(0);
  });

  it("同一步第 4 个 Agent：agent_spawn、plan_update 的工具结果里有提醒（只在工具结果里，不另投），之前和之后只改别的字段不提醒", async () => {
    s = await Scenario.create({ script: holdTurn });
    const sc = s;
    await quietM1Watchdog(sc);
    const wo = await openWorkOrder(sc, "提速", [{ title: "找慢查询", status: "in_progress" }, { title: "加索引" }]);
    const [step1, step2] = sc.get("workOrders", wo).plan.map((st) => st.id);
    const three: string[] = [];
    for (let i = 1; i <= 3; i++) three.push(await spawn(sc, { title: `找慢查询 ${i}`, workOrderId: wo }));
    const steps = (agentIds: string[], notes?: string) => [
      { id: step1!, title: "找慢查询", status: "in_progress", agentIds, ...(notes ? { notes } : {}) },
      { id: step2!, title: "加索引" },
    ];
    const before = sc.deliveries({ dotId: sc.dotId }).length;

    // 三个：不提醒。
    const r3 = await sc.dotTool<{ warnings?: string[] }>("plan_update", { workOrderId: wo, steps: steps(three) });
    expect(r3.warnings).toBeUndefined();

    // 派第 4 个：agent_spawn 的结果里有提醒。
    const sp = await sc.dotTool<{ agentId: string; warning?: string }>("agent_spawn", {
      title: "找慢查询 4",
      brief: "再找一遍慢查询。完成后用 submit_report 汇报。",
      workspaceId: rootWs(sc),
      workOrderId: wo,
      preset: "read_only",
    });
    expect(sp.warning).toBe(
      `提醒：计划的第 1 步「找慢查询」（${step1}）正在进行，已经有 3 个 Agent 负责；这个新 Agent 如果也是做这一步的，就是第 4 个了。同一步反复派 Agent，往往说明思路要换：先用 agent_read 看看前面的为什么没做成，再考虑用 plan_update 把这一步拆小、换个做法。`,
    );

    // 把第 4 个登记到这一步：plan_update 的结果里有提醒。
    const r4 = await sc.dotTool<{ warnings?: string[] }>("plan_update", { workOrderId: wo, steps: steps([...three, sp.agentId]) });
    expect(r4.warnings).toEqual([
      `提醒：计划的第 1 步「找慢查询」（${step1}）已经有 4 个 Agent 负责了。同一步反复派 Agent，往往说明思路要换：先用 agent_read 看看前面的为什么没做成，再考虑用 plan_update 把这一步拆小、换个做法。`,
    ]);
    // 只改备注：不重复提醒。
    const r5 = await sc.dotTool<{ warnings?: string[] }>("plan_update", { workOrderId: wo, steps: steps([...three, sp.agentId], "换个思路") });
    expect(r5.warnings).toBeUndefined();
    // 提醒只在工具结果里，没有另投一条。
    const after = sc.deliveries({ dotId: sc.dotId }).slice(before);
    expect(after.filter((d) => d.text.includes("同一步反复派 Agent"))).toEqual([]);
    expect(after.filter((d) => d.kind === "watchdog")).toEqual([]);
  });

  it("过了截止时间提醒一次（办理的专业 Dot、下单的总 Dot、你的通知）；submitted 超过 2 小时没接受提醒一次（专业 Dot 和你），之后都不再提醒", async () => {
    s = await Scenario.create({ chief: true, dots: [{ name: "后端" }], script: holdTurn });
    const sc = s;
    const be = sc.dotId;
    const chief = sc.chiefDotId;
    await quietM1Watchdog(sc);
    const t0 = sc.clock!.nowMs();
    // 截止时间写到秒（带时区的写法里没有毫秒）。
    const deadlineMs = Math.ceil((t0 + HOUR) / 1000) * 1000;
    const { workOrderId: woD } = await sc.issueWorkOrder({ title: "修线上告警", deadline: at8(deadlineMs) });
    const { workOrderId: woU } = await sc.issueWorkOrder({ title: "补文档" });
    const { workOrderId: woA } = await sc.issueWorkOrder({ title: "加日志" });
    expect(sc.get("workOrders", woD).deadline).toBe(new Date(deadlineMs).toISOString());
    await updateWorkOrder(sc, woD, { status: "working" });

    // 快到截止时间：不提醒。
    await sc.advanceBy(deadlineMs - sc.clock!.nowMs() - MIN);
    expect(ruleAlerts(sc, "work_order_deadline", be)).toHaveLength(0);
    // 一小时前接了加日志那张。
    await updateWorkOrder(sc, woA, { status: "working" });

    // 过了截止时间：各提醒一次。
    await sc.advanceBy(2 * MIN);
    const dl = ruleAlerts(sc, "work_order_deadline", be);
    expect(dl).toHaveLength(1);
    expect(dl[0]).toMatchObject({ source: "platform", attrs: { rule: "work_order_deadline", work_order: woD } });
    expect(dl[0]!.text).toBe(
      `任务单「修线上告警」（${woD}）已经过了截止时间（${new Date(deadlineMs).toISOString()}），现在是 working。平台不会自动取消它：请尽快交回结果，做不完就用 work_order_update 说明情况。`,
    );
    const dlChief = ruleAlerts(sc, "work_order_deadline", chief);
    expect(dlChief).toHaveLength(1);
    expect(dlChief[0]!.text).toContain(`你下发给「后端」（${be}）的任务单「修线上告警」（${woD}）已经过了截止时间`);
    const overdue = sc.find("notifications", { kind: "work_order_overdue" });
    expect(overdue).toHaveLength(1);
    expect(overdue[0]).toMatchObject({ workOrderId: woD, dotId: be, title: "任务单过了截止时间：修线上告警" });
    expect(sc.get("workOrders", woD)).toMatchObject({ status: "working", deadlineWarned: true });
    expect(fired(sc, "work_order_deadline", woD)).toBe(1);
    for (const d of [...dl, ...dlChief]) expect(sc.get("deliveries", d.id).status).toBe("delivered");

    // 下发快 2 小时：还不提醒没接受。
    await sc.advanceBy(t0 + 2 * HOUR - sc.clock!.nowMs() - MIN);
    expect(ruleAlerts(sc, "work_order_unaccepted", be)).toHaveLength(0);
    // 超过 2 小时：只提醒还在 submitted 的那张。
    await sc.advanceBy(2 * MIN);
    const un = ruleAlerts(sc, "work_order_unaccepted", be);
    expect(un).toHaveLength(1);
    expect(un[0]).toMatchObject({ source: "platform", attrs: { rule: "work_order_unaccepted", work_order: woU } });
    expect(un[0]!.text).toBe(`任务单「补文档」（${woU}）已经下发超过 2 小时，还没有接受。请用 work_order_update 接受（转 working）或者写明理由拒绝。`);
    const unN = sc.find("notifications", { kind: "work_order_unaccepted" });
    expect(unN).toHaveLength(1);
    expect(unN[0]).toMatchObject({ workOrderId: woU, dotId: be });
    expect(ruleAlerts(sc, "work_order_unaccepted", chief)).toHaveLength(0);
    expect(sc.get("workOrders", woU)).toMatchObject({ status: "submitted", unacceptedWarned: true });
    expect(sc.get("workOrders", woA).unacceptedWarned).toBe(false);
    expect(sc.get("deliveries", un[0]!.id).status).toBe("delivered");

    // 再过一个小时：都不再提醒。
    await sc.advanceBy(HOUR);
    expect(ruleAlerts(sc, "work_order_deadline", be)).toHaveLength(1);
    expect(ruleAlerts(sc, "work_order_deadline", chief)).toHaveLength(1);
    expect(ruleAlerts(sc, "work_order_unaccepted", be)).toHaveLength(1);
    expect(sc.find("notifications", { kind: "work_order_overdue" })).toHaveLength(1);
    expect(sc.find("notifications", { kind: "work_order_unaccepted" })).toHaveLength(1);
    expect(fired(sc, "work_order_deadline", woD)).toBe(1);
    expect(fired(sc, "work_order_unaccepted", woU)).toBe(1);
  });
});
