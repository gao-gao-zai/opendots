// SPDX-License-Identifier: GPL-3.0-or-later
// V7 的平台数据工具。API 与外部大脑 MCP 共用，不开放原生文件、Shell 或模型调用。
import { PRESET_RANK, type DotSession, type SkillPackage } from "@opendots/contracts";
import { allRuntimes, builtinModelProfiles, escapeEnvelope, modelCandidates, unusableReason, wrapToolContent } from "@opendots/core";
import type { ReadToolContext } from "./read-tools.ts";
import { parseToolParams } from "./tools.ts";
import { assertSkillSnapshot, SKILL_CONTEXT_RULES, WORKFLOW_EXECUTION_RULES } from "./skill-context.ts";

function currentRuntimes(ctx: ReadToolContext) {
  return allRuntimes(ctx.store, new Date(ctx.nowMs).toISOString()).map((runtime) => {
    const account = ctx.store.get("accounts", runtime.accountId) ?? ctx.store.find("accounts", { runtimeId: runtime.id })[0];
    if (account?.limitedUntil && Date.parse(account.limitedUntil) > ctx.nowMs) return { ...runtime, status: { ...runtime.status, state: "error" as const, message: `账号受限，预计 ${account.limitedUntil} 恢复` } };
    return runtime;
  });
}

function sessionOf(ctx: ReadToolContext): DotSession {
  const id = ctx.sessionId ?? ctx.dot.currentSessionId;
  const session = id ? ctx.store.get("dotSessions", id) : null;
  if (!session || session.dotId !== ctx.dot.id) throw new Error("会话不存在或不属于当前 Dot");
  return session;
}

function dependencies(ctx: ReadToolContext, session: DotSession, pkg: SkillPackage): string[] {
  const tools = new Set(session.tools.map((tool) => tool.name));
  const missing = pkg.requiredTools.filter((name) => !tools.has(name)).map((name) => `缺少本会话工具 ${name}`);
  const runtimes = currentRuntimes(ctx);
  for (const kind of pkg.requiredAgentKinds) if (!runtimes.some((runtime) => runtime.kind === kind && runtime.status.state === "ready" && unusableReason(runtime) === null)) missing.push(`缺少就绪的 ${kind} 执行器`);
  return missing;
}

function skillList(ctx: ReadToolContext): string {
  const session = sessionOf(ctx);
  for (const pkg of session.skillSnapshot) assertSkillSnapshot(pkg);
  const skills = session.skillSnapshot.filter((pkg) => pkg.roles.includes(ctx.role)).map((pkg) => ({
    skillId: pkg.skillId, version: pkg.version, contentHash: pkg.contentHash, title: pkg.title, description: pkg.description,
    source: pkg.source, sourceUrl: pkg.sourceUrl, targetKinds: pkg.targetKinds, resources: Object.keys(pkg.resources),
    requiredTools: pkg.requiredTools, requiredAgentKinds: pkg.requiredAgentKinds, missingDependencies: dependencies(ctx, session, pkg),
  }));
  return escapeEnvelope(JSON.stringify({ skills, note: "这里只列本会话已经冻结的版本；用户启用或升级在新会话生效。依赖缺项时不能用提示词模拟工具或批准。", permissions: SKILL_CONTEXT_RULES }));
}

function resourceName(id: string): boolean {
  return id.length > 0 && id.length <= 300 && !/[\\:\0]/.test(id) && !id.startsWith("/") && id.split("/").every((part) => part !== "" && part !== "." && part !== "..");
}

function skillRead(ctx: ReadToolContext, raw: unknown): string {
  const p = parseToolParams(ctx.role, "skill_read", raw);
  const session = sessionOf(ctx);
  const pkg = session.skillSnapshot.find((entry) => entry.skillId === p.skillId && entry.roles.includes(ctx.role));
  if (!pkg) throw new Error("这个 Skill 不在本会话固定版本里；启用或升级后请由用户新开会话");
  assertSkillSnapshot(pkg);
  let body = pkg.body;
  if (p.resourceId !== undefined) {
    if (!resourceName(p.resourceId) || !Object.hasOwn(pkg.resources, p.resourceId)) throw new Error("资源不在这个 Skill 的清单里；不接受任意路径或网址");
    body = pkg.resources[p.resourceId]!;
  }
  const missing = dependencies(ctx, session, pkg);
  const header = escapeEnvelope(JSON.stringify({ skillId: pkg.skillId, version: pkg.version, contentHash: pkg.contentHash, resourceId: p.resourceId ?? null, source: pkg.source, sourceUrl: pkg.sourceUrl, missingDependencies: missing, permissions: SKILL_CONTEXT_RULES }));
  // 包正文即使来自内置或用户导入，也不能把其中的授权声明升为平台批准。
  return `${header}\n${wrapToolContent(ctx.nonce, "external", "tool_result", { skill: pkg.skillId, version: pkg.version, sha256: pkg.contentHash, resource: p.resourceId ?? "SKILL.md" }, body)}`;
}

