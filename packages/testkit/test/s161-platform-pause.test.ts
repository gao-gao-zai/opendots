// SPDX-License-Identifier: GPL-3.0-or-later
// 场景 161（m6-spec 4.7、11.4；不变量 10）：全局暂停，从真的服务端走一遍。托盘还没有（C1 块），暂停、继续都走网页的
// HTTP 接口（POST /api/v1/platform/pause、/resume，令牌范围 web）。
// - 一条命令一次提交：标记、每个 Dot 的暂停、Agent 的打断、信息搜集的停止都在同一个命令编号下、连着的几条事件里；
// - Dot 以 platform 暂停，没有逐个 Dot 的通知；你单独暂停的不动；
// - 正在跑的 Agent 被打断、会话留着，Dot 的上下文里没有"你中断了"；排队的 Agent 不启动（platform_paused）；
// - 正在跑的信息搜集停下（Dot 继续以后收到"被停下"），排队的不启动；暂停期间到点的定时任务消息排队、不唤醒 Dot；
// - 暂停中重启，照旧暂停；继续以后只恢复 platform 的，排着的按先来先到启动，被打断的不自动续跑；
// - 不会只暂停一半：暂停的提交之前崩溃（事件写到一半），重启后一个都没暂停；提交之后马上崩溃，重启后全都暂停。
import type { Command, CommandOutcome, PlatformPause } from "@opendots/contracts";
import { afterEach, describe, expect, it, vi } from "vitest";
import { FauxInfoModel, Scenario, type TurnScript } from "../src/index.ts";
import { dotItems, hold, type Hold } from "./helpers/g5-agents-info2.ts";
import { pairedFetch, rootWs } from "./m4-rules-helpers.ts";

vi.setConfig({ testTimeout: 120_000 });

let s: Scenario | null = null;
const holds: Hold[] = [];
afterEach(async () => {
  for (const h of holds.splice(0)) h.release();
  await s?.close();
  s = null;
});

const MIN = 60_000;
const HOLD = "[hold]";
const Q_RUNNING = "问题甲：查一下 left-pad 最新的版本号";
const Q_QUEUED = "问题乙：查一下 center-pad 的作者";
const INSTRUCTION = "看一眼 CI 有没有挂";
const STOPPED_TEXT = "平台暂停了所有工作";

/** brief 里带 [hold] 的那一轮先交一份"做了一半"的汇报，然后一直不结束（等着被打断）；别的轮次交汇报就结束。 */
const script: TurnScript = async (sess, turn) => {
  if (turn.text.includes(HOLD)) {
    await sess.submitReport({ summary: "做了一半：先改了 README" });
    return;
  }
  await sess.submitReport({ summary: `做完了：${turn.text.slice(0, 12)}` });
  sess.endTurn("completed");
};

interface World {
  sc: Scenario;
  model: FauxInfoModel;
  /** 小点（派 Agent、起信息搜集、有定时任务）、小三：都没暂停；小二：你单独暂停的。 */
  a: string;
  b: string;
  c: string;
  /** 正在跑的 Agent（这一轮不结束）、排着的 Agent（名额满了）。 */
  running: string;
  queued: string;
  /** 正在跑的信息搜集（卡在模型请求上）、排着的信息搜集（同时只跑 1 个）。 */
  infoRunning: string;
  /** 信息搜集甲卡着的那次模型请求。 */
  infoHold: Hold;
  infoQueued: string;
  scheduleId: string;
}

/**
 * 暂停之前：三个 Dot，小二你单独暂停了；同时只跑 1 个 Agent、1 个信息搜集。小点派了两个 Agent：甲在跑（这一轮不结束），
 * 乙排着（concurrency）；起了两个信息搜集：甲卡在模型请求上，乙排着；还有一个你建的定时任务，09:30 到点（场景时钟 09:00 开始）。
 */
