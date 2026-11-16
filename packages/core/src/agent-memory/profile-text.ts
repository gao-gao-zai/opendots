// SPDX-License-Identifier: GPL-3.0-or-later
// 用户档案的那一节（m3-spec 4.5）：body 原样，空的写一句平台的话。
// 拼进系统提示词时由调用方包成 kind=user_profile 的条目（6.1，renderItem 一律转义）。归 A 块。
import type { DeliverySource, UserProfile } from "@opendots/contracts";

export const EMPTY_PROFILE_TEXT = "用户还没有填写档案。";

export function renderProfile(profile: Pick<UserProfile, "body">): string {
  return profile.body.trim() === "" ? EMPTY_PROFILE_TEXT : profile.body;
}

/**
 * 档案条目标谁写的（m3-spec 5.3）：按最后保存的人。总 Dot 最后改的标 `source=dot from_dot=<总 Dot>`；
 * 你最后保存的（含"确认档案"）和还没人写过的标 `source=user`。系统提示词那一节（6.1）和档案投递（6.3）都用它，两处一样。
 */
export function profileItemSource(profile: Pick<UserProfile, "updatedBy" | "updatedByDotId">): {
  source: DeliverySource;
  attrs: Record<string, string>;
} {
  if (profile.updatedBy === "dot" && profile.updatedByDotId) return { source: "dot", attrs: { from_dot: profile.updatedByDotId } };
  return { source: "user", attrs: {} };
}
