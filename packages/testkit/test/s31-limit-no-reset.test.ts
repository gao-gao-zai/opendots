// SPDX-License-Identifier: GPL-3.0-or-later
// 场景 31（9.4）：一轮因为额度失败、取不到晚于现在的恢复时间：进入 limited、不自动续跑、通知你；
// 账号受限到期后，排队的新 Agent 启动（4.8 额度信号、D-156、design.md 6.6）。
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

function rootWs(sc: Scenario): string {
  return sc.find("workspaces", { kind: "project_root" })[0]!.id;
}

function at(clock: ManualClock, deltaMs: number): string {
  return new Date(clock.peekMs() + deltaMs).toISOString();
}

/** 你让 Dot 派一个 Agent（Dot 调 agent_spawn），返回 Agent 编号。 */
async function spawnViaDot(sc: Scenario, title: string): Promise<string> {
  await sc.settle();
  sc.model.script(
    fauxAssistantMessage(
      fauxToolCall("agent_spawn", { title, brief: `${title}。完成后用 submit_report 汇报。`, workspaceId: rootWs(sc), preset: "read_only" }),
    ),
    fauxAssistantMessage(`已经派出「${title}」。`),
  );
  await sc.tell(`派一个 Agent 去${title}`);
  await sc.settle();
  const a = sc.find("agents", { title })[0];
  if (!a) throw new Error(`Dot 没有派出「${title}」：${sc.recentEvents(20)}`);
  return a.id;
}

/** 按标题分派脚本；标题取自任务简报（"标题。……"），n 是这个 Agent 的第几轮（从 0 数）。 */
function byTitle(plans: Record<string, (sess: FakeAgentSession, n: number, text: string) => Promise<void> | void>): TurnScript {
  const titles = new Map<string, string>();
  const counts = new Map<string, number>();
  return async (sess, turn) => {
    const id = sess.input.agentId;
    const n = counts.get(id) ?? 0;
    counts.set(id, n + 1);
    if (!titles.has(id)) titles.set(id, turn.text.split("。")[0]!);
    await plans[titles.get(id)!]?.(sess, n, turn.text);
  };
}

