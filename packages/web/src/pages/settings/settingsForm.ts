// SPDX-License-Identifier: GPL-3.0-or-later
// 设置表单：字段说明，以及"改了哪些"的计算（PATCH /settings 只带改过的整段）。
import { COMPACTION_SETTING_RANGES, compactionSettingsProblems, type Settings } from "@opendots/contracts";
import { formatNumberText } from "../../components/numberText.ts";

export type FieldKind = "int" | "number" | "nullableNumber" | "string" | "nullableString" | "windowsSandbox";

export interface SettingField {
  /** 路径：顶层段名，或者"段名.字段名"。 */
  path: string;
  label: string;
  hint?: string;
  kind: FieldKind;
  min?: number;
  max?: number;
  step?: number;
  /**
   * 框后的单位（次、分钟……）。不给时从 label 末尾的“（分钟）”这类括号里取，见 fieldDisplay。
   * 个数不写“个”：它排在框外像一个 ↑ 箭头（样稿第二轮去掉了）。
   */
  unit?: string;
}

export interface SettingGroup {
  title: string;
  hint?: string;
  fields: SettingField[];
}

/**
 * 花费上限（美元）的下限：设置结构要求大于 0（contracts 的 positive），填 0 服务端会拒绝。
 * 网页在保存前就提示，和输入框的步长一致（审查 journey-1）。要"不设"请留空。
 */
const COST_MIN_USD = 0.01;

export const SETTING_GROUPS: SettingGroup[] = [
  {
    title: "并发",
    fields: [
      { path: "maxConcurrentAgents", label: "同时运行的 Agent 上限", kind: "int", min: 1 },
      { path: "maxConcurrentAgentsPerProject", label: "单项目同时运行的 Agent 上限", kind: "nullableNumber", min: 1, step: 1,
        hint: "同一项目的工作区共享名额。留空沿用全局上限，调低不打断正在运行的任务。" },
      { path: "maxConcurrentHostAgents", label: "同时运行的电脑任务上限", hint: "电脑任务也计入 Agent 总并发上限；默认 1", kind: "int", min: 1 },
    ],
  },
  {
    title: "失控保护",
    hint: "每批：从一批投递送进 Dot 开始计数，下一批送进去时清零。触发后 Dot 暂停并通知你。每个 Dot 的日花费上限在“预算”里。",
    fields: [
      { path: "runaway.toolCallsPerBatch", label: "每批工具调用次数", kind: "int", min: 1, unit: "次" },
      { path: "runaway.modelRequestsPerBatch", label: "每批模型请求次数", kind: "int", min: 1, unit: "次" },
    ],
  },
  {
    title: "看门狗",
    hint: "时间单位是分钟（检查间隔是秒）。",
    fields: [
      { path: "watchdog.intervalSec", label: "检查间隔（秒）", kind: "int", min: 1 },
      { path: "watchdog.runningSilentMin", label: "运行中没有动静", kind: "number", min: 0.1, step: 0.5, unit: "分钟" },
      { path: "watchdog.stoppingTimeoutMin", label: "停止超时", kind: "number", min: 0.1, step: 0.5, unit: "分钟" },
      { path: "watchdog.approvalRemindMin", label: "审批等待提醒", kind: "number", min: 0.1, step: 0.5, unit: "分钟" },
      { path: "watchdog.approvalRepeatMin", label: "审批重复提醒间隔", kind: "number", min: 0.1, step: 0.5, unit: "分钟" },
      { path: "watchdog.blockingQuestionMin", label: "阻塞式提问提醒", kind: "number", min: 0.1, step: 0.5, unit: "分钟" },
      { path: "watchdog.asyncQuestionMin", label: "异步提问提醒", kind: "number", min: 0.1, step: 0.5, unit: "分钟" },
      { path: "watchdog.drainCommandsMin", label: "中断后等命令结束", kind: "number", min: 0.1, step: 0.5, unit: "分钟" },
      { path: "watchdog.finishingStuckMin", label: "收尾卡住", kind: "number", min: 0.1, step: 0.5, unit: "分钟" },
      { path: "watchdog.idleCloseMin", label: "空闲多久关闭进程", kind: "number", min: 0.1, step: 0.5, unit: "分钟" },
    ],
  },
  {
    title: "工作区和检查",
    fields: [
      { path: "workspace.initTimeoutMin", label: "初始化超时（分钟）", kind: "number", min: 0.1, step: 0.5 },
      { path: "workspace.checkTimeoutMin", label: "项目检查超时（分钟）", kind: "number", min: 0.1, step: 0.5 },
      { path: "workspace.maxNewFileMB", label: "检查点提交的新文件上限（MB）", kind: "number", min: 0.1, step: 1 },
    ],
  },
  {
    title: "执行器",
    fields: [
      { path: "executor.maxAttempts", label: "动作最多尝试次数", kind: "int", min: 1, unit: "次" },
      { path: "executor.steerMergeWindowMs", label: "插话合并窗口（毫秒）", kind: "int", min: 0 },
    ],
  },
  // Codex 的几项（程序、CODEX_HOME、默认模型、Windows 沙箱）在"外部智能体"的 Codex 卡片里（里程碑 4，m4-spec 11.2）。
];

