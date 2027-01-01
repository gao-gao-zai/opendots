// SPDX-License-Identifier: GPL-3.0-or-later
import { WorkflowArtifact, WorkflowArtifactKind } from "./workflow.ts";
// 待执行动作（m1-spec 5.5）。决策函数产生动作，执行器执行，结果作为 effect.result 命令送回。
import { z } from "zod";
import { TerminateReason } from "./enums.ts";
import { ApprovalReviewUsage, ApprovalReviewVerdict, InfoFailure, InfoResult, InfoUsage } from "./entities.ts";

const S = z.string();

function eff<T extends string, P extends z.ZodType>(type: T, payload: P) {
  return z.object({ type: z.literal(type), payload });
}

export const EffectBody = z.discriminatedUnion("type", [
  eff("approval.review", z.object({ requestId: S, requestHash: S, policyHash: S })),
  eff("workflow.capture_artifact", z.object({workflowId:S,revision:z.number().int().positive(),operationId:S,agentId:S,turnId:S,kind:WorkflowArtifactKind})),
  /** 开进程、开线程、发任务简报。工作区 ready 之后才产生。 */
  /**
   * sessionId（m4-spec 5.4）：新开会话的编号，决策函数生成，重放时不变。Claude 用它当 SDK 的 sessionId，
   * 它也就是 nativeThreadId（派活时已经记在 Agent 上）；Codex、ACP 不给、不用。
   */
  eff("agent.start", z.object({ agentId: S, generation: z.number().int(), turnId: S, text: S, sessionId: S.optional() })),
  eff("agent.environment.prepare", z.object({ agentId: S, environmentGeneration: z.number().int().positive() })),
  eff("agent.environment.clean", z.object({ agentId: S, environmentGeneration: z.number().int().positive() })),
  /** 开进程、thread/resume（完整配置），可选地接着开一轮（4.9）。 */
  eff(
    "agent.ensure_session",
    z.object({ agentId: S, generation: z.number().int(), turn: z.object({ turnId: S, text: S }).nullable() }),
  ),
  /** 进程在、没有进行中的轮次：开新一轮发消息。 */
  eff("agent.send", z.object({ agentId: S, turnId: S, text: S, outboxIds: z.array(S), repair: z.literal(true).optional() })),
  /** 插话：执行时把同一个 Agent 排队中的几条合并成一次 turn/steer（4.4）。 */
  eff("agent.steer", z.object({ agentId: S, turnId: S, text: S, outboxIds: z.array(S) })),
  eff("agent.interrupt", z.object({ agentId: S, turnId: S })),
  eff(
    "agent.respond",
    z.object({
      agentId: S,
      requestId: S,
      response: z.union([
        z.object({ kind: z.literal("decision"), optionId: S, reason: S.optional() }),
        z.object({
          kind: z.literal("answer"),
          text: S,
          /** 一次问几个问题的（m4-spec 5.7）：按 q0、q1… 编号的回答。只有一个问题的不给，适配器用 text。 */
          answers: z.record(S, S).optional(),
        }),
      ]),
    }),
  ),
  eff("agent.followup_report", z.object({ agentId: S, turnId: S, text: S })),
  eff("agent.close_idle", z.object({ agentId: S, generation: z.number().int() })),
  /** 结束整棵进程树。不排队，立即执行（5.5）。 */
  eff(
    "process.terminate",
    z.object({
      /** 指定进程；为空时结束这个所有者名下所有活着的进程。 */
      processId: S.nullable(),
      ownerKind: z.enum(["agent", "check_run", "workspace"]),
      ownerId: S,
      reason: TerminateReason,
      /** 停止时有进行中的轮次：先对它调 interrupt()，不等结束就接着结束进程（4.5 第 2 步、D-153 第 2 点）。 */
      interruptTurnId: S.nullable().optional(),
    }),
  ),
  eff("workspace.create_worktree", z.object({ workspaceId: S })),
  eff("workspace.init", z.object({ workspaceId: S, checkRunId: S })),
  eff("workspace.remove", z.object({ workspaceId: S })),
  eff(
    "checkpoint.commit",
    z.object({
      agentId: S,
      workspaceId: S,
      turnId: S,
      turnOrdinal: z.number().int(),
      /** turn：一轮结束的检查点；stop：停止、意外退出、重启后的那一次（6.2）。 */
      marker: z.enum(["turn", "stop"]),
    }),
  ),
  eff("check_run.execute", z.object({ checkRunId: S, agentId: S.nullable(), workspaceId: S, kind: z.enum(["check", "merge_check"]) })),
  eff("scope_check.execute", z.object({ agentId: S, turnId: S, workspaceId: S })),
  eff("conflict_check.execute", z.object({ projectId: S })),
  eff("merge.prepare", z.object({ mergeId: S, projectId: S, targetBranch: S })),
  eff("merge.check", z.object({ mergeId: S, projectId: S, targetBranch: S })),
  eff("merge.apply", z.object({ mergeId: S, projectId: S, targetBranch: S })),
  eff("dot.wake", z.object({ dotId: S })),
  eff("dot.session.rotate", z.object({ dotId: S, oldSessionId: S.nullable() })),
  eff("codex.windows_sandbox_setup", z.object({})),
  /** 重新探测外部智能体（版本、登录、Windows 沙箱）。 */
  eff("system.probe", z.object({})),
  /** 跑一次信息搜集（m2-spec 4.1）。绑在平台进程里，重启后取消。 */
  eff("info.run", z.object({ infoTaskId: S })),
  // ---- 里程碑 3（m3-spec 8.5）：都不绑定进程，重启后照常重跑。 ----
  /** 把一个记忆仓库落后的写入按 MemoryWrite 逐条提交进 git（m3-spec 3.3）。scope 是 Dot 编号或 profile。 */
  eff("memory.commit", z.object({ scope: S })),
  /** 删掉仓库按 MemoryWrite 从 rev 1 起重新提交（m3-spec 3.7）；仓库坏了时 memory.commit 也走这里。 */
  eff("memory.repo.rebuild", z.object({ scope: S })),
  /** 压缩（m3-spec 7.2）：由 DotRuntime 执行，按 DotCompaction 的阶段接着做。处理函数不抛错，失败时提交 dot.compaction.fail。 */
  eff("dot.compact", z.object({ dotId: S, compactionId: S })),
  // ---- 里程碑 4（m4-spec 7.1、13.1）：按条目排队（同一个条目同时只跑一个），不绑定进程，重启后照常重跑。 ----
  /** 检测一个条目（不调模型）。执行器把结果作为 runtime.probe_result 命令提交（照 system.probe / system.status 的做法）。 */
  eff("runtime.probe", z.object({ runtimeId: S })),
  /** 安装一个条目要的东西（SDK、dsh、注册表的包）。执行器把结果作为 runtime.install_result 命令提交。 */
  eff("runtime.install", z.object({ runtimeId: S, confirmNoChecksum: z.boolean().default(false) })),
  // ---- 里程碑 7（m7-spec 12.2、4.8）：机器的动作，连接管理（S/remote/）执行，队列键 machine:<机器编号>。 ----
  // 结果不在动作结果里，由连接管理另提交平台内部的命令（machine.host_key_result、machine.facts、machine.link），照 runtime.probe。
  /**
   * 探测：host_key 是用一个不登录的 ssh 拿主机指纹（2.1 第 3 步、14.2），结果走 machine.host_key_result；
   * facts 是经连着的助手重新探测（2.3 的"重新检测"，facts.refresh），结果走 machine.facts。
   */
  eff("machine.probe", z.object({ machineId: S, what: z.enum(["host_key", "facts"]) })),
  /**
   * 连接（4.7）：connect 马上试、重置退避；disconnect 断开、不再自动重连（机器删了、停用了也是它）；
   * reconnect 断开后马上重连（确认了新身份，3.5）。机器记录已经不在时也照样执行（断开）。
   */
  eff("machine.connect", z.object({ machineId: S, action: z.enum(["connect", "disconnect", "reconnect"]) })),
  /** 让服务器用自己的 npm 装 Claude Agent SDK（8.2），进度经 EVT 显示在网页上。 */
  eff("machine.install_sdk", z.object({ machineId: S })),
  /**
   * 在服务器上 clone（m7-spec 第 10 节）：助手 clone 到同级临时目录再改名，进度经 EVT 显示在网页上。
   * 成功的结果（服务器上 realpath 过的目录、默认分支）回到 core，照 project.create 登记成项目；失败、断线不自动重试。
   */
  eff("project.clone", z.object({ machineId: S, url: S, targetPath: S, branch: S.nullable(), name: S })),
]);
export type EffectBody = z.infer<typeof EffectBody>;
export type EffectType = EffectBody["type"];
export type EffectOf<T extends EffectType> = Extract<EffectBody, { type: T }>;

