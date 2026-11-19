// SPDX-License-Identifier: GPL-3.0-or-later
// 场景 127（m5-spec 12.4，B 块）：平台重启：已确认送达的批不重发，送一条"上一轮被重启打断"的通知；没确认的重发；协议版本 1 的
// runner 被拒，提示重新安装。
// 对应 m5-spec 2.8（送达看 delivered；没确认就断了的批恢复后重发，Claude 对不了账，原样重发）、2.14（OpenDots 启动：上一轮记
// aborted，有活的起进程、恢复）、4.2（只接受协议 2，碰到 1 报 runner 版本不对、请重新安装）、4.10（恢复：进行中的那一轮，投递已经
// 确认送达的不重发，恢复后送一条平台通知"上一轮被重启打断，请接着处理"；没确认的原样重发这一批）。
// 假的只有 runner（FakeClaudeRunner）；驱动、运行时、/dot-mcp、核心都是真的。
import { afterEach, expect, test } from "vitest";
import { parseEnvelope } from "../../server/src/dot/compaction/envelope-items.ts";
import { RESTART_INTERRUPTED_TEXT } from "../../server/src/dot/external/content.ts";
import { FakeClaudeRunner } from "../src/index.ts";
import {
  claudeDotScenario,
  messagesOf,
  restartClaudeDot,
  runnerSession,
  sessionOf,
  settleAll,
  tell,
  tellNow,
  textOf,
  untilAll,
  type ClaudeDotScenario,
} from "./m5-b-claude-dot-helpers.ts";

let m: ClaudeDotScenario | null = null;
afterEach(async () => {
  await m?.sc.close();
  m = null;
});

/** 一段输入里的条目：种类、投递编号、正文。 */
function itemsIn(c: ClaudeDotScenario, text: string): { kind: string; delivery: string | null; body: string }[] {
  return parseEnvelope(text, sessionOf(c).nonce).items.map((i) => ({ kind: i.kind, delivery: i.attrs.delivery ?? null, body: i.body }));
}

test("127 平台重启：已确认送达的批不重发，送一条\"上一轮被重启打断\"的通知；没确认的批原样重发", async () => {
  let restarted = false;
  const fake = new FakeClaudeRunner({
    dotScript: (s) => {
      if (!restarted) {
        // 重启前：说一句，这一轮不结束（平台在这一轮中途崩溃）。
        s.text("先看看这周的事。");
        s.usage({ contextTokens: 20_000 });
        return;
      }
      s.text("接着做。");
      s.usage({ contextTokens: 21_000 });
      s.endTurn("completed");
    },
  });
  m = await claudeDotScenario({ fake });
  const { dotId } = m;
  const s0 = sessionOf(m);

  // 第一批送达，这一轮在跑。
  const d1 = await tellNow(m, "把这周的周报理一理");
  await untilAll(m, "第一批送达、这一轮在跑", () => m!.sc.get("deliveries", d1).status === "delivered" && runnerSession(m!).activeTurnId !== null);
  const rs0 = runnerSession(m);
  const thread = rs0.nativeThreadId;
  // 你接着发一句：用 next 插进这一轮，CLI 还没并进去（送达确认没来，投递还是 pending）。
  const d2 = await tellNow(m, "顺便看看下周的安排");
  await untilAll(m, "插话发出去了", () => rs0.steers.length === 1);
  expect(m.sc.get("deliveries", d2).status).toBe("pending");
  expect(m.sc.find("dotTurns", { sessionId: s0.id }).filter((t) => t.endedAt === null)).toHaveLength(1);

  // ---- OpenDots 崩溃重启（假 runner 上的会话记录还在） ----
  restarted = true;
  m = await restartClaudeDot(m, true);
  await untilAll(m, "恢复后的一轮做完", () => m!.sc.get("deliveries", d2).status === "delivered" && m!.sc.get("dots", dotId).status === "idle");
  const { sc } = m;

  // 上一轮记 aborted（启动对齐记的"平台重启"）。
  const turns = sc.find("dotTurns", { sessionId: s0.id }).sort((a, b) => (a.startedAt < b.startedAt ? -1 : 1));
  expect(turns).toHaveLength(2);
  expect(turns[0]).toMatchObject({ purpose: "batch", errorKind: "aborted" });
  expect(turns[0]!.errorMessage).toMatch(/^平台重启/);
  expect(turns[1]).toMatchObject({ purpose: "batch", errorKind: null });

  // ---- 恢复同一个 Claude 会话（resume），还是同一个 Dot 会话，大脑代数加一 ----
  const rs1 = runnerSession(m);
  expect(rs1).not.toBe(rs0);
  expect(rs1.params.resume).toEqual({ nativeThreadId: thread });
  expect(rs1.nativeThreadId).toBe(thread);
  expect(sessionOf(m)).toMatchObject({ id: s0.id, nativeThreadId: thread, brainGeneration: 2 });

  // ---- 恢复后的一轮：第一项是"上一轮被重启打断"，已确认送达的第一批不重发，没确认的插话原样重发 ----
  expect(rs1.messages.map((x) => x.via)).toEqual(["check", "turn"]);
  expect(rs1.turns).toHaveLength(1);
  const items = itemsIn(m, rs1.turns[0]!.text);
  expect(items[0]).toMatchObject({ kind: "platform_notice", body: RESTART_INTERRUPTED_TEXT });
  expect(items.filter((i) => i.delivery !== null)).toEqual([{ kind: "user_message", delivery: d2, body: "顺便看看下周的安排" }]);
  expect(rs1.turns[0]!.text).not.toContain(d1);
  // 重发的那一批和重启前插话的投递条目一样。
  const before = itemsIn(m, rs0.steers[0]!.text).filter((i) => i.delivery !== null);
  expect(before).toEqual([{ kind: "user_message", delivery: d2, body: "顺便看看下周的安排" }]);

  // 对话记录：第一批、恢复后的一批各一条 user 消息，各带自己的投递编号；通知只说一次。
  await settleAll(sc, fake);
  const users = messagesOf(m, s0.id).filter((x) => x.role === "user");
  expect(users.map((u) => itemsIn(m!, textOf(u)).filter((i) => i.delivery !== null).map((i) => i.delivery))).toEqual([[d1], [d2]]);
  expect(users.filter((u) => textOf(u).includes(RESTART_INTERRUPTED_TEXT))).toHaveLength(1);

  // 再发一句：普通的一批，不再带通知。
  const d3 = await tell(m, "好了吗");
  expect(sc.get("deliveries", d3).status).toBe("delivered");
  expect(rs1.turns).toHaveLength(2);
  expect(rs1.turns[1]!.text).not.toContain(RESTART_INTERRUPTED_TEXT);
  expect(fake.errors).toEqual([]);
});

