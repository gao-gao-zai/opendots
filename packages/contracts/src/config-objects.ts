// SPDX-License-Identifier: GPL-3.0-or-later
import { z } from "zod";

/** This surface accepts data only. Credentials, paths, commands and arbitrary patches have no field identifier. */
export function objectTextIsSafe(text: string): boolean {
  return !/[\p{Cc}\p{Bidi_Control}]/u.test(text.replace(/[\r\n\t]/g, "")) &&
    !/-----BEGIN [^-]*(?:PRIVATE KEY|CERTIFICATE)-----|\b(?:sk-[A-Za-z0-9_-]{12,}|gh[pousr]_[A-Za-z0-9]{12,}|github_pat_[A-Za-z0-9_]{12,}|xox[baprs]-[A-Za-z0-9-]{10,}|(?:AKIA|ASIA)[A-Z0-9]{16}|AIza[A-Za-z0-9_-]{30,})\b/i.test(text) &&
    !/\bBearer\s+\S+|\beyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+/i.test(text) &&
    !/(?:api[ _-]?key|(?:access[ _-]?|refresh[ _-]?)?token|(?:client[ _-]?)?secret|password|passwd|密钥|密码|口令|令牌)["']?\s*[=:：]\s*\S+/i.test(text) &&
    !/[a-z][a-z0-9+.-]*:\/\/[^\s/]*@/i.test(text);
}

const text = (max: number) => z.string().max(max).refine(objectTextIsSafe, "不能含凭据或控制字符");
const line = (max: number) => text(max).min(1).refine(v => v === v.trim() && !/[\r\n\t]/.test(v), "需要非空单行文字");
const model = line(200).refine(v => /^[A-Za-z0-9][A-Za-z0-9._:/+-]*$/.test(v) && !v.includes("://") && !v.includes(".."), "模型名不合法");
const branch = line(200).refine(v => !/^[./-]|[\s~^:?*[\\]|\.\.|@\{|\/\/|[./]$|\.lock(?:\/|$)/.test(v) && v !== "@", "分支名不合法");
const positive = z.number().int().positive().max(1_000_000);
const price = z.number().finite().nonnegative().max(1_000_000);
const cap = z.union([z.enum(["inherit", "none"]), z.number().finite().min(0.01).max(1_000_000)]);

/** Fixed leaf names; this registry is also the complete public allowlist. */
export const OBJECT_EDIT_VALUES = {
  "dot.name": line(100),
  "dot.charter": text(8000),
  "dot.orchestrationGuide": text(8000).nullable(),
  "dot.patrolIntervalMin": z.number().int().min(5).max(1440).nullable(),
  "dot.workflowPolicy": z.enum(["off", "ask_before_design_build"]),
  "dot.model.modelId": model,
  "dot.model.reasoning": z.enum(["off", "minimal", "low", "medium", "high", "xhigh"]).nullable(),
  "dot.model.contextWindow": positive.nullable(),
  "dot.budget.daily": cap,
  "dot.budget.monthly": cap,
  "dot.responsibility.template": z.enum(["development", "computer", "research", "writing", "dedicated", "custom"]),
  "dot.responsibility.examples": text(2000),
  "dot.responsibility.exclusions": text(2000),
  "dot.responsibility.defaultDuty": text(80),
  "provider.label": line(120),
  "provider.price.inputPerM": price,
  "provider.price.outputPerM": price,
  "provider.price.cacheReadPerM": price,
  "provider.price.cacheWritePerM": price,
  "provider.price.cacheWrite1hPerM": price.nullable(),
  "searchSource.label": line(120),
  "searchSource.enabled": z.boolean(),
  "mcpServer.label": line(120),
  "mcpServer.enabled": z.boolean(),
  "project.name": line(120),
  "project.description": text(8000),
  "project.defaultBranch": branch,
  "machine.maxConcurrentHostAgents": z.number().int().min(1).max(16),
  "runtime.name": line(40).refine(v => /^[A-Za-z0-9\-\p{Script=Han}]+$/u.test(v), "条目名不合法"),
  "runtime.defaultModel": model.nullable(),
  "runtime.price.inputPerM": price,
  "runtime.price.outputPerM": price,
  "runtime.price.cacheReadPerM": price,
  "runtime.price.cacheWritePerM": price,
  "runtime.price.cacheWrite1hPerM": price.nullable(),
  "runtime.builtin.maxModelRequests": positive,
  "runtime.builtin.maxDurationMin": z.number().int().min(1).max(1440),
  "modelProfile.name": line(120),
  "modelProfile.enabled": z.boolean(),
  "modelProfile.requiresSupervision": z.boolean(),
  "modelProfile.userNotes": text(8000),
  "modelProfile.price.inputPerM": price.nullable(),
  "modelProfile.price.outputPerM": price.nullable(),
  "modelProfile.price.cacheReadPerM": price.nullable(),
  "modelProfile.price.cacheWritePerM": price.nullable(),
  "skill.enabled": z.boolean(),
  "schedule.title": line(120),
  "schedule.catchUp": z.enum(["once", "skip"]),
} as const;

export const ObjectField = z.enum(Object.keys(OBJECT_EDIT_VALUES) as [keyof typeof OBJECT_EDIT_VALUES, ...(keyof typeof OBJECT_EDIT_VALUES)[]]);
export type ObjectField = z.infer<typeof ObjectField>;
export type ObjectValue = number | boolean | string | null;
const target = line(200).refine(v => !/[\\/\s]/.test(v) && v !== "." && v !== "..", "需要已登记对象编号");

export const ObjectEdit = z.strictObject({
  field: ObjectField,
  target,
  value: z.union([z.number().finite(), z.boolean(), text(8000), z.null()]),
}).superRefine((edit, ctx) => {
  if (!OBJECT_EDIT_VALUES[edit.field].safeParse(edit.value).success)
    ctx.addIssue({ code: "custom", path: ["value"], message: "字段取值不合格" });
});
export type ObjectEdit = z.infer<typeof ObjectEdit>;
