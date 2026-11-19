// SPDX-License-Identifier: GPL-3.0-or-later
// 场景 123（m5-spec 12.4，B 块）：Claude Dot 运行中：你的消息用 `next` 插话；同一批里的 Agent 汇报等这一轮结束，作为新的一轮送入。
// 对应 m5-spec 2.8 的表（一轮进行中可以插话；steerSources 不含的来源留到这一轮结束）、4.5（Claude 的能力：steerSources 只有
// user）、4.6（插话 priority next、带 client_composed；送达看 delivered）。
// Dot 在第一轮里经 /dot-mcp 派一个 Codex Agent（场景自带的 FakeCodex）；Agent 交汇报时 Dot 的这一轮还没结束，你接着发一句：
// 两条投递在同一个合并窗口里，成了同一批。假的只有 Claude runner 和 Codex Agent；驱动、运行时、/dot-mcp、核心都是真的。
import { afterEach, expect, test } from "vitest";
import { parseEnvelope } from "../../server/src/dot/compaction/envelope-items.ts";
import { FakeClaudeRunner } from "../src/index.ts";
import { claudeDotScenario, messagesOf, runnerSession, sdkText, sessionOf, settleAll, tellNow, textOf, untilAll, type ClaudeDotScenario } from "./m5-b-claude-dot-helpers.ts";

let m: ClaudeDotScenario | null = null;
afterEach(async () => {
  await m?.sc.close();
  m = null;
});

/** 一段输入里的投递条目：种类和投递编号。 */
function itemsIn(c: ClaudeDotScenario, text: string): { kind: string; delivery: string | null }[] {
  return parseEnvelope(text, sessionOf(c).nonce).items.map((i) => ({ kind: i.kind, delivery: i.attrs.delivery ?? null }));
}

test("123 Claude Dot 一轮进行中：你的消息用 next 插话；同一批里的 Agent 汇报等这一轮结束，作为新的一轮送入", async () => {
  let workspaceId = "";
  const fake = new FakeClaudeRunner({
    dotScript: async (s, t) => {
      if (t.index === 0) {
        // 第一轮：派一个只读的 Codex Agent，说一句，不结束（等测试结束这一轮）。
        await s.callTool("agent_spawn", { title: "读仓库", brief: "读一下仓库，弄清结构。完成后用 submit_report 汇报。", workspaceId, preset: "read_only" });
        s.text("派了一个 Agent 去读仓库。");
        s.usage({ contextTokens: 22_000 });
        return;
      }
      s.text("收到汇报。");
      s.usage({ contextTokens: 23_000 });
      s.endTurn("completed");
    },
  });
  m = await claudeDotScenario({
    fake,
    scenario: {
      // Codex Agent：交汇报、结束这一轮。
      script: async (sess) => {
        await sess.submitReport({ status: "done", summary: "仓库结构看完了" });
        sess.endTurn("completed");
      },
    },
  });
  const { sc, dotId } = m;
  workspaceId = sc.find("workspaces", { kind: "project_root" })[0]!.id;

  const d1 = await tellNow(m, "派个人看看仓库");
  // 等 Agent 交了汇报（给这个 Dot 的投递，还没发：合并窗口没过）。
  await untilAll(m, "Agent 的汇报到了", () => sc.find("deliveries", { dotId, kind: "agent_report" }).length === 1);
  const rs = runnerSession(m);
  expect(rs.turns).toHaveLength(1);
  expect(rs.activeTurnId).toBe(rs.turns[0]!.turnId);
  expect(sc.get("deliveries", d1).status).toBe("delivered");
  const report = sc.find("deliveries", { dotId, kind: "agent_report" })[0]!;
  expect(report).toMatchObject({ source: "agent", status: "pending" });

  // 你接着发一句：和汇报落在同一个合并窗口里，成了同一批。
  const d2 = await tellNow(m, "顺便看看有没有测试");
  await untilAll(m, "你的消息插进这一轮", () => rs.steers.length === 1);

  // ---- 你的消息用 next 插话（带 client_composed），汇报不在里面 ----
  const steer = rs.messages.find((x) => x.via === "steer")!;
  expect(steer.message).toMatchObject({ priority: "next", client_composed: true });
  expect(rs.steers[0]!.turnId).toBe(rs.turns[0]!.turnId);
  expect(itemsIn(m, rs.steers[0]!.text).filter((i) => i.delivery !== null)).toEqual([{ kind: "user_message", delivery: d2 }]);
  expect(sdkText(steer.message)).toBe(rs.steers[0]!.text);
  // 插话还没进 CLI 的上下文（next：等当前工具结束），不算送达；汇报还在等。
  expect(sc.get("deliveries", d2).status).not.toBe("delivered");
  expect(sc.get("deliveries", report.id).status).toBe("pending");
  expect(rs.turns).toHaveLength(1);

  // ---- 这一轮结束：插话先送达，汇报作为新的一轮送入 ----
  rs.endTurn("completed");
  await untilAll(m, "汇报作为新的一轮送入", () => rs.turns.length === 2 && sc.get("deliveries", report.id).status === "delivered");
  expect(sc.get("deliveries", d2).status).toBe("delivered");
  expect(rs.steers).toHaveLength(1);
  const second = rs.turns[1]!;
  expect(itemsIn(m, second.text).filter((i) => i.delivery !== null)).toEqual([{ kind: "agent_report", delivery: report.id }]);
  expect(rs.messages.filter((x) => x.via === "turn").every((x) => x.message.client_composed === true && x.message.priority === undefined)).toBe(true);

  // 对话记录：第一批、插话、汇报各一条 user 消息，带各自的投递编号。
  await settleAll(sc, fake);
  const users = messagesOf(m, sessionOf(m).id).filter((x) => x.role === "user");
  const delivered = (x: (typeof users)[number]): (string | null)[] =>
    itemsIn(m!, textOf(x))
      .filter((i) => i.delivery !== null)
      .map((i) => i.delivery);
  expect(users.map(delivered)).toEqual([[d1], [d2], [report.id]]);
  // 记两轮（插话不算一轮），Dot 回到 idle。
  expect(sc.find("dotTurns", { sessionId: sessionOf(m).id })).toHaveLength(2);
  expect(sc.get("dots", dotId).status).toBe("idle");
  expect(fake.errors).toEqual([]);
});

