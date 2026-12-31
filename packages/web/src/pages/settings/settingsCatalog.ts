// SPDX-License-Identifier: GPL-3.0-or-later
// 只索引静态标签和公开的字段名。搜索不读取设置值、密钥、任务或聊天记录。
import { BUILTIN_AGENT_ALIASES, CONFIG_FIELDS } from "@opendots/contracts";
import { KEY_ACTIONS } from "../../lib/keybindings.ts";
import type { IconName } from "../../components/icons.tsx";
import { brainText, kbText, notifyText, rtText, t, tokenText } from "../../i18n/zh.ts";
import type { SettingsSection } from "../../lib/router.ts";
import { REVIEW_GROUPS } from "./ApprovalReviewSettings.tsx";
import { BRAIN_GROUPS } from "./BrainSettings.tsx";
import { dataDirText } from "./dataDir.ts";
import { machinesText } from "./machines.ts";
import { SCHEDULE_GROUPS } from "./SchedulesSettings.tsx";
import { settingMatch } from "./settingMatch.ts";
import {
  BUDGET_GROUPS, INFO_LIMIT_GROUPS, MEMORY_GROUPS, PATROL_GROUPS, SETTING_GROUPS, fieldDisplay, type SettingGroup,
} from "./settingsForm.ts";
import { startupText } from "./startup.ts";
import { vaultText } from "./vault.ts";

export type SettingsTab = Exclude<SettingsSection, "codex">;
type Category = { label: string; icon: IconName; tabs: SettingsTab[] };
export const categories: Category[] = [
  { label: "使用偏好", icon: "sliders", tabs: ["general", "shortcuts", "notify"] },
  { label: "模型与用量", icon: "activity", tabs: ["providers", "models", "budget", "quotas"] },
  { label: "Dot 与智能体", icon: "bot", tabs: ["dots", "brain", "runtimes", "skills", "memory"] },
  { label: "任务与自动化", icon: "clock", tabs: ["execution", "approval-review", "patrol", "schedules", "info"] },
  { label: "项目与环境", icon: "folder", tabs: ["projects", "workspaces", "machines"] },
  { label: "远程访问", icon: "globe", tabs: ["private-bots", "private-console", "tokens"] },
  { label: "安全与数据", icon: "shield", tabs: ["vault", "datadir", "purge"] },
];

