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
  /**
   * D-308 的退路（第 16 节第 23 题、11.2）：Codex 条目核对过、自带工具关不干净。勾了"我知道它可能执行只读命令"才能选，
   * 选了就是"不执行命令只靠提示词"。别的原因（没装、没登录、没核对过、核对的版本不对）不能靠勾选放行。
   */
  fallback: boolean;
}

/** Codex 条目核对过（这个版本的）而且没通过：D-308 的退路能放行的只有这一种（core 的 checkExternalBrain）。 */
export function codexToolCheckFailed(rt: AgentRuntime): boolean {
  const check = rt.status.dotToolCheck;
  return rt.kind === "codex" && !!check && check.version === rt.status.version && !check.ok;
}

/**
 * 条目能不能承载 Dot（第 11.2 节）：已停用、没装、没登录、出错的不行；Codex 还要这个版本的 dotToolCheck 过了
 * （第 3.3、3.4 节：没核对过的开线程时自检也过不了，一样灰着；版本变了要重新核对，和 core 的 checkExternalBrain 一致）。
 * 核对过、没通过的，勾了"我知道它可能执行只读命令"（ack）能选（D-308，第 16 节第 23 题的退路）。
 */
export function brainRuntimeReason(rt: AgentRuntime, ack = false): string | null {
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
    if (!check || check.version !== rt.status.version) return brainText.reason.unchecked;
    if (!check.ok) return ack ? null : `${brainText.reason.toolCheckFailed(check.message)}${brainText.reason.needsAck}`;
  }
  return null;
}

/** 这一种大脑的条目（ACP 条目不能当大脑）。ack：表单里勾了"我知道它可能执行只读命令"。 */
export function brainRuntimeOptions(runtimes: readonly AgentRuntime[] | undefined, kind: ExternalBrainKind, ack = false): BrainRuntimeOption[] {
  return (runtimes ?? [])
    .filter((rt) => rt.kind === kind)
    .map((rt) => ({
      id: rt.id,
      name: rt.name,
      reason: brainRuntimeReason(rt, ack),
      subscription: rt.kind === "claude" && rt.claude?.auth === "subscription",
      fallback: codexToolCheckFailed(rt),
    }));
}

/** 选项下面的一行字：用不了的写原因；退路放行的写"不执行命令只靠提示词"；订阅的写"订阅，不计费"。 */
export function brainRuntimeHint(o: BrainRuntimeOption): string | undefined {
  if (o.reason) return o.reason;
  if (o.fallback) return brainText.fallbackHint;
  return o.subscription ? brainText.subscriptionCost : undefined;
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

/**
 * 选了 Codex 条目时的提醒（m5-spec 2.16，D-314）：CODEX_HOME 里有生效的 AGENTS.override.md 或 AGENTS.md，Codex 会把它
 * 带进 Dot 的上下文。没选 Codex、没有文件、还没查到的返回 null。
 */
export function brainUserInstructionsHint(kind: DotBrain["kind"], ui: { path: string } | null | undefined): string | null {
  if (kind !== "codex" || !ui) return null;
  return brainText.userInstructions(ui.path);
}
