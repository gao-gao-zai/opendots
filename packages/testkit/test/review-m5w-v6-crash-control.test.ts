// SPDX-License-Identifier: GPL-3.0-or-later
// 独立核对 M5W-CLAUDE-CRASH-NO-RESUME：runner 崩溃（输入已确认送达）后，等多久都不重起；Dot 空闲、没有活着的进程；
// 你再发一句时才重起恢复，而且那一轮里没有"上一轮被重启打断"的通知（对照：假环境能重起恢复）。
import { afterEach, expect, test } from "vitest";
import { parseEnvelope } from "../../server/src/dot/compaction/envelope-items.ts";
import { RESTART_INTERRUPTED_TEXT } from "../../server/src/dot/external/content.ts";
import { FakeClaudeRunner } from "../src/index.ts";
import { claudeDotScenario, runnerSession, sessionOf, settleAll, tell, tellNow, untilAll, type ClaudeDotScenario } from "./m5-b-claude-dot-helpers.ts";

let m: ClaudeDotScenario | null = null;
afterEach(async () => {
  await m?.sc.close();
  m = null;
});

test("v6 对照：崩溃后长时间不重起；再发一句才恢复，且没有打断通知", async () => {
  let crashed = false;
  const fake = new FakeClaudeRunner({
    dotScript: (s) => {
      if (!crashed) {
        s.text("先看看这周的事。");
        return;
      }
      s.text("好。");
      s.endTurn("completed");
    },
  });
  m = await claudeDotScenario({ fake });
  const { sc, dotId, clock } = m;
  const s0 = sessionOf(m);
  const d1 = await tellNow(m, "把这周的周报理一理");
  await untilAll(m, "送达", () => sc.get("deliveries", d1).status === "delivered" && runnerSession(m!).activeTurnId !== null);
  const rs0 = runnerSession(m);
  crashed = true;
  rs0.crash();
  await sc.waitFor("aborted", () => sc.find("dotTurns", { sessionId: s0.id }).some((t) => t.errorKind === "aborted"));
  for (let i = 0; i < 20; i++) {
    clock.advance(60_000);
    await settleAll(sc, fake);
  }
  // 现状：20 分钟后仍没重起，没进程在跑，Dot idle，没新轮次。
  const running = sc.find("processes", { ownerKind: "dot", ownerId: dotId }).filter((p) => p.status === "running");
  const stillSame = runnerSession(m) === rs0;
  const turnsAfterCrash = sc.find("dotTurns", { sessionId: s0.id }).length;
  // 再发一句：能重起、恢复（假环境可以重起）。
  await tell(m, "怎么样了？");
  const rs1 = runnerSession(m);
  const resumed = rs1 !== rs0 && rs1.resumed;
  const items = rs1.turns[0] ? parseEnvelope(rs1.turns[0].text, s0.nonce).items : [];
  const hasNotice = items.some((it) => (it as { kind?: string; body?: string }).kind === "platform_notice" && (it as { body?: string }).body === RESTART_INTERRUPTED_TEXT);
  console.log(JSON.stringify({ running: running.length, stillSame, turnsAfterCrash, resumed, hasNotice, kinds: items.map((i) => (i as { kind?: string }).kind) }));
  expect(resumed).toBe(true);
  // 期望：崩溃后主动重起；现状下这里失败
  expect(stillSame).toBe(false);
});
