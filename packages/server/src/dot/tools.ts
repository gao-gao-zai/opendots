// SPDX-License-Identifier: GPL-3.0-or-later
// Dot 的工具（m1-spec 3.5、3.6）：改状态的工具提交一条命令，等提交完成后返回结果；查询类工具读读模型。
import {
  DOT_TOOLS,
  isDotToolOf,
  type CommandBody,
  type DotRole,
  type DotSession,
  type DotToolName,
  type DotToolParams,
} from "@opendots/contracts";
import type { AgentTool } from "@earendil-works/pi-agent-core";
import type { z } from "zod";

/** 提交命令的工具。 */
export const MUTATING_TOOLS = [
  "agent_spawn",
  "agent_send",
  "agent_stop",
  "agent_answer",
  "workspace_request",
  "work_order_open",
  "work_order_update",
  "plan_update",
  "branch_merge",
  "ask_user",
] as const satisfies readonly DotToolName<"specialist">[];
export type MutatingTool = (typeof MUTATING_TOOLS)[number];

/** 没有新变化时可以直接回"没有变化"的查询工具（D-140）。 */
export const MEMO_TOOLS: readonly DotToolName[] = ["agent_list", "agent_read", "work_order_read"];

export const NO_CHANGE_TEXT = "没有变化，请结束这一轮，有新进展平台会唤醒你";

export function isMutatingTool(name: string): name is MutatingTool {
  return (MUTATING_TOOLS as readonly string[]).includes(name);
}

/** 这个身份有没有这个工具（m2-spec 3.1）。 */
export function isDotTool<R extends DotRole>(role: R, name: string): name is DotToolName<R> {
  return isDotToolOf(role, name);
}

/**
 * 用 zod 再校验一遍参数（pi 已按 JSON Schema 校验过），拿到有类型的参数。按调用方的身份查工具表（m2-spec 3.1）。
 * 第 0 步：M1 留下的会话（toolsetVersion 1）也按里程碑 2 的表解析，新参数都是可选的，旧的调法照样能过（3.6）。
 */
export function parseToolParams<R extends DotRole, N extends DotToolName<R>>(role: R, name: N, raw: unknown): DotToolParams<R, N> {
  const table = DOT_TOOLS[role] as Record<string, { parameters: z.ZodType } | undefined>;
  const def = Object.hasOwn(table, name) ? table[name] : undefined;
  if (!def) throw new Error(`没有工具 ${name}`);
  const r = def.parameters.safeParse(raw ?? {});
  if (!r.success) throw new Error(`参数不对：${r.error.issues.map((i) => `${i.path.join(".") || "(根)"} ${i.message}`).join("；")}`);
  return r.data as DotToolParams<R, N>;
}

