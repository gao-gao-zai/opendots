// SPDX-License-Identifier: GPL-3.0-or-later
// 里程碑 5 D 块对抗审查（D-HTTP-3）：平台令牌前面挨着字母数字（URL 编码的空格 %20、JSON 里的  、
// 查询串里的 %3D）也要换掉。只核后面不挨着 base64url 字符，前面不限。
import { describe, expect, it } from "vitest";
import { createRedactor } from "./redact.ts";

const tail = "AbCdEfGhIjKlMnOpQrStUvWxYz0123456789_-AbCdE";

describe("D-HTTP-3：平台令牌的脱敏边界", () => {
  it("tail 是 43 个 base64url 字符", () => {
    expect(tail).toMatch(/^[A-Za-z0-9_-]{43}$/);
  });
  for (const [name, text] of [
    ["URL 编码的 Authorization 头", `Authorization%3A%20Bearer%20odt_${tail}`],
    ["URL 编码的查询串里的临时凭证", `%2Fapi%2Fv1%2Fevents%3Fticket%3Dods_${tail}`],
    ["转义成 \\u0020 的空格（JSON 里）", `"Bearer\\u0020odt_${tail}"`],
    ["前面挨着字母", `xodt_${tail}`],
  ] as const) {
    it(`${name}：令牌原文不留下`, () => {
      const out = createRedactor([]).text(text);
      expect(out).not.toContain(tail);
      expect(out).toContain("‹secret:api-token›");
    });
  }
  it("后面还挨着 base64url 字符、长度不对、前缀不对的照旧不动", () => {
    const empty = createRedactor([]);
    for (const s of [`odt_${tail}A`, `odt_${tail.slice(1)}`, `odx_${tail}`, `%20odt_${tail}-`]) expect(empty.text(s)).toBe(s);
  });
});
