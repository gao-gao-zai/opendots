// SPDX-License-Identifier: GPL-3.0-or-later
// 确认框（base.css 的 dialog.dialog）：危险的、不能撤回的操作先问一句。红色只出现在这里（confirmVariant="danger"）。
// 用浏览器自带的 <dialog>：焦点关在框里，Esc 等于取消。
import { useEffect, useRef } from "react";
import type { ReactNode } from "react";
import { t } from "../i18n/zh.ts";
import { Button } from "./Button.tsx";
import type { ButtonVariant } from "./Button.tsx";
import { ErrorBox } from "./ui.tsx";

export function ConfirmDialog({
  open,
  title,
  children,
  confirmLabel,
  cancelLabel = t.common.cancel,
  confirmVariant = "danger",
  pending,
  confirmDisabled,
  error,
  onConfirm,
  onCancel,
}: {
  open: boolean;
  title: ReactNode;
  /** 说明这一下会怎样。 */
  children?: ReactNode;
  confirmLabel: ReactNode;
  cancelLabel?: ReactNode;
  /** 默认红色（停止、删除、取消任务单）；不危险的确认用 primary。 */
  confirmVariant?: Extract<ButtonVariant, "danger" | "primary">;
  /** 正在执行：确认键禁用。 */
  pending?: boolean;
  /** 框里的内容还没填好（口令没输两遍这类）：确认键禁用。 */
  confirmDisabled?: boolean;
  /** 执行失败时显示在框里（框不关）。 */
  error?: unknown;
  onConfirm: () => void;
  onCancel: () => void;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    const d = ref.current;
    if (!d) return;
    if (open && !d.open) d.showModal();
    else if (!open && d.open) d.close();
  }, [open]);
  return (
    <dialog
      ref={ref}
      className="dialog"
      onCancel={(e) => {
        e.preventDefault();
        onCancel();
      }}
    >
      <h2>{title}</h2>
      {children && <div className="dialog-body">{children}</div>}
      {error ? <ErrorBox error={error} /> : null}
      <div className="dialog-actions">
        {/* 焦点先落在“取消”上：误按回车不会执行危险操作 */}
        <Button viewOnly onClick={onCancel} autoFocus>
          {cancelLabel}
        </Button>
        <Button variant={confirmVariant} disabled={pending || confirmDisabled} onClick={onConfirm}>
          {confirmLabel}
        </Button>
      </div>
    </dialog>
  );
}