/** 改状态的工具对应的命令（3.6）。 */
export function toolCommand(name: MutatingTool, dotId: string, raw: unknown): CommandBody {
  switch (name) {
    case "agent_spawn": {
      const p = parseToolParams("specialist", name, raw);
      return {
        type: "agent.spawn",
        payload: {
          dotId,
          workOrderId: p.workOrderId ?? null,
          workspaceId: p.workspaceId,
          title: p.title,
          brief: p.brief,
          preset: p.preset,
          network: p.network ?? false,
          model: p.model ?? null,
          reasoningEffort: p.reasoningEffort ?? null,
          changeScope: p.changeScope ?? null,
          allowSharedWrite: p.allowSharedWrite ?? false,
          dedupeKey: p.dedupeKey ?? null,
        },
      };
    }
    case "agent_send": {
      const p = parseToolParams("specialist", name, raw);
      return { type: "agent.message.send", payload: { agentId: p.agentId, text: p.text, mode: p.mode ?? "queue", from: "dot" } };
    }
    case "agent_stop": {
      const p = parseToolParams("specialist", name, raw);
      return { type: "agent.stop", payload: { agentId: p.agentId, by: "dot", reason: p.reason ?? "" } };
    }
    case "agent_answer": {
      const p = parseToolParams("specialist", name, raw);
      if (p.cancel) return { type: "request.cancel", payload: { requestId: p.requestId, dotId } };
      if (p.answer === undefined || p.answer.trim() === "") throw new Error("需要 answer（回答内容），或者 cancel: true 撤销提问");
      return { type: "request.respond", payload: { requestId: p.requestId, by: "dot", optionId: null, text: p.answer } };
    }
    case "workspace_request": {
      const p = parseToolParams("specialist", name, raw);
      return {
        type: "workspace.request",
        payload: {
          dotId,
          projectId: p.projectId,
          kind: p.kind,
          baseRef: p.baseRef ?? null,
          shortName: p.shortName ?? null,
          workOrderId: p.workOrderId ?? null,
          path: p.path ?? null,
          reason: p.reason ?? "",
        },
      };
    }
    case "work_order_open": {
      const p = parseToolParams("specialist", name, raw);
      const plan = (p.plan ?? []).map((s) => ({
        ...(s.id !== undefined ? { id: s.id } : {}),
        title: s.title,
        ...(s.dependsOn !== undefined ? { dependsOn: s.dependsOn } : {}),
        ...(s.notes !== undefined ? { notes: s.notes } : {}),
      }));
      return { type: "work_order.open", payload: { dotId, title: p.title, description: p.description ?? "", plan, adoptAgentIds: [] } };
    }
    case "work_order_update": {
      const p = parseToolParams("specialist", name, raw);
      return {
        type: "work_order.update",
        payload: {
          dotId,
          workOrderId: p.workOrderId,
          ...(p.status !== undefined ? { status: p.status } : {}),
          ...(p.progress !== undefined ? { progress: p.progress } : {}),
          ...(p.inputRequired !== undefined ? { inputRequired: p.inputRequired } : {}),
          ...(p.result !== undefined ? { result: p.result } : {}),
        },
      };
    }
    case "plan_update": {
      const p = parseToolParams("specialist", name, raw);
      const steps = p.steps.map((s) => ({
        ...(s.id !== undefined ? { id: s.id } : {}),
        title: s.title,
        ...(s.status !== undefined ? { status: s.status } : {}),
        ...(s.dependsOn !== undefined ? { dependsOn: s.dependsOn } : {}),
        ...(s.agentIds !== undefined ? { agentIds: s.agentIds } : {}),
        ...(s.notes !== undefined ? { notes: s.notes } : {}),
      }));
      return { type: "plan.update", payload: { dotId, workOrderId: p.workOrderId, steps } };
    }
    case "branch_merge": {
      const p = parseToolParams("specialist", name, raw);
      return {
        type: "branch.merge",
        payload: {
          dotId,
          projectId: p.projectId,
          sourceBranch: p.sourceBranch,
          targetBranch: p.targetBranch ?? null,
          workOrderId: p.workOrderId ?? null,
        },
      };
    }
    case "ask_user": {
      const p = parseToolParams("specialist", name, raw);
      return {
        type: "dot.ask_user",
        payload: { dotId, question: p.question, options: p.options ?? [], workOrderId: p.workOrderId ?? null },
      };
    }
  }
}

/** 命令被接受时给 Dot 的工具结果。实时执行和重启补结果（3.10 第 2 步）用同一个写法。 */
export function formatCommandResult(result: unknown): string {
  return JSON.stringify(result ?? { ok: true });
}

/** 执行一次工具调用：由 DotRuntime 提供。返回给模型的文字；出错直接抛。 */
export type ToolExecutor = (name: string, toolCallId: string, params: unknown, signal: AbortSignal | undefined) => Promise<string>;

/** 按会话里存下的工具集（名字、说明、JSON Schema）生成 pi 的工具。前缀保持不变（D-118）。 */
export function buildAgentTools(defs: DotSession["tools"], exec: ToolExecutor): AgentTool<any>[] {
  return defs.map((d) => ({
    name: d.name,
    label: d.name,
    description: d.description,
    parameters: (d.parameters ?? { type: "object", properties: {} }) as object,
    async execute(toolCallId: string, params: unknown, signal?: AbortSignal) {
      const text = await exec(d.name, toolCallId, params, signal);
      return { content: [{ type: "text" as const, text }], details: {} };
    },
  }));
}
