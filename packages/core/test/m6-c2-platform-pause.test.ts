// SPDX-License-Identifier: GPL-3.0-or-later
// 里程碑 6 C2 块（m6-spec 4.7、不变量 10）：全局暂停、继续的决策函数和暂停期间的挡点。
// platform.pause 一条命令一次提交：没暂停的 Dot 设成 platform 暂停（不发逐个 Dot 的通知），在一轮里的 Agent 走平台的打断
// （不写"你中断了"），正在跑的信息搜集停下（原因 platform），记标记。暂停期间排队的 Agent 不启动（platform_paused），
// 不发待发消息、不开新的一轮，不启动信息搜集；你直接做的照常。platform.resume 只恢复 platform 的。
import type { CommandBodyInput } from "@opendots/contracts";
import { describe, expect, it } from "vitest";
import { BUDGET_PLATFORM, budgetPeriodVersion, localDate } from "../src/index.ts";
import { PLATFORM_PAUSE_FOLLOWUP_SKIPPED } from "../src/handlers/platform.ts";
import type { CoreSim } from "../src/testing.ts";
import { addDot, claim, deliveriesOf, infoSetup, infoStart, mutate, result, runEffect, settle, task, usage } from "./m2-d-helpers.ts";
import { DAY_MS, HOUR_MS, claudeAgent, fire, record, run as runClaude, setDotBudget, world } from "./m5-c-helpers.ts";
import { boot, endTurn, report, spawn } from "./regress/helpers.ts";

let dedupe = 0;

function pause(s: CoreSim, via: "web" | "tray" = "web") {
  return s.run("user", { type: "platform.pause", payload: { via } });
}

function resume(s: CoreSim, via: "web" | "tray" = "web") {
  return s.run("user", { type: "platform.resume", payload: { via } });
}

/** Dot 派一个 Codex Agent（只读，不要批准），返回编号。 */
function agent(s: CoreSim, dotId: string, ws: string, extra: Record<string, unknown> = {}): string {
  return spawn(s, dotId, ws, { preset: "read_only", dedupeKey: `p${++dedupe}`, ...extra }).agentId;
}

/** 这个 Agent 待执行的某种动作。 */
function pendingOf(s: CoreSim, type: Parameters<CoreSim["pending"]>[0], agentId: string) {
  return s.pending(type, (e) => (e.body.payload as { agentId?: string }).agentId === agentId);
}

function sendFrom(s: CoreSim, from: "dot" | "user", agentId: string, text: string, mode: "queue" | "steer" = "queue") {
  return s.run(from === "dot" ? "dot" : "user", { type: "agent.message.send", payload: { agentId, text, mode, from } } as CommandBodyInput);
}

/** 你给 Agent 发的消息（user_agent_action）和任何写着"你中断了"的投递。 */
function interruptNotes(s: CoreSim, dotId: string) {
  return deliveriesOf(s, dotId).filter((x) => x.kind === "user_agent_action" || x.text.includes("你中断了"));
}

