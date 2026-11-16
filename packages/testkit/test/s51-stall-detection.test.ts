// SPDX-License-Identifier: GPL-3.0-or-later
// 场景 51（m2-spec 9.2）：停滞检测。连续 3 次巡检没有实质进展 → 专业 Dot 收到停滞提醒，你收到通知；有新的非空检查点提交时清零，
// 但一直报同一个错时不清零；只把计划步骤标成完成不清零；等审批、受限期间不计数；重新规划后又连续 3 次没有进展，总 Dot 收到上报；
// 之后再没有进展也不再上报，你的通知只有一条（5.3，D-31）。追问汇报只等一次巡检（5.3）。
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { Scenario, textOf } from "../src/index.ts";
import {
  errorItem,
  nextPatrol,
  openAllGates,
  openWorkOrder,
  patrols,
  quietM1Watchdog,
  sendFromDot,
  spawn,
  updatePlan,
  updateWorkOrder,
  worktree,
} from "./helpers/g3-board-patrol.ts";

vi.setConfig({ testTimeout: 120_000 });

let s: Scenario | null = null;
afterEach(async () => {
  openAllGates();
  await s?.close();
  s = null;
});

/** Agent 的轮次由测试自己推（脚本什么都不做，轮次一直不结束）。 */
const holdTurn = () => {};

/** 巡检摘要里这张任务单的停滞检测那一行。 */
function stallLineOf(text: string, wo: string): string | null {
  return text.split("\n").find((l) => l.startsWith(`- ${wo}「`)) ?? null;
}

function stallAlerts(sc: Scenario, dotId: string) {
  return sc.deliveries({ dotId, kind: "stall_detected" });
}

function stalledNotices(sc: Scenario) {
  return sc.find("notifications", { kind: "work_order_stalled" });
}

/** 推到下一次巡检，返回这张单那一行（必须有）。 */
async function patrolLine(sc: Scenario, wo: string): Promise<string> {
  const p = await nextPatrol(sc);
  const line = stallLineOf(p.text, wo);
  if (line === null) throw new Error(`第 ${Number(p.attrs.patrol) + 1} 次巡检的摘要里没有任务单 ${wo}：\n${p.text}`);
  return line;
}

async function runningAgent(sc: Scenario, o: Parameters<typeof spawn>[1]): Promise<string> {
  const a = await spawn(sc, o);
  await sc.until(`${o.title} 在跑`, () => sc.get("agents", a).status === "running" && sc.codex.session(a)?.activeTurnId != null);
  return a;
}

/** 结束 Agent 当前这一轮：可选改一个文件、报一个错，交一份 blocked 的汇报（不是 done 或 partial），等收尾做完。 */
async function endTurnWith(sc: Scenario, agentId: string, o: { file?: string; error?: string } = {}): Promise<string> {
  const sess = sc.codex.session(agentId)!;
  const turnId = sess.activeTurnId!;
  if (o.file) writeFileSync(join(sess.input.cwd, o.file), `${o.file} 改了一行\n`);
  if (o.error) errorItem(sess, o.error);
  await sess.submitReport({ status: "blocked", summary: o.error ?? "还没做出来" });
  sess.endTurn("completed");
  await sc.settle();
  // 交了汇报：收尾做完后 Agent 是 completed（等 Dot 下一步）。
  await sc.until("这一轮收尾做完", () => sc.get("agents", agentId).status === "completed");
  return turnId;
}

/** Dot 给停下的 Agent 发一条消息，开下一轮。 */
async function nextTurn(sc: Scenario, agentId: string, text: string): Promise<void> {
  const before = sc.get("agents", agentId).currentTurnId;
  await sendFromDot(sc, agentId, text);
  // 受限过的 Agent 可能换了进程（新的会话），按 Agent 的当前轮次和假 Codex 上进行中的轮次判断。
  await sc.until("下一轮开始", () => {
    const a = sc.get("agents", agentId);
    return a.status === "running" && a.currentTurnId !== before && sc.codex.session(agentId)?.activeTurnId != null;
  });
}

