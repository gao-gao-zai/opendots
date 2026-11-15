// SPDX-License-Identifier: GPL-3.0-or-later
// 命令（m1-spec 5.3）。每条命令带 commandId（5.2），进入全局命令队列串行处理。
import { z } from "zod";
import * as E from "./enums.ts";
import { AgentEvent } from "./driver.ts";
import { CheckRunOn, ModelRef, Report, PlanStep } from "./entities.ts";


const S = z.string();

function cmd<T extends string, P extends z.ZodType>(type: T, payload: P) {
  return z.object({ type: z.literal(type), payload });
}

export const PlanStepInput = PlanStep.partial({ status: true, agentIds: true, notes: true, dependsOn: true }).extend({
  id: S.optional(),
});

export const CommandBody = z.discriminatedUnion("type", [
  // ---- 项目 ----
  cmd(
    "project.create",
    z.object({
      name: S,
      rootPath: S,
      description: S.default(""),
      docRules: z.array(S).optional(),
      copyIgnoredFiles: z.array(S).default([]),
      /** 由 server 在提交前探测（git rev-parse），网页不用填。 */
      isGitRepo: z.boolean().default(false),
      defaultBranch: S.default("main"),
    }),
  ),
  cmd(
    "project.update",
    z.object({
      projectId: S,
      name: S.optional(),
      description: S.optional(),
      docRules: z.array(S).optional(),
      copyIgnoredFiles: z.array(S).optional(),
      defaultBranch: S.optional(),
    }),
  ),
  cmd(
    "command_config.propose",
    z.object({
      projectId: S,
      kind: E.CommandConfigKind,
      name: S,
      commandLine: S,
      timeoutSec: z.number().int().positive().optional(),
      /** 检查命令在哪些情况下跑（6.4），没给的项用默认值；初始化命令不能给。 */
      runOn: CheckRunOn.optional(),
      /** 取代哪一条（改命令要重新批准）。 */
      replaces: S.nullable().default(null),
    }),
  ),
  // ---- Dot ----
  cmd(
    "dot.create",
    z.object({
      name: S,
      charter: S.default(""),
      model: ModelRef,
      projectIds: z.array(S).default([]),
      permissionCeiling: E.AgentPreset.default("workspace_write"),
      orchestrationGuide: S.nullable().default(null),
    }),
  ),
  cmd(
    "dot.update",
    z.object({
      dotId: S,
      name: S.optional(),
      charter: S.optional(),
      model: ModelRef.optional(),
      projectIds: z.array(S).optional(),
      permissionCeiling: E.AgentPreset.optional(),
      orchestrationGuide: S.nullable().optional(),
    }),
  ),
  cmd("dot.pause", z.object({ dotId: S, reason: E.DotPauseReason.default("user"), dotTurnId: S.nullable().default(null) })),
  cmd("dot.resume", z.object({ dotId: S })),
  cmd("dot.retry", z.object({ dotId: S })),
  cmd("dot.session.start_new", z.object({ dotId: S })),
  cmd(
    "dot.session.rotated",
    z.object({
      dotId: S,
      oldSessionId: S.nullable(),
      /** DotRuntime 生成的新会话内容（3.8、3.9）。 */
      newSession: z.object({
        nonce: S,
        systemPrompt: S,
        tools: z.array(z.object({ name: S, description: S, parameters: z.unknown() })),
      }),
    }),
  ),
  cmd("dot.message.send", z.object({ dotId: S, text: S.min(1) })),
  cmd(
    "dot.message.append",
    z.object({
      dotId: S,
      sessionId: S,
      ordinal: z.number().int().nonnegative(),
      role: S,
      message: z.unknown(),
      deliveryIds: z.array(S).default([]),
    }),
  ),
  cmd("dot.message.exclude", z.object({ dotId: S, sessionId: S, ordinal: z.number().int().nonnegative() })),
  cmd(
    "dot.turn.record",
    z.object({
      dotId: S,
      sessionId: S,
      dotTurnId: S,
      phase: z.enum(["start", "end"]),
      inputTokens: z.number().int().nullable().default(null),
      outputTokens: z.number().int().nullable().default(null),
      cacheReadTokens: z.number().int().nullable().default(null),
      cacheWriteTokens: z.number().int().nullable().default(null),
      costUsd: z.number().nullable().default(null),
      toolCalls: z.number().int().default(0),
      modelRequests: z.number().int().default(0),
      contextTokens: z.number().int().nullable().default(null),
      contextWindow: z.number().int().nullable().default(null),
      /** 结束时的错误：retry_exhausted → error；context_overflow → context_full。 */
      errorKind: z.enum(["retry_exhausted", "context_overflow", "aborted", "other"]).nullable().default(null),
      errorMessage: S.nullable().default(null),
    }),
  ),
  cmd(
    "dot.ask_user",
    z.object({ dotId: S, question: S, options: z.array(S).default([]), workOrderId: S.nullable().default(null) }),
  ),
  // ---- 任务单 ----
  cmd(
    "work_order.open",
    z.object({ dotId: S, title: S, description: S.default(""), plan: z.array(PlanStepInput).default([]) }),
  ),
  cmd(
    "work_order.update",
    z.object({
      dotId: S,
      workOrderId: S,
      status: z.enum(["working", "input_required", "completed", "partially_completed", "failed"]).optional(),
      progress: S.optional(),
      inputRequired: S.optional(),
      result: S.optional(),
    }),
  ),
  cmd("work_order.cancel", z.object({ workOrderId: S, reason: S.default("") })),
  cmd("plan.update", z.object({ dotId: S, workOrderId: S, steps: z.array(PlanStepInput) })),
  // ---- 工作区和合并 ----
  cmd(
    "workspace.request",
    z.object({
      dotId: S,
      projectId: S,
      kind: z.enum(["worktree", "existing_dir", "project_root"]),
      /** worktree 的起点分支（D-93）。 */
      baseRef: S.nullable().default(null),
      shortName: S.nullable().default(null),
      workOrderId: S.nullable().default(null),
      /** existing_dir 的目录。 */
      path: S.nullable().default(null),
      reason: S.default(""),
    }),
  ),
  cmd("workspace.remove", z.object({ workspaceId: S })),
  cmd("workspace.reinit", z.object({ workspaceId: S })),
  cmd(
    "branch.merge",
    z.object({ dotId: S, projectId: S, sourceBranch: S, targetBranch: S.nullable().default(null), workOrderId: S.nullable().default(null) }),
  ),
  // ---- Agent ----
  cmd(
    "agent.spawn",
    z.object({
      dotId: S,
      workOrderId: S.nullable().default(null),
      workspaceId: S,
      title: S,
      brief: S,
      preset: E.AgentPreset,
      network: z.boolean().default(false),
      model: S.nullable().default(null),
      reasoningEffort: S.nullable().default(null),
      changeScope: z.array(S).nullable().default(null),
      allowSharedWrite: z.boolean().default(false),
      dedupeKey: S.nullable().default(null),
    }),
  ),
  cmd(
    "agent.message.send",
    z.object({ agentId: S, text: S.min(1), mode: E.SendMode.default("queue"), from: z.enum(["dot", "user"]) }),
  ),
  cmd("agent.interrupt", z.object({ agentId: S })),
  cmd("agent.stop", z.object({ agentId: S, by: z.enum(["user", "dot"]), reason: S.default("") })),
  cmd("agent.reopen", z.object({ agentId: S })),
  cmd(
    "agent.event.ingest",
    z.object({ agentId: S, generation: z.number().int(), seq: z.number().int(), at: S, event: AgentEvent }),
  ),
  cmd(
    "agent.report.submit",
    z.object({ agentId: S, generation: z.number().int(), report: Report, fullTextFile: S.nullable().default(null) }),
  ),
  // ---- 请求和通知 ----
  cmd(
    "request.respond",
    z.object({
      requestId: S,
      by: z.enum(["user", "dot"]),
      /** 审批：选项编号；提问：答案；平台请求：approve / reject（+ 可选的说明）。 */
      optionId: S.nullable().default(null),
      text: S.nullable().default(null),
    }),
  ),
  cmd("request.cancel", z.object({ requestId: S, dotId: S })),
  cmd("notification.read", z.object({ notificationId: S })),
  // ---- 执行器、进程、看门狗、定时器 ----
  cmd(
    "effect.result",
    z.object({
      effectId: S,
      effectType: S,
      outcome: z.enum(["succeeded", "failed", "cancelled"]),
      result: z.unknown().nullable().default(null),
      error: S.nullable().default(null),
    }),
  ),
  cmd(
    "process.started",
    z.object({
      processId: S,
      ownerKind: E.ProcessOwnerKind,
      ownerId: S,
      agentId: S.nullable(),
      generation: z.number().int(),
      pid: z.number().int(),
      startedAtOs: S,
      commandLine: S,
      container: S,
    }),
  ),
  cmd(
    "process.exited",
    z.object({
      processId: S,
      exitCode: z.number().int().nullable(),
      signal: S.nullable().default(null),
      /** 平台主动结束时，执行器带上原因（4.5）。 */
      terminateReason: E.TerminateReason.nullable().default(null),
    }),
  ),
  cmd(
    "watchdog.fire",
    z.object({
      rule: z.enum([
        "running_silent",
        "stopping_timeout",
        "approval_waiting",
        "question_waiting",
        "drain_commands",
        "finishing_stuck",
        "idle_close",
      ]),
      objectId: S,
      version: z.number().int(),
      repeat: z.number().int().nullable().default(null),
    }),
  ),
  cmd("limit.resume_due", z.object({ agentId: S, sinceSequence: z.number().int() })),
  cmd("account.limit_expired", z.object({ accountId: S, limitedUntil: S })),
  cmd(
    "runtime.reconcile",
    z.object({
      startedAt: S,
      /** 第 1 步清理掉的残留进程（5.8）。 */
      cleanedProcessIds: z.array(S).default([]),
      /** 全新的数据目录第一次启动：照样对账，但不发"已重启"的通知。 */
      firstStart: z.boolean().default(false),
    }),
  ),
  // ---- 设置和密钥 ----
  cmd("settings.update", z.object({ patch: z.record(z.string(), z.unknown()) })),
  cmd("secret.put", z.object({ name: S, ciphertext: S, nonce: S })),
  cmd("secret.delete", z.object({ name: S })),
  cmd("secret.purge_leak", z.object({ values: z.array(S).default([]), secretNames: z.array(S).default([]), report: z.unknown().nullable().default(null) })),
  cmd("codex.windows_sandbox.setup", z.object({})),
  cmd(
    "system.status",
    z.object({
      codex: z.unknown(),
    }),
  ),
]);
export type CommandBody = z.infer<typeof CommandBody>;
/** 提交前的写法（带默认值的字段可以省略）。 */
export type CommandBodyInput = z.input<typeof CommandBody>;
export type CommandType = CommandBody["type"];
export type CommandOf<T extends CommandType> = Extract<CommandBody, { type: T }>;
export type CommandPayload<T extends CommandType> = CommandOf<T>["payload"];

export const Command = z.object({
  commandId: z.string().min(1),
  actor: E.Actor,
  issuedAt: z.string(),
  body: CommandBody,
});
export type Command = z.infer<typeof Command>;

/** 命令的结果：返回给调用方（7.1）。 */
export type CommandOutcome =
  | { status: "accepted"; commandId: string; sequence: number; result: unknown; duplicate: boolean }
  | { status: "rejected"; commandId: string; code: string; message: string; duplicate: boolean };

