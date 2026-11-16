// SPDX-License-Identifier: GPL-3.0-or-later
// 有上限的 JSON 文字化（审查时补的）：写法和 JSON.stringify(v, null, 2) 一样，到上限就停，嵌套再深也不栈溢出、不卡主线程。
import { describe, expect, it } from "vitest";
import { jsonNestingDepth, jsonText } from "./json-text.ts";

/** 一层套一层的数组，嵌套 depth 层（不用递归造）。 */
function nested(depth: number): unknown {
  let v: unknown = [];
  for (let i = 1; i < depth; i++) v = [v];
  return v;
}

describe("jsonText", () => {
  it("没到上限时和 JSON.stringify(v, null, indent) 逐字一样", () => {
    const samples: unknown[] = [
      null,
      0,
      -0,
      1.5e300,
      1e21,
      Number.NaN,
      'a"b\\c\n\u0001 中文',
      true,
      [],
      {},
      [[]],
      [{}],
      { a: [], b: {} },
      { a: 1, b: [1, 2, { c: "x" }], 10: "n", 2: "m" },
      JSON.parse('{"__proto__":{"x":1},"k":[null,true,false,1e21,1e-7,""],"":{"":[]}}'),
      { u: undefined, f: () => 1, v: 1 },
      [undefined, () => 1],
      { only: undefined },
    ];
    for (const v of samples) {
      for (const indent of [0, 2, 4]) {
        expect(jsonText(v, 1_000_000, indent)).toEqual({ text: JSON.stringify(v, null, indent), truncated: false });
      }
    }
  });

  it("超过上限：正好是完整写法的前 maxChars 个字，truncated 为 true", () => {
    const v = { a: "x".repeat(50), b: [1, 2, { c: null }], d: "引号\"和\\" };
    const full = JSON.stringify(v, null, 2);
    for (let max = 0; max <= full.length + 1; max++) {
      expect(jsonText(v, max)).toEqual({ text: full.slice(0, max), truncated: full.length > max });
    }
  });

  it("10 KB 的 [[[…]]] 不再写成 5000 万字；嵌套 20 万层不栈溢出，都在几十毫秒内写完", () => {
    // 原来的 JSON.stringify(x, null, 2)：前一个写出 5000 万字（一秒多），后一个直接栈溢出
    const t0 = performance.now();
    const a = jsonText(JSON.parse(`${"[".repeat(5000)}${"]".repeat(5000)}`), 120_000);
    const b = jsonText(nested(200_000), 120_000);
    expect(performance.now() - t0).toBeLessThan(500);
    expect(a.text.length).toBe(120_000);
    expect(a.truncated).toBe(true);
    expect(b.text.length).toBe(120_000);
    expect(b.truncated).toBe(true);
  });

  it("很长的字符串只转义放得下的那一段", () => {
    const r = jsonText({ s: "\u0001".repeat(1_000_000) }, 100);
    expect(r.truncated).toBe(true);
    expect(r.text).toBe(JSON.stringify({ s: "\u0001".repeat(1_000_000) }, null, 2).slice(0, 100));
  });
});

describe("jsonNestingDepth", () => {
  it("数括号，字符串里的不算，超过 stopAbove 就停", () => {
    expect(jsonNestingDepth('{"a":[1,{"b":"[[[\\"[["}]}')).toBe(3);
    expect(jsonNestingDepth("[]")).toBe(1);
    expect(jsonNestingDepth('"x"')).toBe(0);
    expect(jsonNestingDepth(`${"[".repeat(1_000_000)}${"]".repeat(1_000_000)}`, 64)).toBe(65);
  });
});
