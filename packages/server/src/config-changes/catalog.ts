// SPDX-License-Identifier: GPL-3.0-or-later
import {
  ConfigField, CONFIG_FIELDS, OBJECT_EDIT_VALUES, REFERENCE_FIELDS,
} from "@opendots/contracts";
import { z } from "zod";

// Static contract metadata only. Never pass a store, tokens, credentials or current object identifiers here.
function valueRule(schema: z.ZodType) {
  const { $schema: _dialect, ...value } = z.toJSONSchema(schema);
  return JSON.stringify(value);
}

const categories: Record<string, string> = {
  provider: "模型供应商", searchSource: "搜索来源", mcpServer: "信息搜集 MCP 服务",
  dot: "Dot 助手", project: "项目", machine: "机器", runtime: "运行时", modelProfile: "模型档案",
  skill: "技能", schedule: "定时任务", info: "信息搜集", approvalReview: "独立审核", agents: "执行器",
  codex: "Codex", defaultOrchestrationGuide: "编排指引", defaultChiefOrchestrationGuide: "总 Dot 编排指引",
};
const category = (key: string) => categories[key.split(".")[0]!] ?? "";
const fields = [
  ...ConfigField.options.filter(field => field !== "patrolIntervalMin").map(field => {
    const item = CONFIG_FIELDS[field];
    const hint = "hint" in item ? item.hint : field === "patrol.intervalMin" ? "整数，至少 5 分钟" :
      field.startsWith("workspace.") ? "1–1440 整数分钟" : field === "info.maxPages" ? "非负整数" : "正整数";
    return field + " · 全局 · " + item.label + " · " + hint;
  }),
  ...Object.entries(REFERENCE_FIELDS).map(([field, schema]) =>
    field + " · 全局 · " + category(field) + " · " + valueRule(schema)),
  ...Object.entries(OBJECT_EDIT_VALUES).map(([field, schema]) =>
    field + " · 需 target · " + category(field) + " · " + valueRule(schema)),
  "qq · 私用机器人 · platform=qq、botId 为 AppID 数字字符串。可选 allow 为 Dot 编号数组、defaultDot 为其中一个编号、features 可含 markdown、buttons、stream 开关和 template 模板编号。流式需要原生 Markdown，按钮需要 Markdown 或已审核模板。",
  "telegram · 私用机器人 · platform=telegram、botId 为机器人数字编号字符串。可选 allow 为 Dot 编号数组、defaultDot 为其中一个编号、features 可含 buttons 和 stream 开关。",
];

export function configCatalog(query = ""): string {
  const keyword = query.trim().toLowerCase();
  const matches = fields.filter(line => line.toLowerCase().includes(keyword));
  return [
    "以下为静态字段规则，不含当前设置。每份方案只交一个 JSON 对象。全局填 field、value，对象另填已确认的 target 编号。机器人按平台规则填写。",
    "先核对目标和取值，再由主人粘贴或单独开放接收。严禁提交凭据、授权或审批。能否应用由主控依当前配置核对。",
    ...(matches.length ? matches : ["无匹配项，请换关键词或省略 query。"]),
  ].join("\n");
}
