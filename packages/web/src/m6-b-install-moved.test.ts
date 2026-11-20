// SPDX-License-Identifier: GPL-3.0-or-later
// 收件箱里"换了安装位置"的通知（m6-spec 4.9 第 2 点）：种类的文字、去令牌页的链接；正文是服务端写的（core 的 installMovedText，
// 网页不依赖 core，这里照它的格式写一份）。
import { describe, expect, it } from "vitest";
import { createElement } from "react";
import { NotificationCard } from "./components/NotificationCard.tsx";
import { notificationKind } from "./i18n/zh.ts";
import { notification } from "./test/fixtures.ts";
import { ssr } from "./test/ssr.ts";

describe("收件箱：安装位置变了（m6-spec 4.9 第 2 点）", () => {
  it("有种类的文字，带去令牌页的链接，正文照服务端写的显示", () => {
    expect(notificationKind.install_moved).toBe("安装位置变了");
    const text = {
      title: "OpenDots 的安装位置变了",
      body:
        "加进 Claude、Codex 的 opendots-mcp 命令要重新复制：在设置的令牌页复制新的命令。\n" +
        "原来：/opt/OpenDots/node/bin/node /opt/OpenDots/app/opendots-mcp.mjs\n现在：/home/u/OpenDots/node/bin/node /home/u/OpenDots/app/opendots-mcp.mjs",
    };
    const out = ssr()(createElement(NotificationCard, { notification: notification({ kind: "install_moved", dotId: null, ...text }) }));
    expect(out).toContain('href="#/settings/tokens"');
    expect(out).toContain("去令牌页复制新的命令");
    expect(out).toContain("OpenDots 的安装位置变了");
    expect(out).toContain("加进 Claude、Codex 的 opendots-mcp 命令要重新复制");
    expect(out).toContain("/home/u/OpenDots/app/opendots-mcp.mjs");
  });

  it("位置不明（没有上次的记录）也链到令牌页", () => {
    const text = {
      title: "OpenDots 的安装位置可能变了",
      body: "没有找到上次的安装位置记录，加进 Claude、Codex 的 opendots-mcp 命令可能要重新复制：在设置的令牌页复制这次的命令，和你加的对一下。\n现在：/opt/OpenDots/node/bin/node （找不到 opendots-mcp）",
    };
    const out = ssr()(createElement(NotificationCard, { notification: notification({ kind: "install_moved", dotId: null, ...text }) }));
    expect(out).toContain('href="#/settings/tokens"');
    expect(out).toContain("OpenDots 的安装位置可能变了");
    expect(out).toContain("（找不到 opendots-mcp）");
  });
});
