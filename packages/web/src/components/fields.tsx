// SPDX-License-Identifier: GPL-3.0-or-later
// 表单字段：带标签和说明的输入框。都是受控组件。
// 两套写法：
// - TextField、TextArea、NumberField、SelectField、CheckField：标签在上、框在下（.field），还没改的表单在用；
// - FormRows 里的 *Row：设置页那种成组的行（样稿 settings.html 的 .set-row）——左边名字和说明，右边控件；
//   数字框 88px、数字右对齐，单位是框外的普通文字；长文字（多行输入）的行上下排。样子在 styles/settings-forms.css。
//   行可以带 error：一行红字排在这一行最下面，控件标成 aria-invalid（新建表单点了提交才给，见 SettingFields.tsx 的 useSubmitAttempt）。
import { useEffect, useId, useRef, useState } from "react";
import type { ReactNode } from "react";
import { Switch } from "./Controls.tsx";
import { formatNumberText, numberTextAllowed, numberValidity, parseNumberText, rawNumberText, stepNumber } from "./numberText.ts";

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
 * error：这一行没填好的说明，排在这一行最下面（errorId 给控件的 aria-describedby 用）；true 只标出来、不写字（说明在别处）。
 */
export function FieldRow({
  label,
  hint,
  htmlFor,
  hintId,
  error,
  errorId,
  stacked,
  className,
  children,
}: {
  label: ReactNode;
  hint?: ReactNode;
  htmlFor?: string;
  /** 说明的 id（控件用 aria-describedby 指向它）。 */
  hintId?: string;
  error?: ReactNode;
  errorId?: string;
  stacked?: boolean;
  className?: string;
  children?: ReactNode;
}) {
  const cls = ["set-row", stacked ? "stacked" : "", error ? "is-invalid" : "", className ?? ""].filter(Boolean).join(" ");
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
      {error && error !== true && (
        <div className="set-row-msg" id={errorId}>
          {error}
        </div>
      )}
    </div>
  );
}

/** 一行里的 id：控件一个、说明一个、没填好的说明一个；describedBy 是控件的 aria-describedby。 */
function useRowIds(hint: ReactNode, error?: ReactNode): { id: string; hintId: string | undefined; errorId: string | undefined; describedBy: string | undefined } {
  const id = useId();
  const hintId = hint ? `${id}-d` : undefined;
  const errorId = error && error !== true ? `${id}-e` : undefined;
  return { id, hintId, errorId, describedBy: [hintId, errorId].filter(Boolean).join(" ") || undefined };
}

/**
 * 数字框：88px、右对齐；prefix（花费的“$”）在框前，unit 在框后（固定宽，一列框的右边对齐）。
 * 是文字框（inputmode 弹数字键盘）：没在编辑时带千分位（150,000），点进去是原样的数字；上下键按步长加减。
 * 空字符串表示"没填"，onChange 收到 null；读不成数的收到 NaN。
 * min、max、整数步长照旧交给浏览器的表单校验（setCustomValidity），表单带 noValidate 时不管。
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
  fractionDigits,
  ariaLabel,
  describedBy,
  invalid,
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
  /** 至少写几位小数（花费写成 5.00）。 */
  fractionDigits?: number;
  /** 读屏念的完整名字（比如带着单位的“默认间隔（分钟）”）。 */
  ariaLabel?: string;
  describedBy?: string;
  invalid?: boolean;
}) {
  const ref = useRef<HTMLInputElement>(null);
  // 正在编辑时框里的原文；null 表示没在编辑，显示带千分位的值
  const [draft, setDraft] = useState<string | null>(null);
  const range = { min, max, step };
  const validity = numberValidity(value, range);
  useEffect(() => {
    ref.current?.setCustomValidity(validity);
  }, [validity]);
  const integer = typeof step === "number" && Number.isInteger(step);
  const set = (text: string, v: number | null) => {
    setDraft(text);
    onChange(v);
  };
  return (
    <span className="numctl">
      {prefix && <span className="pre">{prefix}</span>}
      <input
        ref={ref}
        id={id}
        className="input"
        type="text"
        inputMode={integer ? "numeric" : "decimal"}
        role="spinbutton"
        autoComplete="off"
        spellCheck={false}
        value={draft ?? formatNumberText(value, fractionDigits)}
        placeholder={placeholder}
        aria-label={ariaLabel}
        aria-describedby={describedBy}
        aria-valuemin={min}
        aria-valuemax={max}
        aria-valuenow={value !== null && Number.isFinite(value) ? value : undefined}
        aria-invalid={invalid || undefined}
        onFocus={() => setDraft(rawNumberText(value))}
        onBlur={() => setDraft(null)}
        onChange={(e) => {
          const text = e.target.value;
          if (numberTextAllowed(text)) set(text, parseNumberText(text));
        }}
        onKeyDown={(e) => {
          if (e.key !== "ArrowUp" && e.key !== "ArrowDown") return;
          e.preventDefault();
          const next = stepNumber(value, e.key === "ArrowUp" ? 1 : -1, range);
          set(rawNumberText(next), next);
        }}
      />
      <span className="unit">{unit}</span>
    </span>
  );
}