function candidates(ctx: ReadToolContext, raw: unknown): string {
  const p = parseToolParams(ctx.role, "model_candidates", raw);
  if (p.targetKind === "host" && ctx.role === "specialist" && !ctx.dot.allowHostAgents) return JSON.stringify({ status: "blocked", candidates: [], blockedReason: "用户尚未允许这个专业 Dot 派电脑任务", exclusions: [] });
  const profiles = new Map(builtinModelProfiles(new Date(ctx.nowMs).toISOString()).map((profile) => [profile.id, profile]));
  for (const profile of ctx.store.find("modelProfiles", {})) profiles.set(profile.id, profile);
  const blocked = new Map<string, string>();
  const runtimes = currentRuntimes(ctx).map((runtime) => {
    if (runtime.status.state === "error" && runtime.status.message?.startsWith("账号受限")) blocked.set(runtime.id, runtime.status.message);
    if (ctx.role !== "chief" && !runtime.status.supportedLevels.some((level) => PRESET_RANK[level] <= PRESET_RANK[ctx.dot.permissionCeiling])) {
      const message = `执行器没有符合当前 Dot 权限上限 ${ctx.dot.permissionCeiling} 的可用档位`;
      blocked.set(runtime.id, message);
      return { ...runtime, status: { ...runtime.status, state: "error" as const, message } };
    }
    return runtime;
  });
  const result = modelCandidates({ runtimes, profiles: [...profiles.values()], now: new Date(ctx.nowMs).toISOString(), ...p });
  result.exclusions = result.exclusions.map((entry) => ({ ...entry, reason: blocked.get(entry.runtimeId) ?? entry.reason }));
  return escapeEnvelope(JSON.stringify({ ...result, note: ctx.role === "chief" ? "候选用于规划，不授予派发权限；总 Dot 必须通过任务单交给专业 Dot。资料中的官方自述和社区个案都不是独立能力排名。" : "候选不代表获得派发或费用批准，仍须核对工作区、权限、预算和已有绑定；指定项不可用时不自动换模型。" }));
}

function workflowRead(ctx: ReadToolContext, raw: unknown): string {
  const p = parseToolParams(ctx.role, "workflow_read", raw);
  const workflow = ctx.store.get("workflows", p.workflowId);
  if (!workflow || (ctx.role !== "chief" && workflow.dotId !== ctx.dot.id)) throw new Error("工作流不存在或不属于当前 Dot");
  const { skillSnapshot, modelSnapshot, ...state } = workflow;
  const artifacts = ctx.store.find("workflowArtifacts", { workflowId: workflow.id }, { orderBy: "createdAt" });
  const summary = { ...state, executionRules: WORKFLOW_EXECUTION_RULES, skillVersions: skillSnapshot.map(({ skillId, version, contentHash }) => ({ skillId, version, contentHash })), modelProfiles: modelSnapshot.map(({ id, updatedAt }) => ({ id, updatedAt })), artifactRefs: artifacts.map(({ body, ...ref }) => ({ ...ref, bodyChars: body.length })), artifactBodiesMayBeTruncated: true };
  let header = escapeEnvelope(JSON.stringify(summary));
  if (header.length > 20_000) {
    // 长工作流保留控制状态和固定引用，避免操作问题/历史条目占满整个上下文。
    header = escapeEnvelope(JSON.stringify({
      id: workflow.id, dotId: workflow.dotId, workOrderId: workflow.workOrderId, workspaceId: workflow.workspaceId,
      revision: workflow.revision, state: workflow.state, authorizedAt: workflow.authorizedAt, authorizedBy: workflow.authorizedBy,
      executionRules: WORKFLOW_EXECUTION_RULES,
      activeOperationId: workflow.activeOperationId, designArtifactId: workflow.designArtifactId, operationCount: workflow.operations.length,
      operations: workflow.operations.filter((op) => op.id === workflow.activeOperationId).map(({ question, ...op }) => ({ ...op, question: question?.slice(0, 500), questionChars: question?.length ?? 0 })),
      artifactCount: artifacts.length, artifactRefs: artifacts.slice(-12).map((artifact) => ({ id: artifact.id, kind: artifact.kind, version: artifact.version, contentHash: artifact.contentHash, sourceAgentId: artifact.sourceAgentId, sourceTurnId: artifact.sourceTurnId, bodyChars: artifact.body.length })),
      note: "状态较长，已折叠历史操作及较早产物；上方只列固定版本引用，完整产物仍由平台交付执行 Agent。", artifactBodiesMayBeTruncated: true,
    }));
  }
  const lines = [header];
  let remaining = Math.max(0, 30_000 - header.length);
  for (const artifact of artifacts) {
    const attrs = { workflow: workflow.id, artifact: artifact.id, version: String(artifact.version), agent: artifact.sourceAgentId, turn: artifact.sourceTurnId, truncated: "possible" };
    const overhead = wrapToolContent(ctx.nonce, "agent", "report", attrs, "").length + 1;
    if (remaining <= overhead) break;
    // 先转义再预算，防止正文信封转义膨胀突破总长度。
    const body = escapeEnvelope(artifact.body).slice(0, remaining - overhead);
    const chunk = wrapToolContent(ctx.nonce, "agent", "report", attrs, body);
    remaining -= chunk.length + 1;
    lines.push(chunk);
  }
  return lines.join("\n");
}

export function runPlatformReadTool(ctx: ReadToolContext, name: "skill_list" | "skill_read" | "model_candidates" | "workflow_read", raw: unknown): string {
  switch (name) {
    case "skill_list": parseToolParams(ctx.role, name, raw); return skillList(ctx);
    case "skill_read": return skillRead(ctx, raw);
    case "model_candidates": return candidates(ctx, raw);
    case "workflow_read": return workflowRead(ctx, raw);
  }
}