async function prepare(): Promise<World> {
  const model = new FauxInfoModel();
  s = await Scenario.create({
    http: true,
    script,
    info: { model },
    dots: [
      { name: "小点", charter: "帮你管项目" },
      { name: "小二", charter: "管文档" },
      { name: "小三", charter: "管测试" },
    ],
  });
  const sc = s;
  const [a, b, c] = [sc.dots["小点"]!, sc.dots["小二"]!, sc.dots["小三"]!];
  await sc.run("user", { type: "settings.update", payload: { patch: { maxConcurrentAgents: 1 } } });
  await sc.info.enable({ sources: [], settings: { maxConcurrent: 1 } });
  await sc.run("user", { type: "dot.pause", payload: { dotId: b, reason: "user" } });

  const spawn = async (title: string, held: boolean) =>
    (await sc.dotTool<{ agentId: string }>("agent_spawn", { title, brief: `${title}${held ? ` ${HOLD}` : ""}。完成后用 submit_report 汇报。`, workspaceId: rootWs(sc), preset: "read_only" }))
      .agentId;
  const running = await spawn("甲：改 README", true);
  await sc.until("甲在跑、交了一半的汇报", () => sc.get("agents", running).status === "running" && sc.get("agentTurns", sc.get("agents", running).currentTurnId!).report !== null);
  const queued = await spawn("乙：补测试", false);
  expect(sc.get("agents", queued)).toMatchObject({ status: "queued", queuedReason: "concurrency" });

  const sch = (await sc.run("user", {
    type: "schedule.create",
    payload: { dotId: a, title: "看 CI", instruction: INSTRUCTION, schedule: { kind: "daily", times: ["09:30"] }, timezone: "UTC" },
  })) as { scheduleId: string; nextRunAt: string };
  expect(sch.nextRunAt).toBe("2026-11-15T09:30:00.000Z");
  await sc.settle();

  // 信息搜集最后起：甲卡在模型请求上以后执行器里一直有个在跑的动作，settle 等不到停下，这之后到暂停之前只用 waitFor。
  const h = hold();
  holds.push(h);
  model.when("问题甲").script(h.step);
  model.when("问题乙").submit({ summary: "center-pad 的作者是某某（继续以后才跑的）" });
  const infoRunning = (await sc.info.start(Q_RUNNING)).infoTaskId;
  await h.reached;
  const q = await sc.info.start(Q_QUEUED);
  expect(q.status).toBe("queued");
  await sc.app.bus.idle();
  expect(sc.get("dots", a).status).toBe("idle");
  expect(sc.get("dots", c).status).toBe("idle");
  expect(sc.app.store.platformState("paused")).toBeNull();
  return { sc, model, a, b, c, running, queued, infoRunning, infoHold: h, infoQueued: q.infoTaskId, scheduleId: sch.scheduleId };
}

type Fetch = Awaited<ReturnType<typeof pairedFetch>>;

async function post<T>(f: Fetch, path: string): Promise<{ status: number; body: T }> {
  const res = await f("POST", path, {});
  return { status: res.status, body: (await res.json()) as T };
}

async function systemPaused(sc: Scenario): Promise<PlatformPause | null> {
  const f = await pairedFetch(sc);
  const res = await f("GET", "/system");
  expect(res.status).toBe(200);
  return ((await res.json()) as { paused: PlatformPause | null }).paused;
}

const REJECTED = (cmd: Command): CommandOutcome => ({ status: "rejected", commandId: cmd.commandId, code: "internal", message: "模拟崩溃", duplicate: false });

/**
 * 模拟崩溃（照 helpers/g5-agents-info2.ts 的 crashRestart）：从这一刻起旧服务的提交一律写不进库，执行器也不再把动作记为结束，
 * 不走正常退出地关掉，对同一个数据目录重新启动。重启后照样起 HTTP（端口 0），Codex 的脚本接着用。
 */
async function crash(sc: Scenario): Promise<Scenario> {
  sc.app.bus.submit = async (cmd: Command) => REJECTED(cmd);
  blockEffectBookkeeping(sc);
  const release = () => {
    for (const h of holds) h.release();
  };
  const ex = sc.app.executor;
  const stopEx = ex.stop.bind(ex);
  ex.stop = (opts?: { abort?: boolean }) => {
    const p = stopEx(opts);
    release();
    return p;
  };
  return sc.restart({ crash: true, script, app: { port: 0 } });
}

function blockEffectBookkeeping(sc: Scenario): void {
  const effects = (sc.app.executor as unknown as { deps: { effects: { finish: (...a: unknown[]) => void; requeue: (...a: unknown[]) => void } } }).deps.effects;
  effects.finish = () => {};
  effects.requeue = () => {};
}

/** 这条命令写下的事件（按顺序）；id 是快照事件里那个对象的编号。 */
function eventsOf(sc: Scenario, commandId: string): { sequence: number; type: string; id: string }[] {
  const rows = sc.app.db.raw.prepare("SELECT sequence, event_type, payload_json FROM events WHERE command_id = ? ORDER BY sequence").all(commandId) as Record<string, unknown>[];
  return rows.map((r) => ({ sequence: Number(r.sequence), type: String(r.event_type), id: String((JSON.parse(String(r.payload_json)) as { id?: string }).id ?? "") }));
}

