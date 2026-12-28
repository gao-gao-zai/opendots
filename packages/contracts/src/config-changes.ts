// SPDX-License-Identifier: GPL-3.0-or-later
import { z } from "zod";
import { EXTRA_CONFIG_FIELDS, extraValueValid, type ExtraConfigField } from "./config-scalars.ts";
import { PATROL_MIN_INTERVAL_MIN } from "./settings.ts";

/** 新建信息搜集任务时固定的限额。修改全局值不影响已登记的任务。 */
export const INFO_TASK_CONFIG_FIELDS = [
  "info.maxModelRequests", "info.maxToolCalls", "info.maxPages", "info.maxCharsRead",
  "info.maxInputTokens", "info.resultMaxChars",
] as const;

export const ORIGINAL_CONFIG_FIELDS = [
  "patrolIntervalMin", "patrol.intervalMin", "maxConcurrentAgents", "maxConcurrentHostAgents",
  "info.maxConcurrent", "info.maxQueuedPerDot", ...INFO_TASK_CONFIG_FIELDS,
  "workspace.initTimeoutMin", "workspace.checkTimeoutMin",
] as const;
export const ConfigField = z.enum([...ORIGINAL_CONFIG_FIELDS, ...Object.keys(EXTRA_CONFIG_FIELDS) as ExtraConfigField[]]);
export type ConfigValue = number | boolean | string | null;
export const isExtraConfigField = (key: string): key is ExtraConfigField => Object.hasOwn(EXTRA_CONFIG_FIELDS, key);
export function validConfigValue(field: ConfigField, value: unknown): value is ConfigValue {
  if (isExtraConfigField(field)) return extraValueValid(field, value);
  if (value === null) return field === "patrolIntervalMin";
  return typeof value === "number" && Number.isSafeInteger(value) && value >= (field === "info.maxPages" ? 0 : 1);
}
export type ConfigField = z.infer<typeof ConfigField>;

const newTask = "只影响之后新建的信息搜集任务。调高可能增加费用。";

/** 这些标识是固定选项。带点的标识也不能作为任意配置路径使用。 */
export const CONFIG_FIELDS = {
  ...EXTRA_CONFIG_FIELDS,
  patrolIntervalMin: {
    label: "负责本单的 Dot 巡检间隔", unit: "分钟",
    impact: "仅调整该 Dot 的后续巡检。更频繁的巡检可能增加模型费用。",
  },
  "patrol.intervalMin": {
    label: "全局默认巡检间隔", unit: "分钟",
    impact: "影响所有沿用默认值的专业 Dot 的后续巡检，保留各自的覆盖值。缩短间隔可能增加模型费用。",
  },
  maxConcurrentAgents: {
    label: "全局 Agent 并发上限", unit: "个",
    impact: "影响所有项目后续调度，可能增加费用。不会主动停止在途执行。",
  },
  maxConcurrentHostAgents: {
    label: "本机电脑任务并发上限", unit: "个",
    impact: "仅影响本机电脑任务的后续调度，仍受全局并发和写锁约束。调高可能增加费用和本机负载，不改变远端机器上限。",
  },
  "workspace.initTimeoutMin": {
    label: "全局默认初始化超时", unit: "分钟",
    impact: "只影响新提议且未指定超时的初始化命令（1–1440 分钟）。过短可能中断初始化，过长会占用资源。既有命令不变，不批准或执行命令。",
  },
  "workspace.checkTimeoutMin": {
    label: "全局默认检查超时", unit: "分钟",
    impact: "只影响新提议且未指定超时的检查命令（1–1440 分钟）。过短可能中断检查，过长会占用资源。既有命令不变，不批准或执行命令。",
  },
  "info.maxConcurrent": {
    label: "全局信息搜集并发上限", unit: "个",
    impact: "影响后续信息搜集调度，与 Agent 名额分开计算。调高可能立即启动排队任务并增加费用，调低不停止已有任务。",
  },
  "info.maxQueuedPerDot": {
    label: "全局每个 Dot 的信息搜集在途上限", unit: "个",
    impact: "所有 Dot 下次申请信息搜集时各自计数，含待审批、排队和运行中任务。调高可能增加费用，调低不取消已有任务。",
  },
  "info.maxModelRequests": {
    label: "全局每次信息搜集的模型请求上限", unit: "次",
    impact: newTask + "重试和模型自带搜索也计入模型请求。设为 1 或 2 可能过早收尾，无法使用搜集工具。",
  },
  "info.maxToolCalls": {
    label: "全局每次信息搜集的工具调用上限", unit: "次",
    impact: newTask + "提交结果不计入工具调用，不改变可用工具和审批要求。",
  },
  "info.maxPages": {
    label: "全局每次联网搜集的网页抓取上限", unit: "页",
    impact: newTask + "仅限制内置 fetch_url，每个新网址计一页。设为 0 会阻止内置抓取，仍可联网搜索，联网审批要求不变。搜索服务和已授权的 MCP 工具自行抓取网页不受此限额约束。",
  },
  "info.maxCharsRead": {
    label: "全局每次信息搜集的读取字数上限", unit: "字",
    impact: newTask + "最后一次读取可能超过上限，不改变允许读取的范围。",
  },
  "info.maxInputTokens": {
    label: "全局每次信息搜集的累计输入上限", unit: "token",
    impact: newTask + "累计输入含缓存读写，按请求结算后触发收尾，实际用量可能超过上限。",
  },
  "info.resultMaxChars": {
    label: "全局每次信息搜集的结果投递字数上限", unit: "字",
    impact: newTask + "调低会缩短投递给 Dot 的长结果，已保存的结果不会被改写。",
  },
} satisfies Record<ConfigField, { label: string; unit: string; impact: string; hint?: string; example?: ConfigValue }>;

