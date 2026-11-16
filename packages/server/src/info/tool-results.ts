// SPDX-License-Identifier: GPL-3.0-or-later
// 工具结果的约定：平台自己写的文字（拒绝、上限、错误说明）在 details.platform 标 true，运行器不包信封；
// 其余（网页、搜索结果、MCP 返回、文件内容）一律当外部内容，运行器用 wrapToolContent(nonce, "external", …) 包起来（m2-spec 4.7）。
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
