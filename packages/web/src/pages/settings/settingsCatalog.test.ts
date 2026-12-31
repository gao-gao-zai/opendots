// SPDX-License-Identifier: GPL-3.0-or-later
import { describe, expect, it } from "vitest";
import { SETTINGS_SECTIONS } from "../../lib/router.ts";
import { categories, searchSettings, tabs } from "./settingsCatalog.ts";
import { BUDGET_GROUPS, INFO_LIMIT_GROUPS, MEMORY_GROUPS, PATROL_GROUPS, SETTING_GROUPS, fieldDisplay } from "./settingsForm.ts";

describe("设置目录", () => {
  it("导航覆盖每个可见页面一次，不再为代改单列入口", () => {
    const ids = categories.flatMap(c => c.tabs);
    expect(ids.sort()).toEqual(SETTINGS_SECTIONS.filter(id => id !== "codex").sort());
    expect(ids).not.toContain("config-changes");
    expect(searchSettings("远程访问").map(h => h.tab)).toEqual(["private-bots", "private-console", "tokens"]);
    for (const tab of ids) expect(searchSettings(tabs[tab].label).some(hit => hit.tab === tab)).toBe(true);
  });

  it("搜索页面、常用叫法和具体设置，精确名称优先", () => {
    for (const [query, tab, target] of [
      ["ＱＱ 机器", "private-bots"], ["telgram", "private-bots"], ["TG", "private-bots"],
      ["自启", "general", "登录时启动"], ["暗色", "general", "主题"],
      ["聚焦输入框", "shortcuts", "聚焦输入框"], ["推理强度 审核", "approval-review", "独立审核模型"],
      ["余额", "quotas"], ["额度", "quotas"], ["定时刷新", "quotas", "每 10 分钟自动刷新"],
      ["密钥库", "vault"], ["API_KEY", "providers"], ["SSＨ", "machines"], ["Claude Code", "runtimes"],
      ["看门狗 停时", "execution", "停止超时"], ["全局并发", "execution", "同时运行的 Agent 上限"],
      ["巡检间隔", "patrol", "默认间隔"], ["每月预算", "budget", "平台总的每月"],
      ["MCP 服务", "info", "远程 MCP 服务"],
    ] as const) expect(searchSettings(query)[0], query).toMatchObject({ tab, target });
    for (const term of ["AppSecret", "QQ", "流式回复"]) expect(searchSettings(term)[0]?.itemId).toBe("qq");
    for (const term of ["内联按钮", "TG", "Bot Token"]) expect(searchSettings(term)[0]?.itemId).toBe("telegram");
    expect(searchSettings("未命中XYZ123")).toEqual([]);
    expect(searchSettings("配置代改")).toEqual([]);
  });

  it("字段路径和表单标题来自同一份定义", () => {
    for (const g of [...SETTING_GROUPS, ...BUDGET_GROUPS, ...INFO_LIMIT_GROUPS, ...MEMORY_GROUPS, ...PATROL_GROUPS]) {
      for (const field of g.fields) {
        expect(searchSettings(field.path)[0]?.target, field.path).toBe(fieldDisplay(field).title);
      }
    }
  });
});

it.each(["轻量级agent", "轻量级 Agent", "轻量助手", "内置 Agent"])("直接定位更多设置：%s", query => {
  expect(searchSettings(query)[0]).toMatchObject({tab:"runtimes",itemId:"rt:builtin"});
});