/**
 * 设置 → 预算（m5-spec 6.4～6.6、11.2）：每个 Dot 的日上限沿用 runaway.dailyCostUsd（不搬家，只是放进这一节），其余是 budget.*。
 * 全都可以不设（留空）；数值最小 0.01。自动恢复、打断有计量的 Agent 两个开关在 BudgetSettings 里单独画。
 */
export const BUDGET_KEYS: readonly (keyof Settings)[] = ["runaway", "budget"];

export const BUDGET_GROUPS: SettingGroup[] = [
  {
    title: "每个 Dot 的上限",
    hint: "每个 Dot 默认的上限。你可以在设置 → Dot 里给单个 Dot 改成跟这里、不设或别的金额，Dot 自己改不了。计入它自己、它的信息搜集和它派出的有计量的 Agent。",
    fields: [
      { path: "runaway.dailyCostUsd", label: "每个 Dot 每天（美元）", hint: "为空表示不设", kind: "nullableNumber", min: COST_MIN_USD, step: COST_MIN_USD },
      { path: "budget.dotMonthlyUsd", label: "每个 Dot 每月（美元）", hint: "为空表示不设", kind: "nullableNumber", min: COST_MIN_USD, step: COST_MIN_USD },
    ],
  },
  {
    title: "平台总的上限",
    hint: "所有 Dot，加上你直接派出、不属于任何 Dot 的 Agent。到了时所有有计量的 Dot 和 Agent 都停下。",
    fields: [
      { path: "budget.totalDailyUsd", label: "平台总的每天（美元）", hint: "为空表示不设", kind: "nullableNumber", min: COST_MIN_USD, step: COST_MIN_USD },
      { path: "budget.totalMonthlyUsd", label: "平台总的每月（美元）", hint: "为空表示不设", kind: "nullableNumber", min: COST_MIN_USD, step: COST_MIN_USD },
    ],
  },
  {
    title: "提醒",
    fields: [{ path: "budget.warnPercent", label: "到上限的百分之几时提醒", hint: "每个周期每种上限提醒一次", kind: "int", min: 1, max: 100, unit: "%" }],
  },
];

type Json = Record<string, unknown>;

/** label 末尾括号里认作单位的词；“美元”画成框前的“$”。别的括号（“占窗口的比例”这类）留在名字里。 */
const LABEL_UNITS = new Set(["分钟", "秒", "毫秒", "小时", "token", "字", "字节", "行", "层", "条", "MB"]);

/**
 * 设置行上怎么显示一个字段：名字（去掉末尾的单位括号）、框前的符号、框后的单位。
 * label 本身不变：保存前的问题说明和读屏念的名字都用完整的 label。
 */
export function fieldDisplay(f: SettingField): { title: string; unit: string | null; prefix: string | null } {
  const m = /^(.*\S)（([^（）]+)）$/.exec(f.label);
  if (m && m[1] && m[2]) {
    if (m[2] === "美元") return { title: m[1], unit: null, prefix: "$" };
    if (LABEL_UNITS.has(m[2])) return { title: m[1], unit: f.unit ?? m[2], prefix: null };
  }
  return { title: f.label, unit: f.unit ?? null, prefix: null };
}

function isPlainObject(x: unknown): x is Json {
  return typeof x === "object" && x !== null && !Array.isArray(x);
}

/** 两份设置里不一样的字段的路径（对象逐层比，数组和别的值整个比）。用来数“有几项改动”。 */
export function changedPaths(a: unknown, b: unknown, base = ""): string[] {
  if (isPlainObject(a) && isPlainObject(b)) {
    const keys = new Set([...Object.keys(a), ...Object.keys(b)]);
    return [...keys].flatMap((k) => changedPaths(a[k], b[k], base ? `${base}.${k}` : k));
  }
  return JSON.stringify(a) === JSON.stringify(b) ? [] : [base];
}

