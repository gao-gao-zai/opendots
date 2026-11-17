// SPDX-License-Identifier: GPL-3.0-or-later
// 表单字段：带标签和说明的输入框。都是受控组件。
// 两套写法：
// - TextField、TextArea、NumberField、SelectField、CheckField：标签在上、框在下（.field），还没改的表单在用；
// - FormRows 里的 *Row：设置页那种成组的行（样稿 settings.html 的 .set-row）——左边名字和说明，右边控件；
//   数字框 88px、数字右对齐，单位是框外的普通文字；长文字（多行输入）的行上下排。样子在 styles/settings-forms.css。
import { useId } from "react";
import type { ReactNode } from "react";
import { Switch } from "./Controls.tsx";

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

// ---------- 成组的设置行 ----------

/** 一组行：1px 边、12px 圆角，行与行之间一条线。 */
export function FormRows({ children, className }: { children: ReactNode; className?: string }) {
  return <div className={`set-rows${className ? ` ${className}` : ""}`}>{children}</div>;
}

/**
 * 一行：左边名字（htmlFor 指向右边的控件）和一行弱化的说明，右边控件。
 * stacked：上下排（多行输入、长的列表），控件占满一行。
 */
export function FieldRow({
  label,
  hint,
  htmlFor,
  hintId,
  stacked,
  className,
  children,
}: {
  label: ReactNode;
  hint?: ReactNode;
  htmlFor?: string;
  /** 说明的 id（控件用 aria-describedby 指向它）。 */
  hintId?: string;
  stacked?: boolean;
  className?: string;
  children?: ReactNode;
}) {
  const cls = ["set-row", stacked ? "stacked" : "", className ?? ""].filter(Boolean).join(" ");
  return (
    <div className={cls}>
      <div className="lab">
        {htmlFor ? (
          <label className="h" htmlFor={htmlFor}>
            {label}
          </label>
        ) : (
          <div className="h">{label}</div>
        )}
        {hint && (
          <div className="d" id={hintId}>
            {hint}
          </div>
        )}
      </div>
      {children}
    </div>
  );
}

/** 一行里的 id：控件一个、说明一个。 */
function useRowIds(hint: ReactNode): { id: string; hintId: string | undefined } {
  const id = useId();
  return { id, hintId: hint ? `${id}-d` : undefined };
}

/**
 * 数字框：88px、右对齐；prefix（花费的“$”）在框前，unit 在框后（固定宽，一列框的右边对齐）。
 * 空字符串表示"没填"，onChange 收到 null。
 */
export function NumberInput({
  id,
  value,
  onChange,
  min,
  max,
  step,
  placeholder,
  unit,
  prefix,
  ariaLabel,
  describedBy,
}: {
  id?: string;
  value: number | null;
  onChange: (v: number | null) => void;
  min?: number;
  max?: number;
  step?: number | "any";
  placeholder?: string;
  unit?: ReactNode;
  prefix?: ReactNode;
  /** 读屏念的完整名字（比如带着单位的“默认间隔（分钟）”）。 */
  ariaLabel?: string;
  describedBy?: string;
}) {
  return (
    <span className="numctl">
      {prefix && <span className="pre">{prefix}</span>}
      <input
        id={id}
        className="input"
        type="number"
        value={value === null || Number.isNaN(value) ? "" : value}
        min={min}
        max={max}
        step={step}
        placeholder={placeholder}
        aria-label={ariaLabel}
        aria-describedby={describedBy}
        onChange={(e) => onChange(e.target.value === "" ? null : Number(e.target.value))}
      />
      <span className="unit">{unit}</span>
    </span>
  );
}

export function NumberRow({
  label,
  hint,
  ariaLabel,
  ...rest
}: Omit<Parameters<typeof NumberInput>[0], "id" | "describedBy"> & { label: ReactNode; hint?: ReactNode }) {
  const { id, hintId } = useRowIds(hint);
  return (
    <FieldRow label={label} hint={hint} htmlFor={id} hintId={hintId}>
      <NumberInput id={id} describedBy={hintId} ariaLabel={ariaLabel} {...rest} />
    </FieldRow>
  );
}

