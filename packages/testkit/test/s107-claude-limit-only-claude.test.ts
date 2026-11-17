// SPDX-License-Identifier: GPL-3.0-or-later
// 场景 107（m4-spec 12.5）：Claude 的额度错误只把 Claude 条目的账号标为受限，Codex 的 Agent 照常排。
// 账号按 Agent 所在的条目算（2.4）：rt:claude → acc:claude，rt:codex → acc:codex:default。
// 漏掉一处（newAgentRecord、ensureAccount、ingest 的 limit.reached、enterLimited、schedule 的排队判断），
// Claude 的额度错误就会把所有 Codex Agent 也挡住。错误按 5.8 的表由 runner 映射：
// - 订阅登录的 rate_limit（有 rate_limit_event）：带重置时间的 limit.reached，再 failed {kind: usage_limit}；
// - API 密钥的 billing_error：limit.reached（没有重置时间），再 failed {kind: usage_limit}。
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { CLAUDE_RUNTIME_ID, CODEX_RUNTIME_ID, accountIdFor } from "@opendots/contracts";
import { afterEach, expect, test } from "vitest";
import type { ClaudeTurnScript, FakeAgentSession, ManualClock, Scenario, TurnScript } from "../src/index.ts";
import { claudeScenario, enableClaude, settleAll, spawnClaude, untilAll, type SpawnResult } from "./m4-claude-helpers.ts";

const MIN = 60_000;
const CLAUDE_ACC = accountIdFor(CLAUDE_RUNTIME_ID);
const CODEX_ACC = accountIdFor(CODEX_RUNTIME_ID);

let s: Scenario | null = null;
afterEach(async () => {
  await s?.close();
  s = null;
});

function cur(): Scenario {
  if (!s) throw new Error("场景还没建好");
  return s;
}

function titleOf(agentId: string): string {
  return cur().get("agents", agentId).title;
}

async function finishWithReport(sess: { message(t: string): unknown; submitReport(r: { summary: string }): Promise<unknown>; endTurn(): void }, summary: string): Promise<void> {
  sess.message(summary);
  await sess.submitReport({ summary });
  sess.endTurn();
}

/** Codex 的脚本：「统计」第一轮停在 running，由测试推进；别的 Agent 一轮做完交汇报。 */
const codexScript: TurnScript = async (sess: FakeAgentSession, turn) => {
  if (titleOf(sess.input.agentId) === "统计" && turn.index === 0) {
    sess.message("开始统计");
    return;
  }
  await finishWithReport(sess, `${titleOf(sess.input.agentId)}做完了`);
};

/** Dot 派一个 Codex Agent（不填 agent，用默认条目 rt:codex；只读、不联网，不用批准）。 */
async function spawnCodex(sc: Scenario, title: string): Promise<SpawnResult> {
  const r = await sc.dotTool<SpawnResult>("agent_spawn", {
    title,
    brief: `${title}。完成后用 submit_report 汇报。`,
    workspaceId: sc.find("workspaces", { kind: "project_root" })[0]!.id,
    preset: "read_only",
  });
  expect(r.approvalRequestId).toBeNull();
  expect(r.agent).toBeUndefined();
  return r;
}

/** 这个 Agent 排队时出现过的原因（按事件顺序）。 */
function queuedReasonsOf(sc: Scenario, agentId: string): string[] {
  return sc
    .events("agent.updated")
    .map((e) => e.payload as { id: string; queuedReason: string | null })
    .filter((p) => p.id === agentId && p.queuedReason !== null)
    .map((p) => p.queuedReason!);
}

function later(clock: ManualClock, ms: number): string {
  return new Date(clock.peekMs() + ms).toISOString();
}

