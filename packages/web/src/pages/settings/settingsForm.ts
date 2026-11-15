// SPDX-License-Identifier: GPL-3.0-or-later
// 设置表单：字段说明，以及"改了哪些"的计算（PATCH /settings 只带改过的整段）。
import type { Settings } from "@opendots/contracts";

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
}

export interface SettingGroup {
  title: string;
  hint?: string;
  fields: SettingField[];
}

export const SETTING_GROUPS: SettingGroup[] = [
  {
    title: "并发",
    fields: [{ path: "maxConcurrentAgents", label: "同时运行的 Agent 上限", kind: "int", min: 1 }],
  },
  {
    title: "失控保护",
    hint: "每批：从一批投递送进 Dot 开始计数，下一批送进去时清零。触发后 Dot 暂停并通知你。",
    fields: [
      { path: "runaway.toolCallsPerBatch", label: "每批工具调用次数", kind: "int", min: 1 },
      { path: "runaway.modelRequestsPerBatch", label: "每批模型请求次数", kind: "int", min: 1 },
      { path: "runaway.dailyCostUsd", label: "每个 Dot 的日花费上限（美元）", hint: "为空表示不设", kind: "nullableNumber", min: 0, step: 0.01 },
    ],
  },
  {
    title: "用量提醒",
    hint: "取绝对上限和实际上限的比例中较小的那个作为提醒点；到实际上限的停止比例时，Dot 进入\"上下文已满\"。",
    fields: [
      { path: "usage.warnAbsoluteTokens", label: "提醒的绝对上限（token）", kind: "int", min: 1 },
      { path: "usage.warnFraction", label: "提醒比例", hint: "0.8 即八成", kind: "number", min: 0, max: 1, step: 0.01 },
      { path: "usage.hardFraction", label: "停止比例", hint: "0.95 即九成五", kind: "number", min: 0, max: 1, step: 0.01 },
    ],
  },
  {
    title: "看门狗",
    hint: "时间单位是分钟（检查间隔是秒）。",
    fields: [
      { path: "watchdog.intervalSec", label: "检查间隔（秒）", kind: "int", min: 1 },
      { path: "watchdog.runningSilentMin", label: "运行中没有动静", kind: "number", min: 0.1, step: 0.5 },
      { path: "watchdog.stoppingTimeoutMin", label: "停止超时", kind: "number", min: 0.1, step: 0.5 },
      { path: "watchdog.approvalRemindMin", label: "审批等待提醒", kind: "number", min: 0.1, step: 0.5 },
      { path: "watchdog.approvalRepeatMin", label: "审批重复提醒间隔", kind: "number", min: 0.1, step: 0.5 },
      { path: "watchdog.blockingQuestionMin", label: "阻塞式提问提醒", kind: "number", min: 0.1, step: 0.5 },
      { path: "watchdog.asyncQuestionMin", label: "异步提问提醒", kind: "number", min: 0.1, step: 0.5 },
      { path: "watchdog.drainCommandsMin", label: "中断后等命令结束", kind: "number", min: 0.1, step: 0.5 },
      { path: "watchdog.finishingStuckMin", label: "收尾卡住", kind: "number", min: 0.1, step: 0.5 },
      { path: "watchdog.idleCloseMin", label: "空闲多久关闭进程", kind: "number", min: 0.1, step: 0.5 },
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
      { path: "executor.maxAttempts", label: "动作最多尝试次数", kind: "int", min: 1 },
      { path: "executor.steerMergeWindowMs", label: "插话合并窗口（毫秒）", kind: "int", min: 0 },
    ],
  },
  {
    title: "Codex",
    fields: [
      { path: "codex.binary", label: "codex 可执行文件", hint: "为空在 PATH 里找", kind: "nullableString" },
      { path: "codex.codexHome", label: "CODEX_HOME", hint: "为空用 ~/.codex", kind: "nullableString" },
      { path: "codex.defaultModel", label: "默认模型", hint: "为空用 Codex 自己的默认值", kind: "nullableString" },
      { path: "codex.windowsSandbox", label: "Windows 沙箱", hint: "只在 Windows 上有用", kind: "windowsSandbox" },
    ],
  },
];

type Json = Record<string, unknown>;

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
  if (f.kind === "nullableNumber" && v === null) return null;
  if (f.kind === "int" || f.kind === "number" || f.kind === "nullableNumber") {
    if (typeof v !== "number" || Number.isNaN(v)) return `${f.label}：请填一个数`;
    if (f.kind === "int" && !Number.isInteger(v)) return `${f.label}：请填整数`;
    if (f.min !== undefined && v < f.min) return `${f.label}：不能小于 ${f.min}`;
    if (f.max !== undefined && v > f.max) return `${f.label}：不能大于 ${f.max}`;
  }
  return null;
}

export function settingsProblems(s: Settings): string[] {
  const out: string[] = [];
  for (const g of SETTING_GROUPS) for (const f of g.fields) {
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
