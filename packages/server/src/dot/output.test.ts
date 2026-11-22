// SPDX-License-Identifier: GPL-3.0-or-later
import { describe, expect, it } from "vitest";
import type { DotOutputFrame } from "@opendots/contracts";
import { createRedactor } from "../secrets/redact.ts";
import { DotOutputFeed } from "./output.ts";

const input = { dotId: "dot_1", sessionId: "dss_1", streamId: "stream_1", text: "" };

describe("Dot 回答快照", () => {
  it("完整快照更新和结束不留在活跃记录中；坏订阅不影响其他网页", () => {
    const feed = new DotOutputFeed({ redactText: (s) => s, secretValues: () => [] });
    const seen: DotOutputFrame[] = [];
    feed.subscribe(() => { throw new Error("网页已断开"); });
    feed.subscribe((f) => seen.push(f));
    feed.update({ ...input, text: "你" });
    feed.update({ ...input, text: "你好" });
    expect(feed.snapshot()).toEqual([{ ...input, text: "你好", ordinal: null, status: "streaming" }]);
    feed.complete(input.streamId, 7);
    expect(seen.at(-1)).toMatchObject({ text: "你好", status: "complete", ordinal: 7 });
    expect(feed.snapshot()).toEqual([]);
    feed.update({ ...input, text: "新回复" });
    feed.discard(input.dotId);
    expect(seen.at(-1)).toMatchObject({ text: "", status: "discarded", ordinal: null });
    expect(feed.snapshot()).toEqual([]);
  });

  it("密钥跨增量也不从实时流或重连快照泄露，长回答限制内存中的预览长度", () => {
    const secret = "sk-test-secret-value";
    const redactor = createRedactor([{ name: "test", value: secret }]);
    const feed = new DotOutputFeed({ redactText: redactor.text, secretValues: () => [secret] });
    const seen: DotOutputFrame[] = [];
    feed.subscribe((f) => seen.push(f));
    feed.update({ ...input, text: "文字 sk-test-" });
    expect(feed.snapshot()[0]?.text).toBe("文字 ");
    feed.update({ ...input, text: `文字 ${secret} 继续` });
    expect(feed.snapshot()[0]?.text).toBe("文字 ‹secret:test› 继续");
    expect(JSON.stringify(seen)).not.toContain("sk-test-");
    feed.update({ ...input, text: "x".repeat(210_000) });
    expect(feed.snapshot()[0]?.text).toHaveLength(200_000);
  });

  it("未登记的 odt_/ods_ 令牌前缀跨片段也先扣住，完整令牌只显示占位符", () => {
    const redactor = createRedactor([]);
    const feed = new DotOutputFeed({ redactText: redactor.text, secretValues: () => [] });
    for (const prefix of ["odt_", "ods_"]) {
      for (let i = 1; i < 47; i++) {
        feed.update({ ...input, text: "内容 " + (prefix + "A".repeat(43)).slice(0, i) });
        expect(feed.snapshot()[0]?.text).toBe("内容 ");
      }
      feed.update({ ...input, text: "内容 " + prefix + "A".repeat(43) });
      expect(feed.snapshot()[0]?.text).toBe("内容 ‹secret:api-token›");
    }
    feed.discard(input.dotId);
  });
});
