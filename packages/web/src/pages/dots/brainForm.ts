// SPDX-License-Identifier: GPL-3.0-or-later
// Dot 的大脑（m5-spec 2.1、4.11、11.2）：表单里能选哪些条目（用不了的灰着、写原因）、模型和强度的选项、
// 订阅登录的 Claude 条目、Dot 页头部的"Codex · 模型 · 强度"。纯函数，便于测试。
import type { AgentRuntime, DotBrain, ExternalBrainKind } from "@opendots/contracts";
import { brainText } from "../../i18n/zh.ts";
import { runtimeEfforts, runtimeModels } from "../agents/agentForm.ts";

export interface BrainRuntimeOption {
  id: string;
  name: string;
  /** 用不了的原因；null 是能选。 */
  reason: string | null;
  /** 订阅登录的 Claude 条目（选它时再显示一次 D-149 的条款提示）。 */
  subscription: boolean;
}

/**
 * 条目能不能承载 Dot（第 11.2 节）：已停用、没装、没登录、出错的不行；Codex 还要 dotToolCheck 过了
 * （第 3.3、3.4 节：没核对过的开线程时自检也过不了，一样灰着）。第 16 节第 23 题没选退路，不过的不能靠勾选放行。
 */
export function brainRuntimeReason(rt: AgentRuntime): string | null {
  if (!rt.enabled) return brainText.reason.disabled;
  switch (rt.status.state) {
    case "not_installed":
      return brainText.reason.notInstalled;
    case "needs_auth":
      return brainText.reason.needsAuth;
    case "error":
      return brainText.reason.error(rt.status.message);
    default:
      break;
  }
  if (rt.kind === "codex") {
    const check = rt.status.dotToolCheck;
    if (!check) return brainText.reason.unchecked;
    if (!check.ok) return brainText.reason.toolCheckFailed(check.message);
  }
  return null;
}

/** 这一种大脑的条目（ACP 条目不能当大脑）。 */
export function brainRuntimeOptions(runtimes: readonly AgentRuntime[] | undefined, kind: ExternalBrainKind): BrainRuntimeOption[] {
  return (runtimes ?? [])
    .filter((rt) => rt.kind === kind)
    .map((rt) => ({ id: rt.id, name: rt.name, reason: brainRuntimeReason(rt), subscription: rt.kind === "claude" && rt.claude?.auth === "subscription" }));
}

/** 模型下拉："用默认"加条目探测到的模型；表单里已经填的（探测结果里没有了）也留着。 */
export function brainModelOptions(rt: AgentRuntime | null, current: string): { value: string; label: string }[] {
  const models = rt ? runtimeModels(rt, []) : [];
  if (current && !models.includes(current)) models.push(current);
  return [{ value: "", label: brainText.modelDefault(rt?.defaultModel ?? null) }, ...models.map((m) => ({ value: m, label: m }))];
}

/** 强度下拉："用默认"加条目的强度（Codex 没探测到时用固定的一列）。 */
export function brainEffortOptions(rt: AgentRuntime | null, current: string): { value: string; label: string }[] {
  const efforts = [...runtimeEfforts(rt)];
  if (current && !efforts.includes(current)) efforts.push(current);
  return [{ value: "", label: brainText.effortDefault }, ...efforts.map((e) => ({ value: e, label: e }))];
}

/**
 * Dot 页头部的一格：外部大脑写"Codex · 模型 · 强度"（没选的写默认的：条目的默认模型，强度不写）；
 * API 大脑照旧写模型编号。
 */
export function brainSummary(brain: DotBrain, apiModelId: string | null, runtime?: Pick<AgentRuntime, "defaultModel"> | null): string {
  if (brain.kind === "api") return apiModelId ?? "—";
  const model = brain.model ?? runtime?.defaultModel ?? brainText.defaultModel;
  return [brainText.kindShort[brain.kind], model, brain.effort].filter(Boolean).join(" · ");
}
