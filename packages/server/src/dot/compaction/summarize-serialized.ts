// SPDX-License-Identifier: GPL-3.0-or-later
// 序列化办法的摘要请求（m3-spec 7.5、7.9、7.13）。归 C 块（m3-spec 第 11 节）；第 0 步只交出暂定的签名，C 块第一天定稿，D 块照定稿的接。
// C 块照 pi 1.5.2 compaction.ts 的 generateSummary、getSummarizationFailure 写：cacheRetention "none"，不带工具，
// 走 7.14 的压缩请求检查；照抄了 pi 的代码时文件头改成 `GPL-3.0-or-later AND MIT` 并注明出处。
import type { StreamFn } from "@earendil-works/pi-agent-core";
import type { Api, Message, Model } from "@earendil-works/pi-ai";

export interface SerializedSummaryInput {
  /** 旧会话里要摘要的消息（已经去掉 excluded 的和紧急压缩时触发它的那段输入）。按预算从新往旧取由这里做（7.9）。 */
  messages: readonly Message[];
  /** 旧会话种子里的上一份摘要，没有为 null；有就一定带上，作为 `<previous-summary>`。 */
  previousSummary: string | null;
  /** 发请求用的模型和密钥（DotRuntimeDeps.resolveModel 的结果）。 */
  model: Model<Api>;
  apiKey?: string;
  /** 发请求的函数（DotRuntimeDeps.streamSimple，测试里传假模型的）。 */
  streamSimple: StreamFn;
  /** 模型的上下文窗口；0 表示不知道，按 128k 算（7.9）。 */
  contextWindow: number;
  /** settings.compaction.reserveTokens：给摘要留的输出空间，也是请求的 maxTokens。 */
  reserveTokens: number;
  /** settings.compaction.summaryMaxChars：回复超过它算失败（7.5 第 3 步）。 */
  summaryMaxChars: number;
  /**
   * 7.14 的压缩请求检查：发请求前用估算的输入 token 数问一次，返回拒绝的原因（不发请求、算失败），放行返回 null。
   * 不查失控保护和日花费。
   */
  checkRequest: (estimatedInputTokens: number) => string | null;
  signal: AbortSignal;
}

export interface SerializedSummaryResult {
  summary: string;
  costUsd: number;
  /** 摘要实际覆盖的最早一条消息的时间（紧急压缩时写进种子，7.6）；一条都没取到为 null。 */
  coveredFrom: string | null;
}

/**
 * 发一次摘要请求，检查回复，返回摘要正文和花费。失败时抛错，由压缩代码按 7.8 处理。
 * 预算 ≤ 0（窗口放不下摘要请求）也抛错，原因写"窗口 M token，放不下摘要请求"（7.9）。
 */
export async function generateSerializedSummary(_input: SerializedSummaryInput): Promise<SerializedSummaryResult> {
  // TODO(C 块)
  throw new Error("未实现（里程碑 3 第 1 步）：generateSerializedSummary");
}
