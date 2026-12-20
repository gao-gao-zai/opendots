// SPDX-License-Identifier: GPL-3.0-or-later
import type { BotCapabilities, BotCard, BotEvent, BotFeatures, BotPlatform } from "@opendots/contracts";
import { setTimeout as delay } from "node:timers/promises";

export type Endpoint = { platform: BotPlatform; botId: string; features: BotFeatures };
export type Receipt = { state: "sent"; id: string; index?: string; buttons?: boolean } |
  { state: "expired"; superseded?: true } | { state: "rejected" | "unknown" };

// 判定旧帧尚未送出时，观察器可以继续获取新快照。已开始的流和送达未知不适用。
export class Superseded extends Error {}
export interface Hooks {
  signal: AbortSignal;
  menu?(): Record<string, string>;
  ready(connected: boolean, status: string): void;
  accept(event: BotEvent): Promise<void>;
}
export interface Transport {
  capabilities: BotCapabilities;
  listen(hooks: Hooks): Promise<void>;
  ack(event: BotEvent, signal: AbortSignal): Promise<void>;
  send(event: BotEvent, card: BotCard, signal: AbortSignal, edit?: string, visible?: () => boolean,
    latestFinal?: () => BotCard | undefined): Promise<Receipt>;
}

/** 只记录类别。平台错误、URL、认证头、响应体都不进入日志。 */
export class Refused extends Error {
  retry: number;
  status: number;
  constructor(status: number, retry = 0) {
    super("平台拒绝请求");
    this.status = status;
    this.retry = retry;
  }
}
export async function json(url: string, body: unknown, signal: AbortSignal, auth?: string, method = "POST") {
  signal.throwIfAborted();
  const r = await fetch(url, {
    method, redirect: "error", signal: AbortSignal.any([signal, AbortSignal.timeout(40_000)]),
    headers: { "Content-Type": "application/json", ...(auth && { Authorization: "QQBot " + auth }) },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const data = await r.json().catch(() => null) as Record<string, unknown> | null;
  const code = Number(data?.code ?? data?.err_code ?? 0);
  if (r.status === 429 || code === 50002 || data?.error_code === 429) {
    const s = Number((data?.parameters as { retry_after?: number })?.retry_after ?? r.headers.get("retry-after")) || 2;
    throw new Refused(429, Math.max(1, s) * 1000);
  }
  if (r.status >= 500 || r.status === 408) throw new Error("送达待确认");
  if (!r.ok || code || data?.ok === false) throw new Refused(r.status);
  if (!data && r.status !== 204) throw new Error("缺少回执");
  return data ?? {};
}
export async function deliver(run: () => Promise<Receipt>, signal: AbortSignal, expires = Infinity): Promise<Receipt> {
  for (let attempt = 0; ; attempt++) {
    if (signal.aborted || Date.now() >= expires) return { state: "expired" };
    try {
      return await run();
    } catch (e) {
      if (e instanceof Superseded) return { state: "expired", superseded: true };
      if (!(e instanceof Refused)) return { state: "unknown" };
      if (!e.retry || attempt || e.retry > 10_000) return { state: "rejected" };
      await delay(e.retry, undefined, { signal }).catch(() => {});
    }
  }
}
export function cardText(card: BotCard, max: number) {
  // 始终保留文本操作路径，客户端不支持按钮也能继续。
  const actions = card.buttons.map(b => b.label + " /do " + b.ref).join("\n");
  const text = [card.title, ...card.lines].join("\n");
  const budget = max - actions.length - 2;
  const clipped = text.length <= budget ? text :
    text.slice(0, budget - 24).replace(/[\uD800-\uDBFF]$/, "") + "…（完整内容请在主控查看）";
  return actions ? clipped + "\n" + actions : clipped;
}
/** 仅供离线验收。主控注入获准的单项状态投影，不向模拟端暴露业务命令、账号绑定或审批能力。 */
export async function replayStatus(adapter: Transport, signal: AbortSignal,
    scope: { account: string; thread: string; code: string; read(): BotCard | undefined }) {
  const seen = new Set<string>();
  await adapter.listen({ signal, ready: () => {}, accept: async e => {
    if (signal.aborted || e.kind !== "message" || e.account !== scope.account ||
        e.thread !== scope.thread || seen.has(e.eventId)) return;
    seen.add(e.eventId);
    const match = /^\/status\s+([A-Fa-f0-9]{8})$/.exec(e.text.trim());
    if (match?.[1]?.toUpperCase() !== scope.code) return;
    const result = scope.read();
    if (!result) return;
    await adapter.send(e, { title: result.title, lines: result.lines, buttons: [] }, signal);
  } });
}

/** 隔离的文本回放。只提供规范化事件，不接入私用机器人工厂或接收事件声明的权限。 */
export function plainSimulator(record: (text: string) => void, replay: readonly BotEvent[] = []): Transport {
  return {
    capabilities: { format: "text", stream: null, edit: false, menu: null, buttons: false, activePush: false, maxLength: 2000, replyMs: null, minFrameMs: 0 },
    async listen(hooks) {
      hooks.ready(true, "仅供隔离回放");
      for (const event of replay) {
        if (hooks.signal.aborted) break;
        if (event.kind !== "message" || !event.account || !event.eventId || !event.text.trim() || !Number.isFinite(event.at)) continue;
        const { account, thread, eventId, at, text, replyTo } = event;
        await hooks.accept({ kind: "message", account, thread, eventId, at, text, replyTo });
      }
    },
    async ack() {},
    async send(_, card) {
      record(cardText(card, 2000));
      return { state: "sent", id: "simulated" };
    },
  };
}