export function displayConfigValue(field: ConfigField, value: ConfigValue): string {
  if (value === null) return field === "patrolIntervalMin" ? "继承全局值" : "未设置上限";
  if (typeof value === "boolean") return value ? "开启" : "关闭";
  const unit = CONFIG_FIELDS[field].unit;
  return String(value) + (unit && typeof value === "number" ? " " + unit : "");
}

function changeParts(raw: string) {
  const text = raw.trim().replace(/[。！!]+$/u, "").replace(/^(?:请|麻烦)?(?:帮我|帮忙|给我|替我)?(?:把|将)?\s*/u, "");
  return /^(.{1,80}?)\s*(?:改为|改成|修改为|设为|设成|设置为|设置成|调为|调到|调成|调整为|调整到|恢复为?)\s*(继承(?:全局(?:值)?)?|默认值|不限|清空|null|true|false|开启|关闭|1h|5m|\d{1,16}(?:\.\d{1,16})?)\s*([^\s。！？?!]{1,16})?$/u.exec(text);
}

/** 只识别完整的单字段变更要求。匹配不会授予字段权限，服务端仍须检查本轮授权。 */
export function requestedConfigChange(raw: string): { field: ConfigField; value: ConfigValue } | null {
  const match = changeParts(raw);
  if (!match) return null;
  const target = match[1]!.replace(/\s+/gu, "");
  const field = ConfigField.options.find(k => k === target || CONFIG_FIELDS[k].label.replace(/\s+/gu, "") === target) ??
    (/^(?:(?:当前|这个|本单|本单的|负责本单的)(?:专业)?(?:Dot|助手|负责人)?的?)?巡检(?:间隔)?$/iu.test(target) ? "patrolIntervalMin" :
      /^(?:全局|全局默认|默认)巡检(?:间隔)?$/u.test(target) ? "patrol.intervalMin" :
      /^全局(?:Agent)?并发(?:上限)?$/iu.test(target) ? "maxConcurrentAgents" :
      /^本机(?:电脑任务)?并发(?:上限)?$/u.test(target) ? "maxConcurrentHostAgents" : null);
  if (!field || (match[3] && match[3] !== CONFIG_FIELDS[field].unit)) return null;
  const rawValue = match[2]!;
  if (isExtraConfigField(field)) {
    const value = ["true", "开启"].includes(rawValue) ? true :
      ["false", "关闭"].includes(rawValue) ? false :
      ["不限", "清空", "null"].includes(rawValue) ? null :
      /^\d+(?:\.\d+)?$/u.test(rawValue) ? Number(rawValue) : rawValue;
    if (typeof value !== "number" && match[3]) return null;
    return extraValueValid(field, value) && (typeof value !== "number" || value <= Number.MAX_SAFE_INTEGER)
      ? { field, value } : null;
  }
  if (!/^\d+$/u.test(rawValue)) return /^(?:继承(?:全局(?:值)?)?|默认值)$/u.test(rawValue) && field === "patrolIntervalMin" && !match[3] ? { field, value: null } : null;
  const value = Number(match[2]);
  return Number.isSafeInteger(value) ? { field, value } : null;
}

