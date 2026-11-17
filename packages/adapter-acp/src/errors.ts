// SPDX-License-Identifier: GPL-3.0-or-later
// 适配器的几种错误。
import { errorMessage } from "./logger.ts";

/** 打开会话失败（进程起不来、initialize 或 session/new 出错、汇报服务连不上、超时）。message 带上 stderr 的最后几行。 */
export class AcpOpenError extends Error {
  readonly stderr: string;
  constructor(message: string, stderr = "") {
    super(stderr ? `${message}\n${stderr}` : message);
    this.name = "AcpOpenError";
    this.stderr = stderr;
  }
}

/** 智能体回的协议版本不是 1（m4-spec 4.1）。 */
export class AcpProtocolVersionError extends Error {
  readonly protocolVersion: unknown;
  constructor(protocolVersion: unknown) {
    super(`智能体回的 ACP 协议版本是 ${String(protocolVersion)}，OpenDots 只支持 1`);
    this.name = "AcpProtocolVersionError";
    this.protocolVersion = protocolVersion;
  }
}

/** 回复的请求已经不在等待（轮次结束、进程退出、已经回复过）。 */
export class RequestNotLiveError extends Error {
  constructor(requestId: string) {
    super(`请求 ${requestId} 已经不在等待回复`);
    this.name = "RequestNotLiveError";
  }
}

/** 回复的格式不对（ACP 的权限请求只接受它给的选项之一）；请求保持等待。 */
export class InvalidResponseError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "InvalidResponseError";
  }
}

/** JSON-RPC 错误或别的异常的文字（带 data.details）。 */
export function describeError(e: unknown): string {
  if (typeof e === "object" && e !== null && "code" in e && typeof (e as { code: unknown }).code === "number") {
    const err = e as { code: number; message?: unknown; data?: unknown };
    const d = err.data;
    const details =
      typeof d === "object" && d !== null && typeof (d as { details?: unknown }).details === "string" ? (d as { details: string }).details : typeof d === "string" ? d : null;
    const msg = typeof err.message === "string" ? err.message : "";
    return details && details !== msg ? `${msg}：${details}` : msg || `JSON-RPC 错误 ${err.code}`;
  }
  return errorMessage(e);
}