describe("platform.pause：一条命令一次提交（m6-spec 4.7 第 1～4 点）", () => {
  it("没暂停的 Dot（空闲、在跑）设成 platform 暂停；别的原因暂停的、出错的不动；没有逐个 Dot 的通知；标记记下 since 和 by", () => {
    const { s, dotId, projectId } = infoSetup();
    const busy = addDot(s, { name: "在跑的", projectIds: [projectId] });
    mutate(s, (d) => d.update("dots", busy, { status: "running" }));
    const mine = addDot(s, { name: "我停的", projectIds: [projectId] });
    s.run("user", { type: "dot.pause", payload: { dotId: mine, reason: "user" } } as CommandBodyInput);
    const capped = addDot(s, { name: "到上限的", projectIds: [projectId] });
    const day = localDate(Date.parse(s.now));
    s.run("runtime", { type: "dot.pause", payload: { dotId: capped, reason: "daily_cost", dotTurnId: null, period: day } } as CommandBodyInput);
    const limited = addDot(s, { name: "额度用完的", projectIds: [projectId] });
    s.run("runtime", { type: "dot.pause", payload: { dotId: limited, reason: "account_limit", resumesAt: "2026-01-01T05:00:00.000Z" } } as CommandBodyInput);
    const broken = addDot(s, { name: "出错的", projectIds: [projectId] });
    mutate(s, (d) => d.update("dots", broken, { status: "error", errorMessage: "模型调用失败" }));
    const others = [mine, capped, limited, broken].map((id) => s.get("dots", id));
    const notes = s.state.find("notifications", {}).length;
    const dls = s.state.find("deliveries", {}).length;

    const r = pause(s);
    // 一条命令：标记、两个 Dot 的暂停都在这一次提交的事件里。
    expect(r.events.filter((e) => e.type === "platform.paused")).toEqual([{ type: "platform.paused", payload: { since: s.now, by: "web" } }]);
    const dotEvents = r.events.filter((e) => e.type === "dot.updated").map((e) => (e.payload as { id: string }).id);
    expect(dotEvents.sort()).toEqual([dotId, busy].sort());
    expect(r.result).toEqual({ paused: { since: s.now, by: "web" }, alreadyPaused: false, pausedDotIds: [dotId, busy], interruptedAgentIds: [], stoppedInfoTaskIds: [] });
    for (const id of [dotId, busy]) expect(s.get("dots", id)).toMatchObject({ status: "paused", pauseReason: "platform", pausedUntil: null, pausedPeriod: null });
    for (const before of others) expect(s.get("dots", before.id)).toMatchObject({ status: before.status, pauseReason: before.pauseReason, pausedUntil: before.pausedUntil, pausedPeriod: before.pausedPeriod });
    // 不发"已自动暂停"，也不给谁投"它暂停了"。
    expect(s.state.find("notifications", {})).toHaveLength(notes);
    expect(s.state.find("deliveries", {})).toHaveLength(dls);
    expect(s.state.platformState("paused")).toEqual({ since: s.now, by: "web" });
  });

  it("托盘发的记 via tray；外部程序、Dot、平台自己都不能发", () => {
    const { s } = infoSetup();
    pause(s, "tray");
    expect(s.state.platformState("paused")).toEqual({ since: s.now, by: "tray" });
    for (const actor of ["dot", "runtime", "watchdog", "timer"] as const) {
      expect(s.try(actor, { type: "platform.resume", payload: { via: "web" } }), actor).toMatchObject({ ok: false, code: "forbidden" });
    }
  });

  it("在一轮里的 Agent 都打断（不看计量，不管 interruptMetered），会话留着；Dot 的上下文里没有\"你中断了\"", () => {
    const { s, dotId, rootWs } = infoSetup();
    s.run("user", { type: "settings.update", payload: { patch: { budget: { interruptMetered: false } } } } as CommandBodyInput);
    const running = agent(s, dotId, rootWs);
    boot(s, running);
    const waiting = agent(s, dotId, rootWs);
    const w = boot(s, waiting);
    s.ingest(waiting, {
      type: "request.updated",
      turnId: w.currentTurnId,
      request: { id: "req:codex:w:1:1", kind: "agent_question", status: "pending", nativeMethod: "item/tool/requestUserInput", nativeParams: {}, title: "提问", body: "用哪个库？", hasFullText: true, isBlocking: true, options: [], itemNativeId: null },
    });
    expect(s.get("agents", waiting).status).toBe("waiting");
    // 还在启动的：这一轮的 agent.start 排着，会话还没起来。
    const starting = agent(s, dotId, rootWs);
    expect(s.get("agents", starting)).toMatchObject({ status: "starting", sessionLoaded: false });

    const r = pause(s);
    expect(r.result).toMatchObject({ interruptedAgentIds: [running, waiting, starting] });
    for (const id of [running, waiting, starting]) {
      expect(s.get("agents", id).interruptRequested, id).toBe(true);
      const eff = pendingOf(s, "agent.interrupt", id);
      expect(eff, id).toHaveLength(1);
      expect(eff[0]!.body.payload).toEqual({ agentId: id, turnId: s.get("agents", id).currentTurnId });
    }
    // 会话留着：不结束进程、不关会话。
    expect(r.effects.filter((e) => e.body.type === "process.terminate" || e.body.type === "agent.close_idle")).toEqual([]);
    expect(interruptNotes(s, dotId)).toEqual([]);

    // 这一轮停下，交了汇报的照常投给 Dot（Dot 暂停着，pending 等继续）；不开新的一轮。
    report(s, running);
    endTurn(s, running, "interrupted");
    const dl = deliveriesOf(s, dotId, "agent_report").filter((x) => x.attrs.agent === running);
    expect(dl).toHaveLength(1);
    expect(dl[0]).toMatchObject({ status: "pending" });
    expect(dl[0]!.text).toContain("这一轮被中断");
    expect(s.get("agents", running).status).toBe("completed");
    expect(pendingOf(s, "agent.send", running)).toEqual([]);
    expect(interruptNotes(s, dotId)).toEqual([]);
  });

  it("已经要求过打断的不再发；收尾中的不打断，但不再追问汇报（追问是新的一轮），Dot 收到\"没有汇报\"写明原因", () => {
    const { s, dotId, rootWs } = infoSetup();
    const asked = agent(s, dotId, rootWs);
    boot(s, asked);
    s.run("user", { type: "agent.interrupt", payload: { agentId: asked } });
    expect(pendingOf(s, "agent.interrupt", asked)).toHaveLength(1);
    const fin = agent(s, dotId, rootWs);
    const f = boot(s, fin);
    // 一条命令还在跑：这一轮结束后停在收尾第 1 步，等命令结束。
    const item = { id: "itm:codex:f:1", nativeId: "1", type: "command", status: "in_progress", text: null, command: "sleep 30", cwd: "/tmp/demo", exitCode: null, output: null, files: null, requestId: null };
    s.ingest(fin, { type: "item.updated", turnId: f.currentTurnId, item });
    endTurn(s, fin, "completed");
    expect(s.get("agents", fin)).toMatchObject({ status: "finishing", finishing: { step: 1, followupAsked: false, followupSkippedReason: null } });

    const r = pause(s);
    expect(r.result).toMatchObject({ interruptedAgentIds: [] });
    expect(pendingOf(s, "agent.interrupt", asked)).toHaveLength(1);
    expect(pendingOf(s, "agent.interrupt", fin)).toEqual([]);
    expect(s.get("agents", fin).finishing).toMatchObject({ step: 1, followupSkippedReason: PLATFORM_PAUSE_FOLLOWUP_SKIPPED });
    // 命令跑完：收尾接着走，不追问（没有 followup 的新一轮），Dot 收到没有汇报的说明。
    s.ingest(fin, { type: "item.updated", turnId: f.currentTurnId, item: { ...item, status: "completed", exitCode: 0 } });
    expect(pendingOf(s, "agent.followup_report", fin)).toEqual([]);
    expect(s.get("agents", fin).status).toBe("idle");
    const none = deliveriesOf(s, dotId, "agent_no_report").filter((x) => x.attrs.agent === fin);
    expect(none).toHaveLength(1);
    expect(none[0]!.text).toContain(PLATFORM_PAUSE_FOLLOWUP_SKIPPED);
  });

  it("正在跑的信息搜集停下（原因 platform，和你点停止同一条路）；排队的、你停的不动；Dot 继续以后收到\"被停下\"和部分结果", () => {
    const { s, dotId } = infoSetup({ maxConcurrent: 3 });
    const claimed = infoStart(s, dotId, { question: "问题一" }).infoTaskId;
    const e1 = runEffect(s, claimed);
    claim(s, e1);
    const unclaimed = infoStart(s, dotId, { question: "问题二" }).infoTaskId;
    const e2 = runEffect(s, unclaimed);
    const mine = infoStart(s, dotId, { question: "问题三" }).infoTaskId;
    const e3 = runEffect(s, mine);
    claim(s, e3);
    s.run("user", { type: "info.stop", payload: { infoTaskId: mine } });
    const queued = infoStart(s, dotId, { question: "问题四" });
    expect(queued.status).toBe("queued");

    const r = pause(s);
    expect(r.result).toMatchObject({ stoppedInfoTaskIds: [claimed, unclaimed] });
    // 在执行的：记下要停，让执行器停下；还没认领的：当场停下、当场投 info_failed。
    expect(task(s, claimed)).toMatchObject({ status: "running", stopRequestedBy: "platform" });
    expect(s.state.effectRows.get(e1.effectId)).toMatchObject({ status: "running", stopRequested: true });
    expect(task(s, unclaimed)).toMatchObject({ status: "stopped", stopRequestedBy: "platform", failure: { kind: "stopped", message: "平台暂停了所有工作" } });
    expect(s.state.effectRows.get(e2.effectId)!.status).toBe("cancelled");
    expect(task(s, mine).stopRequestedBy).toBe("user");
    expect(task(s, queued.infoTaskId).status).toBe("queued");
    expect(s.pending("info.run", (e) => (e.body.payload as { infoTaskId: string }).infoTaskId === queued.infoTaskId)).toEqual([]);

    // 结果回来：带部分结果的按停止处理。
    settle(s, e1, "cancelled", { status: "stopped", failure: { kind: "stopped", message: "已停止" }, partial: result({ summary: "查到一半" }), usage: usage() });
    expect(task(s, claimed)).toMatchObject({ status: "stopped", stopRequestedBy: "platform" });
    for (const id of [claimed, unclaimed]) {
      const failed = deliveriesOf(s, dotId, "info_failed").filter((x) => x.attrs.info === id);
      expect(failed, id).toHaveLength(1);
      expect(failed[0]).toMatchObject({ source: "platform", status: "pending", attrs: expect.objectContaining({ reason: "stopped" }) });
      expect(failed[0]!.text).toContain("平台暂停了所有工作");
    }
    const partial = deliveriesOf(s, dotId, "info_result").filter((x) => x.attrs.info === claimed);
    expect(partial).toHaveLength(1);
    expect(partial[0]).toMatchObject({ status: "pending", attrs: expect.objectContaining({ partial: "1" }) });
    expect(partial[0]!.text).toContain("查到一半");
    // 暂停停下之后你再点停止：改成你停的（全局暂停的原因最弱）。
    const other = infoSetup({ maxConcurrent: 3 });
    const t = infoStart(other.s, other.dotId).infoTaskId;
    claim(other.s, runEffect(other.s, t));
    pause(other.s);
    other.s.run("user", { type: "info.stop", payload: { infoTaskId: t } });
    expect(task(other.s, t).stopRequestedBy).toBe("user");
  });

  it("已经暂停着再暂停：标记不改（since、by 照旧），暂停以后又跑起来的再暂停一遍", () => {
    const { s, dotId, projectId, rootWs } = infoSetup();
    pause(s, "tray");
    const since = s.now;
    s.advance(60_000);
    // 你单独继续了一个 Dot，又新建了一个，还直接让一个 Agent 开了一轮。
    s.run("user", { type: "dot.resume", payload: { dotId } });
    const fresh = addDot(s, { name: "新建的", projectIds: [projectId] });
    const a = agent(s, dotId, rootWs);
    expect(s.get("agents", a).status).toBe("queued");
    sendFrom(s, "user", a, "先开始吧");
    boot(s, a);
    expect(s.get("dots", dotId).status).toBe("idle");

    const r = pause(s, "web");
    expect(r.events.filter((e) => e.type === "platform.paused")).toEqual([{ type: "platform.paused", payload: { since, by: "tray" } }]);
    expect(r.result).toMatchObject({ paused: { since, by: "tray" }, alreadyPaused: true, pausedDotIds: [dotId, fresh], interruptedAgentIds: [a] });
    expect(s.state.platformState("paused")).toEqual({ since, by: "tray" });
    expect(s.get("dots", fresh)).toMatchObject({ status: "paused", pauseReason: "platform" });
  });
});