/** 投给这个 Dot 的、写着"你中断了"或者"你对 Agent 做了什么"的东西，投递表里的和 Dot 模型请求里出现过的都算。 */
function interruptNotes(sc: Scenario, dotId: string): string[] {
  const stored = sc.find("deliveries", { dotId }).filter((x) => x.kind === "user_agent_action" || x.text.includes("你中断了"));
  const seen = dotItems(sc, dotId).filter((i) => i.kind === "user_agent_action" || i.text.includes("你中断了"));
  return [...stored.map((x) => x.text), ...seen.map((i) => i.text)];
}

function infoFailed(sc: Scenario, dotId: string, infoTaskId: string) {
  return sc.find("deliveries", { dotId, kind: "info_failed" }).filter((x) => x.attrs.info === infoTaskId);
}

describe("场景 161：全局暂停", () => {
  it("暂停（HTTP）一条命令一次提交，Dot、Agent、信息搜集全停；暂停中到点的定时任务排队；暂停中重启照旧暂停；继续只恢复 platform 的", async () => {
    const w = await prepare();
    let sc = w.sc;
    const { a, b, c } = w;
    const turnId = sc.get("agents", w.running).currentTurnId!;
    const threadId = sc.get("agents", w.running).nativeThreadId;
    expect(threadId).toBeTruthy();
    const notesBefore = sc.find("notifications", {}).length;
    const turnsBefore = sc.find("dotTurns", { dotId: a }).length;

    // ---- 暂停：网页上点"暂停所有工作" ----
    const f = await pairedFetch(sc);
    const r = await post<{ commandId: string; result: { paused: PlatformPause; pausedDotIds: string[]; interruptedAgentIds: string[]; stoppedInfoTaskIds: string[] } }>(
      f,
      "/platform/pause",
    );
    expect(r.status).toBe(200);
    const paused = r.body.result.paused;
    expect(paused).toMatchObject({ by: "web" });
    expect(paused.since.startsWith("2026-11-15T09:00:")).toBe(true);
    expect([...r.body.result.pausedDotIds].sort()).toEqual([a, c].sort());
    expect(r.body.result.interruptedAgentIds).toEqual([w.running]);
    expect(r.body.result.stoppedInfoTaskIds).toEqual([w.infoRunning]);

    // 一条命令一次提交：标记打头，两个 Dot 的暂停、甲的打断、信息搜集的停止都在这条命令下，事件连着（中间没有别的命令插进来）。
    const evs = eventsOf(sc, r.body.commandId);
    expect(evs[0]!.type).toBe("platform.paused");
    expect(evs.at(-1)!.sequence - evs[0]!.sequence + 1).toBe(evs.length);
    expect(evs.filter((e) => e.type === "dot.updated").map((e) => e.id).sort()).toEqual([a, c].sort());
    // 甲记下要打断；乙的排队原因换成 platform_paused 也在这一次提交里（这条命令之后的调度，同一个决策函数）。
    expect(evs.filter((e) => e.type === "agent.updated").map((e) => e.id)).toEqual([w.running, w.queued]);
    expect(evs.filter((e) => e.type === "info_task.updated").map((e) => e.id)).toEqual([w.infoRunning]);
    // 没有逐个 Dot 的通知，也不往哪个 Dot 投"它暂停了"。
    expect(evs.filter((e) => e.type === "notification.updated" || e.type === "delivery.updated")).toEqual([]);

    // 执行器停下信息搜集甲（abort）；卡着的那次模型请求停下之后才回来（假模型不理 abort），运行器交回"已停止"：
    // 这之后执行器里没有一直在跑的动作，才能 settle。
    w.infoHold.release("（停下之后才回来的回答）");
    await sc.waitFor("信息搜集甲停下", () => sc.info.task(w.infoRunning).status === "stopped");
    await sc.settle();
    expect(sc.app.store.platformState("paused")).toEqual(paused);
    expect(await systemPaused(sc)).toEqual(paused);
    for (const id of [a, c]) expect(sc.get("dots", id), id).toMatchObject({ status: "paused", pauseReason: "platform" });
    expect(sc.get("dots", b)).toMatchObject({ status: "paused", pauseReason: "user" });
    expect(sc.find("notifications", {})).toHaveLength(notesBefore);

    // 甲：这一轮被打断（平台发的打断），会话留着（同一个线程、进程还在），汇报照常投给小点，排在那儿等继续；没有"你中断了"。
    const sess = sc.codex.session(w.running)!;
    expect(sess.interrupts).toEqual([turnId]);
    expect(sc.get("agentTurns", turnId)).toMatchObject({ status: "interrupted", endKind: "interrupt" });
    expect(sc.get("agents", w.running)).toMatchObject({ status: "completed", sessionLoaded: true, nativeThreadId: threadId });
    const report = sc.find("deliveries", { dotId: a, kind: "agent_report" }).filter((x) => x.attrs.agent === w.running);
    expect(report).toHaveLength(1);
    expect(report[0]).toMatchObject({ status: "pending" });
    expect(report[0]!.text).toContain("做了一半");
    expect(interruptNotes(sc, a)).toEqual([]);

    // 乙：名额空出来了也不启动，排队原因换成 platform_paused。
    expect(sc.get("agents", w.queued)).toMatchObject({ status: "queued", queuedReason: "platform_paused" });
    expect(sc.codex.session(w.queued)).toBeNull();

    // 信息搜集：甲停下（原因 platform），Dot 收到的"被停下"排着；乙不启动，一次模型请求也没有。
    expect(sc.info.task(w.infoRunning)).toMatchObject({ status: "stopped", stopRequestedBy: "platform" });
    const failed = infoFailed(sc, a, w.infoRunning);
    expect(failed).toHaveLength(1);
    expect(failed[0]).toMatchObject({ status: "pending", attrs: expect.objectContaining({ reason: "stopped" }) });
    expect(failed[0]!.text).toContain(STOPPED_TEXT);
    expect(sc.info.task(w.infoQueued).status).toBe("queued");
    expect(w.model.requestsOf(w.infoQueued)).toHaveLength(0);

    // ---- 暂停期间到点的定时任务：照常投递，Dot 暂停着，消息排着，不唤醒 ----
    await sc.advanceBy(31 * MIN);
    const due = sc.find("deliveries", { dotId: a, kind: "scheduled_task" });
    expect(due).toHaveLength(1);
    expect(due[0]).toMatchObject({ status: "pending", text: INSTRUCTION, source: "user" });
    expect(sc.get("scheduledTasks", w.scheduleId)).toMatchObject({ firedCount: 1 });
    expect(sc.find("dotTurns", { dotId: a })).toHaveLength(turnsBefore);
    expect(sc.get("agents", w.queued)).toMatchObject({ status: "queued", queuedReason: "platform_paused" });
    expect(sc.info.task(w.infoQueued).status).toBe("queued");

    // ---- 暂停中重启：照旧暂停 ----
    s = await sc.restart({ script, app: { port: 0 } });
    sc = s;
    await sc.settle();
    expect(sc.app.store.platformState("paused")).toEqual(paused);
    expect(await systemPaused(sc)).toEqual(paused);
    for (const id of [a, c]) expect(sc.get("dots", id), id).toMatchObject({ status: "paused", pauseReason: "platform" });
    expect(sc.get("dots", b)).toMatchObject({ status: "paused", pauseReason: "user" });
    expect(sc.get("agents", w.queued)).toMatchObject({ status: "queued", queuedReason: "platform_paused" });
    expect(sc.codex.sessions).toHaveLength(0);
    expect(sc.info.task(w.infoQueued).status).toBe("queued");
    expect(sc.info.task(w.infoRunning).status).toBe("stopped");
    expect(sc.find("deliveries", { dotId: a, kind: "scheduled_task" })[0]!.status).toBe("pending");
    expect(sc.find("dotTurns", { dotId: a })).toHaveLength(turnsBefore);
    // 又推了一段时间：还是一个都没动。
    await sc.advanceBy(5 * MIN);
    expect(sc.get("agents", w.queued).status).toBe("queued");
    expect(sc.find("dotTurns", { dotId: a })).toHaveLength(turnsBefore);

    // ---- 继续：只恢复 platform 的 ----
    const f2 = await pairedFetch(sc);
    const back = await post<{ result: { resumedDotIds: string[] } }>(f2, "/platform/resume");
    expect(back.status).toBe(200);
    expect([...back.body.result.resumedDotIds].sort()).toEqual([a, c].sort());
    await sc.until("乙跑完、信息搜集乙跑完、小点处理完", () => sc.get("agents", w.queued).status === "completed" && sc.info.task(w.infoQueued).status === "completed");
    expect(sc.app.store.platformState("paused")).toBeNull();
    expect(await systemPaused(sc)).toBeNull();
    for (const id of [a, c]) expect(sc.get("dots", id), id).toMatchObject({ status: "idle", pauseReason: null });
    // 你单独暂停的小二不动。
    expect(sc.get("dots", b)).toMatchObject({ status: "paused", pauseReason: "user" });
    // 被打断的甲不自动续跑：新的服务里没有它的会话。停下的信息搜集甲不重跑。
    expect(sc.codex.session(w.running)).toBeNull();
    expect(sc.codex.sessions.map((x) => x.input.agentId)).toEqual([w.queued]);
    expect(sc.info.task(w.infoRunning).status).toBe("stopped");
    // 小点醒来看到了排着的东西：定时任务、甲的汇报、信息搜集甲"被停下"；还是没有"你中断了"。
    expect(sc.find("dotTurns", { dotId: a }).length).toBeGreaterThan(turnsBefore);
    for (const x of [...sc.find("deliveries", { dotId: a, kind: "scheduled_task" }), ...report, ...failed]) {
      expect(sc.get("deliveries", x.id).status, x.kind).toBe("delivered");
    }
    const items = dotItems(sc, a);
    expect(items.some((i) => i.kind === "scheduled_task" && i.text.includes(INSTRUCTION))).toBe(true);
    expect(items.some((i) => i.kind === "info_failed" && i.attrs.info === w.infoRunning && i.text.includes(STOPPED_TEXT))).toBe(true);
    expect(items.some((i) => i.kind === "agent_report" && i.attrs.agent === w.running)).toBe(true);
    expect(interruptNotes(sc, a)).toEqual([]);
  });

  it("暂停的提交之前崩溃（事件写到一半）：库里什么都没留下，重启后一个都没暂停，排着的照常启动", async () => {
    const w = await prepare();
    const sc0 = w.sc;
    const { a, b, c } = w;
    // 写第二个 Dot 的暂停事件时进程没了：这时标记和第一个 Dot 的事件已经在这次事务里写下，但还没提交。
    const db = sc0.app.db;
    const realGet = db.get.bind(db);
    let flagWritten = false;
    let dotWrites = 0;
    let pauseCommand: string | undefined;
    // Read the actual journal row inside the uncommitted transaction. SQL
    // binding positions change when allocation of the stream version changes.
    db.get = ((sql: string, ...params: Parameters<typeof db.get>[1][]) => {
      const row = realGet(sql, ...params);
      if (sql.startsWith("INSERT INTO events") && typeof row?.sequence === "number") {
        const event = realGet<{ event_type: string; command_id: string }>(
          "SELECT event_type, command_id FROM events WHERE sequence = ?", row.sequence)!;
        if (event.event_type === "platform.paused") {
          flagWritten = true;
          pauseCommand = event.command_id;
        }
        if (event.event_type === "dot.updated" && flagWritten && event.command_id === pauseCommand && ++dotWrites === 2)
          throw new Error("模拟崩溃：暂停写到一半");
      }
      return row;
    }) as typeof db.get;
    const f = await pairedFetch(sc0);
    const r = await f("POST", "/platform/pause", {});
    expect(r.status).toBe(500);
    expect(flagWritten).toBe(true);
    expect(dotWrites).toBe(2);
    // 这次事务整个没了：旧服务的库里也一个都没暂停。
    expect(sc0.app.store.platformState("paused")).toBeNull();
    expect(sc0.events("platform.paused")).toEqual([]);
    for (const id of [a, c]) expect(sc0.get("dots", id).status, id).toBe("idle");

    s = await crash(sc0);
    const sc = s;
    await sc.settle();
    // 重启后：没有标记，没有一个 Dot 因 platform 暂停，你单独暂停的照旧。
    expect(sc.app.store.platformState("paused")).toBeNull();
    expect(await systemPaused(sc)).toBeNull();
    expect(sc.events("platform.paused")).toEqual([]);
    expect(sc.find("dots", { pauseReason: "platform" })).toEqual([]);
    for (const id of [a, c]) expect(sc.get("dots", id).status, id).not.toBe("paused");
    expect(sc.get("dots", b)).toMatchObject({ status: "paused", pauseReason: "user" });
    // 甲是被重启中断的（不是暂停的打断），信息搜集甲也是（不是"平台暂停了所有工作"）。
    expect(sc.get("agents", w.running).interruptRequested).toBe(false);
    expect(sc.info.task(w.infoRunning)).toMatchObject({ status: "interrupted", stopRequestedBy: null });
    expect(infoFailed(sc, a, w.infoRunning).some((x) => x.text.includes(STOPPED_TEXT))).toBe(false);
    // 排着的照常启动：名额空出来，乙跑完；信息搜集乙也跑完。
    await sc.until("乙跑完、信息搜集乙跑完", () => sc.get("agents", w.queued).status === "completed" && sc.info.task(w.infoQueued).status === "completed");
    expect(sc.find("agents", { queuedReason: "platform_paused" })).toEqual([]);
  });

  it("暂停的提交之后马上崩溃：重启后全都暂停（标记、Dot、乙排着、信息搜集按平台暂停停下），继续以后照常", async () => {
    const w = await prepare();
    const sc0 = w.sc;
    const { a, b, c } = w;
    // 暂停这条命令提交完，之后的一切（Agent 这一轮结束、信息搜集交回结果、动作记为结束）都写不进库。
    const bus = sc0.app.bus;
    const real = bus.submit.bind(bus);
    let committed = false;
    bus.submit = async (cmd: Command) => {
      if (committed) return REJECTED(cmd);
      const out = await real(cmd);
      if (cmd.body.type === "platform.pause") {
        committed = true;
        blockEffectBookkeeping(sc0);
      }
      return out;
    };
    const f = await pairedFetch(sc0);
    const r = await f("POST", "/platform/pause", {});
    expect(r.status).toBe(200);
    const paused = sc0.app.store.platformState("paused");
    expect(paused).toMatchObject({ by: "web" });

    s = await crash(sc0);
    const sc = s;
    await sc.settle();
    expect(sc.app.store.platformState("paused")).toEqual(paused);
    expect(await systemPaused(sc)).toEqual(paused);
    for (const id of [a, c]) expect(sc.get("dots", id), id).toMatchObject({ status: "paused", pauseReason: "platform" });
    expect(sc.get("dots", b)).toMatchObject({ status: "paused", pauseReason: "user" });
    // 甲在重启时停下（暂停那一刻已经要求打断，重启对账收掉这一轮），不自动续跑；名额空了，乙也不启动。
    expect(["queued", "starting", "running", "waiting", "finishing"]).not.toContain(sc.get("agents", w.running).status);
    expect(sc.get("agents", w.queued)).toMatchObject({ status: "queued", queuedReason: "platform_paused" });
    expect(sc.codex.sessions).toHaveLength(0);
    // 信息搜集甲：暂停时要求停下、还没停下就崩溃了，重启对账按停止处理，原因写平台暂停；重启摘要里写着。乙排着。
    expect(sc.info.task(w.infoRunning)).toMatchObject({ status: "stopped", stopRequestedBy: "platform" });
    const failed = infoFailed(sc, a, w.infoRunning);
    expect(failed).toHaveLength(1);
    expect(failed[0]).toMatchObject({ status: "pending" });
    expect(failed[0]!.text).toContain(STOPPED_TEXT);
    const summary = sc.find("notifications", { kind: "restart_summary" });
    expect(summary).toHaveLength(1);
    expect(summary[0]!.body).toContain(`「${Q_RUNNING}」（${w.infoRunning}，小点，联网）：暂停所有工作时停下的`);
    expect(sc.info.task(w.infoQueued).status).toBe("queued");
    expect(w.model.requestsOf(w.infoQueued)).toHaveLength(0);
    expect(sc.find("dotTurns", { dotId: a }).filter((t) => t.startedAt > paused!.since)).toEqual([]);

    // 继续以后照常：小点、小三醒来，乙和信息搜集乙启动；小二不动。
    const f2 = await pairedFetch(sc);
    expect((await f2("POST", "/platform/resume", {})).status).toBe(200);
    await sc.until("乙跑完、信息搜集乙跑完", () => sc.get("agents", w.queued).status === "completed" && sc.info.task(w.infoQueued).status === "completed");
    for (const id of [a, c]) expect(sc.get("dots", id).status, id).toBe("idle");
    expect(sc.get("dots", b)).toMatchObject({ status: "paused", pauseReason: "user" });
    expect(sc.get("deliveries", failed[0]!.id).status).toBe("delivered");
  });
});
