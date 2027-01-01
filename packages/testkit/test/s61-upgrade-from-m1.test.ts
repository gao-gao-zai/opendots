// SPDX-License-Identifier: GPL-3.0-or-later
// 场景 61（m2-spec 9.2）：从里程碑 1 升级。拿 M1 的数据库（有事件、有会话、有 Agent，其中一个 Agent 正在 `running`）跑 003，
// 读模型按事件重建，新字段都有默认值；过一个间隔照常巡检；`schema.test.ts` 核对迁移后的 CHECK 和枚举一致（7.7、5.2）。
import { copyFileSync } from "node:fs";
import { join } from "node:path";
import {
  DEFAULT_SETTINGS,
  ExperienceSourceState,
  ExperienceState,
  AgentPreset,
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
  ProcessOwnerKind,
  ProcessStatus,
  RequestKind,
  RequestStatus,
  ResponseCapability,
  RuntimeKind,
  RuntimeSource,
  RuntimeState,
  ApiTokenStatus,
  ScheduledTaskStatus,
  WorkOrderStatus,
  WorkflowState,
  WorkflowArtifactKind,
  WorkspaceKind,
  WorkspaceStatus,
  dotToolJsonSchemasV1,
} from "@opendots/contracts";
import { runStartOf } from "@opendots/core";
import { afterEach, describe, expect, it, vi } from "vitest";
import { Scenario, textOf, type TurnScript } from "../src/index.ts";
import { openDatabase, type Db } from "../../server/src/db/database.ts";
import { runMigrations } from "../../server/src/db/migrate.ts";
import { PROJECTION_NAME, PROJECTION_SCHEMA_VERSION, ensureProjections, projectionMeta } from "../../server/src/store/projector.ts";
import { SqliteStore } from "../../server/src/store/sqlite-store.ts";
import { InMemoryActivityTracker } from "../../server/src/watchdog/activity.ts";
import { evaluateWatchdog } from "../../server/src/watchdog/rules.ts";
import {
  M2_KEYS,
  M2_SETTINGS_KEYS,
  MIN,
  boardExtraOf,
  downgradeToM1,
  nextPatrol,
  openAllGates,
  openWorkOrder,
  quietM1Watchdog,
  sendFromDot,
  spawn,
  storedBatches,
} from "./helpers/g3-board-patrol.ts";

vi.setConfig({ testTimeout: 120_000 });

let s: Scenario | null = null;
const dbs: Db[] = [];
afterEach(async () => {
  openAllGates();
  for (const db of dbs.splice(0)) db.close();
  await s?.close();
  s = null;
});

function open(file: string): Db {
  const db = openDatabase(file, { migrate: false });
  dbs.push(db);
  return db;
}

// ---------- 照 server/src/db/schema.test.ts：跑完迁移后的 CHECK (列 IN (...)) 和 contracts 的枚举一一对应 ----------
// （不能直接 import 那个测试文件：会把它的用例注册进这个文件。这里用同一张表、同一个解析办法核对升级上来的库。）

const EXPECTED_CHECKS: Record<string, readonly (string | number)[]> = {
  "command_receipts.status": ["accepted", "rejected"],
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
  "dot_mails.kind": DotMailKind.options,
  "info_tasks.mode": InfoMode.options,
  "info_tasks.status": InfoTaskStatus.options,
  // 里程碑 3（006_memory_compaction.sql）。user_profile.profile_id 是 CHECK (列 = '值')，这里的解析办法不认，schema.test.ts 里核对。
  "memories.status": MemoryStatus.options,
  "memories.type": MemoryType.options,
  "memory_writes.op": MemoryWriteOp.options,
  "memory_writes.by_kind": MemoryAuthor.options,
  "dot_compactions.trigger": CompactionTrigger.options,
  "dot_compactions.status": CompactionStatus.options,
  // 里程碑 4（007_agent_runtimes.sql）
  "agent_runtimes.kind": RuntimeKind.options,
  "agent_runtimes.source": RuntimeSource.options,
  "agent_runtimes.enabled": [0, 1],
  "agent_runtimes.state": RuntimeState.options,
  "agents.level_requested": AgentPreset.options,
  "agents.effective_network": [0, 1],
  // 里程碑 5（010_budget_schedules.sql、011_api_tokens.sql）
  "scheduled_tasks.status": ScheduledTaskStatus.options,
  "api_tokens.status": ApiTokenStatus.options,
  // 014：平台 Skill、模型资料与协作。
  "skill_packages.enabled": [0, 1],
  "skill_packages.source": ["builtin", "imported"],
  "model_profiles.enabled": [0, 1],
  "model_profiles.origin": ["builtin", "user"],
  "workflows.state": WorkflowState.options,
  "workflow_artifacts.kind": WorkflowArtifactKind.options,
  "config_changes.decision": ["approved", "rejected", "conflict"],
};

