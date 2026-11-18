// SPDX-License-Identifier: GPL-3.0-or-later
// 底部输入框的按键（D-278，默认值即 D-276）：按"发送消息"的键发送，默认 Enter 和 Ctrl/⌘+Enter；Shift+Enter 换行；
// 输入法组词时不发；改成别的键以后，没设成发送的 Enter 照输入框自己的样子换行。下面那行说明跟着发送键走。
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { actionOf, isSendKey, sendHint } from "../lib/keybindings.ts";
import type { KeyInput } from "../lib/keybindings.ts";
import { Composer } from "./Composer.tsx";

const key = (over: Partial<KeyInput> = {}): KeyInput => ({
  key: "Enter",
  code: "Enter",
  shiftKey: false,
  ctrlKey: false,
  metaKey: false,
  altKey: false,
  isComposing: false,
  keyCode: 13,
  ...over,
});

const DEFAULTS = actionOf("composer.send").defaults;

describe("isSendKey：默认的键", () => {
  it("默认就是 Enter 和 Ctrl/⌘+Enter（Mac 上 ⌘Enter、⌃Enter 都算）", () => {
    expect(DEFAULTS).toEqual(["Enter", "Mod+Enter", "Ctrl+Enter"]);
  });

  it("Enter 发送，Shift+Enter、Alt+Enter 不发（留给输入框换行）", () => {
    expect(isSendKey(key(), DEFAULTS, "other")).toBe(true);
    expect(isSendKey(key({ shiftKey: true }), DEFAULTS, "other")).toBe(false);
    expect(isSendKey(key({ altKey: true }), DEFAULTS, "other")).toBe(false);
  });

  it("Ctrl+Enter 照旧发送；Mac 上 ⌘Enter 和 ⌃Enter 都发（D-276 时就这样）", () => {
    expect(isSendKey(key({ ctrlKey: true }), DEFAULTS, "other")).toBe(true);
    expect(isSendKey(key({ metaKey: true }), DEFAULTS, "mac")).toBe(true);
    expect(isSendKey(key({ ctrlKey: true }), DEFAULTS, "mac")).toBe(true);
  });

  it("修饰键要一个不差：多按了的不发（D-278 里写明的变化）", () => {
    // 以前只看有没有 Ctrl/⌘，这几个也发；现在不发，要的话在设置里加
    expect(isSendKey(key({ metaKey: true }), DEFAULTS, "other")).toBe(false);
    expect(isSendKey(key({ ctrlKey: true, shiftKey: true }), DEFAULTS, "other")).toBe(false);
    expect(isSendKey(key({ ctrlKey: true, altKey: true }), DEFAULTS, "other")).toBe(false);
    expect(isSendKey(key({ ctrlKey: true, metaKey: true }), DEFAULTS, "mac")).toBe(false);
  });

  it("输入法组词时按的 Enter 是选词，不发送", () => {
    expect(isSendKey(key({ isComposing: true }), DEFAULTS, "other")).toBe(false);
    expect(isSendKey(key({ keyCode: 229 }), DEFAULTS, "other")).toBe(false);
    expect(isSendKey(key({ isComposing: true, ctrlKey: true }), DEFAULTS, "other")).toBe(false);
  });

  it("别的键不发送", () => {
    expect(isSendKey(key({ key: "a", code: "KeyA", keyCode: 65 }), DEFAULTS, "other")).toBe(false);
  });

  it("小键盘的 Enter 也算 Enter", () => {
    expect(isSendKey(key({ code: "NumpadEnter" }), DEFAULTS, "other")).toBe(true);
  });
});

describe("isSendKey：改过的键", () => {
  it("只有 Mod+Enter 发送时，Enter 不发（输入框自己换行）", () => {
    const only = ["Mod+Enter"];
    expect(isSendKey(key(), only, "other")).toBe(false);
    expect(isSendKey(key({ ctrlKey: true }), only, "other")).toBe(true);
    expect(isSendKey(key({ metaKey: true }), only, "other")).toBe(false);
    expect(isSendKey(key({ metaKey: true }), only, "mac")).toBe(true);
  });

  it("录下来的 Alt+S 发送，按位置认（Mac 上 Alt+S 打出 ß 也算）", () => {
    const alt = ["Alt+S"];
    expect(isSendKey(key({ key: "ß", code: "KeyS", altKey: true, keyCode: 83 }), alt, "mac")).toBe(true);
    expect(isSendKey(key(), alt, "other")).toBe(false);
  });

  it("没设键：哪个键都不发", () => {
    expect(isSendKey(key(), [], "other")).toBe(false);
    expect(isSendKey(key({ ctrlKey: true }), [], "other")).toBe(false);
  });
});

describe("输入框下面的说明", () => {
  it("Enter 发送时：Enter 发送 · Shift + Enter 换行", () => {
    expect(sendHint(DEFAULTS, "other")).toBe("Enter 发送 · Shift + Enter 换行");
    expect(sendHint(DEFAULTS, "mac")).toBe("Enter 发送 · Shift + Enter 换行");
    expect(sendHint(["Enter"], "other")).toBe("Enter 发送 · Shift + Enter 换行");
  });

  it("只有 Mod+Enter 发送时按平台写", () => {
    expect(sendHint(["Mod+Enter"], "other")).toBe("Ctrl+Enter 发送");
    expect(sendHint(["Mod+Enter"], "mac")).toBe("⌘Enter 发送");
  });

  it("几个键都写上；Shift+Enter 也发送时不再说它换行", () => {
    expect(sendHint(["Ctrl+Enter", "Alt+S"], "other")).toBe("Ctrl+Enter 或 Alt+S 发送");
    expect(sendHint(["Enter", "Shift+Enter"], "other")).toBe("Enter 或 Shift+Enter 发送");
  });

  it("没设键：点发送按钮发送", () => {
    expect(sendHint([], "other")).toBe("点发送按钮发送");
  });

  it("输入框画出来带着默认说明和 data-composer；给了 hint 就用给的", () => {
    const props = { placeholder: "给 a 发消息", onSend: async () => {}, pending: false, error: null };
    const html = renderToStaticMarkup(createElement(Composer, props));
    expect(html).toContain('data-composer=""');
    expect(html).toContain("Enter 发送 · Shift + Enter 换行");
    const own = renderToStaticMarkup(createElement(Composer, { ...props, hint: "排队：等这一步跑完再发" }));
    expect(own).toContain("排队：等这一步跑完再发");
    expect(own).not.toContain("Shift + Enter");
  });
});
