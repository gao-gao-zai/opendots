// SPDX-License-Identifier: GPL-3.0-or-later
// 场景 99（m4-spec 2.4、12.5）：额度受限按条目的账号算，只挡这个条目的 Agent。
// - Codex 的账号受限（limit.reached 带恢复时间）：Codex 的新 Agent 排队（account_limited），
//   同一时间 DeepSeek Harness 的 Agent 照常派、照常跑完，排队原因里从来没有 account_limited；
// - DeepSeek Harness 这一轮因为欠费失败（JSON-RPC 错误"Insufficient Balance"，adapter-acp 按文本认成额度用尽）：
//   这个 Agent 受限，记在 dsh 条目自己的账号 acc:acp:deepseek-harness 上，不碰 Codex 的账号；
// - Codex 的受限到期后，Codex 的 Agent 自动续跑、排队的新 Agent 启动；dsh 那个没有恢复时间，不自动续跑。
import { afterEach, expect, test } from "vitest";
import { ManualClock, type FakeAgentSession, type FakeTurn, type Scenario, type TurnScript } from "../src/index.ts";
import { DEEPSEEK_HARNESS_RUNTIME_ID, answerSpawn, createM4Scenario, dotSpawn, enableDsh, waitUntil, type M4Scenario } from "./m4-rules-helpers.ts";

const MIN = 60_000;
const CODEX_ACCOUNT = "acc:codex:default";
const DSH_ACCOUNT = "acc:acp:deepseek-harness";

let m: M4Scenario | null = null;
afterEach(async () => {
  await m?.sc.close();
  m = null;
});

/** 这个 Agent 排队时出现过的原因（按事件顺序）。 */
function queuedReasonsOf(sc: Scenario, agentId: string): string[] {
  return sc
    .events("agent.updated")
    .map((e) => e.payload as { id: string; queuedReason: string | null })
    .filter((p) => p.id === agentId && p.queuedReason !== null)
    .map((p) => p.queuedReason!);
}

function turnKinds(sc: Scenario, agentId: string): string[] {
  return sc
    .find("agentTurns", { agentId })
    .sort((x, y) => x.ordinal - y.ordinal)
    .map((t) => t.kind);
}

async function finishWithReport(sess: FakeAgentSession, summary: string): Promise<void> {
  sess.message(summary);
  await sess.submitReport({ status: "done", summary });
  sess.endTurn("completed");
}