test("127c 被打断的那一轮之后没有新的投递：重启后照样起进程、恢复，单独开一轮送\"上一轮被重启打断\"", async () => {
  let restarted = false;
  const fake = new FakeClaudeRunner({
    dotScript: (s) => {
      s.text(restarted ? "接着做。" : "先看看。");
      s.usage({ contextTokens: 20_000 });
      if (restarted) s.endTurn("completed");
    },
  });
  m = await claudeDotScenario({ fake });
  const { dotId } = m;
  const d1 = await tellNow(m, "把这周的周报理一理");
  await untilAll(m, "第一批送达、这一轮在跑", () => m!.sc.get("deliveries", d1).status === "delivered" && runnerSession(m!).activeTurnId !== null);
  const rs0 = runnerSession(m);
  restarted = true;
  m = await restartClaudeDot(m, true);
  await untilAll(m, "恢复后的一轮做完", () => runnerSession(m!) !== rs0 && runnerSession(m!).turns.length === 1 && m!.sc.get("dots", dotId).status === "idle");
  const rs1 = runnerSession(m);
  expect(rs1.params.resume).toEqual({ nativeThreadId: rs0.nativeThreadId });
  // 这一轮只有平台的通知（可能附状态更新），没有投递；第一批不重发。
  const items = itemsIn(m, rs1.turns[0]!.text);
  expect(items[0]).toMatchObject({ kind: "platform_notice", body: RESTART_INTERRUPTED_TEXT });
  expect(items.filter((i) => i.delivery !== null)).toEqual([]);
  expect(m.sc.find("dotTurns", { sessionId: sessionOf(m).id }).filter((t) => t.errorKind === null)).toHaveLength(1);
  // 再重启一次：最近的一轮正常结束了，不再送通知、不起进程。
  const spawns = fake.spawns.length;
  m = await restartClaudeDot(m, false);
  await settleAll(m.sc, fake);
  expect(fake.spawns.length).toBe(spawns);
  expect(rs1.turns).toHaveLength(1);
  expect(fake.errors).toEqual([]);
});

test("127b 重启后的 runner 说协议版本 1 → 被拒，Dot 进 error，提示重新安装；投递留着", async () => {
  const fake = new FakeClaudeRunner({
    dotScript: (s) => {
      s.text("好的。");
      s.usage({ contextTokens: 20_000 });
      s.endTurn("completed");
    },
  });
  m = await claudeDotScenario({ fake });
  const { dotId } = m;
  const d1 = await tell(m, "你好");
  expect(m.sc.get("deliveries", d1).status).toBe("delivered");
  const rs0 = runnerSession(m);

  // 条目里装的 runner 换成了旧的（只说协议 1）；OpenDots 重启。
  fake.options.initialize = { protocolVersion: 1 };
  m = await restartClaudeDot(m, false);
  const { sc } = m;
  const spawnsBefore = fake.spawns.length;
  const d2 = await tell(m, "在吗");
  await untilAll(m, "Dot 进入 error", () => sc.get("dots", dotId).status === "error");

  const dot = sc.get("dots", dotId);
  expect(dot.errorMessage).toContain("runner 版本不对，请在条目里重新安装");
  expect(dot.errorMessage).toContain("协议版本是 1");
  // 起了 runner、initialize 就被拒：没有开会话（假 runner 上还是重启前那个），进程结束；投递还等着。
  expect(fake.spawns.length).toBeGreaterThan(spawnsBefore);
  expect(runnerSession(m)).toBe(rs0);
  expect(sc.find("processes", { ownerKind: "dot", ownerId: dotId }).every((p) => p.status !== "running")).toBe(true);
  expect(sc.get("deliveries", d2).status).toBe("pending");
  const notes = sc.find("notifications", { kind: "dot_error" }).filter((n) => n.dotId === dotId);
  expect(notes).toHaveLength(1);
  expect(fake.errors).toEqual([]);
});