test("场景 107：订阅登录的 Claude 撞上额度：只有 acc:claude 受限，正在跑和新派的 Codex Agent 照常；新派的 Claude Agent 排队，到时间续跑", async () => {
  let resetAt = "";
  // Claude 的脚本：「写文档」第一轮撞上额度（runner 先发 limit.reached 再按 usage_limit 结束这一轮），续跑那轮做完；别的一轮做完。
  const claudeScript: ClaudeTurnScript = async (sess, turn) => {
    const title = titleOf(sess.agentId);
    if (title === "写文档" && cur().find("agentTurns", { agentId: sess.agentId }).length === 1) {
      sess.message("写到一半");
      sess.limit("Claude 额度已达上限：rate_limit", resetAt);
      return;
    }
    await finishWithReport(sess, `${title}做完了：${turn.text.slice(0, 12)}`);
  };
  const made = await claudeScenario({ script: claudeScript, scenario: { script: codexScript } });
  s = made.sc;
  const { sc, fake } = made;
  const clock = sc.clock!;
  resetAt = later(clock, 30 * MIN);

  // 你把内置 Claude 条目换成订阅登录（条目自己的配置目录）并启用；检测走假 runner，要求有 tokenSource（5.6）。
  const configDir = join(sc.root, "claude-subscription");
  mkdirSync(configDir, { recursive: true });
  await sc.run("user", { type: "runtime.update", payload: { runtimeId: CLAUDE_RUNTIME_ID, enabled: true, claude: { auth: "subscription", configDir, executable: null } } });
  await untilAll(sc, fake, "Claude 条目可用", () => sc.get("agentRuntimes", CLAUDE_RUNTIME_ID).status.state === "ready");
  expect(fake.probes.at(-1)).toMatchObject({ auth: "subscription", configDir });

  // 一个 Codex Agent 在跑。
  const codexA = await spawnCodex(sc, "统计");
  await untilAll(sc, fake, "Codex Agent 在跑", () => sc.get("agents", codexA.agentId).status === "running");
  expect(sc.get("agents", codexA.agentId).accountId).toBe(CODEX_ACC);

  // Claude Agent 撞上额度。
  const { agentId: claudeA, sess } = await spawnClaude(sc, fake, { title: "写文档" });
  expect(sc.get("agents", claudeA).accountId).toBe(CLAUDE_ACC);
  expect(sess.params).toMatchObject({ auth: "subscription", configDir, modelApi: null });
  await untilAll(sc, fake, "Claude Agent 受限", () => sc.get("agents", claudeA).status === "limited");

  // 只有 Claude 条目的账号受限，受限到重置时间；Codex 的账号没动。
  const claudeAcc = sc.get("accounts", CLAUDE_ACC);
  expect(claudeAcc.limitedUntil).toBe(resetAt);
  expect(claudeAcc.runtimeId).toBe(CLAUDE_RUNTIME_ID);
  expect(claudeAcc.driver).toBe("claude");
  const codexAcc = sc.get("accounts", CODEX_ACC);
  expect(codexAcc.limitedUntil).toBeNull();
  expect(codexAcc.lastSnapshot).toBeNull();
  const limitedTurn = sc.find("agentTurns", { agentId: claudeA })[0]!;
  expect(limitedTurn).toMatchObject({ status: "failed", endKind: "usage_limit" });
  expect(sc.get("agents", claudeA).limited?.resumeAt).toBe(resetAt);
  const limitedMsgs = sc.deliveries({ kind: "agent_limited" });
  expect(limitedMsgs.map((d) => d.agentId)).toEqual([claudeA]);
  expect(limitedMsgs[0]!.text).toContain(resetAt);

  // 正在跑的 Codex Agent 不受影响：照常跑完、交汇报。
  expect(sc.get("agents", codexA.agentId).status).toBe("running");
  const codexSess = sc.codex.session(codexA.agentId)!;
  await finishWithReport(codexSess, "统计做完了");
  await untilAll(sc, fake, "Codex Agent 做完", () => sc.get("agents", codexA.agentId).status === "completed");

  // 受限期间新派的 Codex Agent 照常启动、做完，从没因为账号受限排队。
  const codexB = await spawnCodex(sc, "再统计");
  await untilAll(sc, fake, "新的 Codex Agent 做完", () => sc.get("agents", codexB.agentId).status === "completed");
  expect(queuedReasonsOf(sc, codexB.agentId)).not.toContain("account_limited");

  // 受限期间新派的 Claude Agent：你批准后因为 acc:claude 受限排队，不起进程。
  const claudeB = await sc.dotTool<SpawnResult>("agent_spawn", {
    title: "写测试",
    brief: "写测试。完成后用 submit_report 汇报。",
    workspaceId: sc.find("workspaces", { kind: "project_root" })[0]!.id,
    preset: "workspace_write",
    agent: "claude",
  });
  await sc.run("user", { type: "request.respond", payload: { requestId: claudeB.approvalRequestId!, by: "user", optionId: "approve", text: null } });
  await settleAll(sc, fake);
  expect(sc.get("agents", claudeB.agentId)).toMatchObject({ status: "queued", queuedReason: "account_limited" });
  expect(fake.session(claudeB.agentId)).toBeNull();

  // 到了重置时间：受限的 Claude Agent 自动续跑一次，排队的 Claude Agent 启动；Codex 那边什么都没变。
  await sc.advance(31 * MIN);
  await untilAll(
    sc,
    fake,
    "两个 Claude Agent 都做完",
    () => sc.get("agents", claudeA).status === "completed" && sc.get("agents", claudeB.agentId).status === "completed",
  );
  const resumes = sc.find("agentTurns", { agentId: claudeA }).filter((t) => t.kind === "limit_resume");
  expect(resumes).toHaveLength(1);
  expect(resumes[0]!.status).toBe("completed");
  expect(queuedReasonsOf(sc, claudeB.agentId)).toContain("account_limited");
  expect(sc.get("accounts", CODEX_ACC).limitedUntil).toBeNull();
  expect(sc.deliveries({ kind: "agent_limited" }).map((d) => d.agentId)).toEqual([claudeA]);
  expect(fake.errors).toEqual([]);
  expect(sc.codex.errors).toEqual([]);
});

