// SPDX-License-Identifier: GPL-3.0-or-later
// 核对表结构里每个 CHECK (列 IN (...)) 和 contracts 的枚举一致（m1-spec 5.7 说明第 1 条）。
// 在空库上跑完所有迁移，再从 sqlite_master 读表结构（m2-spec 7.7）：003 整表重建、ADD COLUMN 之后的结果才是真的。
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  ExperienceSourceState,
  ExperienceState,
  AgentPreset,
  ApiTokenStatus,
  AgentStatus,
  CheckRunKind,
  CheckRunStatus,
  CommandConfigKind,
  CommandConfigStatus,
  CompactionStatus,
  CompactionTrigger,
  DeliverySource,
  DeliveryStatus,
  DotMailKind,
  DotRole,
  DotSessionStatus,
  DotStatus,
  EffectStatus,
  InfoMode,
  InfoTaskStatus,
  MemoryAuthor,
  MemoryStatus,
  MemoryType,
  MemoryWriteOp,
  MergeStatus,
  NotificationStatus,
  PROFILE_SCOPE,
  ProcessOwnerKind,
  ProcessStatus,
  RequestKind,
  RequestStatus,
  ResponseCapability,
  RuntimeKind,
  RuntimeSource,
  RuntimeState,
  ScheduledTaskStatus,
  WorkOrderStatus,
  WorkflowState,
  WorkflowArtifactKind,
  WorkspaceKind,
  WorkspaceStatus,
} from "@opendots/contracts";
import { describe, expect, it } from "vitest";
import { openDatabase } from "./database.ts";
import { defaultMigrationsDir, listMigrations } from "./migrate.ts";

/** 命令回执的状态没有单独的枚举，取值来自 types.ts 的 Receipt。 */
const RECEIPT_STATUS = ["accepted", "rejected"] as const;

const EXPECTED: Record<string, readonly (string | number)[]> = {
  "config_changes.decision": ["approved", "rejected", "conflict"],
  "command_receipts.status": RECEIPT_STATUS,
  "coordination_pending.state": ["pending", "running", "checked"],
  "experience_sources.state": ExperienceSourceState.options,
  "experiences.state": ExperienceState.options,
  "effects.status": EffectStatus.options,
  "command_configs.kind": CommandConfigKind.options,
  "command_configs.status": CommandConfigStatus.options,
  "workspaces.kind": WorkspaceKind.options,
  "workspaces.status": WorkspaceStatus.options,
  "dots.status": DotStatus.options,
  "dots.role": DotRole.options,
  "dot_sessions.status": DotSessionStatus.options,
  "dot_messages.excluded": [0, 1],
  "deliveries.status": DeliveryStatus.options,
  "deliveries.source": DeliverySource.options,
  "work_orders.status": WorkOrderStatus.options,
  "agents.status": AgentStatus.options,
  "agents.execution_kind": ["workspace", "host"],
  "requests.kind": RequestKind.options,
  "requests.status": RequestStatus.options,
  "requests.response_capability": ResponseCapability.options,
  "notifications.status": NotificationStatus.options,
  "processes.owner_kind": ProcessOwnerKind.options,
  "processes.status": ProcessStatus.options,
  "check_runs.kind": CheckRunKind.options,
  "check_runs.status": CheckRunStatus.options,
  "merges.status": MergeStatus.options,
  // 里程碑 2（003_chief_dot.sql）
  "dot_mails.kind": DotMailKind.options,
  "info_tasks.mode": InfoMode.options,
  "info_tasks.status": InfoTaskStatus.options,
  // 里程碑 3（006_memory_compaction.sql）
  "memories.status": MemoryStatus.options,
  "memories.type": MemoryType.options,
  "memory_writes.op": MemoryWriteOp.options,
  "memory_writes.by_kind": MemoryAuthor.options,
  "user_profile.profile_id": [PROFILE_SCOPE],
  "dot_compactions.trigger": CompactionTrigger.options,
  "dot_compactions.status": CompactionStatus.options,
  // 里程碑 4（007_agent_runtimes.sql）
  "agent_runtimes.kind": RuntimeKind.options,
  // 里程碑 7（015_machines.sql）加了 machine。
  "agent_runtimes.source": RuntimeSource.options,
  "agent_runtimes.enabled": [0, 1],
  "agent_runtimes.state": RuntimeState.options,
  "agents.level_requested": AgentPreset.options,
  "agents.effective_network": [0, 1],
  // 里程碑 5（010_budget_schedules.sql、011_api_tokens.sql）
  "scheduled_tasks.status": ScheduledTaskStatus.options,
  "api_tokens.status": ApiTokenStatus.options,
  "skill_packages.enabled": [0, 1],
  "skill_packages.source": ["builtin", "imported"],
  "model_profiles.enabled": [0, 1],
  "model_profiles.origin": ["builtin", "user"],
  "workflows.state": WorkflowState.options,
  "workflow_artifacts.kind": WorkflowArtifactKind.options,
};

