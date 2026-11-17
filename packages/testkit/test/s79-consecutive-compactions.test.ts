// SPDX-License-Identifier: GPL-3.0-or-later
// 场景 79（m3-spec 10.2、7.5、7.6）：连续压缩两次。
// - 第二次的摘要请求用 UPDATE 提示词（in_prefix 的改写版：指向前缀里种子中的上一份摘要），第一次用的是首次的提示词；
// - 用户原话沿压缩链传下来：旧种子里的 earlier_user_message 原样（投递编号、时间、截过的正文）带进下一个种子，
//   总长不超过 6000 字、新的优先，单条截到 2000 字；
// - 总 Dot 在压缩后（新会话里，最近的一批是种子）派的单，triggerOf 不因为种子里的原话算成"用户要求的"。
import { escapeEnvelope } from "@opendots/core";
import { afterEach, expect, test, vi } from "vitest";
import { Scenario, fauxAssistantMessage, fauxSummary, fauxToolCall, withUsage } from "../src/index.ts";
import { compactionsOf, patchSettings, rowItems, sessionRows } from "../src/scenario-compaction-f2a.ts";
import { IN_PREFIX_UPDATE_SUMMARIZATION_PROMPT, SUMMARIZATION_PROMPT, buildSummaryPrompt } from "../../server/src/dot/compaction/pi-prompts.ts";
import { localTimeWithOffset } from "../../server/src/dot/batch.ts";

vi.setConfig({ testTimeout: 120_000 });

let s: Scenario | null = null;
afterEach(async () => {
  await s?.close();
  s = null;
});

const MANUAL = { trigger: "manual", resume: false, tokensEstimate: null, contextWindow: null } as const;
const SUFFIX = "…（后面省略，原文在网页的对话记录里）";
const TRIGGER = 102_400;

/** 一个会话种子里的用户原话：[投递编号, 时间, 正文]。 */
function earlierOf(sc: Scenario, sessionId: string): { delivery: string; at: string; text: string }[] {
  const seed = sessionRows(sc, sessionId)[0]!;
  return rowItems(seed)
    .filter((x) => x.kind === "earlier_user_message")
    .map((x) => {
      expect(x.source).toBe("user");
      return { delivery: x.attrs.delivery!, at: x.attrs.at!, text: x.text };
    });
}

test("场景 79：连续压缩两次：第二次用 UPDATE 提示词；用户原话沿压缩链传下来（6000 字上限、新的优先、单条 2000 字）", async () => {
  s = await Scenario.create();
  const sc = s;
  const d = sc.dotId;
  const q = sc.model.for(d);
  // 不保留原文：原话全靠种子传
  await patchSettings(sc, { compaction: { keepRecentTokens: 0 } });
  const say = async (text: string) => {
    await sc.tell(text);
    await sc.settle();
    await sc.advance(60_000);
    return sc.deliveries({ kind: "user_message" }).find((x) => x.text === text)!;
  };
  const u1 = await say(`第一句：${"一".repeat(1500)}`);
  const u2 = await say(`第二句：${"二".repeat(2500)}`);
  const at = (x: { createdAt: string }) => localTimeWithOffset(Date.parse(x.createdAt));

  // ---- 第一次压缩：首次的提示词；种子里两句原话，第二句截到 2000 字 ----
  q.onSummary(fauxSummary({ extra: "- 记号：第一次" }));
  await sc.run("user", { type: "dot.compact", payload: { dotId: d, ...MANUAL } });
  await sc.settle();
  const c1 = compactionsOf(sc, d)[0]!;
  expect(c1).toMatchObject({ status: "completed", method: "in_prefix", cutOrdinal: null });
  const shadow1 = q.payloadsOf("summary_in_prefix")[0]!;
  const req1 = rowItems({ message: shadow1.context.messages.at(-1)! });
  expect(req1).toEqual([expect.objectContaining({ kind: "compaction_request", text: escapeEnvelope(buildSummaryPrompt({ method: "in_prefix", update: false })) })]);
  expect(req1[0]!.text.startsWith(escapeEnvelope(SUMMARIZATION_PROMPT))).toBe(true);
  const clipped2 = `${u2.text.slice(0, 2000)}${SUFFIX}`;
  const seed1 = earlierOf(sc, c1.newSessionId!);
  expect(seed1).toEqual([
    { delivery: u1.id, at: at(u1), text: u1.text },
    { delivery: u2.id, at: at(u2), text: clipped2 },
  ]);

  // ---- 新会话里又说了两句，再压缩一次 ----
  const u3 = await say(`第三句：${"三".repeat(1500)}`);
  const u4 = await say(`第四句：${"四".repeat(1500)}`);
  q.onSummary(fauxSummary({ extra: "- 记号：第二次" }));
  await sc.run("user", { type: "dot.compact", payload: { dotId: d, ...MANUAL } });
  await sc.settle();
  const [, c2] = compactionsOf(sc, d);
  expect(c2).toMatchObject({ sessionId: c1.newSessionId, status: "completed", method: "in_prefix" });

  // 第二次的摘要请求：前缀里有上一份摘要（种子里 kind=compaction_summary 的那项），末尾是 UPDATE 提示词（in_prefix 的改写版）
  const shadow2 = q.payloadsOf("summary_in_prefix")[1]!;
  expect(shadow2.options.sessionId).toBe(c1.newSessionId);
  const req = shadow2.context.messages.at(-1)!;
  const reqItems = rowItems({ message: req });
  expect(reqItems).toEqual([expect.objectContaining({ source: "platform", kind: "compaction_request", text: escapeEnvelope(buildSummaryPrompt({ method: "in_prefix", update: true })) })]);
  expect(reqItems[0]!.text.startsWith(escapeEnvelope(IN_PREFIX_UPDATE_SUMMARIZATION_PROMPT))).toBe(true);
  expect(reqItems[0]!.text).not.toContain(SUMMARIZATION_PROMPT.slice(0, 80));
  const seedInPrefix = rowItems({ message: shadow2.context.messages[1]! });
  expect(seedInPrefix.find((x) => x.kind === "compaction_summary")).toMatchObject({ source: "dot", attrs: { from_dot: d, compaction: c1.id }, text: escapeEnvelope(c1.summary!) });
  expect(c2!.summary).toContain("记号：第二次");

  // 原话沿压缩链传下来：新的优先，总长不超过 6000 字（最旧的第一句放不下了）；第二句照旧种子里的投递编号、时间、截过的正文
  const seed2 = earlierOf(sc, c2!.newSessionId!);
  expect(seed2).toEqual([
    { delivery: u2.id, at: at(u2), text: clipped2 },
    { delivery: u3.id, at: at(u3), text: u3.text },
    { delivery: u4.id, at: at(u4), text: u4.text },
  ]);
  expect(seed2.reduce((n, x) => n + x.text.length, 0)).toBeLessThanOrEqual(6000);
  expect(seed2.reduce((n, x) => n + x.text.length, 0) + u1.text.length).toBeGreaterThan(6000);
  // 种子里的那一项和上一个种子里的一字不差（不会再截一次、再加一次说明）
  expect(seed2[0]).toEqual(seed1[1]);
});

