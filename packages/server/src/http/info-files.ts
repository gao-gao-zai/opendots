// SPDX-License-Identifier: GPL-3.0-or-later
// 信息搜集任务留在数据目录里的文件（m2-spec 4.1 第 7 条、4.8）：`<数据目录>/info/<任务编号>/` 下的
// `log.jsonl`（每行一条工具调用记录）和 `pages/<n>.md`（抓到的第 n 个网页，n 从 1 开始）。
// 文件由 D 块的运行器写，这里只负责找到和读懂它们。路径只用读模型里的任务（编号、logFile）和校验过的页号拼，
// 不直接用请求里的参数（m2-spec 8.1）。
import { dirname, isAbsolute, join } from "node:path";
import type { InfoLogEntry, InfoPage, InfoTask } from "@opendots/contracts";

export const INFO_LOG_FILE = "log.jsonl";
export const INFO_PAGES_DIR = "pages";

/** 任务编号能不能直接当目录名用（平台生成的是 inf_<uuidv7>）。 */
const SAFE_ID = /^[A-Za-z0-9_-]{1,200}$/;

export interface InfoTaskFiles {
  log: string;
  page(n: number): string;
}

/**
 * 任务的文件在哪里：InfoTask.logFile 是绝对路径时以它为准（网页在它旁边的 pages/ 里）；
 * 否则用 `<infoDir>/<任务编号>/`。都没有时返回 null。
 */
export function infoTaskFiles(task: Pick<InfoTask, "id" | "logFile">, infoDir: string | null | undefined): InfoTaskFiles | null {
  let dir: string;
  let log: string;
  if (task.logFile && isAbsolute(task.logFile)) {
    log = task.logFile;
    dir = dirname(task.logFile);
  } else if (infoDir && SAFE_ID.test(task.id)) {
    dir = join(infoDir, task.id);
    log = join(dir, INFO_LOG_FILE);
  } else {
    return null;
  }
  return {
    log,
    page: (n) => {
      if (!Number.isSafeInteger(n) || n < 1) throw new Error(`页号不对：${n}`);
      return join(dir, INFO_PAGES_DIR, `${n}.md`);
    },
  };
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
const PAGE_HEADER = /^<!-- opendots-page (\{.*\}) -->$/;

/** 写网页文件用（D 块的运行器）：说明行 + 正文。JSON 里没有换行，说明行一定只占一行。 */
export function formatInfoPageFile(page: { url: string; title: string; markdown: string }): string {
  return `<!-- opendots-page ${JSON.stringify({ url: page.url, title: page.title })} -->\n${page.markdown}`;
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