describe("暂停期间的挡点（m6-spec 4.7 第 5、6 点，core/schedule.ts）", () => {
  it("排队的 Agent 不启动（platform_paused）、新派的也排着；继续以后按先来先到启动", () => {
    const { s, dotId, rootWs } = infoSetup();
    s.run("user", { type: "settings.update", payload: { patch: { maxConcurrentAgents: 1 } } });
    const first = agent(s, dotId, rootWs);
    boot(s, first);
    const waitSlot = agent(s, dotId, rootWs);
    expect(s.get("agents", waitSlot)).toMatchObject({ status: "queued", queuedReason: "concurrency" });
    pause(s);
    expect(s.get("agents", waitSlot)).toMatchObject({ status: "queued", queuedReason: "platform_paused" });
    s.advance(1000);
    // 暂停那一刻还在路上的 Dot 工具调用派的：也排着。
    const late = agent(s, dotId, rootWs);
    expect(s.get("agents", late)).toMatchObject({ status: "queued", queuedReason: "platform_paused" });
    // 名额空出来也不启动。
    report(s, first);
    endTurn(s, first, "interrupted");
    expect(s.get("agents", first).status).toBe("completed");
    expect(s.get("agents", waitSlot)).toMatchObject({ status: "queued", queuedReason: "platform_paused" });
    expect(s.pending("agent.start", (e) => (e.body.payload as { agentId: string }).agentId !== first)).toEqual([]);

    resume(s);
    // 先来先到：先排队的那个起来，后派的等名额。
    expect(s.get("agents", waitSlot).status).toBe("starting");
    expect(s.get("agents", late)).toMatchObject({ status: "queued", queuedReason: "concurrency" });
    // 被打断的那个不自动续跑。
    expect(pendingOf(s, "agent.send", first)).toEqual([]);
  });

  it("平台不发待发消息、不开新的一轮；你在暂停期间直接发的照常；暂停前你发的、还排着的不算", () => {
    const { s, dotId, rootWs } = infoSetup();
    const a = agent(s, dotId, rootWs);
    boot(s, a);
    report(s, a);
    endTurn(s, a, "completed");
    expect(s.get("agents", a).status).toBe("completed");
    const b = agent(s, dotId, rootWs);
    boot(s, b);
    // 暂停之前你给 b 发的（排在这一轮之后）。
    sendFrom(s, "user", b, "做完了再看看测试");
    s.advance(1000);
    pause(s);
    s.advance(1000);

    // Dot（暂停那一刻还在路上的工具调用）给 a 发的：排队，不开新的一轮。
    sendFrom(s, "dot", a, "再改一下");
    expect(s.get("agents", a)).toMatchObject({ status: "queued", queuedReason: "platform_paused", pendingIntent: "send" });
    expect(pendingOf(s, "agent.send", a)).toEqual([]);
    // 你直接发的：照常开一轮，Dot 那条一起带上。
    sendFrom(s, "user", a, "我来看一下");
    const sent = pendingOf(s, "agent.send", a);
    expect(sent).toHaveLength(1);
    expect((sent[0]!.body.payload as { text: string }).text).toContain("我来看一下");
    expect((sent[0]!.body.payload as { text: string }).text).toContain("再改一下");
    expect(s.get("agents", a).status).toBe("running");

    // b 被打断、这一轮结束：暂停前你发的那条留着，不发。
    report(s, b);
    endTurn(s, b, "interrupted");
    expect(s.get("agents", b)).toMatchObject({ status: "queued", queuedReason: "platform_paused" });
    expect(pendingOf(s, "agent.send", b)).toEqual([]);
    resume(s);
    expect(pendingOf(s, "agent.send", b)).toHaveLength(1);
  });

  it("你在暂停期间新建的 Agent 照常启动；暂停前就排着的你建的 Agent 等继续", () => {
    const { s, dotId, rootWs } = infoSetup();
    s.run("user", { type: "settings.update", payload: { patch: { maxConcurrentAgents: 1 } } });
    const busy = agent(s, dotId, rootWs);
    boot(s, busy);
    const create = (title: string) =>
      (s.run("user", { type: "agent.create", payload: { workspaceId: rootWs, title, brief: "看一下", preset: "read_only" } } as CommandBodyInput).result as { agentId: string }).agentId;
    const before = create("暂停前建的");
    expect(s.get("agents", before)).toMatchObject({ status: "queued", queuedReason: "concurrency" });
    s.advance(1000);
    pause(s);
    s.advance(1000);
    const during = create("暂停中建的");
    expect(s.get("agents", before).queuedReason).toBe("platform_paused");
    expect(s.get("agents", during).queuedReason).toBe("concurrency");
    report(s, busy);
    endTurn(s, busy, "interrupted");
    expect(s.get("agents", during).status).toBe("starting");
    expect(s.get("agents", before)).toMatchObject({ status: "queued", queuedReason: "platform_paused" });
  });

  it("插话：暂停期间只插你发的，Dot 发的留到继续以后的新一轮", () => {
    const { s, dotId, rootWs } = infoSetup();
    const a = agent(s, dotId, rootWs);
    boot(s, a);
    pause(s);
    sendFrom(s, "dot", a, "Dot 的插话", "steer");
    expect(pendingOf(s, "agent.steer", a)).toEqual([]);
    sendFrom(s, "user", a, "你的插话", "steer");
    const steer = pendingOf(s, "agent.steer", a);
    expect(steer).toHaveLength(1);
    expect((steer[0]!.body.payload as { text: string }).text).toBe("【用户】你的插话");
    expect(s.get("agents", a).outbox.map((m) => m.text)).toContain("Dot 的插话");
  });

  it("信息搜集：暂停期间一个都不启动（你单独继续的 Dot 登记的也排着）；继续以后照常启动", () => {
    const { s, dotId } = infoSetup();
    pause(s);
    s.run("user", { type: "dot.resume", payload: { dotId } });
    const q = infoStart(s, dotId);
    expect(q.status).toBe("queued");
    expect(s.pending("info.run")).toEqual([]);
    resume(s);
    expect(task(s, q.infoTaskId).status).toBe("running");
    expect(runEffect(s, q.infoTaskId)).toBeTruthy();
  });

  it("定时任务到点照常投递：Dot 暂停着，消息排队（pending），不唤醒；继续以后唤醒", () => {
    const { s, dotId } = infoSetup();
    const id = (
      s.run("user", {
        type: "schedule.create",
        payload: { dotId, title: "看 CI", instruction: "看一眼 CI", schedule: { kind: "once", at: "2026-01-01T01:00" }, timezone: "UTC", catchUp: "once" },
      } as CommandBodyInput).result as { scheduleId: string }
    ).scheduleId;
    pause(s);
    s.advance(HOUR_MS);
    const r = fire(s, "schedule_due", id, s.get("scheduledTasks", id).seq);
    const dl = deliveriesOf(s, dotId, "scheduled_task");
    expect(dl).toHaveLength(1);
    expect(dl[0]).toMatchObject({ status: "pending", text: "看一眼 CI" });
    expect(s.get("dots", dotId)).toMatchObject({ status: "paused", pauseReason: "platform" });
    expect(r.effects.filter((e) => e.body.type === "dot.wake")).toEqual([]);
    const back = resume(s);
    expect(back.effects.filter((e) => e.body.type === "dot.wake").map((e) => e.body.payload)).toEqual([{ dotId }]);
  });

  it("不挡你在网页上的操作：给 Dot 发消息、新建 Dot、批准派出（批准了的照样排着，继续以后才启动）", () => {
    const { s, dotId, projectId, rootWs } = infoSetup();
    const spawned = spawn(s, dotId, rootWs, { preset: "read_only", network: true, dedupeKey: "net" });
    expect(spawned.approvalRequestId).toBeTruthy();
    pause(s);
    expect(s.try("user", { type: "dot.message.send", payload: { dotId, text: "在吗" } }).ok).toBe(true);
    expect(deliveriesOf(s, dotId).filter((x) => x.source === "user").at(-1)).toMatchObject({ status: "pending", text: "在吗" });
    const fresh = (s.run("user", { type: "dot.create", payload: { name: "暂停中新建", model: { provider: "faux", modelId: "faux-1" }, projectIds: [projectId] } }).result as { dotId: string }).dotId;
    expect(s.get("dots", fresh).status).toBe("idle");
    s.run("user", { type: "request.respond", payload: { requestId: spawned.approvalRequestId!, by: "user", optionId: "approve" } });
    expect(s.get("requests", spawned.approvalRequestId!).status).toBe("resolved");
    expect(s.get("agents", spawned.agentId)).toMatchObject({ status: "queued", queuedReason: "platform_paused" });
    resume(s);
    expect(s.get("agents", spawned.agentId).status).toBe("starting");
  });

  it("花费上限和暂停都挡着：排队原因写 platform_paused；继续以后换回 cost_cap", () => {
    const { s, dotId, rootWs } = world();
    setDotBudget(s, dotId, { daily: { kind: "usd", usd: 1 } });
    const a = claudeAgent(s, dotId, rootWs);
    runClaude(s, a);
    record(s, a, 1, 1.2);
    const b = claudeAgent(s, dotId, rootWs);
    expect(s.get("agents", b)).toMatchObject({ status: "queued", queuedReason: "cost_cap" });
    pause(s);
    expect(s.get("agents", b).queuedReason).toBe("platform_paused");
    resume(s);
    expect(s.get("agents", b)).toMatchObject({ status: "queued", queuedReason: "cost_cap" });
  });
});

