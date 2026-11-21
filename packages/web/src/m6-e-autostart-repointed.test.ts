// SPDX-License-Identifier: GPL-3.0-or-later
// 收件箱里"自启改了指向"的通知（m6-spec 6.5，E 块）：种类的文字、去设置常规页（"启动和托盘"一节）的链接；正文是服务端写的
// （core 的 autostartRepointedText，网页不依赖 core，这里照它的格式写一份）。
import { describe, expect, it } from "vitest";
import { createElement } from "react";
import { NotificationCard } from "./components/NotificationCard.tsx";
import { notificationKind } from "./i18n/zh.ts";
import { notification } from "./test/fixtures.ts";
import { ssr } from "./test/ssr.ts";

describe("收件箱：自启改了指向（m6-spec 6.5）", () => {
  it("有种类的文字，带去常规页的链接，标题、正文照服务端写的显示", () => {
    expect(notificationKind.autostart_repointed).toBe("自启改了指向");
    const to = "E:\\新地方\\OpenDots\\OpenDots.exe";
    const text = {
      title: `自启已改成指向 ${to}`,
      body: "原来指向的 D:\\旧地方\\OpenDots\\OpenDots.exe 已经不在了，多半是你把 OpenDots 的文件夹挪了位置，登录时启动的改成了这一份。挪了以后、打开这一份之前的那次登录不会自启，这没法补救。",
    };
    const out = ssr()(createElement(NotificationCard, { notification: notification({ kind: "autostart_repointed", dotId: null, ...text }) }));
    expect(out).toContain('href="#/settings/general"');
    expect(out).toContain("去设置看登录时启动");
    expect(out).toContain(`自启已改成指向 ${to}`);
    expect(out).toContain("这没法补救");
    expect(out).toContain("自启改了指向");
  });
});
