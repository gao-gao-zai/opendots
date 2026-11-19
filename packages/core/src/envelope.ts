// SPDX-License-Identifier: GPL-3.0-or-later
// 信封（m1-spec 3.3，D-135）：平台生成，让 Dot 分清"谁说的"和"内容从哪里来"。
import { DeliveryKind } from "@opendots/contracts";
import type { Delivery, DeliverySource } from "@opendots/contracts";

/**
 * 信封条目的全部 kind（m3-spec 8.4）。kind 不是枚举，这里只是登记：renderItem 的 user_profile 特例、
 * 压缩认触发（7.6）、testkit 假模型认请求、提示词单测核对提到的 kind 都对着它。新加 kind 要在这里登记。
 */
export const ITEM_KINDS = [
  // 投递（DeliveryKind 全部）
  ...DeliveryKind.options,
  // 一批末尾平台附加的（m2-spec 3.3）
  "status_update",
  "status_board",
  // 工具结果里包的内容
  "tool_result",
  "tool_error",
  "messages",
  "timeline",
  "changes",
  "doc_diff",
  "report",
  "workspace_tree",
  "workspace_files",
  "workspace_branches",
  "workspace_log",
  "workspace_diffstat",
  "workspace_doc_toc",
  "workspace_doc_section",
  "work_order_text",
  "work_order_origin",
  // 信息搜集
  "info_question",
  "info_failure",
  // 里程碑 3（m3-spec 6.1、7.6、8.4）。user_profile 也是投递种类，已经在上面
  "memory_index",
  "memory",
  "compaction",
  "compaction_flush",
  "compaction_request",
  "compaction_summary",
  "earlier_user_message",
] as const;
export type ItemKind = (typeof ITEM_KINDS)[number];

/** 来源不是 user 的正文里，`<<od:` 一律转义成 `<\<od:`。 */
export function escapeEnvelope(text: string): string {
  return text.replaceAll("<<od:", "<\\<od:");
}

/**
 * 信封头里的属性。值可能带着别人写的文字（Dot 写的路径、Agent 起的标题……）：空白和 > 换成 _（不让它截断或者冒充属性），
 * `<<od:` 照正文的规则转义（escapeEnvelope），信封头里也不会出现能当成标记的写法。
 * 调用方自己转义过一次的（比如 workspace_read、doc_diff 的 path）再转义一次不变：`<\<od:` 里没有 `<<od:`。
 */
function attrString(attrs: Record<string, string>): string {
  return Object.entries(attrs)
    .filter(([, v]) => v !== "")
    .map(([k, v]) => ` ${k}=${escapeEnvelope(v).replace(/[\s>]/g, "_")}`)
    .join("");
}

/**
 * 一个信封条目。来源不是 user 的正文转义；kind=user_profile 不管来源都转义（m3-spec 6.1）：
 * 档案可能是总 Dot 写过、你确认的，系统提示词和档案投递都走这里。
 * 带 via_client 的（外部程序以你的名义发的，m5-spec 5.7）也转义：外部程序能读到会话的标记和原文。
 */
export function renderItem(nonce: string, source: DeliverySource, kind: string, attrs: Record<string, string>, text: string): string {
  const body = source === "user" && kind !== "user_profile" && attrs.via_client === undefined ? text : escapeEnvelope(text);
  return `<<od:${nonce}:item source=${source} kind=${kind}${attrString(attrs)}>>\n${body}`;
}

/**
 * 一批消息末尾平台附加的一项（m2-spec 3.3）：状态更新（kind=status_update）或完整状态板（kind=status_board）。
 * 它不是投递，不单独唤醒 Dot，也不参与 batchIsPlatformOnly 的判断。
 */
export interface BatchExtra {
  kind: string;
  text: string;
}

/**
 * 把一批投递拼成一条消息（3.2 第 3 步、3.3）。`at` 是带时区的本地时间。
 * `extras` 以 source=platform 接在投递后面、结束标记前面（m2-spec 3.3）。
 */
export function renderBatch(nonce: string, at: string, deliveries: readonly Delivery[], extras: readonly BatchExtra[] = []): string {
  const parts = [`<<od:${nonce}:batch ${at}>>`];
  for (const d of deliveries) {
    let text = d.text;
    const folded = d.attrs.folded_before;
    if (d.kind === "interim" && folded) {
      text = `（这个 Agent 另有 ${folded} 条更早的中间消息已折叠，可用 agent_read 查看）\n${text}`;
    }
    const attrs = { ...d.attrs };
    delete attrs.folded_before;
    parts.push(renderItem(nonce, d.source, d.kind, attrs, text));
  }
  for (const e of extras) parts.push(renderItem(nonce, "platform", e.kind, {}, e.text));
  parts.push(`<<od:${nonce}:end>>`);
  return parts.join("\n");
}

/** 工具结果里的外部内容或 Agent 内容同样包起来（3.3）。 */
export function wrapToolContent(nonce: string, source: "external" | "agent" | "dot", kind: string, attrs: Record<string, string>, text: string): string {
  return `${renderItem(nonce, source, kind, attrs, text)}\n<<od:${nonce}:end>>`;
}

/**
 * 只算"平台通知"的投递种类（m1-spec 3.4、m3-spec 6.3）：platform_notice，加上里程碑 3 的 memory_changed
 * （你改了它的记忆，平台写的一句话，只有编号和标题）。档案那条 user_profile 是 source=user 或 dot，不算。
 */
const PLATFORM_ONLY_KINDS: ReadonlySet<string> = new Set<string>(["platform_notice", "memory_changed"]);

/** 一批里只有平台通知时，可以用 system 角色（3.4）。server 的 batchRole 和压缩存记忆那条消息（m3-spec 7.4）都用这一份。 */
export function batchIsPlatformOnly(deliveries: readonly Delivery[]): boolean {
  return deliveries.length > 0 && deliveries.every((d) => d.source === "platform" && PLATFORM_ONLY_KINDS.has(d.kind));
}

/** 生成 8 位的信封标记。随机字节由调用方给（core 里不用随机数）。 */
export function nonceFromBytes(bytes: Uint8Array): string {
  const alphabet = "abcdefghijkmnpqrstuvwxyz23456789";
  let s = "";
  for (let i = 0; i < 8; i++) s += alphabet[(bytes[i] ?? 0) % alphabet.length];
  return s;
}