function checksOf(db: Db): Map<string, (string | number)[]> {
  const out = new Map<string, (string | number)[]>();
  for (const t of db.all<{ name: string; sql: string }>("SELECT name, sql FROM sqlite_master WHERE type = 'table' AND sql IS NOT NULL ORDER BY name")) {
    const body = t.sql.replace(/--[^\n]*/g, "");
    for (const c of body.matchAll(/CHECK\s*\(\s*(\w+)\s+IN\s*\(([^)]*)\)\s*\)/g)) {
      const key = `${t.name}.${c[1]}`;
      if (out.has(key)) throw new Error(`重复的 CHECK：${key}`);
      out.set(
        key,
        c[2]!.split(",").map((x) => {
          const v = x.trim();
          if (/^'.*'$/.test(v)) return v.slice(1, -1);
          if (/^-?\d+$/.test(v)) return Number(v);
          throw new Error(`看不懂的取值 ${v}`);
        }),
      );
    }
  }
  return out;
}

function schemaOf(db: Db): { type: string; name: string; sql: string | null }[] {
  return db.all<{ type: string; name: string; sql: string | null }>(
    "SELECT type, name, sql FROM sqlite_master WHERE name NOT LIKE 'sqlite_%' ORDER BY type, name",
  );
}

const columns = (db: Db, table: string) => db.all<{ name: string }>(`PRAGMA table_info(${table})`).map((c) => c.name);

/** 这个快照（JSON）里出现了哪些第 2 个里程碑才有的键。 */
function m2KeysIn(collection: keyof typeof M2_KEYS, payload: Record<string, unknown>): string[] {
  return M2_KEYS[collection]!.filter((k) => Object.hasOwn(payload, k));
}

/** Agent 的脚本：「写说明」跑一条命令、交 done 的汇报、结束这一轮；「查额度」撞上额度（M1 会给你发通知）；别的一直跑着不结束。 */
const script: TurnScript = async (sess, turn) => {
  if (turn.text.includes("查额度")) {
    sess.endTurn("failed", { kind: "usage_limit", message: "You've hit your usage limit." });
    return;
  }
  if (!turn.text.includes("写说明")) return;
  sess.command("ls docs", "completed", "README.md\n");
  sess.message("看完了目录");
  await sess.submitReport({ status: "done", summary: "说明写好了" });
  sess.endTurn("completed");
};

