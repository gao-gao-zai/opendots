// SPDX-License-Identifier: GPL-3.0-or-later
// 读模型集合到表的映射（m1-spec 5.7）：哪些字段有单独的列、怎么从实体填列、怎么从行还原实体。
// 采用"索引列 + payload_json"的写法；dot_messages 例外：message_json 只放 pi 的消息，dotId 从 dot_sessions 连接得到。
import type { Collection, Entities } from "@opendots/core";
import type { SqlValue } from "../db/database.ts";

type Getter = (e: Record<string, unknown>) => SqlValue;

export interface TableSpec {
  collection: Collection;
  table: string;
  /** 主键列。 */
  pk: readonly string[];
  /** 列 → 从实体取值。不含 payload_json。 */
  columns: Record<string, Getter>;
  /** 实体字段 → SQL 表达式（筛选、排序用）。字段在列里原样存放时才登记。 */
  fields: Record<string, string>;
  /** 有没有 payload_json 列。 */
  payload: boolean;
  /** SELECT 的 FROM 部分，别名统一用 t。 */
  from: string;
  /** SELECT 的列。 */
  select: string;
  /** 主键表达式（排序时的次序和 keyOf 一致）。 */
  keyExpr: string;
  /** 行还原成实体。 */
  fromRow(row: Record<string, unknown>): unknown;
}

/** undefined 变成 null，布尔变成 1/0，其余原样。 */
export function sqlValue(v: unknown): SqlValue {
  if (v === undefined || v === null) return null;
  if (typeof v === "boolean") return v ? 1 : 0;
  if (typeof v === "number" || typeof v === "string" || typeof v === "bigint") return v;
  return JSON.stringify(v);
}

const f =
  (field: string): Getter =>
  (e) =>
    sqlValue(e[field]);

/** 列名 → 字段名，生成 columns 和 fields。 */
function plain(map: Record<string, string>): { columns: Record<string, Getter>; fields: Record<string, string> } {
  const columns: Record<string, Getter> = {};
  const fields: Record<string, string> = {};
  for (const [col, field] of Object.entries(map)) {
    columns[col] = f(field);
    fields[field] = `t.${col}`;
  }
  return { columns, fields };
}

function payloadTable(collection: Collection, table: string, pkCol: string, map: Record<string, string>): TableSpec {
  const { columns, fields } = plain({ [pkCol]: "id", ...map });
  return {
    collection,
    table,
    pk: [pkCol],
    columns,
    fields,
    payload: true,
    from: `${table} t`,
    select: "t.payload_json AS payload_json",
    keyExpr: `t.${pkCol}`,
    fromRow: (row) => JSON.parse(String(row.payload_json)),
  };
}

const dotMessages: TableSpec = (() => {
  const { columns, fields } = plain({
    dot_session_id: "sessionId",
    ordinal: "ordinal",
    message_id: "messageId",
    role: "role",
    excluded: "excluded",
    created_at: "createdAt",
  });
  columns.message_json = (e) => JSON.stringify(e.message ?? null);
  // 状态板快照（m2-spec 3.3）：这张表没有 payload_json，单放一列（003_chief_dot.sql）。
  columns.board_json = (e) => (e.board === undefined || e.board === null ? null : JSON.stringify(e.board));
  fields.dotId = "s.dot_id";
  return {
    collection: "dotMessages",
    table: "dot_messages",
    pk: ["dot_session_id", "ordinal"],
    columns,
    fields,
    payload: false,
    from: "dot_messages t LEFT JOIN dot_sessions s ON s.dot_session_id = t.dot_session_id",
    select:
      "s.dot_id AS dot_id, t.dot_session_id AS dot_session_id, t.ordinal AS ordinal, t.message_id AS message_id, t.role AS role, t.excluded AS excluded, t.created_at AS created_at, t.message_json AS message_json, t.board_json AS board_json",
    keyExpr: "(t.dot_session_id || ':' || t.ordinal)",
    fromRow: (row) => ({
      dotId: row.dot_id === null || row.dot_id === undefined ? "" : String(row.dot_id),
      sessionId: String(row.dot_session_id),
      ordinal: Number(row.ordinal),
      messageId: String(row.message_id),
      role: String(row.role),
      excluded: Number(row.excluded) === 1,
      createdAt: String(row.created_at),
      message: JSON.parse(String(row.message_json)),
      board: row.board_json === null || row.board_json === undefined ? null : JSON.parse(String(row.board_json)),
    }),
  };
})();

/**
 * 里程碑 7（015_machines.sql，m7-spec 12.5）：实体在哪台机器上。列里本机写空串（UNIQUE (machine_id, root_path) 要它不是 NULL），
 * 实体里本机是 null；筛选按 NULLIF 换回 null，和内存读模型的语义一样（machineId: null 找本机的）。
 */
