// SPDX-License-Identifier: GPL-3.0-or-later
// 信息搜集任务留在数据目录里的文件（m2-spec 4.1 第 7 条、4.8）：`<数据目录>/info/<任务编号>/` 下的
// `log.jsonl`（每行一条工具调用记录）和 `pages/<n>.md`（抓到的第 n 个网页，n 从 1 开始；元数据在说明行或旁边的 `<n>.json` 里）。
// 文件由 D 块的运行器写，这里只负责找到和读懂它们。路径只用读模型里的任务（编号、logFile）和校验过的页号拼，
// 不直接用请求里的参数（m2-spec 8.1）。
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import type { InfoLogEntry, InfoPage, InfoPageSummary, InfoTask } from "@opendots/contracts";

export const INFO_LOG_FILE = "log.jsonl";
export const INFO_PAGES_DIR = "pages";

/** 任务编号能不能直接当目录名用（平台生成的是 inf_<uuidv7>）。 */
const SAFE_ID = /^[A-Za-z0-9_-]{1,200}$/;

export interface InfoTaskFiles {
  log: string;
  /** 网页所在的目录 `pages/`（列出存下了哪些网页用，见 savedPageNumbers）。 */
  pagesDir: string;
  /** 第 n 个网页的正文 `pages/<n>.md`。 */
  page(n: number): string;
  /** 第 n 个网页的元数据 `pages/<n>.json`（可以没有，见 infoPageOf）。 */
  pageMeta(n: number): string;
}

/**
 * 任务的文件在哪里（都在 infoDir 里面，越不出去）：
 * - InfoTask.logFile 有值时以它为准，网页在它旁边的 pages/ 里。core 写的是相对数据目录的 `info/<编号>/log.jsonl`，
 *   按 infoDir 的上一级（数据目录）解析；绝对路径照用。解析出来的目录必须在 infoDir 里面（不能是 infoDir 本身），
 *   文件名必须是 log.jsonl，否则当成没有文件。
 * - logFile 为空（任务还没开始）时用 `<infoDir>/<任务编号>/`，编号要能直接当目录名用。
 * - 没有 infoDir 时读不到任何文件。
 * 都不满足时返回 null。只做路径上的判断；`<数据目录>/info` 在 Agent 和本地读取的禁读名单里（runtime/env.ts），
 * 里面只有运行器写的文件。
 */
export function infoTaskFiles(task: Pick<InfoTask, "id" | "logFile">, infoDir: string | null | undefined): InfoTaskFiles | null {
  if (!infoDir) return null;
  const root = resolve(infoDir);
  let dir: string;
  let log: string;
  if (task.logFile) {
    log = isAbsolute(task.logFile) ? resolve(task.logFile) : resolve(dirname(root), task.logFile);
    dir = dirname(log);
    if (basename(log) !== INFO_LOG_FILE || !strictlyInside(root, dir)) return null;
  } else if (SAFE_ID.test(task.id)) {
    dir = join(root, task.id);
    log = join(dir, INFO_LOG_FILE);
  } else {
    return null;
  }
  const pageFile = (n: number, ext: string) => {
    if (!Number.isSafeInteger(n) || n < 1) throw new Error(`页号不对：${n}`);
    return join(dir, INFO_PAGES_DIR, `${n}${ext}`);
  };
  return { log, pagesDir: join(dir, INFO_PAGES_DIR), page: (n) => pageFile(n, ".md"), pageMeta: (n) => pageFile(n, ".json") };
}

/** child 在 root 下面（不等于 root，也不靠 .. 跑出去）。两个都是 resolve 过的绝对路径。 */
function strictlyInside(root: string, child: string): boolean {
  const rel = relative(root, child);
  return rel !== "" && rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
}

// ---- log.jsonl ----

const isRecord = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === "object" && !Array.isArray(v);
const str = (v: unknown): string | null => (typeof v === "string" ? v : null);
const count = (v: unknown): number | null => (typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : null);

/**
 * 读 log.jsonl：每个非空行一条。行的格式是 contracts 的 InfoLogEntry；缺的字段补默认值，
 * `seq` 没有时用行号（从 1 开始）。也认运行器工具接口（info/provider.ts）的 `{ kind, detail }` 写法：
 * kind 当 tool、detail 当 params。解析不了的行（比如正在写的最后一行）跳过。
 */
export function parseInfoLog(text: string): InfoLogEntry[] {
  const out: InfoLogEntry[] = [];
  let line = 0;
  for (const raw of text.split("\n")) {
    if (raw.trim() === "") continue;
    line += 1;
    let v: unknown;
    try {
      v = JSON.parse(raw);
    } catch {
      continue;
    }
    if (!isRecord(v)) continue;
    const seq = typeof v.seq === "number" && Number.isSafeInteger(v.seq) && v.seq >= 1 ? v.seq : line;
    out.push({
      seq,
      at: str(v.at) ?? "",
      tool: str(v.tool) ?? str(v.kind) ?? "",
      params: "params" in v ? v.params : "detail" in v ? v.detail : null,
      resultChars: Math.floor(count(v.resultChars) ?? 0),
      durationMs: count(v.durationMs) ?? 0,
      outbound: v.outbound === true,
      error: str(v.error),
    });
  }
  return out;
}

