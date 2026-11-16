// SPDX-License-Identifier: GPL-3.0-or-later
// fetch_url（m2-spec 4.3 第 2 条）：抓网页，转成 Markdown，分页返回（每页约 2 万字），整页存到 pages/<n>.md。
// 每个新网址算一页（翻页不重复算），计入 maxPages；返回给模型的字数计入 maxCharsRead。
import type { AgentTool } from "@earendil-works/pi-agent-core";
import type { InfoToolContext } from "../provider.ts";
import type { PageMeta } from "../files.ts";
import type { HtmlConversion } from "../html.ts";
import { checkFetchUrl } from "../ssrf.ts";
import { FetchRefusedError, type FetchHop, type FetchResult } from "../net/fetcher.ts";
import { HttpClientError } from "../net/http.ts";
import type { WorkerOutcome } from "../worker-run.ts";
import { cleanText } from "../scan.ts";
import { cleanTruncated, LIMIT_TEXT, markNotSent, NOT_SENT, platformResult, textResult } from "../tool-results.ts";
import { jsonNestingDepth, jsonText } from "../json-text.ts";

export const PAGE_CHARS = 20_000;

/**
 * 截到整页字数上限之前多留的字数：先按"上限 + 这么多"截，脱敏、扫描之后再截到上限。直接截到上限会把正好截在边上的密钥
 * 截成半截，脱敏认不出来（和 tool-results.ts 的 clipExternal 先脱敏再截同一个道理）。
 * 截过的，最后这么多字只用来认出跨在边上的密钥，本身不留（cleanTruncated）：比这还长的密钥照样会留下半截。
 */
const CUT_SLACK = 4096;

/** application/json 只有不超过这么多字的才格式化，格式化之后也不能超过这么多字（主线程上，耗时跟着它走）。 */
export const JSON_PRETTY_MAX_CHARS = 512_000;
/** 嵌套超过这么多层的 JSON 不格式化（数括号挡在 JSON.parse 之前：很深的嵌套光解析就要很久）。 */
export const JSON_PRETTY_MAX_DEPTH = 64;

/**
 * application/json 的网页（m2-spec 4.3 第 2 条"格式化后原样"）：照 JSON.stringify(v, null, 2) 的格式写，
 * 只格式化不大、嵌套不深、写出来也不超过上限的；别的（包括解析不了的）原样返回。
 * 这一步在主线程上：先数嵌套层数再解析，写到上限就停（json-text.ts），耗时有上限。
 * 原来直接 JSON.stringify(JSON.parse(text), null, 2)：缩进随嵌套深度平方增长，10 KB 的 "[[[…]]]" 写成 5000 万字，
 * 800 KB 的能把主线程卡 26 秒。
 */
export function formatJsonPage(text: string, maxChars = JSON_PRETTY_MAX_CHARS): string {
  const max = Math.min(maxChars, JSON_PRETTY_MAX_CHARS);
  if (text.length > max || jsonNestingDepth(text, JSON_PRETTY_MAX_DEPTH) > JSON_PRETTY_MAX_DEPTH) return text;
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return text;
  }
  const out = jsonText(value, max);
  return out.truncated ? text : out.text;
}

export interface FetchToolDeps {
  ctx: InfoToolContext;
  fetch: (url: string, maxBytes: number, signal: AbortSignal, onHop: (hop: FetchHop) => void) => Promise<FetchResult>;
  /** maxChars：转出来的 Markdown 最多这么多字，超过的在 worker 里就截掉（结果标 truncated）。 */
  convertHtml: (html: string, baseUrl: string, signal: AbortSignal, maxChars: number) => Promise<WorkerOutcome<HtmlConversion>>;
  /** 存整页（pages/<n>.md、<n>.json）。 */
  savePage: (meta: PageMeta, markdown: string) => void;
  now: () => string;
}

interface Cached {
  n: number;
  url: string;
  finalUrl: string;
  title: string;
  markdown: string;
  /** 响应体超过 fetchMaxBytes，只读了前面的部分。 */
  truncated: boolean;
  /** 转换出来的正文超过整页字数上限，只留了前面的部分。 */
  cut: boolean;
}

type Kind = "html" | "text" | "json" | "xml";

function mimeOf(contentType: string | undefined): string {
  return String(contentType ?? "").split(";")[0]!.trim().toLowerCase();
}

