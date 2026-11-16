// SPDX-License-Identifier: GPL-3.0-or-later
// cleanTruncated（第三轮审查 info-r3-2）：截过一次的文字清理之后，只留和"只清理前 trusted 个字"相同的那段，
// 不管清理让文字变短还是变长，截断处的半截密钥都留不下。
import { describe, expect, it } from "vitest";
import { createRedactor } from "../secrets/index.ts";
import { cleanText } from "./scan.ts";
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

/** 可重复的伪随机数（mulberry32）。 */
function prng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

describe("cleanTruncated 和真的脱敏、扫描一起用（复核时补的）", () => {
  it("随机：已知的密钥（比占位符短的、一个是另一个开头的）、各种令牌、私钥块散在正文里，随便截：结果是全文清理结果的前缀，截断的密钥不留片段", () => {
    const r = prng(20261117);
    const alnum = "ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789";
    const rs = (n: number, cs = alnum) => Array.from({ length: n }, () => cs[Math.floor(r() * cs.length)]).join("");
    const SLACK = 80;
    const failures: string[] = [];
    for (let iter = 0; iter < 3000; iter++) {
      const k1 = `Q${rs(5)}`;
      const k2 = `${k1}Z${rs(20)}`;
      const k3 = `V${rs(3)}`;
      const k4 = `W${rs(40)}`;
      const redactor = createRedactor([
        { name: "A", value: k1 },
        { name: "B", value: k2 },
        { name: "C", value: k3 },
        { name: r() < 0.5 ? "A" : "D".repeat(30), value: k4 },
      ]);
      const scrub = (s: string) => cleanText(redactor.text, s);
      const kinds = [
        () => k1,
        () => k2,
        () => k3,
        () => k4,
        () => `ghp_${rs(20 + Math.floor(r() * 20))}`,
        () => `github_pat_${rs(22)}`,
        () => `glpat-${rs(20)}`,
        () => `sk-${rs(24)}`,
        () => `xoxb-${rs(12)}`,
        () => `AKIA${rs(16, "ABCDEFGHJKLMNPQRSTUVWXYZ0123456789")}`,
        () => `-----BEGIN RSA PRIVATE KEY-----\n${rs(10)}\n${rs(10)}\n-----END RSA PRIVATE KEY-----`,
      ];
      const parts: string[] = [];
      const secrets = new Set<string>();
      for (let len = 0; len < 600; len += parts[parts.length - 1]!.length) {
        if (r() < 0.3) {
          const s = kinds[Math.floor(r() * kinds.length)]!();
          secrets.add(s);
          parts.push(s);
        } else parts.push(r() < 0.3 ? "\n" : `${rs(1 + Math.floor(r() * 8)).toLowerCase()} `);
      }
      const full = parts.join("");
      const cutAt = 200 + Math.floor(r() * 380);
      const out = cleanTruncated(scrub, full.slice(0, cutAt), cutAt - SLACK);
      const whole = scrub(full);
      if (!whole.startsWith(out)) failures.push(`不是全文清理结果的前缀：${JSON.stringify(full)} 截在 ${cutAt}`);
      for (const s of secrets) {
        const frag = s.slice(0, 8);
        if (out.includes(frag) && !whole.includes(frag)) failures.push(`留下了 ${frag}：${JSON.stringify(full)} 截在 ${cutAt}`);
      }
      if (failures.length >= 3) break;
    }
    expect(failures).toEqual([]);
  });

  it("长文字：不一样的地方落在整块比较的边上（4096 的倍数前后几个字）也找得准", () => {
    const redact = (s: string) => s.replaceAll(KNOWN, "‹secret:K›");
    for (const block of [4096, 8192, 12_288]) {
      for (let d = -3; d <= 3; d++) {
        const at = block + d;
        const text = `${"字a".repeat(10_000).slice(0, at)}${KNOWN}${"尾".repeat(6000)}`;
        const out = cleanTruncated(redact, text, at + 10);
        expect(out).toBe(text.slice(0, at));
      }
    }
    // 两边完全一样、长度正好是整块的倍数
    const same = "x".repeat(8192 + 4096);
    expect(cleanTruncated((s) => s, same, 8192)).toBe("x".repeat(8192));
  });
});
