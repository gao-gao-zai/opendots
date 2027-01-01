// SPDX-License-Identifier: GPL-3.0-or-later
import { HttpError } from "./errors.ts";

const messages = {
  startup: "未能启动独立聊天，问题未发送。请重新检测本机大脑。",
  config: "独立聊天配置核对失败，问题未发送。请核对 Codex 配置与当前版本。",
  features: "Codex 有尚未核对的选项，请检查启用的特性和版本，本次未发送。",
  check: "独立聊天工具核对失败，问题未发送。请重新核对当前模型的工具。",
  catalog: "独立聊天模型目录不可用，问题未发送。请重新检测 Codex。",
  thread: "独立聊天线程隔离核对失败，问题未发送。请核对 Codex 版本与隔离支持。",
  sandbox: "独立聊天沙箱核对失败，问题未发送。请重新检测 Codex 沙箱。",
  mcp: "独立聊天外部工具关闭核对失败，问题未发送。请核对 MCP 配置。",
  account: "独立聊天账号核对失败，问题未发送。请重新检测登录状态。",
  send: "独立聊天发送准备失败，问题未发送。请重新核对大脑状态。",
  response: "独立聊天未返回有效文字，请核对大脑状态。",
  cleanup: "独立聊天进程未能完成清理，请核对本机进程状态。",
  authorization: "主控会话或授权已变化，问题未发送。请重新打开主控并核对授权。",
  state: "会话、引用或模型状态已变化，问题未发送。请重新核对后发送。",
  budget: "当前预算已到上限，问题未发送。请核对用量和预算。",
  cancelled: "独立聊天已中止，问题未发送。请核对服务状态。",
  timeout: "独立聊天准备超时，问题未发送。请核对本机大脑状态。",
  unknown: "独立聊天准备失败，问题未发送。请重新检测本机大脑。",
} as const;
type FailureReason = keyof typeof messages;
const stages = new Set(["startup", "config", "features", "check", "catalog", "thread", "sandbox", "mcp", "account", "send", "response", "cleanup"]);

/** Only fixed local text crosses the owner boundary. Never forward a provider
 * message, cause, stack, account field, or arbitrary error metadata. */
export class ExternalAnswerError extends HttpError {
  readonly answerFailureReason: FailureReason;
  constructor(answerFailureReason: FailureReason) {
    super("invalid_state", messages[answerFailureReason]);
    this.answerFailureReason = answerFailureReason;
  }
}

export function externalAnswerError(error: unknown): ExternalAnswerError {
  if (error instanceof ExternalAnswerError) return error;
  if (error instanceof Error && "answerStage" in error && typeof error.answerStage === "string" && stages.has(error.answerStage))
    return new ExternalAnswerError(error.answerStage as FailureReason);
  if (error instanceof HttpError) {
    if (["forbidden", "unauthorized", "web_only", "locked"].includes(error.code)) return new ExternalAnswerError("authorization");
    if (["conflict", "invalid_state"].includes(error.code)) return new ExternalAnswerError("state");
    if (error.code === "maintenance") return new ExternalAnswerError("cancelled");
  }
  return new ExternalAnswerError("unknown");
}
