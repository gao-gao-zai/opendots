// SPDX-License-Identifier: GPL-3.0-or-later
import { z } from "zod";

/** 新建信息搜集任务时固定的限额。修改全局值不影响已登记的任务。 */
export const INFO_TASK_CONFIG_FIELDS = [
  "info.maxModelRequests", "info.maxToolCalls", "info.maxPages", "info.maxCharsRead",
  "info.maxInputTokens", "info.resultMaxChars",
] as const;

export const ConfigField = z.enum([
  "patrolIntervalMin", "patrol.intervalMin", "maxConcurrentAgents", "maxConcurrentHostAgents",
  "info.maxConcurrent", "info.maxQueuedPerDot", ...INFO_TASK_CONFIG_FIELDS,
  "workspace.initTimeoutMin", "workspace.checkTimeoutMin",
]);
export type ConfigField = z.infer<typeof ConfigField>;

const newTask = "只影响之后新建的信息搜集任务。调高可能增加费用。";

/** 这些标识是固定选项。带点的标识也不能作为任意配置路径使用。 */
export const CONFIG_FIELDS = {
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
} satisfies Record<ConfigField, { label: string; unit: string; impact: string }>;

function changeParts(raw: string) {
  const text = raw.trim().replace(/[。！!]+$/u, "").replace(/^(?:请|麻烦)?(?:帮我|帮忙|给我|替我)?(?:把|将)?\s*/u, "");
  return /^(.{1,80}?)\s*(?:改为|改成|修改为|设为|设成|设置为|设置成|调为|调到|调成|调整为|调整到|恢复为?)\s*(继承(?:全局(?:值)?)?|默认值|\d{1,16})\s*(分钟|次|个|页|字|token)?$/u.exec(text);
}

/** 只识别完整的单字段变更要求。匹配不会授予字段权限，服务端仍须检查本轮授权。 */
export function requestedConfigChange(raw: string): { field: ConfigField; value: number | null } | null {
  const match = changeParts(raw);
  if (!match) return null;
  const target = match[1]!.replace(/\s+/gu, "");
  const field = ConfigField.options.find(k => k === target || CONFIG_FIELDS[k].label.replace(/\s+/gu, "") === target) ??
    (/^(?:(?:当前|这个|本单|本单的|负责本单的)(?:专业)?(?:Dot|助手|负责人)?的?)?巡检(?:间隔)?$/iu.test(target) ? "patrolIntervalMin" :
      /^(?:全局|全局默认|默认)巡检(?:间隔)?$/u.test(target) ? "patrol.intervalMin" :
      /^全局(?:Agent)?并发(?:上限)?$/iu.test(target) ? "maxConcurrentAgents" :
      /^本机(?:电脑任务)?并发(?:上限)?$/u.test(target) ? "maxConcurrentHostAgents" : null);
  if (!field || (match[3] && match[3] !== CONFIG_FIELDS[field].unit)) return null;
  if (!/^\d+$/u.test(match[2]!)) return field === "patrolIntervalMin" && !match[3] ? { field, value: null } : null;
  const value = Number(match[2]);
  return Number.isSafeInteger(value) ? { field, value } : null;
}

/** null 非分项请求，空数组表示格式有误。仅允许完整、无重复的白名单字段。 */
export function configBatch(text: string): { field: ConfigField; value: number | null }[] | null {
  const prefix = /^(?:请)?分项提议\s*[：:]\s*/u;
  const raw = text.trim();
  if (!prefix.test(raw)) return null;
  const parts = raw.replace(prefix, "").split(/(?:[;；]|\r?\n)/u);
  if (parts.length < 2 || parts.length > 4) return [];
  const changes: { field: ConfigField; value: number | null }[] = [];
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

/** A negated edit belongs in the config conversation, never in proposal extraction. */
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

/** 不按名字猜选助手，也不向当前任务透露其他项目中存在多少个同名对象。 */
export function configTargetClarification(raw: string): string | undefined {
  // 用占位值核对巡检对象。周期表达只用于澄清，不能替代原文授权配置提议。
  const cadence = /(?:每隔?\s*(?:个?小时|分钟)|(?:每隔?\s*)?(?:半|[零〇一二两三四五六七八九十百千\d]{1,16})\s*(?:个半小时|个?小时|分钟))(?:\s*[一1]\s*次)?吧?[。！!]*$/u;
  const probe = raw.trim().replace(cadence, "30分钟");
  const target = changeParts(probe)?.[1]?.replace(/\s+/gu, "");
  if (!target || !/巡检(?:间隔)?$/u.test(target) || requestedConfigChange(raw)) return;
  if (requestedConfigChange(probe))
    return "请直接写巡检间隔的分钟数，例如“30 分钟”。未生成提议，未更改配置。";
  if (/(?:(?:助手|Dot|负责人)的?|的)巡检(?:间隔)?$/iu.test(target))
    return "请先确认要调整哪位助手。若指本单负责人，请明确写“本单巡检间隔”和目标值。其他助手请在对应任务中操作。未生成提议，未更改配置。";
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
  before: number | null;
  after: number | null;
  effectiveBefore: number;
  effectiveAfter: number;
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
