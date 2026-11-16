// SPDX-License-Identifier: GPL-3.0-or-later
// fetch_url 的内容处理（审查时补的）：application/json 不在主线程上无上限地格式化，整页 Markdown 不超过字数上限。
// 抓取和网页转换都换成假的，不联网、不起 worker。
import { describe, expect, it } from "vitest";
import type { InfoTask } from "@opendots/contracts";
import type { PageMeta } from "../files.ts";
import type { HtmlConversion } from "../html.ts";
import type { WorkerOutcome } from "../worker-run.ts";
import { infoTask, testCtx, textOf } from "../local/testing.ts";
import { fetchUrlTool, formatJsonPage, JSON_PRETTY_MAX_CHARS } from "./fetch-tool.ts";

interface Saved {
  meta: PageMeta;
  md: string;
}

function setup(body: string, contentType: string, opts: { limits?: Partial<InfoTask["limits"]>; html?: HtmlConversion; redact?: (s: string) => string } = {}) {
  const base = infoTask({ mode: "web" });
  const task = infoTask({ mode: "web", limits: { ...base.limits, ...opts.limits } });
  const ctx = testCtx(task, { dataDir: "/nonexistent-data-dir", ...(opts.redact ? { redact: opts.redact } : {}) });
  const saved: Saved[] = [];
  const htmlCalls: number[] = [];
  const tool = fetchUrlTool({
    ctx,
    fetch: async (url) => ({ url, status: 200, headers: { "content-type": contentType }, body: Buffer.from(body, "utf8"), truncated: false, chain: [url] }),
    convertHtml: async (_html, _base, _signal, maxChars): Promise<WorkerOutcome<HtmlConversion>> => {
      htmlCalls.push(maxChars);
      return { ok: true, value: opts.html ?? { title: "", markdown: "" } };
    },
    savePage: (meta, md) => saved.push({ meta, md }),
    now: () => "2026-11-16T00:00:00.000Z",
  });
  const fetch = (page?: number) => tool.execute("c", { url: "https://example.test/a", ...(page ? { page } : {}) }, undefined as never);
  return { fetch, saved, htmlCalls };
}

describe("application/json 的网页", () => {
  it("普通的 JSON 照样格式化（JSON.stringify(v, null, 2) 的写法）", async () => {
    const body = '{"a":[1,{"b":"x"}],"c":null}';
    const { fetch, saved } = setup(body, "application/json; charset=utf-8");
    const r = await fetch();
    expect(saved[0]!.md).toBe(JSON.stringify(JSON.parse(body), null, 2));
    expect(textOf(r)).toContain('"b": "x"');
  });

  it("10 KB 的 [[[…]]] 不再撑成 5000 万字：嵌套太深的原样存，主线程上很快做完", async () => {
    // 原来：JSON.stringify(JSON.parse(text), null, 2) 写出 5000 万字的整页，存进缓存、写盘，主线程一秒多
    const body = `${"[".repeat(5000)}${"]".repeat(5000)}`;
    const { fetch, saved } = setup(body, "application/json");
    const t0 = performance.now();
    await fetch();
    expect(performance.now() - t0).toBeLessThan(500);
    expect(saved[0]!.md).toBe(body);
    expect(saved[0]!.meta.chars).toBe(body.length);
  });

  it("嵌套不深、但格式化之后超过上限的（很多段几十层的数组）也原样存", async () => {
    // 每段 60 层，格式化之后每段 7000 多字，2000 段写出来一千五百万字：原来照样全写出来
    const seg = `${"[".repeat(60)}${"]".repeat(60)}`;
    const body = `[${Array(2000).fill(seg).join(",")}]`;
    const { fetch, saved } = setup(body, "application/vnd.api+json");
    const t0 = performance.now();
    await fetch();
    expect(performance.now() - t0).toBeLessThan(1000);
    expect(saved[0]!.md).toBe(body);
  });

  it("formatJsonPage：格式化之后超过上限（整页字数上限、JSON_PRETTY_MAX_CHARS 取小的）就退回原文，解析不了的原样", () => {
    const body = JSON.stringify({ list: Array.from({ length: 20 }, (_, i) => ({ i })) });
    const pretty = JSON.stringify(JSON.parse(body), null, 2);
    expect(formatJsonPage(body)).toBe(pretty);
    expect(formatJsonPage(body, pretty.length)).toBe(pretty);
    expect(formatJsonPage(body, pretty.length - 1)).toBe(body);
    expect(formatJsonPage("{坏的 json")).toBe("{坏的 json");
    // 原文本身超过上限的不解析
    const big = `[${"1,".repeat(JSON_PRETTY_MAX_CHARS / 2)}1]`;
    expect(formatJsonPage(big)).toBe(big);
  });
});

describe("整页 Markdown 的字数上限（fetchMaxBytes）", () => {
  it("转换出来的正文超过上限：截到上限，每页开头说明，pages/<n>.json 标 truncated；转换时就让 worker 截", async () => {
    const markdown = "正文".repeat(5000);
    const { fetch, saved, htmlCalls } = setup("<p>x</p>", "text/html", { limits: { fetchMaxBytes: 2000 }, html: { title: "标题", markdown } });
    const r = await fetch();
    // 原来：整页 10000 字原样缓存、存盘
    expect(saved[0]!.md.length).toBe(2000);
    expect(saved[0]!.md).toBe(markdown.slice(0, 2000));
    expect(saved[0]!.meta).toMatchObject({ chars: 2000, truncated: true });
    expect(textOf(r)).toContain("转换出来的正文超过 2000 字，只保留了前面的部分");
    expect(htmlCalls).toEqual([2000 + 4096]);
  });

  it("worker 说截过（truncated）的也标出来", async () => {
    const { fetch, saved } = setup("<p>x</p>", "text/html", { limits: { fetchMaxBytes: 100_000 }, html: { title: "", markdown: "短", truncated: true } });
    const r = await fetch();
    expect(saved[0]!.meta.truncated).toBe(true);
    expect(textOf(r)).toContain("只保留了前面的部分");
  });

  it("先脱敏再截：截在密钥中间时不留半截密钥", async () => {
    const secret = "S".repeat(40);
    const markdown = `${"a".repeat(990)}${secret}${"b".repeat(100)}`;
    const redact = (s: string) => s.replaceAll(secret, "[已隐去]");
    const { fetch, saved } = setup("<p>x</p>", "text/html", { limits: { fetchMaxBytes: 1000 }, html: { title: "", markdown }, redact });
    await fetch();
    expect(saved[0]!.md.length).toBeLessThanOrEqual(1000);
    expect(saved[0]!.md).not.toContain("SSSS");
    expect(saved[0]!.md.startsWith(`${"a".repeat(990)}[已隐去]`)).toBe(true);
  });

  it("JSON 格式化之后超过整页上限的退回原文（原文不会超过字节上限）", async () => {
    const body = JSON.stringify({ a: [1, 2, 3], b: { c: "d" } });
    const { fetch, saved } = setup(body, "application/json", { limits: { fetchMaxBytes: body.length + 5 } });
    await fetch();
    expect(saved[0]!.md).toBe(body);
    expect(saved[0]!.meta.truncated).toBe(false);
  });
});
