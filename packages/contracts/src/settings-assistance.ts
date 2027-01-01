// SPDX-License-Identifier: GPL-3.0-or-later
import { ConfigEdit } from "./config-import.ts";
import { CONFIG_FIELDS, ConfigField, requestedConfigChange } from "./config-changes.ts";
export const BUILTIN_AGENT_ALIASES = ["轻量助手", "轻量级agent", "轻量agent", "轻量级助手", "内置agent", "内置助手", "内置智能体", "builtin agent"] as const;
/** Static help: never reads tasks, current values or credentials. */
export function settingsHelpTopic(text: string): "builtin-agent" | undefined {
  const normalized = text.normalize("NFKC").toLowerCase().replace(/\s+/gu, "");
  return BUILTIN_AGENT_ALIASES.some(alias => normalized.includes(alias.replace(/\s+/gu, ""))) ? "builtin-agent" : undefined;
}
/** Data only, never approval: explicit single-field requests or a single JSON object. */
export function configDraftFromText(text: string): ConfigEdit | undefined {
  if (text.length > 16000) return;
  const raw = text.trim();
  // A guide or charter may itself contain instructions and prohibitions.
  // Only the complete strict object is a draft, never its surrounding prose.
  if (raw.startsWith("{")) {
    try { return ConfigEdit.safeParse(JSON.parse(raw)).data; } catch { return; }
  }
  if (/(?:先不改|不修改|不要|别|暂不|禁止|不得|如果|假如|例如|示例)/u.test(raw)) return;
  const parsed = requestedConfigChange(raw) ?? spokenScalar(raw);
  if (parsed) return ConfigEdit.safeParse(parsed).data;
  const model = /^(?:请)?(?:帮我)?(?:把|将)?\s*(?:codex\.defaultModel|Codex\s*默认模型)\s*(?:改为|改成|设为|设置为)\s*([A-Za-z0-9][A-Za-z0-9_./:+-]*|清空|null)[。!！]?$/iu.exec(raw);
  if (model) return ConfigEdit.safeParse({ field: "codex.defaultModel", value: ["清空", "null"].includes(model[1]!) ? null : model[1] }).data;
  return;
}

// Owner-only previews. Do not extend the grant vocabulary of executing agents.
const spokenFields = new Map<string, ConfigField>([
  ["审批提醒间隔", "watchdog.approvalRepeatMin"], ["审批首次提醒时间", "watchdog.approvalRemindMin"],
  ["运行无响应提醒时间", "watchdog.runningSilentMin"], ["阻塞问题提醒时间", "watchdog.blockingQuestionMin"],
  ["全局巡检", "patrol.intervalMin"], ["全局巡检间隔", "patrol.intervalMin"],
  ["全局并发", "maxConcurrentAgents"], ["本机并发", "maxConcurrentHostAgents"],
  ["执行重试次数", "executor.maxAttempts"], ["信息搜集最多页数", "info.maxPages"],
  ["联网搜集页数上限", "info.maxPages"], ["每次搜集超时", "info.timeoutMin"],
  ["外部大脑工具超时", "dotBrain.toolTimeoutSec"], ["外部大脑摘要超时", "dotBrain.summaryTimeoutSec"],
  ["定时任务最短间隔", "schedules.minIntervalMin"], ["单条记忆字数上限", "memory.entryMaxChars"],
  ["记忆索引最多行数", "memory.indexMaxLines"], ["压缩摘要长度上限", "compaction.summaryMaxChars"],
]);
function spokenScalar(raw: string) {
  const match = /^(?:请|麻烦)?(?:帮我|帮忙|给我|替我)?(?:把|将)?\s*([^\r\n]{1,60}?)\s*(?:改为|改成|设为|设置为|设成|调到|调成|调至|调整到|调整为)\s*(\d{1,12}|半|[一二两三四五六七八九]|[一二三四五六七八九]?十[一二三四五六七八九]?)\s*(个?小时|分钟|秒|次|页|个|行|字|token)?(?:吧)?[。!！]?$/u.exec(raw);
  if (!match) return;
  const key = match[1]!.replace(/\s+/gu, "");
  const field = spokenFields.get(key) ?? ConfigField.options.find(k => CONFIG_FIELDS[k].label.replace(/\s+/gu, "") === key);
  if (!field || field === "patrolIntervalMin") return;
  const unit = CONFIG_FIELDS[field].unit;
  const source = match[3];
  const n = match[2]!.replace("两", "二");
  const digits = "零一二三四五六七八九";
  const [tens, ones] = n.split("十");
  let value = n === "半" ? 0.5 : /^\d+$/u.test(n) ? Number(n) : ones === undefined ? digits.indexOf(n) :
    10 * (tens ? digits.indexOf(tens) : 1) + (ones ? digits.indexOf(ones) : 0);
  if (source && source !== unit) {
    const seconds = new Map([["秒", 1], ["分钟", 60], ["小时", 3600], ["个小时", 3600]]);
    if (!seconds.has(source) || !seconds.has(unit)) return;
    value = value * seconds.get(source)! / seconds.get(unit)!;
  }
  if (!Number.isSafeInteger(value) || !["分钟", "秒", "次", "页", "个", "行", "字", "token"].includes(unit)) return;
  return requestedConfigChange(field + "设为" + value + unit);
}
