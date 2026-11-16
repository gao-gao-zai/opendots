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
