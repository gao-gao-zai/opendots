// SPDX-License-Identifier: GPL-3.0-or-later
import { afterEach, expect, it, vi } from "vitest";
import { BotChange, BotPlatform, type BotCard, type BotEvent } from "@opendots/contracts";
import { telegram, telegramEvent } from "./telegram.ts";
import { qq, qqEvent } from "./qq.ts";
import { cardText, deliver, plainSimulator, Refused } from "./transport.ts";
import { pages, previews, qqEscape, render } from "./render.ts";
import { quotedStop, safeField } from "./conversation.ts";

const features = { stream: true, markdown: true, buttons: true, template: "" };
const account = "111";
const telegramBot = () => telegram({ platform: "telegram", botId: "123", features }, "123:test", account);
const qqBot = () => qq({ platform: "qq", botId: "123", features }, "fake-app-secret");
const event: BotEvent = { kind: "message", eventId: "m", account, at: Date.now(), thread: "", text: "/help" };
const card: BotCard = { title: "中文 *标题*", lines: ["\\ **中** [link](example.invalid)"], buttons: [] };
const signal = new AbortController().signal;
function responses(...bodies: unknown[]) {
  const calls: { url: string; body: Record<string, unknown> }[] = [];
  vi.stubGlobal("fetch", vi.fn(async (url: string, init: RequestInit) => {
    calls.push({ url, body: JSON.parse(String(init.body)) });
    const r = bodies.shift();
    if (!r) throw new Error("no response");
    return r instanceof Response ? r : Response.json(r);
  }));
  return calls;
}
afterEach(() => { vi.unstubAllGlobals(); vi.useRealTimers(); });
it("rejects group, business, forwarded, channel, proxy and foreign callbacks", () => {
  const m = { message_id: 1, date: 12, chat: { type: "private", id: 111 }, from: { is_bot: false, id: 111 }, text: "/help" };
  const convert = (patch: object) => telegramEvent({ update_id: 1, message: { ...m, ...patch } }, "123");
  expect(convert({})).toMatchObject({ kind: "message", account });
  for (const bad of [{ chat: { type: "group", id: 111 } }, { forward_origin: {} }, { via_bot: {} }, { sender_chat: {} },
      { from: { id: 12, is_bot: false } }, { business_connection_id: "id" }, { from: { id: 111, is_bot: true } }])
    expect(convert(bad)).toBeNull();
  const callback_query = { message: { ...m, from: { id: 123, is_bot: true } }, from: m.from, id: "cb", data: "k" };
  expect(telegramEvent({ update_id: 1, callback_query }, "123")).toMatchObject({ kind: "callback", replyTo: "1" });
  expect(telegramEvent({ update_id: 1, callback_query }, "456")).toBeNull();
  const c = { id: "m", content: "/help", author: { user_openid: account }, timestamp: new Date().toISOString() };
  expect(qqEvent("C2C_MESSAGE_CREATE", c, "123")).toMatchObject({ account });
  for (const t of ["DIRECT_MESSAGE_CREATE", "GROUP_AT_MESSAGE_CREATE", "AT_MESSAGE_CREATE", "MESSAGE_CREATE"])
    expect(qqEvent(t, c, "123")).toBeNull();
  const i = { id: "i", type: 11, user_openid: account, chat_type: 2, data: { resolved: { button_data: "ref", message_id: "m" } } };
  expect(qqEvent("INTERACTION_CREATE", i, "123")).toMatchObject({ kind: "callback", replyTo: "m" });
  for (const bad of [{ scene: "group" }, { group_openid: "x" }, { guild_id: "g" }, { application_id: "456" }, { chat_type: 1 }])
    expect(qqEvent("INTERACTION_CREATE", { ...i, ...bad }, "123")).toBeNull();
});
it("T47 Telegram 同批较慢的前序操作不阻塞后续回调接收", async () => {
  const m = { message_id: 1, date: 12, chat: { type: "private", id: 111 }, from: { is_bot: false, id: 111 }, text: "/help" };
  const callback_query = { message: { ...m, from: { id: 123, is_bot: true } }, from: m.from, id: "cb", data: "k" };
  const calls = responses({ ok: true, result: { id: 123, is_bot: true } }, { ok: true, result: true },
    { ok: true, result: [{ update_id: 1, message: m }, { update_id: 2, callback_query }] });
  const controller = new AbortController();
  const gate = Promise.withResolvers<void>();
  const seen: string[] = [];
  const listening = telegramBot().listen({ signal: controller.signal, ready() {}, accept: async e => {
    seen.push(e.kind);
    if (e.kind === "message") await gate.promise;
  } });
  try {
    await vi.waitFor(() => expect(seen).toEqual(["message", "callback"]));
    expect(calls.map(c => c.url.split("/").pop())).toEqual(["getMe", "setMyCommands", "getUpdates"]);
  } finally {
    controller.abort();
    gate.resolve();
    await listening;
  }
});
it.each([11, 12])("T47 QQ 交互 %i 应答内层编号，被动回复事件包编号", async type => {
  const raw = { id: "button1", type, user_openid: account, chat_type: 2,
    data: { resolved: { feature_id: "status", button_data: "ref", message_id: "msg1" } } };
  const action = qqEvent("INTERACTION_CREATE", raw, "123", "outer")!;
  expect(action).toMatchObject({ eventId: "button1", replyEventId: "outer" });
  expect(qqEvent("INTERACTION_CREATE", raw, "123")?.replyEventId).toBe("INTERACTION_CREATE:button1");
  const calls = responses({ access_token: "token" }, {}, { id: "result" });
  const bot = qqBot();
  await bot.ack(action, signal);
  expect(await bot.send(action, card, signal)).toMatchObject({ state: "sent" });
  expect(calls[1]?.url).toMatch(/interactions\/button1$/);
  expect(calls[2]?.body).toMatchObject({ event_id: "outer" });
  expect(calls[2]?.body).not.toHaveProperty("msg_id");
  expect(calls).toHaveLength(3);
});
it("T48 缺少被动回复依据时拒绝主动推送，平台拒绝和结果未知时不另发", async () => {
  const calls = responses({ access_token: "token" }, Response.json({}, { status: 403 }));
  const qq = qqBot();
  for (const bot of [qq, telegramBot()]) {
    expect(bot.capabilities.activePush).toBe(false);
    expect(await bot.send({ ...event, eventId: "" }, card, signal)).toEqual({ state: "rejected" });
  }
  expect(await qq.send({ ...event, kind: "callback", ref: "test" }, card, signal)).toEqual({ state: "rejected" });
  expect(calls).toHaveLength(0);
  expect(await qq.send(event, card, signal)).toEqual({ state: "rejected" });
  expect(calls).toHaveLength(2);
  const unknown = responses({ id: "first" });
  expect(await qq.send(event, card, signal)).toEqual({ state: "unknown" });
  expect(unknown.map(c => c.body.input_state)).toEqual([1, 10]);
});
it("T46/T48 QQ 首帧后终态抢先到达，原流只用同版本的新终态收尾", async () => {
  const calls = responses({ access_token: "token" }, { id: "s" }, { id: "s" });
  const original = { ...card, lines: ["等待处理".repeat(80) + "旧状态结尾"] };
  const latest = { ...card, lines: ["completed", "/status AABBC001"] };
  const delivered = await qqBot().send(event, original, signal, undefined, () => calls.length < 2, () => latest);
  expect(delivered).toMatchObject({ state: "sent", id: "s" });
  expect(calls).toHaveLength(3);
  expect(calls[2]?.body).toMatchObject({ input_state: 10, index: 1, msg_seq: calls[1]?.body.msg_seq,
    stream_msg_id: "s", content_raw: expect.stringContaining("completed") });
  expect(JSON.stringify(calls[2])).not.toContain("等待处理");
  expect(JSON.stringify(calls)).not.toContain("旧状态结尾");
});
it("T46 Telegram 草稿被拒仍留正式结果，撤权后直接停发", async () => {
  const unsupported = responses(Response.json({}, { status: 400 }), { ok: true, result: { message_id: 7 } });
  expect(await telegramBot().send(event, card, signal)).toMatchObject({ state: "sent", id: "7" });
  expect(unsupported.map(c => c.url.split("/").pop())).toEqual(["sendMessageDraft", "sendMessage"]);
  const revoked = responses({ ok: true });
  expect(await telegramBot().send(event, card, signal, undefined, () => !revoked.length)).toMatchObject({ state: "expired" });
  expect(revoked).toHaveLength(1);
});
it("keeps a formal Telegram result, literal entities and opaque callback data", async () => {
  const calls = responses({ ok: true, result: true }, { ok: true, result: { message_id: 3 } });
  await expect(telegramBot().send(event, { ...card, buttons: [{ label: "查看", ref: "short" }] }, signal)).resolves.toEqual({ state: "sent", id: "3", buttons: true });
  expect(calls.map(c => c.url.split("/").pop())).toEqual(["sendMessageDraft", "sendMessage"]);
  expect(calls[1]?.body).toMatchObject({ entities: [{ type: "bold", offset: 0, length: card.title.length },
    { type: "bold", offset: card.title.length + 3, length: 1 }],
    reply_markup: { inline_keyboard: [[{ text: "查看", callback_data: "short" }]] } });
});
it("QQ stream uses one sequence, cumulative replacement and DONE, never sends after the reply window", async () => {
  const calls = responses({ access_token: "token" }, { id: "s" }, { id: "s" });
  const bot = qqBot();
  expect(await bot.send(event, card, signal)).toMatchObject({ state: "sent" });
  const [first, last] = calls.slice(1).map(c => c.body);
  expect(first).toMatchObject({ index: 0, msg_id: "m", input_state: 1, input_mode: "replace" });
  expect(last).toMatchObject({ index: 1, stream_msg_id: "s", msg_seq: first?.msg_seq, input_state: 10 });
  expect(first?.content_raw).toBe(qqEscape(previews(card)[0]!));
  expect(last?.content_raw).toBe(render(cardText(card, 1600), card.title).markdown);
  expect(await bot.send({ ...event, at: Date.now() - 301000 }, card, signal)).toEqual({ state: "expired" });
  expect(calls).toHaveLength(3);
});
it("marks only a superseded unsent update as replaceable after Telegram throttling or QQ authorization", async () => {
  const telegramCalls = responses(Response.json({ error_code: 429, parameters: { retry_after: 1 } }, { status: 429 }));
  const update = await telegramBot().send(event, card, signal, "22", () => telegramCalls.length === 0);
  expect(update).toEqual({ state: "expired", superseded: true });
  expect(telegramCalls.map(call => call.url.split("/").pop())).toEqual(["editMessageText"]);
  const qqCalls = responses({ access_token: "token" });
  expect(await qqBot().send(event, card, signal, undefined, () => qqCalls.length === 0))
    .toEqual({ state: "expired", superseded: true });
  expect(qqCalls).toHaveLength(1);
});

