// SPDX-License-Identifier: GPL-3.0-or-later
// 场景 124（m5-spec 12.4，B 块）：Claude 主动压缩：存记忆 → `session.compact` 带要求和补回内容 → 钩子补回；补回内容超过 1 万字
// → 钩子回短句，这一轮结束后 `session.append` 补全文。
// 对应 m5-spec 2.11（真实读数过触发点）、2.12（第 1 步存记忆，平台只放行记忆工具；第 2 步 native 压缩；第 3 步补发）、4.8
// （/compact 带要求、不带 client_composed；SessionStart 钩子直接回补回内容；超过 dotBrain.reseedMaxChars 的只回兜底的一句，
// 这一轮结束后用 session.append 追加全文，追加的那条带 client_composed、不发请求）、4.9（压缩后读数是估计）。
// 假的只有 runner（FakeClaudeRunner）；驱动、运行时、/dot-mcp、核心都是真的。
import { afterEach, expect, test } from "vitest";
import { RESEED_FALLBACK_TEXT } from "@opendots/adapter-claude";
import { parseEnvelope } from "../../server/src/dot/compaction/envelope-items.ts";
import { COMPACT_INSTRUCTIONS, RESEED_NOTE, brainCompactedText } from "../../server/src/dot/external/content.ts";
import { FLUSH_TOOL_BLOCK_TEXT } from "../../server/src/dot/runtime.ts";
import { expectReplyStyleContext, expectSkillContext } from "./m5-dot-context-assertions.ts";
import { FakeClaudeRunner } from "../src/index.ts";
import { claudeDotScenario, messagesOf, runnerSession, sdkText, sessionOf, tell, textOf, untilAll, type ClaudeDotScenario } from "./m5-b-claude-dot-helpers.ts";

let m: ClaudeDotScenario | null = null;
afterEach(async () => {
  await m?.sc.close();
  m = null;
});

/**
 * 轮次脚本：普通的一批读数默认 140000（真实读数，过了触发点 floor(min(200000, 167000) × 0.8) = 133600，没到硬线）；存记忆那一轮
 * 先调一个不是记忆的工具（被拒），再存一条记忆。
 */
function runner(out: { blocked: { isError: boolean; text: string }[]; saved: { isError: boolean; text: string }[]; reading: number }): FakeClaudeRunner {
  return new FakeClaudeRunner({
    dotScript: async (s, t) => {
      if (t.text.includes("kind=compaction_flush")) {
        out.blocked.push(await s.callTool("ask_user", { question: "要不要先问问用户？" }));
        out.saved.push(
          await s.callTool("memory_create", {
            type: "fact",
            title: `周报的格式 ${out.saved.length + 1}`,
            description: "用户要的周报格式",
            body: "周报按项目分节，每节先写结论。",
            origin: "user",
            reason: "压缩前存下用户说过的偏好",
          }),
        );
        s.text("记好了。");
        s.usage({ contextTokens: 141_000 });
        s.endTurn("completed");
        return;
      }
      s.text("收到。");
      s.usage({ contextTokens: out.reading });
      s.endTurn("completed");
    },
  });
}

