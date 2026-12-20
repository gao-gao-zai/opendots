// SPDX-License-Identifier: GPL-3.0-or-later
import { BOT_MENU, type BotEvent } from "@opendots/contracts";
import { randomInt } from "node:crypto";
import { previews, render } from "./render.ts";
import { setTimeout as delay } from "node:timers/promises";
import { z } from "zod";
import { cardText, deliver, json, Refused, type Endpoint, type Transport } from "./transport.ts";

const user = z.object({ id: z.int().positive(), is_bot: z.boolean() });
const message = z.looseObject({
  message_id: z.int().positive(), chat: z.object({ id: z.int().positive(), type: z.literal("private") }),
  from: user, message_thread_id: z.int().positive().optional(), date: z.int().positive(),
  text: z.string().max(4096).optional(),
  reply_to_message: z.looseObject({ message_id: z.int().positive(), from: user }).optional(),
});
const update = z.object({
  update_id: z.int(), message: message.optional(),
  callback_query: z.object({ id: z.string().min(1), from: user, message, data: z.string().max(64) }).optional(),
});
function indirect(m: Record<string, unknown>) {
  return ["sender_chat", "via_bot", "forward_origin", "forward_date", "forward_from", "is_automatic_forward",
    "sender_business_bot", "business_connection_id", "external_reply", "guest_query_id"].some(k => k in m);
}
export function telegramEvent(raw: unknown, bot: string): BotEvent | null {
  const u = update.safeParse(raw).data;
  if (!u) return null;
  const cb = u.callback_query;
  const m = cb?.message ?? u.message;
  if (!m || indirect(m) || (cb && u.message)) return null;
  const from = cb?.from ?? m.from;
  if (from.is_bot || from.id !== m.chat.id) return null;
  const peer = { account: String(from.id), thread: String(m.message_thread_id ?? "") };
  if (cb) {
    if (!m.from.is_bot || String(m.from.id) !== bot) return null;
    return { ...peer, kind: "callback", ref: cb.data, at: Date.now(), eventId: cb.id, replyTo: String(m.message_id) };
  }
  const reply = m.reply_to_message;
  if (!m.text || (reply && (!reply.from.is_bot || String(reply.from.id) !== bot || indirect(reply)))) return null;
  return { ...peer, at: m.date * 1000, eventId: String(m.message_id), kind: "message",
    text: m.text.trim(), replyTo: reply ? String(reply.message_id) : undefined };
}
export function telegram(config: Endpoint, credential: string, owner: string | null): Transport {
  const call = async (method: string, body: unknown, signal: AbortSignal) =>
    (await json("https://api.telegram.org/bot" + credential + "/" + method, body, signal)).result;
  return {
    capabilities: { format: "entities", stream: config.features.stream ? "draft" : null, edit: true, menu: "commands",
      buttons: config.features.buttons, activePush: false, maxLength: 4096, replyMs: null, minFrameMs: 500 },
    async listen(h) {
      let offset: number | undefined;
      let retry = 1000;
      while (!h.signal.aborted) {
        try {
          const who = user.parse(await call("getMe", {}, h.signal));
          if (!who.is_bot || String(who.id) !== config.botId) return h.ready(false, "令牌与机器人编号不匹配");
          let lastMenu: string | undefined;
          const refreshMenu = async () => {
            if (!owner || h.signal.aborted) return;
            const commands = Object.entries(h.menu?.() ?? BOT_MENU).map(([command, description]) => ({ command, description }));
            const version = JSON.stringify(commands);
            if (lastMenu === version) return;
            lastMenu = version;
            const ok = await call("setMyCommands", { scope: { type: "chat", chat_id: owner }, commands },
              h.signal).catch(() => false);
            h.ready(true, ok ? "已连接，等待本人私聊" : "已连接，菜单不可用，发送 /help");
          };
          if (owner) await refreshMenu();
          else h.ready(true, "已连接，等待本人私聊");
          while (!h.signal.aborted) {
            const batch = z.array(z.looseObject({ update_id: z.int() })).parse(await call("getUpdates",
              { allowed_updates: ["message", "callback_query"], offset, timeout: 25 }, h.signal));
            retry = 1000;
            const pending: Promise<void>[] = [];
            for (const raw of batch) {
              const event = telegramEvent(raw, config.botId);
              if (!event) continue;
              // Let the service acknowledge later callbacks in this batch
              // before the first command finishes. Binding stays sequential.
              if (owner) pending.push(h.accept(event));
              else await h.accept(event);
            }
            const failed = (await Promise.allSettled(pending)).find(r => r.status === "rejected");
            if (failed) throw failed.reason;
            if (batch.length) offset = batch.at(-1)!.update_id + 1;
            await refreshMenu();
          }
        } catch (e) {
          if (h.signal.aborted) return;
          if (e instanceof Refused && [401, 404, 409].includes(e.status))
            return h.ready(false, "请检查令牌、Webhook 或其他轮询实例");
          h.ready(false, "轮询中断，正在重连");
          await delay(e instanceof Refused && e.retry || retry, undefined, { signal: h.signal });
          retry = Math.min(retry * 2, 60_000);
        }
      }
    },
    async ack(event, signal) {
      await call("answerCallbackQuery", { callback_query_id: event.eventId }, signal);
    },
    async send(event, card, signal, edit, visible = () => true) {
      if (!event.eventId.trim() || (owner && event.account !== owner)) return { state: "rejected" };
      const text = cardText(card, 4096);
      const peer = { chat_id: event.account, message_thread_id: event.thread ? Number(event.thread) : undefined };
      if (!edit && config.features.stream && event.kind === "message") {
        const draft_id = randomInt(1, 2 ** 31);
        const frames = previews(card);
        for (const [i, preview] of frames.entries()) {
          if (i) await delay(500, undefined, { signal }).catch(() => {});
          if (!visible() || signal.aborted) return { state: "expired" };
          try { await call("sendMessageDraft", { ...peer, draft_id, text: preview }, signal); }
          catch { break; } // An unsupported draft must not swallow the formal response.
        }
      }
      const formatted = render(text, card.title);
      const send = async (rich: boolean, mid?: string) => {
        if (!visible()) return { state: "expired" as const, superseded: true as const };
        const result = await call(mid ? "editMessageText" : "sendMessage", {
          ...(mid ? { chat_id: event.account, message_id: Number(mid) } : peer),
          text: rich ? formatted.plain : text, link_preview_options: { is_disabled: true }, protect_content: true,
          entities: rich ? formatted.entities : undefined,
          reply_markup: rich && config.features.buttons && card.buttons.length ? {
            inline_keyboard: card.buttons.map(b => [{ text: b.label, callback_data: b.ref }]),
          } : undefined,
        }, signal);
        return { state: "sent" as const, id: String(z.object({ message_id: z.int().positive() }).parse(result).message_id),
          buttons: rich && config.features.buttons && !!card.buttons.length };
      };
      return deliver(async () => {
        try {
          return await send(true, edit);
        } catch (e) {
          if (e instanceof Refused && e.status === 400) return send(false, edit);
          throw e;
        }
      }, signal);
    },
  };
}
