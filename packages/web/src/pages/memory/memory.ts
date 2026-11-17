// SPDX-License-Identifier: GPL-3.0-or-later
// 记忆页的纯函数（m3-spec 3.6、5.3、9.2）：撤销的确认文字、前后对比、409 的判断、档案的提示、表单校验。
// 组件只管显示；这些都能单测。
import {
  MEMORY_DESCRIPTION_MAX,
  MEMORY_REASON_MAX,
  MEMORY_TITLE_MAX,
  type Memory,
  type MemoryOrigin,
  type MemoryType,
  type MemoryWrite,
  type UserProfile,
} from "@opendots/contracts";
import { ApiRequestError } from "../../api/client.ts";
import { formatTime } from "../../lib/format.ts";

/**
 * 版本对不上（m3-spec 3.6）：别人（多半是 Dot）在你打开之后改过。只认 code 为 conflict、或者 details 带 currentRev 的；
 * 别的 409（invalid_state 的同名、已删除，limit_exceeded 的超上限等）不是"被改过"，照常显示服务端的原话。
 */
export function isConflict(err: unknown): boolean {
  return err instanceof ApiRequestError && (err.code === "conflict" || conflictRev(err) !== null);
}

/** 服务端 409 的 details 里带着现在的版本。 */
export function conflictRev(err: unknown): number | null {
  if (!(err instanceof ApiRequestError)) return null;
  const d = err.details as { currentRev?: unknown } | null | undefined;
  return typeof d?.currentRev === "number" ? d.currentRev : null;
}

/** 写接口返回的 result.secretsHidden（m3-spec 3.7）：有被隐去的疑似密钥时给一句提示。 */
export function secretsHiddenText(result: unknown): string | null {
  const n = (result as { secretsHidden?: unknown } | null)?.secretsHidden;
  if (typeof n !== "number" || n <= 0) return null;
  return `有 ${n} 处疑似密钥，已换成"[已隐去：疑似密钥]"。记忆会进 Dot 的系统提示词，凭据请放在设置的密钥里。`;
}

/** 同一条记忆（或档案）在这次写入之后又写过几次：loaded 是已经读到的历史（新的在前）。 */
export function laterWriteCount(write: Pick<MemoryWrite, "id" | "scope" | "rev" | "memoryId">, loaded: readonly MemoryWrite[]): number {
  return loaded.filter((w) => w.scope === write.scope && w.memoryId === write.memoryId && w.rev > write.rev).length;
}

/** 写入内容里的标题（档案和删除没有）。 */
export function writeTitle(w: Pick<MemoryWrite, "after">): string | null {
  const a = w.after as { title?: unknown } | null;
  return typeof a?.title === "string" ? a.title : null;
}

/**
 * 撤销前的确认文字（m3-spec 3.6）：写清撤销会做什么，之后又改过的提示会一起覆盖。
 * title 是这条记忆的标题（从这次或上一次写入里取，取不到时用编号）。
 */
export function revertConfirmText(write: Pick<MemoryWrite, "op" | "at">, title: string | null, later: number): string {
  const name = title ? `「${title}」` : "这条记忆";
  const what = (() => {
    switch (write.op) {
      case "create":
        return `撤销这次新建：${name}会被删除。`;
      case "update":
        return `撤销这次修改：${name}会恢复成这次修改之前的内容。`;
      case "delete":
        return `撤销这次删除：${name}会恢复成删除前的内容。`;
      case "restore":
        return `撤销这次恢复：${name}会再次删除。`;
      case "profile":
        return "撤销这次改动：用户档案会恢复成这次改动之前的内容。";
    }
  })();
  const parts = [`${what}（${formatTime(write.at)} 的那次）`];
  if (later > 0) parts.push(`之后还改过 ${later} 次，撤销会把它们一起覆盖。`);
  parts.push("撤销是一次新的写入，历史里会多一条，可以再撤销。确定撤销吗？");
  return parts.join("\n");
}

/** 历史里"谁写的"：你、总 Dot、Dot（名字由调用方补）。 */
export function authorText(w: Pick<MemoryWrite, "by" | "byDotId">, chiefId: string | null): string {
  if (w.by === "user") return "你";
  return w.byDotId && w.byDotId === chiefId ? "总 Dot" : "Dot";
}

/**
 * 档案顶上的提示（m3-spec 9.2、5.3）：总 Dot 改过、你还没确认时，"总 Dot 在 <时间> 改过，理由：……"。
 * reason 是最后那次写入的理由（还没读到时为 null）。
 */
export function profileChiefBanner(profile: Pick<UserProfile, "updatedBy" | "updatedAt" | "rev">, reason: string | null): string | null {
  if (profile.rev === 0 || profile.updatedBy !== "dot") return null;
  return `总 Dot 在 ${formatTime(profile.updatedAt)} 改过，理由：${reason ?? "……"}`;
}

/** "确认档案"只在总 Dot 改过、你还没确认时能点（m3-spec 5.3：updatedBy 已经是 user 时服务端会拒绝）。 */
export function canConfirmProfile(profile: Pick<UserProfile, "updatedBy" | "rev">, edited: boolean): boolean {
  return profile.rev > 0 && profile.updatedBy === "dot" && !edited;
}

/** 档案的字数（和服务端一样按 UTF-16 码元算）和上限。 */
export function profileCountText(body: string, max: number): { text: string; over: boolean } {
  return { text: `${body.length} / ${max} 字`, over: body.length > max };
}

// ---- 前后对比 ----

export type DiffLine = { kind: "same" | "add" | "del"; text: string };

/** 超过这么多格（行数相乘）就不逐行比，直接列出前后两份。 */
const DIFF_CELLS_MAX = 4_000_000;

