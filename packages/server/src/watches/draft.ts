// SPDX-License-Identifier: GPL-3.0-or-later
import type { PlatformQuota, WatchDraft, WatchRule } from "@opendots/contracts";
import { canonicalTimeZone, localParts, localToUtc } from "@opendots/core";
import { z } from "zod";
import { badRequest } from "../http/errors.ts";

const id = z.string().trim().min(1).max(256);
const revision = z.int().positive();
const timeZone = z.string().trim().min(1).max(100);
const moment = z.int().min(1).max(8640000000000000);
export const draft = z.strictObject({
  title: z.string().trim().min(1).max(160), timeZone, expiresAt: moment,
  rule: z.discriminatedUnion("kind", [
    z.strictObject({ kind: z.literal("daily"), hour: z.int().min(0).max(23), minute: z.int().min(0).max(59) }),
    z.strictObject({ kind: z.literal("once"), at: moment }),
    z.strictObject({ kind: z.literal("event"), projectId: id.nullable(), filter: z.enum(["issues", "changes"]) }),
    z.strictObject({ kind: z.literal("quota"), sourceId: z.string().max(256), window: z.string().max(256),
      unit: z.enum(["percent", "requests", "credits", "USD", "CNY"]), threshold: z.number().positive().max(1e12) }),
  ]),
});
const owner = { dotId: id, commandId: z.uuid() };
const consent = { draft, proof: z.string().regex(/^\d{1,16}\.[a-f0-9]{64}$/) };
export const mutation = z.discriminatedUnion("action", [
  z.strictObject({ action: z.literal("preview"), dotId: id, text: z.string().trim().max(1500), timeZone,
    id: id.optional(), revision: revision.optional(), draft: draft.optional() }),
  z.strictObject({ action: z.literal("create"), ...owner, ...consent }),
  z.strictObject({ action: z.literal("edit"), ...owner, ...consent, id, revision }),
  z.strictObject({ action: z.enum(["pause", "resume", "delete", "read"]), ...owner, id, revision }),
]);
export type WatchRequest = z.infer<typeof mutation>;
export type ProjectOption = { id: string; name: string };
export const day = 86_400_000;

export function checkedZone(name: string): string {
  const zone = canonicalTimeZone(name);
  if (!zone) throw badRequest("请核对提醒时区。");
  return zone;
}

// Normalize only numbers adjacent to a supported time unit. Account and
// project names are still matched against the original owner text.
function clockText(text: string) {
  const digits = "零一二三四五六七八九";
  return text.replace(/[零〇一二两三四五六七八九十]+(?=点|时|分|小时|天)/gu, token => {
    const n = token.replaceAll("两", "二").replaceAll("〇", "零");
    if (n.length === 1 && n !== "十") return String(digits.indexOf(n));
    if (!/^[一二三四五六七八九]?十[一二三四五六七八九]?$/u.test(n)) return token;
    const [tens, units] = n.split("十");
    return String((tens ? digits.indexOf(tens) : 1) * 10 + (units ? digits.indexOf(units) : 0));
  });
}

function hourOf(text: string) {
  const time = /(\d{1,2})(?:[:：点时](\d{1,2})?分?)/u.exec(text);
  const afternoon = /下午|晚上|晚间|明晚|每晚/u.test(text);
  let hour = Number(time?.[1] ?? (afternoon ? 20 : 9));
  if (afternoon && hour < 12) hour += 12;
  if (/凌晨|午夜/u.test(text) && hour === 12) hour = 0;
  const minute = Number(time?.[2] ?? (time && text.includes("点半") ? 30 : 0));
  if (hour > 23 || minute > 59) throw badRequest("请核对提醒时刻。");
  return { hour, minute };
}

/** Local suggestions only. Missing windows or ambiguous project names must
 * be resolved explicitly. Commit accepts only an exact, reviewed draft. */
