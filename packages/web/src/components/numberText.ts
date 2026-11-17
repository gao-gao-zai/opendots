// SPDX-License-Identifier: GPL-3.0-or-later
// 数字框里的文字（components/fields.tsx 的 NumberInput）：没在编辑时带千分位（150,000），编辑时是原样的数字；
// 输入的文字怎么读成数（全角数字、逗号都认），上下键怎么加减，超出范围时浏览器提示什么。纯函数，便于测试。
import { t } from "../i18n/zh.ts";

/** fractionDigits：至少写几位小数（花费写成 5.00）；不给时有几位写几位。 */
export function formatNumberText(v: number | null, fractionDigits?: number): string {
  if (v === null || !Number.isFinite(v)) return "";
  return new Intl.NumberFormat("zh-CN", {
    minimumFractionDigits: fractionDigits ?? 0,
    maximumFractionDigits: Math.max(fractionDigits ?? 0, 10),
  }).format(v);
}

/** 编辑时的写法：不带千分位、不补小数位（150000、0.5）。 */
export function rawNumberText(v: number | null): string {
  if (v === null || !Number.isFinite(v)) return "";
  return String(v);
}

/** 全角的数字和符号换成半角，去掉空白（中文输入法下打的“１２，０００”也认）。 */
function normalize(s: string): string {
  return s
    .replace(/[０-９]/g, (c) => String.fromCharCode(c.charCodeAt(0) - 0xfee0))
    .replace(/，/g, ",")
    .replace(/[．。]/g, ".")
    .replace(/－/g, "-")
    .replace(/\s/g, "");
}

/** 框里能不能打这些字：数字、小数点、千分位逗号、负号（和 type=number 一样挡住字母）。 */
export function numberTextAllowed(s: string): boolean {
  return /^[0-9.,_-]*$/.test(normalize(s));
}

/** 读成数：空的是 null（没填）；读不成数的是 NaN（保存前会提示“请填一个数”）。 */
export function parseNumberText(s: string): number | null {
  const x = normalize(s).replace(/[,_]/g, "");
  if (x === "") return null;
  if (!/^-?(\d+\.?\d*|\.\d+)$/.test(x)) return Number.NaN;
  return Number(x);
}

function decimals(n: number): number {
  const s = String(n);
  const i = s.indexOf(".");
  return i < 0 ? 0 : s.length - i - 1;
}

/** 上下键：按步长加减，不越过上下限；没填时从下限（没有下限从 0）开始。 */
export function stepNumber(v: number | null, dir: 1 | -1, o: { step?: number | "any"; min?: number; max?: number }): number {
  const step = typeof o.step === "number" && o.step > 0 ? o.step : 1;
  let next = v === null || !Number.isFinite(v) ? (o.min ?? 0) : v + dir * step;
  next = Number(next.toFixed(Math.max(decimals(step), v === null || !Number.isFinite(v) ? 0 : decimals(v))));
  if (o.min !== undefined && next < o.min) next = o.min;
  if (o.max !== undefined && next > o.max) next = o.max;
  return next;
}

/**
 * 浏览器自己的表单校验要用的提示（setCustomValidity）：和 type=number 的 min、max、整数步长一样挡住提交。
 * 表单带 noValidate 时浏览器不管，问题由页面自己的核对给出。没问题返回空字符串。
 */
export function numberValidity(v: number | null, o: { step?: number | "any"; min?: number; max?: number }): string {
  if (v === null) return "";
  if (!Number.isFinite(v)) return t.settings.numberNaN;
  if (o.min !== undefined && v < o.min) return t.settings.numberMin(formatNumberText(o.min));
  if (o.max !== undefined && v > o.max) return t.settings.numberMax(formatNumberText(o.max));
  if (typeof o.step === "number" && Number.isInteger(o.step) && !Number.isInteger(v)) return t.settings.numberInt;
  return "";
}
