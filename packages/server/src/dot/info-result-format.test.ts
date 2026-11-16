// SPDX-License-Identifier: GPL-3.0-or-later
// 信息搜集结果的文字版（m2-spec 4.5）只有一份写法：投递给 Dot 的（core 的 formatInfoResult）、info_read 读截过的结果
// （dot/read-tools.ts 直接用 core 的）、运行器算截断字数和另存全文用的（info/result.ts 的 renderInfoResultText）
// 必须逐字一样，不然 info_read 的分页和"全文已保存"的字数对不上。这里核对两边一致。
import type { InfoResult } from "@opendots/contracts";
import { formatInfoResult } from "@opendots/core";
import { describe, expect, test } from "vitest";
import { renderInfoResultText } from "../info/result.ts";

const base: InfoResult = { summary: "", findings: [], sources: [], gaps: [], submitted: true, truncated: false };

const cases: [string, InfoResult][] = [
  ["全空", base],
  ["只有空白的结论", { ...base, summary: "  \n " }],
  [
    "各部分都有，带首尾空白、没注明来源、空标题、三种来源",
    {
      ...base,
      summary: "  结论第一行\n第二行  ",
      findings: [
        { claim: " 发现一 ", sourceRefs: [1, 2] },
        { claim: "发现二", sourceRefs: [] },
      ],
      sources: [
        { n: 1, kind: "url", ref: "http://127.0.0.1/a", title: " 网页标题 " },
        { n: 2, kind: "file", ref: "src/a.ts", title: "" },
        { n: 3, kind: "mcp", ref: "docs:search", title: "  " },
      ],
      gaps: [" 没查到 A ", "B"],
    },
  ],
  ["只有来源和缺口", { ...base, summary: "s", sources: [{ n: 7, kind: "url", ref: "r", title: "t" }], gaps: ["g"], submitted: false, truncated: true }],
];

describe("formatInfoResult（core）和 renderInfoResultText（info 块）逐字一致", () => {
  test.each(cases)("%s", (_name, r) => {
    expect(formatInfoResult(r)).toBe(renderInfoResultText(r));
  });
});
