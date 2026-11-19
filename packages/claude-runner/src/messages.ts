// SPDX-License-Identifier: MIT
// 推给 query 的 user 消息怎么拼（m5-spec 4.5、4.6）：Agent 模式、Dot 模式、oneshot.run 共用。
// testkit 的假 runner 也用这几个函数记下"每条消息的样子"，这样场景里核对的是 runner 真的拼法。
import type { SdkUserMessageIn } from "./sdk-types.ts";

/** 不带 client_composed 的消息：只有 runner 自己推的 `/compact`（要 CLI 当命令执行）。 */
export function plainUserMessage(text: string, uuid: string, sessionId: string): SdkUserMessageIn {
  return { type: "user", message: { role: "user", content: text }, parent_tool_use_id: null, uuid, session_id: sessionId };
}

/**
 * 转发核心的文字：带 client_composed，CLI 不展开 `@路径`、不把开头的 `/` 当命令（m5-spec 4.5、D-313、V53）。
 * `query` 为 false 时只写进记录、不发请求（`shouldQuery: false`，V21）。以后的 CLI 不认这个字段时的退路
 * （每个 `@` 和开头的 `/` 前插 U+2060）没有做：升级 CLI 要先重跑 V19、V53。
 */
export function composedUserMessage(text: string, uuid: string, sessionId: string, query = true): SdkUserMessageIn {
  const m: SdkUserMessageIn = { ...plainUserMessage(text, uuid, sessionId), client_composed: true };
  if (!query) m.shouldQuery = false;
  return m;
}

/** 插话：优先级 next，等当前工具结束后送达；不用 now，它会杀掉正在跑的命令（m4-spec 5.8、m5-spec 4.6）。 */
export function steerUserMessage(text: string, uuid: string, sessionId: string): SdkUserMessageIn {
  return { ...composedUserMessage(text, uuid, sessionId), priority: "next" };
}
