// SPDX-License-Identifier: GPL-3.0-or-later
// 场景 40–44（任务单的生命周期）共用的小工具：按 Dot 拆出送进模型的每一批、读命令回执里的拒绝、
// 让 Dot 直接调一次工具而不 settle（有信息搜集任务故意一直在跑时，settle 会一直等下去）。
import type { TranscriptContext } from "@earendil-works/pi-ai";
import { Scenario, envelopeItems, fauxAssistantMessage, fauxToolCall, lastToolResult, textOf, type EnvelopeItem } from "../../src/index.ts";

/** 送进某个 Dot 的一批：哪一次模型请求、拆出的信封项、原文。 */
export interface Batch {
  /** 这个 Dot 的第几次模型请求（从 0 数）。 */
  request: number;
  items: EnvelopeItem[];
  text: string;
}

/**
 * 某个 Dot 收到的每一批（按先后）：模型请求里最后一条是 user 消息的，就是平台送进去的一批（新的一批或者插话）。
 * 工具结果之后接着发的请求最后一条是 toolResult，不算。
 */
export function dotBatches(sc: Scenario, dotId: string): Batch[] {
  const out: Batch[] = [];
  sc.model.for(dotId).requests.forEach((ctx, request) => {
    const last = ctx.messages.at(-1) as { role?: string } | undefined;
    if (last?.role !== "user") return;
    const text = textOf(last);
    out.push({ request, items: envelopeItems(text), text });
  });
  return out;
}

/** 某个 Dot 收到的批次里，含有这种条目（可再按属性筛）的那些批。 */
export function batchesWith(sc: Scenario, dotId: string, kind: string, attrs: Record<string, string> = {}): Batch[] {
  return dotBatches(sc, dotId).filter((b) => b.items.some((i) => i.kind === kind && Object.entries(attrs).every(([k, v]) => i.attrs[k] === v)));
}

/** 一批里某种条目（可再按属性筛）。 */
export function itemOf(b: Batch, kind: string, attrs: Record<string, string> = {}): EnvelopeItem | undefined {
  return b.items.find((i) => i.kind === kind && Object.entries(attrs).every(([k, v]) => i.attrs[k] === v));
}

/** 被拒绝的命令（按提交先后）：回执里的 code 和 message（decide 的 reject）。 */
export function rejections(sc: Scenario, type: string): { code: string; message: string }[] {
  const rows = sc.app.db.raw
    .prepare("SELECT error FROM command_receipts WHERE command_type = ? AND status = 'rejected' ORDER BY rowid")
    .all(type) as { error: string | null }[];
  return rows.map((r) => {
    const e = JSON.parse(r.error ?? "{}") as { code?: string; message?: string };
    return { code: e.code ?? "", message: e.message ?? "" };
  });
}

/** 最近一次被拒绝的这种命令。 */
export function lastRejection(sc: Scenario, type: string): { code: string; message: string } | undefined {
  return rejections(sc, type).at(-1);
}

/**
 * 让 Dot 调一次工具，但不 settle：脚本放进这个 Dot 自己的队列，你发一句话唤醒它，等到工具结果出来为止（订阅总线，不轮询）。
 * 有动作故意一直在跑时用它（比如信息搜集的模型一直不回），`dotTool` 里的 settle 会等那个动作结束。
 */
export async function dotToolNoSettle<T = Record<string, unknown>>(
  sc: Scenario,
  dotId: string,
  tool: string,
  args: Parameters<typeof fauxToolCall>[1],
): Promise<T> {
  let got: T | null = null;
  let done!: () => void;
  const seen = new Promise<void>((r) => (done = r));
  sc.model.for(dotId).script(fauxAssistantMessage(fauxToolCall(tool, args)), (ctx: TranscriptContext) => {
    got = lastToolResult<T>(ctx, tool);
    done();
    return fauxAssistantMessage("好的。");
  });
  await sc.tell(`请调用 ${tool}`, { dotId });
  await seen;
  return got as T;
}

/**
 * 你在网页上操作：用一次性配对码换会话 Cookie，再走真实的写接口（7.1、7.2）。场景要用 `http: true` 建。
 * 返回 POST：HTTP 状态码和 JSON 响应体。
 */
export async function webUser(sc: Scenario): Promise<{ post: (path: string, body: unknown) => Promise<{ status: number; body: Record<string, unknown> }> }> {
  const base = `http://127.0.0.1:${sc.app.http!.port}`;
  const pair = await fetch(sc.app.pairing!.issue(), { redirect: "manual" });
  if (pair.status !== 302) throw new Error(`配对失败：HTTP ${pair.status}`);
  const cookie = pair.headers.getSetCookie().map((c) => c.split(";")[0]).join("; ");
  const post = async (path: string, body: unknown) => {
    const r = await fetch(`${base}/api/v1${path}`, { method: "POST", headers: { cookie, origin: base, "content-type": "application/json" }, body: JSON.stringify(body) });
    return { status: r.status, body: (await r.json()) as Record<string, unknown> };
  };
  return { post };
}
