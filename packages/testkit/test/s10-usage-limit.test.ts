// SPDX-License-Identifier: GPL-3.0-or-later
// 场景 10（9.4）：额度受限。普通的额度通知不触发受限；轮次因额度失败才受限，同一账号的新 Agent 排队，
// 到时间自动续跑；中间重启一次，照样续跑，而且只续跑一次（D-156、4.8 额度信号、5.5、5.8）。
import { afterEach, expect, test } from "vitest";
import type { AgentEvent } from "@opendots/contracts";
import { ManualClock, Scenario, fauxAssistantMessage, fauxToolCall, type FakeAgentSession, type TurnScript } from "../src/index.ts";

const MIN = 60_000;
const ACCOUNT = "acc:codex:default";

let s: Scenario | null = null;
afterEach(async () => {
  await s?.close();
  s = null;
});

/** 当前在用的场景（重启后换成新的那个）。 */
function cur(): Scenario {
  if (!s) throw new Error("场景还没建好");
  return s;
}

function rootWs(sc: Scenario): string {
  return sc.find("workspaces", { kind: "project_root" })[0]!.id;
}

/** 现在往后 ms 毫秒的时间（不走时钟）。 */
function later(clock: ManualClock, ms: number): string {
  return new Date(clock.peekMs() + ms).toISOString();
}

/** 你让 Dot 派一个 Agent（Dot 调 agent_spawn），返回 Agent 编号。 */
async function spawnViaDot(sc: Scenario, title: string): Promise<string> {
  await sc.settle();
  sc.model.script(
    fauxAssistantMessage(
      fauxToolCall("agent_spawn", {
        title,
        brief: `${title}。完成后用 submit_report 汇报。`,
        workspaceId: rootWs(sc),
        preset: "read_only",
      }),
    ),
    fauxAssistantMessage(`已经派出「${title}」。`),
  );
  await sc.tell(`派一个 Agent 去${title}`);
  await sc.settle();
  const a = sc.find("agents", { title })[0];
  if (!a) throw new Error(`Dot 没有派出「${title}」：${sc.recentEvents(20)}`);
  return a.id;
}

function snapshot(usedPercent: number, resetsAt: string | null): AgentEvent {
  return { type: "account.updated", usedPercent, resetsAt, reached: false, raw: { primary: { usedPercent } } };
}

function failOnLimit(sess: FakeAgentSession): void {
  sess.message("额度用完了。");
  sess.endTurn("failed", { kind: "usage_limit", message: "You've hit your usage limit." });
}

async function finishWithReport(sess: FakeAgentSession, summary: string): Promise<void> {
  sess.message(summary);
  await sess.submitReport({ status: "done", summary });
  sess.endTurn("completed");
}

/**
 * 按 Agent 标题分派脚本（重启前后共用同一个）。不经过读模型：重启时新场景还没交到测试手里，脚本就可能开始跑了。
 * 标题从第一轮（任务简报，以"标题。"开头）里取；n 是这个 Agent 的第几轮（跨会话、跨重启累计，从 0 数）。
 */
function byTitle(plans: Record<string, (sess: FakeAgentSession, n: number, text: string) => Promise<void> | void>): TurnScript {
  const titles = new Map<string, string>();
  const counts = new Map<string, number>();
  return async (sess, turn) => {
    const id = sess.input.agentId;
    const n = counts.get(id) ?? 0;
    counts.set(id, n + 1);
    if (!titles.has(id)) titles.set(id, turn.text.split("。")[0]!);
    const plan = plans[titles.get(id)!];
    if (plan) await plan(sess, n, turn.text);
  };
}

function turnsOf(sc: Scenario, agentId: string) {
  return sc.find("agentTurns", { agentId }).sort((x, y) => x.ordinal - y.ordinal);
}

/** 这个 Agent 排队时出现过的原因（按事件顺序）。 */
function queuedReasonsOf(sc: Scenario, agentId: string): string[] {
  return sc
    .events("agent.updated")
    .map((e) => e.payload as { id: string; queuedReason: string | null })
    .filter((p) => p.id === agentId && p.queuedReason !== null)
    .map((p) => p.queuedReason!);
}

function limitResumeTurns(sc: Scenario, agentId: string) {
  return turnsOf(sc, agentId).filter((t) => t.kind === "limit_resume");
}