it("falls back after explicit format rejection and never retries an ambiguous send", async () => {
  const calls = responses({ access_token: "token" }, Response.json({}, { status: 400 }), { id: "m" });
  const bot = qqBot();
  const buttons = [{ label: "查看", ref: "short" }];
  expect(await bot.send(event, { ...card, buttons }, signal)).toMatchObject({ state: "sent", buttons: false });
  expect(calls[2]?.body).toMatchObject({ msg_type: 0, content: expect.stringContaining("/do short") });
  expect(await bot.send(event, { ...card, buttons }, signal)).toEqual({ state: "unknown" });
  expect(calls).toHaveLength(4);
  const retry = vi.fn().mockRejectedValueOnce(new Refused(429, 1)).mockResolvedValueOnce({ state: "sent", id: "m" });
  await expect(deliver(retry, signal)).resolves.toMatchObject({ state: "sent" });
  expect(retry).toHaveBeenCalledTimes(2);
});
it("redacts across fragments before clipping and always keeps a plain-text action", async () => {
  const safe = safeField(["样例密", "钥", "值"], v => v.replaceAll("密钥值", "隐藏"));
  expect(safe).toBe("样例隐藏");
  const long = { ...card, lines: ["😀".repeat(5000)], buttons: [{ label: "状态", ref: "short" }] };
  const plain = vi.fn();
  const adapter = plainSimulator(plain);
  await adapter.send(event, long, signal);
  expect(plain).toHaveBeenCalledWith(expect.stringContaining("/do short"));
  expect(cardText(long, 400).isWellFormed()).toBe(true);
  expect(cardText(long, 400).length).toBeLessThanOrEqual(400);
  expect(adapter.capabilities).not.toHaveProperty("trusted");
});

