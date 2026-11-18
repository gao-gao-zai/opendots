// SPDX-License-Identifier: GPL-3.0-or-later
// 底部输入区（base.css 的 .composer-wrap、.composer）：Enter 发送、Shift+Enter 换行（Ctrl/⌘+Enter 也能发），发送成功后清空。
// 输入法正在组词时按的 Enter 是选词，不发送。
// 自己带着和对话栏对齐的外壳，直接放进 ConversationLayout 的 composer 参数。输入框随内容长高，最高 200px。
import { useLayoutEffect, useRef, useState } from "react";
import type { KeyboardEvent, ReactNode } from "react";
import { t } from "../i18n/zh.ts";
import { Icon } from "./icons.tsx";
import { ErrorBox } from "./ui.tsx";

/**
 * Enter 直接发送（D-276，待用户确认）。改回"只有 Ctrl/⌘+Enter 发送"只要把这里改成 false：按键判断和下面的说明都跟着变。
 */
export const ENTER_SENDS = true;

/** 输入区下面默认的那行说明。 */
export const SEND_HINT = ENTER_SENDS ? "Enter 发送 · Shift + Enter 换行" : "Ctrl+Enter 发送";

/** 判断一次按键要不要发送用到的几样（KeyboardEvent 的子集，便于测试）。 */
export interface SendKey {
  key: string;
  shiftKey: boolean;
  ctrlKey: boolean;
  metaKey: boolean;
  altKey: boolean;
  /** 输入法正在组词（nativeEvent.isComposing）。 */
  isComposing: boolean;
  /** 组词时有的浏览器只给 keyCode 229。 */
  keyCode: number;
}

/**
 * 这次按键要不要发送：输入法组词时（isComposing 或 keyCode 229）一律不发；Ctrl/⌘+Enter 总是发；
 * ENTER_SENDS 时不带 Shift、Alt 的 Enter 也发（Shift+Enter 换行）。
 */
export function isSendKey(e: SendKey, enterSends: boolean = ENTER_SENDS): boolean {
  if (e.key !== "Enter" || e.isComposing || e.keyCode === 229) return false;
  if (e.ctrlKey || e.metaKey) return true;
  return enterSends && !e.shiftKey && !e.altKey;
}

function sendKeyOf(e: KeyboardEvent<HTMLTextAreaElement>): SendKey {
  return {
    key: e.key,
    shiftKey: e.shiftKey,
    ctrlKey: e.ctrlKey,
    metaKey: e.metaKey,
    altKey: e.altKey,
    isComposing: e.nativeEvent.isComposing,
    keyCode: e.keyCode,
  };
}

export function Composer({
  placeholder,
  disabledReason,
  onSend,
  pending,
  error,
  controls,
  hint,
}: {
  placeholder: string;
  /** 不能发送时说明原因（写在输入框里，输入框禁用）。 */
  disabledReason?: string | null;
  onSend: (text: string) => Promise<unknown>;
  pending: boolean;
  error: unknown;
  /** 输入框下面左边的控件（比如发送方式的 Segmented）。 */
  controls?: ReactNode;
  /** 输入区下面一行小字，默认 SEND_HINT（“Enter 发送 · Shift + Enter 换行”）。 */
  hint?: ReactNode;
}) {
  const [text, setText] = useState("");
  const ref = useRef<HTMLTextAreaElement>(null);
  const disabled = !!disabledReason;
  const canSend = !disabled && !pending && text.trim().length > 0;

  // 随内容长高（CSS 里限了最高 200px，再多就在框里滚）
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    el.style.height = "auto";
    el.style.height = `${el.scrollHeight}px`;
  }, [text]);

  const send = async () => {
    if (!canSend) return;
    try {
      await onSend(text);
      setText("");
    } catch {
      // 错误由 error 显示，保留输入内容。
    }
  };
  const sendLabel = pending ? t.common.sending : t.common.send;
  return (
    <div className="composer-wrap">
      <div className="composer-in">
        {error ? (
          <div className="composer-error">
            <ErrorBox error={error} />
          </div>
        ) : null}
        <div className="composer">
          <textarea
            ref={ref}
            rows={1}
            value={text}
            placeholder={disabledReason ?? placeholder}
            aria-label={placeholder}
            disabled={disabled}
            onChange={(e) => setText(e.target.value)}
            onKeyDown={(e) => {
              if (isSendKey(sendKeyOf(e))) {
                e.preventDefault();
                void send();
              }
            }}
          />
          <div className="composer-bar">
            {controls}
            <span className="spacer" />
            <button type="button" className="send" disabled={!canSend} title={sendLabel} aria-label={sendLabel} onClick={() => void send()}>
              <Icon name="arrowUp" />
            </button>
          </div>
        </div>
        <div className="composer-hint">{hint ?? SEND_HINT}</div>
      </div>
    </div>
  );
}