/** 绑定进程的动作：重启后取消（5.5）。 */
export const PROCESS_BOUND_EFFECTS: readonly EffectType[] = [
  "approval.review",
  "agent.start",
  "agent.ensure_session",
  "agent.send",
  "agent.steer",
  "agent.interrupt",
  "agent.respond",
  "agent.followup_report",
  "agent.close_idle",
  "info.run",
  // 里程碑 7（m7-spec 10.3 第 4 步）：clone 随 ssh 连接一起断，OpenDots 重启后不自动重来。
  "project.clone",
];

export function isProcessBound(type: EffectType): boolean {
  return PROCESS_BOUND_EFFECTS.includes(type);
}

// ---------- 按机器排队（m7-spec 4.8、12.2） ----------

/** 远端动作的排队键前缀：一台机器一个队列，一台卡住不挡别的。 */
export const MACHINE_QUEUE_PREFIX = "machine:";

/**
 * 排在 `machine:<机器编号>` 队列里的动作（m7-spec 12.2）。payload 必须带 machineId。
 * 这里用字符串列：这几种动作由 K3、C2、L1 加进 EffectBody，加进来时只要 payload 带 machineId 就自动按机器排队。
 */
export const MACHINE_QUEUED_EFFECT_TYPES: readonly string[] = ["machine.probe", "machine.connect", "machine.install_sdk", "project.clone"];

