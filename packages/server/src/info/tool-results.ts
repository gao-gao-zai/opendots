// SPDX-License-Identifier: GPL-3.0-or-later
// 工具结果的约定：平台自己写的文字（拒绝、上限、错误说明）在 details.platform 标 true，运行器不包信封；
// 其余（网页、搜索结果、MCP 返回、文件内容）一律当外部内容，运行器用 wrapToolContent(nonce, "external", …) 包起来（m2-spec 4.7）。
// 平台的说明里要引用对方的原文（搜索服务、模型供应商返回的错误）时，原文不拼进平台的话里，放进 details.external，
// 运行器把它截短、另起一项包进外部内容的信封，接在平台那句话后面（m2-spec 4.5"外部返回的错误文字截到 1000 字，另起一项 source=external"）。
import type { AgentToolResult } from "@earendil-works/pi-agent-core";

/** 到上限之后，submit_result 以外的工具一律返回这句（m2-spec 4.6）。 */
export const LIMIT_TEXT = "已到上限，请立即用 submit_result 交回已有的结论。";

export interface PlatformDetails {
  platform: true;
  [k: string]: unknown;
}

export function platformResult(text: string, isError = false, details: Record<string, unknown> = {}): AgentToolResult<PlatformDetails> {
  return { content: [{ type: "text", text }], details: { ...details, platform: true }, ...(isError ? { isError: true } : {}) };
}

export function textResult(text: string, details: Record<string, unknown> = {}): AgentToolResult<Record<string, unknown>> {
  return { content: [{ type: "text", text }], details };
}

export function isPlatformResult(details: unknown): boolean {
  return typeof details === "object" && details !== null && (details as { platform?: unknown }).platform === true;
}

/**
 * 工具还没发出任何东西就返回了（参数不对、含有已知的密钥、到了上限、用的是这次任务里已经抓过的缓存）：
 * details 里带上它，日志里这次调用不标外发（m2-spec 4.1 第 7 条的"发出去的内容"一栏）。
 * 只在确定什么都没发出去时用；拿不准（比如已经查过 DNS、连过对方）就不要标，宁可多标外发。
 */
export const NOT_SENT = { notSent: true } as const;

export function isNotSent(details: unknown): boolean {
  return typeof details === "object" && details !== null && (details as { notSent?: unknown }).notSent === true;
}

/** 给一个结果补上 NOT_SENT。 */
export function markNotSent<R extends AgentToolResult<any>>(r: R): R {
  return { ...r, details: { ...(r.details as Record<string, unknown> | undefined), ...NOT_SENT } };
}

/** 外部返回的错误文字交给模型时最多这么长（m2-spec 4.5）。 */
export const EXTERNAL_TEXT_MAX = 1000;

/** 平台结果里附带的对方原文：from 是谁说的（搜索来源编号、模型），text 已经脱敏。 */
export interface ExternalPart {
  from: string;
  text: string;
}

/** 先脱敏再截短（反过来会把密钥截成半截，脱敏认不出来）。 */
export function clipExternal(text: string, redact: (s: string) => string, max = EXTERNAL_TEXT_MAX): string {
  const clean = redact(text);
  return clean.length > max ? `${clean.slice(0, max)}…` : clean;
}

/** cleanTruncated 找两次清理结果相同的开头时，每次整块比较这么多字。 */
const COMPARE_CHUNK = 4096;

/**
 * 已经被截过一次的文字（text 是原文的前面一段，后面的没拿到）脱敏、扫描之后，只留能证明不含半截密钥的那部分。
 * text 的最后一段可能是被截成半截的密钥：已知的密钥值只剩前几个字、令牌不够长，clean 认不出来，原样留着。
 * 原来"多留 CUT_SLACK 字，清理完再截到上限"只在清理不让文字变长、也不让它变短太多时成立：前面有两个私钥块各换成一句话，
 * 一下短了六千多字，末尾的半截密钥就挪进了上限以内；已知的密钥值换成 ‹secret:名字›，又可能比原值长，所以按清理后的长度
 * 往回减多少都证明不了什么。
 *
 * 这里的规则：只信 text 的前 trusted 个字（head，离截断处至少还有 CUT_SLACK 字），返回 clean(text) 和 clean(head)
 * 从头开始相同的那一段。
 * - 返回的是 clean(head) 的前缀，clean(head) 只由 head 得来（加上占位符），所以 head 后面的字（包括截断处的半截密钥）
 *   一个也进不来，不管清理让文字变长还是变短。
 * - 跨过 trusted 的密钥（比 text.length - trusted 短的）：在 text 里是完整的，clean(text) 把它换成占位符；在 head 里是
 *   半截，clean(head) 照原样留着。两边在它开头的地方就不一样了，返回的到它开头为止，半截也留不下。
 * - 脱敏按值找、扫描按格式找，大多只看附近的字：两边清理的结果一般只在 trusted 附近才开始不一样（例外如私钥块的结尾在
 *   head 外面：head 从块开头起全换成占位符，块后面到 trusted 的那段就丢了；head 后面有一个前面没有开头的私钥块结尾：
 *   clean(text) 从文字开头起换成占位符，返回的是空的），丢掉的只是从第一个不一样的地方往后，宁可少留，不会多留。
 * 例外：比 text.length - trusted 还长的密钥（两次都只看到半截）；密钥自己开头的几个字正好和占位符开头一样（这几个字会留下）。
 * 返回的长度可能比 trusted 短（前面有被换成短占位符的私钥块），调用方再按自己的上限截。
 */
export function cleanTruncated(clean: (s: string) => string, text: string, trusted: number): string {
  const all = clean(text);
  const head = clean(text.slice(0, Math.max(0, trusted)));
  const n = Math.min(all.length, head.length);
  // 先按块比（字符串相等是整块比较），再在第一个不一样的块里逐字找：几 MB 的正文逐字 charCodeAt 要一两百毫秒，这样只要几毫秒
  let i = 0;
  while (i + COMPARE_CHUNK <= n && all.slice(i, i + COMPARE_CHUNK) === head.slice(i, i + COMPARE_CHUNK)) i += COMPARE_CHUNK;
  while (i < n && all.charCodeAt(i) === head.charCodeAt(i)) i++;
  // 不停在代理对中间
  const last = i > 0 ? all.charCodeAt(i - 1) : 0;
  if (i < all.length && last >= 0xd800 && last <= 0xdbff) i--;
  return all.slice(0, i);
}

/** 平台的话加上对方的原文（只在 details 里，运行器另包信封）。 */
export function platformResultWithExternal(
  text: string,
  external: ExternalPart | null,
  isError = false,
  details: Record<string, unknown> = {},
): AgentToolResult<PlatformDetails> {
  return platformResult(text, isError, external ? { ...details, external } : details);
}

export function externalOf(details: unknown): ExternalPart | null {
  const e = typeof details === "object" && details !== null ? (details as { external?: unknown }).external : undefined;
  if (typeof e !== "object" || e === null) return null;
  const { from, text } = e as { from?: unknown; text?: unknown };
  return typeof text === "string" && text !== "" ? { from: typeof from === "string" ? from : "", text } : null;
}