const MIME_RE = /^[a-z0-9][a-z0-9!#$&^_.+-]{0,63}\/[a-z0-9][a-z0-9!#$&^_.+-]{0,63}$/;

/**
 * 写进平台提示里的内容类型：只有长得像类型名（`类型/子类型`）的才原样写，别的写"格式不对"。响应头是对方写的，
 * 平台的提示不包信封，原样写进去就等于让对方以平台的口吻说话（m2-spec 4.7）。
 */
function showMime(mime: string): string {
  if (!mime) return "未知";
  return MIME_RE.test(mime) ? mime : "格式不对的类型";
}

function kindOf(mime: string, body: Buffer): Kind | null {
  if (mime === "text/html" || mime === "application/xhtml+xml") return "html";
  if (mime === "text/plain" || mime === "text/markdown" || mime === "text/x-markdown") return "text";
  if (mime === "application/json" || mime.endsWith("+json")) return "json";
  if (mime === "application/xml" || mime === "text/xml" || mime.endsWith("+xml")) return "xml";
  if (mime === "") {
    // 没给类型：看开头猜一下。
    const head = body.subarray(0, 8192);
    if (head.includes(0)) return null;
    const s = head.toString("latin1").trimStart().toLowerCase();
    if (s.startsWith("<!doctype html") || s.startsWith("<html")) return "html";
    return "text";
  }
  return null;
}

/** 字符集：响应头的 charset，HTML 再看开头的 <meta>，有 BOM 按 BOM，默认 UTF-8。 */
export function decodeBody(body: Buffer, contentType: string | undefined, html: boolean): string {
  let label: string | null = null;
  if (body[0] === 0xef && body[1] === 0xbb && body[2] === 0xbf) label = "utf-8";
  else if (body[0] === 0xff && body[1] === 0xfe) label = "utf-16le";
  else if (body[0] === 0xfe && body[1] === 0xff) label = "utf-16be";
  if (!label) {
    const m = /charset\s*=\s*"?([\w.:-]+)/i.exec(String(contentType ?? ""));
    if (m) label = m[1]!;
  }
  if (!label && html) {
    const head = body.subarray(0, 4096).toString("latin1");
    const m = /<meta[^>]+charset\s*=\s*["']?\s*([\w.:-]+)/i.exec(head);
    if (m) label = m[1]!;
  }
  try {
    return new TextDecoder(label ?? "utf-8").decode(body);
  } catch {
    return new TextDecoder("utf-8").decode(body);
  }
}

function errText(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

export function fetchUrlTool(deps: FetchToolDeps): AgentTool<any> {
  const { ctx } = deps;
  const cache = new Map<string, Cached>();
  let pageNo = 0;
  // 整页 Markdown（缓存、存盘、分页的那一份）的字数上限：和抓取的字节上限同一个数。网页解码出来的字数不会超过字节数，
  // 只有转换（HTML 转 Markdown、JSON 格式化）能把它撑大；超过的截掉，每页开头说明。
  const pageMax = ctx.task.limits.fetchMaxBytes;

  const render = (c: Cached, page: number) => {
    const pages = Math.max(1, Math.ceil(c.markdown.length / PAGE_CHARS));
    if (page > pages) return platformResult(`没有第 ${page} 页：这个网页一共 ${pages} 页。`);
    const slice = c.markdown.slice((page - 1) * PAGE_CHARS, page * PAGE_CHARS);
    if (!ctx.budget.take("chars", slice.length)) return platformResult(LIMIT_TEXT);
    const head = [`标题：${c.title || "（无标题）"}`, `网址：${c.finalUrl}`, `第 ${page}/${pages} 页`];
    if (c.truncated) head.push(`（网页超过大小上限 ${ctx.task.limits.fetchMaxBytes} 字节，只取了前面的部分）`);
    if (c.cut) head.push(`（转换出来的正文超过 ${pageMax} 字，只保留了前面的部分）`);
    const tail = page < pages ? `\n\n（还有 ${pages - page} 页，用 page=${page + 1} 翻页）` : "";
    return textResult(`${head.join("\n")}\n\n${slice || "（这一页没有正文）"}${tail}`, { n: c.n, url: c.url, finalUrl: c.finalUrl, page, pages });
  };

  return {
    name: "fetch_url",
    label: "fetch_url",
    description:
      "抓取一个 http/https 网页，转成 Markdown 返回（每页约 2 万字，page 翻页，从 1 开始）。每个新网址算一页，计入抓取页数上限；翻页不重复计。不能抓本机和内网地址。",
    parameters: {
      type: "object",
      properties: {
        url: { type: "string", description: "要抓的网址（http 或 https）", maxLength: 8192 },
        page: { type: "integer", minimum: 1, description: "第几页，默认 1" },
      },
      required: ["url"],
      additionalProperties: false,
    },
    async execute(_id: string, params: { url: string; page?: number }, signal?: AbortSignal) {
      const sig = signal ? AbortSignal.any([signal, ctx.signal]) : ctx.signal;
      const raw = String(params.url ?? "").trim();
      const page = Math.max(1, Math.floor(params.page ?? 1));
      if (ctx.redact(raw) !== raw) return platformResult("网址里含有已知的密钥，不能发出去。", false, NOT_SENT);
      const checked = checkFetchUrl(raw);
      if (!checked.ok) {
        ctx.log({ kind: "fetch_hop", detail: { parent: "fetch_url", url: raw, error: checked.reason, outbound: false } });
        return platformResult(`不能抓取：${checked.reason}`, false, NOT_SENT);
      }
      const key = checked.value.url.href;
      const hit = cache.get(key);
      // 这次任务里抓过的（翻页、重复抓）：读缓存，不再发请求
      if (hit) return markNotSent(render(hit, page));
      if (!ctx.budget.take("page")) return platformResult(LIMIT_TEXT, false, NOT_SENT);
      const n = ++pageNo;
      let res: FetchResult;
      let connected = false;
      try {
        res = await deps.fetch(key, ctx.task.limits.fetchMaxBytes, sig, (hop) => {
          if (hop.address !== "") connected = true;
          ctx.log({ kind: "fetch_hop", detail: { parent: "fetch_url", url: hop.url, address: hop.address, via: hop.via, status: hop.status, error: hop.error, outbound: hop.address !== "" } });
        });
      } catch (e) {
        // 一跳都没连出去、地址又是 IP（没查 DNS）：什么都没发出去，日志不标外发。
        // 主机名查过 DNS 的照样算外发：主机名本身发给了解析服务器，可能带着拼进去的内容。
        const quiet = !connected && checked.value.literal ? NOT_SENT : {};
        if (e instanceof FetchRefusedError) return platformResult(`不能抓取：${e.message}`, false, quiet);
        if (e instanceof HttpClientError) return platformResult(`抓取失败：${e.message}`, true, quiet);
        return platformResult(`抓取失败：${errText(e)}`, true, quiet);
      }
      if (res.status >= 400) return platformResult(`抓取失败：网页返回 HTTP ${res.status}（${res.url}）`, true);
      if (res.status >= 300) return platformResult(`抓取失败：网页返回 HTTP ${res.status}，没有可跟随的重定向地址（${res.url}）`, true);
      const contentType = typeof res.headers["content-type"] === "string" ? res.headers["content-type"] : undefined;
      const mime = mimeOf(contentType);
      const kind = kindOf(mime, res.body);
      if (!kind) return platformResult(`不支持的内容类型：${showMime(mime)}（${res.url}）`);
      const text = decodeBody(res.body, contentType, kind === "html");
      let title = "";
      let markdown: string;
      let cut = false;
      if (kind === "html") {
        const out = await deps.convertHtml(text, res.url, sig, pageMax + CUT_SLACK);
        if (!out.ok) {
          if (out.kind === "timeout") return platformResult("页面太复杂，转换超时。");
          if (out.kind === "memory") return platformResult("页面太复杂，转换时内存超出上限。");
          if (out.kind === "aborted") return platformResult("已中止。");
          return platformResult(`网页转换失败：${out.message.slice(0, 300)}`);
        }
        title = out.value.title;
        markdown = out.value.markdown;
        cut = out.value.truncated === true;
      } else if (kind === "json") markdown = formatJsonPage(text, pageMax);
      else markdown = text;
      if (markdown.length > pageMax + CUT_SLACK) {
        markdown = markdown.slice(0, pageMax + CUT_SLACK);
        cut = true;
      }
      // 已知的密钥值换成占位符，再按格式扫一遍（私钥块、常见令牌，m2-spec 4.3 第 3 条）：网页上贴着的私钥、
      // 令牌不进模型、不存盘（尽力而为）。网址不扫：改了就和日志、来源对不上，已知的密钥值照样脱敏。
      // 截过的（cut）末尾可能是半截密钥：只留和"只清理离截断处 CUT_SLACK 字以前那段"结果相同的部分（cleanTruncated）。
      // 不能按清理后的长度截：前面的私钥块换成一句话会短几千字，已知的密钥值换成占位符又可能变长，半截密钥会挪进上限以内。
      const scrub = (s: string) => cleanText(ctx.redact, s);
      let clean = cut ? cleanTruncated(scrub, markdown, markdown.length - CUT_SLACK) : scrub(markdown);
      if (clean.length > pageMax) {
        clean = clean.slice(0, pageMax);
        cut = true;
      }
      const entry: Cached = { n, url: key, finalUrl: res.url, title: cleanText(ctx.redact, title), markdown: clean, truncated: res.truncated, cut };
      cache.set(key, entry);
      if (res.url !== key) cache.set(res.url, entry);
      // 存到磁盘的网址也脱敏（重定向的地址是对方给的，可能带着已知的密钥值）。
      deps.savePage(
        {
          n,
          url: ctx.redact(key),
          finalUrl: ctx.redact(res.url),
          title: entry.title,
          contentType: showMime(mime),
          chars: entry.markdown.length,
          // 存的不是全文：响应体超过字节上限，或者转换出来的正文超过字数上限
          truncated: res.truncated || cut,
          fetchedAt: deps.now(),
        },
        entry.markdown,
      );
      return render(entry, page);
    },
  };
}