describe("场景 51：停滞检测", () => {
  it("连续 3 次巡检没有实质进展 → 专业 Dot 收到停滞提醒、你收到通知（只把计划步骤标成完成不清零）；重新规划后又连续 3 次 → 总 Dot 收到上报；之后不再上报，通知只有一条", async () => {
    s = await Scenario.create({ chief: true, dots: [{ name: "后端", patrolIntervalMin: 5 }], script: holdTurn });
    const sc = s;
    const be = sc.dotId;
    const chief = sc.chiefDotId;
    await quietM1Watchdog(sc);
    const { workOrderId: wo } = await sc.issueWorkOrder({ title: "加登录" });
    await updateWorkOrder(sc, wo, { status: "working" });
    await updatePlan(sc, wo, [{ title: "写接口", status: "in_progress" }, { title: "写页面" }]);
    const step1 = sc.get("workOrders", wo).plan[0]!.id;
    const step2 = sc.get("workOrders", wo).plan[1]!.id;
    await runningAgent(sc, { title: "写登录接口", workOrderId: wo });

    expect(await patrolLine(sc, wo)).toBe(`- ${wo}「加登录」：没有新提交，也没有新结论。连续没有实质进展：1/3。`);
    // 只把计划步骤标成完成：不算进展，不清零。
    await updatePlan(sc, wo, [{ id: step1, title: "写接口", status: "done" }, { id: step2, title: "写页面", status: "in_progress" }]);
    expect(await patrolLine(sc, wo)).toBe(`- ${wo}「加登录」：没有新提交，也没有新结论。连续没有实质进展：2/3。`);
    expect(sc.get("workOrders", wo).stall).toMatchObject({ count: 2, level: 0 });
    expect(stallAlerts(sc, be)).toHaveLength(0);

    // 第 3 次：触发。
    expect(await patrolLine(sc, wo)).toBe(`- ${wo}「加登录」：没有新提交，也没有新结论。连续没有实质进展：3/3。已发出停滞提醒。`);
    expect(sc.get("workOrders", wo).stall).toMatchObject({ count: 0, level: 1 });
    const a1 = stallAlerts(sc, be);
    expect(a1).toHaveLength(1);
    expect(a1[0]).toMatchObject({ source: "platform", attrs: { work_order: wo, patrols: "3" } });
    expect(a1[0]!.text).toContain(`任务单「加登录」（${wo}）连续 3 次巡检没有实质进展`);
    expect(a1[0]!.text).toContain("1. 用 plan_update 重新规划");
    expect(a1[0]!.text).not.toContain("这是第二次提醒");
    // 专业 Dot 真的收到了：随这次巡检那一批送进了它的模型请求。
    expect(sc.get("deliveries", a1[0]!.id).status).toBe("delivered");
    expect(sc.model.for(be).requests.some((r) => textOf(r.messages.at(-1)).includes(`任务单「加登录」（${wo}）连续 3 次巡检没有实质进展`))).toBe(true);
    // 你收到通知；第一次不上报总 Dot。
    const n1 = stalledNotices(sc);
    expect(n1).toHaveLength(1);
    expect(n1[0]).toMatchObject({ status: "unread", dotId: be, workOrderId: wo, title: "任务单停滞：加登录" });
    expect(n1[0]!.body).not.toContain("这是第二次");
    expect(stallAlerts(sc, chief)).toHaveLength(0);
    await sc.run("user", { type: "notification.read", payload: { notificationId: n1[0]!.id } });
    expect(sc.get("notifications", n1[0]!.id).status).toBe("read");

    // 专业 Dot 重新规划（换个思路、拆小）。
    await updatePlan(sc, wo, [
      { id: step1, title: "写接口", status: "done" },
      { id: step2, title: "写页面", status: "skipped" },
      { title: "先写登录表单", status: "in_progress" },
      { title: "再接上接口" },
    ]);
    expect(await patrolLine(sc, wo)).toContain("连续没有实质进展：1/3。");
    expect(await patrolLine(sc, wo)).toContain("连续没有实质进展：2/3。");
    expect(stallAlerts(sc, chief)).toHaveLength(0);
    expect(await patrolLine(sc, wo)).toBe(`- ${wo}「加登录」：没有新提交，也没有新结论。连续没有实质进展：3/3。已发出停滞提醒。`);
    expect(sc.get("workOrders", wo).stall).toMatchObject({ count: 0, level: 2 });

    // 专业 Dot 第二次收到提醒；总 Dot 收到上报；你的通知还是那一条，改写正文、重新标为未读。
    const a2 = stallAlerts(sc, be);
    expect(a2).toHaveLength(2);
    expect(a2[1]!.text).toContain("这是第二次提醒：上次提醒之后又连续 3 次没有进展。已经上报给下单的总 Dot。");
    const up = stallAlerts(sc, chief);
    expect(up).toHaveLength(1);
    expect(up[0]).toMatchObject({ source: "platform", attrs: { work_order: wo, dot: be } });
    expect(up[0]!.text).toContain(`你下发给「后端」（${be}）的任务单「加登录」（${wo}）停滞了`);
    // 总 Dot 真的收到了上报：被唤醒、送进了它的模型请求。
    expect(sc.get("deliveries", up[0]!.id).status).toBe("delivered");
    expect(sc.model.for(chief).requests.some((r) => textOf(r.messages.at(-1)).includes(`的任务单「加登录」（${wo}）停滞了`))).toBe(true);
    const n2 = stalledNotices(sc);
    expect(n2).toHaveLength(1);
    expect(n2[0]).toMatchObject({ id: n1[0]!.id, status: "unread", readAt: null });
    expect(n2[0]!.body).toContain("这是第二次：上次提醒之后又连续 3 次没有进展，已上报总 Dot。");

    // 之后再没有进展：不再提醒、不再上报，通知还是一条。
    for (let i = 0; i < 4; i++) {
      expect(await patrolLine(sc, wo)).toBe(`- ${wo}「加登录」：没有实质进展。已经提醒并上报过，有了实质进展之前不再提醒。`);
    }
    expect(stallAlerts(sc, be)).toHaveLength(2);
    expect(stallAlerts(sc, chief)).toHaveLength(1);
    expect(stalledNotices(sc)).toHaveLength(1);
    expect(sc.get("workOrders", wo).stall).toMatchObject({ level: 2 });
    // 平台不会自动取消任务单，也不停 Agent。
    expect(sc.get("workOrders", wo).status).toBe("working");
    expect(sc.find("agents", { workOrderId: wo }).map((a) => a.status)).toEqual(["running"]);
  });

  it("有新的非空检查点提交时清零（空提交不算）；有提交、却一直报同一个错时不清零，照样计数、触发", async () => {
    s = await Scenario.create({ dots: [{ name: "小点", patrolIntervalMin: 5 }], script: holdTurn });
    const sc = s;
    await quietM1Watchdog(sc);
    const wo = await openWorkOrder(sc, "修构建");
    const ws = await worktree(sc, "fix-build");
    // 一直在跑的 Agent：让每次巡检都检查这张单。
    await runningAgent(sc, { title: "看日志", workOrderId: wo });
    const k = await runningAgent(sc, { title: "修构建的 Agent", workOrderId: wo, workspaceId: ws, preset: "workspace_write" });

    expect(await patrolLine(sc, wo)).toContain("没有新提交，也没有新结论。连续没有实质进展：1/3。");
    // 一轮结束，什么都没改：检查点提交是空的，没有提交，不算进展。
    const t0 = await endTurnWith(sc, k);
    expect(sc.get("agentTurns", t0).checkpointCommit).toBeNull();
    expect(await patrolLine(sc, wo)).toContain("没有新提交，也没有新结论。连续没有实质进展：2/3。");

    // 改了文件、报了一个错：非空的检查点提交，清零（不然这次就是 3/3）。
    await nextTurn(sc, k, "接着修");
    const t1 = await endTurnWith(sc, k, { file: "build-1.txt", error: "构建失败：第 12 行缺分号" });
    expect(sc.get("agentTurns", t1).checkpointCommit).toMatch(/^[0-9a-f]{40}$/);
    expect(await patrolLine(sc, wo)).toBe(`- ${wo}「修构建」：自上次巡检有新的检查点提交 1 个。连续没有实质进展：0/3。`);
    expect(sc.get("workOrders", wo).stall).toMatchObject({ count: 0, level: 0 });
    const sig = sc.get("workOrders", wo).stall.lastErrorSignature;
    expect(sig).not.toBeNull();

    // 又有提交，但还是同一个错（行号不同）：不清零。
    for (const [n, line] of [[1, 13], [2, 14]] as const) {
      await nextTurn(sc, k, "再试一次");
      const t = await endTurnWith(sc, k, { file: `build-${line}.txt`, error: `构建失败：第 ${line} 行缺分号` });
      expect(sc.get("agentTurns", t).checkpointCommit).toMatch(/^[0-9a-f]{40}$/);
      expect(await patrolLine(sc, wo)).toBe(`- ${wo}「修构建」：有新的检查点提交，但一直报同一个错，不算进展。连续没有实质进展：${n}/3。`);
      expect(sc.get("workOrders", wo).stall).toMatchObject({ count: n, level: 0, lastErrorSignature: sig });
    }
    expect(stallAlerts(sc, sc.dotId)).toHaveLength(0);
    await nextTurn(sc, k, "再试一次");
    await endTurnWith(sc, k, { file: "build-15.txt", error: "构建失败：第 15 行缺分号" });
    expect(await patrolLine(sc, wo)).toBe(`- ${wo}「修构建」：有新的检查点提交，但一直报同一个错。连续没有实质进展：3/3。已发出停滞提醒。`);
    const alerts = stallAlerts(sc, sc.dotId);
    expect(alerts).toHaveLength(1);
    expect(alerts[0]!.text).toContain("这期间一直在报同一个错：有提交，但问题没有解决。");
    // 你交代的单：上报给你（通知），不涉及总 Dot。
    expect(alerts[0]!.text).toContain("这张单是用户交代的，会转给用户");
    expect(stalledNotices(sc)).toHaveLength(1);
  });

  it("等审批、受限期间不计数：名下的 Agent 都在等你或等额度时，巡检照常，这张单的计数不动；回到 running 后接着数", async () => {
    s = await Scenario.create({ dots: [{ name: "小点", patrolIntervalMin: 5 }], script: holdTurn });
    const sc = s;
    await quietM1Watchdog(sc);
    // 没挂单、一直在跑的 Agent：巡检一直有。
    await runningAgent(sc, { title: "盯着日志" });
    const wo = await openWorkOrder(sc, "装依赖");
    const a = await runningAgent(sc, { title: "装依赖的 Agent", workOrderId: wo });
    const FROZEN = "名下的 Agent 都在等你、等额度或等名额，这次不计数。";

    expect(await patrolLine(sc, wo)).toContain("没有新提交，也没有新结论。连续没有实质进展：1/3。");
    // 这一轮结束，下一轮一开始就要审批：在等你。
    await endTurnWith(sc, a);
    await nextTurn(sc, a, "装吧");
    const { id: reqId } = sc.codex.session(a)!.request({ kind: "agent_approval", title: "运行 npm install", body: "npm install" });
    await sc.until("在等审批", () => sc.get("agents", a).status === "waiting");
    for (let i = 0; i < 2; i++) {
      expect(await patrolLine(sc, wo)).toBe(`- ${wo}「装依赖」：${FROZEN}连续没有实质进展：1/3。`);
      expect(sc.get("workOrders", wo).stall).toMatchObject({ count: 1, level: 0 });
    }

    // 批准后回到 running：接着数。
    await sc.run("user", { type: "request.respond", payload: { requestId: reqId, by: "user", optionId: "accept", text: null } });
    await sc.until("回到 running", () => sc.get("agents", a).status === "running");
    expect(await patrolLine(sc, wo)).toContain("没有新提交，也没有新结论。连续没有实质进展：2/3。");

    // 撞上额度：受限期间不计数。
    sc.codex.session(a)!.endTurn("failed", { kind: "usage_limit", message: "You've hit your usage limit." });
    await sc.settle();
    await sc.until("受限", () => sc.get("agents", a).status === "limited");
    for (let i = 0; i < 2; i++) {
      expect(await patrolLine(sc, wo)).toBe(`- ${wo}「装依赖」：${FROZEN}连续没有实质进展：2/3。`);
      expect(sc.get("agents", a).status).toBe("limited");
    }
    expect(stallAlerts(sc, sc.dotId)).toHaveLength(0);
    expect(stalledNotices(sc)).toHaveLength(0);

    // 手动续跑后接着数：这才是第 3 次没有进展（冻结的那 4 次巡检要是算进去，早就触发了）。
    await nextTurn(sc, a, "额度回来了，接着装");
    expect(await patrolLine(sc, wo)).toContain("连续没有实质进展：3/3。已发出停滞提醒。");
    expect(stallAlerts(sc, sc.dotId)).toHaveLength(1);
    expect(patrols(sc).length).toBe(7);
  });

  it("追问汇报只等一次巡检：一轮结束没交汇报、平台在追问时，这次先不算；追问拖过一次巡检还没交回的照常计数；追问交回 done 的汇报算进展", async () => {
    s = await Scenario.create({ dots: [{ name: "小点", patrolIntervalMin: 5 }], script: holdTurn });
    const sc = s;
    await quietM1Watchdog(sc);
    await runningAgent(sc, { title: "盯着日志" });
    const wo = await openWorkOrder(sc, "写文档");
    const f = await runningAgent(sc, { title: "写文档的 Agent", workOrderId: wo });

    expect(await patrolLine(sc, wo)).toContain("连续没有实质进展：1/3。");
    // 这一轮结束、没交汇报：平台开一轮追问（followup）。
    const sess = sc.codex.session(f)!;
    const t0 = sess.activeTurnId!;
    sess.endTurn("completed");
    await sc.settle();
    await sc.until("在追问", () => {
      const a = sc.get("agents", f);
      return a.status === "running" && a.currentTurnId !== null && a.currentTurnId !== t0 && sc.get("agentTurns", a.currentTurnId).kind === "followup";
    });
    const followup = sc.get("agents", f).currentTurnId!;
    expect(sc.get("agentTurns", t0).report).toBeNull();

    // 追问在上次巡检之后才开始：这次不算。
    expect(await patrolLine(sc, wo)).toBe(`- ${wo}「写文档」：有一轮刚结束，结果还没出来，这次不计数。连续没有实质进展：1/3。`);
    // 追问拖过了一次巡检还没交回：照常计数。
    expect(await patrolLine(sc, wo)).toBe(`- ${wo}「写文档」：没有新提交，也没有新结论。连续没有实质进展：2/3。`);

    // 追问交回 done 的汇报：算进展，清零。
    await sess.submitReport({ status: "done", summary: "文档写好了" });
    sess.endTurn("completed");
    await sc.settle();
    expect(sc.get("agentTurns", followup).report?.status).toBe("done");
    expect(await patrolLine(sc, wo)).toBe(`- ${wo}「写文档」：自上次巡检有done 或 partial 的汇报 1 份。连续没有实质进展：0/3。`);
    expect(sc.get("workOrders", wo).stall).toMatchObject({ count: 0, level: 0 });
  });
});
