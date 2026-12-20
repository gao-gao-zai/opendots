// SPDX-License-Identifier: GPL-3.0-or-later
import { BOT_MENU, type BotEvent } from "@opendots/contracts";
import { previews, qqEscape as escape, render } from "./render.ts";
import { randomInt } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { z } from "zod";
import { cardText, deliver, json, Refused, Superseded, type Endpoint, type Hooks, type Receipt, type Transport } from "./transport.ts";

const api = "https://api.bot.qq.com";
const openid = z.string().regex(/^[A-Za-z0-9_-]{1,128}$/);
const id = z.string().min(1).max(512);
const base = z.looseObject({
  id, timestamp: z.string().optional(), scene: z.literal("c2c").optional(), chat_type: z.literal(2).optional(),
  application_id: z.string().optional(),
});
const c2c = base.extend({
  author: z.looseObject({ user_openid: openid, bot: z.literal(false).optional() }), content: z.string().max(4096),
  message_type: z.number().optional(), message_scene: z.object({ ext: z.array(z.string()).optional() }).optional(),
  msg_elements: z.array(z.object({ msg_idx: id.optional() })).optional(),
});
const interaction = base.extend({
  user_openid: openid, type: z.union([z.literal(11), z.literal(12)]),
  data: z.object({ resolved: z.object({ button_data: id.optional(), feature_id: id.optional(), message_id: id.optional() }) }),
});
export function qqEvent(type: string, raw: unknown, bot: string, packetId?: unknown): BotEvent | null {
  const d = base.safeParse(raw).data;
  if (!d || (d.application_id !== undefined && d.application_id !== bot) ||
    ["group_openid", "group_member_openid", "guild_id", "channel_id", "forward", "forward_origin"].some(k => k in d)) return null;
  const peer = { thread: "", eventId: d.id, at: d.timestamp ? Date.parse(d.timestamp) : NaN };
  if (type === "C2C_MESSAGE_CREATE") {
    const m = c2c.safeParse(raw).data;
    if (!m || !Number.isFinite(peer.at) || !m.content.trim() || "member_openid" in m.author) return null;
    const replyTo = m.message_scene?.ext?.find(v => v.startsWith("ref_msg_idx="))?.slice(12) ??
      (m.message_type === 103 ? m.msg_elements?.find(e => e.msg_idx)?.msg_idx : undefined);
    if (m.message_type === 103 && !replyTo) return null;
    return { ...peer, account: m.author.user_openid, kind: "message", text: m.content.trim(), replyTo };
  }
  if (type !== "INTERACTION_CREATE") return null;
  const i = interaction.safeParse(raw).data;
  if (!i || (i.scene !== "c2c" && i.chat_type !== 2)) return null;
  const resolved = i.data.resolved;
  // ACK and deduplication use the interaction ID. Passive replies require the
  // envelope ID, with the official SDK fallback for packets without an ID.
  const replyEventId = packetId === undefined ? "INTERACTION_CREATE:" + i.id : id.safeParse(packetId).data;
  if (!replyEventId) return null;
  const who = { ...peer, replyEventId, account: i.user_openid, at: i.timestamp ? peer.at : Date.now() };
  if (i.type === 12) {
    const key = resolved.feature_id;
    if (!key || !Object.hasOwn(BOT_MENU, key)) return null;
    return { ...who, kind: "menu", command: key as keyof typeof BOT_MENU };
  }
  if (!resolved.button_data) return null;
  return { ...who, kind: "callback", ref: resolved.button_data, replyTo: resolved.message_id };
}