function snapshot(usedPercent: number, resetsAt: string | null): AgentEvent {
  return { type: "account.updated", usedPercent, resetsAt, reached: usedPercent >= 100, raw: null };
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

function turnKinds(sc: Scenario, agentId: string): string[] {
  return sc
    .find("agentTurns", { agentId })
    .sort((x, y) => x.ordinal - y.ordinal)
    .map((t) => t.kind);
}

function queuedReasonsOf(sc: Scenario, agentId: string): string[] {
  return sc
    .events("agent.updated")
    .map((e) => e.payload as { id: string; queuedReason: string | null })
    .filter((p) => p.id === agentId && p.queuedReason !== null)
    .map((p) => p.queuedReason!);
}

/** 受限、没有恢复时间时的共同断言：limited、不设恢复时间、不改账号、通知你、投"Agent 受限"不投"异常"。 */
function expectLimitedWithoutReset(sc: Scenario, agentId: string): void {
  const a = sc.get("agents", agentId);
  expect(a.status).toBe("limited");
  expect(a.limited).not.toBeNull();
  expect(a.limited!.resumeAt).toBeNull();
  const turn = sc.find("agentTurns", { agentId }).sort((x, y) => x.ordinal - y.ordinal).at(-1)!;
  expect(turn.status).toBe("failed");
  expect(turn.endKind).toBe("usage_limit");
  const notes = sc.find("notifications", { kind: "agent_limited_no_reset", agentId });
  expect(notes).toHaveLength(1);
  expect(notes[0]!.status).toBe("unread");
  expect(sc.deliveries({ kind: "agent_limited", agentId })).toHaveLength(1);
  expect(sc.deliveries({ kind: "agent_error", agentId })).toHaveLength(0);
}

test("场景 31：轮次因额度失败、没有任何恢复时间：limited、不自动续跑、通知你；由你手动续跑", async () => {
  const clock = new ManualClock();
  s = await Scenario.create({
    clock,
    script: byTitle({
      重构: async (sess, n) => {
        if (n === 0) return failOnLimit(sess); // 没有额度快照，也没有 limit.reached
        await finishWithReport(sess, "手动续跑后做完了");
      },
    }),
  });
  const sc = s;
  const a = await spawnViaDot(sc, "重构");
  await sc.until("Agent 受限", () => sc.get("agents", a).status === "limited");
  expectLimitedWithoutReset(sc, a);
  // 没有恢复时间，就不改账号的受限时间（4.8）。
  expect(sc.get("accounts", ACCOUNT).limitedUntil).toBeNull();
  // Dot 也被告知不会自动续跑。
  const seen = sc.model.requests.map((ctx) => JSON.stringify(ctx.messages)).join("\n");
  expect(seen).toContain("额度受限");

  // 过了很久：不自动续跑（进程空闲 10 分钟后照常关掉）。
  await sc.advance(10 * MIN);
  await sc.advance(MIN);
  await sc.advance(5 * 60 * MIN);
  expect(sc.get("agents", a).status).toBe("limited");
  expect(turnKinds(sc, a)).toEqual(["brief"]);
  expect(sc.get("agents", a).sessionLoaded).toBe(false);
  expect(sc.find("notifications", { kind: "agent_limited_no_reset", agentId: a })).toHaveLength(1);

  // 你手动续跑：发一条消息，当作 idle 处理，先恢复会话再开新一轮（4.9）。
  await sc.run("user", { type: "agent.message.send", payload: { agentId: a, text: "额度应该好了，接着做", mode: "queue", from: "user" } });
  await sc.until("手动续跑完", () => sc.get("agents", a).status === "completed");
  expect(turnKinds(sc, a)).toEqual(["brief", "message"]);
  const resumed = sc.codex.session(a)!;
  expect(resumed.input.resume).not.toBeNull();
  expect(resumed.turns[0]!.text).toContain("额度应该好了，接着做");
});

test("场景 31：快照里的恢复时间已经过去：同样不设恢复时间；账号受限到期后，排队的新 Agent 启动，受限的那个不自动续跑", async () => {
  const clock = new ManualClock();
  let accountUntil = "";
  s = await Scenario.create({
    clock,
    script: byTitle({
      // 最近一次额度快照的 resetsAt 已经过去了（比如是很久以前的采样）。
      重构: (sess) => {
        sess.emit(snapshot(100, at(clock, -MIN)));
        failOnLimit(sess);
      },
      // 另一个 Agent 收到"已达到上限"的通知，但这一轮照常做完：它自己不受限，账号受限 30 分钟。
      查资料: async (sess) => {
        accountUntil = at(clock, 30 * MIN);
        sess.emit({ type: "limit.reached", resetsAt: accountUntil, message: "rate limit reached" });
        await finishWithReport(sess, "资料查好了");
      },
      写文档: (sess) => finishWithReport(sess, "文档写好了"),
    }),
  });
  const sc = s;
  const a = await spawnViaDot(sc, "重构");
  await sc.until("Agent 受限", () => sc.get("agents", a).status === "limited");
  expectLimitedWithoutReset(sc, a);
  expect(sc.get("accounts", ACCOUNT).limitedUntil).toBeNull();

  const b = await spawnViaDot(sc, "查资料");
  await sc.until("查资料做完", () => sc.get("agents", b).status === "completed");
  expect(sc.get("accounts", ACCOUNT).limitedUntil).toBe(accountUntil);
  // 账号受限了，但已经受限、没有恢复时间的 Agent 不会因此得到恢复时间。
  expect(sc.get("agents", a).limited?.resumeAt).toBeNull();

  // 账号受限期间，新 Agent 排队。
  const c = await spawnViaDot(sc, "写文档");
  expect(sc.get("agents", c).status).toBe("queued");
  expect(sc.get("agents", c).queuedReason).toBe("account_limited");
  expect(sc.codex.session(c)).toBeNull();

  await sc.advance(20 * MIN);
  expect(sc.get("agents", c).status).toBe("queued");

  // 账号受限到期：清空受限时间，排队的新 Agent 启动（account.limit_expired，5.1）。
  await sc.advance(11 * MIN);
  await sc.until("排队的新 Agent 做完", () => sc.get("agents", c).status === "completed");
  expect(sc.get("accounts", ACCOUNT).limitedUntil).toBeNull();
  expect(queuedReasonsOf(sc, c)).toContain("account_limited");
  expect(turnKinds(sc, c)).toEqual(["brief"]);

  // 受限、没有恢复时间的那个：不自动续跑。
  await sc.advance(5 * 60 * MIN);
  expect(sc.get("agents", a).status).toBe("limited");
  expect(turnKinds(sc, a)).toEqual(["brief"]);
  expect(sc.find("agentTurns", { kind: "limit_resume" })).toHaveLength(0);
});

test("场景 31：没有恢复时间的受限 Agent，在账号受限期间收到消息：消息存着，账号受限到期后才发出去", async () => {
  const clock = new ManualClock();
  let accountUntil = "";
  s = await Scenario.create({
    clock,
    script: byTitle({
      重构: async (sess, n) => {
        if (n === 0) return failOnLimit(sess);
        await finishWithReport(sess, "收到消息后做完了");
      },
      查资料: async (sess) => {
        accountUntil = at(clock, 30 * MIN);
        sess.emit({ type: "limit.reached", resetsAt: accountUntil, message: "rate limit reached" });
        await finishWithReport(sess, "资料查好了");
      },
    }),
  });
  const sc = s;
  const a = await spawnViaDot(sc, "重构");
  await sc.until("Agent 受限", () => sc.get("agents", a).status === "limited");
  expectLimitedWithoutReset(sc, a);
  const b = await spawnViaDot(sc, "查资料");
  await sc.until("账号受限", () => sc.get("agents", b).status === "completed" && sc.get("accounts", ACCOUNT).limitedUntil === accountUntil);

  // Dot 手动续跑，但账号还受限：回到 limited，消息存着（4.9）。
  await sc.run("dot", { type: "agent.message.send", payload: { agentId: a, text: "额度好了就接着做", mode: "queue", from: "dot" } });
  await sc.settle();
  expect(sc.get("agents", a).status).toBe("limited");
  expect(sc.get("agents", a).outbox.map((m) => m.text)).toEqual(["额度好了就接着做"]);
  expect(turnKinds(sc, a)).toEqual(["brief"]);

  await sc.advance(20 * MIN);
  expect(turnKinds(sc, a)).toEqual(["brief"]);

  // 账号受限到期：重新检查存着的消息，发出去（5.1、4.9）。
  await sc.advance(11 * MIN);
  await sc.until("收到消息后做完", () => sc.get("agents", a).status === "completed");
  const turns = sc.find("agentTurns", { agentId: a }).sort((x, y) => x.ordinal - y.ordinal);
  expect(turns).toHaveLength(2);
  expect(turns[1]!.input).toContain("额度好了就接着做");
  expect(sc.find("agentTurns", { kind: "limit_resume" })).toHaveLength(0);
});
