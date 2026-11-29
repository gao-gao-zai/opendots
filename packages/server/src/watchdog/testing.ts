// SPDX-License-Identifier: GPL-3.0-or-later
// 测试用的实体样例和读模型。只给测试用。
import { CODEX_RUNTIME_ID, codexCapabilities, type Account, type Agent, type EventBody, type Request, type StoredEvent } from "@opendots/contracts";
import { MemoryState } from "@opendots/core";
import type { EventFeed } from "../types.ts";

export const T0 = "2026-01-01T00:00:00.000Z";
export const atMs = (ms: number) => new Date(Date.parse(T0) + ms).toISOString();
export const MIN = 60_000;

export function makeAgent(over: Partial<Agent> = {}): Agent {
  return {
    id: "ag_a",
    machineId: null,
    workflowId: null,
    workflowOperationId: null,
    workflowRole: null,
    dotId: "dot_1",
    workOrderId: null,
    workspaceId: "ws_1",
    executionKind: "workspace",
    hostEnvironment: null,
    nativeThreadEnvironmentGeneration: null,
    accountId: "acc_1",
    driver: "codex",
    status: "running",
    title: "t",
    brief: "b",
    model: null,
    reasoningEffort: null,
    preset: "workspace_write",
    network: false,
    changeScope: null,
    allowSharedWrite: false,
    dedupeKey: null,
    nativeThreadId: "th_1",
    generation: 1,
    sessionLoaded: true,
    startCommit: null,
    currentTurnId: null,
    turnCount: 1,
    briefSent: true,
    outbox: [],
    pendingAnswerRequestIds: [],
    queuedReason: null,
    spawnApprovalRequestId: null,
    queuedAt: null,
    pendingIntent: null,
    queuedFrom: null,
    finishing: null,
    interruptRequested: false,
    limited: null,
    stopping: null,
    stopReason: null,
    failReason: null,
    archivePending: false,
    usage: null,
    lastActivityAt: null,
    idleSince: null,
    version: 3,
    createdAt: T0,
    updatedAt: T0,
    createdBy: "dot",
    takenOverAt: null,
    runningSince: null,
    patrolMark: null,
    errorStreak: null,
    failedTurnStreak: 0,
    runtimeId: CODEX_RUNTIME_ID,
    levelRequested: null,
    effectiveNetwork: false,
    capabilities: codexCapabilities(),
    stateDir: null,
    costUsd: null,
    // M5 之前开始的会话（m5-spec 5.10 第 1 点）：样例沿用旧的汇报服务名。
    reportServerName: "opendots",
    createdViaTokenId: null,
    ...over,
  };
}

export function makeRequest(over: Partial<Request> = {}): Request {
  return {
    id: "req_1",
    kind: "agent_approval",
    status: "pending",
    responseCapability: "live",
    agentId: "ag_a",
    dotId: "dot_1",
    turnId: null,
    generation: 1,
    nativeMethod: null,
    nativeParams: null,
    title: "t",
    body: "b",
    hasFullText: true,
    isBlocking: true,
    options: [],
    data: null,
    response: null,
    answeredBy: null,
    notResumableReason: null,
    reminders: 0,
    createdAt: T0,
    answeredAt: null,
    resolvedAt: null,
    ...over,
  };
}

export function makeAccount(over: Partial<Account> = {}): Account {
  return { id: "acc_1", driver: "codex", runtimeId: CODEX_RUNTIME_ID, label: "codex", limitedUntil: null, lastSnapshot: null, updatedAt: T0, ...over };
}

/** 内存读模型，外加一个可以手动发布的事件源。 */
export class FakeWorld implements EventFeed {
  readonly state = new MemoryState();
  private readonly listeners = new Set<(e: StoredEvent) => void>();

  subscribe(listener: (e: StoredEvent) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  /** 写进读模型并发布（等同于一次提交）。 */
  commit(body: EventBody, commandId: string | null = null): void {
    this.state.applyEvent(body, commandId);
    const e: StoredEvent = {
      sequence: this.state.sequence,
      eventId: `evt:${this.state.sequence}`,
      streamKind: "agent",
      streamId: String((body.payload as { id?: unknown; agentId?: unknown }).agentId ?? (body.payload as { id?: unknown }).id),
      streamVersion: this.state.sequence,
      commandId,
      occurredAt: T0,
      body,
    };
    for (const l of this.listeners) l(e);
  }

  putAgent(a: Agent): void {
    this.commit({ type: "agent.updated", payload: a });
  }

  putRequest(r: Request): void {
    this.commit({ type: "request.updated", payload: r });
  }

  putAccount(a: Account): void {
    this.commit({ type: "account.updated", payload: a });
  }

  listenerCount(): number {
    return this.listeners.size;
  }
}
