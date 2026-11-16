// SPDX-License-Identifier: GPL-3.0-or-later
import { describe, expect, test } from "vitest";
import { estimateTextTokens } from "../stream.ts";
import { estimateMessageTokens, findCutPoint, isCutPointMessage } from "./cut-point.ts";
import { assistantCalls, assistantSays, session, systemBatch, toolResult, userSays } from "./test-fixtures.ts";

const opts = (keepRecentTokens: number, x: { seedCount?: number; beforeOrdinal?: number | null } = {}) => ({
  keepRecentTokens,
  seedCount: x.seedCount ?? 0,
  beforeOrdinal: x.beforeOrdinal ?? null,
});

describe("findCutPoint（照 pi 的用例）", () => {
  const big = "x".repeat(3000); // 约 1000 token 以上（ASCII 三个字符一个）
  const msgs = session([userSays(`一 ${big}`), assistantSays(`二 ${big}`), userSays(`三 ${big}`), assistantSays(`四 ${big}`), userSays(`五 ${big}`), assistantSays(`六 ${big}`)]);
  const per = estimateMessageTokens(msgs[0]!.message);

  test("累计不到 keepRecentTokens 时全部保留（切在第一个合法位置）", () => {
    expect(findCutPoint(msgs, opts(per * 100))).toBe(0);
  });

  test("从新往旧累计到 keepRecentTokens，切在那条消息上（用户消息和助手消息都能切）", () => {
    const tok = (i: number) => estimateMessageTokens(msgs[i]!.message);
    // 最后两条（第 5、4 条）刚好到预算：切在第 4 条（用户消息）
    expect(findCutPoint(msgs, opts(tok(5) + tok(4)))).toBe(4);
    // 多一点就到第 3 条（助手消息）
    expect(findCutPoint(msgs, opts(tok(5) + tok(4) + 1))).toBe(3);
    expect(msgs[3]!.role).toBe("assistant");
  });

  test("不切在工具结果上：到预算时落在工具结果上，切在之后最近的合法位置", () => {
    const m = session([
      userSays("开始"),
      assistantCalls([{ id: "a", name: "agent_read" }]),
      toolResult("a", "agent_read", big),
      toolResult("a2", "agent_read", big),
      assistantSays("看完了"),
      userSays("好"),
    ]);
    const tail = estimateMessageTokens(m[5]!.message) + estimateMessageTokens(m[4]!.message);
    const cut = findCutPoint(m, opts(tail + 10));
    expect(cut).toBe(4);
    expect(m[cut!]!.role).not.toBe("toolResult");
  });

  test("最近的几条工具结果本身就超过预算时，切在它们前面的调用上（照 pi，不丢调用）", () => {
    const m = session([userSays("开始"), assistantCalls([{ id: "a", name: "t" }, { id: "b", name: "t" }]), toolResult("a", "t", big), toolResult("b", "t", big)]);
    expect(findCutPoint(m, opts(10))).toBe(1);
  });

  test("system 角色的批次也是合法切点（pi 的 isCutPointMessage 不认 system）", () => {
    const m = session([userSays(big), systemBatch([{ source: "platform", kind: "platform_notice", text: big }]), toolResult("x", "t", "孤立的")]);
    expect(isCutPointMessage({ role: "system" })).toBe(true);
    expect(isCutPointMessage({ role: "toolResult" })).toBe(false);
    expect(findCutPoint(m, opts(5))).toBe(1);
  });

  test("不在种子、excluded 的消息上切，也不把它们算进保留的原文", () => {
    const m = session([userSays(`种子 ${big}`), assistantSays(big), userSays(big), assistantSays("影子"), userSays("最后")], { excluded: [3] });
    // 只看第 1～4 条（第 3 条 excluded）
    expect(findCutPoint(m, opts(1, { seedCount: 1 }))).toBe(4);
    expect(findCutPoint(m, opts(10 ** 9, { seedCount: 1 }))).toBe(1);
    // excluded 的那条自己很大也不算：预算刚好覆盖最后两条有效消息时切在第 2 条
    const ex = session([userSays("a"), assistantSays("b"), userSays("c"), assistantSays(big), userSays("d")], { excluded: [3] });
    const lastTwo = estimateMessageTokens(ex[4]!.message) + estimateMessageTokens(ex[2]!.message);
    expect(findCutPoint(ex, opts(lastTwo))).toBe(2);
  });

  test("只看 beforeOrdinal 之前（存记忆那一批之前）", () => {
    expect(findCutPoint(msgs, opts(1, { beforeOrdinal: 4 }))).toBe(3);
    expect(findCutPoint(msgs, opts(per * 100, { beforeOrdinal: 4 }))).toBe(0);
  });

  test("没有合法位置、keepRecentTokens ≤ 0 时不保留原文", () => {
    expect(findCutPoint(session([toolResult("a", "t", "x")]), opts(100))).toBeNull();
    expect(findCutPoint(msgs, opts(100, { seedCount: 6 }))).toBeNull();
    expect(findCutPoint(msgs, opts(0))).toBeNull();
    expect(findCutPoint([], opts(100))).toBeNull();
  });

  test("消息顺序不限，按序号算", () => {
    const two = estimateMessageTokens(msgs[5]!.message) + estimateMessageTokens(msgs[4]!.message);
    expect(findCutPoint([...msgs].reverse(), opts(two))).toBe(4);
  });
});

describe("中文的切点（estimateTextTokens：中文一个字一个 token）", () => {
  test("保留的原文按 OpenDots 的估算约等于 keepRecentTokens，不像 pi 的四个字符一个 token 那样多切四倍", () => {
    const zh = "这是一段中文的对话内容，用来检查切点。".repeat(50); // 约 950 字
    const m = session(Array.from({ length: 60 }, (_, i) => (i % 2 === 0 ? userSays(`第${i}条：${zh}`) : assistantSays(`第${i}条：${zh}`))));
    const keep = 20_000;
    const cut = findCutPoint(m, opts(keep))!;
    const kept = m.filter((x) => x.ordinal >= cut).reduce((s, x) => s + estimateMessageTokens(x.message), 0);
    const per = estimateMessageTokens(m[59]!.message);
    expect(kept).toBeGreaterThanOrEqual(keep);
    expect(kept).toBeLessThan(keep + per);
    // 每条的估算里中文占大头：按字数算，不是按字数 / 4
    expect(per).toBeGreaterThan(zh.length);
    expect(estimateTextTokens(zh)).toBe(zh.length);
  });
});

describe("findCutPoint：sizeOf", () => {
  test("调用方给的大小代替 estimateMessageTokens", () => {
    const m = session([userSays("一"), assistantSays("二"), userSays("三"), assistantSays("四")]);
    // 每条算 10：预算 20 切在第 2 条，预算 30 切在第 1 条
    expect(findCutPoint(m, { ...opts(20), sizeOf: () => 10 })).toBe(2);
    expect(findCutPoint(m, { ...opts(30), sizeOf: () => 10 })).toBe(1);
    // 第 3 条算成 100：预算 20 就落在它上面
    expect(findCutPoint(m, { ...opts(20), sizeOf: (x) => (x.ordinal === 3 ? 100 : 10) })).toBe(3);
  });
});
