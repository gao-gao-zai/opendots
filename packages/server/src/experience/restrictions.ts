// SPDX-License-Identifier: GPL-3.0-or-later
/** Recognize only complete restrictions in a direct owner statement. Never infer an approval. */
export const restrictionLabels = {
  offline_tests: "只运行离线测试", no_network: "禁止新增联网", no_publish: "禁止发布、部署或合并",
  no_write: "禁止写入文件", no_config: "禁止修改配置", no_install: "禁止安装软件",
  no_cost: "禁止新增费用", require_checks: "必须完成检查，不得跳过",
} as const;
export type RestrictionCode = keyof typeof restrictionLabels;

export function directRestrictions(raw: string): RestrictionCode[] {
  const text = raw.trim();
  // Quotes, copied materials and hypothetical statements cannot change the current constraints.
  if (!text || /[「」“”"'‘’\x60]|^(?:>|例如|示例|举例|引用|假设|如果|假如|他说|她说|文档|用户说)/u.test(text)) return [];
  const parts = text.split(/[，,。；;\n]/u).map(p => p.trim());
  const result = new Set<RestrictionCode>();
  for (const part of parts) {
    const prefix = "^(?:(?:以后|今后|这轮|本轮|这次|本次|这个项目|该项目|当前项目|当前工作|本项目|请|先|暂时|也|仍然|继续|都)\\s*)*";
    if (new RegExp(prefix + "(?:仅|只)(?:能|允许)?(?:运行|跑|做)?离线测试[！!？?]?$", "u").test(part)) {
      result.add("offline_tests"); result.add("no_network");
    }
    if (!new RegExp(prefix + "(?:不要|别|禁止|不得|不许|不再|不允许)", "u").test(part)) continue;
    // A request to explain a prohibition is a question, not a new instruction.
    if (/[?？]|怎么|如何|为什么|解释|说明|意味着|有什么/u.test(part)) continue;
    if (/联网|上网|外部查询/u.test(part)) result.add("no_network");
    if (/发布|部署|合并/u.test(part)) result.add("no_publish");
    if (/写(?:入)?文件|改(?:动)?文件|修改文件/u.test(part)) result.add("no_write");
    if (/(?:改|修改|更改|变更)配置|(?:改|修改)设置/u.test(part)) result.add("no_config");
    if (/安装/u.test(part)) result.add("no_install");
    if (/费用|付费|花钱/u.test(part)) result.add("no_cost");
    if (/跳过.*(?:检查|测试)|免.*(?:检查|测试)/u.test(part)) result.add("require_checks");
  }
  return [...result].sort();
}