/** 一台机器的排队键。 */
export function machineQueueKey(machineId: string): string {
  if (!machineId || machineId.includes(":")) throw new Error(`机器编号不合格：${machineId}`);
  return `${MACHINE_QUEUE_PREFIX}${machineId}`;
}

/** 排队键是 `machine:<机器编号>` 时返回机器编号，否则 null。 */
export function machineIdOfQueueKey(queueKey: string): string | null {
  if (!queueKey.startsWith(MACHINE_QUEUE_PREFIX)) return null;
  const id = queueKey.slice(MACHINE_QUEUE_PREFIX.length);
  return id && !id.includes(":") ? id : null;
}

/** 排队键（5.5、5.7）。 */
export function effectQueueKey(body: EffectBody, effectId: string): string {
  const p = body.payload as Record<string, unknown>;
  if (MACHINE_QUEUED_EFFECT_TYPES.includes(body.type)) {
    // 没带机器编号就是写错了：不能悄悄排进 "machine:undefined" 或别的队列。
    if (typeof p.machineId !== "string") throw new Error(`${body.type} 缺 machineId，排不了队`);
    return machineQueueKey(p.machineId);
  }
  switch (body.type) {
    case "approval.review":
      // 单独串行：不阻塞 Agent 的停止/人工应答，也避免并发突破审核次数上限。
      return "approval-review";
    case "workflow.capture_artifact":
      return `workflow:${String(p.workflowId)}`;
    case "process.terminate":
      return `immediate:${effectId}`;
    case "workspace.create_worktree":
    case "workspace.init":
    case "workspace.remove":
      return `workspace:${String(p.workspaceId)}`;
    case "conflict_check.execute":
      return `project:${String(p.projectId)}`;
    case "merge.prepare":
    case "merge.check":
    case "merge.apply":
      return `merge:${String(p.projectId)}:${String(p.targetBranch)}`;
    case "dot.wake":
    case "dot.session.rotate":
    case "dot.compact":
      return `dot:${String(p.dotId)}`;
    case "memory.commit":
    case "memory.repo.rebuild":
      return `memory:${String(p.scope)}`;
    case "codex.windows_sandbox_setup":
    case "system.probe":
      return "system";
    case "check_run.execute":
      return p.agentId ? `agent:${String(p.agentId)}` : `checkrun:${String(p.checkRunId)}`;
    case "info.run":
      return `info:${String(p.infoTaskId)}`;
    case "runtime.probe":
    case "runtime.install":
      return `runtime:${String(p.runtimeId)}`;
    case "machine.probe":
    case "machine.connect":
    case "machine.install_sdk":
    case "project.clone":
      return `machine:${String(p.machineId)}`;
    default:
      return `agent:${String(p.agentId)}`;
  }
}

