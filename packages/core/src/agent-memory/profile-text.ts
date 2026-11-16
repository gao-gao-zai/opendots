// SPDX-License-Identifier: GPL-3.0-or-later
// 用户档案的那一节（m3-spec 4.5）：body 原样，空的写一句平台的话。
// 拼进系统提示词时由调用方包成 kind=user_profile 的条目（6.1，renderItem 一律转义）。归 A 块。
import type { UserProfile } from "@opendots/contracts";

export const EMPTY_PROFILE_TEXT = "用户还没有填写档案。";

export function renderProfile(profile: Pick<UserProfile, "body">): string {
  return profile.body.trim() === "" ? EMPTY_PROFILE_TEXT : profile.body;
}
