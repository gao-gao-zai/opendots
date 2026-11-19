// SPDX-License-Identifier: GPL-3.0-or-later
// 独立核对 M5W-ONESHOT-NOT-STOPPED-ON-PAUSE：暂停前在跑的那个进程就是一次性摘要的短命 runner（会话 runner 已经关了）。
// 审查时记的是现状（暂停后它还在跑、代理令牌还有效、放开闸门才结束）；修好以后改成核对修好的样子：暂停时它就结束，令牌作废。
import { afterEach, expect, test } from "vitest";
import { FakeClaudeRunner } from "../src/index.ts";
import { claudeDotScenario, restartClaudeDot, runnerSession, sessionOf, tell, tellNow, type ClaudeDotScenario } from "./m5-b-claude-dot-helpers.ts";

let m: ClaudeDotScenario | null = null;
let release: (() => void) | null = null;
afterEach(async () => {
  release?.();
  release = null;
  await m?.sc.close();
  m = null;
});

async function poll(what: string, cond: () => boolean, timeoutMs = 20_000): Promise<void> {
  const until = Date.now() + timeoutMs;
  while (!cond()) {
    if (Date.now() > until) throw new Error(`等不到：${what}`);
    await new Promise((r) => setTimeout(r, 20));
  }
}

test("v6 对照：暂停前剩下的进程就是一次性摘要的 runner；暂停时它结束，令牌作废", async () => {
  const hold = new Promise<void>((r) => (release = r));
  const fake = new FakeClaudeRunner({
    dotScript: (s) => {
      s.text("收到。");
      s.endTurn("completed");
    },
    oneshot: async () => {
      await hold;
      return { text: "在办：周报。" };
    },
  });
  m = await claudeDotScenario({ fake });
  await tell(m, "周报按项目分节写");
  const thread0 = runnerSession(m).nativeThreadId;
  fake.loseTranscript(thread0);
  m = await restartClaudeDot(m, true);
  const { sc, dotId } = m;
  await tellNow(m, "周报写到哪了？");
  await poll("一次性摘要开始跑", () => fake.oneshots.length === 1);
  await sc.waitFor("summarizing", () => sc.find("dotCompactions", { dotId }).some((c) => c.status === "summarizing"));
  const running = () => sc.find("processes", { ownerKind: "dot", ownerId: dotId }).filter((p) => p.status === "running");
  const before = running().map((p) => p.id);
  const openSessions = fake.dotSessions.filter((s) => s.dotId === dotId && !s.closed).length;
  await sc.run("user", { type: "dot.pause", payload: { dotId } });
  await sc.settle();
  await new Promise((r) => setTimeout(r, 1000));
  const after = running().map((p) => p.id);
  const token = fake.oneshots[0]!.params.modelApi?.token ?? null;
  const tokenValid = token ? sc.app.proxyTokens.lookup(token) !== null : null;
  release!();
  release = null;
  await poll("放开闸门后进程结束", () => running().length === 0, 10_000).catch(() => undefined);
  const afterRelease = running().length;
  console.log(JSON.stringify({ before, openSessions, after, tokenValid, afterRelease, session: sessionOf(m).id }));
  expect(sc.get("dots", dotId).status).toBe("paused");
  expect(openSessions).toBe(0);
  expect(before).toHaveLength(1);
  expect(afterRelease).toBe(0);
  // 暂停时就结束，令牌作废（审查时这两条不成立）。
  expect(after).toHaveLength(0);
  expect(tokenValid).toBe(false);
});