/** 按行比较（最长公共子序列）。太大时返回 null，页面直接列出前后两份。 */
export function diffLines(before: string, after: string): DiffLine[] | null {
  const a = before === "" ? [] : before.split("\n");
  const b = after === "" ? [] : after.split("\n");
  if (a.length * b.length > DIFF_CELLS_MAX) return null;
  const n = a.length;
  const m = b.length;
  // lcs[i][j]：a[i..]、b[j..] 的最长公共子序列长度
  const lcs: Uint32Array[] = Array.from({ length: n + 1 }, () => new Uint32Array(m + 1));
  for (let i = n - 1; i >= 0; i--) {
    for (let j = m - 1; j >= 0; j--) {
      lcs[i]![j] = a[i] === b[j] ? lcs[i + 1]![j + 1]! + 1 : Math.max(lcs[i + 1]![j]!, lcs[i]![j + 1]!);
    }
  }
  const out: DiffLine[] = [];
  let i = 0;
  let j = 0;
  while (i < n && j < m) {
    if (a[i] === b[j]) {
      out.push({ kind: "same", text: a[i]! });
      i++;
      j++;
    } else if (lcs[i + 1]![j]! >= lcs[i]![j + 1]!) out.push({ kind: "del", text: a[i++]! });
    else out.push({ kind: "add", text: b[j++]! });
  }
  while (i < n) out.push({ kind: "del", text: a[i++]! });
  while (j < m) out.push({ kind: "add", text: b[j++]! });
  return out;
}

/** 一次写入之后的内容摊成几行文字（类型、标题、描述、来源、正文），前后对比用。删除为空。 */
export function writeContentText(after: MemoryWrite["after"]): string {
  if (!after) return "";
  const a = after as Record<string, unknown>;
  if (!("title" in a)) return typeof a.body === "string" ? a.body : "";
  const lines = [
    `类型：${String(a.type ?? "")}`,
    `标题：${String(a.title ?? "")}`,
    `描述：${String(a.description ?? "")}`,
    `来源：${String(a.origin ?? "")}${a.originRef ? `（${String(a.originRef)}）` : ""}`,
    "",
    typeof a.body === "string" ? a.body : "",
  ];
  return lines.join("\n");
}

// ---- 编辑表单 ----

export interface MemoryFormState {
  type: MemoryType;
  title: string;
  description: string;
  body: string;
  origin: MemoryOrigin;
  reason: string;
}

export function emptyMemoryForm(): MemoryFormState {
  return { type: "fact", title: "", description: "", body: "", origin: "user", reason: "" };
}

export function memoryFormFrom(m: Pick<Memory, "type" | "title" | "description" | "body" | "origin">): MemoryFormState {
  return { type: m.type, title: m.title, description: m.description, body: m.body, origin: m.origin, reason: "" };
}

/** 一行文字里不能有换行和别的控制字符。 */
const ONE_LINE = { test: (s: string): boolean => [...s].some((ch) => ch.charCodeAt(0) < 0x20 || ch.charCodeAt(0) === 0x7f) };

/**
 * 和服务端一样的校验（m3-spec 3.1、5.2）；返回第一处问题，没问题返回 null。
 * original 是修改时打开的那一条：正文没改就不按字数上限核对（服务端的 memory.update 也只核对改了的正文，审查 api-3），
 * 调低上限后只改标题、描述的照样能保存。新建时不给，正文一律核对。
 */
export function memoryFormProblem(f: MemoryFormState, entryMaxChars: number, original?: Pick<Memory, "body"> | null): string | null {
  const title = f.title.trim();
  if (title === "") return "标题不能为空";
  if (title.length > MEMORY_TITLE_MAX) return `标题最多 ${MEMORY_TITLE_MAX} 字`;
  if (ONE_LINE.test(title)) return "标题只能写一行";
  const desc = f.description.trim();
  if (desc === "") return "描述不能为空";
  if (desc.length > MEMORY_DESCRIPTION_MAX) return `描述最多 ${MEMORY_DESCRIPTION_MAX} 字`;
  if (ONE_LINE.test(desc)) return "描述只能写一行";
  if (f.body.trim() === "") return "正文不能为空";
  if ((!original || f.body !== original.body) && f.body.length > entryMaxChars) return `正文最多 ${entryMaxChars} 字（设置里的"每条记忆的字数上限"）`;
  if (f.reason.length > MEMORY_REASON_MAX) return `理由最多 ${MEMORY_REASON_MAX} 字`;
  if (ONE_LINE.test(f.reason)) return "理由只能写一行";
  return null;
}

/** 修改时只带改了的字段（memory.update 至少改一个，m3-spec 3.4）。 */
export function memoryPatch(m: Pick<Memory, "type" | "title" | "description" | "body" | "origin">, f: MemoryFormState): Partial<MemoryFormState> {
  const out: Partial<MemoryFormState> = {};
  if (f.type !== m.type) out.type = f.type;
  if (f.title.trim() !== m.title) out.title = f.title.trim();
  if (f.description.trim() !== m.description) out.description = f.description.trim();
  if (f.body !== m.body) out.body = f.body;
  if (f.origin !== m.origin) out.origin = f.origin;
  return out;
}

/** 记忆仓库落后或出错时顶上的一行（m3-spec 9.2）："git 历史落后了：原因"。 */
export function repoLagText(repo: { headRev: number; committedRev: number; lastError: string | null } | null | undefined): string | null {
  if (!repo) return null;
  if (repo.lastError) return `git 历史落后了：${repo.lastError}（已经记下 ${repo.headRev} 版，git 里到第 ${repo.committedRev} 版；记忆本身不受影响）`;
  if (repo.committedRev < repo.headRev) return `git 历史落后了：还有 ${repo.headRev - repo.committedRev} 次写入在排队提交`;
  return null;
}
