// SPDX-License-Identifier: GPL-3.0-or-later
// 底部输入区（base.css 的 .composer-wrap、.composer）：Ctrl/⌘+Enter 发送，发送成功后清空。
// 自己带着和对话栏对齐的外壳，直接放进 ConversationLayout 的 composer 参数。输入框随内容长高，最高 200px。
import { useLayoutEffect, useRef, useState } from "react";
import type { ReactNode } from "react";
import { t } from "../i18n/zh.ts";
import { Icon } from "./icons.tsx";
import { ErrorBox } from "./ui.tsx";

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
  /** 输入区下面一行小字，默认“Ctrl+Enter 发送”。 */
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
              if (e.key === "Enter" && (e.ctrlKey || e.metaKey)) {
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
        <div className="composer-hint">{hint ?? "Ctrl+Enter 发送"}</div>
      </div>
    </div>
  );
}
