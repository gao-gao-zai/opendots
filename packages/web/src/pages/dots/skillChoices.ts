// SPDX-License-Identifier: GPL-3.0-or-later
import type { DotRole, SkillPackage } from "@opendots/contracts";

/** 与会话绑定规则一致，每种方法展示当前启用且适用于身份的最新版本。 */
export function selectableDotSkills(packages: readonly SkillPackage[], role: DotRole): SkillPackage[] {
  const sorted = packages.filter((s) => s.enabled && s.roles.includes(role)).sort((a, b) => b.createdAt.localeCompare(a.createdAt) || b.version.localeCompare(a.version, "en", { numeric: true }) || a.id.localeCompare(b.id));
  return sorted.filter((s, i) => sorted.findIndex((p) => p.skillId === s.skillId) === i);
}
