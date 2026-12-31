// SPDX-License-Identifier: GPL-3.0-or-later
import { ConfigEdit } from "./config-import.ts";
import { requestedConfigChange } from "./config-changes.ts";
export const BUILTIN_AGENT_ALIASES = ["轻量助手", "轻量级agent", "轻量agent", "轻量级助手", "内置agent", "内置助手", "内置智能体", "builtin agent"] as const;
/** Static help: never reads tasks, current values or credentials. */
export function settingsHelpTopic(text: string): "builtin-agent" | undefined {
  const normalized = text.normalize("NFKC").toLowerCase().replace(/\s+/gu, "");
  return BUILTIN_AGENT_ALIASES.some(alias => normalized.includes(alias.replace(/\s+/gu, ""))) ? "builtin-agent" : undefined;
}
/** Data only, never approval: explicit single-field requests or a single JSON object. */
export function configDraftFromText(text: string): ConfigEdit | undefined {
  if (text.length > 16000) return;
  const raw = text.trim();
  // A guide or charter may itself contain instructions and prohibitions.
  // Only the complete strict object is a draft, never its surrounding prose.
  if (raw.startsWith("{")) {
    try { return ConfigEdit.safeParse(JSON.parse(raw)).data; } catch { return; }
  }
  if (/(?:先不改|不修改|不要|别|暂不|禁止|不得|如果|假如|例如|示例)/u.test(raw)) return;
  const parsed = requestedConfigChange(raw);
  if (parsed) return ConfigEdit.safeParse(parsed).data;
  const model = /^(?:请)?(?:帮我)?(?:把|将)?\s*(?:codex\.defaultModel|Codex\s*默认模型)\s*(?:改为|改成|设为|设置为)\s*([A-Za-z0-9][A-Za-z0-9_./:+-]*|清空|null)[。!！]?$/iu.exec(raw);
  if (model) return ConfigEdit.safeParse({ field: "codex.defaultModel", value: ["清空", "null"].includes(model[1]!) ? null : model[1] }).data;
  return;
}