describe("platform.resume（m6-spec 4.7）", () => {
  it("只恢复 platform 的（唤醒）；你单独暂停的、花费上限的、额度用完的保持原样；清掉标记", () => {
    const { s, dotId, projectId } = infoSetup();
    const mine = addDot(s, { name: "我停的", projectIds: [projectId] });
    const capped = addDot(s, { name: "到上限的", projectIds: [projectId] });
    const limited = addDot(s, { name: "额度用完的", projectIds: [projectId] });
    pause(s);
    // 暂停期间你单独暂停了一个（它本来是 platform 暂停的：你先继续、再暂停），另外两个被各自的原因暂停。
    s.run("user", { type: "dot.resume", payload: { dotId: mine } });
    s.run("user", { type: "dot.pause", payload: { dotId: mine, reason: "user" } } as CommandBodyInput);
    for (const id of [capped, limited]) s.run("user", { type: "dot.resume", payload: { dotId: id } });
    s.run("runtime", { type: "dot.pause", payload: { dotId: capped, reason: "daily_cost", dotTurnId: null, period: localDate(Date.parse(s.now)) } } as CommandBodyInput);
    s.run("runtime", { type: "dot.pause", payload: { dotId: limited, reason: "account_limit", resumesAt: "2026-01-01T05:00:00.000Z" } } as CommandBodyInput);
    s.advance(60_000);

    const r = resume(s, "tray");
    expect(r.events[0]).toEqual({ type: "platform.resumed", payload: { at: s.now, by: "tray" } });
    expect(r.result).toEqual({ resumedDotIds: [dotId] });
    expect(s.get("dots", dotId)).toMatchObject({ status: "idle", pauseReason: null });
    expect(r.effects.filter((e) => e.body.type === "dot.wake").map((e) => e.body.payload)).toEqual([{ dotId }]);
    expect(s.get("dots", mine)).toMatchObject({ status: "paused", pauseReason: "user" });
    expect(s.get("dots", capped)).toMatchObject({ status: "paused", pauseReason: "daily_cost" });
    expect(s.get("dots", limited)).toMatchObject({ status: "paused", pauseReason: "account_limit", pausedUntil: "2026-01-01T05:00:00.000Z" });
    expect(s.state.platformState("paused")).toBeNull();
  });

  it("没暂停时拒绝（invalid_state），不产生事件", () => {
    const { s } = infoSetup();
    const seq = s.state.lastSequence();
    expect(s.try("user", { type: "platform.resume", payload: { via: "web" } })).toMatchObject({ ok: false, code: "invalid_state" });
    pause(s);
    resume(s);
    expect(s.try("user", { type: "platform.resume", payload: { via: "web" } })).toMatchObject({ ok: false, code: "invalid_state" });
    expect(s.state.lastSequence()).toBeGreaterThan(seq);
  });

  it("被打断的 Agent 不自动续跑，停下的信息搜集不重跑", () => {
    const { s, dotId, rootWs } = infoSetup();
    const a = agent(s, dotId, rootWs);
    boot(s, a);
    const t = infoStart(s, dotId).infoTaskId;
    pause(s);
    expect(task(s, t).status).toBe("stopped");
    endTurn(s, a, "interrupted");
    expect(s.get("agents", a).status).toBe("idle");
    const r = resume(s);
    expect(r.effects.filter((e) => e.body.type === "agent.send" || e.body.type === "agent.ensure_session" || e.body.type === "info.run")).toEqual([]);
    expect(s.get("agents", a).status).toBe("idle");
    expect(task(s, t).status).toBe("stopped");
  });
});

