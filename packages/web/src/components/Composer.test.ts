// SPDX-License-Identifier: GPL-3.0-or-later
// 底部输入框的按键（D-276，待用户确认）：Enter 发送、Shift+Enter 换行，Ctrl/⌘+Enter 也能发，输入法组词时不发。
import { describe, expect, it } from "vitest";
import { ENTER_SENDS, SEND_HINT, isSendKey } from "./Composer.tsx";
import type { SendKey } from "./Composer.tsx";

const key = (over: Partial<SendKey> = {}): SendKey => ({
  key: "Enter",
  shiftKey: false,
  ctrlKey: false,
  metaKey: false,
  altKey: false,
  isComposing: false,
  keyCode: 13,
  ...over,
});

describe("isSendKey", () => {
  it("Enter 发送，Shift+Enter、Alt+Enter 换行", () => {
    expect(isSendKey(key(), true)).toBe(true);
    expect(isSendKey(key({ shiftKey: true }), true)).toBe(false);
    expect(isSendKey(key({ altKey: true }), true)).toBe(false);
  });

  it("Ctrl+Enter、⌘+Enter 照旧发送", () => {
    expect(isSendKey(key({ ctrlKey: true }), true)).toBe(true);
    expect(isSendKey(key({ metaKey: true }), true)).toBe(true);
  });

  it("输入法组词时按的 Enter 是选词，不发送", () => {
    expect(isSendKey(key({ isComposing: true }), true)).toBe(false);
    expect(isSendKey(key({ keyCode: 229 }), true)).toBe(false);
    expect(isSendKey(key({ isComposing: true, ctrlKey: true }), true)).toBe(false);
  });

  it("别的键不发送", () => {
    expect(isSendKey(key({ key: "a", keyCode: 65 }), true)).toBe(false);
  });

  it("改回只有 Ctrl/⌘+Enter 发送时，Enter 只换行", () => {
    expect(isSendKey(key(), false)).toBe(false);
    expect(isSendKey(key({ ctrlKey: true }), false)).toBe(true);
  });

  it("默认的说明跟着开关走", () => {
    expect(ENTER_SENDS).toBe(true);
    expect(SEND_HINT).toBe("Enter 发送 · Shift + Enter 换行");
    expect(isSendKey(key())).toBe(true);
  });
});
