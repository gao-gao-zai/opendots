// SPDX-License-Identifier: GPL-3.0-or-later
import { SkillPackage, ModelProfile } from "./skills.ts";
import { Workflow, WorkflowArtifact } from "./workflow.ts";
// 事件（m1-spec 5.4）。多数事件带实体的完整快照，投影直接覆盖写入。
import { z } from "zod";
import * as En from "./entities.ts";
import { Settings } from "./settings.ts";
import { PlatformPauseVia, StreamKind } from "./enums.ts";
import { Machine, RemoteInstanceId } from "./machine.ts";

function ev<T extends string, P extends z.ZodType>(type: T, payload: P) {
  return z.object({ type: z.literal(type), payload });
}

export const EventBody = z.discriminatedUnion("type", [
  ev("skill_package.updated", SkillPackage),
  ev("model_profile.updated", ModelProfile),
  ev("model_profile.deleted", z.object({ id:z.string() })),
  ev("workflow.updated", Workflow),
  ev("workflow_artifact.recorded", WorkflowArtifact),
  ev("project.created", En.Project),
  ev("project.updated", En.Project),
  ev("command_config.updated", En.CommandConfig),
  ev("dot.created", En.Dot),
  ev("dot.updated", En.Dot),
  ev("dot_session.started", En.DotSession),
  ev("dot_session.ended", En.DotSession),
  ev("dot_session.updated", En.DotSession),
  ev("dot.message.appended", En.DotMessage),
  ev("dot.message.excluded", z.object({ dotId: z.string(), sessionId: z.string(), ordinal: z.number().int(), messageId: z.string() })),
  ev("dot.turn.updated", En.DotTurn),
  ev("delivery.updated", En.Delivery),
  ev("work_order.updated", En.WorkOrder),
  ev("workspace.updated", En.Workspace),
  ev("agent.updated", En.Agent),
  ev("agent_turn.updated", En.AgentTurn),
  ev("item.updated", En.Item),
  ev("request.updated", En.Request),
  ev("notification.updated", En.Notification),
  ev("account.updated", En.Account),
  ev("check_run.updated", En.CheckRun),
  ev("dot_mail.updated", En.DotMail),
  ev("info_task.updated", En.InfoTask),
  // ---- 里程碑 3（m3-spec 8.3） ----
  ev("memory.updated", En.Memory),
  ev("memory_usage.updated", En.MemoryUsage),
  /** 只增不改，用 recorded（照 conflict_check.recorded）。 */
  ev("memory_write.recorded", En.MemoryWrite),
  ev("memory_repo.updated", En.MemoryRepo),
  ev("user_profile.updated", En.UserProfile),
  ev("dot_compaction.updated", En.DotCompaction),
  // ---- 里程碑 4（m4-spec 13.1）：外部智能体条目的快照；删除另发 runtime.deleted。 ----
  ev("runtime.updated", En.AgentRuntime),
  ev("runtime.deleted", z.object({ id: z.string() })),
  // ---- 里程碑 5（m5-spec 13.2） ----
  ev("api_token.updated", En.ApiToken),
  ev("schedule.updated", En.ScheduledTask),
  /** 不含任何密钥材料；轮换和重置的密文复用 secret.updated。 */
  ev("vault.updated", En.VaultState),
  ev("vault.unlocked", z.object({ failedAttempts: z.number().int().nonnegative() })),
  ev("data_dir.updated", En.DataDirState),
  /** 投影收到它时，把读模型里旧目录下的绝对路径换成新目录（server/src/store/path-rewrite.ts）。事件本身不改。 */
  ev("data_dir.moved", z.object({ moveId: z.string(), from: z.string(), to: z.string() })),
  // ---- 里程碑 6（m6-spec 4.7）：全局暂停的标记，投影写进 platform_state 的 paused 行（暂停着是快照，继续以后是 null） ----
  ev("platform.paused", En.PlatformPause),
  ev("platform.resumed", z.object({ at: z.string(), by: PlatformPauseVia })),
  ev(
    "conflict_check.recorded",
    z.object({
      projectId: z.string(),
      conflicts: z.array(z.object({ branchA: z.string(), branchB: z.string(), files: z.array(z.string()), fingerprint: z.string() })),
    }),
  ),
  ev("merge.updated", En.Merge),
  ev("process.updated", En.ManagedProcess),
  ev("watchdog.fired", z.object({ rule: z.string(), objectId: z.string(), version: z.number().int(), repeat: z.number().int().nullable() })),
  ev("settings.updated", Settings),
  ev("system.updated", En.SystemStatus),
  ev(
    "effect.settled",
    z.object({ effectId: z.string(), effectType: z.string(), outcome: z.string(), note: z.string().nullable() }),
  ),
  ev("timer.skipped", z.object({ commandType: z.string(), objectId: z.string(), reason: z.string() })),
  ev(
    "runtime.reconciled",
    z.object({ startedAt: z.string(), agents: z.number().int(), requests: z.number().int(), effects: z.number().int(), cleanedProcesses: z.number().int() }),
  ),
  ev("secret.updated", z.object({ name: z.string(), deleted: z.boolean(), ciphertext: z.string().nullable(), nonce: z.string().nullable() })),
  ev("leak.purged", z.object({ secretNames: z.array(z.string()), valueCount: z.number().int(), rewrittenEvents: z.number().int(), rewrittenFiles: z.number().int() })),
  // ---- 里程碑 7（m7-spec 12.2）：机器的快照；删除另发 machine.deleted。 ----
  ev("machine.updated", Machine),
  ev("machine.deleted", z.object({ id: z.string() })),
  /**
   * 实例编号（m7-spec 3.4，D-351）：第一次 machine.create 时 core 生成，和 machine.updated 在同一批事件里；以后的 machine.create 不再生成。
   * 投影进 platform_state（K2 块），重建读模型、搬数据目录后不变。
   */
  ev("remote.instance_created", z.object({ instanceId: RemoteInstanceId })),
]);
export type EventBody = z.infer<typeof EventBody>;
export type EventType = EventBody["type"];
export type EventOf<T extends EventType> = Extract<EventBody, { type: T }>;

