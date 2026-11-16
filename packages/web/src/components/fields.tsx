// SPDX-License-Identifier: GPL-3.0-or-later
// 表单字段：带标签和说明的输入框。都是受控组件。
import type { ReactNode } from "react";

interface Base {
  label: ReactNode;
  hint?: ReactNode;
}

export function TextField({
  label,
  hint,
  value,
  onChange,
  placeholder,
  type = "text",
  required,
  autoComplete,
  maxLength,
}: Base & {
  value: string;
  onChange: (v: string) => void;
  placeholder?: string;
  type?: "text" | "password";
  required?: boolean;
  autoComplete?: string;
  /** 最多能输入几个字（UTF-16 码元，和服务端的 length 一样算）。 */
  maxLength?: number;
}) {
  return (
    <label className="field">
      <span>{label}</span>
      <input
        type={type}
        value={value}
        placeholder={placeholder}
        required={required}
        maxLength={maxLength}
        autoComplete={autoComplete ?? "off"}
        spellCheck={false}
        onChange={(e) => onChange(e.target.value)}
      />
      {hint && <small>{hint}</small>}
    </label>
  );
}

export function TextArea({
  label,
  hint,
  value,
  onChange,
  rows = 3,
  placeholder,
  mono,
}: Base & { value: string; onChange: (v: string) => void; rows?: number; placeholder?: string; mono?: boolean }) {
  return (
    <label className="field">
      <span>{label}</span>
      <textarea
        className={mono ? "mono" : undefined}
        value={value}
        rows={rows}
        placeholder={placeholder}
        onChange={(e) => onChange(e.target.value)}
      />
      {hint && <small>{hint}</small>}
    </label>
  );
}

/** 数字。空字符串表示"没填"，由 onChange 收到 null。 */
export function NumberField({
  label,
  hint,
  value,
  onChange,
  min,
  max,
  step,
  placeholder,
}: Base & {
  value: number | null;
  onChange: (v: number | null) => void;
  min?: number;
  max?: number;
  step?: number | "any";
  placeholder?: string;
}) {
  return (
    <label className="field">
      <span>{label}</span>
      <input
        type="number"
        value={value === null || Number.isNaN(value) ? "" : value}
        min={min}
        max={max}
        step={step}
        placeholder={placeholder}
        onChange={(e) => onChange(e.target.value === "" ? null : Number(e.target.value))}
      />
      {hint && <small>{hint}</small>}
    </label>
  );
}

export function SelectField<T extends string>({
  label,
  hint,
  value,
  onChange,
  options,
}: Base & { value: T; onChange: (v: T) => void; options: readonly { value: T; label: string }[] }) {
  return (
    <label className="field">
      <span>{label}</span>
      <select value={value} onChange={(e) => onChange(e.target.value as T)}>
        {options.map((o) => (
          <option key={o.value} value={o.value}>
            {o.label}
          </option>
        ))}
      </select>
      {hint && <small>{hint}</small>}
    </label>
  );
}

export function CheckField({ label, hint, checked, onChange }: Base & { checked: boolean; onChange: (v: boolean) => void }) {
  return (
    <label className="check">
      <input type="checkbox" checked={checked} onChange={(e) => onChange(e.target.checked)} />
      <span>
        {label}
        {hint && (
          <>
            <br />
            <small className="muted">{hint}</small>
          </>
        )}
      </span>
    </label>
  );
}
