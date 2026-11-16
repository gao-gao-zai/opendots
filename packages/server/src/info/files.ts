// SPDX-License-Identifier: GPL-3.0-or-later
// 信息搜集任务的文件（m2-spec 4.1 第 7 条、4.5、4.8）：`<数据目录>/info/<id>/` 下
//   log.jsonl     每行一条 InfoLogEntry（工具调用、外发的每一跳），seq 从 1 开始
//   pages/<n>.md  抓到的网页全文（Markdown，已脱敏）
//   pages/<n>.json 网页的元数据 { n, url, finalUrl, title, contentType, chars, truncated, fetchedAt }
//   result.json   { status, result（没截断的全文）, failure, usage, finishedAt }
//   result.md     结果全文的文字版（info_read 分页读它）
// 目录不自动清理。写文件出错只记一次，不影响任务本身（永不抛错）。
//
// 和清除泄露（purge.ts，m2-spec 7.7）的配合：一个任务目录同一时间只有它自己的 InfoTaskFiles 在写，写入按顺序排队。
// 活着的写入者登记在本模块里（按目录的绝对路径），purge 改写 info/ 时：
// - 这个目录正有一步写到一半（appendFile、writeFile 可能已经打开了旧文件）：改写排进它的队，等这一步写完再做，
//   免得这一步写进被换掉的旧文件、丢了这一行；
// - 没有写到一半的：当场改写，之后排队的写入都在改写之后才打开文件。
// 改写之后这个任务再写的内容（日志、网页、结果）都先过一遍这次的泄露值（scrubText / scrubValue，在真正写的那一刻做，
// 排在改写之前就交进来的内容也算）；运行器交给模型的文字、交回的结果也过同一遍（runner.ts 的 redact）。
import { appendFile, mkdir, readFile, writeFile } from "node:fs/promises";
import { join, resolve, sep } from "node:path";
import type { InfoFailure, InfoLogEntry, InfoPage, InfoResult, InfoUsage } from "@opendots/contracts";
import type { Redactor } from "../secrets/index.ts";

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

/** 活着的写入者：任务目录的绝对路径 → 写它的 InfoTaskFiles（见文件头）。 */
const liveWriters = new Map<string, Set<InfoTaskFiles>>();

/** 正在写这个任务目录的写入者（purge.ts 用）。 */
export function infoWritersOf(dir: string): InfoTaskFiles[] {
  return [...(liveWriters.get(resolve(dir)) ?? [])];
}

/** 正在写 root 下面某个任务目录的写入者（目录可能还没建好）。 */
export function infoWritersUnder(root: string): InfoTaskFiles[] {
  const prefix = resolve(root) + sep;
  const out: InfoTaskFiles[] = [];
  for (const [dir, set] of liveWriters) if (dir.startsWith(prefix)) out.push(...set);
  return out;
}

/** 一个任务的文件写入：按顺序排队，最后 flush、close。 */
export class InfoTaskFiles {
  readonly dir: string;
  private seq = 0;
  private chain: Promise<void>;
  private failed: string | null = null;
  /** 有一步正写到一半。 */
  private writing = false;
  /** 这个任务跑着的时候清除过的泄露值（见文件头）。 */
  private readonly leaked: Redactor[] = [];
  private readonly key: string;

  private readonly now: () => string;

  constructor(dataDir: string, infoTaskId: string, now: () => string) {
    this.now = now;
    this.dir = infoTaskDir(dataDir, infoTaskId);
    this.key = resolve(this.dir);
    let set = liveWriters.get(this.key);
    if (!set) liveWriters.set(this.key, (set = new Set()));
    set.add(this);
    this.chain = Promise.resolve();
    this.enqueue(async () => {
      await mkdir(join(this.dir, "pages"), { recursive: true });
    });
  }

  /** 有一步正写到一半（purge 据此决定当场改写还是排进队里）。 */
  get busy(): boolean {
    return this.writing;
  }

  /** 清除泄露时登记这次的值：之后写的内容、运行器之后交给模型和交回的文字都过一遍。 */
  addLeaked(redactor: Redactor): void {
    if (redactor.size > 0) this.leaked.push(redactor);
  }

  /** 排在队尾做一件事（purge 的改写），返回做完的 Promise（出错也算做完，原因记进 error）。 */
  afterQueued(fn: () => void): Promise<void> {
    this.enqueue(async () => fn());
    return this.chain;
  }

  scrubText(s: string): string {
    let out = s;
    for (const r of this.leaked) out = r.text(out);
    return out;
  }

  scrubValue<T>(v: T): T {
    let out = v;
    for (const r of this.leaked) out = r.value(out);
    return out;
  }

  /** 写完了：等队里的写入做完，不再登记为活着的写入者。 */
  async close(): Promise<void> {
    await this.flush();
    const set = liveWriters.get(this.key);
    set?.delete(this);
    if (set && set.size === 0) liveWriters.delete(this.key);
  }

  /** 第一次写失败的原因（没有为 null）。 */
  get error(): string | null {
    return this.failed;
  }

  private fail(e: unknown): void {
    if (!this.failed) this.failed = e instanceof Error ? e.message : String(e);
  }

  private enqueue(fn: () => Promise<void>): void {
    const step = async () => {
      this.writing = true;
      try {
        await fn();
      } finally {
        this.writing = false;
      }
    };
    this.chain = this.chain.then(step).catch((e: unknown) => this.fail(e));
  }

  /** 记一条日志，返回它的序号。 */
  log(entry: Omit<InfoLogEntry, "seq" | "at">): number {
    const seq = ++this.seq;
    const line: InfoLogEntry = { seq, at: this.now(), ...entry };
    // 脱敏在真正写的那一刻做：排队期间清除过的泄露值也算进去
    this.enqueue(() => appendFile(join(this.dir, "log.jsonl"), `${JSON.stringify(this.scrubValue(line))}\n`, "utf8"));
    return seq;
  }

  writePage(meta: PageMeta, markdown: string): void {
    this.enqueue(async () => {
      await writeFile(join(this.dir, "pages", `${meta.n}.md`), this.scrubText(markdown), "utf8");
      await writeFile(join(this.dir, "pages", `${meta.n}.json`), `${JSON.stringify(this.scrubValue(meta))}\n`, "utf8");
    });
  }

  writeResult(file: ResultFile, text: string): void {
    this.enqueue(async () => {
      await writeFile(join(this.dir, "result.json"), `${JSON.stringify(this.scrubValue(file), null, 2)}\n`, "utf8");
      await writeFile(join(this.dir, "result.md"), this.scrubText(text), "utf8");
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
