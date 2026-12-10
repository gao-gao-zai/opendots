// SPDX-License-Identifier: GPL-3.0-or-later
// G 块：信息搜集任务的文件（info-files.ts）——找文件、读 log.jsonl、分页、网页文件的说明行。
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import {
  formatInfoPageFile,
  infoPageOf,
  infoPageSummaryOf,
  infoTaskFiles,
  pageInfoLog,
  parseInfoLog,
  parseInfoPageFile,
  parseInfoPageMeta,
  savedPageNumbers,
} from "./info-files.ts";

describe("G 块：infoTaskFiles", () => {
  it("logFile 是相对数据目录的路径（core 写的 info/<编号>/log.jsonl）：按 infoDir 的上一级解析，网页在旁边的 pages/ 里", () => {
    const f = infoTaskFiles({ id: "inf_1", logFile: "info/inf_1/log.jsonl" }, "/d/info");
    expect(f?.log).toBe(resolve("/d/info", "inf_1", "log.jsonl"));
    expect(f?.page(3)).toBe(resolve("/d/info", "inf_1", "pages", "3.md"));
    expect(f?.pageMeta(3)).toBe(resolve("/d/info", "inf_1", "pages", "3.json"));
    // logFile 有值时以它为准，不看编号
    expect(infoTaskFiles({ id: "inf_9", logFile: "info/inf_1/log.jsonl" }, "/d/info")?.log).toBe(resolve("/d/info", "inf_1", "log.jsonl"));
    // infoDir 末尾带斜杠、写成相对路径也一样
    expect(infoTaskFiles({ id: "inf_1", logFile: "info/inf_1/log.jsonl" }, "/d/info/")?.log).toBe(resolve("/d/info", "inf_1", "log.jsonl"));
  });

  it("绝对路径的 logFile 照用，但必须在 infoDir 里面", () => {
    expect(infoTaskFiles({ id: "inf_1", logFile: "/d/info/inf_1/log.jsonl" }, "/d/info")?.page(1)).toBe(resolve("/d/info", "inf_1", "pages", "1.md"));
    expect(infoTaskFiles({ id: "inf_1", logFile: "/d/info/inf_1/log.jsonl" }, "/other")).toBeNull();
  });

  it("logFile 越出 infoDir、指向 infoDir 本身、或文件名不是 log.jsonl：当成没有文件", () => {
    for (const logFile of [
      "../outside/inf_1/log.jsonl",
      "info/../secrets/log.jsonl",
      "info/../../etc/log.jsonl",
      "info/log.jsonl",
      "log.jsonl",
      "outputs/ag_1/log.jsonl",
      "info/inf_1/result.json",
      "info/inf_1/pages/1.md",
      "/etc/log.jsonl",
      "/d/info/../master/log.jsonl",
      "/d/infox/inf_1/log.jsonl",
    ]) {
      expect(infoTaskFiles({ id: "inf_1", logFile }, "/d/info"), logFile).toBeNull();
    }
    // 在 infoDir 下面、名字以 .. 开头的目录不算越出
    expect(infoTaskFiles({ id: "inf_1", logFile: "info/..x/log.jsonl" }, "/d/info")?.log).toBe(resolve("/d/info", "..x", "log.jsonl"));
  });

  it("logFile 为空时用 infoDir/<编号>/；编号不能当目录名、或没有 infoDir 时返回 null", () => {
    expect(infoTaskFiles({ id: "inf_0190-ab_c", logFile: null }, "/d/info")?.log).toBe(resolve("/d/info", "inf_0190-ab_c", "log.jsonl"));
    expect(infoTaskFiles({ id: "inf_2", logFile: null }, null)).toBeNull();
    // 没有 infoDir 时什么都读不到，绝对路径的 logFile 也一样（无从核对它在不在 info/ 里）
    expect(infoTaskFiles({ id: "inf_2", logFile: "/d/info/inf_2/log.jsonl" }, undefined)).toBeNull();
    expect(infoTaskFiles({ id: "inf_2", logFile: "info/inf_2/log.jsonl" }, "")).toBeNull();
    for (const id of ["../x", "a/b", "a\\b", "..", "", "x".repeat(201)]) {
      expect(infoTaskFiles({ id, logFile: null }, "/d/info"), id).toBeNull();
    }
  });

  it("页号只收正整数", () => {
    const f = infoTaskFiles({ id: "inf_1", logFile: null }, "/d/info");
    for (const n of [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(() => f?.page(n), String(n)).toThrow();
      expect(() => f?.pageMeta(n), String(n)).toThrow();
    }
  });
});

describe("G 块：parseInfoLog / pageInfoLog", () => {
  it("每行一条，缺的字段补默认值，没有 seq 用行号；坏行和不是对象的行跳过但占行号", () => {
    const text = [
      JSON.stringify({ seq: 1, at: "t1", tool: "web_search", params: { query: "q" }, resultChars: 10, durationMs: 5, outbound: true, error: null }),
      "   ",
      "not json",
      JSON.stringify([1, 2]),
      JSON.stringify({ kind: "fetch_url", detail: { url: "https://x.example/" }, outbound: "yes", resultChars: -3, durationMs: "1" }),
      JSON.stringify({ seq: 0, tool: 7, params: null, error: 5 }),
      "",
    ].join("\r\n");
    expect(parseInfoLog(text)).toEqual([
      { seq: 1, at: "t1", tool: "web_search", params: { query: "q" }, resultChars: 10, durationMs: 5, outbound: true, error: null },
      // 运行器工具接口的 { kind, detail } 写法；outbound 只认 true
      { seq: 4, at: "", tool: "fetch_url", params: { url: "https://x.example/" }, resultChars: 0, durationMs: 0, outbound: false, error: null },
      { seq: 5, at: "", tool: "", params: null, resultChars: 0, durationMs: 0, outbound: false, error: null },
    ]);
    expect(parseInfoLog("")).toEqual([]);
  });

  it("分页：after 之后的 limit 条，后面还有时给出 nextCursor", () => {
    const entries = parseInfoLog([1, 2, 3, 4, 5].map((seq) => JSON.stringify({ seq, tool: "t" })).join("\n"));
    expect(pageInfoLog(entries, -1, 2)).toMatchObject({ items: [{ seq: 1 }, { seq: 2 }], nextCursor: "2" });
    expect(pageInfoLog(entries, 2, 2)).toMatchObject({ items: [{ seq: 3 }, { seq: 4 }], nextCursor: "4" });
    expect(pageInfoLog(entries, 4, 2)).toMatchObject({ items: [{ seq: 5 }], nextCursor: null });
    expect(pageInfoLog(entries, 3, 2)).toMatchObject({ items: [{ seq: 4 }, { seq: 5 }], nextCursor: null });
    expect(pageInfoLog(entries, 9, 2)).toEqual({ items: [], nextCursor: null });
  });
});

describe("G 块：网页文件", () => {
  it("说明行和正文来回一致：标题里有 --> 和换行也没问题", () => {
    const page = { url: "https://example.com/a?b=1", title: "标题 --> 第二行\n<script>", markdown: "# 正文\n\n第二段\n" };
    expect(parseInfoPageFile(7, formatInfoPageFile(page))).toEqual({ n: 7, ...page });
    expect(formatInfoPageFile(page).split("\n")[0]).toMatch(/^<!-- opendots-page \{.*\} -->$/);
    expect(parseInfoPageFile(1, formatInfoPageFile({ url: "u", title: "t", markdown: "" }))).toEqual({ n: 1, url: "u", title: "t", markdown: "" });
  });

  it("标题里有 U+2028、U+2029：写成转义，读回来不丢；别人写的、没转义的说明行也认", () => {
    const page = { url: "https://example.com/", title: "上\u2028中\u2029下", markdown: "正文" };
    const file = formatInfoPageFile(page);
    expect(file).not.toMatch(/[\u2028\u2029]/);
    expect(parseInfoPageFile(1, file)).toEqual({ n: 1, ...page });
    const raw = `<!-- opendots-page ${JSON.stringify({ url: page.url, title: page.title })} -->\n正文`;
    expect(parseInfoPageFile(2, raw)).toEqual({ n: 2, ...page });
  });

  it("没有说明行、说明行坏了：整个文件当正文，url 和 title 为空", () => {
    expect(parseInfoPageFile(1, "# 只有正文")).toEqual({ n: 1, url: "", title: "", markdown: "# 只有正文" });
    const broken = '<!-- opendots-page {"url": -->\n正文';
    expect(parseInfoPageFile(2, broken)).toEqual({ n: 2, url: "", title: "", markdown: broken });
    expect(parseInfoPageFile(3, '<!-- opendots-page {"url":5,"title":"T"} -->\r\n正文')).toEqual({ n: 3, url: "", title: "T", markdown: "正文" });
    expect(parseInfoPageFile(4, "")).toEqual({ n: 4, url: "", title: "", markdown: "" });
  });
});

describe("G 块：网页的元数据文件 pages/<n>.json", () => {
  it("取 finalUrl（没有时 url）、title（都是字符串才算），别的字段不管；解析不了、不是对象、都没有时为 null", () => {
    // 运行器写的格式（info/files.ts 的 PageMeta）：跳转之后的 finalUrl 优先，和 info/files.ts 的 readInfoPage 一致
    const meta = { n: 1, url: "https://a.example/", finalUrl: "https://a.example/x", title: "A", contentType: "text/html", chars: 9, truncated: false, fetchedAt: "t" };
    expect(parseInfoPageMeta(JSON.stringify(meta) + "\n")).toEqual({ url: "https://a.example/x", title: "A" });
    expect(parseInfoPageMeta(JSON.stringify({ ...meta, finalUrl: "" }))).toEqual({ url: "https://a.example/", title: "A" });
    expect(parseInfoPageMeta(JSON.stringify({ ...meta, finalUrl: 3 }))).toEqual({ url: "https://a.example/", title: "A" });
    expect(parseInfoPageMeta(JSON.stringify({ finalUrl: "https://f.example/" }))).toEqual({ url: "https://f.example/", title: "" });
    expect(parseInfoPageMeta(JSON.stringify({ url: "u", title: 5 }))).toEqual({ url: "u", title: "" });
    for (const bad of ["", "not json", "[1]", "null", JSON.stringify({ url: 1, title: null }), JSON.stringify({ chars: 3 })]) {
      expect(parseInfoPageMeta(bad), bad).toBeNull();
    }
  });

  it("有能用的元数据文件时以它为准，.md 整个是正文；没有或用不了时按说明行读", () => {
    const md = formatInfoPageFile({ url: "https://h.example/", title: "H", markdown: "正文" });
    expect(infoPageOf(2, "# 正文", JSON.stringify({ url: "https://m.example/", title: "M" }))).toEqual({ n: 2, url: "https://m.example/", title: "M", markdown: "# 正文" });
    expect(infoPageOf(3, md, null)).toEqual({ n: 3, url: "https://h.example/", title: "H", markdown: "正文" });
    expect(infoPageOf(4, md, "坏的")).toEqual({ n: 4, url: "https://h.example/", title: "H", markdown: "正文" });
    expect(infoPageOf(5, "只有正文", null)).toEqual({ n: 5, url: "", title: "", markdown: "只有正文" });
  });
});

describe("存下的网页的编号 pages/<n>.md（/info-tasks/:id/pages）", () => {
  it("只认 <正整数>.md，去重后从小到大；只有元数据、编号不对、临时文件都不算", () => {
    const names = ["10.md", "2.md", "2.json", "4.md", "5.json", "0.md", "01.md", "-1.md", "1.5.md", "x.md", "3.md.purge-1.tmp", "7.MD", "1234567890.md", "999999999.md"];
    expect(savedPageNumbers(names)).toEqual([2, 4, 10, 999999999]);
    expect(savedPageNumbers([])).toEqual([]);
    // 和网页接口的页号同样的范围：列出来的都是 /pages/:n 收的页号，infoTaskFiles 也拼得出路径
    const f = infoTaskFiles({ id: "inf_1", logFile: null }, "/d/info")!;
    expect(f.pagesDir).toBe(resolve("/d/info", "inf_1", "pages"));
    for (const n of savedPageNumbers(names)) expect(f.page(n)).toBe(join(f.pagesDir, `${n}.md`));
  });

  it("列表的一项：网址、标题取元数据文件，没有或读不懂时为空串", () => {
    expect(infoPageSummaryOf(2, JSON.stringify({ n: 2, url: "https://a.example/", finalUrl: "https://a.example/x", title: "A" }))).toEqual({
      n: 2,
      url: "https://a.example/x",
      title: "A",
    });
    expect(infoPageSummaryOf(3, null)).toEqual({ n: 3, url: "", title: "" });
    expect(infoPageSummaryOf(4, "坏的")).toEqual({ n: 4, url: "", title: "" });
  });
});
