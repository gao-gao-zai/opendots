// SPDX-License-Identifier: GPL-3.0-or-later
// 场景 15（9.4）：中途崩溃重启，按重启测试的表逐种状态核对（D-151、5.8）。第一部分：running、waiting、starting 的 Agent。
// queued、idle、completed、Dot 自己和正常关闭在 s15-restart-queued.test.ts；收尾、受限、额度续跑、停止的在 s15-restart-finishing.test.ts。
// 表驱动："Agent 的每种状态 × 每种请求 × 每种待执行动作"。每一行在第一个服务里把 Agent 推到某个状态，
// 然后模拟崩溃（不走正常退出、子进程不结束、旧服务什么都写不进数据库），对同一个数据库重新启动，
// 核对对账结果：中断的 Agent、过期或转换的请求、取消的绑定进程动作、重新排队的可重放动作、残留进程的清理、
// 给 Dot 的重启通知和给你的重启摘要。
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, expect, test } from "vitest";
import { isProcessBound, type Command, type CommandOutcome, type EffectType } from "@opendots/contracts";
import { Scenario, allText, git, type FakeAgentSession, type TurnScript } from "../src/index.ts";

let s: Scenario | null = null;
afterEach(async () => {
  await s?.close();
  s = null;
});

const MIN = 60_000;
const RESTART_REASON = "OpenDots 重启了，这个请求已无法回复";

// ---------- 小工具 ----------

const REJECTED = (cmd: Command, message: string): CommandOutcome => ({ status: "rejected", commandId: cmd.commandId, code: "internal", message, duplicate: false });

/** 等到某个状态出现：每发布一个事件检查一次条件（不轮询、不 sleep）。用在 settle 等不到的地方（有动作故意卡着）。 */
function waitFor(sc: Scenario, cond: () => boolean): Promise<void> {
  if (cond()) return Promise.resolve();
  return new Promise((resolve) => {
    const off = sc.app.bus.subscribe(() => {
      if (!cond()) return;
      off();
      resolve();
    });
  });
}

/** 一个卡住的调用：进去时通知 reached，一直不返回，直到 release（以"模拟崩溃"出错）。 */
interface Hang {
  reached: Promise<void>;
  enter<T>(): Promise<T>;
  release(): void;
}
function hang(): Hang {
  let onReached!: () => void;
  const reached = new Promise<void>((r) => (onReached = r));
  const waiting: ((e: Error) => void)[] = [];
  return {
    reached,
    enter: <T,>() => {
      onReached();
      return new Promise<T>((_, rej) => waiting.push(rej));
    },
    release: () => {
      for (const r of waiting.splice(0)) r(new Error("模拟崩溃"));
    },
  };
}

interface CrashOptions {
  /** 卡住的调用：旧服务停下的时候放开（以出错结束），免得关闭时一直等它。 */
  releases?: (() => void)[];
  /**
   * false：崩溃时不中止正在跑的动作（真实的崩溃里，动作自己来不及收拾它开的进程，比如正在跑的项目检查）。
   * 默认 true：照 Scenario.restart 的写法中止它们。
   */
  abortEffects?: boolean;
  script?: TurnScript;
}

/** 模拟崩溃：从这一刻起旧服务的提交一律写不进数据库，再不走正常退出地关掉、对同一个数据目录重新启动（5.8）。 */
async function crashRestart(sc: Scenario, o: CrashOptions = {}): Promise<Scenario> {
  const releaseAll = () => {
    for (const r of o.releases ?? []) r();
  };
  sc.app.bus.submit = async (cmd: Command) => REJECTED(cmd, "模拟崩溃");
  const ex = sc.app.executor;
  if (o.abortEffects === false) {
    const priv = ex as unknown as { started: boolean; clearWake(): void };
    ex.stop = async () => {
      priv.started = false;
      priv.clearWake();
    };
  } else {
    const stopEx = ex.stop.bind(ex);
    ex.stop = (opts?: { abort?: boolean }) => {
      const p = stopEx(opts);
      releaseAll();
      return p;
    };
  }
  const dots = sc.app.dots;
  const stopDots = dots.stop.bind(dots);
  dots.stop = () => {
    const p = stopDots();
    releaseAll();
    return p;
  };
  return sc.restart({ crash: true, ...(o.script ? { script: o.script } : {}) });
}