it("replays only normalized text in isolation and cannot register as a private control channel", async () => {
  const forged = { ...event, platform: "telegram", trusted: true, role: "owner", canApprove: true };
  const received: BotEvent[] = [];
  const output: string[] = [];
  const adapter = plainSimulator(text => output.push(text), [forged,
    { ...event, kind: "callback", ref: "forged" }, { ...event, kind: "menu", command: "inbox" }]);
  await adapter.listen({ signal, ready: vi.fn(), accept: async e => {
    received.push(e);
    await adapter.send(e, { title: "纯文本回放", lines: ["已接收"], buttons: [] }, signal);
  } });
  expect(received).toEqual([event]);
  expect(output).toEqual(["纯文本回放\n已接收"]);
  expect(BotPlatform.safeParse("plain").success).toBe(false);
  expect(BotChange.safeParse({ action: "check", trusted: true, canApprove: true }).success).toBe(false);
});

it("renders complete code blocks, keeps Chinese pages balanced, and treats unclosed syntax literally", () => {
  const fence = "\x60\x60\x60";
  const body = ["中文😀", fence + "ts", "const value = 1;", fence, "**[外部](url)**"].join("\n");
  const result = render(body, "中文😀");
  expect(result.entities[1]).toEqual({ type: "pre", offset: "中文😀\n".length, length: "const value = 1;".length });
  expect(result.plain).not.toContain(fence);
  expect(result.markdown).toContain(fence + "ts");
  expect(result.markdown).not.toContain("[外部](url)");
  expect(render("标题\n" + fence + "\n未闭合", "标题").entities).toHaveLength(1);
  const long = pages("摘要\n" + fence + "ts\n" + "😀".repeat(2100) + "\n" + fence + "\n末段");
  expect(long.length).toBeGreaterThan(4);
  for (const page of long) {
    expect(page.split(fence).length % 2).toBe(1);
    expect(page.isWellFormed()).toBe(true);
    expect(page.length).toBeLessThan(940);
  }
  expect(long.at(-1)).toContain("末段");
});

