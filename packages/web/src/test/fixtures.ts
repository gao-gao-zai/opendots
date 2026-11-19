// SPDX-License-Identifier: GPL-3.0-or-later
// 测试用的实体和事件。
import {
  codexCapabilities,
  type Agent,
  type AgentRuntime,
  type Dot,
  type DotMessage,
  type EventBody,
  type Item,
  type ModelRef,
  type Notification,
  type Request,
  type StoredEvent,
  type Workspace,
} from "@opendots/contracts";
import type { ApiTokenView } from "../api/tokens.ts";

const AT = "2026-11-15T10:00:00.000Z";

export function agent(over: Partial<Agent> = {}): Agent {
  return {
    id: "ag_1",
    dotId: "dot_1",
    workOrderId: "wo_1",
    workspaceId: "ws_1",
    accountId: "acc_1",
    driver: "codex",
    status: "running",
    title: "读代码",
    brief: "看看 src 里有什么",
    model: null,
    reasoningEffort: null,
    preset: "read_only",
    network: false,
    changeScope: null,
    allowSharedWrite: false,
    dedupeKey: null,
    nativeThreadId: null,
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
    version: 1,
    createdAt: AT,
    updatedAt: AT,
    createdBy: "dot",
    takenOverAt: null,
    runningSince: null,
    patrolMark: null,
    errorStreak: null,
    failedTurnStreak: 0,
    runtimeId: "rt:codex",
    levelRequested: null,
    effectiveNetwork: false,
    capabilities: codexCapabilities(),
    stateDir: null,
    costUsd: null,
    reportServerName: "opendots_agent",
    createdViaTokenId: null,
    ...over,
  };
}

/** dot() 的 API 模型；里程碑 5 起 Dot.model 可以为 null（外部大脑），测试改模型时从这里展开。 */
export const DOT_MODEL: ModelRef = { provider: "anthropic", modelId: "claude-x", reasoning: null, baseUrl: null, apiKeySecret: null, contextWindow: 200_000 };

export function dot(over: Partial<Dot> = {}): Dot {
  return {
    id: "dot_1",
    name: "前端 Dot",
    charter: "负责网页",
    model: DOT_MODEL,
    projectIds: ["prj_1"],
    permissionCeiling: "workspace_write",
    orchestrationGuide: null,
    status: "idle",
    pauseReason: null,
    errorMessage: null,
    currentSessionId: "dss_1",
    rotating: false,
    usageWarned: false,
    createdAt: AT,
    updatedAt: AT,
    role: "specialist",
    patrolIntervalMin: null,
    patrol: { seq: 0, lastAt: null },
    compacting: false,
    brain: { kind: "api" },
    budget: { daily: { kind: "inherit" }, monthly: { kind: "inherit" } },
    pausedPeriod: null,
    pausedUntil: null,
    capOverride: {},
    ...over,
  };
}

export function request(over: Partial<Request> = {}): Request {
  return {
    id: "req_1",
    kind: "agent_approval",
    status: "pending",
    responseCapability: "live",
    agentId: "ag_1",
    dotId: "dot_1",
    turnId: null,
    generation: 1,
    nativeMethod: null,
    nativeParams: null,
    title: "要执行命令",
    body: "rm -rf build",
    hasFullText: true,
    isBlocking: true,
    options: [],
    data: null,
    response: null,
    answeredBy: null,
    notResumableReason: null,
    reminders: 0,
    createdAt: AT,
    answeredAt: null,
    resolvedAt: null,
    ...over,
  };
}

export function notification(over: Partial<Notification> = {}): Notification {
  return {
    id: "ntf_1",
    kind: "usage_warning",
    status: "unread",
    dotId: "dot_1",
    agentId: null,
    workOrderId: null,
    title: "用量提醒",
    body: "已用 12 万 token",
    createdAt: AT,
    readAt: null,
    ...over,
  };
}

export function workspace(over: Partial<Workspace> = {}): Workspace {
  return {
    id: "ws_1",
    projectId: "prj_1",
    path: "/tmp/ws_1",
    kind: "worktree",
    status: "ready",
    branch: "od/x",
    baseRef: "main",
    shortName: "x",
    workOrderId: null,
    mergeId: null,
    initFailReason: null,
    initCheckRunId: null,
    artifacts: [],
    createdAt: AT,
    updatedAt: AT,
    ...over,
  };
}

export function item(over: Partial<Item> = {}): Item {
  return {
    id: "itm_1",
    agentId: "ag_1",
    turnId: "agt_1",
    ordinal: 0,
    type: "command",
    status: "in_progress",
    nativeId: null,
    text: null,
    command: "pnpm test",
    cwd: "/tmp/ws_1",
    exitCode: null,
    outputTail: null,
    outputFile: null,
    files: null,
    requestId: null,
    createdAt: AT,
    updatedAt: AT,
    tool: null,
    ...over,
  };
}

export function dotMessage(over: Partial<DotMessage> = {}): DotMessage {
  return {
    dotId: "dot_1",
    sessionId: "dss_1",
    ordinal: 0,
    messageId: "dmsg_0",
    role: "user",
    excluded: false,
    createdAt: AT,
    message: { role: "user", content: "你好", timestamp: 0 },
    board: null,
    ...over,
  };
}

let seq = 0;
export function stored(body: EventBody, sequence = ++seq): StoredEvent {
  return {
    sequence,
    eventId: `evt_${sequence}`,
    streamKind: "system",
    streamId: "system",
    streamVersion: sequence,
    commandId: null,
    occurredAt: AT,
    body,
  };
}

/** GET /api-tokens 的一项（m5-spec 5.1，服务端的 ApiTokenView）。 */
export function tokenView(over: Partial<ApiTokenView> = {}): ApiTokenView {
  return {
    id: "tok_1",
    name: "笔记本上的 Claude Code",
    scope: "operate",
    status: "active",
    expiresAt: "2027-02-17T00:00:00.000Z",
    createdAt: "2026-11-19T01:00:00.000Z",
    claimedAt: "2026-11-19T01:02:00.000Z",
    revokedAt: null,
    lastUsedAt: "2026-11-19T06:00:00.000Z",
    expired: false,
    pairingExpiresAt: null,
    ...over,
  };
}

/** 外部智能体条目（m4-spec 2.2）：默认是可用的 Codex，Dot 工具核对过了（m5-spec 3.3）。 */
export function runtime(over: Partial<AgentRuntime> = {}): AgentRuntime {
  return {
    id: "rt:codex",
    kind: "codex",
    name: "Codex",
    source: "builtin",
    enabled: true,
    accountId: "acc:codex:default",
    defaultModel: "gpt-5.5-codex",
    launch: null,
    modelApi: null,
    claude: null,
    status: {
      state: "ready",
      version: "0.169.0",
      versionMessage: null,
      models: ["gpt-5.5-codex", "gpt-5.5-mini"],
      efforts: ["low", "medium", "high"],
      supportedLevels: [],
      capabilities: null,
      message: null,
      probedAt: AT,
      dotToolCheck: { version: "0.169.0", model: "gpt-5.5-codex", configFingerprint: "f", ok: true, visibleTools: [], message: null, checkedAt: AT },
    },
    createdAt: AT,
    updatedAt: AT,
    ...over,
  };
}
