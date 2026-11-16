// SPDX-License-Identifier: GPL-3.0-or-later
// fetch_url 的内容处理（审查时补的）：application/json 不在主线程上无上限地格式化，整页 Markdown 不超过字数上限。
// 抓取和网页转换都换成假的，不联网、不起 worker。
import { describe, expect, it } from "vitest";
import type { InfoTask } from "@opendots/contracts";
import type { PageMeta } from "../files.ts";
import type { HtmlConversion } from "../html.ts";
import type { WorkerOutcome } from "../worker-run.ts";
import { infoTask, testCtx, textOf } from "../local/testing.ts";
import { cleanText } from "../scan.ts";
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

describe("截过的正文：清理之后变短，截断处的半截密钥也不挪进上限以内（审查 info-r3-2）", () => {
  // 整页上限 10000 字，先截到 10000 + 4096 = 14096 字
  const PAGE_MAX = 10_000;
  const FIRST_CUT = PAGE_MAX + 4096;
  const KNOWN = `${"K".repeat(10)}0123456789abcdefghijklmnopqrstuvwxyz`;
  const redact = (s: string) => s.replaceAll(KNOWN, "‹secret:API›");
  const scrub = (s: string) => cleanText(redact, s);
  const TOKEN = `ghp_${"Tq7".repeat(12)}`;
  const LINE = "QUJDREVGR0hJSktMTU5PUFFSU1RVVldYWVphYmNkZWZnaGlqa2xtbm9wcXJzdHV2";
  const pem = (kind: string) => `-----BEGIN ${kind} PRIVATE KEY-----\n${Array(50).fill(LINE).join("\n")}\n-----END ${kind} PRIVATE KEY-----`;
  // 前面两个私钥块各 3000 多字，清理时各换成一句话，一共短了六千多字（比多留的 4096 字还多）
  const KEYS = `${pem("RSA")}\n\n${pem("EC")}\n\n`;

  /** 正文：开头（可选的私钥块）、填充，在 at 处放 secret，后面再填到 total 字。 */
  function page(head: string, secret: string, at: number, total = FIRST_CUT + 2000): string {
    const fill = (n: number) => "正文".repeat(Math.ceil(n / 2)).slice(0, n);
    const before = `${head}${fill(at - head.length)}`;
    return `${before}${secret}${fill(total - before.length - secret.length)}`;
  }

  /** 两种截法：worker 截过（truncated），或者 worker 没截、主线程按 14096 字截。 */
  async function run(markdown: string, how: "worker" | "main") {
    const html: HtmlConversion = how === "worker" ? { title: "", markdown: markdown.slice(0, FIRST_CUT), truncated: true } : { title: "", markdown };
    const { fetch, saved, htmlCalls } = setup("<p>x</p>", "text/html", { limits: { fetchMaxBytes: PAGE_MAX }, html, redact });
    const r = await fetch();
    expect(htmlCalls).toEqual([FIRST_CUT]);
    expect(saved[0]!.meta.truncated).toBe(true);
    return { md: saved[0]!.md, text: textOf(r) };
  }

  for (const how of ["worker", "main"] as const) {
    it(`${how === "worker" ? "worker 截过" : "主线程截过"}：已知的密钥、ghp_ 令牌跨在截断处，前面有两个私钥块，都不留半截`, async () => {
      // 已知的密钥在截断处只剩前 20 个字（脱敏认不出来），令牌只剩 ghp_ 加 10 个字（不够 20 个，扫描认不出来）
      for (const [secret, half] of [
        [KNOWN, KNOWN.slice(0, 20)],
        [TOKEN, TOKEN.slice(0, 14)],
      ] as const) {
        const markdown = page(KEYS, secret, FIRST_CUT - half.length);
        expect(markdown.slice(0, FIRST_CUT).endsWith(half)).toBe(true);
        // 原来：清理之后短了六千多字，末尾的半截挪到上限以内，原样存盘、交给模型
        expect(scrub(markdown.slice(0, FIRST_CUT)).slice(0, PAGE_MAX)).toContain(half);
        const { md, text } = await run(markdown, how);
        for (const s of [md, text]) {
          expect(s).not.toContain(half.slice(0, 8));
          expect(s).not.toContain("BEGIN RSA");
        }
        expect(md.length).toBeLessThanOrEqual(PAGE_MAX);
        // 留下的正好是"只清理前 10000 字"的结果：两个私钥块换成了一句话，正文没有少
        expect(md).toBe(scrub(markdown.slice(0, PAGE_MAX)));
        expect(md.split("[已隐去：疑似密钥]").length).toBe(3);
      }
    });
  }

  it("跨在只信的那段末尾（第 10000 字）上的密钥：两边清理结果从它开头起不一样，只留到它前面", async () => {
    for (const secret of [KNOWN, TOKEN]) {
      const markdown = page(KEYS, secret, PAGE_MAX - 10);
      const { md } = await run(markdown, "worker");
      expect(md).not.toContain(secret.slice(0, 8));
      expect(md).toBe(scrub(markdown.slice(0, PAGE_MAX - 10)));
    }
  });

  it("对照：没有私钥块的，截断处的半截照样不留，留下整整 10000 字；上限以内的密钥照样脱敏", async () => {
    const markdown = page("", KNOWN, FIRST_CUT - 20);
    const { md } = await run(markdown, "worker");
    expect(md).toBe(markdown.slice(0, PAGE_MAX));
    // 上限以内的已知密钥、令牌、私钥块
    const inside = page(`${KEYS}${KNOWN} ${TOKEN} `, TOKEN, FIRST_CUT - 14);
    const r = await run(inside, "main");
    expect(r.md).toContain("‹secret:API›");
    expect(r.md).not.toContain(KNOWN.slice(0, 8));
    expect(r.md).not.toContain("ghp_");
    expect(r.md).toBe(scrub(inside.slice(0, PAGE_MAX)));
  });

  it("没截过的照旧：整段清理完再截到上限", async () => {
    const markdown = page(KEYS, KNOWN, 9000, 12_000);
    const { fetch, saved } = setup("<p>x</p>", "text/html", { limits: { fetchMaxBytes: PAGE_MAX }, html: { title: "", markdown }, redact });
    await fetch();
    expect(saved[0]!.md).toBe(scrub(markdown));
    expect(saved[0]!.meta.truncated).toBe(false);
  });
});
