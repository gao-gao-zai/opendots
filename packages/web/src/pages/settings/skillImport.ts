// SPDX-License-Identifier: GPL-3.0-or-later
/** 导入的是文本资源，标识只指包内文件，不解析本机路径或地址。服务端仍校验完整清单与哈希。 */
export interface SkillResourceDraft {
  id: string;
  content: string;
}

export function skillResourceProblem(id: string): string | null {
  const name = id.trim();
  if (!name) return "请填写资源在包内的标识";
  if (name.length > 240 || !/^[A-Za-z0-9._/-]+$/.test(name) || name.toLowerCase() === "skill.md" || name.split("/").some((part) => ["..", ".", "__proto__", "constructor", "prototype", ""].includes(part))) return "资源标识应是包内相对路径，例如 references/design.md，且不能覆盖 SKILL.md";
  if (/\.(sh|bash|zsh|fish|ps1|psm1|bat|cmd|py|rb|js|mjs|cjs|ts|exe|com|wasm|dll|so)$/i.test(name)) return "当前仅支持说明和参考资料，不支持执行脚本";
  return null;
}

export function skillResourcesProblems(resources: readonly SkillResourceDraft[]): string[] {
  const issues = resources.flatMap((r) => {
    const problem = skillResourceProblem(r.id);
    return problem ? [problem] : [];
  });
  const ids = resources.map((r) => r.id.trim());
  if (new Set(ids).size !== ids.length) issues.push("资源标识不能重复");
  return issues;
}