test("场景 10：普通的额度通知只记录用量，不让 Agent 受限，新 Agent 照常启动", async () => {
  const farReset = "2026-11-15T15:00:00.000Z";
  s = await Scenario.create({
    script: byTitle({
      统计: async (sess) => {
        // 额度只用了 6% 时也会来一条额度快照（D-156 的理由）。
        sess.emit(snapshot(6, farReset));
        await finishWithReport(sess, "统计好了");
      },
      再统计: (sess) => finishWithReport(sess, "又统计好了"),
    }),
  });
  const sc = s;
  const a = await spawnViaDot(sc, "统计");
  await sc.until("Agent 交回汇报", () => sc.get("agents", a).status === "completed");

  const acc = sc.get("accounts", ACCOUNT);
  expect(acc.lastSnapshot?.usedPercent).toBe(6);
  expect(acc.lastSnapshot?.resetsAt).toBe(farReset);
  expect(acc.limitedUntil).toBeNull();
  const agent = sc.get("agents", a);
  expect(agent.limited).toBeNull();
  expect(turnsOf(sc, a)[0]!.endKind).toBe("normal");
  expect(sc.deliveries({ kind: "agent_limited" })).toHaveLength(0);

  // 同一账号的新 Agent 不排队。
  const b = await spawnViaDot(sc, "再统计");
  await sc.until("第二个 Agent 也做完", () => sc.get("agents", b).status === "completed");
  expect(queuedReasonsOf(sc, b)).not.toContain("account_limited");

  // 快照里的恢复时间过去了也不会"续跑"任何东西。
  await sc.advance(7 * 60 * MIN);
  expect(sc.find("agentTurns", { kind: "limit_resume" })).toHaveLength(0);
  expect(sc.get("agents", a).status).toBe("completed");
});

test("场景 10：额度通知标明已到上限，账号受限、新 Agent 排队；正在跑的 Agent 等这一轮因额度失败才受限，到时间自动续跑", async () => {
  const clock = new ManualClock();
  let resetAt = "";
  s = await Scenario.create({
    clock,
    script: byTitle({
      重构: async (sess, n) => {
        if (n === 0) {
          resetAt = later(clock, 60 * MIN);
          sess.emit({ type: "limit.reached", resetsAt: resetAt, message: "rate limit reached" });
          return; // 这一轮还没结束，由测试来结束
        }
        await finishWithReport(sess, "续跑后做完了");
      },
      写文档: (sess) => finishWithReport(sess, "文档写好了"),
    }),
  });
  const sc = s;
  const a = await spawnViaDot(sc, "重构");
  await sc.until("账号记下受限到几点", () => sc.get("accounts", ACCOUNT).limitedUntil === resetAt);
  // 这个 Agent 本身不改状态，等这一轮结束（4.8）。
  expect(sc.get("agents", a).status).toBe("running");

  // 同一账号的新 Agent 排队。
  const b = await spawnViaDot(sc, "写文档");
  expect(sc.get("agents", b).status).toBe("queued");
  expect(sc.get("agents", b).queuedReason).toBe("account_limited");
  expect(sc.codex.session(b)).toBeNull();

  // 这一轮因为额度失败：进入 limited，恢复时间就是账号的受限时间。
  failOnLimit(sc.codex.session(a)!);
  await sc.until("Agent 受限", () => sc.get("agents", a).status === "limited");
  expect(sc.get("agents", a).limited?.resumeAt).toBe(resetAt);
  expect(turnsOf(sc, a)[0]!.endKind).toBe("usage_limit");
  expect(sc.deliveries({ kind: "agent_limited", agentId: a })).toHaveLength(1);
  expect(sc.deliveries({ kind: "agent_error", agentId: a })).toHaveLength(0);
  expect(sc.find("notifications", { kind: "agent_limited_no_reset" })).toHaveLength(0);

  // 还没到时间：什么都不动。
  await sc.advance(30 * MIN);
  expect(sc.get("agents", a).status).toBe("limited");
  expect(sc.get("agents", b).status).toBe("queued");

  // 到时间：自动续跑，排队的新 Agent 也启动。
  await sc.advance(31 * MIN);
  await sc.until("续跑完、排队的也做完", () => sc.get("agents", a).status === "completed" && sc.get("agents", b).status === "completed");
  expect(limitResumeTurns(sc, a)).toHaveLength(1);
  expect(turnsOf(sc, a).map((t) => t.kind)).toEqual(["brief", "limit_resume"]);
  expect(limitResumeTurns(sc, a)[0]!.report?.summary).toBe("续跑后做完了");
  expect(sc.get("accounts", ACCOUNT).limitedUntil).toBeNull();
  expect(turnsOf(sc, b).map((t) => t.kind)).toEqual(["brief"]);
});

