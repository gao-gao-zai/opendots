// SPDX-License-Identifier: GPL-3.0-or-later
import { DEFAULT_SKILL_IDS, type Dot, type SkillPackage } from "@opendots/contracts";
import type { HandlerMap } from "../decide.ts";
import type { StateView } from "../state.ts";
import { builtinSkillPackages, normalizeSkillPackage, skillPackageContentHash } from "../skill-catalog.ts";
import { builtinModelProfiles } from "../model-catalog.ts";
import { must, reject } from "./helpers.ts";

export function validateDotSkills(view: StateView, ids: readonly string[]): string[] {
  const unique = [...new Set(ids)];
  if (unique.length > 32) reject("limit_exceeded", "最多启用 32 个 Skill");
  for (const id of unique) if (!DEFAULT_SKILL_IDS.includes(id) && !view.find("skillPackages", { skillId: id }).length) reject("not_found", `Skill ${id} 尚未安装`);
  return unique;
}

/** Exact content is copied into the session; later installs/toggles never mutate it. */
export function skillSnapshotForDot(view: StateView, dot: Pick<Dot, "skillIds" | "role">): SkillPackage[] {
  const all = view.find("skillPackages", {});
  return dot.skillIds.flatMap((id) => {
    const pkg = all.filter((p) => p.skillId === id && p.roles.includes(dot.role))
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt) || b.version.localeCompare(a.version, "en", { numeric: true }) || a.id.localeCompare(b.id))[0];
    if (!pkg || !pkg.enabled || skillPackageContentHash(pkg) !== pkg.contentHash) return [];
    return [JSON.parse(JSON.stringify(pkg)) as SkillPackage];
  });
}

export const skillsModelHandlers: Pick<HandlerMap, "catalog.ensure_builtin" | "skill.install" | "skill.set_enabled" | "model_profile.upsert" | "model_profile.delete"> = {
  "catalog.ensure_builtin"(d, cmd) {
    if (cmd.actor !== "startup") reject("forbidden", "内置资料只能由平台启动时初始化");
    let added = 0;
    for (const pkg of builtinSkillPackages(d.now)) {
      if (d.get("skillPackages", pkg.id)) continue;
      const previous = d.find("skillPackages", { skillId: pkg.skillId }, { orderBy: "createdAt", desc: true });
      const enabled = previous.length ? previous[0]!.enabled && !previous.some((p) => p.source === "imported") : pkg.enabled;
      d.put("skillPackages", { ...pkg, enabled }); added++;
    }
    for (const profile of builtinModelProfiles(d.now)) if (!d.get("modelProfiles", profile.id)) { d.put("modelProfiles", profile); added++; }
    if (!added) d.emit({ type: "timer.skipped", payload: { commandType: cmd.body.type, objectId: "builtin-catalog", reason: "已初始化，保留用户选择" } });
    d.result = { added };
  },
  "skill.install"(d, cmd) {
    if (cmd.actor !== "user") reject("forbidden", "只有用户能安装 Skill");
    if (cmd.body.payload.package.source === "builtin") reject("forbidden", "导入包不能标记为内置 Skill");
    let pkg: SkillPackage;
    try { pkg = normalizeSkillPackage(cmd.body.payload.package, d.now); }
    catch (e) { reject("bad_request", e instanceof Error ? e.message : "Skill 包校验失败"); }
    const existing = d.find("skillPackages", { skillId: pkg.skillId, version: pkg.version });
    if (existing.some((p) => p.contentHash !== pkg.contentHash)) reject("conflict", "这个 Skill 版本已存在且内容不同，请使用新的版本号");
    const old = d.get("skillPackages", pkg.id);
    d.put("skillPackages", old ? { ...old, enabled: pkg.enabled, updatedAt: d.now } : pkg);
    d.result = { id: pkg.id, skillId: pkg.skillId, version: pkg.version };
  },
  "skill.set_enabled"(d, cmd) {
    const pkg = must(d, "skillPackages", cmd.body.payload.id, "Skill 版本");
    d.put("skillPackages", { ...pkg, enabled: cmd.body.payload.enabled, updatedAt: d.now });
    d.result = { id: pkg.id, enabled: cmd.body.payload.enabled };
  },
  "model_profile.upsert"(d, cmd) {
    if (cmd.body.payload.profile.origin === "builtin") reject("forbidden", "用户资料不能冒充内置来源");
    const profile = cmd.body.payload.profile;
    const old = d.get("modelProfiles", profile.id);
    d.put("modelProfiles", { ...profile, origin: "user", createdAt: old?.createdAt ?? d.now, updatedAt: d.now });
    d.result = { id: profile.id };
  },
  "model_profile.delete"(d, cmd) {
    const profile = must(d, "modelProfiles", cmd.body.payload.id, "模型资料");
    // A disabled user tombstone prevents startup from reinstalling a deleted builtin.
    if (builtinModelProfiles(d.now).some((p) => p.id === profile.id)) d.put("modelProfiles", { ...profile, enabled: false, origin: "user", updatedAt: d.now });
    else d.emit({ type: "model_profile.deleted", payload: { id: profile.id } });
    d.result = { id: profile.id, deleted: true };
  },
};

export function validateSessionSkillSnapshot(view: StateView, dot: Pick<Dot, "skillIds" | "role">, snapshot: SkillPackage[]): SkillPackage[] {
  const expected = skillSnapshotForDot(view, dot);
  if (snapshot.length !== expected.length || snapshot.some((p, i) => p.id !== expected[i]?.id || p.contentHash !== expected[i]?.contentHash || p.source !== expected[i]?.source || skillPackageContentHash(p) !== p.contentHash)) {
    reject("conflict", "生成会话期间 Skill 选择或内容已改变，请重新生成会话");
  }
  return JSON.parse(JSON.stringify(snapshot)) as SkillPackage[];
}