/** null 非分项请求，空数组表示格式有误。仅允许完整、无重复的白名单字段。 */
export function configBatch(text: string): { field: ConfigField; value: ConfigValue }[] | null {
  const prefix = /^(?:请)?分项提议\s*[：:]\s*/u;
  const raw = text.trim();
  if (!prefix.test(raw)) return null;
  const parts = raw.replace(prefix, "").split(/(?:[;；]|\r?\n)/u);
  if (parts.length < 2 || parts.length > 4) return [];
  const changes: { field: ConfigField; value: ConfigValue }[] = [];
  for (const part of parts) {
    const change = requestedConfigChange(part);
    if (!change || changes.some(c => c.field === change.field)) return [];
    changes.push(change);
  }
  return changes;
}

/** 只读追问由本地平台核实。不能由模型代填操作号，也不能在多个最近字段中猜测。 */
export function configFollowUp(text: string): boolean {
  return /^(?:请|帮我)?(?:查询|查看|核对|检查|看看|看一下)?(?:刚才|刚刚|最近|上次|上一次)(?:的|那次|那项|这次)?(?:巡检(?:间隔)?|全局并发)?配置(?:修改|改动|变更|代改|提议)?(?:的)?(?:回执|状态|结果|生效了吗|改好了吗|保存了吗|是否生效|是否保存|能恢复吗|怎么恢复)[。？?！!]*$/u.test(text.trim().replace(/\s+/gu, ""));
}

/** Recognize an explicit refusal without turning it into a configuration proposal. */
export function declinedConfigEdit(text: string): boolean {
  const rest = /^(?:请)?(?:先|暂时)?(?:不要|别|禁止|不得|暂不)\s*(.+)$/u.exec(text.trim());
  return !!rest && !!requestedConfigChange(rest[1]!);
}

/** A field name can narrow a local receipt query, never a write grant. */
export function configReceiptField(raw: string): ConfigField | undefined {
  const request = raw.trim().replace(/\s+/gu, "");
  return ConfigField.options.find(field => {
    const label = CONFIG_FIELDS[field].label.replace(/\s+/gu, "");
    return [field, label].some(key => ["查看", "核对", "查询"].some(verb =>
      request === verb + key + "的最近回执" || request === verb + key + "的最近回执。"));
  });
}

// A suggestion is never an edit request. Only the user may replace the current
// draft, then submit the explicit minutes to the normal grant/approval path.
function durationMinutes(text: string): number | undefined {
  const value = text.replace(/\s+/gu, "").replace(/^每隔?/u, "").replace(/(?:[一1]次)?吧?$/u, "");
  if (/^半个?小时$/u.test(value)) return 30;
  if (value === "小时" && text.trim().startsWith("每")) return 60;
  const match = /^([1-9]\d{0,3}|[一二两三四五六七八九]|[一二三四五六七八九]?十[一二三四五六七八九]?)(分钟|个半小时|个?小时)$/u.exec(value);
  if (!match) return;
  const digits = "零一二三四五六七八九";
  const n = match[1]!.replace("两", "二");
  const [tens, units] = n.split("十");
  const count = /^\d+$/u.test(n) ? Number(n) : units === undefined ? digits.indexOf(n) :
    10 * (tens ? digits.indexOf(tens) : 1) + (units ? digits.indexOf(units) : 0);
  const minutes = match[2] === "分钟" ? count : count * 60 + (match[2] === "个半小时" ? 30 : 0);
  return minutes >= PATROL_MIN_INTERVAL_MIN ? minutes : undefined;
}

function patrolClarification(raw: string) {
  if (requestedConfigChange(raw)) return;
  const text = raw.trim().replace(/[。！!]+$/u, "");
  const single = text.replace(/[，,]\s*(?:其他|其它|其余)(?:助手|Dot|负责人)(?:都)?(?:保持)?不变$/iu, "");
  const cadence = /(?:每隔?\s*(?:个?小时|分钟)|(?:每隔?\s*)?(?:半|[零〇一二两三四五六七八九十百千\d]{1,16})\s*(?:个半小时|个?小时|分钟))(?:\s*[一1]\s*次)?吧?$/u;
  const match = cadence.exec(single);
  const probe = single.replace(cadence, "30分钟");
  const target = changeParts(probe)?.[1]?.replace(/\s+/gu, "");
  if (!target || !/巡检(?:间隔)?$/u.test(target)) return;
  const normalized = requestedConfigChange(probe);
  const current = normalized?.field === "patrolIntervalMin";
  if (!normalized && !/(?:(?:助手|Dot|负责人)的?|的)巡检(?:间隔)?$/iu.test(target)) return;
  const minutes = match && durationMinutes(match[0]);
  const name = current || normalized ? undefined : target.replace(/的?巡检(?:间隔)?$/u, "");
  const hint = minutes ? "按原文换算为 " + minutes + " 分钟。" : "";
  return { name, current, minutes, message: normalized ?
    hint + "请确认巡检间隔的分钟数和作用范围。未生成提议，未更改配置。" :
    "请先确认要调整哪位助手。" + hint + "若指本单负责人，请明确写“本单巡检间隔”和目标值。其他助手请在对应任务中操作。未生成提议，未更改配置。" };
}

