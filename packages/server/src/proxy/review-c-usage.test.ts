// SPDX-License-Identifier: GPL-3.0-or-later
// review-c: UsageReader 逐字节喂、CRLF、message_delta 带累计的 input/cache（新 API）时的读法（核对用）。
import { expect, it } from "vitest";
import { UsageReader } from "./usage.ts";

it("逐字节、CRLF、中文内容", () => {
  const r = new UsageReader("text/event-stream; charset=utf-8");
  const start = { type: "message_start", message: { model: "claude-opus-5-5", usage: { input_tokens: 10, output_tokens: 1, cache_creation_input_tokens: 500, cache_read_input_tokens: 7, cache_creation: { ephemeral_1h_input_tokens: 300 } } } };
  const text =
    `event: message_start\r\ndata: ${JSON.stringify(start)}\r\n\r\n` +
    `event: content_block_delta\r\ndata: {"type":"content_block_delta","delta":{"type":"text_delta","text":"你好"}}\r\n\r\n` +
    `event: message_delta\r\ndata: ${JSON.stringify({ type: "message_delta", usage: { input_tokens: 10, cache_creation_input_tokens: 500, cache_read_input_tokens: 7, output_tokens: 42 } })}\r\n\r\n`;
  const buf = Buffer.from(text);
  for (let i = 0; i < buf.length; i++) r.feed(buf.subarray(i, i + 1));
  expect(r.end()).toEqual({ inputTokens: 10, outputTokens: 42, cacheCreationInputTokens: 500, cacheReadInputTokens: 7, cacheCreation1hInputTokens: 300, model: "claude-opus-5-5" });
});