type Entry = { label: string; aliases: string[] };
const item = (label: string, ...aliases: string[]): Entry => ({ label, aliases });
export const tabs: Record<SettingsTab, Entry> = {
  general: item("常规", "偏好设置", "general"),
  shortcuts: item(kbText.section, "键盘", "热键", "组合键", "发送键", "回车", "shortcut", "kjj"),
  notify: item(notifyText.section, "桌面通知", "消息提醒", "气泡", "notify", "tz"),
  providers: item("供应商和密钥", "提供商", "服务商", "API Key", "密匙", "秘钥", "provider", "baseURL", "接口地址"),
  models: item("模型资料", "资料标识", "实际提供方", "实际模型 ID", "价格资料", "参与候选选择", "核对日期", "价格来源", "模型价格", "单价", "计费", "模型别名", "选择偏好", "model"),
  budget: item("预算", "花费上限", "限额", "费用", "budget", "yusuan"),
  quotas: item("额度", "平台额度", "剩余额度", "余额", "用量", "点数", "配额", "edu", "quota", "usage", "订阅", "重置时间"),
  dots: item("Dot", "助手", "总 Dot", "专业 Dot", "职责说明", "归档", "权限上限", "绑定项目"),
  brain: item(brainText.section, "dotBrain", "大脑设置"),
  runtimes: item(rtText.section, "执行器", "Agent", "Codex", "Claude", "Claude Code", "Antigravity", "agy", "沙箱", "CODEX_HOME", "runtime", "CLI",
    rtText.defaultRuntime, rtText.defaultModel, rtText.codexBinary, rtText.windowsSandbox, rtText.claudeExecutable, rtText.proxy,
    rtText.tokenEnv, rtText.secretEnv, rtText.baseUrlEnv, rtText.builtinMaxDuration, rtText.builtinMaxRequests, "Agent 配置父目录", "轻量助手"),
  skills: item("Skills", "技能", "导入 Skill", "SKILL.md", "参考资料", "总 Dot 可用", "专业 Dot 可用", "需要的平台工具", "来源链接"),
  memory: item("记忆和压缩", "上下文", "memory", "compaction", "压缩摘要"),
  execution: item("运行与并发", "运行参数", "执行设置", "并行", "并发数"),
  "approval-review": item("自动审核", "自动审批", "自动批准", "approvalReview", "权限审核"),
  patrol: item("巡检", "巡查", "轮询", "patrol", "xunjian"),
  schedules: item("定时任务", "自动化", "计划任务", "日程", "cron", "schedule"),
  info: item("信息搜集", "信息收集", "联网搜索", "检索", "资料搜集"),
  projects: item("项目", "仓库", "git", "项目路径", "默认分支", "检查命令", "初始化命令", "文档规则"),
  workspaces: item("工作区", "工作树", "worktree", "workspace", "磁盘占用"),
  machines: item(machinesText.section, "SSH", "远程主机", "远程机器", "服务器", "代理", "proxy", "NO_PROXY", "remote.sshProgram",
    machinesText.sshProgram, machinesText.inheritEnv, machinesText.maxHostAgents, machinesText.hostKeyTitle, machinesText.singleUser),
  "private-bots": item("私用机器人", "bot", "私聊", "绑定", "解绑", "命令清单", "官方平台", "新会话默认 Dot", "机器人令牌", "独立验证"),
  "private-console": item("私网浏览器", "私网访问", "远程控制", "手机", "局域网", "HTTPS", "证书", "可信设备", "通行密钥", "专用端口", "主控名称", "私网 IPv4 地址", "授权有效期", "每项任务预算上限", "本人核验", "最近操作"),
  tokens: item(tokenText.section, "访问令牌", "token", "MCP 客户端", "API token", "授权客户端"),
  vault: item(vaultText.section, "保险库", "密码", "口令", "锁定", "解锁", "vault"),
  datadir: item(dataDirText.section, "存储位置", "迁移", "搬家", "数据库", "备份目录"),
  purge: item("清除泄露", "泄漏", "清除敏感信息", "清理密钥"),
};