test("场景 107：API 密钥的 Claude 计费出错（billing_error，没有重置时间）：Claude Agent 受限、不自动续跑；Codex 的账号没动，Codex Agent 照常派", async () => {
  const claudeScript: ClaudeTurnScript = (sess) => {
    sess.message("要开始了");
    // billing_error：limit.reached 不带重置时间，再按 usage_limit 结束这一轮（5.8）。
    sess.limit("Claude 账户额度或计费出错：credit balance is too low", null);
  };
  const made = await claudeScenario({ script: claudeScript, scenario: { script: codexScript } });
  s = made.sc;
  const { sc, fake } = made;
  await enableClaude(sc, fake);

  const { agentId: claudeA } = await spawnClaude(sc, fake, { title: "写文档" });
  await untilAll(sc, fake, "Claude Agent 受限", () => sc.get("agents", claudeA).status === "limited");
  expect(sc.get("agents", claudeA).limited?.resumeAt).toBeNull();
  // 记在 Claude 条目的账号上（原文进快照），没有恢复时间就不设受限到期；通知你取不到恢复时间。
  const claudeAcc = sc.get("accounts", CLAUDE_ACC);
  expect(claudeAcc.limitedUntil).toBeNull();
  expect(JSON.stringify(claudeAcc.lastSnapshot?.raw)).toContain("credit balance is too low");
  const noReset = sc.find("notifications", { kind: "agent_limited_no_reset" });
  expect(noReset.map((n) => n.agentId)).toEqual([claudeA]);
  // Codex 的账号什么都没记。
  const codexAcc = sc.find("accounts", { id: CODEX_ACC })[0];
  expect(codexAcc?.lastSnapshot ?? null).toBeNull();
  expect(codexAcc?.limitedUntil ?? null).toBeNull();

  // Codex Agent 照常派、照常做完。
  const codex = await spawnCodex(sc, "再统计");
  await untilAll(sc, fake, "Codex Agent 做完", () => sc.get("agents", codex.agentId).status === "completed");
  expect(queuedReasonsOf(sc, codex.agentId)).not.toContain("account_limited");
  expect(sc.get("agents", claudeA).status).toBe("limited");
  expect(sc.deliveries({ kind: "agent_limited" }).map((d) => d.agentId)).toEqual([claudeA]);
  expect(fake.errors).toEqual([]);
});