test("124 Claude 主动压缩：存记忆 → session.compact 带要求和补回内容 → 钩子补回；补回超过 1 万字 → 钩子回短句，这一轮结束后 session.append 补全文", async () => {
  const out = { blocked: [] as { isError: boolean; text: string }[], saved: [] as { isError: boolean; text: string }[], reading: 140_000 };
  const fake = runner(out);
  m = await claudeDotScenario({ fake });
  const { sc, dotId } = m;
  const session = sessionOf(m);

  // ======== 第一次：补回内容不长，钩子直接回它 ========
  const d1 = await tell(m, "周报按项目分节写，每节先写结论");
  await untilAll(m, "第一次压缩完成", () => sc.find("dotCompactions", { dotId })[0]?.status === "completed");
  const rs = runnerSession(m);
  const c1 = sc.find("dotCompactions", { dotId })[0]!;
  expect(c1).toMatchObject({ sessionId: session.id, trigger: "threshold", by: "opendots", status: "completed", method: "native", memoryFlush: "done", newSessionId: null });
  expect(sc.get("deliveries", d1).status).toBe("delivered");

  // ---- 第 1 步存记忆：一轮，输入只有平台的 compaction_flush 条目；MCP 只放行记忆工具 ----
  expect(rs.turns).toHaveLength(2);
  expect(parseEnvelope(rs.turns[1]!.text, session.nonce).items.map((i) => [i.source, i.kind])).toEqual([["platform", "compaction_flush"]]);
  expect(out.blocked[0]).toMatchObject({ isError: true, text: FLUSH_TOOL_BLOCK_TEXT });
  expect(sc.find("requests", { kind: "dot_question" })).toEqual([]);
  expect(out.saved[0]!.isError).toBe(false);
  expect(sc.find("memories", { dotId })).toHaveLength(1);

  // ---- 第 2 步 session.compact：带要求和补回内容；/compact 是普通消息（不带 client_composed），算一轮 ----
  expect(rs.compactions).toHaveLength(1);
  expect(rs.compactions[0]!.instructions).toBe(COMPACT_INSTRUCTIONS);
  const reseed1 = rs.compactions[0]!.reseed!;
  const items1 = parseEnvelope(reseed1, session.nonce).items;
  expect(items1.map((i) => i.kind)).toEqual(["compaction", "platform_notice", "platform_notice", "user_profile", "memory_index", "status_board", "platform_notice"]);
  expectSkillContext(items1, session);
  expectReplyStyleContext(items1);
  expect(items1[0]!.body).toBe(RESEED_NOTE);
  // 记忆索引里有刚存的那条。
  expect(items1.find((item) => item.kind === "memory_index")!.body).toContain("周报的格式 1");
  const compactMsg = rs.messages.find((x) => x.via === "compact")!;
  expect(sdkText(compactMsg.message)).toBe(`/compact ${COMPACT_INSTRUCTIONS.trim()}`);
  expect(compactMsg.message.client_composed).toBeUndefined();
  expect(reseed1.length).toBeLessThanOrEqual(10_000);

  // ---- 钩子补回：SessionStart 直接回补回内容；不追加 ----
  expect(rs.reseeds).toEqual([{ trigger: "manual", text: reseed1 }]);
  expect(rs.appends).toEqual([]);
  // 对话记录：补发记成一条 user 消息（和交给钩子的一样）；reseedPending 清掉。
  const reseedRow = messagesOf(m, session.id).find((x) => x.role === "user" && textOf(x) === reseed1);
  expect(reseedRow).toBeDefined();
  // 2.9：Claude 的压缩记一条"Claude 在这里压缩了上下文"的标记（排除在外），在补发之前。
  const marker = messagesOf(m, session.id).find((x) => x.role === "system" && textOf(x) === brainCompactedText("claude"));
  expect(marker).toMatchObject({ excluded: true });
  expect(marker!.ordinal).toBeLessThan(reseedRow!.ordinal);
  // 压缩收尾时记下 reseedPending，这条补发（带 reseedFor）落库后清掉。
  const pendings = sc.events("dot_session.updated").map((e) => (e.payload as { reseedPending: string | null }).reseedPending);
  expect(pendings).toContain(c1.id);
  expect(pendings.at(-1)).toBeNull();
  expect(sessionOf(m)).toMatchObject({ id: session.id, nativeThreadId: rs.nativeThreadId, reseedPending: null });
  // 压缩后读数是估计（4.9）：直到下一次真实读数。
  expect(sessionOf(m).usage).toMatchObject({ quality: "estimate" });
  expect(sc.get("dots", dotId)).toMatchObject({ status: "idle", compacting: false });

  // ======== 第二次：用户档案很长，补回内容超过 1 万字 ========
  // 你把档案上限调到 12000 字，写一份 11000 多字的档案（每个 Dot 的开头内容、补发都带着它）。
  await sc.run("user", { type: "settings.update", payload: { patch: { memory: { profileMaxChars: 12_000 } } } });
  await sc.run("user", { type: "user_profile.update", payload: { body: `# 用户档案\n${"我喜欢先看结论再看细节。".repeat(920)}`, baseRev: 0, reason: "写长一点", by: "user" } });
  const d2 = await tell(m, "这周的周报开始写吧");
  await untilAll(m, "第二次压缩完成", () => sc.find("dotCompactions", { dotId }).filter((c) => c.status === "completed").length === 2);
  expect(sc.get("deliveries", d2).status).toBe("delivered");
  expect(rs.compactions).toHaveLength(2);
  const reseed2 = rs.compactions[1]!.reseed!;
  expect(reseed2.length).toBeGreaterThan(10_000);
  // 钩子只回兜底的一句；这一轮结束后 session.append 追加全文（带 client_composed、不发请求），在下一轮之前。
  expect(rs.reseeds[1]).toEqual({ trigger: "manual", text: RESEED_FALLBACK_TEXT });
  expect(rs.appends.map((a) => a.text)).toEqual([reseed2]);
  const vias = rs.messages.map((x) => x.via);
  const lastCompact = vias.lastIndexOf("compact");
  expect(vias.slice(lastCompact)).toEqual(["compact", "append"]);
  const appendMsg = rs.messages[lastCompact + 1]!.message;
  expect(appendMsg).toMatchObject({ client_composed: true, shouldQuery: false });
  expect(sdkText(appendMsg)).toBe(reseed2);
  // 每次成功的压缩只追加一次；之后普通的一轮（读数没过触发点）不再追加。
  out.reading = 30_000;
  const d3 = await tell(m, "写完了吗");
  await untilAll(m, "第三批送达", () => sc.get("deliveries", d3).status === "delivered");
  expect(rs.appends).toHaveLength(1);
  expect(rs.messages.at(-1)!.via).toBe("turn");
  // 压缩那一轮不算 Dot 的一批：两次压缩各一轮 compaction_summary、各一轮 memory_flush。
  const turns = sc.find("dotTurns", { sessionId: session.id });
  expect(turns.filter((t) => t.purpose === "memory_flush")).toHaveLength(2);
  expect(turns.filter((t) => t.purpose === "compaction_summary")).toHaveLength(2);
  expect(fake.errors).toEqual([]);
});
