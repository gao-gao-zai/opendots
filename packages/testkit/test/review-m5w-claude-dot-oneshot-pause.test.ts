// SPDX-License-Identifier: GPL-3.0-or-later
// 整体审查（m5 W）：恢复失败（会话记录不在）的接替里，一次性摘要的短命 runner（oneshot.run，B 块第二阶段的 driver.summarize）在跑，
// 你暂停了 Dot —— 压缩停在 summarizing，可那个 runner 进程不结束，接着等（最长 dotBrain.summaryTimeoutSec，默认 300 秒），
// 它的模型请求照样发出去、照样花钱（不开会话，没有 live，暂停时 closeLive 也吊销不到它的代理令牌）。
// m5-spec 2.13（"Dot 暂停、删除、换大脑、会话被接替、服务停止时，结束进程"；"第二层兜底的一次性摘要，Claude 另起一个短命 runner，
// 归属也是这个 Dot"）、2.14（暂停都 interrupt()）、2.12（暂停了不等摘要，停在 summarizing）。
// 假的只有 runner（FakeClaudeRunner，oneshot 停在闸门上）；驱动、进程管理器、运行时、核心都是真的。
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

test("review-m5w：恢复失败的接替里一次性摘要还在跑，你暂停 Dot → 摘要的短命 runner 进程要结束", async () => {
  const hold = new Promise<void>((r) => (release = r));
  const fake = new FakeClaudeRunner({
    dotScript: (s) => {
      s.text("收到。");
      s.usage({ contextTokens: 20_000 });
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
  const s0 = sessionOf(m);
  // 会话记录没了；OpenDots 崩溃重启；你再发一句 → 恢复失败 → 接替，一次性摘要开始跑（停在闸门上）。
  fake.loseTranscript(thread0);
  m = await restartClaudeDot(m, true);
  const { sc, dotId } = m;
  await tellNow(m, "周报写到哪了？");
  await poll("一次性摘要开始跑", () => fake.oneshots.length === 1);
  await sc.waitFor("压缩停在 summarizing", () => sc.find("dotCompactions", { dotId }).some((c) => c.status === "summarizing"));
  const running = () => sc.find("processes", { ownerKind: "dot", ownerId: dotId }).filter((p) => p.status === "running");
  expect(running()).toHaveLength(1);

  // 你暂停 Dot。
  await sc.run("user", { type: "dot.pause", payload: { dotId } });
  await sc.settle();
  expect(sc.get("dots", dotId).status).toBe("paused");
  // 压缩停在 summarizing（不算失败），会话没换。
  expect(sc.find("dotCompactions", { dotId })[0]).toMatchObject({ status: "summarizing" });
  expect(sessionOf(m).id).toBe(s0.id);
  // 应该：这个 Dot 的大脑进程（包括一次性摘要的短命 runner）都结束了（2.13）。
  await new Promise((r) => setTimeout(r, 500));
  expect(running()).toHaveLength(0);
});