/** FTS5 自己建的影子表（memory_fts 的数据、索引、内容、文档长度、配置），不是迁移写的，不扫描。 */
const FTS_SHADOW_TABLES = new Set(["memory_fts_data", "memory_fts_idx", "memory_fts_content", "memory_fts_docsize", "memory_fts_config"]);

function stripComments(sql: string): string {
  return sql.replace(/--[^\n]*/g, "");
}

/** 找出一张表的建表语句里的 CHECK (列 IN (...))，以及只许一个值的 CHECK (列 = '值')（user_profile.profile_id）。 */
function extractChecks(table: string, createSql: string, out: Map<string, (string | number)[]>): void {
  const body = stripComments(createSql);
  const checkRe = /CHECK\s*\(\s*(\w+)\s+(?:IN\s*\(([^)]*)\)|=\s*('[^']*'|-?\d+))\s*\)/g;
  for (const m of body.matchAll(checkRe)) {
    const c = [m[0], m[1], m[2] ?? m[3]] as const;
    const key = `${table}.${c[1]}`;
    if (out.has(key)) throw new Error(`重复的 CHECK：${key}`);
    const values = c[2]!.split(",").map((s) => {
      const v = s.trim();
      if (/^'.*'$/.test(v)) return v.slice(1, -1);
      if (/^-?\d+$/.test(v)) return Number(v);
      throw new Error(`看不懂的取值 ${v}（字符串必须用单引号）`);
    });
    out.set(key, values);
  }
}

/** 空库上跑完所有迁移后的表结构。 */
function migratedChecks(): Map<string, (string | number)[]> {
  const db = openDatabase(":memory:");
  try {
    const out = new Map<string, (string | number)[]>();
    for (const t of db.all<{ name: string; sql: string }>("SELECT name, sql FROM sqlite_master WHERE type = 'table' AND sql IS NOT NULL ORDER BY name")) {
      if (FTS_SHADOW_TABLES.has(t.name)) continue;
      extractChecks(t.name, t.sql, out);
    }
    return out;
  } finally {
    db.close();
  }
}

describe("跑完所有迁移后的 CHECK 和 contracts 一致", () => {
  const checks = migratedChecks();

  it("每个 CHECK 都有对应的枚举，取值和顺序都相同", () => {
    for (const [key, values] of checks) {
      expect(EXPECTED[key], `没有登记的 CHECK：${key}`).toBeDefined();
      expect(values, key).toEqual([...EXPECTED[key]!]);
    }
  });

  it("登记的枚举都在表结构里出现", () => {
    for (const key of Object.keys(EXPECTED)) expect(checks.has(key), key).toBe(true);
  });

  it("迁移文件里没有双引号字符串（DQS=0）", () => {
    for (const m of listMigrations()) {
      const sql = readFileSync(join(defaultMigrationsDir(), m.name), "utf8");
      expect(stripComments(sql), m.name).not.toMatch(/"/);
    }
  });
});