/** 按 seq 分页：seq 大于 after 的前 limit 条；后面还有时 nextCursor 是最后一条的 seq。 */
export function pageInfoLog(entries: readonly InfoLogEntry[], after: number, limit: number): { items: InfoLogEntry[]; nextCursor: string | null } {
  const rest = entries.filter((e) => e.seq > after);
  const items = rest.slice(0, limit);
  const last = items[items.length - 1];
  return { items, nextCursor: rest.length > items.length && last ? String(last.seq) : null };
}

// ---- pages/<n>.md ----

/**
 * 网页文件的第一行可以是平台写的一行说明：`<!-- opendots-page {"url":"…","title":"…"} -->`，
 * 后面是 Markdown 正文。没有这一行时整个文件都是正文，url 和 title 为空。
 */
// s：外部网页的标题里可能有 U+2028、U+2029，`.` 默认不匹配它们（第一行已经按 \n 切好，不会跨行）
const PAGE_HEADER = /^<!-- opendots-page (\{.*\}) -->$/s;

/**
 * 写网页文件用（D 块的运行器）：说明行 + 正文。JSON 里没有换行，说明行一定只占一行；
 * JSON.stringify 不转义的 U+2028、U+2029 也写成 \u 转义，按别的换行规则切行的工具读到的也是一行。
 */
export function formatInfoPageFile(page: { url: string; title: string; markdown: string }): string {
  const meta = JSON.stringify({ url: page.url, title: page.title }).replace(/\u2028/g, "\\u2028").replace(/\u2029/g, "\\u2029");
  return `<!-- opendots-page ${meta} -->\n${page.markdown}`;
}

export function parseInfoPageFile(n: number, text: string): InfoPage {
  const nl = text.indexOf("\n");
  const first = (nl < 0 ? text : text.slice(0, nl)).replace(/\r$/, "");
  const m = PAGE_HEADER.exec(first);
  if (m?.[1]) {
    let meta: unknown = null;
    try {
      meta = JSON.parse(m[1]);
    } catch {
      meta = null;
    }
    if (isRecord(meta)) {
      return { n, url: str(meta.url) ?? "", title: str(meta.title) ?? "", markdown: nl < 0 ? "" : text.slice(nl + 1) };
    }
  }
  return { n, url: "", title: "", markdown: text };
}

/**
 * 网页的元数据也可以单放在 `pages/<n>.json`（运行器就是这样写的，info/files.ts 的 PageMeta）：一个 JSON 对象，
 * 取其中的 finalUrl（跳转之后真正抓到的地址，有就优先，和 info/files.ts 的 readInfoPage 一致）或 url、title（都是字符串才算），别的字段不管。
 * 这时 `<n>.md` 整个是正文。解析不了、不是对象、网址和 title 都不是字符串时返回 null，退回看说明行。
 */
export function parseInfoPageMeta(text: string): { url: string; title: string } | null {
  let v: unknown;
  try {
    v = JSON.parse(text);
  } catch {
    return null;
  }
  if (!isRecord(v)) return null;
  const url = str(v.finalUrl) || str(v.url);
  const title = str(v.title);
  if (url === null && title === null) return null;
  return { url: url ?? "", title: title ?? "" };
}

/** `pages/` 里网页正文的文件名：`<n>.md`，n 是正整数（和网页接口的页号一样最多 9 位）。 */
const PAGE_FILE = /^([1-9][0-9]{0,8})\.md$/;

/**
 * 实际存下的网页的编号（`pages/` 里的 `<n>.md`），从小到大。抓取失败（HTTP 错误、连不上、内容类型不支持、转换失败）
 * 也计入 usage.pagesFetched、占掉一个编号，但不存网页（info/web/fetch-tool.ts），所以不能按 1..pagesFetched 列。
 * 只有 `<n>.json`、没有正文的不算（网页接口读不到正文时也是 404）。
 */
export function savedPageNumbers(names: readonly string[]): number[] {
  const out = new Set<number>();
  for (const name of names) {
    const m = PAGE_FILE.exec(name);
    if (m?.[1]) out.add(Number(m[1]));
  }
  return [...out].sort((a, b) => a - b);
}

/** 网页列表的一项：网址和标题取元数据文件 `<n>.json`（parseInfoPageMeta），没有或读不懂时为空串（不为了标题去读整篇正文）。 */
export function infoPageSummaryOf(n: number, metaFile: string | null): InfoPageSummary {
  const meta = metaFile === null ? null : parseInfoPageMeta(metaFile);
  return { n, url: meta?.url ?? "", title: meta?.title ?? "" };
}

/** 网页接口的返回：有能用的元数据文件时以它为准，正文是整个 `<n>.md`；没有时按说明行读（parseInfoPageFile）。 */
export function infoPageOf(n: number, markdownFile: string, metaFile: string | null): InfoPage {
  const meta = metaFile === null ? null : parseInfoPageMeta(metaFile);
  return meta ? { n, url: meta.url, title: meta.title, markdown: markdownFile } : parseInfoPageFile(n, markdownFile);
}
