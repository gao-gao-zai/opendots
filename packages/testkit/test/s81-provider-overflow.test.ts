// SPDX-License-Identifier: GPL-3.0-or-later
// 场景 81（m3-spec 10.2；7.6、7.9）：供应商报上下文超长。
// - 不进 context_full，紧急压缩（不存记忆、serialized、预算从新往旧取）→ 新会话（触发它的那一批原样在新会话里）→ 重试成功。
// - 一批本身比预算还大：它原样带进新会话，新会话第一次请求又超长 → context_full 和通知，对话页能看到这一批；
//   "重试压缩"失败时留在 context_full，成功后 Dot 回到 idle。
// - 预算 ≤ 0 的窗口直接 context_full。
// 窗口用 dot.update 设成 40000（触发点 = min(150000, 40000 × 0.8) = 32000，硬上限 38000）；每轮回复的读数由脚本给（replyAt），
// 不靠假模型按字数估，估算、触发点、硬上限都在掌控里。
import { afterEach, expect, test } from "vitest";
import { estimateTextTokens } from "../../server/src/dot/stream.ts";
import { compactionsOf, patchSettings, replyAt, rowItems, rowText, sessionRows, setWindow } from "../src/compaction-f2b.ts";
import { Scenario, fauxAssistantMessage, fauxContextOverflow, fauxSummary, fauxSummaryCallsTool, messageText, textOf, webClient } from "../src/index.ts";

let s: Scenario | null = null;
afterEach(async () => {
  await s?.close();
  s = null;
});

const WINDOW = 40_000;

/** 约 tokens 个 token 的一段 ASCII 文字（estimateTextTokens 按三个 ASCII 字符一个 token），开头是记号。 */
function bulk(mark: string, tokens: number): string {
  return `${mark} ${"lorem ipsum ".repeat(Math.ceil((tokens * 3) / 12))}`;
}

test("场景 81：供应商报超长：不进 context_full，紧急压缩（不存记忆、serialized、从新往旧取到预算）→ 那一批原样在新会话里 → 重试成功", async () => {
  s = await Scenario.create();
  const sc = s;
  const dot = sc.dotId;
  await setWindow(sc, WINDOW);
  const faux = sc.model.for(dot);
  const old = sc.get("dots", dot).currentSessionId!;

  // 四轮，每轮一段约 8000 token 的输入：加起来远超序列化摘要的预算（40000 − 16384 − 提示词 − 2000，约两万）
  for (let k = 1; k <= 4; k++) {
    faux.script(replyAt(`收到 ${k}`, 3000));
    await sc.tell(bulk(`TURN-${k}`, 8000));
    await sc.settle();
  }
  expect(compactionsOf(sc, dot)).toHaveLength(0);

  // 第五批：供应商说上下文超长。紧急压缩，之后在新会话上重试成功
  faux.script(fauxContextOverflow(41_234, WINDOW), fauxAssistantMessage("重试成功"));
  faux.onSummary(fauxSummary({ extra: "- 紧急记号：EMERGENCY-81" }));
  await sc.tell("TRIGGER-BATCH 第五条：再看看");
  await sc.settle();

  const [c] = compactionsOf(sc, dot);
  expect(c).toMatchObject({ trigger: "emergency", resume: true, status: "completed", memoryFlush: "skipped", method: "serialized", flushFromOrdinal: null });
  // 不存记忆：没有存记忆那一轮的请求，旧会话上也没有 memory_flush 的轮次
  expect(faux.payloadsOf("memory_flush")).toHaveLength(0);
  expect(sc.find("dotTurns", { sessionId: old, purpose: "memory_flush" })).toHaveLength(0);
  // 紧急压缩只用序列化的办法：一次请求，cacheRetention none
  expect(faux.payloadsOf("summary_in_prefix")).toHaveLength(0);
  const [sp] = faux.payloadsOf("summary_serialized");
  expect(sp!.options.cacheRetention).toBe("none");
  const conv = messageText(sp!.context.messages.at(-1));
  const body = conv.slice(0, conv.indexOf("</conversation>"));
  // 预算从新往旧取：最新的两轮在，最早的那一轮放不下；触发它的那一批不进摘要（7.9）
  expect(body).toContain("TURN-4");
  expect(body).toContain("TURN-3");
  expect(body).not.toContain("TURN-1");
  expect(body).not.toContain("TRIGGER-BATCH");
  expect(estimateTextTokens(body)).toBeLessThan(WINDOW - 16_384 - 2000);

  // 供应商报超长的那一轮：记 context_overflow，一次请求，不重试
  const overflow = sc.find("dotTurns", { sessionId: old }).filter((t) => t.errorKind === "context_overflow");
  expect(overflow.map((t) => t.modelRequests)).toEqual([1]);

  // 新会话：触发它的那一批原样在里面（和旧会话里那条一字不差），之后是重试的回复
  const fresh = sc.get("dots", dot).currentSessionId!;
  expect(fresh).toBe(c!.newSessionId);
  const oldBatch = sessionRows(sc, old).find((r) => !r.excluded && r.role === "user" && rowText(r).includes("TRIGGER-BATCH"))!;
  const newRows = sessionRows(sc, fresh);
  // 那一批的条目原样在新会话里（和旧会话里那条一字不差）；它是种子之后的第一批，种子合进这一条用户消息的开头
  // （prepare.ts 的 placeSeed：连着两条用户消息供应商不收），所以比对的是条目，不是整条消息
  const oldItems = rowItems(oldBatch);
  expect(oldItems.map((x) => [x.source, x.kind])).toEqual([["user", "user_message"]]);
  const copied = newRows.filter((r) => r.role === "user" && rowText(r).includes("TRIGGER-BATCH"));
  expect(copied).toHaveLength(1);
  expect(rowItems(copied[0]!).at(-1)).toEqual(oldItems[0]);
  expect(rowItems(copied[0]!).filter((x) => x.text.includes("TRIGGER-BATCH"))).toHaveLength(1);
  expect(rowText(newRows[0]!)).toContain("EMERGENCY-81");
  expect(textOf(newRows.at(-1)!.message)).toBe("重试成功");
  // 重试的那次请求最后一批就是这一批
  const retry = faux.payloadsOf("batch").at(-1)!;
  expect(retry.options.sessionId).toBe(fresh);
  expect(messageText(retry.context.messages.at(-1))).toContain("TRIGGER-BATCH");

  // 始终没进 context_full
  expect(sc.find("notifications", { dotId: dot, kind: "context_full" })).toHaveLength(0);
  expect(sc.events("dot.updated").some((e) => (e.payload as { status?: string }).status === "context_full")).toBe(false);
  expect(sc.get("dots", dot)).toMatchObject({ status: "idle", compacting: false });
});

