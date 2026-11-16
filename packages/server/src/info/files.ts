// SPDX-License-Identifier: GPL-3.0-or-later
// 信息搜集任务的文件（m2-spec 4.1 第 7 条、4.5、4.8）：`<数据目录>/info/<id>/` 下
//   log.jsonl     每行一条 InfoLogEntry（工具调用、外发的每一跳），seq 从 1 开始
//   pages/<n>.md  抓到的网页全文（Markdown，已脱敏）
//   pages/<n>.json 网页的元数据 { n, url, finalUrl, title, contentType, chars, truncated, fetchedAt }
//   result.json   { status, result（没截断的全文）, failure, usage, finishedAt }
//   result.md     结果全文的文字版（info_read 分页读它）
// 目录不自动清理。写文件出错只记一次，不影响任务本身（永不抛错）。
import { appendFile, mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { InfoFailure, InfoLogEntry, InfoPage, InfoResult, InfoUsage } from "@opendots/contracts";

/** 编号变成一段安全的目录名：[A-Za-z0-9_.-] 原样，别的按 UTF-8 字节写成 `~XX`（一一对应，Windows 上也合法）。 */
export function safeSegment(id: string): string {
  let out = "";
  for (const ch of id) {
    if (/^[A-Za-z0-9_.-]$/.test(ch)) out += ch;
    else for (const b of Buffer.from(ch, "utf8")) out += `~${b.toString(16).toUpperCase().padStart(2, "0")}`;
  }
  if (out === "" || /^\.+$/.test(out)) out = out.replaceAll(".", "~2E") || "~";
  return out;
}

export function infoRootDir(dataDir: string): string {
  return join(dataDir, "info");
}

export function infoTaskDir(dataDir: string, infoTaskId: string): string {
  return join(infoRootDir(dataDir), safeSegment(infoTaskId));
}

/** 任务日志 log.jsonl 的绝对路径。InfoTask.logFile 存的是 core 写的相对数据目录的 `info/<id>/log.jsonl`，读接口按数据目录解析（http/info-files.ts）。 */
export function infoLogFile(dataDir: string, infoTaskId: string): string {
  return join(infoTaskDir(dataDir, infoTaskId), "log.jsonl");
}

export interface PageMeta {
  n: number;
  url: string;
  finalUrl: string;
  title: string;
  contentType: string;
  chars: number;
  truncated: boolean;
  fetchedAt: string;
}

export interface ResultFile {
  status: "completed" | "failed" | "stopped";
  result: InfoResult | null;
  failure: InfoFailure | null;
  usage: InfoUsage;
  finishedAt: string;
}

/** 一个任务的文件写入：按顺序排队，最后 flush。 */
export class InfoTaskFiles {
  readonly dir: string;
  private seq = 0;
  private chain: Promise<void>;
  private failed: string | null = null;

  private readonly now: () => string;

  constructor(dataDir: string, infoTaskId: string, now: () => string) {
    this.now = now;
    this.dir = infoTaskDir(dataDir, infoTaskId);
    this.chain = mkdir(join(this.dir, "pages"), { recursive: true }).then(
      () => {},
      (e: unknown) => this.fail(e),
    );
  }

  /** 第一次写失败的原因（没有为 null）。 */
  get error(): string | null {
    return this.failed;
  }

  private fail(e: unknown): void {
    if (!this.failed) this.failed = e instanceof Error ? e.message : String(e);
  }

  private enqueue(fn: () => Promise<void>): void {
    this.chain = this.chain.then(fn).catch((e: unknown) => this.fail(e));
  }

  /** 记一条日志，返回它的序号。 */
  log(entry: Omit<InfoLogEntry, "seq" | "at">): number {
    const seq = ++this.seq;
    const line: InfoLogEntry = { seq, at: this.now(), ...entry };
    this.enqueue(() => appendFile(join(this.dir, "log.jsonl"), `${JSON.stringify(line)}\n`, "utf8"));
    return seq;
  }

  writePage(meta: PageMeta, markdown: string): void {
    this.enqueue(async () => {
      await writeFile(join(this.dir, "pages", `${meta.n}.md`), markdown, "utf8");
      await writeFile(join(this.dir, "pages", `${meta.n}.json`), `${JSON.stringify(meta)}\n`, "utf8");
    });
  }

  writeResult(file: ResultFile, text: string): void {
    this.enqueue(async () => {
      await writeFile(join(this.dir, "result.json"), `${JSON.stringify(file, null, 2)}\n`, "utf8");
      await writeFile(join(this.dir, "result.md"), text, "utf8");
    });
  }

  async flush(): Promise<void> {
    for (;;) {
      const c = this.chain;
      await c;
      if (c === this.chain) return;
    }
  }
}

async function readOrNull(path: string): Promise<string | null> {
  try {
    return await readFile(path, "utf8");
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw e;
  }
}

/** `/info-tasks/:id/log` 用：序号大于 after 的最多 limit 条。nextCursor 为 null 表示没有更多了。 */
export async function readInfoLog(
  dataDir: string,
  infoTaskId: string,
  after: number,
  limit: number,
): Promise<{ items: InfoLogEntry[]; nextCursor: number | null }> {
  const raw = await readOrNull(join(infoTaskDir(dataDir, infoTaskId), "log.jsonl"));
  if (raw === null) return { items: [], nextCursor: null };
  const all: InfoLogEntry[] = [];
  for (const line of raw.split("\n")) {
    if (!line.trim()) continue;
    try {
      const e = JSON.parse(line) as InfoLogEntry;
      if (e.seq > after) all.push(e);
    } catch {
      // 最后一行可能写了一半（进程崩溃），跳过。
    }
  }
  const items = all.slice(0, Math.max(0, limit));
  const nextCursor = all.length > items.length && items.length > 0 ? items[items.length - 1]!.seq : null;
  return { items, nextCursor };
}

/** `/info-tasks/:id/pages/:n` 用。没有返回 null。 */
export async function readInfoPage(dataDir: string, infoTaskId: string, n: number): Promise<InfoPage | null> {
  if (!Number.isInteger(n) || n < 1) return null;
  const dir = join(infoTaskDir(dataDir, infoTaskId), "pages");
  const [meta, md] = await Promise.all([readOrNull(join(dir, `${n}.json`)), readOrNull(join(dir, `${n}.md`))]);
  if (meta === null || md === null) return null;
  let m: PageMeta;
  try {
    m = JSON.parse(meta) as PageMeta;
  } catch {
    // 元数据写了一半（进程崩溃）：没有网址和标题，正文照样给。
    return { n, url: "", title: "", markdown: md };
  }
  return { n, url: m.finalUrl || m.url, title: m.title, markdown: md };
}

/** info_read 用：结果全文（result.md）。没有返回 null。 */
export function readInfoResultText(dataDir: string, infoTaskId: string): Promise<string | null> {
  return readOrNull(join(infoTaskDir(dataDir, infoTaskId), "result.md"));
}

/** 按字数分页（page 从 1 开始）。 */
export function pageOf(text: string, page: number, pageChars: number): { text: string; page: number; pages: number } {
  const pages = Math.max(1, Math.ceil(text.length / pageChars));
  const p = Math.min(Math.max(1, Math.floor(page)), pages);
  return { text: text.slice((p - 1) * pageChars, p * pageChars), page: p, pages };
}
