// SPDX-License-Identifier: GPL-3.0-or-later
// 整体审查（m5 W）：Claude 大脑的 runner 进程在一轮中途意外退出，这一轮的输入已经确认送达 —— 运行时不重起、不恢复、不送通知，
// 你的话已经记成 delivered，却没人接着处理（直到你再发一句）。
// m5-spec 2.14（大脑进程意外退出：当前轮记 aborted，退避、重起并恢复）、4.10（进行中的那一轮：投递已经确认送达的不重发，
// 恢复后送一条平台通知"上一轮被重启打断，请接着处理"）。B 块第二阶段只给"平台重启"（startupBookkeeping）设了 interruptedNotice，
// onExited 只在有 pending 投递、补说明、reseedPending 时才退避重起。
// 假的只有 runner（FakeClaudeRunner）；驱动、运行时、/dot-mcp、核心都是真的。
import { afterEach, expect, test } from "vitest";
import { parseEnvelope } from "../../server/src/dot/compaction/envelope-items.ts";
import { RESTART_INTERRUPTED_TEXT } from "../../server/src/dot/external/content.ts";
import { FakeClaudeRunner } from "../src/index.ts";
import { claudeDotScenario, runnerSession, sessionOf, settleAll, tellNow, untilAll, type ClaudeDotScenario } from "./m5-b-claude-dot-helpers.ts";

let m: ClaudeDotScenario | null = null;
afterEach(async () => {
  await m?.sc.close();
  m = null;
});

test("review-m5w：Claude runner 在一轮中途崩了（输入已确认送达）→ 退避重起、恢复同一个会话，送\"上一轮被重启打断\"接着处理", async () => {
  let crashed = false;
  const fake = new FakeClaudeRunner({
    dotScript: (s) => {
      if (!crashed) {
        // 崩之前：说一句，这一轮不结束。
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
  const { sc, dotId, clock } = m;
  const s0 = sessionOf(m);
  const d1 = await tellNow(m, "把这周的周报理一理");
  await untilAll(m, "第一批送达、这一轮在跑", () => sc.get("deliveries", d1).status === "delivered" && runnerSession(m!).activeTurnId !== null);
  const rs0 = runnerSession(m);

  // runner 进程意外退出（不是平台重启）。
  crashed = true;
  rs0.crash();
  await sc.waitFor("进程退出、这一轮记 aborted", () => sc.find("dotTurns", { sessionId: s0.id }).some((t) => t.errorKind === "aborted"));
  for (let i = 0; i < 5; i++) {
    clock.advance(1_000);
    await settleAll(sc, fake);
  }

  // 这一轮记 aborted（大脑进程退出）。
  const turns = sc.find("dotTurns", { sessionId: s0.id }).sort((a, b) => (a.startedAt < b.startedAt ? -1 : 1));
  expect(turns[0]).toMatchObject({ purpose: "batch", errorKind: "aborted" });
  expect(turns[0]!.errorMessage).toContain("大脑进程退出");
  // 应该：重起 runner、恢复同一个 Claude 会话，开一轮送"上一轮被重启打断"，让大脑接着处理你的话（2.14、4.10）。
  const rs1 = runnerSession(m);
  expect(rs1).not.toBe(rs0);
  expect(rs1.params.resume).toEqual({ nativeThreadId: rs0.nativeThreadId });
  expect(rs1.turns).toHaveLength(1);
  const items = parseEnvelope(rs1.turns[0]!.text, s0.nonce).items;
  expect(items[0]).toMatchObject({ kind: "platform_notice", body: RESTART_INTERRUPTED_TEXT });
  expect(sc.get("dots", dotId).status).toBe("idle");
});
