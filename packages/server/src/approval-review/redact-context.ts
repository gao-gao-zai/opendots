// SPDX-License-Identifier: GPL-3.0-or-later
function redactStableText(text: string, redact: (text: string) => string): string {
  const safe = redact(text);
  // 入库与外发还会脱敏；占位符若再被其他密钥命中，不能让排队后的证据悄悄改变。
  if (redact(safe) !== safe) throw new Error("审核上下文脱敏结果不稳定，拒绝本次操作");
  return safe;
}

/** 在序列化前脱敏审核证据；字段名碰撞时拒绝，避免静默覆盖操作参数。 */
export function redactApprovalContext(value: unknown, redact: (text: string) => string): unknown {
  if (typeof value === "string") return redactStableText(value, redact);
  if (Array.isArray(value)) return value.map((entry) => redactApprovalContext(entry, redact));
  if (value !== null && typeof value === "object") {
    const result: Record<string, unknown> = Object.create(null);
    for (const [key, entry] of Object.entries(value)) {
      const safeKey = redactStableText(key, redact);
      if (Object.hasOwn(result, safeKey)) throw new Error("审核上下文脱敏后的字段名冲突，拒绝本次操作");
      result[safeKey] = redactApprovalContext(entry, redact);
    }
    return result;
  }
  return value;
}