test("场景 10：只有额度快照、轮次因额度失败才受限；空闲关掉进程后到时间先恢复会话再续跑", async () => {
  const clock = new ManualClock();
  let resetAt = "";
  s = await Scenario.create({
    clock,
    script: byTitle({
      重构: async (sess, n) => {
        if (n === 0) {
          resetAt = later(clock, 60 * MIN);
          sess.emit(snapshot(100, resetAt));
          failOnLimit(sess);
          return;
        }
        await finishWithReport(sess, "续跑后做完了");
      },
      写文档: (sess) => finishWithReport(sess, "文档写好了"),
    }),
  });
  const sc = s;
  const a = await spawnViaDot(sc, "重构");
  await sc.until("Agent 受限", () => sc.get("agents", a).status === "limited");
  // 恢复时间取最近一次额度快照里的 resetsAt，同时记到账号上（4.8）。
  expect(sc.get("agents", a).limited?.resumeAt).toBe(resetAt);
  expect(sc.get("accounts", ACCOUNT).limitedUntil).toBe(resetAt);
  const firstThread = sc.get("agents", a).nativeThreadId;

  const b = await spawnViaDot(sc, "写文档");
  expect(sc.get("agents", b).queuedReason).toBe("account_limited");

  // limited 的进程空闲 10 分钟后关闭（5.6）。看门狗每 30 秒查一次：先推过 10 分钟，再推一次让它查到。
  await sc.advance(10 * MIN);
  await sc.advance(MIN);
  await sc.until("受限 Agent 的进程已关闭", () => sc.get("agents", a).sessionLoaded === false);
  expect(sc.get("agents", a).status).toBe("limited");
  expect(sc.codex.sessions.filter((x) => x.input.agentId === a)).toHaveLength(1);

  await sc.advance(50 * MIN);
  await sc.until("续跑完", () => sc.get("agents", a).status === "completed" && sc.get("agents", b).status === "completed");
  const sessions = sc.codex.sessions.filter((x) => x.input.agentId === a);
  expect(sessions).toHaveLength(2);
  expect(sessions[1]!.input.resume).toEqual({ nativeThreadId: firstThread });
  expect(sessions[1]!.turns).toHaveLength(1);
  expect(limitResumeTurns(sc, a)).toHaveLength(1);

  // 再过很久也不会再续跑。
  await sc.advance(3 * 60 * MIN);
  expect(limitResumeTurns(sc, a)).toHaveLength(1);
  expect(sc.get("agents", a).status).toBe("completed");
});

test("场景 10：受限期间平台崩溃重启，到时间照样续跑，而且只续跑一次", async () => {
  const clock = new ManualClock();
  let resetAt = "";
  const script = byTitle({
    重构: async (sess, n) => {
      if (n === 0) {
        resetAt = later(clock, 60 * MIN);
        sess.emit(snapshot(100, resetAt));
        failOnLimit(sess);
        return;
      }
      await finishWithReport(sess, "续跑后做完了");
    },
    写文档: (sess) => finishWithReport(sess, "文档写好了"),
  });
  s = await Scenario.create({ script, clock });
  const a = await spawnViaDot(cur(), "重构");
  await cur().until("Agent 受限", () => cur().get("agents", a).status === "limited");
  const b = await spawnViaDot(cur(), "写文档");
  expect(cur().get("agents", b).queuedReason).toBe("account_limited");
  const since = cur().get("agents", a).limited!.sinceSequence;

  await cur().advance(20 * MIN);
  s = await cur().restart({ crash: true, script });
  const sc = cur();

  // 重启后：limited 的保持不变，账号的受限时间还在，排队的还在排队（5.8 第 3 步）。
  const after = sc.get("agents", a);
  expect(after.status).toBe("limited");
  expect(after.limited?.resumeAt).toBe(resetAt);
  expect(after.limited?.sinceSequence).toBe(since);
  expect(after.sessionLoaded).toBe(false);
  expect(sc.get("accounts", ACCOUNT).limitedUntil).toBe(resetAt);
  expect(sc.get("agents", b).status).toBe("queued");
  expect(sc.get("agents", b).queuedReason).toBe("account_limited");

  await sc.advance(41 * MIN);
  await sc.until("续跑完、排队的也做完", () => sc.get("agents", a).status === "completed" && sc.get("agents", b).status === "completed");
  expect(limitResumeTurns(sc, a)).toHaveLength(1);
  expect(sc.codex.sessions.filter((x) => x.input.agentId === a)).toHaveLength(1);
  expect(sc.codex.session(a)!.turns).toHaveLength(1);

  // 再过很久、再重启一次，也不会再续跑。
  await sc.advance(2 * 60 * MIN);
  s = await sc.restart({ crash: true, script });
  await cur().advance(2 * 60 * MIN);
  expect(limitResumeTurns(cur(), a)).toHaveLength(1);
  expect(cur().get("agents", a).status).toBe("completed");
});

