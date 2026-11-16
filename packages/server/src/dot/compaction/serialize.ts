// SPDX-License-Identifier: GPL-3.0-or-later
// 把对话序列化成文字（m3-spec 7.5、7.13），给序列化办法的摘要请求用。归 C 块（m3-spec 第 11 节）；第 0 步只交出暂定的签名，C 块第一天定稿。
// C 块从 pi 1.5.2 的 utils.ts（serializeConversation）和 tools/truncate.ts（sliceHead）复制，
// 加上 system 消息写成 `[Platform]: …`；复制后文件头改成 `GPL-3.0-or-later AND MIT` 并注明出处（7.13）。
import type { Message } from "@earendil-works/pi-ai";

/** 对话序列化成 `[User]: …`、`[Assistant]: …`、`[Tool result]: …`、`[Platform]: …` 的文字；工具结果照 pi 截短。 */
export function serializeConversation(_messages: readonly Message[]): string {
  // TODO(C 块)
  throw new Error("未实现（里程碑 3 第 1 步）：serializeConversation");
}