function showValue(v: unknown, d: ReturnType<typeof fieldDisplay>): string {
  if (v === null || v === undefined || (typeof v === "number" && Number.isNaN(v))) return "不设";
  if (typeof v === "number") return `${d.prefix ?? ""}${formatNumberText(v, d.prefix === "$" ? 2 : undefined)}${d.unit ? ` ${d.unit}` : ""}`;
  if (typeof v === "string") return v.trim() ? `“${v}”` : "空";
  return String(v);
}

/** 只改了一个已知字段时，保存条上写清楚改了什么（“同时运行的 Agent 上限 4 → 6”）；别的情况返回 null。 */
export function describeChange(paths: readonly string[], original: Settings, edited: Settings, groups: readonly SettingGroup[]): string | null {
  if (paths.length !== 1) return null;
  const f = groups.flatMap((g) => g.fields).find((x) => x.path === paths[0]);
  if (!f) return null;
  const d = fieldDisplay(f);
  return `${d.title} ${showValue(getPath(original, f.path), d)} → ${showValue(getPath(edited, f.path), d)}`;
}

export function getPath(obj: unknown, path: string): unknown {
  let cur: unknown = obj;
  for (const k of path.split(".")) {
    if (typeof cur !== "object" || cur === null) return undefined;
    cur = (cur as Json)[k];
  }
  return cur;
}

/** 不可变地设置一个路径上的值。 */
export function setPath<T>(obj: T, path: string, value: unknown): T {
  const [head, ...rest] = path.split(".");
  if (head === undefined) return obj;
  const base = (typeof obj === "object" && obj !== null ? obj : {}) as Json;
  const next = rest.length ? setPath(base[head], rest.join("."), value) : value;
  return { ...base, [head]: next } as T;
}

/** 字段的值能不能保存；返回问题说明，没问题返回 null。 */
export function fieldProblem(f: SettingField, v: unknown): string | null {
  if (f.path === "maxConcurrentAgentsPerProject" && v === undefined) return null;
  if (f.kind === "nullableNumber" && v === null) return null;
  if (f.kind === "int" || f.kind === "number" || f.kind === "nullableNumber") {
    if (typeof v !== "number" || Number.isNaN(v)) return `${f.label}：请填一个数`;
    if ((f.kind === "int" || f.path === "maxConcurrentAgentsPerProject") && !Number.isSafeInteger(v)) return `${f.label}：请填整数`;
    if (f.min !== undefined && v < f.min) return `${f.label}：不能小于 ${f.min}`;
    if (f.max !== undefined && v > f.max) return `${f.label}：不能大于 ${f.max}`;
  }
  return null;
}

export function settingsProblems(s: Settings, groups: readonly SettingGroup[] = SETTING_GROUPS): string[] {
  const out: string[] = [];
  for (const g of groups) for (const f of g.fields) {
    const p = fieldProblem(f, getPath(s, f.path));
    if (p) out.push(p);
  }
  return out;
}

/** 改过的顶层段整段带上（服务端不管是浅合并还是深合并，结果都一样）。 */
export function settingsPatch(original: Settings, edited: Settings): Partial<Settings> {
  const patch: Json = {};
  for (const key of Object.keys(edited) as (keyof Settings)[]) {
    if (JSON.stringify(original[key]) !== JSON.stringify(edited[key])) patch[key] = edited[key];
  }
  return patch as Partial<Settings>;
}

/**
 * 只带这一页管的顶层段：各分区分开保存，别的分区在别处刚改过时，不会被这一页手上的旧值覆盖。
 */
export function pickPatch(original: Settings, edited: Settings, keys: readonly (keyof Settings)[]): Partial<Settings> {
  const all = settingsPatch(original, edited) as Json;
  const out: Json = {};
  for (const k of keys) if (k in all) out[k] = all[k];
  return out as Partial<Settings>;
}

/** "常规"分区管的顶层段。 */
export const GENERAL_KEYS: readonly (keyof Settings)[] = [
  "maxConcurrentAgents",
  "maxConcurrentAgentsPerProject",
  "maxConcurrentHostAgents",
  "runaway",
  "watchdog",
  "workspace",
  "executor",
  "defaultOrchestrationGuide",
  "defaultChiefOrchestrationGuide",
];