describe("暂停期间到了自动恢复的时候：不恢复，改成 platform 暂停，继续时一起恢复", () => {
  it("额度到点（dot.limit_resume_due）", () => {
    const { s, dotId } = infoSetup();
    const until = "2026-01-01T05:00:00.000Z";
    s.run("runtime", { type: "dot.pause", payload: { dotId, reason: "account_limit", resumesAt: until } } as CommandBodyInput);
    pause(s);
    const r = s.run("timer", { type: "dot.limit_resume_due", payload: { dotId, pausedUntil: until } } as CommandBodyInput);
    expect(r.result).toEqual({ dotId, status: "paused" });
    expect(s.get("dots", dotId)).toMatchObject({ status: "paused", pauseReason: "platform", pausedUntil: null });
    expect(r.effects.filter((e) => e.body.type === "dot.wake")).toEqual([]);
    resume(s);
    expect(s.get("dots", dotId)).toMatchObject({ status: "idle", pauseReason: null });
  });

  it("花费周期翻过（budget_period）；你改成自己暂停的不受影响", () => {
    const { s, dotId, projectId } = infoSetup();
    s.advance(9 * DAY_MS + 4 * HOUR_MS);
    const other = addDot(s, { name: "你又点了暂停的", projectIds: [projectId] });
    const day = localDate(Date.parse(s.now));
    for (const id of [dotId, other]) s.run("runtime", { type: "dot.pause", payload: { dotId: id, reason: "daily_cost", dotTurnId: null, period: day } } as CommandBodyInput);
    pause(s);
    s.advance(DAY_MS);
    s.run("user", { type: "dot.pause", payload: { dotId: other, reason: "user" } } as CommandBodyInput);
    const r = fire(s, "budget_period", BUDGET_PLATFORM, budgetPeriodVersion(Date.parse(s.now)));
    expect(s.get("dots", dotId)).toMatchObject({ status: "paused", pauseReason: "platform", pausedPeriod: null });
    expect(r.effects.filter((e) => e.body.type === "dot.wake")).toEqual([]);
    expect(s.state.find("notifications", { kind: "budget_resumed" })).toEqual([]);
    expect(s.get("dots", other)).toMatchObject({ status: "paused", pauseReason: "user" });
    resume(s);
    expect(s.get("dots", dotId)).toMatchObject({ status: "idle", pauseReason: null });
    expect(s.get("dots", other)).toMatchObject({ status: "paused", pauseReason: "user" });
  });

  it("花费上限暂停的 Dot：暂停、继续都不碰它，继续以后照旧到下一个周期自动恢复", () => {
    const { s, dotId } = infoSetup();
    s.advance(9 * DAY_MS + 4 * HOUR_MS);
    const day = localDate(Date.parse(s.now));
    s.run("runtime", { type: "dot.pause", payload: { dotId, reason: "daily_cost", dotTurnId: null, period: day } } as CommandBodyInput);
    pause(s);
    resume(s);
    expect(s.get("dots", dotId)).toMatchObject({ status: "paused", pauseReason: "daily_cost", pausedPeriod: day });
    s.advance(DAY_MS);
    fire(s, "budget_period", BUDGET_PLATFORM, budgetPeriodVersion(Date.parse(s.now)));
    expect(s.get("dots", dotId)).toMatchObject({ status: "idle", pauseReason: null, pausedPeriod: null });
  });
});