test("场景 99：Codex 的账号受限只挡 Codex 的 Agent，dsh 照常派；dsh 欠费只记在 dsh 自己的账号上", async () => {
  const clock = new ManualClock();
  let resetAt = "";
  const codexTurns = new Map<string, number>();
  const title = (agentId: string) => m!.sc.app.store.get("agents", agentId)?.title ?? "";
  const codexScript: TurnScript = async (sess) => {
    const id = sess.input.agentId;
    const n = codexTurns.get(id) ?? 0;
    codexTurns.set(id, n + 1);
    if (title(id) === "重构" && n === 0) {
      // Codex 的账号到了上限，60 分钟后恢复；这一轮由测试来结束（因额度失败）。
      resetAt = new Date(clock.peekMs() + 60 * MIN).toISOString();
      sess.emit({ type: "limit.reached", resetsAt: resetAt, message: "You've hit your usage limit." });
      return;
    }
    await finishWithReport(sess, `${title(id)}做完了`);
  };
  m = await createM4Scenario({
    clock,
    script: codexScript,
    acp: {
      agent: (ctx) => ({
        prompt: async (t: FakeTurn) => {
          const id = ctx.spec.agentId!;
          // dsh（经 DeepSeek 接口）欠费：智能体回 JSON-RPC 错误，文本里带"Insufficient Balance"。
          if (title(id) === "dsh 欠费") throw new Error("Insufficient Balance: 账户余额不足");
          await t.chunk("整理好了。", "m-1");
          await m!.acp.submitReport(id, { summary: "dsh 整理好了" });
          return "end_turn";
        },
      }),
    },
  });
  const { sc } = m;
  await enableDsh(m);

  // ---- Codex 的账号受限 ----
  const refactor = (await dotSpawn(sc, { title: "重构", preset: "read_only" })).agentId!;
  await waitUntil(m, "Codex 的账号记下受限到几点", () => sc.get("accounts", CODEX_ACCOUNT).limitedUntil === resetAt);
  expect(sc.get("agents", refactor).status).toBe("running");

  // Codex 的新 Agent 排队，原因是账号受限。
  const docs = (await dotSpawn(sc, { title: "写文档", preset: "read_only" })).agentId!;
  expect(sc.get("agents", docs)).toMatchObject({ status: "queued", queuedReason: "account_limited" });
  expect(sc.codex.session(docs)).toBeNull();

  // ---- 同一时间，dsh 的 Agent 照常派、照常跑完 ----
  const tidy = await dotSpawn(sc, { title: "dsh 整理", agent: "deepseek-harness" });
  expect(tidy.queuedReason).toBe("spawn_approval");
  await answerSpawn(sc, tidy.approvalRequestId!, "approve");
  await waitUntil(m, "dsh 的 Agent 跑完", () => sc.get("agents", tidy.agentId!).status === "completed");
  expect(queuedReasonsOf(sc, tidy.agentId!)).not.toContain("account_limited");
  expect(sc.get("agents", tidy.agentId!).accountId).toBe(DSH_ACCOUNT);
  // dsh 的账号不受 Codex 的影响。
  expect(sc.get("accounts", DSH_ACCOUNT)).toMatchObject({ runtimeId: DEEPSEEK_HARNESS_RUNTIME_ID, driver: "acp", limitedUntil: null });
  // Codex 那个还排着。
  expect(sc.get("agents", docs)).toMatchObject({ status: "queued", queuedReason: "account_limited" });

  // 重构这一轮因额度失败：进入 limited，恢复时间就是 Codex 账号的受限时间。
  const sess = sc.codex.session(refactor)!;
  sess.message("额度用完了。");
  sess.endTurn("failed", { kind: "usage_limit", message: "You've hit your usage limit." });
  await waitUntil(m, "重构受限", () => sc.get("agents", refactor).status === "limited");
  expect(sc.get("agents", refactor).limited?.resumeAt).toBe(resetAt);

  // ---- dsh 欠费：只记在 dsh 自己的账号上 ----
  const broke = await dotSpawn(sc, { title: "dsh 欠费", agent: "deepseek-harness" });
  await answerSpawn(sc, broke.approvalRequestId!, "approve");
  await waitUntil(m, "dsh 欠费的 Agent 受限", () => sc.get("agents", broke.agentId!).status === "limited");
  const brokeTurn = sc.find("agentTurns", { agentId: broke.agentId! }).at(-1)!;
  expect(brokeTurn).toMatchObject({ status: "failed", endKind: "usage_limit" });
  expect(brokeTurn.failure?.message).toContain("Insufficient Balance");
  // dsh 的额度信号没有恢复时间：这个 Agent 不设自动续跑，dsh 的账号记下这次受限的原文。
  expect(sc.get("agents", broke.agentId!).limited?.resumeAt).toBeNull();
  const dshAcc = sc.get("accounts", DSH_ACCOUNT);
  expect(dshAcc.limitedUntil).toBeNull();
  expect(JSON.stringify(dshAcc.lastSnapshot?.raw)).toContain("Insufficient Balance");
  // Codex 的账号没被 dsh 的欠费改动：受限时间、最近的快照都还是 Codex 自己的。
  const codexAcc = sc.get("accounts", CODEX_ACCOUNT);
  expect(codexAcc.limitedUntil).toBe(resetAt);
  expect(JSON.stringify(codexAcc.lastSnapshot?.raw)).not.toContain("Insufficient Balance");
  expect(sc.find("notifications", { kind: "agent_limited_no_reset", agentId: broke.agentId! })).toHaveLength(1);
  expect(sc.find("notifications", { kind: "agent_limited_no_reset", agentId: refactor })).toHaveLength(0);

  // ---- Codex 的受限到期：Codex 的 Agent 自动续跑，排队的新 Agent 启动；dsh 那个不动 ----
  await sc.advance(61 * MIN);
  await waitUntil(m, "Codex 的两个都做完", () => [refactor, docs].every((id) => sc.get("agents", id).status === "completed"));
  expect(turnKinds(sc, refactor)).toEqual(["brief", "limit_resume"]);
  expect(turnKinds(sc, docs)).toEqual(["brief"]);
  expect(queuedReasonsOf(sc, docs)).toContain("account_limited");
  expect(sc.get("accounts", CODEX_ACCOUNT).limitedUntil).toBeNull();
  expect(sc.get("agents", broke.agentId!).status).toBe("limited");
  expect(turnKinds(sc, broke.agentId!)).toEqual(["brief"]);
});
