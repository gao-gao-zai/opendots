// SPDX-License-Identifier: GPL-3.0-or-later
// 入库前脱敏（m1-spec 5.4、D-134 第 4 点）：把已知的密钥值替换成 ‹secret:名字›。
// 一次扫描、长的值优先，替换进去的占位符不会被别的值再替换。少于 4 个字符的值忽略，免得误伤。
// secret.updated 的内容是密文，永远不动。
import type { EventBody } from "@opendots/contracts";

export const SECRET_MIN_LENGTH = 4;

export interface SecretValue {
  name: string;
  value: string;
}

export function secretPlaceholder(name: string): string {
  return `‹secret:${name}›`;
}

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\/-]/g, "\\$&");
}

export interface Redactor {
  /** 实际参与替换的不同值的个数。 */
  readonly size: number;
  text(s: string): string;
  /** 深度替换所有字符串（不动对象的键）；没有变化时返回原对象。 */
  value<T>(v: T): T;
  event(body: EventBody): EventBody;
}

export function createRedactor(values: readonly SecretValue[]): Redactor {
  const byValue = new Map<string, string>();
  for (const { name, value } of values) {
    if (typeof value !== "string" || value.length < SECRET_MIN_LENGTH) continue;
    if (!byValue.has(value)) byValue.set(value, name);
  }
  const sorted = [...byValue.keys()].sort((a, b) => b.length - a.length);
  const re = sorted.length > 0 ? new RegExp(sorted.map(escapeRegExp).join("|"), "g") : null;

  const text = (s: string): string => {
    if (!re || s.length < SECRET_MIN_LENGTH) return s;
    return s.replace(re, (m) => secretPlaceholder(byValue.get(m) ?? "unknown"));
  };

  const value = <T>(v: T): T => {
    if (!re) return v;
    return walk(v) as T;
  };

  const walk = (v: unknown): unknown => {
    if (typeof v === "string") return text(v);
    if (Array.isArray(v)) {
      let changed = false;
      const out = v.map((x) => {
        const y = walk(x);
        if (y !== x) changed = true;
        return y;
      });
      return changed ? out : v;
    }
    if (v !== null && typeof v === "object" && (Object.getPrototypeOf(v) === Object.prototype || Object.getPrototypeOf(v) === null)) {
      let out: Record<string, unknown> | null = null;
      for (const [k, x] of Object.entries(v)) {
        const y = walk(x);
        if (y !== x) {
          out ??= { ...(v as Record<string, unknown>) };
          out[k] = y;
        }
      }
      return out ?? v;
    }
    return v;
  };

  const event = (body: EventBody): EventBody => {
    if (body.type === "secret.updated") return body;
    const p = value(body.payload);
    return p === body.payload ? body : ({ ...body, payload: p } as EventBody);
  };

  return { size: byValue.size, text, value, event };
}

/** 替换事件里所有字符串字段中的密钥值（secret.updated 不动）。 */
export function redactEvent(body: EventBody, values: readonly SecretValue[]): EventBody {
  return createRedactor(values).event(body);
}
