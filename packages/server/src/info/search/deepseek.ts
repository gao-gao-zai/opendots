// SPDX-License-Identifier: GPL-3.0-or-later
// DeepSeek 的搜索接口（Search API，m2-spec 4.3 第 1 条）。核对过官方文档（https://api-docs.deepseek.com/guides/search/）：
// POST https://api.deepseek.com/v1/tools/search，请求头 Authorization: Bearer <key>、Content-Type: application/json；
// 请求体 { query（必填，1–128 个 Unicode 字符，不能只有空白，支持 site:、-site:、lang:、after:、before:、"短语"）,
//   count（1–50，默认 10）, ori_question?（1–128 字，原始问题）, localization?, need_content（默认 false，false 时 content 恒为空） }，
// 不认识的字段对方忽略。
// 响应 200：{ results: [{ rerank_score, title, url, snippet（100–200 字，给界面）, summary（600–800 字，给模型读）, content,
//   site_name, site_icon, date（RFC 3339 或 null）, authority（0–4，-1 未知） }] }，没有结果是空数组。
// 错误是 OpenAI 兼容的 { error: { message, type, param, code } }：400、401、402（余额不足）、408、413、429、500、504；
// 408、429、5xx 可以重试，402 和其他 4xx 不重试。按次计费：每 1000 次返回了结果的请求 0.75 美元，没结果不计费。
//
// 自己定的几条：
// - 搜索词超过 128 字（按 Unicode 字符数）不截断、不发出去，报错让模型改短：截断可能把 site:、"短语" 这类写法截坏，
//   搜的就不是模型想搜的了。和 web_search 对超长搜索词的口径一样（拒绝，不截）。
// - 结果的摘要优先用 summary（给模型读的那段），没有再用 snippet；date 写进 publishedAt。site_name、authority、rerank_score
//   在 SearchHit 里没有对应的字段，不带。标题、摘要照其他来源的规则去标签、截短（cleanHits），脱敏由调用方做。
// - need_content 明确写 false：全文不要，响应小一些。要全文用 fetch_url 抓，照常过 SSRF 检查、计页数。
// - ori_question 只在调用方给了 SearchRequest.question 时发（超过 128 字截到 128 字：它只帮对方排序，截短不改变搜什么）。
//   web_search 现在不给：原始问题也是外发内容，要发就得像搜索词一样记进外发日志、在网页的"发出去的内容"里列出来，留到以后。
// - 408、429、5xx 最多重试 2 次（先等 1 秒、再等 3 秒），等的时候能被中止。连不上、超时这类网络错误不重试：
//   每次请求最多 20 秒，再试一次就是再等 20 秒。
// - 对方的错误文字（error.code、error.message）是外部内容：放进 SearchError.external，不拼进平台的说明。
// - 花费：平台现在没有把搜索来源的按次计费计进信息搜集用量的机制，这里不算钱（设置页写明）。
import type { SearchSourceConfig } from "@opendots/contracts";
import type { HttpResponse } from "../net/http.ts";
import { SearchError, clampCount, cleanHits, endpoint, parseSearchJson, plainText, type SearchSource, type SourceHttp } from "./types.ts";

export const DEEPSEEK_API = "https://api.deepseek.com";
export const DEEPSEEK_SEARCH_PATH = "/v1/tools/search";
/** 搜索词和 ori_question 最多这么多个 Unicode 字符（对方的规定）。 */
export const DEEPSEEK_QUERY_MAX_CHARS = 128;
/** 可以重试的错误（408、429、5xx）每次重试前等多久；条数就是最多重试几次。 */
export const DEEPSEEK_RETRY_DELAYS_MS: readonly number[] = [1000, 3000];
/** 对方的错误原文先截到这么长（交给模型时 web_search 再截到 1000 字，试搜截到 300 字）。 */
const ERROR_TEXT_MAX = 2000;
/** publishedAt 最多这么长（RFC 3339 的时间不到 40 字）。 */
const DATE_MAX = 64;

export interface DeepSeekSourceOptions {
  /** 重试前等多久（测试里给 0）；默认 DEEPSEEK_RETRY_DELAYS_MS。 */
  retryDelaysMs?: readonly number[];
}

interface DeepSeekResult {
  title?: unknown;
  url?: unknown;
  snippet?: unknown;
  summary?: unknown;
  date?: unknown;
}

/** 按 Unicode 字符（码点）数，不按 UTF-16 码元：对方的 128 字是这么算的。 */
function charCount(s: string): number {
  return Array.from(s).length;
}

function clipChars(s: string, max: number): string {
  const cps = Array.from(s);
  return cps.length > max ? cps.slice(0, max).join("") : s;
}

/** 408、429、5xx 可以重试（文档），别的不重试：402 是余额不足，再试也一样。 */
export function deepseekRetryable(status: number): boolean {
  return status === 408 || status === 429 || status >= 500;
}