describe("重启（m6-spec 4.7\"重启\"）", () => {
  it("标记在读模型里，重启对账后照旧暂停；暂停时停下、还没停下的信息搜集按停止处理，原因写平台暂停", () => {
    const { s, dotId, rootWs } = infoSetup();
    const t = infoStart(s, dotId).infoTaskId;
    claim(s, runEffect(s, t));
    pause(s);
    const queuedAgent = agent(s, dotId, rootWs);
    expect(s.get("agents", queuedAgent)).toMatchObject({ status: "queued", queuedReason: "platform_paused" });
    const flag = s.state.platformState("paused");
    s.advance(60_000);
    s.run("startup", { type: "runtime.reconcile", payload: { startedAt: s.now, firstStart: false } });
    expect(s.state.platformState("paused")).toEqual(flag);
    expect(s.get("dots", dotId)).toMatchObject({ status: "paused", pauseReason: "platform" });
    expect(task(s, t)).toMatchObject({ status: "stopped", stopRequestedBy: "platform", failure: { kind: "stopped", message: "平台暂停了所有工作" } });
    const failed = deliveriesOf(s, dotId, "info_failed").filter((x) => x.attrs.info === t);
    expect(failed).toHaveLength(1);
    expect(failed[0]!.text).toContain("平台暂停了所有工作");
    expect(s.state.find("notifications", { kind: "restart_summary" }).at(-1)!.body).toContain("暂停所有工作时停下的");
    // 重启后排队的照样不启动。
    expect(s.get("agents", queuedAgent)).toMatchObject({ status: "queued", queuedReason: "platform_paused" });
    expect(pendingOf(s, "agent.start", queuedAgent)).toEqual([]);
  });
});
