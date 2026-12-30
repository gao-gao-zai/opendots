// SPDX-License-Identifier: GPL-3.0-or-later
import { describe, expect, it } from "vitest";
import { settingMatch } from "./settingMatch.ts";

describe("设置 · 本地搜索匹配", () => {
  it("名称和别名均可匹配，精确 > 前缀 > 包含 > 跳字", () => {
    const exact = settingMatch("开机", "开机")!;
    const prefix = settingMatch("开机", "开机自启动")!;
    const contains = settingMatch("开机", "允许开机自启动")!;
    const skipped = settingMatch("开启", "开机自启动")!;
    expect(exact).toBeGreaterThan(prefix);
    expect(prefix).toBeGreaterThan(contains);
    expect(contains).toBeGreaterThan(skipped);
    expect(settingMatch("自启", "开机自启动")).not.toBeNull();
    expect(settingMatch("启动", "启动")!).toBeGreaterThan(settingMatch("启动", "自动运行", ["启动"])!);
    expect(settingMatch("启动", "自动运行", ["启动"])!).toBeGreaterThan(settingMatch("启动", "启动应用")!);
  });

  it("忽略全半角、大小写和常见分隔符", () => {
    expect(settingMatch("ＴＥＬＥＧＲＡＭ", "Telegram")).toBe(1000);
    expect(settingMatch("api_key", "API-Key")).toBe(1000);
    expect(settingMatch("API key", "ＡＰＩ＿ＫＥＹ")).not.toBeNull();
    expect(settingMatch("开机／自启动", "开机 · 自启动")).toBe(1000);
  });

  it("空格多词 AND 可跨名称、别名、页面上下文", () => {
    expect(settingMatch("常规 开启", "开机自启动", [], ["常规"])).not.toBeNull();
    expect(settingMatch("通知 telgram", "机器人令牌", ["Telegram"], ["通知"])).not.toBeNull();
    expect(settingMatch("bot token", "机器人", ["bot", "token"])).not.toBeNull();
    expect(settingMatch("通知 音量", "机器人令牌", [], ["通知"])).toBeNull();
    expect(settingMatch("常规", "开机自启动", [], ["常规"])).toBeNull();
    expect(settingMatch("常规 设置", "开机自启动", [], ["常规", "设置"])).toBeNull();
    expect(settingMatch("常规", "常规")).not.toBeNull();
  });

  it("英文容忍一次增删替换和相邻交换，纠错分低于直接包含", () => {
    for (const query of ["telgram", "telegarm", "telegrxm", "teleegram"]) {
      expect(settingMatch(query, "Telegram"), query).not.toBeNull();
    }
    expect(settingMatch("telegxxm", "Telegram")).toBeNull();
    expect(settingMatch("telgram", "Telegram")!).toBeLessThan(settingMatch("tele", "Telegram")!);
    expect(settingMatch("tokn", "token")).toBeNull();
  });

  it("短英文不匹配词中片段，不作单字母前缀或短词纠错", () => {
    expect(settingMatch("a", "Telegram")).toBeNull();
    expect(settingMatch("am", "Telegram")).toBeNull();
    expect(settingMatch("te", "Telegram")).not.toBeNull();
    expect(settingMatch("ui", "桌面 UI 缩放")).not.toBeNull();
    expect(settingMatch("a", "A")).not.toBeNull();
    expect(settingMatch("开锁", "开机启动并显示详细的调试信息然后锁屏")).toBeNull();
  });

  it("空查询、仅分隔符、过长查询和过多词快速拒绝", () => {
    for (const query of ["", "   ", "---", "x".repeat(129), Array(13).fill("启动").join(" ")]) {
      expect(settingMatch(query, "启动")).toBeNull();
    }
    expect(settingMatch("不存在", "启动")).toBeNull();
    expect(settingMatch("启动", "")).toBeNull();
  });
});
