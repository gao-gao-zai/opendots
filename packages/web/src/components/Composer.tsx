// SPDX-License-Identifier: GPL-3.0-or-later
// 底部输入区（base.css 的 .composer-wrap、.composer）：按"发送消息"的快捷键发送（D-278，默认 Enter 和 Ctrl/⌘+Enter，
// 在设置的"快捷键"里改），没设成发送的 Enter 组合（默认 Shift+Enter）照输入框自己的样子换行；发送成功后清空。
// 输入法正在组词时按的 Enter 是选词，不发送。下面那行说明跟着发送键走。
// 自己带着和对话栏对齐的外壳，直接放进 ConversationLayout 的 composer 参数。输入框随内容长高，最高 200px。
// 输入框带 data-composer：全局的"聚焦输入框"（lib/globalKeys.ts）靠它找。
import { useLayoutEffect, useRef, useState } from "react";
import type { ReactNode } from "react";
import { t } from "../i18n/zh.ts";
import { currentPlatform, isSendKey, keyInputOf, sendHint, useKeybindings } from "../lib/keybindings.ts";
import { useReadOnly } from "../lib/readOnly.ts";
import { Icon } from "./icons.tsx";
import { ErrorBox } from "./ui.tsx";

/** Opening a preview has no delivery receipt. Its owner calls the supplied
 * completion callback only after the corresponding command is accepted. */
export const PREVIEW_ONLY = Symbol("composer-preview");
type Submit = (text: string, complete: () => void) => Promise<unknown>;
export async function submitComposerText(text: string, submit: Submit, clear: () => void) {
  let finished = false;
  const complete = () => {
    if (!finished) clear();
    finished = true;
  };
  if (await submit(text, complete) !== PREVIEW_ONLY) complete();
}

export function Composer({
  placeholder,
  initialText = "",
  onDraftChange,
  disabledReason,
  onSend,
  pending,
  error,
  controls,
  suggestDraft,
  hint,
}: {
  placeholder: string;
  initialText?: string;
  /** Preserve only this composer's private draft when the caller switches context. */
  onDraftChange?: (text: string, submitted?: string) => void;
  /** 不能发送时说明原因（写在输入框里，输入框禁用）。 */
  disabledReason?: string | null;
  onSend: Submit;
  pending: boolean;
  error: unknown;
  /** 输入框下面左边的控件（比如发送方式的 Segmented）。 */
  controls?: ReactNode;
  suggestDraft?: (text: string) => { label: string; value: string } | undefined;
  /** 输入区下面一行小字，默认按发送键写（“Enter 发送 · Shift + Enter 换行”，见 lib/keybindings.ts 的 sendHint）。 */
  hint?: ReactNode;
}) {
  const [text, setText] = useState(initialText);
  const edits = useRef(0);
  const submitting = useRef(false);
  const ref = useRef<HTMLTextAreaElement>(null);
  const sendKeys = useKeybindings().bindings["composer.send"];
  const platform = currentPlatform();
  // 只读模式（lib/readOnly.ts）：不能发消息
  const ro = useReadOnly();
  const reason = disabledReason ?? (ro ? "只读模式：先解锁才能发消息" : null);
  const disabled = !!reason;
  const canSend = !disabled && !pending && text.trim().length > 0;

  // 随内容长高（CSS 里限了最高 200px，再多就在框里滚）
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    el.style.height = "auto";
    el.style.height = `${el.scrollHeight}px`;
  }, [text]);

  const send = async () => {
    if (!canSend || submitting.current) return;
    submitting.current = true;
    try {
      const version = edits.current;
      await submitComposerText(text, onSend, () => {
        if (edits.current !== version) return;
        setText("");
        onDraftChange?.("", text);
      });
    } catch {
      // 错误由 error 显示，保留输入内容。
    } finally { submitting.current = false; }
  };
  const suggestion = canSend ? suggestDraft?.(text) : undefined;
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
            placeholder={reason ?? placeholder}
            aria-label={placeholder}
            disabled={disabled}
            data-composer=""
            onChange={(e) => { edits.current++; setText(e.target.value); onDraftChange?.(e.target.value); }}
            onKeyDown={(e) => {
              if (!isSendKey(keyInputOf(e), sendKeys, platform)) return;
              e.preventDefault();
              // 按住发送键不放：重复的按键不再发，也不换行
              if (!e.repeat) void send();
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
        {suggestion && suggestion.value !== text && <button type="button" className="composer-hint" onClick={() => {
          edits.current++;
          setText(suggestion.value);
          onDraftChange?.(suggestion.value);
          ref.current?.focus();
        }}>{suggestion.label}</button>}
        <div className="composer-hint">{hint ?? sendHint(sendKeys, platform)}</div>
      </div>
    </div>
  );
}
