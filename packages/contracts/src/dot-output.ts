// SPDX-License-Identifier: GPL-3.0-or-later
/** Dot 正在生成的回答，只走内存和 SSE；text 每次都是完整快照，重连不会重复拼接。 */
export interface DotOutputFrame {
  dotId: string;
  sessionId: string;
  streamId: string;
  text: string;
  status: "streaming" | "complete" | "discarded";
  /** complete 对应的正式消息序号；正式消息显示后移除临时回答。 */
  ordinal: number | null;
}

export type DotOutputUpdate =
  | { type: "snapshot"; items: DotOutputFrame[] }
  | { type: "update"; item: DotOutputFrame };