export function NumberRow({
  label,
  hint,
  error,
  ariaLabel,
  ...rest
}: Omit<Parameters<typeof NumberInput>[0], "id" | "describedBy" | "invalid"> & { label: ReactNode; hint?: ReactNode; error?: ReactNode }) {
  const { id, hintId, errorId, describedBy } = useRowIds(hint, error);
  return (
    <FieldRow label={label} hint={hint} htmlFor={id} hintId={hintId} error={error} errorId={errorId}>
      <NumberInput id={id} describedBy={describedBy} invalid={!!error} ariaLabel={ariaLabel} {...rest} />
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
  error,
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
  /** 没填好的说明（见 FieldRow）。 */
  error?: ReactNode;
  children?: ReactNode;
}) {
  const { id, hintId, errorId, describedBy } = useRowIds(hint, error);
  return (
    <FieldRow label={label} hint={hint} htmlFor={id} hintId={hintId} error={error} errorId={errorId} className={wide ? "wide" : undefined}>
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
        aria-describedby={describedBy}
        aria-invalid={error ? true : undefined}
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
  error,
}: {
  label: ReactNode;
  hint?: ReactNode;
  value: string;
  onChange: (v: string) => void;
  rows?: number;
  placeholder?: string;
  mono?: boolean;
  /** 没填好的说明（见 FieldRow）。 */
  error?: ReactNode;
}) {
  const { id, hintId, errorId, describedBy } = useRowIds(hint, error);
  return (
    <FieldRow label={label} hint={hint} htmlFor={id} hintId={hintId} error={error} errorId={errorId} stacked>
      <textarea
        id={id}
        className={mono ? "mono" : undefined}
        value={value}
        rows={rows}
        placeholder={placeholder}
        aria-describedby={describedBy}
        aria-invalid={error ? true : undefined}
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
  disabled,
  error,
}: {
  label: ReactNode;
  hint?: ReactNode;
  value: T;
  onChange: (v: T) => void;
  options: readonly { value: T; label: string }[];
  ariaLabel?: string;
  disabled?: boolean;
  /** 没填好的说明（见 FieldRow）。 */
  error?: ReactNode;
}) {
  const { id, hintId, errorId, describedBy } = useRowIds(hint, error);
  return (
    <FieldRow label={label} hint={hint} htmlFor={id} hintId={hintId} error={error} errorId={errorId}>
      <select
        id={id}
        className="select"
        value={value}
        disabled={disabled}
        aria-label={ariaLabel}
        aria-describedby={describedBy}
        aria-invalid={error ? true : undefined}
        onChange={(e) => onChange(e.target.value as T)}
      >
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
  className,
  disabled,
}: {
  label: ReactNode;
  hint?: ReactNode;
  checked: boolean;
  onChange: (v: boolean) => void;
  type?: "checkbox" | "radio";
  name?: string;
  /** 说明是路径这类（等宽字）。 */
  monoHint?: boolean;
  /** 加在这一行上（比如选中“完全访问”时说明用红字的 set-pick-danger）。 */
  className?: string;
  /** 不能选（置灰，说明里写原因）：Dot 的大脑里用不了的条目。 */
  disabled?: boolean;
}) {
  return (
    <label className={`set-row set-pick${checked ? " is-on" : ""}${disabled ? " is-disabled" : ""}${className ? ` ${className}` : ""}`}>
      <input type={type} name={name} checked={checked} disabled={disabled} onChange={(e) => onChange(e.target.checked)} />
      <span className="lab">
        <span className="h">{label}</span>
        {hint && <span className={`d${monoHint ? " mono" : ""}`}>{hint}</span>}
      </span>
    </label>
  );
}
