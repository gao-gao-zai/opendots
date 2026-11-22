// SPDX-License-Identifier: GPL-3.0-or-later
// 资料来源与报价口径共用文案；未知价格不能变成零，社区观察不能变成实测。
import type { ModelProfile, ModelRole, PriceCondition } from "@opendots/contracts";

export const MODEL_ROLE_LABELS: Record<ModelRole, string> = { design: "调查设计", implementation: "编码实现", report: "长报告成稿", mechanical: "可核验的重复工作", research: "信息研究" };
export const MODEL_SOURCE_LABELS: Readonly<Record<string, string>> = {
  user_preference: "用户偏好",
  official_claim: "官方自述",
  community_observation: "社区观察",
  local_evaluation: "本地验收",
};

export function modelSourceLabel(kind: string): string {
  return MODEL_SOURCE_LABELS[kind] ?? kind;
}

export function tokenPriceText(value: number | null, currency: string, unit: string): string {
  if (value === null || !Number.isFinite(value)) return "未知";
  const amount = value.toLocaleString("zh-CN", { maximumFractionDigits: 6 });
  return `${currency === "USD" ? "$" : `${currency} `}${amount} / ${unit === "million_tokens" ? "百万 token" : unit}`;
}

export function priceConditionText(c: PriceCondition): string {
  const terms = [c.description,
    c.contextTokensGt !== undefined ? `提示超过 ${c.contextTokensGt.toLocaleString("zh-CN")} token` : null,
    c.startsAt ? `${c.startsAt} 起` : null, c.endsAt ? `截至 ${c.endsAt}` : null,
    c.serviceTier ? `服务档 ${c.serviceTier}` : null, c.region ? `区域 ${c.region}` : null,
    c.weekdays?.length ? `每周${c.weekdays.map((d) => ["日", "一", "二", "三", "四", "五", "六"][d]).join("、")}` : null,
    c.utcHours?.length ? `UTC 时段 ${c.utcHours.join("、")}` : null, c.holidayExclusionCode ? `排除 ${c.holidayExclusionCode} 节假日` : null,
    c.factor !== undefined ? `${c.factor} 倍` : null,
    ...([ ["inputPerM", "输入"], ["outputPerM", "输出"], ["cacheReadPerM", "缓存读"], ["cacheWritePerM", "缓存写"] ] as const).flatMap(([key, name]) => c[key] !== undefined ? [`${name} ${tokenPriceText(c[key]!, "USD", "million_tokens")}`] : []),
  ];
  return terms.filter(Boolean).join(" · ");
}

export function profileOverride(current: ModelProfile, patch: Partial<ModelProfile>, now: string): ModelProfile {
  return { ...current, ...patch, id: current.id, claims: current.claims, origin: "user", createdAt: current.createdAt, updatedAt: now };
}
