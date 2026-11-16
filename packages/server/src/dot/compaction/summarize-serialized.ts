// SPDX-License-Identifier: GPL-3.0-or-later
// 序列化办法的摘要请求（m3-spec 7.5、7.9、7.13）。归 D 块；第 0 步只交出签名。
// D 块照 pi 1.5.2 compaction.ts 的 generateSummary、getSummarizationFailure 写：cacheRetention "none"，不带工具，
// 走 7.14 的压缩请求检查；照抄了 pi 的代码时文件头改成 `GPL-3.0-or-later AND MIT` 并注明出处。

export interface SerializedSummaryInput {
  /** serializeConversation 的结果（已经按预算取好）。 */
  conversation: string;
  /** 旧会话种子里的上一份摘要，没有为 null。 */
  previousSummary: string | null;
  signal: AbortSignal;
}

export interface SerializedSummaryResult {
  summary: string;
  costUsd: number;
}

/** 发一次摘要请求，检查回复，返回摘要正文和花费。失败时抛错，由压缩代码按 7.8 处理。 */
export async function generateSerializedSummary(_input: SerializedSummaryInput): Promise<SerializedSummaryResult> {
  // TODO(D 块)
  throw new Error("未实现（里程碑 3 第 1 步）：generateSerializedSummary");
}
