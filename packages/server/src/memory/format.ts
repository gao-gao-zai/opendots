// SPDX-License-Identifier: GPL-3.0-or-later
// 记忆仓库里的文件内容和提交说明（m3-spec 3.2、3.3）。全是纯函数，只由 MemoryWrite 决定：
// 补提交（memory.commit）和重建（memory.repo.rebuild、清除泄露）按同样的写入算出一样的文件、一样的提交。
import type { MemoryContent, MemoryWrite, MemoryWriteOp } from "@opendots/contracts";
import { formatMemoryLine } from "@opendots/core";

/** 按 rev ≤ k 的写入折叠出来的一条记忆。 */
export interface FoldedMemory {
  id: string;
  content: MemoryContent;
  status: "live" | "deleted";
  createdAt: string;
  updatedAt: string;
  /** 这条记忆的版本：它的第几次写入（m3-spec 2.1"每次写入加一"，删除、恢复也算）。 */
  rev: number;
  /** 最近一次写到它的仓库版本，排序相同时用。 */
  repoRev: number;
}

/** 一个仓库按写入逐条折叠的状态（index.md 和提交说明用，3.3）。 */
export class RepoFold {
  readonly memories = new Map<string, FoldedMemory>();
  profile = "";

  /** 套用一次写入，返回写到的那条记忆（档案返回 null）。 */
  apply(w: MemoryWrite): FoldedMemory | null {
    if (w.op === "profile") {
      this.profile = w.after && "body" in w.after && !("type" in w.after) ? w.after.body : "";
      return null;
    }
    const id = w.memoryId ?? "";
    const prev = this.memories.get(id);
    const after = w.after && "type" in w.after ? w.after : null;
    const next: FoldedMemory = {
      id,
      content: after ?? prev?.content ?? { type: "fact", title: "", description: "", body: "", origin: "self", originRef: null },
      status: w.op === "delete" ? "deleted" : "live",
      createdAt: prev?.createdAt ?? w.at,
      updatedAt: w.at,
      rev: (prev?.rev ?? 0) + 1,
      repoRev: w.rev,
    };
    this.memories.set(id, next);
    return next;
  }

  /** 现在 live 的记忆，按更新时间倒序（3.3：不用 buildMemoryIndex 的顺序），相同时按仓库版本倒序。 */
  live(): FoldedMemory[] {
    return [...this.memories.values()]
      .filter((m) => m.status === "live")
      .sort((a, b) => (a.updatedAt !== b.updatedAt ? (a.updatedAt < b.updatedAt ? 1 : -1) : b.repoRev - a.repoRev));
  }
}

/** 折成一行：换行、制表等控制字符和连续空白换成一个空格（frontmatter 和提交说明只放单行的值）。 */
export function oneLine(s: string): string {
  // \s 已经含 U+2028、U+2029 这些行分隔符
  return s.replace(/[\s\p{Cc}]+/gu, " ").trim();
}

/** YAML 单引号字符串：单行化，`'` 写成 `''`（:、"、--- 这些在单引号里都是普通字符）。 */
export function yamlQuote(s: string): string {
  return `'${oneLine(s).replaceAll("'", "''")}'`;
}

/** 时间值：是平常的 ISO 写法就原样写，否则也加引号。 */
function yamlTime(s: string): string {
  return /^[0-9][0-9T:.+\-Z]*$/.test(s) ? s : yamlQuote(s);
}

/** 平台编号（`dlv_…`、`inf_…`、`dot_…` 这类，字母、数字、`_`、`-`）在 YAML 里是普通的纯量，照 3.2 的例子不加引号；别的加引号。 */
function originRefValue(ref: string | null): string {
  if (ref === null) return "null";
  return /^[a-z]+_[0-9A-Za-z-]+$/.test(ref) ? ref : yamlQuote(ref);
}

