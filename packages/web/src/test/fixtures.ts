// SPDX-License-Identifier: GPL-3.0-or-later
// 测试用的实体和事件。
import {
  AgentTurn,
  codexCapabilities,
  type Agent,
  type AgentSpend,
  type AgentRuntime,
  type Dot,
  type DotCompactionListItem,
  type DotMessage,
  type EventBody,
  type Item,
  type ModelRef,
  type Notification,
  type Request,
  type ScheduledTask,
  type StoredEvent,
  type Workspace,
} from "@opendots/contracts";
import type { ApiTokenView } from "../api/tokens.ts";
import type { DotBrainView } from "../api/dotBrain.ts";
import type { DotCosts, PeriodCost } from "../api/costs.ts";
import type { ScheduleRow } from "../api/schedules.ts";
import type { DataDirCheckResult, DataDirView } from "../api/dataDir.ts";
import type { VaultInfo } from "../api/vault.ts";

const AT = "2026-11-15T10:00:00.000Z";

export function agent(over: Partial<Agent> = {}): Agent {
  return {
    id: "ag_1",
    machineId: null,
    dotId: "dot_1",
    workOrderId: "wo_1",
    workspaceId: "ws_1",
    executionKind: "workspace",
    hostEnvironment: null,
    nativeThreadEnvironmentGeneration: null,
    workflowId: null,
    workflowOperationId: null,
    workflowRole: null,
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
    hostMachineIds: [],
    model: DOT_MODEL,
    projectIds: ["prj_1"],
    allowHostAgents: false,
    skillIds: [],
    workflowPolicy: "off",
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
    machineId: null,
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
    machineId: null,
    remote: null,
    enabled: true,
    accountId: "acc:codex:default",
    defaultModel: "gpt-5.5-codex",
    launch: null,
    modelApi: null,
    claude: null,
    builtin: null,
    antigravity: null,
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

/** GET /dots/:id/brain（A 块的 DotBrainResponse）：在跑的 Codex，自检和核对都过了。 */
export function brainView(over: Partial<DotBrainView> = {}): DotBrainView {
  return {
    dotId: "dot_1",
    brain: { kind: "codex", runtimeId: "rt:codex", model: null, effort: null, contextWindow: null, readOnlyCommandsAck: false },
    process: "running",
    sessionId: "dss_1",
    nativeThreadId: "thr_1",
    brainGeneration: 1,
    version: "0.169.0",
    costSource: "unmetered",
    selfCheck: { ok: true, message: null, visibleTools: ["memory_write", "workspace_read", "agent_spawn"] },
    contextWindow: 258_400,
    autoCompactLimit: 232_560,
    usage: { tokens: 41_000, quality: "exact", at: AT },
    baseOverheadTokens: 15_000,
    turnActive: false,
    lastError: null,
    runtime: { id: "rt:codex", name: "Codex", enabled: true, state: "ready", version: "0.169.0" },
    dotToolCheck: { version: "0.169.0", model: "gpt-5.5-codex", configFingerprint: "f", ok: true, visibleTools: [], message: null, checkedAt: AT },
    limits: { limit: 232_560, trigger: 150_000, hard: 220_932 },
    costLabel: "走订阅额度，只显示 token 和额度百分比；日、月上限不生效",
    labels: [
      { rule: "Dot 只拿到 OpenDots 的工具，按身份分发", guarantee: "platform", text: "MCP 这边平台强制" },
      { rule: "不执行命令、不改文件、不读源码", guarantee: "best_effort", text: "尽力而为。关掉自带工具……" },
      { rule: "只认来源为\"你\"的指令", guarantee: "best_effort", text: "只靠提示词" },
    ],
    ...over,
  };
}

function periodCost(over: Partial<PeriodCost> = {}): PeriodCost {
  return {
    period: "2026-11-19",
    from: "2026-11-18T16:00:00.000Z",
    to: "2026-11-19T16:00:00.000Z",
    self: 1.2,
    info: 0.03,
    agents: 0.4,
    totalUsd: 1.63,
    bySource: [
      { source: "measured", label: "平台按回应里的用量和单价计算，可能和服务商账单有出入", self: 1.2, info: 0.03, agents: 0, totalUsd: 1.23 },
      { source: "proxy_estimate", label: "平台按代理读到的用量估算", self: 0, info: 0, agents: 0.4, totalUsd: 0.4 },
    ],
    unpricedAgentTurns: 0,
    ...over,
  };
}

/** GET /dots/:id/costs：API Dot，设了每天 $2 的上限。 */
export function dotCosts(over: Partial<DotCosts> = {}): DotCosts {
  return {
    dotId: "dot_1",
    metered: true,
    status: "idle",
    pauseReason: null,
    pausedPeriod: null,
    capOverride: {},
    budget: { daily: { kind: "usd", usd: 2 }, monthly: { kind: "inherit" } },
    today: periodCost(),
    month: periodCost({ period: "2026-11", from: "2026-10-31T16:00:00.000Z", to: "2026-11-30T16:00:00.000Z", totalUsd: 12.5, self: 10, info: 0.5, agents: 2 }),
    caps: [{ scope: "dot", periodKind: "daily", period: "2026-11-19", limitUsd: 2, spentUsd: 1.63, overridden: false, reached: false, warned: true }],
    warnPercent: 80,
    autoResume: true,
    timeZoneNote: "日、月按平台进程的本地时区算",
    notes: {
      unknownPrice: "单价未知的花费不计入上限",
      unmetered: "走订阅额度、登录方式不明的不计入花费，上限对它们不生效",
      workOrderBudget: "任务单预算只算任务单下有计量的 Agent、信息搜集和自动审核，不含 Dot 自己的对话",
    },
    ...over,
  };
}

/** 定时任务（m5-spec 7.1）加上列表上服务端算的 describe、nextRunLocal。 */
export function scheduleRow(over: Partial<ScheduleRow> = {}): ScheduleRow {
  const t: ScheduledTask = {
    id: "sch_1",
    dotId: "dot_1",
    title: "每天早上看一眼 CI",
    instruction: "看一下昨晚的 CI 有没有挂，挂了就派 Agent 修",
    author: "user",
    viaTokenId: null,
    schedule: { kind: "daily", times: ["09:00"], weekdays: [1, 2, 3, 4, 5] },
    timezone: "Asia/Shanghai",
    catchUp: "once",
    status: "active",
    nextRunAt: "2026-11-20T01:00:00.000Z",
    seq: 1,
    lastFiredAt: null,
    lastDeliveryId: null,
    firedCount: 0,
    missedCount: 0,
    createdBy: "user",
    requestId: null,
    endsAt: null,
    createdAt: AT,
    updatedAt: AT,
  };
  return { ...t, describe: "每周一、二、三、四、五 09:00（Asia/Shanghai）", nextRunLocal: "2026-11-20 09:00", ...over };
}

/** 一次压缩（不带摘要全文）。 */
export function compactionItem(over: Partial<DotCompactionListItem> = {}): DotCompactionListItem {
  return {
    id: "dcp_1",
    dotId: "dot_1",
    sessionId: "dss_1",
    newSessionId: null,
    trigger: "threshold",
    resume: false,
    status: "completed",
    memoryFlush: "done",
    flushFromOrdinal: 10,
    method: "native",
    tokensBefore: 152_000,
    tokensAfter: 41_000,
    cutOrdinal: null,
    coveredFrom: null,
    costUsd: 0,
    turnIds: [],
    error: null,
    startedAt: AT,
    endedAt: AT,
    by: "opendots",
    ...over,
  };
}

/** 外部智能体一轮的花费（m5-spec 6.2）：代理估算，正常结束时记的。 */
export function agentSpend(over: Partial<AgentSpend> = {}): AgentSpend {
  return {
    seq: 3,
    requests: 4,
    inputTokens: 52_000,
    outputTokens: 2_100,
    cacheReadTokens: 30_000,
    cacheWriteTokens: 1_000,
    cacheWrite1hTokens: 0,
    model: "claude-sonnet-4-5",
    costUsd: 0.4231,
    source: "proxy_estimate",
    priceRef: "catalog:anthropic/claude-sonnet-4-5",
    complete: true,
    ...over,
  };
}

/** Agent 的一轮（用 contracts 的 schema 补默认值）。 */
export function agentTurn(over: Partial<AgentTurn> = {}): AgentTurn {
  return AgentTurn.parse({
    id: "turn_1",
    agentId: "ag_1",
    ordinal: 0,
    kind: "brief",
    status: "completed",
    nativeTurnId: null,
    input: "修登录页",
    checkpointCommit: null,
    checkpointError: null,
    report: null,
    reportFile: null,
    scope: null,
    checkRunId: null,
    endKind: "normal",
    failure: null,
    lastAgentMessage: null,
    startedAt: "2026-11-19T01:00:00.000Z",
    completedAt: "2026-11-19T01:10:00.000Z",
    dotId: "dot_1",
    workOrderId: "wo_1",
    ...over,
  });
}

/** GET /vault（m5-spec 11.1）：默认是解锁着的默认模式、3 个密钥。 */
export function vaultInfo(over: Partial<VaultInfo> = {}): VaultInfo {
  return {
    mode: "default",
    state: "unlocked",
    keyFile: "/home/u/.config/opendots/master.key",
    keyId: "0123456789abcdef0123456789abcdef",
    kdf: null,
    failedAttempts: 0,
    retryAfterMs: 0,
    secretCount: 3,
    undecryptable: [],
    notReplaced: [],
    replaced: [],
    argon2Supported: true,
    renamePending: false,
    lastUnlockFailedAttempts: null,
    notice: null,
    ...over,
  };
}

/** 口令模式（参数照 m5-spec 9.3）。 */
export function passVault(over: Partial<VaultInfo> = {}): VaultInfo {
  return vaultInfo({ mode: "passphrase", kdf: { alg: "argon2id", memoryKiB: 65536, passes: 3, parallelism: 4 }, ...over });
}

/** GET /data-dir（m5-spec 11.1）：默认位置、没搬过家、没有旧目录。 */
export function dataDirView(over: Partial<DataDirView> = {}): DataDirView {
  return {
    path: "/home/u/.opendots",
    source: "default",
    masterKeyFile: "/home/u/.config/opendots/master.key",
    relocationEnabled: true,
    gate: "open",
    sizes: {
      total: 1_288_490_189,
      files: 18_342,
      longestRelPath: 120,
      parts: [
        { name: "worktrees", bytes: 1_073_741_824 },
        { name: "opendots.db", bytes: 209_715_200 },
        { name: "logs", bytes: 5_033_165 },
      ],
    },
    previous: [],
    relocation: null,
    confirmMove: null,
    running: { agents: 2, dots: 1 },
    ...over,
  };
}

/** POST /data-dir/check 的结果：默认是通过、没有警告。 */
export function dataDirCheck(over: Partial<DataDirCheckResult> = {}): DataDirCheckResult {
  return {
    target: "/data/opendots",
    ok: true,
    problems: [],
    warnings: [],
    requiredBytes: 1_954_210_119,
    freeBytes: 53_687_091_200,
    sizes: dataDirView().sizes,
    ...over,
  };
}