/** 动作记录（effects 表）。 */
export interface EffectRecord {
  effectId: string;
  commandId: string;
  queueKey: string;
  body: EffectBody;
  status: "pending" | "running" | "succeeded" | "failed" | "cancelled";
  attemptCount: number;
  stopRequested: boolean;
  availableAt: string;
  lastError: string | null;
  createdAt: string;
  updatedAt: string;
  completedAt: string | null;
}

// ---------- 动作结果（effect.result 的 result 字段）。决策函数和执行器都按这里的格式。 ----------

const CheckResultItem = z.object({
  commandConfigId: S.nullable(),
  name: S,
  commandLine: S,
  status: z.enum(["passed", "failed", "timed_out", "cancelled", "skipped"]),
  exitCode: z.number().int().nullable(),
  durationMs: z.number().int(),
  outputTail: S,
  outputFile: S.nullable(),
});

/**
 * 任务开始时发现勾选的远程 MCP 工具说明或 schema 变了、或者服务上已经没有了（m2-spec 4.3 第 4 条）：
 * 这次不提供这些工具；决策函数据此给你发 info_mcp_changed 通知，请你重新确认。
 */
export const InfoMcpChange = z.object({
  serverId: S,
  serverLabel: S,
  tools: z.array(z.object({ name: S, reason: z.enum(["changed", "missing"]) })),
});
export type InfoMcpChange = z.infer<typeof InfoMcpChange>;