/** entries/<记忆编号>.md 的内容（3.2）。正文原样，末尾补一个换行。 */
export function entryText(m: FoldedMemory): string {
  const c = m.content;
  const front = [
    "---",
    `id: ${m.id}`,
    `type: ${c.type}`,
    `title: ${yamlQuote(c.title)}`,
    `description: ${yamlQuote(c.description)}`,
    `origin: ${c.origin}`,
    `origin_ref: ${originRefValue(c.originRef)}`,
    `created: ${yamlTime(m.createdAt)}`,
    `updated: ${yamlTime(m.updatedAt)}`,
    `rev: ${m.rev}`,
    "---",
  ].join("\n");
  return `${front}\n\n${c.body}${c.body.endsWith("\n") ? "" : "\n"}`;
}

export const INDEX_HEADER = "# 记忆索引\n\n平台按写入记录生成，按更新时间排。请在 OpenDots 网页上修改记忆：直接改这个目录里的文件不会被读回，下次写入或重建时会被覆盖。\n";
export const INDEX_EMPTY = "还没有记忆。";

/** index.md：live 的记忆按更新时间倒序、不截断，行格式和系统提示词里的索引一样（formatMemoryLine，4.4）。 */
export function indexText(fold: RepoFold): string {
  const live = fold.live();
  const body = live.length === 0 ? INDEX_EMPTY : live.map((m) => formatMemoryLine({ id: m.id, ...m.content, updatedAt: m.updatedAt })).join("\n");
  return `${INDEX_HEADER}\n${body}\n`;
}

/** profile.md：档案正文原样，末尾补一个换行（空档案是空文件）。 */
export function profileText(body: string): string {
  return body === "" || body.endsWith("\n") ? body : `${body}\n`;
}

const VERB: Record<MemoryWriteOp, string> = {
  create: "新建",
  update: "更新",
  delete: "删除",
  restore: "恢复",
  profile: "改写用户档案",
};

const TITLE_MAX = 60;

/**
 * 提交说明（3.3）：
 * ```
 * <更新|新建|删除|恢复|改写用户档案> <记忆编号>：<标题，折成一行，截到 60 字>
 *
 * <理由>
 *
 * OpenDots-Write: mwr_…
 * OpenDots-Rev: 12
 * OpenDots-By: dot dot_…   （你改的写 user）
 * ```
 * 档案没有编号和标题，第一行只有"改写用户档案"。理由是空的时不写那一段。
 */
export function commitMessage(w: MemoryWrite, title: string | null): string {
  let head = VERB[w.op];
  if (w.op !== "profile") {
    const t = [...oneLine(title ?? "")];
    // 照 3.3 截到 60 字（按码点），不另加省略号
    head += ` ${w.memoryId ?? ""}：${t.slice(0, TITLE_MAX).join("")}`;
  }
  const reason = oneLine(w.reason);
  const by = w.by === "user" ? "user" : `dot${w.byDotId ? ` ${w.byDotId}` : ""}`;
  const trailers = [`OpenDots-Write: ${w.id}`, `OpenDots-Rev: ${w.rev}`, `OpenDots-By: ${by}`].join("\n");
  return [head, ...(reason ? [reason] : []), trailers].join("\n\n") + "\n";
}

/**
 * 从提交说明里读出 OpenDots-Write 和 OpenDots-Rev。只看最后一段（理由也是单独一行，可能长得像 "OpenDots-Rev: 9"）。
 * 读不出来返回 null。
 */
export function parseTrailers(message: string): { writeId: string; rev: number } | null {
  const paras = message.replace(/\s+$/, "").split(/\n\s*\n/);
  const last = paras[paras.length - 1] ?? "";
  const rev = /^OpenDots-Rev: ([0-9]+)$/m.exec(last);
  const write = /^OpenDots-Write: (\S+)$/m.exec(last);
  if (!rev || !write) return null;
  const n = Number(rev[1]);
  return Number.isSafeInteger(n) ? { writeId: write[1]!, rev: n } : null;
}

/** git 的时间：MemoryWrite.at 的秒数（UTC）。 */
export function gitTimestamp(at: string): number {
  const ms = Date.parse(at);
  return Number.isFinite(ms) ? Math.floor(ms / 1000) : 0;
}
