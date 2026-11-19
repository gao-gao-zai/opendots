// SPDX-License-Identifier: GPL-3.0-or-later
// 标题计数和角标（m5-spec 8.4）：计数的口径、"(N) "的拼法、图标红点、setAppBadge 尽力而为。
import { describe, expect, it } from "vitest";
import { BASE_TITLE, applyBadge, attentionCount, iconHref, needsAttention, titleWith } from "./titleBadge.ts";
import { notification, request } from "../test/fixtures.ts";

describe("标题计数", () => {
  it("N = 待处理请求数 + 需要注意的未读通知数（只是告诉你一声的不算）", () => {
    const reqs = [request({ id: "a" }), request({ id: "b" }), request({ id: "c", status: "answered" })];
    const ntfs = [notification({ id: "x", kind: "dot_error" }), notification({ id: "y", kind: "restart_summary" }), notification({ id: "z", kind: "budget_reached", status: "read" })];
    expect(attentionCount(reqs, ntfs)).toBe(3);
    expect(needsAttention({ status: "unread", kind: "budget_warning" })).toBe(true);
    expect(needsAttention({ status: "unread", kind: "user_profile_changed" })).toBe(false);
    // 令牌被领取：不是你做的就要去吊销，算进标题计数（审查 F-NT-2）
    expect(needsAttention({ status: "unread", kind: "api_token_claimed" })).toBe(true);
    // 任务单完成或失败显示角标（design 9.2，审查 F-NT-1）
    expect(needsAttention({ status: "unread", kind: "work_order_closed" })).toBe(true);
  });

  it("'(N) 原标题'；原标题带着旧计数的先去掉；0 时原样；超过 99 写 99+", () => {
    expect(titleWith("OpenDots", 3)).toBe("(3) OpenDots");
    expect(titleWith("(3) OpenDots", 5)).toBe("(5) OpenDots");
    expect(titleWith("(99+) OpenDots", 0)).toBe("OpenDots");
    expect(titleWith("OpenDots", 120)).toBe("(99+) OpenDots");
  });

  it("图标：有要注意的才加红点，是 data: 地址（CSP 只许 'self' 和 data: 的图）", () => {
    expect(iconHref(false).startsWith("data:image/svg+xml,")).toBe(true);
    expect(decodeURIComponent(iconHref(false))).not.toContain("#E5484D");
    expect(decodeURIComponent(iconHref(true))).toContain("#E5484D");
  });
});

/** 只够 applyBadge 用的假 document。 */
function fakeDoc(title = "", withIcon = true) {
  const attrs = new Map<string, string>();
  const icon = { rel: "icon", getAttribute: (k: string) => attrs.get(k) ?? null, setAttribute: (k: string, v: string) => void attrs.set(k, v) };
  const appended: unknown[] = [];
  const doc = {
    title,
    querySelector: () => (withIcon || appended.length ? icon : null),
    createElement: () => icon,
    head: { appendChild: (x: unknown) => void appended.push(x) },
  };
  return { doc: doc as unknown as Document, attrs, appended };
}

describe("applyBadge", () => {
  it("标题、图标、应用角标一起设；清零时换回原图标、清掉角标", async () => {
    const { doc, attrs } = fakeDoc("收件箱");
    const calls: string[] = [];
    const nav = {
      setAppBadge: (n?: number) => (calls.push(`set ${n}`), Promise.resolve()),
      clearAppBadge: () => (calls.push("clear"), Promise.resolve()),
    };
    applyBadge(2, doc, nav);
    expect(doc.title).toBe("(2) 收件箱");
    expect(attrs.get("href")).toBe(iconHref(true));
    applyBadge(0, doc, nav);
    expect(doc.title).toBe("收件箱");
    expect(attrs.get("href")).toBe(iconHref(false));
    expect(calls).toEqual(["set 2", "clear"]);
  });

  it("没有 setAppBadge、或者设的时候被拒（不是装成应用的页面）都不出错；没有图标元素就补一个", async () => {
    const { doc, appended } = fakeDoc("", false);
    applyBadge(1, doc, {});
    expect(doc.title).toBe(`(1) ${BASE_TITLE}`);
    expect(appended).toHaveLength(1);
    const rejecting = { setAppBadge: () => Promise.reject(new Error("NotAllowedError")) };
    expect(() => applyBadge(1, doc, rejecting)).not.toThrow();
    const throwing = {
      setAppBadge: () => {
        throw new Error("boom");
      },
    };
    expect(() => applyBadge(1, doc, throwing)).not.toThrow();
    await Promise.resolve();
  });
});
