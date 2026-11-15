// SPDX-License-Identifier: GPL-3.0-or-later
// 输入框：Ctrl/⌘+Enter 发送，发送成功后清空。
import { useState } from "react";
import type { ReactNode } from "react";
import { t } from "../i18n/zh.ts";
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
  /** 不能发送时说明原因。 */
  disabledReason?: string | null;
  onSend: (text: string) => Promise<unknown>;
  pending: boolean;
  error: unknown;
  /** 发送按钮旁边的控件（比如发送方式）。 */
  controls?: ReactNode;
  hint?: ReactNode;
}) {
  const [text, setText] = useState("");
  const disabled = !!disabledReason;
  const canSend = !disabled && !pending && text.trim().length > 0;
  const send = async () => {
    if (!canSend) return;
    try {
      await onSend(text);
      setText("");
    } catch {
      // 错误由 error 显示，保留输入内容。
    }
  };
  return (
    <div className="composer">
      {error ? <ErrorBox error={error} /> : null}
      <textarea
        value={text}
        placeholder={disabledReason ?? placeholder}
        disabled={disabled}
        onChange={(e) => setText(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === "Enter" && (e.ctrlKey || e.metaKey)) {
            e.preventDefault();
            void send();
          }
        }}
      />
      <div className="actions-row">
        {controls}
        <span className="hint">{hint ?? "Ctrl+Enter 发送"}</span>
        <span className="spacer" />
        <button type="button" className="primary" disabled={!canSend} onClick={() => void send()}>
          {pending ? t.common.sending : t.common.send}
        </button>
      </div>
    </div>
  );
}