/** 一行文字：框在右边，宽 280px（wide 时占满剩下的宽度）。 */
export function TextRow({
  label,
  hint,
  value,
  onChange,
  placeholder,
  type = "text",
  required,
  autoComplete,
  maxLength,
  mono,
  wide,
  list,
  ariaLabel,
  children,
}: {
  label: ReactNode;
  hint?: ReactNode;
  value: string;
  onChange: (v: string) => void;
  placeholder?: string;
  type?: "text" | "password";
  required?: boolean;
  autoComplete?: string;
  /** 最多能输入几个字（UTF-16 码元，和服务端的 length 一样算）。 */
  maxLength?: number;
  mono?: boolean;
  wide?: boolean;
  /** 候选（<datalist> 的 id；datalist 放在 children 里）。 */
  list?: string;
  ariaLabel?: string;
  children?: ReactNode;
}) {
  const { id, hintId } = useRowIds(hint);
  return (
    <FieldRow label={label} hint={hint} htmlFor={id} hintId={hintId} className={wide ? "wide" : undefined}>
      <input
        id={id}
        className={`input set-text${mono ? " mono" : ""}`}
        type={type}
        value={value}
        placeholder={placeholder}
        required={required}
        maxLength={maxLength}
        list={list}
        aria-label={ariaLabel}
        aria-describedby={hintId}
        autoComplete={autoComplete ?? "off"}
        spellCheck={false}
        onChange={(e) => onChange(e.target.value)}
      />
      {children}
    </FieldRow>
  );
}

/** 多行文字：名字和说明在上，框占满一行。 */
export function TextAreaRow({
  label,
  hint,
  value,
  onChange,
  rows = 3,
  placeholder,
  mono,
}: {
  label: ReactNode;
  hint?: ReactNode;
  value: string;
  onChange: (v: string) => void;
  rows?: number;
  placeholder?: string;
  mono?: boolean;
}) {
  const { id, hintId } = useRowIds(hint);
  return (
    <FieldRow label={label} hint={hint} htmlFor={id} hintId={hintId} stacked>
      <textarea
        id={id}
        className={mono ? "mono" : undefined}
        value={value}
        rows={rows}
        placeholder={placeholder}
        aria-describedby={hintId}
        onChange={(e) => onChange(e.target.value)}
      />
    </FieldRow>
  );
}

export function SelectRow<T extends string>({
  label,
  hint,
  value,
  onChange,
  options,
  ariaLabel,
}: {
  label: ReactNode;
  hint?: ReactNode;
  value: T;
  onChange: (v: T) => void;
  options: readonly { value: T; label: string }[];
  ariaLabel?: string;
}) {
  const { id, hintId } = useRowIds(hint);
  return (
    <FieldRow label={label} hint={hint} htmlFor={id} hintId={hintId}>
      <select id={id} className="select" value={value} aria-label={ariaLabel} aria-describedby={hintId} onChange={(e) => onChange(e.target.value as T)}>
        {options.map((o) => (
          <option key={o.value} value={o.value}>
            {o.label}
          </option>
        ))}
      </select>
    </FieldRow>
  );
}

/** 开关一行：读屏念的名字就是这一行的名字。 */
export function SwitchRow({
  label,
  hint,
  checked,
  onChange,
  disabled,
}: {
  label: string;
  hint?: ReactNode;
  checked: boolean;
  onChange: (v: boolean) => void;
  disabled?: boolean;
}) {
  return (
    <FieldRow label={label} hint={hint}>
      <Switch checked={checked} onChange={onChange} label={label} disabled={disabled} />
    </FieldRow>
  );
}

/**
 * 勾选或单选一行（绑定的项目、权限上限、运行时机）：整行可点，框在最前面。
 * type="radio" 时给 name。
 */
export function PickRow({
  label,
  hint,
  checked,
  onChange,
  type = "checkbox",
  name,
  monoHint,
}: {
  label: ReactNode;
  hint?: ReactNode;
  checked: boolean;
  onChange: (v: boolean) => void;
  type?: "checkbox" | "radio";
  name?: string;
  /** 说明是路径这类（等宽字）。 */
  monoHint?: boolean;
}) {
  return (
    <label className={`set-row set-pick${checked ? " is-on" : ""}`}>
      <input type={type} name={name} checked={checked} onChange={(e) => onChange(e.target.checked)} />
      <span className="lab">
        <span className="h">{label}</span>
        {hint && <span className={`d${monoHint ? " mono" : ""}`}>{hint}</span>}
      </span>
    </label>
  );
}