test("123b 汇报先到（单独一批，留到这一轮结束），你随后的消息照样用 next 插进这一轮", async () => {
  let workspaceId = "";
  const fake = new FakeClaudeRunner({
    dotScript: async (s, t) => {
      if (t.index === 0) {
        await s.callTool("agent_spawn", { title: "读仓库", brief: "读一下仓库，弄清结构。完成后用 submit_report 汇报。", workspaceId, preset: "read_only" });
        s.usage({ contextTokens: 22_000 });
        return;
      }
      s.usage({ contextTokens: 23_000 });
      s.endTurn("completed");
    },
  });
  m = await claudeDotScenario({
    fake,
    scenario: {
      script: async (sess) => {
        await sess.submitReport({ status: "done", summary: "仓库结构看完了" });
        sess.endTurn("completed");
      },
    },
  });
  const { sc, dotId } = m;
  workspaceId = sc.find("workspaces", { kind: "project_root" })[0]!.id;
  await tellNow(m, "派个人看看仓库");
  await untilAll(m, "Agent 的汇报到了", () => sc.find("deliveries", { dotId, kind: "agent_report" }).length === 1);
  const report = sc.find("deliveries", { dotId, kind: "agent_report" })[0]!;
  // 合并窗口过了：这一批只有汇报，Claude 不收 Agent 的插话，留到这一轮结束。
  m.clock.advance(sc.app.store.settings().executor.steerMergeWindowMs);
  await settleAll(sc, fake);
  const rs = runnerSession(m);
  expect(rs.steers).toHaveLength(0);
  expect(sc.get("deliveries", report.id).status).toBe("pending");
  // 你随后发一句：照样插进这一轮（2.8：只有 steerSources 不含的来源留到这一轮结束）。
  const d2 = await tellNow(m, "顺便看看有没有测试");
  await untilAll(m, "你的消息插进这一轮", () => rs.steers.length === 1);
  expect(itemsIn(m, rs.steers[0]!.text).filter((i) => i.delivery !== null)).toEqual([{ kind: "user_message", delivery: d2 }]);
  rs.endTurn("completed");
  await untilAll(m, "汇报作为新的一轮送入", () => rs.turns.length === 2 && sc.get("deliveries", report.id).status === "delivered");
  expect(sc.get("deliveries", d2).status).toBe("delivered");
  expect(itemsIn(m, rs.turns[1]!.text).filter((i) => i.delivery !== null)).toEqual([{ kind: "agent_report", delivery: report.id }]);
  expect(fake.errors).toEqual([]);
});
