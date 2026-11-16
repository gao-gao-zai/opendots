// SPDX-License-Identifier: GPL-3.0-or-later
// cleanTruncated（第三轮审查 info-r3-2）：截过一次的文字清理之后，只留和"只清理前 trusted 个字"相同的那段，
// 不管清理让文字变短还是变长，截断处的半截密钥都留不下。
import { describe, expect, it } from "vitest";
import { cleanTruncated } from "./tool-results.ts";

const KNOWN = `${"K".repeat(10)}0123456789abcdefghijklmnopqrstuvwxyz`;

describe("cleanTruncated", () => {
  it("脱敏让文字变长（短的密钥值换成更长的占位符）：返回的仍是只清理前 trusted 个字的结果，末尾的半截不留", () => {
    const redact = (s: string) => s.replaceAll("SEC1", "‹secret:A_VERY_LONG_SECRET_NAME›").replaceAll(KNOWN, "‹secret:K›");
    const text = `${"SEC1 ".repeat(1000)}${"正文".repeat(500)}${KNOWN.slice(0, 20)}`;
    const trusted = text.length - 100;
    const out = cleanTruncated(redact, text, trusted);
    expect(out).toBe(redact(text.slice(0, trusted)));
    expect(out.length).toBeGreaterThan(text.length);
    expect(out).not.toContain("KKKK");
  });

  it("变短的：跨在 trusted 上的密钥在全文里换成占位符，只清理前面那段时是半截，返回的停在它开头", () => {
    const redact = (s: string) => s.replaceAll("L".repeat(500), "‹L›").replaceAll(KNOWN, "‹secret:K›");
    const head = `${"L".repeat(500).repeat(10)}${"正文".repeat(100)}`;
    const text = `${head}${KNOWN}${"尾".repeat(200)}`;
    const out = cleanTruncated(redact, text, head.length + 10);
    expect(out).toBe(redact(head));
    expect(out).not.toContain("KKKK");
  });

  it("没有要清理的：留整整 trusted 个字；trusted 不大于 0 时什么都不留；不停在代理对中间", () => {
    const same = (s: string) => s;
    expect(cleanTruncated(same, "abcdefgh", 5)).toBe("abcde");
    expect(cleanTruncated(same, "abcdefgh", 0)).toBe("");
    expect(cleanTruncated(same, "abcdefgh", -3)).toBe("");
    // 第 3 个字是代理对的前一半：只清理前 3 个字的结果末尾是半个代理对，返回的退回到它前面
    const emoji = "ab😀cd";
    expect(cleanTruncated(same, emoji, 3)).toBe("ab");
  });
});