describe("场景 61：从里程碑 1 升级", () => {
  it("M1 的库（有事件、有会话、有 Agent，其中一个在 running）跑 003：读模型按事件重建、新字段都有默认值，CHECK 和枚举一致；升级后过一个间隔照常巡检", async () => {
    // ---------- 1. 造一个 M1 的库：用平台跑出数据，停下后降成 M1 的形状 ----------
    s = await Scenario.create({ script });
    const sc1 = s;
    await quietM1Watchdog(sc1);
    const dotId = sc1.dotId;
    await sc1.tell("你好，帮我整理一下文档");
    await sc1.settle();
    const wo = await openWorkOrder(sc1, "整理文档", [{ title: "写说明", status: "in_progress" }, { title: "补示例" }]);
    const a1 = await spawn(sc1, { title: "写说明", workOrderId: wo });
    await sc1.until("写说明交回了", () => sc1.get("agents", a1).status === "completed");
    const a3 = await spawn(sc1, { title: "查额度" });
    await sc1.until("查额度受限", () => sc1.get("agents", a3).status === "limited");
    expect(sc1.find("notifications", { kind: "agent_limited_no_reset" })).toHaveLength(1);
    const a2 = await spawn(sc1, { title: "补示例的 Agent", workOrderId: wo });
    await sc1.until("补示例在跑", () => sc1.get("agents", a2).status === "running" && sc1.codex.session(a2)?.activeTurnId != null);
    sc1.codex.session(a2)!.command("cat docs/README.md", "completed", "# docs\n");
    await sc1.settle();
    await sc1.tell("进展怎么样");
    await sc1.settle();
    await sc1.advanceBy(3 * MIN);
    const sessionId = sc1.get("dots", dotId).currentSessionId!;
    const a2Turn = sc1.get("agents", a2).currentTurnId!;
    const a2TurnStart = sc1.get("agentTurns", a2Turn).startedAt;
    const lastOrdinal = Math.max(...sc1.find("dotMessages", { dotId }).map((m) => m.ordinal));

    const m1Snapshot = join(sc1.root, "m1-snapshot.db");
    const s2 = await sc1.restart({
      crash: true,
      beforeStart: (dataDir) => {
        downgradeToM1(sc1.root, dataDir, { tamperedDotName: "读模型里被改过的名字" });
        copyFileSync(join(dataDir, "opendots.db"), m1Snapshot);
      },
    });
    s = s2;

    // ---------- 2. 这个库确实是 M1 的形状 ----------
    const m1 = open(m1Snapshot);
    expect(m1.all<{ version: number }>("SELECT version FROM schema_migrations ORDER BY version").map((r) => Number(r.version))).toEqual([1, 2]);
    expect(columns(m1, "dots")).not.toContain("role");
    expect(columns(m1, "dot_messages")).not.toContain("board_json");
    expect(columns(m1, "work_orders")).not.toContain("issuer_dot_id");
    expect(m1.all("SELECT name FROM sqlite_master WHERE name IN ('dot_mails', 'info_tasks')")).toEqual([]);
    expect(projectionMeta(m1)?.schemaVersion).toBe(1);
    // 有事件、有会话、有 Agent，其中一个 running。
    const events = m1.all<{ sequence: number; event_type: string; payload_json: string }>("SELECT sequence, event_type, payload_json FROM events ORDER BY sequence");
    expect(events.length).toBeGreaterThan(20);
    const types = new Set(events.map((e) => e.event_type));
    for (const t of ["dot.created", "dot_session.started", "dot.message.appended", "work_order.updated", "agent.updated", "agent_turn.updated", "item.updated", "settings.updated"]) {
      expect(types.has(t), t).toBe(true);
    }
    expect(types.has("dot_mail.updated") || types.has("info_task.updated")).toBe(false);
    const m1Agents = m1.all<{ agent_id: string; status: string; payload_json: string }>("SELECT agent_id, status, payload_json FROM agents ORDER BY agent_id");
    expect(Object.fromEntries(m1Agents.map((r) => [r.agent_id, r.status]))).toEqual({ [a1]: "completed", [a2]: "running", [a3]: "limited" });
    expect(m1.all("SELECT notification_id FROM notifications")).toHaveLength(1);
    expect(m1.all("SELECT dot_session_id FROM dot_sessions")).toHaveLength(1);
    // 读模型里的名字和事件里的不一样：升级后按事件重建才会改回来。
    expect((JSON.parse(m1.get<{ p: string }>("SELECT payload_json AS p FROM dots WHERE dot_id = ?", dotId)!.p) as { name: string }).name).toBe("读模型里被改过的名字");
    // 快照里没有第 2 个里程碑的字段。
    for (const r of m1Agents) expect(m2KeysIn("agents", JSON.parse(r.payload_json) as Record<string, unknown>)).toEqual([]);
    for (const e of events) {
      const p = JSON.parse(e.payload_json) as Record<string, unknown>;
      if (e.event_type === "agent.updated") expect(m2KeysIn("agents", p)).toEqual([]);
      if (e.event_type.startsWith("dot_session.")) expect(m2KeysIn("dotSessions", p)).toEqual([]);
      if (e.event_type === "dot.message.appended") {
        expect(m2KeysIn("dotMessages", p)).toEqual([]);
        expect(textOf(p.message)).not.toMatch(/kind=status_(update|board)/);
      }
      if (e.event_type === "work_order.updated") expect(m2KeysIn("workOrders", p)).toEqual([]);
      if (e.event_type === "agent_turn.updated") expect(m2KeysIn("agentTurns", p)).toEqual([]);
      if (e.event_type === "item.updated") expect(m2KeysIn("items", p)).toEqual([]);
      if (e.event_type === "notification.updated") expect(m2KeysIn("notifications", p)).toEqual([]);
      if (e.event_type === "dot.created" || e.event_type === "dot.updated") expect(m2KeysIn("dots", p)).toEqual([]);
      if (e.event_type === "settings.updated") for (const k of M2_SETTINGS_KEYS) expect(Object.hasOwn(p, k), k).toBe(false);
    }
    for (const k of M2_SETTINGS_KEYS) expect(m1.get("SELECT key FROM settings WHERE key = ?", k), k).toBeUndefined();
    const m1Session = m1.get<{ system_prompt: string; tools_json: string }>("SELECT system_prompt, tools_json FROM dot_sessions")!;
    expect(m1Session.system_prompt).not.toContain("# 状态板（平台在 ");
    expect(JSON.parse(m1Session.tools_json)).toEqual(dotToolJsonSchemasV1());

    // ---------- 3. 在一份拷贝上单独跑 003（和之后的 004～007）、按事件重建：新字段都有默认值，CHECK 和枚举一致 ----------
    const upFile = join(s2.root, "m1-upgrade.db");
    copyFileSync(m1Snapshot, upFile);
    const up = open(upFile);
    expect(runMigrations(up)).toEqual(["003_chief_dot.sql", "004_history_indexes.sql", "005_info_task_cost.sql", "006_memory_compaction.sql", "007_agent_runtimes.sql", "008_process_owner_runtime.sql", "009_process_owner_dot.sql", "010_budget_schedules.sql", "011_api_tokens.sql", "012_platform_state.sql", "013_agent_execution_kind.sql", "014_skills_workflows.sql", "015_machines.sql", "016_builtin_runtime.sql", "017_approval_review_cost.sql", "018_antigravity_runtime.sql", "019_pending_reported_cost.sql", "020_managed_context.sql", "021_config_changes.sql", "022_managed_recovery.sql", "023_managed_memory_origin.sql", "024_goal_receipts.sql", "025_work_order_list_indexes.sql", "026_active_order_indexes.sql", "027_order_summaries.sql", "028_purge_follow_up.sql", "029_remote_continuations.sql", "030_work_order_read_models.sql", "031_watchdog_scalar_projection.sql", "032_agent_steering.sql", "033_conversation_plans.sql", "034_coordination_runtime.sql", "035_activity.sql", "036_responsibilities.sql"]);
    expect(projectionMeta(up)?.schemaVersion).toBe(1);
    expect(ensureProjections(up)).toBe(true);
    expect(projectionMeta(up)).toEqual({ schemaVersion: PROJECTION_SCHEMA_VERSION, lastSequence: events.at(-1)!.sequence });
    expect(up.get<{ name: string }>("SELECT name FROM projection_meta WHERE name = ?", PROJECTION_NAME)?.name).toBe(PROJECTION_NAME);
    const store = new SqliteStore(up);
    // 读模型按事件重建：读模型里被改过的名字改回事件里的。
    expect(store.get("dots", dotId)).toMatchObject({ name: "小点", role: "specialist", patrolIntervalMin: null, patrol: { seq: 0, lastAt: null } });
    expect(up.get<{ role: string }>("SELECT role FROM dots WHERE dot_id = ?", dotId)?.role).toBe("specialist");
    const session = store.get("dotSessions", sessionId)!;
    expect(session).toMatchObject({ status: "active", toolsetVersion: 1, board: null });
    expect(session.tools).toEqual(dotToolJsonSchemasV1());
    const msgs = store.find("dotMessages", { dotId });
    expect(msgs.length).toBeGreaterThan(0);
    for (const m of msgs) expect(m.board).toBeNull();
    expect(up.all("SELECT ordinal FROM dot_messages WHERE board_json IS NOT NULL")).toEqual([]);
    expect(store.get("workOrders", wo)).toMatchObject({
      status: "working",
      origin: "user",
      issuerDotId: null,
      trigger: null,
      acceptanceCriteria: null,
      decisionsNeeded: [],
      refs: { branches: [], commits: [], paths: [], agentIds: [] },
      deadline: null,
      deadlineWarned: false,
      unacceptedWarned: false,
      dedupeKey: null,
      basedOnWorkOrderId: null,
      rejectReason: null,
      blockedReason: null,
      forwardedReports: [],
      stall: { count: 0, level: 0, lastCheckedAt: null, lastErrorSignature: null },
      acceptedAt: null,
      closedAt: null,
      canceledBy: null,
    });
    expect(up.get<{ i: string | null; k: string | null }>("SELECT issuer_dot_id AS i, dedupe_key AS k FROM work_orders WHERE work_order_id = ?", wo)).toEqual({ i: null, k: null });
    const defaults = { createdBy: "dot", takenOverAt: null, runningSince: null, patrolMark: null, errorStreak: null, failedTurnStreak: 0 };
    expect(store.get("agents", a1)).toMatchObject({ status: "completed", ...defaults });
    expect(store.get("agents", a2)).toMatchObject({ status: "running", currentTurnId: a2Turn, ...defaults });
    const turns = store.find("agentTurns", {});
    expect(turns.length).toBeGreaterThanOrEqual(2);
    for (const t of turns) expect(t).toMatchObject({ toolCalls: 0, repeat: null });
    const items = store.find("items", {});
    expect(items.some((i) => i.type === "command")).toBe(true);
    for (const i of items) expect(i.tool).toBeNull();
    const notices = store.find("notifications", {});
    expect(notices.length).toBeGreaterThan(0);
    for (const n of notices) expect(n.workOrderId).toBeNull();
    expect(store.find("dotMails", {})).toEqual([]);
    expect(store.find("infoTasks", {})).toEqual([]);
    const settings = store.settings();
    expect(settings.patrol).toEqual({ intervalMin: 15, stallPatrols: 3 });
    expect(settings.rules).toEqual({ repeatedErrorCount: 3, commandLoopCount: 5, failedTurnsCount: 3, stepAgentsWarn: 4, unacceptedHours: 2 });
    expect(settings.dots).toEqual(DEFAULT_SETTINGS.dots);
    expect(settings.dots.boardMaxChars).toBe(12000);
    expect(settings.info).toEqual(DEFAULT_SETTINGS.info);
    expect(settings.defaultChiefOrchestrationGuide).toBeNull();
    // M1 就有的设置原样留着。
    expect(settings.watchdog.runningSilentMin).toBe(24 * 60);

    // 运行中、没有 runningSince 的 Agent：开始运行的时间回退到当前一轮的开始时间（5.2）；看门狗满一个间隔就发模型巡检。
    expect(runStartOf(store, store.get("agents", a2)!)).toBe(a2TurnStart);
    const patrolAt = (nowMs: number) =>
      evaluateWatchdog(store, { nowMs, settings, activity: new InMemoryActivityTracker() }).filter((f) => f.rule === "model_patrol");
    expect(patrolAt(Date.parse(a2TurnStart) + 15 * MIN - 1_000)).toEqual([]);
    expect(patrolAt(Date.parse(a2TurnStart) + 15 * MIN)).toEqual([expect.objectContaining({ rule: "model_patrol", objectId: dotId, version: 0 })]);

    // 升级上来的库：CHECK 和 contracts 的枚举一致（和 schema.test.ts 同一张表），表结构和新装的库一样。
    const checks = checksOf(up);
    for (const [key, values] of checks) {
      expect(EXPECTED_CHECKS[key], `没有登记的 CHECK：${key}`).toBeDefined();
      expect(values, key).toEqual([...EXPECTED_CHECKS[key]!]);
    }
    for (const key of Object.keys(EXPECTED_CHECKS)) expect(checks.has(key), key).toBe(true);
    const fresh = openDatabase(":memory:");
    dbs.push(fresh);
    expect(schemaOf(up).filter((r) => r.name !== "schema_migrations")).toEqual(schemaOf(fresh).filter((r) => r.name !== "schema_migrations"));

    // ---------- 4. 平台直接在这个 M1 的数据目录上启动 ----------
    const db = s2.app.db;
    expect(db.all<{ version: number }>("SELECT version FROM schema_migrations ORDER BY version").map((r) => Number(r.version))).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20, 21, 22, 23, 24, 25, 26, 27, 28, 29, 30, 31, 32, 33, 34, 35, 36]);
    expect(projectionMeta(db)?.schemaVersion).toBe(PROJECTION_SCHEMA_VERSION);
    expect(checksOf(db)).toEqual(checks);
    expect(s2.get("dots", dotId)).toMatchObject({ name: "小点", role: "specialist", patrolIntervalMin: null });
    expect(s2.get("dotSessions", sessionId)).toMatchObject({ toolsetVersion: 1, board: null });
    expect(s2.get("dots", dotId).currentSessionId).toBe(sessionId);
    // 重启时在跑的 Agent 被收拾成 interrupted（5.8）；Dot 让它接着做。
    expect(s2.get("agents", a2).status).toBe("interrupted");
    await s2.settle();
    await sendFromDot(s2, a2, "接着补示例");
    await s2.until("补示例又在跑", () => s2.get("agents", a2).status === "running" && s2.codex.session(a2)?.activeTurnId != null);
    const since = Date.parse(s2.get("agents", a2).runningSince!);

    // 旧会话照常接着用：工具集还是 M1 那一份；升级后的第一批附完整状态板（没有基线可比）。
    await s2.tell("升级好了吗");
    await s2.settle();
    const after = storedBatches(s2, dotId, sessionId).filter((m) => m.ordinal > lastOrdinal);
    expect(after.length).toBeGreaterThan(0);
    expect(boardExtraOf(textOf(after[0]!.message))?.kind).toBe("status_board");
    expect(after[0]!.board).not.toBeNull();
    expect(s2.get("dotSessions", sessionId).tools).toEqual(dotToolJsonSchemasV1());

    // 过一个间隔（默认 15 分钟）照常巡检。
    await s2.advanceBy(14 * MIN);
    expect(s2.deliveries({ dotId, kind: "patrol" })).toHaveLength(0);
    const p = await nextPatrol(s2, dotId);
    expect(Date.parse(p.createdAt) - since).toBeGreaterThanOrEqual(15 * MIN);
    expect(Date.parse(p.createdAt) - since).toBeLessThan(15 * MIN + 31_000);
    expect(p.text).toMatch(/^模型巡检（第 1 次）。手下运行中的 Agent：\n/);
    expect(p.text).toContain(`- ${a2}「补示例的 Agent」[running] 任务单 ${wo}：这次连续运行 15 分钟（不含等审批的时间）`);
    expect(p.text).toContain(`- ${wo}「整理文档」：`);
    expect(s2.get("dots", dotId).patrol).toEqual({ seq: 1, lastAt: p.createdAt });
    expect(db.get<{ c: string }>("SELECT command_id AS c FROM command_receipts WHERE command_id = ?", `cmd:wd:model_patrol:${dotId}:0`)?.c).toBe(`cmd:wd:model_patrol:${dotId}:0`);
  });
});