// ---------- 里程碑 2：巡检（m2-spec 5.2–5.4、3.3、3.5）和信息搜集的上限（4.6） ----------

/** 巡检间隔的下限（contracts 的 PATROL_MIN_INTERVAL_MIN，m2-spec 5.2）。 */
const PATROL_MIN = 5;
/** 回复链层数、待处理建议数的取值范围（contracts 的 MAIL_MAX_DEPTH_RANGE、PENDING_PROPOSALS_MAX_RANGE，D-181）。 */
const MAIL_MAX_DEPTH = { min: 1, max: 50 } as const;
const PENDING_PROPOSALS_MAX = { min: 1, max: 20 } as const;

export const PATROL_KEYS: readonly (keyof Settings)[] = ["patrol", "rules", "dots"];

export const PATROL_GROUPS: SettingGroup[] = [
  {
    title: "模型巡检",
    hint: "有 Agent 在跑时，每隔一段时间让专业 Dot 看一眼进展；总 Dot 不巡检。Dot 可以单独设自己的间隔（在 Dot 的设置里）。",
    fields: [
      { path: "patrol.intervalMin", label: "默认间隔（分钟）", hint: `最小 ${PATROL_MIN} 分钟，要比模型的缓存有效期至少短 5 分钟`, kind: "number", min: PATROL_MIN, step: 1 },
      { path: "patrol.stallPatrols", label: "停滞判定次数", hint: "连续这么多次巡检没有实质进展，就算停滞", kind: "int", min: 1, unit: "次" },
    ],
  },
  {
    title: "规则检查",
    hint: "按事件实时检查，触发时提醒 Dot。",
    fields: [
      { path: "rules.repeatedErrorCount", label: "同一个错误连续出现", kind: "int", min: 1, unit: "次" },
      { path: "rules.commandLoopCount", label: "同一条命令连续重复", kind: "int", min: 1, unit: "次" },
      { path: "rules.failedTurnsCount", label: "连续失败的轮次", kind: "int", min: 1, unit: "轮" },
      { path: "rules.stepAgentsWarn", label: "一步计划派的 Agent 超过", kind: "int", min: 1 },
      { path: "rules.unacceptedHours", label: "任务单多久没被接受（小时）", kind: "number", min: 0.1, step: 0.5 },
    ],
  },
  {
    title: "Dot 之间的限频和总闸",
    hint: "防止 Dot 之间来回唤醒停不下来。超过时消息先存着，并通知你。",
    fields: [
      { path: "dots.mailPerPairPerHour", label: "每对 Dot 每个方向每小时的消息", kind: "int", min: 1, unit: "封" },
      { path: "dots.dotWakesPerHour", label: "总闸：每个 Dot 每小时被其他 Dot 唤醒", kind: "int", min: 1, unit: "次" },
      { path: "dots.workOrdersPerHour", label: "总 Dot 每小时下单", kind: "int", min: 1, unit: "张" },
      {
        path: "dots.mailMaxDepth",
        label: "Dot 之间的回复链最多（层）",
        hint: "回复一封消息算一层，再往下回就被拒，Dot 得先问你",
        kind: "int",
        min: MAIL_MAX_DEPTH.min,
        max: MAIL_MAX_DEPTH.max,
      },
      {
        path: "dots.pendingProposalsMax",
        label: "总 Dot 待处理的建新 Dot 建议最多（条）",
        hint: "你还没处理的建议到这么多条时，总 Dot 不能再提",
        kind: "int",
        min: PENDING_PROPOSALS_MAX.min,
        max: PENDING_PROPOSALS_MAX.max,
      },
    ],
  },
  {
    title: "状态板和转交",
    fields: [
      { path: "dots.boardMaxChars", label: "状态板最多（字）", kind: "int", min: 1 },
      { path: "dots.forwardedReportMaxChars", label: "每份转交的报告最多（字）", kind: "int", min: 1 },
      { path: "dots.forwardedReportsMax", label: "每次更新最多附几份报告", kind: "int", min: 1, unit: "份" },
    ],
  },
];

