// SPDX-License-Identifier: GPL-3.0-or-later
// Dot 的大脑（m5-spec 2.1、4.11、11.2）：表单里能选哪些条目（用不了的灰着、写原因）、模型和强度的选项、
// 订阅登录的 Claude 条目、Dot 页头部的"Codex · 模型 · 强度"。纯函数，便于测试。
import { toolCheckAckable, toolCheckProblemText, type AgentRuntime, type DotBrain, type ExternalBrainKind } from "@opendots/contracts";
import { brainText } from "../../i18n/zh.ts";
import { links } from "../../lib/router.ts";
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
   * 选了就是"不执行命令只靠提示词"。别的原因（没装、没登录、没核对过、核对的版本不对、核对没跑成）不能靠勾选放行。
   */
  fallback: boolean;
  /** 用不了时去哪里处理：条目卡片的链接和它的文字（网页审查 FORM-1）；能选的为 null。 */
  fix: { label: string; href: string } | null;
}

/**
 * Codex 条目核对过（这个版本的）、多出了自带工具：D-308 的退路能放行的只有这一种（core 的 checkExternalBrain）。
 * 核对没跑成、Dot 的工具不对的等于没核对过，要先重新核对（网页审查 F-04）。
 */
export function codexToolCheckFailed(rt: AgentRuntime): boolean {
  const check = rt.status.dotToolCheck;
  return rt.kind === "codex" && !!check && check.version === rt.status.version && toolCheckAckable(check);
}

/**
 * 条目能不能承载 Dot（第 11.2 节）：已停用、没装、没登录、出错的不行；Codex 还要这个版本的 dotToolCheck 过了
 * （第 3.3、3.4 节：没核对过的开线程时自检也过不了，一样灰着；版本变了要重新核对，和 core 的 checkExternalBrain 一致）。
 * 核对出多了自带工具的，先写"Codex <版本> 的自带工具关不干净：<工具>"和先做什么（关掉它、重新核对），勾"我知道它可能执行只读命令"
 * （ack，D-308）放在后面，作为另一个选择（网页审查 FORM-1）；勾了就能选。核对没跑成的写"没核对成"，下一步是重新核对。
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
    if (!check) return brainText.reason.unchecked;
    if (check.version !== rt.status.version) return brainText.reason.toolCheckStale(check.version, rt.status.version);
    if (!check.ok) {
      const problem = toolCheckProblemText(check, rt.status.version);
      if (!toolCheckAckable(check)) return `${problem}${brainText.reason.recheckNext}`;
      return ack ? null : `${problem}${brainText.reason.extraToolsNext}${brainText.reason.ackAlternative}`;
    }
  }
  return null;
}

/** 用不了的条目去哪里处理：都在设置的"外部智能体"里这个条目的卡片上（检测、登录说明、启用、重新核对）。 */
export function brainRuntimeFix(rt: AgentRuntime, ack = false): BrainRuntimeOption["fix"] {
  if (!brainRuntimeReason(rt, ack)) return null;
  const f = brainText.runtimeFix;
  const label = !rt.enabled
    ? f.disabled
    : rt.status.state === "not_installed"
      ? f.notInstalled
      : rt.status.state === "needs_auth"
        ? f.needsAuth
        : rt.status.state === "error"
          ? f.error
          : f.recheck;
  return { label, href: links.settings("runtimes", rt.id) };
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
      fix: brainRuntimeFix(rt, ack),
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
