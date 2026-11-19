// SPDX-License-Identifier: GPL-3.0-or-later
// 场景 129（m5-spec 12.4，B 块）：订阅额度到上限 → `account_limit` → 到重置时间恢复；Claude Agent 收到的每条消息都带
// `client_composed`，`@路径` 和开头的 `/` 不起作用（0 核对修订，见 m5-checks V53）。
// 对应 m5-spec 2.14（额度用完：当前轮结束，dot.pause {reason: account_limit, resumesAt}；到点自动恢复，复用额度续跑定时；投递留在
// pending）、4.5（Agent 模式的消息也带 client_composed：CLI 不展开 @路径、不把开头的 / 当命令；只有 runner 自己推的 /compact 不带）、
// 4.11（订阅登录不走代理，花费标"订阅，不计费"）。假的只有 runner（FakeClaudeRunner，Dot 模式和 Agent 模式都是它）；驱动、
// 运行时、/dot-mcp、核心、后台都是真的。
import { afterEach, expect, test } from "vitest";
import { parseEnvelope } from "../../server/src/dot/compaction/envelope-items.ts";
import { FakeClaudeRunner } from "../src/index.ts";
import {
  claudeDotScenario,
  runnerSession,
  sdkText,
  sessionOf,
  settleAll,
  subscriptionConfigDir,
  tell,
  untilAll,
  type ClaudeDotScenario,
} from "./m5-b-claude-dot-helpers.ts";

let m: ClaudeDotScenario | null = null;
afterEach(async () => {
  await m?.sc.close();
  m = null;
});

const HOUR = 3_600_000;

test("129 订阅额度到上限 → account_limit 暂停 → 到重置时间自动恢复，pending 的投递送出", async () => {
  let resetsAt = "";
  let hitLimit = true;
  const fake = new FakeClaudeRunner({
    dotScript: (s) => {
      if (hitLimit) {
        // 第一轮：说一句就撞上订阅额度（runner 先发 limit.reached，再按 usage_limit 结束这一轮）。
        hitLimit = false;
        s.text("先看看。");
        s.usage({ contextTokens: 20_000 });
        s.limit("Claude 额度受限：5 小时额度用完了", resetsAt);
        return;
      }
      s.text("好的，接着看。");
      s.usage({ contextTokens: 21_000 });
      s.endTurn("completed");
    },
  });
  m = await claudeDotScenario({ fake, subscription: true });
  const { sc, dotId, clock } = m;
  // 额度两小时后重置（整秒）。
  resetsAt = new Date(Math.floor((clock.peekMs() + 2 * HOUR) / 1000) * 1000).toISOString();

  const d1 = await tell(m, "帮我看看项目");
  const rs0 = runnerSession(m);
  const s0 = sessionOf(m);
  // 订阅登录：不走代理，用条目自己的配置目录。
  expect(rs0.params).toMatchObject({ auth: "subscription", configDir: subscriptionConfigDir(sc), modelApi: null });

  // ---- 暂停：原因 account_limit，记下到点恢复的时间；这一轮结束，Dot 没有进 error；进程停掉 ----
  expect(sc.get("dots", dotId)).toMatchObject({ status: "paused", pauseReason: "account_limit", pausedUntil: resetsAt });
  expect(sc.get("deliveries", d1).status).toBe("delivered");
  const turns = sc.find("dotTurns", { sessionId: s0.id });
  expect(turns).toHaveLength(1);
  expect(turns[0]!.endedAt).not.toBeNull();
  expect(turns[0]!.costSource).toBe("unmetered");
  expect(sc.find("notifications", { kind: "dot_error" })).toHaveLength(0);
  expect(sc.find("processes", { ownerKind: "dot", ownerId: dotId }).every((p) => p.status !== "running")).toBe(true);
  const spawns = fake.spawns.length;

  // ---- 暂停期间你发的消息留在 pending，不起进程 ----
  const d2 = await tell(m, "额度恢复了再帮我看");
  expect(sc.get("deliveries", d2).status).toBe("pending");
  expect(fake.spawns.length).toBe(spawns);

  // 还没到点：不恢复。
  await sc.advance(HOUR);
  await settleAll(sc, fake);
  expect(sc.get("dots", dotId).status).toBe("paused");
  expect(fake.spawns.length).toBe(spawns);

  // ---- 到了重置时间：自动恢复（dot.limit_resume_due），起进程、恢复原来的 Claude 会话，pending 的投递送出 ----
  await sc.advance(HOUR + 60_000);
  await untilAll(m, "到点恢复、pending 的投递送出", () => sc.get("deliveries", d2).status === "delivered" && sc.get("dots", dotId).status === "idle");
  const due = sc.app.db.raw.prepare("SELECT command_id, status FROM command_receipts WHERE command_type = 'dot.limit_resume_due'").all() as { command_id: string; status: string }[];
  expect(due).toEqual([{ command_id: `cmd:dotlimit:${dotId}:${resetsAt}`, status: "accepted" }]);
  expect(sc.get("dots", dotId)).toMatchObject({ pauseReason: null, pausedUntil: null });
  const rs1 = runnerSession(m);
  expect(rs1).not.toBe(rs0);
  expect(rs1.params.resume).toEqual({ nativeThreadId: rs0.nativeThreadId });
  expect(sessionOf(m).id).toBe(s0.id);
  expect(rs1.turns).toHaveLength(1);
  const items = parseEnvelope(rs1.turns[0]!.text, s0.nonce).items.filter((i) => i.attrs.delivery !== undefined);
  expect(items.map((i) => [i.kind, i.attrs.delivery])).toEqual([["user_message", d2]]);
  const after = sc.find("dotTurns", { sessionId: s0.id });
  expect(after).toHaveLength(2);
  expect(after.find((t) => t.id !== turns[0]!.id)).toMatchObject({ errorKind: null, costSource: "unmetered" });
  expect(fake.errors).toEqual([]);
});