export function configTargetClarification(raw: string): string | undefined {
  return patrolClarification(raw)?.message;
}

/** Only suggest a replacement in the already selected owner's isolated conversation. */
export function patrolDraft(raw: string, ownerName: string): string | undefined {
  if (raw.length > 160 || /[\r\n]/u.test(raw) || /不要|禁止|暂不|不许|别|不必|不用|不得|如果|假如|例如|示例|[“”「」"‘’？?]/u.test(raw)) return;
  const parsed = patrolClarification(raw);
  if (!parsed?.minutes || (!parsed.current && (!parsed.name || parsed.name !== ownerName.trim()))) return;
  return "把本单巡检间隔改为 " + parsed.minutes + " 分钟";
}

const id = z.uuid();
export const ConfigChange = z.discriminatedUnion("action", [
  z.strictObject({ action: z.literal("grant"), workOrderId: z.string().min(1).max(256), revision: z.int().positive(), field: ConfigField }),
  z.strictObject({ action: z.literal("revoke"), id }),
  z.strictObject({ action: z.literal("approve"), id, digest: z.string().regex(/^[a-f0-9]{64}$/), passphrase: z.string().min(1).max(4096).optional() }),
  z.strictObject({ action: z.literal("reject"), id }),
  z.strictObject({ action: z.literal("restore"), id }),
  z.strictObject({ action: z.literal("repreview"), id, digest: z.string().regex(/^[a-f0-9]{64}$/) }),
]);
export type ConfigChange = z.infer<typeof ConfigChange>;

export interface ConfigGrant {
  id: string;
  workOrderId: string;
  revision: number;
  dotId: string;
  field: ConfigField;
  /** Unix 毫秒。 */
  expires: number;
}

export interface ConfigOperation extends ConfigGrant {
  digest: string;
  before: ConfigValue;
  after: ConfigValue;
  effectiveBefore: ConfigValue;
  effectiveAfter: ConfigValue;
  status: "pending" | "expired" | "rejected" | "conflict" | "saved";
  /** 已提交且当前配置仍等于写后版本。 */
  verified: boolean;
  /** 与保存回执分离。只有当前进程在实际使用时观察到写后版本才能标为匹配。 */
  runtime?: "waiting" | "matched" | "mismatch";
  restoreOf: string | null;
  /** Only the original owner may prepare a replacement for this unconsumed batch item. */
  canRepreview?: boolean;
}

/** 主控与隔离会话使用同一份核验说明，避免把登记或调度误报为任务已执行。 */
export function configRuntimeMessage({ field, runtime }: Pick<ConfigOperation, "field" | "runtime">): string {
  if (isExtraConfigField(field)) return "已核对保存值，尚未观察后续运行是否采用";
  if (field === "workspace.initTimeoutMin" || field === "workspace.checkTimeoutMin") {
    const subject = field === "workspace.initTimeoutMin" ? "新提议的初始化命令" : "新提议的检查命令";
    if (runtime === "matched") return subject + "已采用新默认超时，不代表命令获批或执行";
    if (runtime === "mismatch") return subject + "采用的默认值不一致，请核对或另行批准恢复";
    return "等待未指定超时的新命令提议采用默认值";
  }
  if (INFO_TASK_CONFIG_FIELDS.some(key => key === field)) {
    const subject = field === "info.maxPages" ? "新建联网搜集任务" : "新建信息搜集任务";
    if (runtime === "matched") return subject + "已采用新限额，尚不能据此判断是否执行";
    if (runtime === "mismatch") return subject + "的限额不一致，请核对或另行批准恢复";
    return "等待" + subject + "采用新限额";
  }
  if (runtime === "matched") return "调度检查已读到新值";
  if (runtime === "mismatch") return "调度检查值不一致，请核对或另行批准恢复";
  return "等待调度检查";
}

export interface ConfigView {
  grants: ConfigGrant[];
  operations: ConfigOperation[];
  compatible: boolean;
}