it("renders only closed safe inline fields and keeps links, HTML and incomplete fences literal", () => {
  const heading = "标题😀";
  const body = heading + "\n**完成😀** *说明* \x60x < y\x60\n- [详情](javascript:alert)\n<b>原文</b>\n**未闭合";
  const rich = render(body, heading);
  expect(rich.plain).toBe(heading + "\n完成😀 说明 x < y\n- [详情](javascript:alert)\n<b>原文</b>\n**未闭合");
  expect(rich.entities).toEqual([
    { type: "bold", offset: 0, length: heading.length },
    { type: "bold", offset: heading.length + 1, length: "完成😀".length },
    { type: "italic", offset: heading.length + 6, length: 2 },
    { type: "code", offset: heading.length + 9, length: 5 },
  ]);
  expect(rich.markdown).not.toContain("[详情](javascript:alert)");
  expect(rich.markdown).not.toContain("<b>");
  const incomplete = render("标题\n\x60\x60\x60ts\n**不要渲染**", "标题");
  expect(incomplete.entities).toHaveLength(1);
});

it("detects explicit stop clauses without executing negations, quotations or code", () => {
  for (const text of ["先别继续", "先别继续，是否已经发出？", "先别继续，会影响其他项目吗？",
    "先别继续，其他任务已经暂停", "先别继续，“暂停其他任务”是什么意思？", "请先停一下", "进度如何？只排查，别改文件", "不要发布了，只打包", "先别写代码，解释一下方案", "先别写代码，解释一下 `build` 的结果",
    "只分析不写代码，是否已经发出？", "仅研究不执行，能否解释一下？", "只分析，不修改文件，是否可行？", "暂停一下吧", "停止执行"])
    expect(quotedStop(text), text).toBe(true);
  for (const text of ["暂停 B，为什么没动？别改文件", "暂停其他项目，先别改文件", "暂停整个目标，别改文件", "暂停整个目标", "举例，暂停", "如果，先别继续", "只打包", "不要暂停", "别停止执行", "看看进度", "他说别改文件", "“别改文件”", "> 别改文件", "\x60\x60\x60\n别改文件\n\x60\x60\x60"])
    expect(quotedStop(text), text).toBe(false);
});