/** 进程还活着（僵尸进程算已经结束）。 */
function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === "EPERM";
  }
  const stat = `/proc/${pid}/stat`;
  if (!existsSync(stat)) return false;
  try {
    return !/^\d+ \(.*\) Z /.test(readFileSync(stat, "utf8"));
  } catch {
    return false;
  }
}

interface EffectRow {
  effect_id: string;
  effect_type: EffectType;
  queue_key: string;
  status: string;
}
function openEffects(sc: Scenario): EffectRow[] {
  return sc.app.db.raw.prepare("SELECT effect_id, effect_type, queue_key, status FROM effects WHERE status IN ('pending', 'running')").all() as unknown as EffectRow[];
}
function effectRow(sc: Scenario, id: string): EffectRow {
  return sc.app.db.raw.prepare("SELECT effect_id, effect_type, queue_key, status FROM effects WHERE effect_id = ?").get(id) as unknown as EffectRow;
}
function effectsOf(sc: Scenario, agentId: string, type: EffectType): EffectRow[] {
  return (sc.app.db.raw.prepare("SELECT effect_id, effect_type, queue_key, status FROM effects WHERE queue_key = ? AND effect_type = ? ORDER BY created_at, rowid").all(`agent:${agentId}`, type) as unknown as EffectRow[]);
}

function rootWs(sc: Scenario): string {
  return sc.find("workspaces", { kind: "project_root" })[0]!.id;
}

async function worktree(sc: Scenario, shortName: string): Promise<string> {
  const r = (await sc.run("dot", { type: "workspace.request", payload: { dotId: sc.dotId, projectId: sc.projectId, kind: "worktree", shortName } })) as { workspaceId: string };
  await sc.until("worktree 建好", () => sc.get("workspaces", r.workspaceId).status === "ready");
  return r.workspaceId;
}

interface SpawnOpts {
  tag: string;
  workspaceId?: string;
  preset?: "read_only" | "workspace_write" | "full_access";
  network?: boolean;
  changeScope?: string[];
}
/** 和 Dot 的 agent_spawn 提交同样的命令。简报里带 #标签，FakeCodex 的脚本按它决定这个 Agent 怎么做。 */
async function spawn(sc: Scenario, o: SpawnOpts): Promise<string> {
  const r = (await sc.run("dot", {
    type: "agent.spawn",
    payload: {
      dotId: sc.dotId,
      workspaceId: o.workspaceId ?? rootWs(sc),
      title: `Agent ${o.tag}`,
      brief: `任务 #${o.tag}：照做，完成后用 submit_report 汇报。`,
      preset: o.preset ?? "read_only",
      network: o.network ?? false,
      changeScope: o.changeScope ?? null,
    },
  })) as { agentId: string };
  return r.agentId;
}

async function setMaxAgents(sc: Scenario, n: number): Promise<void> {
  await sc.run("user", { type: "settings.update", payload: { patch: { maxConcurrentAgents: n } } });
}

/** 这次重启给 Dot 的那条通知（5.8 第 6 步）。 */
function restartNotice(sc: Scenario) {
  return sc.deliveries({ kind: "platform_notice" }).filter((d) => d.attrs.restart !== undefined);
}

function sendFromDot(sc: Scenario, agentId: string, text: string, mode: "queue" | "steer" | "interrupt_then_send" = "queue") {
  return sc.run("dot", { type: "agent.message.send", payload: { agentId, text, mode, from: "dot" } });
}

/** 这个 Agent 最近一轮 OpenDots 做的检查点提交（6.2），看提交信息和改了哪些文件。 */
function checkpointLog(path: string): string {
  return git(path, "log", "-n", "5", "--format=%B%n--files--", "--name-only");
}

// ---------- 表 ----------

type Phase = "before" | "after";
type Ctx = Record<string, unknown> & { releases?: (() => void)[]; abortEffects?: boolean };

interface Row {
  name: string;
  /** 这个 Agent 在 Codex 里怎么做：按 #标签区分；phase 区分崩溃前、重启后。 */
  script?: (sess: FakeAgentSession, turn: { turnId: string; text: string; index: number }, tag: string, phase: Phase) => Promise<void> | void;
  setup(sc: Scenario): Promise<Ctx>;
  check(s2: Scenario, ctx: Ctx): Promise<void>;
}