test("场景 10：续跑时名额已满、在排队时崩溃重启，意图还在，名额空出后只续跑一次", async () => {
  const clock = new ManualClock();
  let resetAt = "";
  const script = byTitle({
    重构: async (sess, n) => {
      if (n === 0) {
        resetAt = later(clock, 60 * MIN);
        sess.emit(snapshot(100, resetAt));
        failOnLimit(sess);
        return;
      }
      await finishWithReport(sess, "续跑后做完了");
    },
    // 一直在跑，占着唯一的名额。
    长任务: () => {},
  });
  s = await Scenario.create({ script, clock });
  await cur().run("user", { type: "settings.update", payload: { patch: { maxConcurrentAgents: 1 } } });
  const a = await spawnViaDot(cur(), "重构");
  await cur().until("Agent 受限", () => cur().get("agents", a).status === "limited");
  const b = await spawnViaDot(cur(), "长任务");
  expect(cur().get("agents", b).queuedReason).toBe("account_limited");

  // 到时间：先来的「长任务」拿到名额；「重构」记上续跑意图排队。
  await cur().advance(61 * MIN);
  await cur().until("续跑在排队", () => cur().get("agents", a).status === "queued");
  expect(cur().get("agents", b).status).toBe("running");
  expect(cur().get("agents", a).pendingIntent).toBe("limit_resume");
  expect(cur().get("agents", a).queuedReason).toBe("concurrency");
  expect(limitResumeTurns(cur(), a)).toHaveLength(0);

  s = await cur().restart({ crash: true, script });
  const sc = cur();
  // 「长任务」的这一轮被中断，名额空出来；「重构」带着续跑意图续跑（5.8）。
  await sc.until("续跑完", () => sc.get("agents", a).status === "completed");
  expect(sc.get("agents", b).status).toBe("interrupted");
  expect(limitResumeTurns(sc, a)).toHaveLength(1);
  expect(sc.codex.sessions.filter((x) => x.input.agentId === a)).toHaveLength(1);

  await sc.advance(2 * 60 * MIN);
  expect(limitResumeTurns(sc, a)).toHaveLength(1);
});

test("场景 10：续跑的这一轮已经开始后崩溃重启，按中断处理，不再续跑第二次", async () => {
  const clock = new ManualClock();
  let resetAt = "";
  const script = byTitle({
    重构: async (sess, n) => {
      if (n === 0) {
        resetAt = later(clock, 60 * MIN);
        sess.emit(snapshot(100, resetAt));
        failOnLimit(sess);
        return;
      }
      sess.message("继续干活中……"); // 续跑的这一轮一直没结束
    },
  });
  s = await Scenario.create({ script, clock });
  const a = await spawnViaDot(cur(), "重构");
  await cur().until("Agent 受限", () => cur().get("agents", a).status === "limited");
  await cur().advance(61 * MIN);
  await cur().until("续跑的这一轮在跑", () => cur().get("agents", a).status === "running" && cur().get("agents", a).pendingIntent === null);
  expect(limitResumeTurns(cur(), a)).toHaveLength(1);

  s = await cur().restart({ crash: true, script });
  const sc = cur();
  await sc.until("Agent 被中断", () => sc.get("agents", a).status === "interrupted");
  await sc.advance(3 * 60 * MIN);
  expect(limitResumeTurns(sc, a)).toHaveLength(1);
  expect(sc.codex.sessions.filter((x) => x.input.agentId === a)).toHaveLength(0);
  expect(sc.get("agents", a).status).toBe("interrupted");
  // Dot 收到"平台重启，以下 Agent 被中断"（5.8 第 6 步）。
  expect(sc.deliveries({ kind: "platform_notice" }).some((d) => d.text.includes("被中断") && d.text.includes("重构"))).toBe(true);
});

/** 模拟崩溃，停机 downMs 毫秒后才对同一个数据目录重新启动（Scenario.restart 没法在停机期间走时间）。 */
async function crashAndRestartLater(sc: Scenario, script: TurnScript, downMs: number): Promise<Scenario> {
  await sc.app.stop({ crash: true });
  (sc as unknown as { closed: boolean }).closed = true;
  sc.clock!.advance(downMs);
  const next = await Scenario.create({ dataDir: sc.dataDir, repo: sc.repo, model: sc.model, clock: sc.clock!, script });
  next.ownsRoot = sc.ownsRoot;
  sc.ownsRoot = false;
  return next;
}