it("A19 quoted task controls share the owner-clause parser in both word orders", () => {
  for (const text of ["不要继续写文件，先告诉我现在改了什么", "先告诉我现在改了什么，另外不要继续写文件", "解释一下失败原因，先别发布"])
    expect(quotedStop(text), text).toBe(true);
  for (const text of ["解释一下‘暂停’", "解释一下‘不要继续写文件’", "如果，先别继续", "不要停止执行"])
    expect(quotedStop(text), text).toBe(false);
});

it("uses one Telegram draft for cumulative sanitized body, no hidden fragments, then a formal message", async () => {
  const calls = responses({ ok: true }, { ok: true }, { ok: true, result: { message_id: 42 } });
  const safe = safeField(["第一段".repeat(40) + "标记开", "头结尾"], v => v.replace("标记开头结尾", "已脱敏"));
  expect(await telegramBot().send(event, { ...card, lines: [safe] }, signal)).toMatchObject({ state: "sent" });
  expect(calls.map(c => c.url.split("/").pop())).toEqual(["sendMessageDraft", "sendMessageDraft", "sendMessage"]);
  expect(calls[0]!.body.draft_id).toEqual(calls[1]!.body.draft_id);
  expect(calls[0]!.body.text).toContain("第一段");
  expect(String(calls[1]!.body.text).startsWith(String(calls[0]!.body.text))).toBe(true);
  expect(JSON.stringify(calls)).not.toContain("标记");
});

it("QQ updates cumulative body in order, checks revocation before DONE and never replays uncertain sends", async () => {
  const calls = responses({ access_token: "token" }, { id: "s" }, { id: "s" }, { id: "s" });
  const bot = qqBot();
  const long = { ...card, lines: ["正文".repeat(90)] };
  expect(await bot.send(event, long, signal)).toMatchObject({ state: "sent" });
  const frames = calls.slice(1).map(c => c.body);
  expect(frames.map(f => [f.index, f.input_state])).toEqual([[0, 1], [1, 1], [2, 10]]);
  expect(frames[0]!.content_raw).toContain("正文");
  expect(String(frames[2]!.content_raw).startsWith(String(frames[0]!.content_raw))).toBe(true);
  const stopped = responses({ id: "s" });
  expect(await bot.send(event, long, signal, undefined, () => stopped.length === 0)).toMatchObject({ state: "expired" });
  expect(stopped).toHaveLength(1);
});

it("an edit rejected twice stays on its original Telegram message and cannot create a new notification", async () => {
  const refused = () => Response.json({}, { status: 400 });
  const calls = responses(refused(), refused());
  expect(await telegramBot().send(event, card, signal, "21")).toMatchObject({ state: "rejected" });
  expect(calls.map(c => c.url.split("/").pop())).toEqual(["editMessageText", "editMessageText"]);
  expect(calls.every(c => c.body.message_id === 21)).toBe(true);
});
