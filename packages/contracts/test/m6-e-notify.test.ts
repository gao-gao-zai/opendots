// SPDX-License-Identifier: GPL-3.0-or-later
// 里程碑 6 E 块：通知的标题、正文去掉控制字符（m6-spec 5.8，v0.6）。U+0000～U+001F、U+007F～U+009F 换成空格，再合并空白。
// 正文以 U+0000 开头时，系统收到的是空正文（气泡被收掉）；中间的 U+0000 会把后面的悄悄截掉。
import { describe, expect, it } from "vitest";
import { DEFAULT_SETTINGS, NOTIFICATION_CATEGORY, NOTIFY_BODY_MAX, NOTIFY_TEXT, notifyClean, notifyOneLine, notifyShownOf, type NotifyCandidate } from "../src/index.ts";

describe("notifyClean、notifyOneLine：去掉控制字符（m6-spec 5.8，v0.6）", () => {
  it.each([
    ["开头的 U+0000（不能让气泡被收掉）", "\u0000Dot 等你批准", "Dot 等你批准"],
    ["中间的 U+0000（不能把后面的截掉）", "前半\u0000后半", "前半 后半"],
    ["C0 的头尾两个：U+0001、U+001F", "a\u0001b\u001fc", "a b c"],
    ["换行、回车、制表符", "第一行\r\n第二行\t第三行", "第一行 第二行 第三行"],
    ["U+007F（DEL）", "a\u007fb", "a b"],
    ["C1 的头尾两个：U+0080、U+009F", "a\u0080b\u009fc", "a b c"],
    ["U+0085（NEL）", "a\u0085b", "a b"],
    ["连着几个控制字符合成一个空格", "a\u0000\u0001\u0002  \u001bb", "a b"],
    ["头尾的去掉", "\u0007  正文 \u0000", "正文"],
    ["全是控制字符的变成空串", "\u0000\u0001\u009f", ""],
  ])("%s", (_name, input, out) => {
    expect(notifyClean(input)).toBe(out);
    expect(notifyOneLine(input)).toBe(out);
  });

  it("不是控制字符的照留：U+00A0 之后的、中文、emoji、U+200B 这类格式字符", () => {
    expect(notifyClean("¡你好 😀​!")).toBe("¡你好 😀​!");
    // U+00A0（不换行空格）算空白，合成一个普通空格
    expect(notifyClean("a  b")).toBe("a b");
  });

  it("先去控制字符再数字数：120 个字（按码点）以内照留，多了截断加省略号", () => {
    const long = `${"字".repeat(60)}\u0000${"字".repeat(80)}`;
    const one = notifyOneLine(long);
    expect(Array.from(one)).toHaveLength(NOTIFY_BODY_MAX);
    expect(one.endsWith("…")).toBe(true);
    // oxlint-disable-next-line no-control-regex -- 就是要找控制字符
    expect(one).not.toMatch(/[\u0000-\u001f\u007f-\u009f]/);
    const exact = `\u0001${"😀".repeat(NOTIFY_BODY_MAX)}\u0001`;
    expect(notifyOneLine(exact)).toBe("😀".repeat(NOTIFY_BODY_MAX));
  });

  it("标题也去：Dot 名里带控制字符的，'种类 · Dot 名'里换成空格", () => {
    const c: NotifyCandidate = { tag: "t1", source: "request", category: "pendingRequests", kind: "批准", dotId: "dot_1", line: notifyOneLine("正文"), href: "#/inbox" };
    const shown = notifyShownOf(c, { ...DEFAULT_SETTINGS.notify, kindOnly: false }, () => "\u0000坏\u0007名字\n");
    expect(shown.title).toBe("批准 · 坏 名字");
    expect(shown.body).toBe("正文");
  });

  it("自启改了指向（E 块）有自己的种类文字，不归任何分类（不弹浏览器通知，托盘那边直接发）", () => {
    expect(NOTIFY_TEXT.notificationKind.autostart_repointed).toBe("自启改了指向");
    expect(NOTIFICATION_CATEGORY.autostart_repointed).toBeUndefined();
  });
});