const groups: Partial<Record<SettingsTab, SettingGroup[]>> = {
  execution: SETTING_GROUPS, budget: BUDGET_GROUPS, brain: BRAIN_GROUPS, patrol: PATROL_GROUPS,
  schedules: SCHEDULE_GROUPS, memory: MEMORY_GROUPS, info: INFO_LIMIT_GROUPS, "approval-review": REVIEW_GROUPS,
};
const fieldAliases: Record<string, string[]> = {
  maxConcurrentAgentsPerProject: ["单项目并发", "项目并发限制", "项目配额"],
  maxConcurrentAgents: ["全局并发", "Agent 并发上限", "并发数量"],
  maxConcurrentHostAgents: ["本机并发", "电脑任务并发"],
  "patrol.intervalMin": ["巡检间隔", "巡检频率", "默认巡检间隔"],
  "info.maxPages": ["网页抓取上限", "最大页数"],
  "watchdog.stoppingTimeoutMin": ["停止等待时间"],
  "budget.totalDailyUsd": ["每日预算", "每天预算", "日预算"],
  "budget.totalMonthlyUsd": ["每月预算", "月度预算"],
  "runaway.dailyCostUsd": ["Dot 日预算"],
};
const extras: Partial<Record<SettingsTab, Entry[]>> = {
  general: [
    item(t.theme.label, t.settings.appearance, "深色模式", "暗色", "浅色", "跟随系统", "夜间模式", "theme"),
    item("全局暂停", "暂停所有工作", "恢复运行"),
    item(startupText.autostart, startupText.section, "开机自启动", "开机启动", "自动启动", "自启", "autostart", "托盘"),
    item(rtText.system, "系统信息", "版本", "安装位置", "自检", "诊断"),
    item("AI 方案与回执", "外部 Agent 方案", "导入配置", "配置回执", "撤销授权"),
  ],
  shortcuts: KEY_ACTIONS.map(a => item(a.label, a.id)),
  execution: [item("平台默认的编排指引", "defaultOrchestrationGuide"), item("总 Dot 的默认编排指引", "defaultChiefOrchestrationGuide")],
  quotas: [item("每 10 分钟自动刷新", "quotaAutoRefresh", "自动刷新额度", "定时刷新", "额度刷新")],
  budget: [item("打断正在跑的有计量的 Agent", "超限打断"), item("下一个周期自动恢复", "预算恢复")],
  notify: [
    item(notifyText.browserTitle, "通知权限", "系统通知"),
    ...Object.entries(notifyText.categories).map(([key, [label]]) => item(label, "notify." + key)),
    item(notifyText.suppressWhenFocused[0], "notify.suppressWhenFocused"), item(notifyText.kindOnly[0], "notify.kindOnly"),
  ],
  info: [
    item("模型", "info.model", "推理强度", "模型编号", "上下文窗口", "供应商", "密钥名", "接口地址"), item("联网信息搜集要我批准", "info.webRequiresApproval", "联网审批"),
    item("允许读的目录", "info.allowedDirs"), item("搜索来源", "info.searchSources", "搜索引擎"),
    item("远程 MCP 服务", "info.mcpServers", "MCP 工具"),
  ],
  brain: [item(brainText.claudeCacheTtl[0], "dotBrain.claudeCacheTtl", "Claude 缓存")],
  "approval-review": [item("启用自动审核", "approvalReview.enabled"), item("同时自动审核派活请求", "approvalReview.reviewSpawns"), item("独立审核模型", "审核模型", "推理强度", "模型编号", "供应商", "密钥名", "接口地址", "上下文窗口", "approvalReview.model")],
};
const configLabels = new Map(Object.entries(CONFIG_FIELDS).map(([key, value]) => [key, value.label]));
const platforms = [
  { id: "qq", ...item("QQ 机器人", "QQ", "AppID", "AppSecret", "C2C", "Markdown", "Markdown 模板 ID", "键盘与回调", "流式回复") },
  { id: "telegram", ...item("Telegram 机器人", "Telegram", "TG", "电报", "Bot Token", "机器人数字 ID", "内联按钮", "发送短时草稿") },
];
export type SettingHit = { itemId?: string; tab: SettingsTab; label: string; trail: string; target?: string };
const index = categories.flatMap(({ label, tabs: ids }) => ids.flatMap(tab => {
  const page = tabs[tab];
  const entry = (e: Entry, group?: string, section = false) => ({
    hit: { tab, label: e.label, trail: group ? page.label + " / " + group : section ? label : page.label, target: section ? undefined : e.label },
    aliases: section ? [...e.aliases, label] : e.aliases, context: [label, page.label, group ?? ""],
  });
  return [
    entry(page, undefined, true),
    ...(tab === "runtimes" ? [{
      hit: { tab, itemId: "rt:builtin", label: "轻量助手", trail: "外部智能体 / 更多设置", target: undefined },
      aliases: [...BUILTIN_AGENT_ALIASES], context: [label, page.label],
    }] : []),
    ...(tab === "private-bots" ? platforms.map(({ id, ...bot }) => ({
      hit: { tab, itemId: id, label: bot.label, trail: page.label, target: undefined },
      aliases: bot.aliases, context: [label, page.label],
    })) : []),
    ...(groups[tab]?.flatMap(g => [
      entry(item(g.title)),
      ...g.fields.map(f => entry(item(fieldDisplay(f).title, f.path, f.label, configLabels.get(f.path) ?? "", ...(fieldAliases[f.path] ?? [])), g.title)),
    ]) ?? []),
    ...(extras[tab]?.map(e => entry(e)) ?? []),
  ];
}));

export function searchSettings(query: string): SettingHit[] {
  return index.flatMap(({ hit, aliases, context }) => {
    const score = settingMatch(query, hit.label, aliases, context);
    return score === null ? [] : [{ hit, score: score + ("itemId" in hit && hit.itemId === "rt:builtin" ? 25 : hit.target ? 0 : 1) }];
  }).sort((a, b) => b.score - a.score).map(({ hit }) => hit);
}