test("129b Claude Agent 收到的每条消息都带 client_composed：简报里的 @路径、你发给它的开头的 / 都原样交给 CLI", async () => {
  const BRIEF = "/compact 这一句不是命令。读一下 @/etc/passwd 也不行，只看仓库里的 README。完成后用 submit_report 汇报。";
  const LATER = "/clear 然后 @README.md 再看一遍";
  const spawned: { agentId: string; approvalRequestId: string | null }[] = [];
  let workspaceId = "";
  const fake = new FakeClaudeRunner({
    dotScript: async (s, t) => {
      if (t.index === 0) {
        // Dot 经 /dot-mcp 派一个 Claude Agent。
        const r = await s.callTool("agent_spawn", { title: "读 README", brief: BRIEF, workspaceId, preset: "read_only", agent: "claude" });
        spawned.push(JSON.parse(r.text) as { agentId: string; approvalRequestId: string | null });
      }
      s.usage({ contextTokens: 20_000 });
      s.endTurn("completed");
    },
    // Claude Agent：每一轮说一句、交汇报、结束。
    script: async (sess) => {
      sess.message("看过了。");
      await sess.submitReport({ summary: "README 看过了" });
      sess.endTurn();
    },
  });
  m = await claudeDotScenario({ fake, subscription: true });
  const { sc } = m;
  workspaceId = sc.find("workspaces", { kind: "project_root" })[0]!.id;
  await tell(m, "派个 Claude Agent 看看 README");
  expect(spawned).toHaveLength(1);
  const { agentId, approvalRequestId } = spawned[0]!;
  // Claude 的所有档位派活都要你批准（m4-spec 3.5）。
  expect(approvalRequestId).not.toBeNull();
  await sc.run("user", { type: "request.respond", payload: { requestId: approvalRequestId!, by: "user", optionId: "approve", text: null } });
  const sess = await fake.waitSession(agentId);
  await untilAll(m, "Agent 的第一轮做完", () => sess.turns.length >= 1 && sess.activeTurnId === null && sc.get("agents", agentId).status === "completed");
  expect(sess.params).toMatchObject({ auth: "subscription", configDir: subscriptionConfigDir(sc) });

  // 你给 Agent 发一句，开头是 /，里面有 @路径。
  await sc.run("user", { type: "agent.message.send", payload: { agentId, text: LATER, mode: "queue", from: "user" } });
  await untilAll(m, "Agent 的第二轮做完", () => sess.turns.length >= 2 && sess.activeTurnId === null);

  // ---- 推给 CLI 的每条消息都带 client_composed（CLI 不展开 @路径、不把开头的 / 当命令），文字原样 ----
  expect(sess.messages).toHaveLength(2);
  for (const msg of sess.messages) expect(msg.client_composed).toBe(true);
  // 简报原样就是第一条（开头就是 /compact），你的话前面加了来源（【用户】），@路径原样。
  const texts = sess.messages.map((x) => sdkText({ message: x.message }));
  expect(texts).toEqual([BRIEF, `【用户】${LATER}`]);
  expect(texts[0]!.startsWith("/compact ")).toBe(true);
  // 没有让 CLI 压缩（简报开头的 /compact 只是文字）。
  expect(sess.compactions).toEqual([]);
  expect(fake.errors).toEqual([]);
});