function withMachine(spec: TableSpec): TableSpec {
  spec.columns.machine_id = (e) => {
    const v = e.machineId;
    return typeof v === "string" ? v : "";
  };
  spec.fields.machineId = "NULLIF(t.machine_id, '')";
  return spec;
}

const dotSessions: TableSpec = (() => {
  const spec = payloadTable("dotSessions", "dot_sessions", "dot_session_id", {
    dot_id: "dotId",
    status: "status",
    nonce: "nonce",
    system_prompt: "systemPrompt",
    started_at: "startedAt",
    ended_at: "endedAt",
  });
  spec.columns.tools_json = (e) => JSON.stringify(e.tools ?? []);
  return spec;
})();

export const TABLES: { [C in Collection]: TableSpec } = {
  projects: withMachine(payloadTable("projects", "projects", "project_id", { root_path: "rootPath", updated_at: "updatedAt" })),
  commandConfigs: payloadTable("commandConfigs", "command_configs", "command_config_id", {
    project_id: "projectId",
    kind: "kind",
    status: "status",
  }),
  workspaces: withMachine(
    payloadTable("workspaces", "workspaces", "workspace_id", {
      project_id: "projectId",
      path: "path",
      kind: "kind",
      status: "status",
    }),
  ),
  dots: (() => {
    const spec = payloadTable("dots", "dots", "dot_id", {
      status: "status",
      current_session_id: "currentSessionId",
      updated_at: "updatedAt",
    });
    // 身份（m2-spec 2.4）：M1 留下、还没 upcast 的实体没有 role，按专业 Dot 写。
    spec.columns.role = (e) => sqlValue(e.role ?? "specialist");
    spec.fields.role = "t.role";
    return spec;
  })(),
  dotSessions,
  dotMessages,
  dotTurns: payloadTable("dotTurns", "dot_turns", "dot_turn_id", {
    dot_session_id: "sessionId",
    // 004_history_indexes.sql：按 Dot 查今天的轮次、最近一轮。
    dot_id: "dotId",
    started_at: "startedAt",
    ended_at: "endedAt",
    input_tokens: "inputTokens",
    output_tokens: "outputTokens",
    cost_usd: "costUsd",
    error_kind: "errorKind",
  }),
  deliveries: payloadTable("deliveries", "deliveries", "delivery_id", {
    dot_id: "dotId",
    dot_session_id: "sessionId",
    status: "status",
    kind: "kind",
    source: "source",
    created_at: "createdAt",
    delivered_at: "deliveredAt",
  }),
  workOrders: payloadTable("workOrders", "work_orders", "work_order_id", {
    dot_id: "dotId",
    status: "status",
    origin: "origin",
    updated_at: "updatedAt",
    issuer_dot_id: "issuerDotId",
    dedupe_key: "dedupeKey",
    // 004_history_indexes.sql：每小时下单数按建单时间取；引用原单的单按原单编号查。
    created_at: "createdAt",
    based_on_work_order_id: "basedOnWorkOrderId",
  }),
  agents: withMachine(payloadTable("agents", "agents", "agent_id", {
    dot_id: "dotId",
    work_order_id: "workOrderId",
    workspace_id: "workspaceId",
    execution_kind: "executionKind",
    account_id: "accountId",
    driver: "driver",
    status: "status",
    dedupe_key: "dedupeKey",
    native_thread_id: "nativeThreadId",
    updated_at: "updatedAt",
    // ---- 里程碑 4（007_agent_runtimes.sql） ----
    runtime_id: "runtimeId",
    level_requested: "levelRequested",
    effective_network: "effectiveNetwork",
    capabilities: "capabilities",
    state_dir: "stateDir",
    cost_usd: "costUsd",
  })),
  agentTurns: (() => {
    const spec = payloadTable("agentTurns", "agent_turns", "turn_id", {
      agent_id: "agentId",
      ordinal: "ordinal",
      status: "status",
      native_turn_id: "nativeTurnId",
      checkpoint_commit: "checkpointCommit",
      started_at: "startedAt",
      completed_at: "completedAt",
      // ---- 里程碑 5（010_budget_schedules.sql）：花费按 Dot、任务单汇总 ----
      dot_id: "dotId",
      work_order_id: "workOrderId",
    });
    // 花费只对 spend.costUsd 求和（StateView.sum），走 (dot_id, started_at, cost_usd)、(work_order_id, cost_usd) 覆盖索引。
    // 不是数（单价未知、没有花费记录）的写 NULL，求和时不计，和内存读模型一样。
    const spend = (e: Record<string, unknown>) => e.spend as { costUsd?: unknown; source?: unknown } | null | undefined;
    spec.columns.cost_usd = (e) => {
      const v = spend(e)?.costUsd;
      return typeof v === "number" && Number.isFinite(v) ? v : null;
    };
    spec.columns.cost_source = (e) => sqlValue(spend(e)?.source);
    spec.fields["spend.costUsd"] = "t.cost_usd";
    spec.fields["spend.source"] = "t.cost_source";
    return spec;
  })(),
  items: payloadTable("items", "items", "item_id", {
    agent_id: "agentId",
    turn_id: "turnId",
    ordinal: "ordinal",
    type: "type",
    status: "status",
    updated_at: "updatedAt",
  }),
  requests: (() => {
    const spec = payloadTable("requests", "requests", "request_id", {
      agent_id: "agentId",
      dot_id: "dotId",
      kind: "kind",
      status: "status",
      response_capability: "responseCapability",
      created_at: "createdAt",
      resolved_at: "resolvedAt",
    });
    // 与 017 的表达式索引一致；旧请求缺少审核字段时 json_extract 返回 NULL。
    for (const field of ["autoReview.startedAt", "autoReview.workOrderId", "autoReview.usage.costUsd"]) {
      spec.fields[field] = `json_extract(t.payload_json, '$.${field}')`;
    }
    return spec;
  })(),
  notifications: payloadTable("notifications", "notifications", "notification_id", {
    dot_id: "dotId",
    agent_id: "agentId",
    kind: "kind",
    status: "status",
    created_at: "createdAt",
  }),
  accounts: payloadTable("accounts", "accounts", "account_id", {
    driver: "driver",
    limited_until: "limitedUntil",
    updated_at: "updatedAt",
    runtime_id: "runtimeId",
  }),
  checkRuns: payloadTable("checkRuns", "check_runs", "check_run_id", {
    kind: "kind",
    agent_id: "agentId",
    merge_id: "mergeId",
    workspace_id: "workspaceId",
    status: "status",
    started_at: "startedAt",
    completed_at: "completedAt",
  }),
  merges: payloadTable("merges", "merges", "merge_id", {
    project_id: "projectId",
    target_branch: "targetBranch",
    source_branch: "sourceBranch",
    status: "status",
    merge_commit: "mergeCommit",
    updated_at: "updatedAt",
  }),
  // ---- 里程碑 2（003_chief_dot.sql） ----
  dotMails: payloadTable("dotMails", "dot_mails", "dot_mail_id", {
    from_dot_id: "fromDotId",
    to_dot_id: "toDotId",
    kind: "kind",
    work_order_id: "workOrderId",
    created_at: "createdAt",
  }),
  infoTasks: (() => {
    const spec = payloadTable("infoTasks", "info_tasks", "info_task_id", {
      dot_id: "dotId",
      work_order_id: "workOrderId",
      mode: "mode",
      status: "status",
      dedupe_key: "dedupeKey",
      created_at: "createdAt",
      started_at: "startedAt",
      completed_at: "completedAt",
      updated_at: "updatedAt",
    });
    // 005_info_task_cost.sql：日花费只对 usage.costUsd 求和（StateView.sum），走 (dot_id, started_at, cost_usd) 覆盖索引，
    // 不读 payload_json（已完成的带着结果全文）。不是数的写 NULL，求和时不计，和内存读模型一样。
    spec.columns.cost_usd = (e) => {
      const v = (e.usage as { costUsd?: unknown } | null | undefined)?.costUsd;
      return typeof v === "number" && Number.isFinite(v) ? v : null;
    };
    spec.fields["usage.costUsd"] = "t.cost_usd";
    return spec;
  })(),
  processes: withMachine(payloadTable("processes", "processes", "process_id", {
    owner_kind: "ownerKind",
    owner_id: "ownerId",
    agent_id: "agentId",
    generation: "generation",
    pid: "pid",
    started_at_os: "startedAtOs",
    command_line: "commandLine",
    container: "container",
    status: "status",
    updated_at: "updatedAt",
  })),
  // ---- 里程碑 3（006_memory_compaction.sql） ----
  memories: payloadTable("memories", "memories", "memory_id", {
    dot_id: "dotId",
    status: "status",
    type: "type",
    title: "title",
    updated_at: "updatedAt",
  }),
  // 主键是记忆编号（MemoryUsage.id 就是记忆编号）。
  memoryUsage: payloadTable("memoryUsage", "memory_usage", "memory_id", {
    dot_id: "dotId",
    use_count: "useCount",
    last_used_at: "lastUsedAt",
  }),
  memoryWrites: payloadTable("memoryWrites", "memory_writes", "memory_write_id", {
    scope: "scope",
    rev: "rev",
    memory_id: "memoryId",
    op: "op",
    by_kind: "by",
    at: "at",
  }),
  // 主键是仓库的 scope（Dot 编号或 profile），MemoryRepo.id 就是它。
  memoryRepos: payloadTable("memoryRepos", "memory_repos", "scope", {
    head_rev: "headRev",
    committed_rev: "committedRev",
    updated_at: "updatedAt",
  }),
  userProfile: payloadTable("userProfile", "user_profile", "profile_id", {
    rev: "rev",
    updated_at: "updatedAt",
  }),
  dotCompactions: payloadTable("dotCompactions", "dot_compactions", "dot_compaction_id", {
    dot_id: "dotId",
    dot_session_id: "sessionId",
    trigger: "trigger",
    status: "status",
    started_at: "startedAt",
    ended_at: "endedAt",
    cost_usd: "costUsd",
  }),
  // ---- 里程碑 4（007_agent_runtimes.sql）。JSON 字段由 sqlValue 存成文本；检测状态另放一列 state。 ----
  agentRuntimes: (() => {
    const spec = payloadTable("agentRuntimes", "agent_runtimes", "runtime_id", {
      kind: "kind",
      name: "name",
      source: "source",
      enabled: "enabled",
      account_id: "accountId",
      default_model: "defaultModel",
      launch_json: "launch",
      model_api_json: "modelApi",
      claude_json: "claude",
      builtin_json: "builtin",
      antigravity_json: "antigravity",
      status_json: "status",
      created_at: "createdAt",
      updated_at: "updatedAt",
    });
    spec.columns.state = (e) => sqlValue((e.status as { state?: unknown } | null | undefined)?.state ?? "unknown");
    return withMachine(spec);
  })(),
  // ---- 里程碑 5（010_budget_schedules.sql、011_api_tokens.sql） ----
  apiTokens: payloadTable("apiTokens", "api_tokens", "token_id", {
    token_hash: "tokenHash",
    status: "status",
  }),
  scheduledTasks: payloadTable("scheduledTasks", "scheduled_tasks", "schedule_id", {
    dot_id: "dotId",
    status: "status",
    next_run_at: "nextRunAt",
    updated_at: "updatedAt",
  }),
  skillPackages: payloadTable("skillPackages", "skill_packages", "skill_package_id", {
    skill_id: "skillId", version: "version", enabled: "enabled", source: "source", created_at: "createdAt", updated_at: "updatedAt",
  }),
  modelProfiles: payloadTable("modelProfiles", "model_profiles", "model_profile_id", {
    provider: "provider", enabled: "enabled", origin: "origin", updated_at: "updatedAt",
  }),
  workflows: payloadTable("workflows", "workflows", "workflow_id", {
    dot_id: "dotId", work_order_id: "workOrderId", workspace_id: "workspaceId", revision: "revision", state: "state", updated_at: "updatedAt",
  }),
  workflowArtifacts: payloadTable("workflowArtifacts", "workflow_artifacts", "workflow_artifact_id", {
    workflow_id: "workflowId", dot_id: "dotId", revision: "revision", operation_id: "operationId", kind: "kind", version: "version",
    source_agent_id: "sourceAgentId", source_turn_id: "sourceTurnId", created_at: "createdAt",
  }),
  // ---- 里程碑 7（015_machines.sql） ----
  machines: payloadTable("machines", "machines", "machine_id", { name: "name", updated_at: "updatedAt" }),
};

/** 投影写入的所有读模型表（重建时清空，D-129）。web_sessions、api_token_usage 不是投影，不在这里。 */
export const READ_MODEL_TABLES: readonly string[] = [
  ...Object.values(TABLES).map((t) => t.table),
  "all_order_summaries",
  "dot_projects",
  "conflict_reports",
  "settings",
  "secrets",
  "projection_meta",
  // 记忆全文索引（006_memory_compaction.sql，m3-spec 4.1）：Projector 写 memories 时同步维护，重建时一起清空。
  "memory_fts",
  "memory_fts_rows",
  // 里程碑 5（012_platform_state.sql）：vault、data_dir 两行。
  "platform_state",
];

/** 实体对应的整行（列名 → 值），upsert 用。 */
export function entityRow<C extends Collection>(spec: TableSpec, e: Entities[C], payloadJson?: string): Record<string, SqlValue> {
  const src = e as unknown as Record<string, unknown>;
  const row: Record<string, SqlValue> = {};
  for (const [col, get] of Object.entries(spec.columns)) row[col] = get(src);
  if (spec.payload) row.payload_json = payloadJson ?? JSON.stringify(e);
  return row;
}