export const EffectResults = {
  "approval.review": z.object({ verdict: ApprovalReviewVerdict, usage: ApprovalReviewUsage.nullable() }),
  "workflow.capture_artifact": z.object({artifact:WorkflowArtifact}),
  "agent.start": z.object({ nativeThreadId: S, processId: S, headCommit: S.nullable(), environmentGeneration: z.number().int().positive().optional() }),
  "agent.ensure_session": z.object({ nativeThreadId: S, processId: S, environmentGeneration: z.number().int().positive().optional() }),
  "agent.environment.prepare": z.object({ environmentGeneration: z.number().int().positive() }),
  "agent.environment.clean": z.object({ environmentGeneration: z.number().int().positive() }),
  "agent.send": z.object({}),
  "agent.steer": z.object({ steerResult: z.enum(["steered", "no_active_turn", "not_steerable"]), outboxIds: z.array(S) }),
  "agent.interrupt": z.object({}),
  "agent.respond": z.object({}),
  "agent.followup_report": z.object({}),
  "agent.close_idle": z.object({}),
  "process.terminate": z.object({ terminated: z.array(S) }),
  "workspace.create_worktree": z.object({ path: S, branch: S.nullable(), headCommit: S.nullable() }),
  "workspace.init": z.object({
    status: z.enum(["passed", "failed", "timed_out", "cancelled"]),
    results: z.array(CheckResultItem),
    message: S.nullable(),
    /**
     * 本机没有沙箱（没装 Codex，m4-spec 第 10 节）：命令没跑，也不在沙箱外跑。给了 true，status、results 只当参考。
     * 工作区照常建好，Agent 的任务简报里写明"没有跑初始化命令，需要的依赖自己装"。
     */
    noSandbox: z.boolean().optional(),
  }),
  "workspace.remove": z.object({}),
  "checkpoint.commit": z.object({
    /** 新提交；没有改动或已经提交过时为 null。 */
    commit: S.nullable(),
    skipped: z.enum(["no_changes", "already_committed", "not_platform_worktree"]).nullable(),
    head: S.nullable(),
    excludedLarge: z.array(S),
    excludedArtifacts: z.array(S),
    /** 检查产物清单里已经被删掉或加进 .gitignore 的条目，从清单里移除（6.4、D-158）。 */
    artifactsRemoved: z.array(S).optional(),
  }),
  "check_run.execute": z.object({
    status: z.enum(["passed", "failed", "timed_out", "cancelled"]),
    results: z.array(CheckResultItem),
    artifacts: z.array(S),
    /** 检查开始时工作区干净的话，HEAD 的文件树（6.6 跳过检查用）。 */
    tree: S.nullable().optional(),
    /** 检查结束时观察到的提交。仅前后提交和树一致时同时返回 tree。 */
    headCommit: S.optional(),
    /**
     * 本机没有沙箱（没装 Codex，m4-spec 第 10 节）：命令没跑，也不在沙箱外跑。给了 true，status、results 只当参考。
     * 汇报后的检查记为"跳过：没有沙箱"，交给 Dot 的检查结果里写明。
     */
    noSandbox: z.boolean().optional(),
  }),
  "scope_check.execute": z.object({ changed: z.array(S), outOfScope: z.array(S), declared: z.boolean() }),
  "conflict_check.execute": z.object({
    conflicts: z.array(z.object({ branchA: S, branchB: S, files: z.array(S), fingerprint: S })),
  }),
  "merge.prepare": z.object({
    conflicted: z.boolean(),
    conflictFiles: z.array(S),
    mergeCommit: S.nullable(),
    tree: S.nullable(),
    oldTarget: S.nullable(),
    /** 合并结果的文件树和某个检查通过的提交相同，可以跳过检查（6.6 第 2 步）。 */
    skipCheck: z.boolean(),
    /** 目标分支签出在哪个目录里（项目目录或某个 worktree），没有签出为 null。 */
    checkedOutAt: S.nullable(),
  }),
  "merge.check": z.object({
    /** 受管合并必须返回检查实际观察到的干净文件树。 */
    tree: S.nullable().optional(),
    status: z.enum(["passed", "failed", "timed_out", "cancelled"]),
    results: z.array(CheckResultItem),
    phase: z.enum(["init", "check"]),
    /**
     * 本机没有沙箱（没装 Codex，m4-spec 第 10 节）：命令没跑，也不在沙箱外跑。给了 true，status、results 只当参考。
     * 合并停在 blocked、checkSkip=awaiting_user，等你点"不跑检查直接合并"（Dot 不能代点）。
     */
    noSandbox: z.boolean().optional(),
  }),
  "merge.apply": z.object({
    outcome: z.enum(["merged", "stale", "dirty", "head_moved"]),
    mergeCommit: S.nullable(),
    message: S.nullable(),
  }),
  "dot.wake": z.object({}),
  "dot.session.rotate": z.object({}),
  "codex.windows_sandbox_setup": z.object({ readiness: S.nullable(), message: S.nullable() }),
  "system.probe": z.object({}),
  /** 提交到哪个版本、HEAD 是哪个提交（m3-spec 3.3）。结果处理函数据此更新 MemoryRepo。 */
  "memory.commit": z.object({ committedRev: z.number().int().nonnegative(), headOid: S.nullable() }),
  "memory.repo.rebuild": z.object({ committedRev: z.number().int().nonnegative(), headOid: S.nullable() }),
  "dot.compact": z.object({}),
  "runtime.probe": z.object({}),
  "runtime.install": z.object({}),
  "machine.probe": z.object({}),
  "machine.connect": z.object({}),
  "machine.install_sdk": z.object({}),
  /** clone 好的目录（服务器上 realpath 过）和默认分支（HEAD 指的分支；HEAD 不指分支时为 null）。 */
  "project.clone": z.object({ rootPath: S, defaultBranch: S.nullable() }),
  /** 处理函数永不抛错（m2-spec 4.1 第 4 条）：完成带结果；失败、停下带部分结果（可能为 null）。 */
  "info.run": z.discriminatedUnion("status", [
    z.object({ status: z.literal("completed"), result: InfoResult, usage: InfoUsage, mcpChanged: z.array(InfoMcpChange).optional() }),
    z.object({
      status: z.enum(["failed", "stopped"]),
      failure: InfoFailure,
      partial: InfoResult.nullable(),
      usage: InfoUsage,
      mcpChanged: z.array(InfoMcpChange).optional(),
    }),
  ]),
} as const satisfies Record<EffectType, z.ZodType>;

export type EffectResultOf<T extends EffectType> = z.infer<(typeof EffectResults)[T]>;

/** 动作失败时 result 里可以带的分类（比如沙箱核对不一致）。 */
export const EffectFailure = z.object({
  failureKind: z.enum(["config_mismatch", "spawn_failed", "no_session", "environment_missing", "auth", "git", "timeout", "workflow_outcome_unknown", "managed_not_sent", "plan_not_sent", "other"]),
  message: S,
});
export type EffectFailure = z.infer<typeof EffectFailure>;
