// SPDX-License-Identifier: GPL-3.0-or-later
import { expect, it } from "vitest";
import { ongoingIntent, watchAction } from "./watch.ts";

it.each(["关注这个项目有什么风险", "订阅新闻有什么用", "我最近关注这个项目的性能，给点建议", "以后 AI 会怎样发展", "为什么有人订阅新闻", "我关注性能", "请解释提醒是什么意思", "如何设置剩余额度提醒？", "他说以后要记住密码", "翻译：以后每天提醒我",
  "不要提醒我", "我应该关注什么吗", "请帮我先停止当前任务，之后再提醒我", "先暂停所有检查，然后记住结论",
  "这句话“每天提醒我”很奇怪", "如果我说以后只跑离线测试", "/help"])("保留提问、材料和停止原有语义 %s", text => {
  expect(ongoingIntent(text)).toBeNull();
});
it.each([["以后额度低于 15% 提醒我", "create"], ["明天九点提醒我", "create"], ["有什么变化提醒我", "create"], ["每天 9 点汇总进度", "create"],
  ["把额度提醒改成 25%", "edit"], ["请暂停额度提醒", "pause"], ["恢复订阅", "resume"],
  ["取消这条提醒", "delete"], ["查看我的关注", "list"]])("只进入关注核对 %s", (text, action) => {
  expect(ongoingIntent(text!)).toBe("watch");
  expect(watchAction(text!)).toBe(action);
});
it.each(["以后这个项目只做离线测试", "记住我关注的方向是产品体验", "下次也这样做", "保存为项目经验"])("只进入经验核对 %s", text => {
  expect(ongoingIntent(text)).toBe("experience");
});