const ROWS: Row[] = [
  {
    name: "running（有一轮在跑、命令没跑完）：这一轮和 Agent 改为 interrupted，检查点提交保住改动，通知 Dot；排队（并发满）的照常按名额启动",
    script(sess, _turn, tag, phase) {
      if (phase !== "before") return;
      if (tag === "wip") {
        writeFileSync(join(sess.input.cwd, "wip.txt"), "改到一半\n");
        sess.command("npm test", "in_progress");
        sess.message("改到一半了");
      }
      if (tag === "next") sess.message("开始看了");
    },
    async setup(sc) {
      await setMaxAgents(sc, 1);
      const ws = await worktree(sc, "wip");
      const a = await spawn(sc, { tag: "wip", workspaceId: ws, preset: "workspace_write" });
      await sc.until("A 在跑、命令没跑完", () => sc.get("agents", a).status === "running" && sc.find("items", { agentId: a, type: "command", status: "in_progress" }).length === 1);
      const b = await spawn(sc, { tag: "next" });
      await sc.until("B 排队", () => sc.get("agents", b).queuedReason === "concurrency");
      const thread = sc.get("agents", a).nativeThreadId;
      return { a, b, ws, turnId: sc.get("agents", a).currentTurnId, thread };
    },
    async check(s2, c) {
      const a = s2.get("agents", c.a as string);
      expect(a.status).toBe("interrupted");
      expect(a.sessionLoaded).toBe(false);
      expect(a.nativeThreadId).toBe(c.thread);
      expect(s2.get("agentTurns", c.turnId as string).status).toBe("interrupted");
      // 平台做一次检查点提交（OpenDots-Stop），保住已有的改动（5.8 第 3 步、6.2）。
      const log = checkpointLog(s2.get("workspaces", c.ws as string).path);
      expect(log).toContain(`OpenDots-Stop: ${String(c.turnId)}`);
      expect(log).toContain("wip.txt");
      // 通知 Dot：列出被中断的 Agent；平台不自动续跑（D-126）。
      const notice = restartNotice(s2);
      expect(notice).toHaveLength(1);
      expect(notice[0]!.source).toBe("platform");
      expect(notice[0]!.text).toContain(c.a as string);
      expect(notice[0]!.text).toContain("被中断");
      expect(s2.codex.session(c.a as string)).toBeNull();
      // queued 的保持不变，按名额照常启动：A 不再占名额，B 启动，发出任务简报。
      const b = await s2.codex.waitSession(c.b as string);
      await s2.settle();
      expect(b.turns[0]!.text).toContain("#next");
      expect(s2.get("agents", c.b as string).status).toBe("running");
      // 以后用 agent_send 发消息就能恢复会话：thread/resume 用原来的线程（4.9）。
      await s2.run("dot", { type: "agent.stop", payload: { agentId: c.b as string, by: "dot" } });
      await sendFromDot(s2, c.a as string, "接着改完");
      const resumed = await s2.codex.waitSession(c.a as string);
      await s2.settle();
      expect(resumed.input.resume?.nativeThreadId).toBe(c.thread);
      expect(resumed.turns.at(-1)!.text).toContain("接着改完");
    },
  },
  {
    name: "starting（进程已开、任务简报还没发出去）：退回 queued 重新启动，不算中断；agent.start 取消，残留进程清理",
    async setup(sc) {
      const h = hang();
      const open = sc.codex.openSession.bind(sc.codex);
      sc.codex.openSession = async (input) => {
        const sess = (await open(input)) as FakeAgentSession;
        sess.startTurn = () => h.enter();
        return sess;
      };
      const a = await spawn(sc, { tag: "slow" });
      await h.reached;
      await waitFor(sc, () => sc.get("agents", a).nativeThreadId !== null);
      const cur = sc.get("agents", a);
      expect(cur.status).toBe("starting");
      expect(cur.briefSent).toBe(false);
      const start = effectsOf(sc, a, "agent.start");
      expect(start.map((e) => e.status)).toEqual(["running"]);
      return { a, gen: cur.generation, turnId: cur.currentTurnId, start: start[0]!.effect_id, releases: [h.release] };
    },
    async check(s2, c) {
      expect(effectRow(s2, c.start as string).status).toBe("cancelled");
      expect(s2.get("agentTurns", c.turnId as string).status).toBe("interrupted");
      // 按名额重新启动：新开一代进程，重新发任务简报（D-151 第 2 点）。
      const sess = await s2.codex.waitSession(c.a as string);
      await s2.settle();
      expect(sess.input.generation).toBe((c.gen as number) + 1);
      expect(sess.turns[0]!.text).toContain("#slow");
      const a = s2.get("agents", c.a as string);
      expect(a.status).toBe("running");
      expect(a.briefSent).toBe(true);
      // 它从没开始过，不算"被中断"。
      for (const n of restartNotice(s2)) expect(n.text).not.toContain(c.a as string);
    },
  },
  {
    name: "waiting（审批和提问在等）：审批过期且无法回复，有完整问题文本的提问转为用新消息回答，没有的过期",
    script(sess, _turn, tag, phase) {
      if (tag !== "ask") return;
      if (phase === "before") {
        sess.request({ kind: "agent_approval", title: "运行命令", body: "rm -rf dist" });
        sess.request({ kind: "agent_question", body: "数据库用 PostgreSQL 还是 SQLite？", isBlocking: true });
        sess.request({ kind: "agent_question", body: "（只有一半的问题）", hasFullText: false });
        return;
      }
      sess.message("收到答案，继续。");
    },
    async setup(sc) {
      const a = await spawn(sc, { tag: "ask" });
      await sc.until("审批和两个提问都在等", () => sc.get("agents", a).status === "waiting" && sc.find("requests", { agentId: a, status: "pending" }).length === 3);
      const reqs = sc.find("requests", { agentId: a });
      const approval = reqs.find((r) => r.kind === "agent_approval")!.id;
      const full = reqs.find((r) => r.kind === "agent_question" && r.hasFullText)!.id;
      const partial = reqs.find((r) => r.kind === "agent_question" && !r.hasFullText)!.id;
      return { a, approval, full, partial, thread: sc.get("agents", a).nativeThreadId, turnId: sc.get("agents", a).currentTurnId };
    },
    async check(s2, c) {
      expect(s2.get("agents", c.a as string).status).toBe("interrupted");
      expect(s2.get("agentTurns", c.turnId as string).status).toBe("interrupted");
      const approval = s2.get("requests", c.approval as string);
      expect(approval).toMatchObject({ status: "expired", responseCapability: "not_resumable", notResumableReason: RESTART_REASON });
      expect(s2.get("requests", c.full as string)).toMatchObject({ status: "pending", responseCapability: "message" });
      expect(s2.get("requests", c.partial as string)).toMatchObject({ status: "expired", responseCapability: "not_resumable" });
      expect(restartNotice(s2)[0]!.text).toContain(c.a as string);
      // 过期的审批不能再回复，也不会再提醒你。
      const late = await s2.try("user", { type: "request.respond", payload: { requestId: c.approval as string, by: "user", optionId: "accept", text: null } });
      expect(late.status).toBe("rejected");
      await s2.advance(16 * MIN);
      expect(s2.find("notifications", { kind: "approval_waiting" })).toHaveLength(0);
      // 用新消息回答：先恢复会话，答案作为新一轮的消息送到（4.9、D-155）。
      await s2.run("dot", { type: "request.respond", payload: { requestId: c.full as string, by: "dot", optionId: null, text: "用 PostgreSQL" } });
      const sess = await s2.codex.waitSession(c.a as string);
      await s2.settle();
      expect(sess.input.resume?.nativeThreadId).toBe(c.thread);
      expect(sess.turns[0]!.text).toContain("数据库用 PostgreSQL 还是 SQLite？");
      expect(sess.turns[0]!.text).toContain("用 PostgreSQL");
      expect(s2.get("requests", c.full as string).status).toBe("resolved");
    },
  },
  {
    name: "waiting（审批、提问都已回答，agent.respond 一个在跑一个在排队）：两个动作都取消；审批过期，提问保持已回答，下次开新一轮时附上",
    script(sess, _turn, tag, phase) {
      if (tag !== "answered" || phase !== "before") return;
      sess.request({ kind: "agent_approval", title: "运行命令", body: "pnpm install" });
      sess.request({ kind: "agent_question", body: "要兼容 Node 20 吗？", isBlocking: true });
    },
    async setup(sc) {
      const a = await spawn(sc, { tag: "answered" });
      await sc.until("两个请求都在等", () => sc.find("requests", { agentId: a, status: "pending" }).length === 2);
      const reqs = sc.find("requests", { agentId: a });
      const approval = reqs.find((r) => r.kind === "agent_approval")!.id;
      const question = reqs.find((r) => r.kind === "agent_question")!.id;
      // 回复送到 Agent 的那一步卡住（模拟崩溃时正在写给 Codex）。
      const h = hang();
      sc.codex.session(a)!.respond = () => h.enter();
      await sc.run("user", { type: "request.respond", payload: { requestId: approval, by: "user", optionId: "accept", text: null } });
      await h.reached;
      await sc.run("user", { type: "request.respond", payload: { requestId: question, by: "user", optionId: null, text: "不用，只要 Node 24" } });
      expect(sc.get("requests", approval).status).toBe("answered");
      expect(sc.get("requests", question).status).toBe("answered");
      expect(effectsOf(sc, a, "agent.respond").map((e) => e.status)).toEqual(["running", "pending"]);
      return { a, approval, question, releases: [h.release] };
    },
    async check(s2, c) {
      expect(effectsOf(s2, c.a as string, "agent.respond").map((e) => e.status)).toEqual(["cancelled", "cancelled"]);
      expect(s2.get("agents", c.a as string).status).toBe("interrupted");
      expect(s2.get("requests", c.approval as string)).toMatchObject({ status: "expired", responseCapability: "not_resumable" });
      expect(s2.get("requests", c.question as string)).toMatchObject({ status: "answered", responseCapability: "message" });
      // Dot 决定续跑：新一轮的消息前面附上那个答案（4.9、D-155）。
      await sendFromDot(s2, c.a as string, "继续");
      const sess = await s2.codex.waitSession(c.a as string);
      await s2.settle();
      const text = sess.turns[0]!.text;
      expect(text).toContain("要兼容 Node 20 吗？");
      expect(text).toContain("不用，只要 Node 24");
      expect(text).toContain("继续");
      expect(s2.get("requests", c.question as string).status).toBe("resolved");
    },
  },
  {
    name: "running（插话还在合并窗口里、待发列表里有排队的消息）：agent.steer 取消，消息不自动补发，逐条列给 Dot",
    script(sess, _turn, tag, phase) {
      if (tag === "busy" && phase === "before") sess.message("在干活");
    },
    async setup(sc) {
      const a = await spawn(sc, { tag: "busy" });
      await sc.until("在跑", () => sc.get("agents", a).status === "running");
      await sendFromDot(sc, a, "做完顺便更新 CHANGELOG", "queue");
      await sc.run("user", { type: "agent.message.send", payload: { agentId: a, text: "先别动 package.json", mode: "steer", from: "user" } });
      await sc.settle();
      // 合并窗口（300 毫秒）没过，插话还没发出去。
      expect(effectsOf(sc, a, "agent.steer").map((e) => e.status)).toEqual(["pending"]);
      expect(sc.codex.session(a)!.steers).toHaveLength(0);
      expect(sc.get("agents", a).outbox).toHaveLength(2);
      return { a, sess: sc.codex.session(a) };
    },
    async check(s2, c) {
      expect(effectsOf(s2, c.a as string, "agent.steer").map((e) => e.status)).toEqual(["cancelled"]);
      const a = s2.get("agents", c.a as string);
      expect(a.status).toBe("interrupted");
      expect(a.outbox).toEqual([]);
      const notice = restartNotice(s2)[0]!;
      expect(notice.text).toContain("没有送达");
      expect(notice.text).toContain("做完顺便更新 CHANGELOG");
      expect(notice.text).toContain("先别动 package.json");
      // 不自动补发（D-151 第 3 点）。
      await s2.advance(1000);
      expect((c.sess as FakeAgentSession).steers).toHaveLength(0);
      expect(s2.codex.session(c.a as string)).toBeNull();
    },
  },
  {
    name: "running（这一轮已经交过汇报、还没结束）：中断时把这一轮的汇报附在给 Dot 的重启通知里",
    script(sess, _turn, tag, phase) {
      if (tag === "rep" && phase === "before") return sess.submitReport({ summary: "查完了三个接口", openIssues: "分页还没做" }).then(() => {});
    },
    async setup(sc) {
      const a = await spawn(sc, { tag: "rep" });
      await sc.until("交了汇报、这一轮还在跑", () => sc.get("agents", a).status === "running" && sc.find("agentTurns", { agentId: a })[0]?.report !== null);
      return { a, turnId: sc.get("agents", a).currentTurnId };
    },
    async check(s2, c) {
      expect(s2.get("agents", c.a as string).status).toBe("interrupted");
      const turn = s2.get("agentTurns", c.turnId as string);
      expect(turn.status).toBe("interrupted");
      expect(turn.report?.summary).toBe("查完了三个接口");
      const notice = restartNotice(s2)[0]!.text;
      expect(notice).toContain(c.a as string);
      expect(notice).toContain("这一轮交过汇报");
      expect(notice).toContain("查完了三个接口");
      expect(notice).toContain("分页还没做");
    },
  },
  {
    name: "running（刚给交完汇报的 Agent 发了消息，agent.send 在跑）：agent.send 取消，Agent 改为 interrupted；消息列为没有送达，不自动补发",
    script(sess, turn, tag, phase) {
      if (tag === "send" && phase === "before" && turn.index === 0) return sess.submitReport({ summary: "第一轮做完了" }).then(() => sess.endTurn("completed"));
      if (tag === "send" && phase === "after") sess.message("收到");
    },
    async setup(sc) {
      const a = await spawn(sc, { tag: "send" });
      await sc.until("completed，进程还在", () => sc.get("agents", a).status === "completed" && sc.get("agents", a).sessionLoaded);
      const h = hang();
      sc.codex.session(a)!.startTurn = () => h.enter();
      await sendFromDot(sc, a, "把日志级别调成 debug");
      await h.reached;
      const cur = sc.get("agents", a);
      expect(cur.status).toBe("running");
      expect(effectsOf(sc, a, "agent.send").map((e) => e.status)).toEqual(["running"]);
      return { a, turnId: cur.currentTurnId, thread: cur.nativeThreadId, releases: [h.release] };
    },
    async check(s2, c) {
      await expectInterruptedWithUnsent(s2, c, "把日志级别调成 debug");
    },
  },
  {
    name: "starting（给进程已退出的 Agent 发消息，正在恢复会话）：agent.ensure_session 取消，按 running 处理改为 interrupted；消息列为没有送达，不自动补发",
    script(sess, turn, tag, phase) {
      if (tag === "resume" && phase === "before" && turn.index === 0) return sess.submitReport({ summary: "第一轮做完了" }).then(() => sess.endTurn("completed"));
      if (tag === "resume" && phase === "after") sess.message("收到");
    },
    async setup(sc) {
      const a = await spawn(sc, { tag: "resume" });
      await sc.until("completed，进程还在", () => sc.get("agents", a).status === "completed" && sc.get("agents", a).sessionLoaded);
      sc.codex.session(a)!.crash();
      await waitFor(sc, () => !sc.get("agents", a).sessionLoaded);
      await sc.settle();
      const h = hang();
      sc.codex.openSession = () => h.enter();
      await sendFromDot(sc, a, "补一个单元测试");
      await h.reached;
      const cur = sc.get("agents", a);
      expect(cur).toMatchObject({ status: "starting", briefSent: true });
      expect(cur.nativeThreadId).not.toBeNull();
      expect(effectsOf(sc, a, "agent.ensure_session").map((e) => e.status)).toEqual(["running"]);
      return { a, turnId: cur.currentTurnId, thread: cur.nativeThreadId, releases: [h.release] };
    },
    async check(s2, c) {
      await expectInterruptedWithUnsent(s2, c, "补一个单元测试");
    },
  },
];