test("场景 79：总 Dot 压缩后派的单：最近的一批是种子（里面全是你的旧话），triggerOf 记 other；压缩前照你的消息派的单记 user", async () => {
  s = await Scenario.create({ chief: true, dots: [{ name: "前端", charter: "管前端" }] });
  const sc = s;
  const chief = sc.chiefDotId!;
  const fe = sc.dots["前端"]!;
  const q = sc.model.for(chief);
  const create = (title: string) => fauxToolCall("work_order_create", { toDotId: fe, title, description: "", acceptanceCriteria: "做完" });

  // 对照：你发消息让总 Dot 派单 → trigger=user
  q.script(fauxAssistantMessage(create("甲：你要的")), fauxAssistantMessage("派好了"));
  await sc.tell("请让前端做甲", { dotId: chief });
  await sc.settle();
  expect(sc.one("workOrders", { title: "甲：你要的" })).toMatchObject({ trigger: "user", issuerDotId: chief });
  const oldSid = sc.get("dots", chief).currentSessionId!;

  // 一轮中途到触发点：保留的原文只有最后那次调用和它的结果（keepRecentTokens=1），种子单独一条；
  // 压缩后在新会话上接着做，总 Dot 派了乙
  await patchSettings(sc, { compaction: { keepRecentTokens: 1 } });
  q.script(
    withUsage(fauxAssistantMessage(fauxToolCall("dot_list", {})), { input: TRIGGER, output: 0 }),
    fauxAssistantMessage(create("乙：压缩后派的")),
    fauxAssistantMessage("乙也派好了"),
  );
  await sc.tell("看看大家在忙什么", { dotId: chief });
  await sc.settle();

  const [c] = compactionsOf(sc, chief);
  expect(c).toMatchObject({ sessionId: oldSid, trigger: "threshold", resume: true, status: "completed" });
  const ns = sc.get("dotSessions", c!.newSessionId!);
  const rows = sessionRows(sc, ns.id);
  const swapCount = rows.filter((r) => r.createdAt === ns.startedAt).length;
  expect(rows.slice(0, swapCount).map((r) => r.role)).toEqual(["user", "assistant", "toolResult"]);
  // 种子里有你的原话（source=user），但都是 earlier_user_message
  const seed = rowItems(rows[0]!);
  expect(seed.filter((x) => x.source === "user").map((x) => [x.kind, x.text])).toEqual([
    ["earlier_user_message", "请让前端做甲"],
    ["earlier_user_message", "看看大家在忙什么"],
  ]);
  // 乙在新会话里派出：它之前最近的一批就是种子
  const wo = sc.one("workOrders", { title: "乙：压缩后派的" });
  expect(wo).toMatchObject({ trigger: "other", issuerDotId: chief });
  const callRow = rows.find((r) => r.role === "assistant" && JSON.stringify(r.message).includes("乙：压缩后派的"))!;
  expect(rows.filter((r) => (r.role === "user" || r.role === "system") && r.ordinal < callRow.ordinal).map((r) => r.ordinal)).toEqual([0]);
});
