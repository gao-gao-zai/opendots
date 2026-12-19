// SPDX-License-Identifier: GPL-3.0-or-later
// 私有平台通道：模型只能提供工具参数，不能初始化、声明 sandboxed 或填写 approved。
export const TOOLHOST_PROTOCOL_VERSION = 1;
export const MAX_REQUEST_BYTES = 8 * 1024 * 1024;
export const MAX_READ_BYTES = 64 * 1024;
export const MAX_WRITE_BYTES = 1024 * 1024;
export const RUN_MODEL_OUTPUT_BYTES = 32 * 1024;
export type Preset = "read_only" | "ask" | "workspace_write" | "full_access";
export type FileToolName = "read" | "list" | "find" | "grep" | "edit" | "write" | "patch";
export type ToolName = FileToolName | "run";
export interface ToolHostConfig {
  root: string;
  tmpDir: string;
  outputDir: string;
  /** Verified Linux host-work root. Work, output and tmp are siblings in one managed environment. */
  hostWorkRoot?: string;
  preset: Preset;
  sandboxed: boolean;
  network: boolean;
  denyRead: string[];
  denyWrite: string[];
  env: Record<string, string>;
  /** 平台允许的超时上限；run 默认取 120 秒与此上限中较小者。 */
  commandTimeoutMs: number;
  maxOutputBytes: number;
  odjobPath?: string;
  /** Trusted broker only: private Windows anchors; never inspect their ancestors. */
  privateWindowsPaths?: boolean;
}
export interface ToolCall { name: ToolName; arguments: Record<string, unknown>; approved?: boolean }
export class ToolError extends Error {
  readonly code: string;
  constructor(code: string, message: string) { super(message); this.name = "ToolError"; this.code = code; }
}
export function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}
export function stringArg(args: Record<string, unknown>, name: string, fallback?: string): string {
  const value = args[name] ?? fallback;
  if (typeof value !== "string" || value.includes("\0")) throw new ToolError("invalid_params", `${name} 必须是无空字符的字符串`);
  return value;
}
export function integerArg(args: Record<string, unknown>, name: string, fallback: number, min: number, max: number): number {
  const value = args[name] ?? fallback;
  if (!Number.isSafeInteger(value) || (value as number) < min || (value as number) > max) throw new ToolError("invalid_params", `${name} 必须是 ${min}～${max} 的整数`);
  return value as number;
}
export function requiresApproval(config: Pick<ToolHostConfig, "preset" | "sandboxed">, tool: ToolName): boolean {
  if (tool === "read" || tool === "list" || tool === "find" || tool === "grep") return false;
  if (tool === "run") return config.preset === "ask" || (!config.sandboxed && config.preset !== "full_access");
  return config.preset === "ask";
}
export function parseToolCall(value: unknown): ToolCall {
  const tools: readonly string[] = ["read", "list", "find", "grep", "edit", "write", "patch", "run"];
  if (!isRecord(value) || typeof value.name !== "string" || !tools.includes(value.name) || !isRecord(value.arguments)) throw new ToolError("invalid_params", "tool.call 需要已知的 name 和 arguments 对象");
  if (value.approved !== undefined && typeof value.approved !== "boolean") throw new ToolError("invalid_params", "approved 必须是布尔值");
  return { name: value.name as ToolName, arguments: value.arguments, ...(value.approved === undefined ? {} : { approved: value.approved }) };
}
