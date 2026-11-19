// SPDX-License-Identifier: GPL-3.0-or-later
// 小的通用组件：状态、时间、编号、错误、折叠、确认按钮。样子在 styles/base.css。
import { Fragment, useEffect, useState } from "react";
import type { ReactNode } from "react";
import { ApiRequestError } from "../api/client.ts";
import { formatTime, shortId } from "../lib/format.ts";
import { READ_ONLY_TITLE, useReadOnly } from "../lib/readOnly.ts";
import { t } from "../i18n/zh.ts";
import { StatusDot } from "./Status.tsx";

/** 旧写法，等于 <StatusDot status={status} label={text} title={title} />（圆点 + 文字）。新代码直接用 StatusDot。 */
export function StatusBadge({ status, text, title }: { status: string; text: string; title?: string }) {
  return <StatusDot status={status} label={text} title={title} />;
}

/** 时间："今天 09:57""11月16日 20:40"（lib/format.ts 的 formatTime，不写秒）；悬停看带秒的完整时间。 */
export function Time({ iso }: { iso: string | null | undefined }) {
  if (!iso) return <span className="muted">—</span>;
  return (
    <time dateTime={iso} title={new Date(iso).toLocaleString("zh-CN")}>
      {formatTime(iso)}
    </time>
  );
}

export function Id({ id }: { id: string | null | undefined }) {
  if (!id) return <span className="muted">—</span>;
  return (
    <code className="muted" title={id}>
      {shortId(id)}
    </code>
  );
}

/** 一行元信息：跳过空的部分，用“ · ”隔开。 */
export function MetaLine({ parts }: { parts: ReactNode[] }) {
  const shown = parts.filter((p) => p !== null && p !== undefined && p !== false && p !== "");
  return (
    <span className="muted small">
      {shown.map((p, i) => (
        <Fragment key={i}>
          {i > 0 && " · "}
          {p}
        </Fragment>
      ))}
    </span>
  );
}

export function Loading({ what }: { what?: string }) {
  return <div className="empty">{what ?? t.common.loading}</div>;
}

export function Empty({ children }: { children?: ReactNode }) {
  return <div className="empty">{children ?? t.common.empty}</div>;
}

/** 服务端错误按 { code, message, details } 显示。 */
export function ErrorBox({ error }: { error: unknown }) {
  if (!error) return null;
  if (error instanceof ApiRequestError) {
    const details = error.details;
    return (
      <div className="error-box" role="alert">
        <span className="code">{error.code}</span>
        {error.message}
        {details !== undefined && details !== null && (
          <JsonFold value={details} summary="详情" />
        )}
      </div>
    );
  }
  return (
    <div className="error-box" role="alert">
      {error instanceof Error ? error.message : String(error)}
    </div>
  );
}

export function Fold({
  summary,
  children,
  open,
  className,
}: {
  summary: ReactNode;
  children: ReactNode;
  open?: boolean;
  className?: string;
}) {
  return (
    <details className={`fold ${className ?? ""}`} open={open}>
      <summary>{summary}</summary>
      <div className="fold-body">{children}</div>
    </details>
  );
}

export function prettyJson(value: unknown): string {
  try {
    return JSON.stringify(value, null, 2) ?? String(value);
  } catch {
    return String(value);
  }
}

export function JsonFold({ value, summary }: { value: unknown; summary?: ReactNode }) {
  return (
    <Fold summary={summary ?? t.common.showJson}>
      <pre>{prettyJson(value)}</pre>
    </Fold>
  );
}

/** 两步确认：第一次点变成"确认…"，3 秒内再点才执行。 */
export function ConfirmButton({
  children,
  confirmText,
  onConfirm,
  disabled,
  className,
}: {
  children: ReactNode;
  confirmText: ReactNode;
  onConfirm: () => void;
  disabled?: boolean;
  className?: string;
}) {
  const [armed, setArmed] = useState(false);
  const ro = useReadOnly();
  useEffect(() => {
    if (!armed) return;
    const h = window.setTimeout(() => setArmed(false), 3000);
    return () => window.clearTimeout(h);
  }, [armed]);
  return (
    <button
      type="button"
      className={`danger ${armed ? "armed" : ""} ${className ?? ""}`}
      disabled={disabled || ro}
      title={ro ? READ_ONLY_TITLE : undefined}
      onClick={() => {
        if (armed) {
          setArmed(false);
          onConfirm();
        } else setArmed(true);
      }}
    >
      {armed ? confirmText : children}
    </button>
  );
}
