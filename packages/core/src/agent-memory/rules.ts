// SPDX-License-Identifier: GPL-3.0-or-later
// 记忆和用户档案的核对规则（m3-spec 2.1、5.2、5.3）：单行、长度、来源编号的格式、同名。
// 决策函数（handlers/memory.ts）用它拒绝；测试用的假宿主要照同一份拒绝时也从这里取。归 A 块。
import { CommandRejected, ID_PREFIX, MEMORY_DESCRIPTION_MAX, MEMORY_REASON_MAX, MEMORY_TITLE_MAX, type Memory } from "@opendots/contracts";
import { hasControlChar } from "../handlers/helpers.ts";

function bad(message: string): never {
  throw new CommandRejected("bad_request", message);
}

/**
 * 只占一行的文字（D-208 的规则）：先去掉首尾空白，有换行或控制字符的拒绝；为空、超长的拒绝。返回去掉首尾空白的文字。
 * 长度按 JS 字符串的长度算，和工具参数的 zod 上限（`.max(80)` 等）一样。
 */
export function checkOneLine(raw: string, what: string, max: number): string {
  const s = raw.trim();
  if (s === "") bad(`${what}不能为空`);
  if (hasControlChar(s)) bad(`${what}只能占一行，不能有换行或控制字符`);
  if (s.length > max) bad(`${what}最多 ${max} 字，现在 ${s.length} 字`);
  return s;
}

export const checkMemoryTitle = (raw: string): string => checkOneLine(raw, "标题", MEMORY_TITLE_MAX);
export const checkMemoryDescription = (raw: string): string => checkOneLine(raw, "描述", MEMORY_DESCRIPTION_MAX);
export const checkMemoryReason = (raw: string): string => checkOneLine(raw, "理由", MEMORY_REASON_MAX);

/** 正文（记忆的 body、用户档案）：不限行数，只按设置里的上限核对，拒绝时说明当前上限。 */
export function checkBodyLength(body: string, what: string, max: number): void {
  if (body.length > max) bad(`${what}最多 ${max} 字（设置里的上限），现在 ${body.length} 字`);
}

const UUID = "[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}";
/** 记忆来源能引用的编号：Agent、任务单、信息搜集、Dot、投递（m3-spec 2.1）。 */
export const ORIGIN_REF_KINDS = ["agent", "workOrder", "infoTask", "dot", "delivery"] as const;
const ORIGIN_REF_RE = new RegExp(`^(?:${ORIGIN_REF_KINDS.map((k) => ID_PREFIX[k]).join("|")})_${UUID}$`);

/** 是不是平台编号的格式（`ag_`、`wo_`、`inf_`、`dot_`、`dlv_` 加 UUID）。只看格式，不看存不存在。 */
export function isOriginRef(s: string): boolean {
  return ORIGIN_REF_RE.test(s);
}

/** 来源编号：null 或空白当作没有；其余必须是平台编号的格式。 */
export function checkOriginRef(raw: string | null | undefined): string | null {
  if (raw === null || raw === undefined) return null;
  const s = raw.trim();
  if (s === "") return null;
  if (!isOriginRef(s)) bad("originRef 只收平台编号（ag_、wo_、inf_、dot_、dlv_ 开头），不知道就不填");
  return s;
}

/** 同名的比较键：去掉首尾空白、不分大小写（m3-spec 5.2）。 */
export function titleKey(title: string): string {
  return title.trim().toLowerCase();
}

/** 这个 Dot 的 live 记忆里和 title 同名的那条（不算 exceptId 自己）。 */
export function sameTitle(live: readonly Memory[], title: string, exceptId: string | null): Memory | null {
  const k = titleKey(title);
  return live.find((m) => m.id !== exceptId && titleKey(m.title) === k) ?? null;
}