/** 入库后的事件。 */
export interface StoredEvent {
  sequence: number;
  eventId: string;
  streamKind: z.infer<typeof StreamKind>;
  streamId: string;
  streamVersion: number;
  commandId: string | null;
  occurredAt: string;
  body: EventBody;
}

/** 事件属于哪个流（events 表的 stream_kind / stream_id）。 */
export function eventStream(body: EventBody): { kind: z.infer<typeof StreamKind>; id: string } {
  const p = body.payload as Record<string, unknown>;
  switch (body.type) {
    case "workflow.updated":
    case "workflow_artifact.recorded":
      return { kind: "dot", id: String(p.dotId) };
    case "project.created":
    case "project.updated":
      return { kind: "project", id: String(p.id) };
    case "command_config.updated":
    case "conflict_check.recorded":
      return { kind: "project", id: String(p.projectId) };
    case "workspace.updated":
      return { kind: "project", id: String(p.projectId) };
    case "merge.updated":
      return { kind: "project", id: String(p.projectId) };
    case "dot.created":
    case "dot.updated":
      return { kind: "dot", id: String(p.id) };
    case "dot_session.started":
    case "dot_session.ended":
    case "dot_session.updated":
    case "dot.turn.updated":
    case "delivery.updated":
    case "work_order.updated":
      return { kind: "dot", id: String(p.dotId) };
    case "dot.message.appended":
    case "dot.message.excluded":
      return { kind: "dot", id: String(p.dotId) };
    case "dot_mail.updated":
      return { kind: "dot", id: String(p.toDotId) };
    case "info_task.updated":
      return { kind: "dot", id: String(p.dotId) };
    // 里程碑 3：记忆和压缩跟着 Dot 走；用户档案的仓库和档案本身是全局的。
    case "memory.updated":
    case "memory_usage.updated":
    case "dot_compaction.updated":
      return { kind: "dot", id: String(p.dotId) };
    case "memory_write.recorded":
      return String(p.scope) === "profile" ? { kind: "system", id: "profile" } : { kind: "dot", id: String(p.scope) };
    case "memory_repo.updated":
      return String(p.id) === "profile" ? { kind: "system", id: "profile" } : { kind: "dot", id: String(p.id) };
    case "user_profile.updated":
      return { kind: "system", id: "profile" };
    // 里程碑 4：外部智能体条目是全局的。
    case "runtime.updated":
    case "runtime.deleted":
      return { kind: "system", id: "runtimes" };
    // 里程碑 5（m5-spec 13.2）：令牌的流编号是令牌编号；定时任务跟着 Dot 走；密钥库、数据目录各一个系统流。
    case "api_token.updated":
      return { kind: "system", id: String(p.id) };
    case "schedule.updated":
      return { kind: "dot", id: String(p.dotId) };
    case "vault.updated":
    case "vault.unlocked":
      return { kind: "system", id: "vault" };
    case "data_dir.updated":
    case "data_dir.moved":
      return { kind: "system", id: "data_dir" };
    // 里程碑 6（m6-spec 4.7）：全局暂停一个系统流。
    case "platform.paused":
    case "platform.resumed":
      return { kind: "system", id: "platform" };
    // 里程碑 7（m7-spec 12.2）：机器是全局的，一个系统流（照外部智能体条目）；实例编号算平台自己的状态。
    case "machine.updated":
    case "machine.deleted":
      return { kind: "system", id: "machines" };
    case "remote.instance_created":
      return { kind: "system", id: "platform" };
    case "agent.updated":
      return { kind: "agent", id: String(p.id) };
    case "agent_turn.updated":
    case "item.updated":
      return { kind: "agent", id: String(p.agentId) };
    case "request.updated":
    case "notification.updated":
      if (p.agentId) return { kind: "agent", id: String(p.agentId) };
      if (p.dotId) return { kind: "dot", id: String(p.dotId) };
      return { kind: "system", id: "system" };
    case "check_run.updated":
      if (p.agentId) return { kind: "agent", id: String(p.agentId) };
      return { kind: "system", id: "checks" };
    case "process.updated":
      if (p.agentId) return { kind: "agent", id: String(p.agentId) };
      return { kind: "system", id: "processes" };
    default:
      return { kind: "system", id: "system" };
  }
}
