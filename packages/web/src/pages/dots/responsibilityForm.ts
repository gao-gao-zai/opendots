// SPDX-License-Identifier: GPL-3.0-or-later
import { Responsibility } from "@opendots/contracts";
import type { DotFormState } from "./dotForm.ts";

export const blankProfile: Responsibility = {
  version: 0, template: "custom", examples: "", exclusions: "", defaultDuty: "", defaultProjects: [], defaultMachines: [],
};

export const templates = [
  { value: "custom", label: "自定义", charter: "", examples: "", exclusions: "" },
  { value: "development", label: "开发助手", charter: "维护获授权项目的代码，交付修改说明和验证结果。", examples: "调查构建失败，修复缺陷，补充测试", exclusions: "未经批准不合并、不发布" },
  { value: "computer", label: "电脑助手", charter: "在明确允许的设备上只读检查系统状态，汇报实际结果。", examples: "查询磁盘占用，核对系统版本", exclusions: "不删除文件，不修改系统配置，不联网" },
  { value: "research", label: "资料整理", charter: "根据提供的材料提炼重点，标出来源和不确定性。", examples: "整理会议纪要，对照两版文案", exclusions: "不读取未提供的文件，不外发" },
  { value: "writing", label: "社群文稿", charter: "根据允许公开的摘要起草社群文稿，交由用户审阅。", examples: "准备公告草稿，拟定常见问题", exclusions: "不发布，不附带内部路径或身份信息" },
  { value: "dedicated", label: "专属项目", charter: "持续跟进指定项目，维护其约定和验证记录。", examples: "跟踪版本进度，核对回归结果", exclusions: "不接其他项目，不跨项目转交资料" },
] as const;

export function templateFields(t: Responsibility["template"], form: DotFormState) {
  const v = templates.find((entry) => entry.value === t)!;
  const autoName = !form.name || templates.some((x) => x.label === form.name);
  return {
    name: autoName ? (t === "custom" ? "" : v.label) : form.name,
    charter: v.charter,
    responsibility: { ...form.responsibility, template: t, examples: v.examples, exclusions: v.exclusions },
  };
}

export function profileFor(form: DotFormState) {
  const r = form.responsibility;
  return {
    ...r, defaultDuty: r.defaultDuty.trim(),
    defaultProjects: r.defaultProjects.filter((id) => form.projectIds.includes(id)),
    defaultMachines: r.defaultMachines.filter((id) => form.allowHostAgents && (id === null || form.hostMachineIds.includes(id))),
  };
}

// 仅显式保存文字，恢复时逐项取值。权限、绑定、预算、模型与密钥一律不进草稿。
export function draftOf(form: DotFormState) {
  const { template, examples, exclusions } = form.responsibility;
  return JSON.stringify({ name: form.name, charter: form.charter, template, examples, exclusions });
}

export function readDraft(raw: string) {
  const obj = JSON.parse(raw);
  if (typeof obj?.name !== "string" || typeof obj.charter !== "string") throw new Error("草稿格式无效");
  return {
    name: String(obj.name), charter: String(obj.charter),
    responsibility: Responsibility.parse({ ...blankProfile, template: obj.template, examples: obj.examples, exclusions: obj.exclusions }),
  };
}