export const INFO_LIMIT_GROUPS: SettingGroup[] = [
  {
    title: "并发和排队",
    hint: "信息搜集单独计数，不占 Codex 的名额。",
    fields: [
      { path: "info.maxConcurrent", label: "同时进行的任务", kind: "int", min: 1 },
      { path: "info.maxQueuedPerDot", label: "每个 Dot 最多排着的任务", kind: "int", min: 1 },
    ],
  },
  {
    title: "每个任务的上限",
    hint: "到上限后只能交回已有的结论。",
    fields: [
      { path: "info.maxModelRequests", label: "模型请求", kind: "int", min: 1, unit: "次" },
      { path: "info.maxToolCalls", label: "工具调用（交回结果不算）", kind: "int", min: 1, unit: "次" },
      { path: "info.maxPages", label: "抓取的网页", kind: "int", min: 0, unit: "页" },
      { path: "info.maxCharsRead", label: "读入的字数", kind: "int", min: 1, unit: "字" },
      { path: "info.maxInputTokens", label: "累计输入 token", kind: "int", min: 1, unit: "token" },
      { path: "info.maxCostUsd", label: "花费（美元）", hint: "为空表示不设；花费也计入发起它的 Dot 的日花费", kind: "nullableNumber", min: COST_MIN_USD, step: COST_MIN_USD },
      { path: "info.timeoutMin", label: "超时（分钟）", kind: "number", min: 0.1, step: 1 },
    ],
  },
  {
    title: "大小",
    fields: [
      { path: "info.resultMaxChars", label: "投给 Dot 的结果最多（字）", kind: "int", min: 1 },
      { path: "info.fetchMaxBytes", label: "单个网页最多（字节）", kind: "int", min: 1 },
      { path: "info.webQuestionMaxChars", label: "联网问题最多（字）", kind: "int", min: 1 },
    ],
  },
];

/**
 * 默认巡检间隔改了之后，哪些没设自己间隔的专业 Dot 会和模型的缓存有效期不合（服务端会拒绝这次保存）。
 * check 是 lib/patrol.ts 的 patrolIntervalProblem。和 core 的 settings.update 一样：总 Dot 不巡检，不核对；
 * 给了 savedIntervalMin（服务端现在的默认间隔）而且没改时不核对，只改别的巡检设置不会因为老 Dot 的模型被拦下。
 */
export function patrolDefaultConflicts(
  intervalMin: number,
  dots: readonly { name: string; role?: string; patrolIntervalMin?: number | null; model: { provider: string } | null }[],
  check: (interval: number, model: { provider: string }) => string | null,
  savedIntervalMin?: number,
): string[] {
  if (savedIntervalMin !== undefined && intervalMin === savedIntervalMin) return [];
  const out: string[] = [];
  for (const d of dots) {
    // 外部大脑的 Dot 没有 API 模型（m5-spec 2.1），不按模型的缓存有效期核对。
    if (d.role === "chief" || (d.patrolIntervalMin ?? null) !== null || d.model === null) continue;
    const p = check(intervalMin, d.model);
    if (p) out.push(`${d.name}：${p}`);
  }
  return out;
}

// ---------- 里程碑 3：记忆和压缩（m3-spec 8.6、7.1、9.2） ----------

/** "记忆和压缩"分区管的顶层段：usage 从"常规"挪到这里（键名不变，标签改成"压缩触发点"、"硬上限"）。 */
export const MEMORY_KEYS: readonly (keyof Settings)[] = ["usage", "compaction", "memory"];

/** 设置结构的上限（contracts 的 settings.ts：entryMaxChars、profileMaxChars 最多 20000）。 */
const MEMORY_TEXT_MAX = 20_000;

/**
 * 这一页字段的上下限照 contracts 的 COMPACTION_SETTING_RANGES（和服务端 settings.update 的核对同一份，审查 api-1）。
 */
function range(path: string): { min: number; max: number } {
  const r = COMPACTION_SETTING_RANGES.find((x) => x.path === path);
  if (!r) throw new Error(`没有 ${path} 的范围`);
  return { min: r.min, max: r.max };
}