function statusMessage(what: string, status: number, retried: number): string {
  const tail = retried > 0 ? `，重试 ${retried} 次后仍然失败` : "";
  switch (status) {
    case 400:
      return `${what}说请求不对（HTTP 400）`;
    case 401:
      return `${what}拒绝了请求（HTTP 401），请检查密钥`;
    case 402:
      return `${what}的账户余额不足（HTTP 402），请充值后再用`;
    case 403:
      return `${what}拒绝了请求（HTTP 403），请检查密钥和账户权限`;
    case 408:
      return `${what}处理超时（HTTP 408）${tail}，稍后再试`;
    case 413:
      return `${what}说请求太大（HTTP 413）`;
    case 429:
      return `${what}限流了（HTTP 429）${tail}，稍后再试`;
  }
  if (status >= 500) return `${what}服务出错（HTTP ${status}）${tail}，稍后再试`;
  return `${what}返回 HTTP ${status}`;
}

/** 错误响应里对方说的话：OpenAI 兼容格式取 code（没有用 type）和 message，不是这个格式就取原文的开头。 */
function errorText(res: HttpResponse): string {
  const text = res.body.toString("utf8");
  if (!res.truncated) {
    try {
      const e = (parseSearchJson(text, "") as { error?: unknown } | null)?.error;
      if (typeof e === "object" && e !== null) {
        const { message, code, type } = e as { message?: unknown; code?: unknown; type?: unknown };
        const label = typeof code === "string" || typeof code === "number" ? String(code) : typeof type === "string" ? type : "";
        const out = [label, typeof message === "string" ? message : ""].filter((s) => s.trim() !== "").join("：");
        if (out) return out.slice(0, ERROR_TEXT_MAX);
      }
    } catch {
      // 不是 JSON、嵌套太深：退回原文
    }
  }
  return text.slice(0, ERROR_TEXT_MAX).trim();
}

/** 重试前等一会儿；被中止就马上报错（不再发请求）。 */
function pause(ms: number, signal: AbortSignal, what: string): Promise<void> {
  const aborted = (): SearchError => {
    const r: unknown = signal.reason;
    return new SearchError(`${what}请求失败：${(r as { name?: unknown } | null)?.name === "TimeoutError" ? "请求超时" : "请求被中止"}`);
  };
  if (signal.aborted) return Promise.reject(aborted());
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, Math.max(0, ms));
    const onAbort = () => {
      clearTimeout(timer);
      reject(aborted());
    };
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

export function deepseekSource(cfg: SearchSourceConfig, apiKey: string | null, http: SourceHttp, opts: DeepSeekSourceOptions = {}): SearchSource {
  const delays = opts.retryDelaysMs ?? DEEPSEEK_RETRY_DELAYS_MS;
  const what = `DeepSeek（${cfg.label}）`;
  return {
    id: cfg.id,
    kind: "deepseek",
    label: cfg.label,
    async search(q, signal) {
      if (!apiKey) throw new SearchError(`搜索来源 ${cfg.label} 没有配置密钥`, null, { notSent: true });
      const query = q.query.trim();
      if (!query) throw new SearchError("搜索词不能为空", null, { notSent: true });
      const n = charCount(query);
      if (n > DEEPSEEK_QUERY_MAX_CHARS) {
        throw new SearchError(
          `DeepSeek 的搜索词最多 ${DEEPSEEK_QUERY_MAX_CHARS} 字，这次 ${n} 字，没有发出去。请改短一点再搜（site:、"短语" 这类写法也算字数）。`,
          null,
          { notSent: true },
        );
      }
      const count = clampCount(q.count);
      const body: Record<string, unknown> = { query, count, need_content: false };
      const question = q.question?.trim();
      if (question) body.ori_question = clipChars(question, DEEPSEEK_QUERY_MAX_CHARS);
      const req = {
        method: "POST" as const,
        url: endpoint(cfg.baseUrl, DEEPSEEK_API, DEEPSEEK_SEARCH_PATH),
        headers: { Accept: "application/json", "Content-Type": "application/json", Authorization: `Bearer ${apiKey}` },
        body: JSON.stringify(body),
      };
      let retried = 0;
      let res: HttpResponse;
      for (;;) {
        try {
          res = await http(req, signal);
        } catch (e) {
          throw new SearchError(`${what}请求失败：${e instanceof Error ? e.message : String(e)}`);
        }
        if (res.status >= 300 && res.status < 400) throw new SearchError(`${what}返回了重定向（HTTP ${res.status}），搜索来源不跟随重定向，请检查地址`);
        if (res.status < 400) break;
        if (deepseekRetryable(res.status) && retried < delays.length) {
          await pause(delays[retried]!, signal, what);
          retried += 1;
          continue;
        }
        const ext = errorText(res);
        throw new SearchError(statusMessage(what, res.status, retried), ext ? { from: cfg.id, text: ext } : null);
      }
      if (res.truncated) throw new SearchError(`${what}的响应太大`);
      const data = parseSearchJson(res.body.toString("utf8"), what) as { results?: unknown } | null;
      const results = Array.isArray(data?.results) ? (data.results as unknown[]) : [];
      return {
        hits: cleanHits(
          results
            .filter((r): r is DeepSeekResult => typeof r === "object" && r !== null)
            .map((r) => {
              const date = typeof r.date === "string" ? r.date.trim().slice(0, DATE_MAX) : "";
              return {
                title: plainText(r.title),
                url: typeof r.url === "string" ? r.url : "",
                snippet: plainText(r.summary) || plainText(r.snippet),
                ...(date ? { publishedAt: date } : {}),
              };
            }),
          count,
        ),
      };
    },
  };
}
