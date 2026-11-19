// SPDX-License-Identifier: GPL-3.0-or-later
// 入库前脱敏（m1-spec 5.4、D-134 第 4 点）：把已知的密钥值替换成 ‹secret:名字›。
// 一次扫描、长的值优先，替换进去的占位符不会被别的值再替换。少于 4 个字符的值忽略，免得误伤。
// secret.updated 的内容是密文，永远不动。
// 清除泄露时另认截断说明前面的半截值（RedactorOptions.clippedSuffixes）。
// 里程碑 5（m5-spec 5.8）：另外按模式认平台的令牌（odt_、ods_），不管密钥库里有没有值，一律换成 ‹secret:api-token›。
import type { EventBody } from "@opendots/contracts";

export const SECRET_MIN_LENGTH = 4;

export interface SecretValue {
  name: string;
  value: string;
}

export function secretPlaceholder(name: string): string {
  return `‹secret:${name}›`;
}

/** 平台令牌在占位符里的名字。 */
export const PLATFORM_TOKEN_NAME = "api-token";

/**
 * 平台的令牌（m5-spec 5.1、5.8）：外部程序的长期令牌 odt_、事件流的临时凭证 ods_，后跟 32 字节随机数的 base64url（43 个字符）。
 * 只核后面：紧跟着的不能再是 base64url 字符，免得误伤更长的串。前面不限：URL 编码的 `%20`、JSON 里的 `\u0020`、
 * 查询串的 `%3D` 都以字母数字结尾，挨着令牌也得换掉（审查 D-HTTP-3）；多换一点比漏掉好。
 */
const PLATFORM_TOKEN_RE = /(?:odt|ods)_[A-Za-z0-9_-]{43}(?![A-Za-z0-9_-])/g;
const PLATFORM_TOKEN_MIN_LENGTH = 4 + 43;

/** 只换平台令牌（createRedactor 的 text 已经包含这一步）。 */
export function redactPlatformTokens(s: string): string {
  if (s.length < PLATFORM_TOKEN_MIN_LENGTH || (!s.includes("odt_") && !s.includes("ods_"))) return s;
  return s.replace(PLATFORM_TOKEN_RE, secretPlaceholder(PLATFORM_TOKEN_NAME));
}

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\/-]/g, "\\$&");
}

export interface Redactor {
  /** 实际参与替换的不同值的个数（不含按模式认的平台令牌）。 */
  readonly size: number;
  text(s: string): string;
  /** 深度替换所有字符串（不动对象的键）；没有变化时返回原对象。 */
  value<T>(v: T): T;
  event(body: EventBody): EventBody;
}

export interface RedactorOptions {
  /**
   * 截断说明（比如压缩种子里用户原话末尾的"后面省略"，dot/compaction/prepare.ts 的 USER_MESSAGE_TRUNCATED_SUFFIX）。
   * 文字里每处说明紧挨着的前面，如果是某个值的开头一段（至少 SECRET_MIN_LENGTH 个字、不是整个值），这一段也换成占位符：
   * 截断时把一个值截成了半截，只认完整值的替换认不出它（审查 leak-seed-clip-partial-value）。只在清除泄露时用。
   */
  clippedSuffixes?: readonly string[];
}

export function createRedactor(values: readonly SecretValue[], opts: RedactorOptions = {}): Redactor {
  const byValue = new Map<string, string>();
  for (const { name, value } of values) {
    if (typeof value !== "string" || value.length < SECRET_MIN_LENGTH) continue;
    if (!byValue.has(value)) byValue.set(value, name);
  }
  const sorted = [...byValue.keys()].sort((a, b) => b.length - a.length);
  const re = sorted.length > 0 ? new RegExp(sorted.map(escapeRegExp).join("|"), "g") : null;

  const suffixes = (opts.clippedSuffixes ?? []).filter((x) => x.length > 0);

  /** head 末尾是哪个值的开头一段：返回这一段的起点和值的名字（最长的一段优先），没有时 null。 */
  const clippedPrefixAt = (head: string): { start: number; name: string } | null => {
    let best: { start: number; name: string } | null = null;
    for (const v of sorted) {
      const lo = Math.max(0, head.length - (v.length - 1));
      const hi = head.length - SECRET_MIN_LENGTH;
      if (best && best.start <= lo) continue;
      for (let j = lo; j <= hi; j++) {
        if (best && j >= best.start) break;
        if (head.charCodeAt(j) === v.charCodeAt(0) && v.startsWith(head.slice(j))) {
          best = { start: j, name: byValue.get(v) ?? "unknown" };
          break;
        }
      }
    }
    return best;
  };

  /** 截断说明前面的半截值换成占位符（从后往前处理，前面的位置不变）。 */
  const clippedTails = (s: string): string => {
    let out = s;
    for (const suffix of suffixes) {
      let at = out.lastIndexOf(suffix);
      while (at >= SECRET_MIN_LENGTH) {
        const hit = clippedPrefixAt(out.slice(0, at));
        if (hit) out = `${out.slice(0, hit.start)}${secretPlaceholder(hit.name)}${out.slice(at)}`;
        const prev = hit ? hit.start : at;
        at = prev > 0 ? out.lastIndexOf(suffix, prev - 1) : -1;
      }
    }
    return out;
  };

  const text = (s: string): string => {
    if (s.length < SECRET_MIN_LENGTH) return s;
    if (!re) return redactPlatformTokens(s);
    const full = s.replace(re, (m) => secretPlaceholder(byValue.get(m) ?? "unknown"));
    return redactPlatformTokens(suffixes.length > 0 ? clippedTails(full) : full);
  };

  // 没有已知的值也要走一遍：平台令牌按模式认（m5-spec 5.8）。
  const value = <T>(v: T): T => walk(v) as T;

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
