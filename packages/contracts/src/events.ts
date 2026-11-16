// SPDX-License-Identifier: GPL-3.0-or-later
// 事件（m1-spec 5.4）。多数事件带实体的完整快照，投影直接覆盖写入。
import { z } from "zod";
import * as En from "./entities.ts";
import { Settings } from "./settings.ts";
import { StreamKind } from "./enums.ts";

function ev<T extends string, P extends z.ZodType>(type: T, payload: P) {
  return z.object({ type: z.literal(type), payload });
}

export const EventBody = z.discriminatedUnion("type", [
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
