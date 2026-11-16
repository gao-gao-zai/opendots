// SPDX-License-Identifier: GPL-3.0-or-later
// 模型巡检间隔和缓存有效期（m2-spec 5.2，D-143 第 4 点）。
// 网页只从 contracts 引类型（见 status.ts），这里照 contracts/src/cache.ts 另写一份，测试核对两边一致。
import type { ModelRef } from "@opendots/contracts";

/** 巡检间隔的下限（分钟，contracts 的 PATROL_MIN_INTERVAL_MIN）。 */
export const PATROL_MIN_INTERVAL_MIN = 5;
/** 巡检间隔要比缓存有效期短的余量（分钟，contracts 的 CACHE_TTL_MARGIN_MIN）。 */
export const CACHE_TTL_MARGIN_MIN = 5;

/** 模型的缓存有效期（分钟）：Anthropic 60、OpenAI 30，别的不知道（null）。 */
export function cacheTtlMin(model: Pick<ModelRef, "provider">): number | null {
  const p = model.provider.toLowerCase();
  if (p === "anthropic") return 60;
  if (p === "openai") return 30;
  return null;
}

/** 巡检间隔和模型的缓存有效期合不合：null 表示可以，否则是服务端会给的拒绝理由（和 contracts 的同一句）。 */
export function patrolIntervalProblem(intervalMin: number, model: Pick<ModelRef, "provider">): string | null {
  const ttl = cacheTtlMin(model);
  if (ttl === null) return null;
  if (intervalMin > ttl - CACHE_TTL_MARGIN_MIN) {
    return `巡检间隔 ${intervalMin} 分钟太长：这个模型的缓存大约 ${ttl} 分钟，间隔要不超过 ${ttl - CACHE_TTL_MARGIN_MIN} 分钟`;
  }
  return null;
}

export interface PatrolCheck {
  /** error：保存会被拒绝；warn：只是提醒。 */
  level: "error" | "warn";
  text: string;
}

/**
 * 表单上当场给的提示（m2-spec 8.2"超过缓存有效期时当场提示"）。
 * interval 为 null 表示用设置里的默认间隔，这时按默认间隔核对。
 */
export function patrolIntervalCheck(interval: number | null, defaultInterval: number, model: Pick<ModelRef, "provider">): PatrolCheck | null {
  const v = interval ?? defaultInterval;
  if (!Number.isFinite(v)) return { level: "error", text: "巡检间隔请填一个数" };
  if (v < PATROL_MIN_INTERVAL_MIN) return { level: "error", text: `巡检间隔不能小于 ${PATROL_MIN_INTERVAL_MIN} 分钟` };
  const problem = patrolIntervalProblem(v, model);
  if (problem) return { level: "error", text: interval === null ? `设置里的默认间隔不适合这个模型：${problem}` : problem };
  if (cacheTtlMin(model) === null) return { level: "warn", text: "不确定这个模型的缓存多久，间隔太长时每次巡检都要重写缓存" };
  return null;
}
