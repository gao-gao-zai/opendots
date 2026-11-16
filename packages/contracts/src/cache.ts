// SPDX-License-Identifier: GPL-3.0-or-later
// Dot 模型的前缀缓存有效期（m2-spec 5.2，D-143 第 4 点）。巡检间隔必须比它至少短 5 分钟。
import type { ModelRef } from "./entities.ts";

/** 巡检间隔要比缓存有效期短的余量（分钟），留出唤醒和处理的时间。 */
export const CACHE_TTL_MARGIN_MIN = 5;

/**
 * 模型的缓存有效期（分钟）：Anthropic（长缓存）60；OpenAI 30；别的供应商不知道，返回 null（不校验）。
 * 按 pi-ai 的供应商名判断。
 */
export function cacheTtlMin(model: Pick<ModelRef, "provider">): number | null {
  const p = model.provider.toLowerCase();
  if (p === "anthropic") return 60;
  if (p === "openai") return 30;
  return null;
}

/**
 * 巡检间隔和这个模型的缓存有效期合不合：返回 null 表示可以，否则是拒绝的理由。
 * 有效期未知时不校验（网页另外提示）。
 */
export function patrolIntervalProblem(intervalMin: number, model: Pick<ModelRef, "provider">): string | null {
  const ttl = cacheTtlMin(model);
  if (ttl === null) return null;
  if (intervalMin > ttl - CACHE_TTL_MARGIN_MIN) {
    return `巡检间隔 ${intervalMin} 分钟太长：这个模型的缓存大约 ${ttl} 分钟，间隔要不超过 ${ttl - CACHE_TTL_MARGIN_MIN} 分钟`;
  }
  return null;
}