export function suggest(text: string, timeZone: string, now: number, sources: PlatformQuota[],
    projects: ProjectOption[], prior?: WatchDraft): { draft: WatchDraft; missing: string[] } {
  const missing: string[] = [];
  const zone = checkedZone(prior?.timeZone ?? timeZone);
  const times = clockText(text);
  const days = /(?:持续|有效期|接下来|未来|有效)\s*(\d{1,3})\s*天/u.exec(times);
  let expiresAt = days ? now + Number(days[1]) * day : prior?.expiresAt ?? now + 30 * day;
  const threshold = /(?:低于|少于|不足|小于|跌破|改成|改为|调整到|<)\s*(\d+(?:\.\d+)?)\s*(%|％|美元|元|次|点|USD|CNY)?/iu.exec(text);
  const when = /(\d{1,6})\s*(分钟|小时|天)后/u.exec(times);
  let rule: WatchRule;
  const old = prior?.rule;
  if (/额度|余额|剩余|配额|用量|百分比|%|％/u.test(text) || old?.kind === "quota") {
    const priorQuota = old?.kind === "quota" ? old : undefined;
    const unit = threshold?.[2]?.toUpperCase();
    const expected = unit === "美元" || unit === "USD" ? "USD" : unit === "元" || unit === "CNY" ? "CNY" :
      unit === "次" ? "requests" : unit === "点" ? "credits" : unit ? "percent" : priorQuota?.unit;
    const lower = text.toLowerCase();
    const named = sources.filter(s => [s.name, s.platform].some(label => label && lower.includes(label.toLowerCase())));
    const source = named.length === 1 ? named[0] : !named.length && priorQuota ? sources.find(s => s.id === priorQuota.sourceId) : undefined;
    const windows = (source?.windows ?? []).filter(w => (!expected || w.unit === expected) && !w.unlimited);
    const matching = windows.filter(w => lower.includes(w.label.toLowerCase()));
    const selected = matching.length === 1 ? matching[0] : windows.length === 1 ? windows[0] :
      source?.id === priorQuota?.sourceId ? windows.find(w => w.label === priorQuota?.window) : undefined;
    rule = { kind: "quota", threshold: Number(threshold?.[1] ?? priorQuota?.threshold ?? 20),
      sourceId: source?.id ?? "", window: selected?.label ?? "", unit: selected?.unit ?? expected ?? "percent" };
    if (!threshold && !priorQuota) missing.push("请确认希望提醒的剩余额度阈值。");
  } else if (when || /明天|明早|明晚|今天|今晚|一次性/u.test(text)) {
    const local = localParts(now, zone);
    const delta = /明天|明早|明晚/u.test(text) ? 1 : 0;
    const date = new Date(Date.UTC(local.year, local.month - 1, local.day + delta));
    const { hour, minute } = hourOf(times);
    const at = when ? now + Number(when[1]) * (when[2] === "分钟" ? 60_000 : when[2] === "小时" ? 3_600_000 : day)
      : localToUtc(zone, date.getUTCFullYear(), date.getUTCMonth() + 1, date.getUTCDate(), hour, minute);
    rule = { kind: "once", at };
    if (!days && !prior && at >= expiresAt) expiresAt = at + day;
  } else if (/每天|每日|每早|每晚|每天早上/u.test(text) || old?.kind === "daily" && /点|:|：/u.test(text)) {
    rule = { kind: "daily", ...hourOf(times) };
  } else if (old && !/项目|变更|进度|问题|失败/u.test(text)) {
    rule = old;
  } else {
    const named = projects.filter(p => text.includes(p.name));
    const projectId = named.length === 1 ? named[0]!.id : old?.kind === "event" ? old.projectId : null;
    if (!projectId && /项目/u.test(text) && !/所有项目|全部项目/u.test(text))
      missing.push("请指出具体项目，或明确确认关注当前范围。");
    rule = { kind: "event", projectId, filter: /问题|出错|失败|异常|受阻|积压/u.test(text) ? "issues" : "changes" };
    if (!/项目|事项|任务|工作|进度|变化|问题|失败|受阻/u.test(text)) missing.push("请选择要关注的本地来源和条件。");
  }
  const title = prior?.title ?? (rule.kind === "quota" ? "剩余额度提醒" : rule.kind === "daily" ? "每日工作汇总" :
    rule.kind === "once" ? "到期提醒" : rule.filter === "issues" ? "工作异常提醒" : "工作进度变化");
  return { draft: { title, rule, expiresAt, timeZone: zone }, missing };
}