test("场景 81：一批本身比预算还大：原样带进新会话，新会话第一次请求又超长 → context_full 和通知，对话页能看到这一批；重试压缩失败留在 context_full，成功后回到 idle", async () => {
  s = await Scenario.create({ http: true });
  const sc = s;
  const dot = sc.dotId;
  const web = await webClient(sc);
  await setWindow(sc, WINDOW);
  const faux = sc.model.for(dot);
  faux.script(replyAt("在的", 3000));
  await sc.tell("在吗");
  await sc.settle();

  // 一批约 30000 token：比序列化摘要的预算（约两万）大；加上前面的读数没到硬上限 38000，请求照发，供应商报超长
  faux.script(fauxContextOverflow(45_000, WINDOW));
  faux.onSummary(fauxSummary({ extra: "- 第一次紧急压缩" }));
  await sc.tell(bulk("BIG-BATCH", 30_000));
  await sc.settle();

  const [c] = compactionsOf(sc, dot);
  expect(c).toMatchObject({ trigger: "emergency", status: "completed", method: "serialized" });
  const fresh = c!.newSessionId!;
  // 新会话第一次请求又超长：一次输入只试一次，不再紧急压缩，进 context_full 并通知你
  expect(compactionsOf(sc, dot)).toHaveLength(1);
  expect(sc.get("dots", dot)).toMatchObject({ status: "context_full", compacting: false, currentSessionId: fresh });
  const full = sc.find("notifications", { dotId: dot, kind: "context_full" });
  expect(full).toHaveLength(1);
  expect(full[0]!.body).toMatch(/^小点 紧急压缩后仍然放不下这一批（约 \d+ token，窗口 40000）。可以点"重试压缩"，或者"新开会话"从头开始。$/);
  // 新会话第一次请求在发出前就估出超过硬上限（系统提示词 + 种子 + 这一批），没发给供应商：记 context_overflow，0 次请求
  const again = sc.find("dotTurns", { sessionId: fresh }).filter((t) => t.errorKind === "context_overflow");
  expect(again.map((t) => t.modelRequests)).toEqual([0]);
  expect(again[0]!.errorMessage).toMatch(/^上下文估算约 \d+ token，超过上限 38000（窗口 40000 的 95%），转紧急压缩$/);
  expect(faux.payloadsOf("batch").filter((p) => p.options.sessionId === fresh)).toHaveLength(0);

  // 对话页（GET /dots/:id/sessions/:sid/messages）能看到这一批
  const page = await web.get<{ items: { role: string; message: unknown }[] }>(`/dots/${dot}/sessions/${fresh}/messages?limit=200`);
  expect(page.status).toBe(200);
  const shown = page.body.items.filter((m) => m.role === "user" && JSON.stringify(m.message).includes("BIG-BATCH"));
  expect(shown).toHaveLength(1);
  expect(JSON.stringify(shown[0]!.message).length).toBeGreaterThan(90_000);

  // 重试压缩，摘要失败：留在 context_full（手动压缩失败不改 Dot 的状态）
  faux.summaryFallback = () => fauxSummaryCallsTool();
  const r1 = await web.post(`/dots/${dot}/compact`, {});
  expect(r1.status).toBeLessThan(300);
  await sc.settle();
  expect(compactionsOf(sc, dot).map((x) => [x.trigger, x.status, x.memoryFlush])).toEqual([
    ["emergency", "completed", "skipped"],
    ["manual", "failed", "skipped"],
  ]);
  expect(sc.get("dots", dot)).toMatchObject({ status: "context_full", compacting: false, currentSessionId: fresh });
  expect(sc.find("notifications", { dotId: dot, kind: "compaction_failed" })).toHaveLength(1);

  // 再试一次，成功：回到 idle（手动压缩不受"紧急压缩例外"管：那一批带上去会超过触发点，原文不保留，只以"你说过的话"进新会话）。
  // 那一批是被打断、没有回复的输入：换完会话接着做一次（整体审查 races-1；之前停在 idle 不回复它）。
  faux.summaryFallback = () => fauxSummary({ extra: "- 重试成功的摘要" });
  const r2 = await web.post(`/dots/${dot}/compact`, {});
  expect(r2.status).toBeLessThan(300);
  await sc.settle();
  const all = compactionsOf(sc, dot);
  expect(all).toHaveLength(3);
  expect(all[2]).toMatchObject({ trigger: "manual", status: "completed" });
  expect(sc.get("dots", dot)).toMatchObject({ status: "idle", compacting: false, currentSessionId: all[2]!.newSessionId });
  expect(all[2]!.cutOrdinal).toBeNull();
  const retried = sessionRows(sc, all[2]!.newSessionId!);
  const kept = retried.flatMap((r) => rowItems(r)).filter((i) => i.text.includes("BIG-BATCH"));
  expect(kept.map((i) => i.kind)).toEqual(["earlier_user_message"]);
  expect(kept[0]!.text.length).toBeLessThan(10_000);
  // 那一批送达了却一直没有回复（整体审查 races-1）：换完会话接着做一次，按种子里截过的原话回复它；带不过去的原文不再带，不再紧急压缩
  const resumed = faux.payloadsOf("batch").filter((p) => p.options.sessionId === all[2]!.newSessionId);
  expect(resumed).toHaveLength(1);
  expect(messageText(resumed[0]!.context.messages.at(-1))).toContain("BIG-BATCH");
  expect(retried.at(-1)!.role).toBe("assistant");
  faux.script(fauxAssistantMessage("回来了"));
  await sc.tell("还在吗");
  await sc.settle();
  expect(textOf(sessionRows(sc, all[2]!.newSessionId!).at(-1)!.message)).toBe("回来了");
});