interface Session { id?: string; seq?: number }
export async function gateway(url: string, bot: string, token: string, hooks: Hooks, session: Session, buttons: boolean) {
  const u = new URL(url);
  if (u.protocol !== "wss:" || !u.hostname.endsWith(".qq.com") || u.username || u.password) throw new Refused(403);
  hooks.signal.throwIfAborted();
  return new Promise<number>((resolve) => {
    const ws = new WebSocket(url);
    let missed = false;
    let heartbeat: ReturnType<typeof setInterval> | undefined;
    let ready = false;
    let closed = false;
    const abort = () => close(1000);
    function close(code: number) {
      if (closed) return;
      closed = true;
      clearInterval(heartbeat);
      clearTimeout(timeout);
      hooks.signal.removeEventListener("abort", abort);
      ws.close();
      resolve(code);
    }
    const timeout = setTimeout(() => close(1006), 30_000);
    hooks.signal.addEventListener("abort", abort, { once: true });
    ws.onclose = e => close(e.code);
    ws.onerror = () => close(1006);
    ws.onmessage = e => {
      if (closed || hooks.signal.aborted) return;
      try {
        const packet = JSON.parse(String(e.data)) as { id?: unknown; op: number; s?: number; t?: string; d: unknown };
        if (packet.op === 10) {
          const ms = z.object({ heartbeat_interval: z.int().min(1000).max(180000) }).parse(packet.d).heartbeat_interval;
          if (heartbeat) return close(1006);
          ws.send(JSON.stringify(session.id && session.seq !== undefined
            ? { op: 6, d: { token: "QQBot " + token, session_id: session.id, seq: session.seq } }
            : { op: 2, d: { token: "QQBot " + token, intents: (1 << 25) | (buttons ? 1 << 26 : 0), shard: [0, 1] } }));
          heartbeat = setInterval(() => {
            if (missed || ws.readyState !== WebSocket.OPEN) return close(1006);
            missed = true;
            ws.send(JSON.stringify({ op: 1, d: session.seq ?? null }));
          }, ms);
        } else if (packet.op === 11) missed = false;
        else if (packet.op === 7 || packet.op === 9) close(packet.op === 9 && packet.d !== true ? 4009 : 1006);
        else if (packet.op === 0 && packet.t) {
          if (typeof packet.s === "number") session.seq = packet.s;
          if (packet.t === "READY" || packet.t === "RESUMED") {
            if (packet.t === "READY") session.id = z.object({ session_id: id }).parse(packet.d).session_id;
            clearTimeout(timeout);
            ready = true;
            hooks.ready(true, "已连接官方 C2C 网关");
          } else if (ready) {
            const event = qqEvent(packet.t, packet.d, bot, packet.id);
            if (event) void hooks.accept(event).catch(() => close(1006));
          }
        }
      } catch {
        close(1006);
      }
    };
  });
}
const sent = z.object({ id, ext_info: z.object({ ref_idx: id.optional() }).optional() });
function receipt(data: unknown, buttons = false): Receipt {
  const r = sent.parse(data);
  return { state: "sent", id: r.id, index: r.ext_info?.ref_idx, buttons };
}
export function qq(config: Endpoint, clientSecret: string): Transport {
  const { features: f, botId: appId } = config;
  let token = "";
  let valid = 0;
  async function auth(signal: AbortSignal) {
    if (Date.now() >= valid) {
      const r = await json(api + "/app/getAppAccessToken", { appId, clientSecret }, signal);
      token = z.string().min(1).parse(r.access_token);
      valid = Date.now() + Math.max(0, (Number(r.expires_in) || 7200) - 120) * 1000;
    }
    return token;
  }
  const rich = f.markdown || !!f.template;
  return {
    capabilities: { format: f.template ? "template" : f.markdown ? "markdown" : "text",
      stream: f.stream && f.markdown ? "replace" : null, menu: "manual", edit: false,
      buttons: rich && f.buttons, activePush: false, maxLength: 1600, replyMs: 300_000, minFrameMs: 500 },
    async listen(h) {
      let session: Session = {};
      let retry = 1000;
      while (!h.signal.aborted) {
        let wait = retry;
        try {
          const key = await auth(h.signal);
          const res = await json(api + "/gateway", undefined, h.signal, key, "GET");
          const code = await gateway(z.string().parse(res.url), appId, key, h, session, f.buttons);
          if (code === 4914 || code === 4915) return h.ready(false, "请检查 C2C 事件权限、按钮权限及沙箱状态");
          if (code === 4004) valid = 0;
          if ([4006, 4007, 4009].includes(code) || (code >= 4900 && code <= 4913)) session = {};
          if (code === 4008) wait = 60_000;
        } catch (e) {
          if (h.signal.aborted) return;
          if (e instanceof Refused) {
            if (e.status === 401) valid = 0;
            if (e.status === 403) return h.ready(false, "网关不可用，请检查凭据和平台权限");
            wait = e.retry || retry;
          }
        }
        h.ready(false, "检查凭据与网关权限，正在重连");
        await delay(wait, undefined, { signal: h.signal });
        retry = Math.min(60_000, retry * 2);
      }
    },
    async ack(e, signal) {
      await json(api + "/interactions/" + encodeURIComponent(e.eventId), { code: 0 }, signal, await auth(signal), "PUT");
    },
    async send(e, card, signal, _edit, visible = () => true, latestFinal) {
      if (!e.eventId.trim() || !Number.isFinite(e.at) || (e.kind !== "message" && !e.replyEventId?.trim()))
        return { state: "rejected" };
      const expires = e.at + 300_000;
      const path = api + "/v2/users/" + openid.parse(e.account);
      let started = false;
      let finished = false;
      const post = async (stream: boolean, body: object) => {
        const key = await auth(signal);
        if (Date.now() >= expires) throw new Refused(410);
        if (finished || !visible()) {
          if (!started) throw new Superseded();
          const current = latestFinal?.();
          if (!current || current.buttons.length) throw new Refused(410);
          const full = render(cardText(current, 1600), current.title).markdown;
          if (full.length > 1600) throw new Refused(410);
          body = { ...body, content_raw: full, input_state: 10 };
          finished = true;
        }
        return json(path + (stream ? "/stream_messages" : "/messages"), body, signal, key);
      };
      const seq = randomInt(1, 65536);
      const anchor = { msg_seq: seq, ...(e.kind === "message" ? { msg_id: e.eventId } : { event_id: e.replyEventId }) };
      const text = cardText(card, 1600);
      const formatted = render(text, card.title);
      const frames = previews(card);
      let stream = f.markdown && f.stream && e.kind === "message" && !card.buttons.length &&
        formatted.markdown.length <= 1600 && Date.now() + frames.length * 500 + 1000 < expires;
      return deliver(async () => {
        if (stream) {
          const frame = { ...anchor, event_id: e.eventId, input_mode: "replace", content_type: "markdown" };
          let first;
          try {
            first = sent.parse(await post(true, { ...frame, content_raw: escape(frames[0]!), input_state: 1, index: 0 }));
          } catch (error) {
            if (!(error instanceof Refused) || error.retry || error.status !== 400) throw error;
          }
          stream = false;
          if (first) {
            started = true;
            for (let index = 1; index <= frames.length; index++) {
              await delay(500, undefined, { signal });
              if (Date.now() >= expires || (!visible() && !latestFinal?.())) return { state: "expired" };
              const done = index === frames.length;
              const next = { ...frame, content_raw: done ? formatted.markdown : escape(frames[index]!),
                stream_msg_id: first.id, input_state: done ? 10 : 1, index };
              const result = await deliver(async () => receipt(await post(true, next)), signal, expires);
              if (done || finished || result.state !== "sent") return result;
            }
            return { state: "unknown" };
          }
        }
        const richText = f.template ? escape(text) : "**" + escape(card.title) + "**" +
          formatted.markdown.slice(escape(card.title).length);
        if (rich && richText.length <= 1600) {
          const markdown = f.template ? { custom_template_id: f.template, params: [{ key: "body", values: [richText] }] } :
            { content: richText };
          const keyboard = f.buttons && card.buttons.length ? { content: { rows: card.buttons.map(b => ({
            buttons: [{ id: b.ref, render_data: { label: b.label, visited_label: "已点击", style: 1 },
              action: { type: 1, data: b.ref, permission: { type: 2 }, unsupport_tips: "请用 /do 操作" } }],
          })) } } : undefined;
          try {
            return receipt(await post(false, { ...anchor, msg_type: 2, markdown, keyboard }), !!keyboard);
          } catch (error) {
            if (!(error instanceof Refused) || error.retry || error.status !== 400) throw error;
          }
        }
        return receipt(await post(false, { ...anchor, msg_type: 0, content: text }));
      }, signal, expires);
    },
  };
}