/** 发消息的那一轮被切断：Agent 和这一轮改为 interrupted，消息列为没有送达；Dot 再发消息时恢复会话，旧消息不自动补发。 */
async function expectInterruptedWithUnsent(s2: Scenario, c: Ctx, unsent: string): Promise<void> {
  expect(s2.get("agents", c.a as string).status).toBe("interrupted");
  expect(s2.get("agentTurns", c.turnId as string).status).toBe("interrupted");
  const notice = restartNotice(s2)[0]!.text;
  expect(notice).toContain(c.a as string);
  expect(notice).toContain("没有送达");
  expect(notice).toContain(unsent);
  expect(s2.codex.session(c.a as string)).toBeNull();
  await sendFromDot(s2, c.a as string, "重新来一遍");
  const sess = await s2.codex.waitSession(c.a as string);
  await s2.settle();
  expect(sess.input.resume?.nativeThreadId).toBe(c.thread);
  expect(sess.turns).toHaveLength(1);
  expect(sess.turns[0]!.text).toContain("重新来一遍");
  expect(sess.turns[0]!.text).not.toContain(unsent);
}

for (const row of ROWS) {
  test(`场景 15：${row.name}`, async () => {
    let phase: Phase = "before";
    const tags = new Map<string, string>();
    const script: TurnScript = (sess, turn) => {
      const tag = tags.get(sess.input.agentId) ?? /#([a-z]+)/.exec(turn.text)?.[1] ?? "";
      tags.set(sess.input.agentId, tag);
      return row.script?.(sess, turn, tag, phase);
    };
    s = await Scenario.create({ script });
    const sc = s;
    const ctx = await row.setup(sc);

    // 崩溃前的样子：活着的进程、没做完的动作、对账和重启摘要的次数。
    const leftovers = sc.find("processes", { status: "running" });
    const open = openEffects(sc);
    const bound = open.filter((e) => isProcessBound(e.effect_type));
    const replayable = open.filter((e) => !isProcessBound(e.effect_type));
    const summaries = sc.find("notifications", { kind: "restart_summary" }).length;
    const reconciles = sc.events("runtime.reconciled").length;
    const notices = restartNotice(sc).length;
    const activeAgents = sc.find("agents", { status: ["starting", "running", "waiting", "finishing", "stopping"] }).length;
    const liveRequests = sc.find("requests", { responseCapability: "live", status: ["pending", "answered"] }).length;

    phase = "after";
    const s2 = await crashRestart(sc, { releases: ctx.releases ?? [], abortEffects: ctx.abortEffects ?? true, script });
    s = s2;
    await s2.settle();

    // 5.8 第 1 步：残留进程清理掉，记录改为已退出（重启清理）。
    for (const p of leftovers) {
      expect(alive(p.pid), `残留进程 ${p.pid}（${p.commandLine.slice(0, 80)}）应已结束`).toBe(false);
      expect(s2.get("processes", p.id)).toMatchObject({ status: "exited", terminateReason: "restart_cleanup" });
    }
    // 第 2 步：一次对账。
    const rec = s2.events("runtime.reconciled");
    expect(rec).toHaveLength(reconciles + 1);
    const recPayload = rec.at(-1)!.payload as { effects: number; cleanedProcesses: number };
    expect(recPayload.cleanedProcesses).toBe(leftovers.length);
    // 第 5 步：绑定进程的动作取消，可重放的重新排队、照常跑完。
    expect(recPayload.effects).toBe(bound.length);
    for (const e of bound) expect(effectRow(s2, e.effect_id).status, `${e.effect_type} 应已取消`).toBe("cancelled");
    for (const e of replayable) expect(effectRow(s2, e.effect_id).status, `${e.effect_type} 应重新执行`).toBe("succeeded");
    // 第 6 步：给你一条重启摘要；有通知的话 Dot 收到了。
    const summary = s2.find("notifications", { kind: "restart_summary" });
    expect(summary).toHaveLength(summaries + 1);
    const newNotices = restartNotice(s2).length - notices;
    expect(newNotices).toBeLessThanOrEqual(1);
    const body = summary.sort((x, y) => (x.createdAt < y.createdAt ? -1 : 1)).at(-1)!.body;
    expect(body).toContain(`清理残留进程 ${leftovers.length} 个`);
    expect(body).toContain(`中断或恢复的 Agent ${activeAgents} 个`);
    expect(body).toContain(`过期或转换的请求 ${liveRequests} 个`);
    expect(body).toContain(`取消的动作 ${bound.length} 个`);
    expect(body).toContain(`通知了 ${newNotices} 个 Dot`);
    for (const n of restartNotice(s2).slice(notices)) {
      expect(n.status).toBe("delivered");
      expect(s2.model.requests.some((r) => allText(r).includes(n.text.split("\n")[0]!))).toBe(true);
    }
    // 第 3 步：所有 Agent 的 sessionLoaded 一律为 false（续跑的除外，它们是重启后新开的进程）、待发列表清空。
    for (const a of s2.find("agents")) {
      if (s2.codex.session(a.id)) continue;
      expect(a.sessionLoaded).toBe(false);
      expect(a.outbox).toEqual([]);
    }

    await row.check(s2, ctx);
  });
}