test("场景 81：预算 ≤ 0 的窗口：供应商报超长后直接 context_full（不发摘要请求），通知里写原因；新开会话后恢复", async () => {
  s = await Scenario.create({ http: true });
  const sc = s;
  const dot = sc.dotId;
  const web = await webClient(sc);
  await setWindow(sc, 20_000);
  // 给摘要留的输出空间几乎占满窗口：序列化摘要的预算 ≤ 0
  await patchSettings(sc, { compaction: { reserveTokens: 18_000 } });
  const faux = sc.model.for(dot);
  faux.script(replyAt("在的", 3000));
  await sc.tell("在吗");
  await sc.settle();
  const old = sc.get("dots", dot).currentSessionId!;

  faux.script(fauxContextOverflow(21_000, 20_000));
  await sc.tell("第二条");
  await sc.settle();
  const [c] = compactionsOf(sc, dot);
  expect(c).toMatchObject({ trigger: "emergency", status: "failed", error: "窗口 20000 token，放不下摘要请求", newSessionId: null });
  expect(faux.payloadsOf("summary_serialized")).toHaveLength(0);
  expect(faux.payloadsOf("summary_in_prefix")).toHaveLength(0);
  expect(sc.get("dots", dot)).toMatchObject({ status: "context_full", compacting: false, currentSessionId: old });
  const full = sc.find("notifications", { dotId: dot, kind: "context_full" });
  expect(full.map((n) => n.body)).toEqual(['小点 压缩失败：窗口 20000 token，放不下摘要请求。可以点"重试压缩"，或者"新开会话"从头开始。']);
  expect(sc.find("notifications", { dotId: dot, kind: "compaction_failed" })).toHaveLength(0);

  // 新开会话：回到 idle，之后照常回答
  const r = await web.post(`/dots/${dot}/sessions`, {});
  expect(r.status).toBeLessThan(300);
  await sc.settle();
  expect(sc.get("dots", dot).currentSessionId).not.toBe(old);
  faux.script(fauxAssistantMessage("新会话"));
  await sc.tell("第三条");
  await sc.settle();
  expect(sc.get("dots", dot).status).toBe("idle");
  expect(textOf(sessionRows(sc, sc.get("dots", dot).currentSessionId!).at(-1)!.message)).toBe("新会话");
});