test("场景 10：停机期间过了恢复时间：启动后立即续跑，排队的新 Agent 也启动，都只一次", async () => {
  const clock = new ManualClock();
  let resetAt = "";
  const script = byTitle({
    重构: async (sess, n) => {
      if (n === 0) {
        resetAt = later(clock, 60 * MIN);
        sess.emit(snapshot(100, resetAt));
        failOnLimit(sess);
        return;
      }
      await finishWithReport(sess, "续跑后做完了");
    },
    写文档: (sess) => finishWithReport(sess, "文档写好了"),
  });
  s = await Scenario.create({ script, clock });
  const a = await spawnViaDot(cur(), "重构");
  await cur().until("Agent 受限", () => cur().get("agents", a).status === "limited");
  const b = await spawnViaDot(cur(), "写文档");
  expect(cur().get("agents", b).queuedReason).toBe("account_limited");

  // 停机 2 小时，恢复时间在停机期间就过了（5.2：到期时间已过的定时器启动后立即提交）。
  s = await crashAndRestartLater(cur(), script, 2 * 60 * MIN);
  const sc = cur();
  await sc.until("续跑完、排队的也做完", () => sc.get("agents", a).status === "completed" && sc.get("agents", b).status === "completed");
  expect(limitResumeTurns(sc, a)).toHaveLength(1);
  expect(sc.get("accounts", ACCOUNT).limitedUntil).toBeNull();
  expect(turnsOf(sc, b).map((t) => t.kind)).toEqual(["brief"]);

  await sc.advance(3 * 60 * MIN);
  expect(limitResumeTurns(sc, a)).toHaveLength(1);
});

test("场景 10：停止受限的 Agent，撤销自动续跑：到时间不再续跑（D-156 第 4 点）", async () => {
  const clock = new ManualClock();
  s = await Scenario.create({
    clock,
    script: byTitle({
      重构: (sess, n) => {
        if (n === 0) {
          sess.emit(snapshot(100, later(clock, 60 * MIN)));
          failOnLimit(sess);
        }
      },
    }),
  });
  const sc = s;
  const a = await spawnViaDot(sc, "重构");
  await sc.until("Agent 受限", () => sc.get("agents", a).status === "limited");
  expect(sc.get("agents", a).limited?.resumeAt).not.toBeNull();

  await sc.run("user", { type: "agent.stop", payload: { agentId: a, by: "user", reason: "不做了" } });
  await sc.until("Agent 已停止", () => sc.get("agents", a).status === "stopped");
  await sc.advance(2 * 60 * MIN);
  expect(sc.get("agents", a).status).toBe("stopped");
  expect(limitResumeTurns(sc, a)).toHaveLength(0);
  expect(sc.codex.sessions.filter((x) => x.input.agentId === a)).toHaveLength(1);
  expect(sc.codex.session(a)!.turns).toHaveLength(1);
});

test("场景 10：受限期间你发消息、账号还受限：消息存着，到时间只开一轮，消息随这一轮送出", async () => {
  const clock = new ManualClock();
  s = await Scenario.create({
    clock,
    script: byTitle({
      重构: async (sess, n) => {
        if (n === 0) {
          sess.emit(snapshot(100, later(clock, 60 * MIN)));
          failOnLimit(sess);
          return;
        }
        await finishWithReport(sess, "续跑后做完了");
      },
    }),
  });
  const sc = s;
  const a = await spawnViaDot(sc, "重构");
  await sc.until("Agent 受限", () => sc.get("agents", a).status === "limited");

  await sc.run("user", { type: "agent.message.send", payload: { agentId: a, text: "顺便把注释也补上", mode: "queue", from: "user" } });
  await sc.settle();
  // 账号还受限：回到 limited，消息存着（4.9）。
  expect(sc.get("agents", a).status).toBe("limited");
  expect(sc.get("agents", a).outbox.map((m) => m.text)).toEqual(["顺便把注释也补上"]);
  expect(sc.codex.session(a)!.turns).toHaveLength(1);

  await sc.advance(61 * MIN);
  await sc.until("这一轮做完", () => sc.get("agents", a).status === "completed");
  const turns = turnsOf(sc, a);
  expect(turns).toHaveLength(2);
  expect(turns[1]!.input).toContain("顺便把注释也补上");
  expect(sc.get("agents", a).outbox).toEqual([]);

  await sc.advance(2 * 60 * MIN);
  expect(turnsOf(sc, a)).toHaveLength(2);
});