export const MEMORY_GROUPS: SettingGroup[] = [
  {
    title: "压缩触发点",
    hint:
      "上下文到 min(绝对值, 窗口 × 比例) 时，先让 Dot 存一次记忆，再写摘要、换成新会话（自动压缩）。模型没有窗口信息时就按绝对值。" +
      "请求前估算超过 窗口 × 硬上限 时走紧急压缩（不存记忆，直接写摘要）。默认 15 万、0.8、0.95。",
    fields: [
      { path: "usage.warnAbsoluteTokens", label: "压缩触发点的绝对值（token）", hint: "默认 150,000", kind: "int", ...range("usage.warnAbsoluteTokens") },
      { path: "usage.warnFraction", label: "压缩触发点（占窗口的比例）", hint: "默认 0.8，即八成", kind: "number", ...range("usage.warnFraction"), step: 0.01 },
      { path: "usage.hardFraction", label: "硬上限（占窗口的比例）", hint: "默认 0.95，要大于压缩触发点；超过就紧急压缩", kind: "number", ...range("usage.hardFraction"), step: 0.01 },
    ],
  },
  {
    title: "压缩",
    hint: "改了不影响正在用的会话，下次压缩时生效。",
    fields: [
      { path: "compaction.keepRecentTokens", label: "保留的原文（token）", hint: "新会话里保留最近这么多原文，默认 20,000；0 表示全部换成摘要", kind: "int", ...range("compaction.keepRecentTokens") },
      { path: "compaction.reserveTokens", label: "给摘要回复留的空间（token）", hint: "默认 16,384", kind: "int", ...range("compaction.reserveTokens") },
      { path: "compaction.summaryMaxChars", label: "摘要最多（字）", hint: "默认 30,000", kind: "int", ...range("compaction.summaryMaxChars") },
      { path: "compaction.userMessagesMaxChars", label: "带进新会话的用户原话最多（字）", hint: "默认 6,000；0 表示不带", kind: "int", ...range("compaction.userMessagesMaxChars") },
      { path: "compaction.flushMaxModelRequests", label: "存记忆那一轮最多模型请求", hint: "默认 8", kind: "int", ...range("compaction.flushMaxModelRequests"), unit: "次" },
      { path: "compaction.flushMaxToolCalls", label: "存记忆那一轮最多工具调用", hint: "默认 20", kind: "int", ...range("compaction.flushMaxToolCalls"), unit: "次" },
      { path: "compaction.autoFailuresMax", label: "自动压缩连续失败几次后不再自动重试", hint: "默认 3；之后只等你点“现在压缩”，或者到硬上限走紧急压缩", kind: "int", ...range("compaction.autoFailuresMax"), unit: "次" },
      { path: "compaction.maxPerHour", label: "每个 Dot 每小时最多压缩几次", hint: "默认 6；自动和紧急的加起来算，手动的不算。到了以后不再自动压缩", kind: "int", ...range("compaction.maxPerHour"), unit: "次" },
    ],
  },
  {
    title: "记忆",
    hint: "索引是每个 Dot 系统提示词里的那份目录（标题和描述）。条数、字数上限对之后的写入立即生效，已有的超长记忆不动，下次改时要改短。",
    fields: [
      { path: "memory.indexMaxLines", label: "索引最多（行）", hint: "默认 200", kind: "int", ...range("memory.indexMaxLines") },
      { path: "memory.indexMaxBytes", label: "索引最多（字节）", hint: "默认 25,600", kind: "int", ...range("memory.indexMaxBytes") },
      { path: "memory.entryMaxChars", label: "每条记忆的字数上限", hint: `默认 8,000，最多 ${formatNumberText(MEMORY_TEXT_MAX)}`, kind: "int", ...range("memory.entryMaxChars"), unit: "字" },
      { path: "memory.maxEntriesPerDot", label: "每个 Dot 最多几条记忆", hint: "默认 500", kind: "int", ...range("memory.maxEntriesPerDot"), unit: "条" },
      { path: "memory.profileMaxChars", label: "用户档案的字数上限", hint: `默认 4,000，最多 ${formatNumberText(MEMORY_TEXT_MAX)}`, kind: "int", ...range("memory.profileMaxChars"), unit: "字" },
    ],
  },
];

/**
 * "记忆和压缩"一页能不能保存（审查 api-1）：各字段的范围（settingsProblems），加上 contracts 的 compactionSettingsProblems
 * （硬上限大于压缩触发点）里字段本身没报过的。和服务端一样，original（已经存着的设置）里就有的问题不算：
 * 旧版本存下的值不挡这一页别的修改。
 */
export function memorySettingsProblems(s: Settings, original?: Settings | null): string[] {
  const out: string[] = [];
  const flagged = new Set<string>();
  for (const g of MEMORY_GROUPS) for (const f of g.fields) {
    const p = fieldProblem(f, getPath(s, f.path));
    if (!p) continue;
    if (original && fieldProblem(f, getPath(original, f.path)) === p) continue;
    out.push(p);
    flagged.add(f.path);
  }
  const already = new Set(original ? compactionSettingsProblems(original).map((p) => p.message) : []);
  for (const p of compactionSettingsProblems(s)) if (!flagged.has(p.path) && !already.has(p.message)) out.push(p.message);
  return out;
}
