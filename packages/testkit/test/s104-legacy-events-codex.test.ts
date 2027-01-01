// SPDX-License-Identifier: GPL-3.0-or-later
// 场景 104（m4-spec 13.2、12.5，第 15 节第 13 条）：老事件（没有 runtimeId 的）重放成 rt:codex、Codex 的能力，行为和以前一样。
// 里程碑 3 的库照场景 61、87 的办法造：同一个数据目录先用现在的代码跑出 Codex 的 Agent（只读、联网的工作区可写、完全访问、
// 账号受限的各一个），停下后把库改回里程碑 3 的形状：删掉 runtime.* 事件，Agent、账号的事件去掉里程碑 4 的字段，
// 删掉 007 建的表和列，迁移记录去掉 7，投影版本写回 6。再启动：跑迁移 007、按事件重建读模型。检查：
// - 每个老 Agent 都是 rt:codex、driver codex、能力是 Codex 的常量，levelRequested、stateDir、costUsd 为 null，
//   实际联网照 Codex 的规则算（完全访问为 true，其余等于联网开关）；新列（runtime_id、effective_network）也写上了；
// - 老账号是 rt:codex 的；内置条目由启动时补齐；
// - 行为照旧：老账号的受限照样挡 rt:codex 的 Agent（新派的、给老 Agent 发的消息都排队等着），到点受限的老 Agent 自动续跑；
//   跑完的老 Agent 收到的消息在原来的线程上接着做；这一轮里插话送进当前这一轮（Codex 能中途插话），没有被改成排队。
import { join } from "node:path";
import { CODEX_RUNTIME_ID, codexCapabilities, type Agent } from "@opendots/contracts";
import { afterEach, expect, test } from "vitest";
import { openDatabase } from "../../server/src/db/database.ts";
import { PROJECTION_NAME, PROJECTION_SCHEMA_VERSION, projectionMeta } from "../../server/src/store/projector.ts";
import { ManualClock, type FakeAgentSession, type Scenario, type TurnScript } from "../src/index.ts";
import { answerSpawn, createM4Scenario, dotSpawn, waitUntil, type M4Scenario } from "./m4-rules-helpers.ts";

const MIN = 60_000;
const CODEX_ACCOUNT = "acc:codex:default";
/** 里程碑 4 给 Agent、账号加的字段（m4-spec 13.2；对照里程碑 3 的 contracts 逐个列出）。 */
const M4_AGENT_KEYS = ["runtimeId", "levelRequested", "effectiveNetwork", "capabilities", "stateDir", "costUsd", "executionKind", "hostEnvironment", "nativeThreadEnvironmentGeneration"];
const M4_ACCOUNT_KEYS = ["runtimeId"];
/** 里程碑 5 给各实体加的字段（m5-spec 13.2，照 core/src/memory.ts 的 M5_FIELDS）：降回里程碑 3 时一起去掉。 */
const M5_DOT_KEYS = ["allowHostAgents", "brain", "budget", "pausedPeriod", "pausedUntil", "capOverride"];
const M5_EVENT_KEYS: [string, readonly string[]][] = [
  ["dot.created", M5_DOT_KEYS],
  ["dot.updated", M5_DOT_KEYS],
  ...(["dot_session.started", "dot_session.ended", "dot_session.updated"] as const).map(
    (t): [string, readonly string[]] => [t, ["brain", "nativeThreadId", "nativeThreadPending", "contextWindow", "autoCompactLimit", "baseOverheadTokens", "usage", "reseedPending", "brainGeneration"]],
  ),
  ["dot.turn.updated", ["costSource"]],
  ["dot_compaction.updated", ["by"]],
  ["work_order.updated", ["budget"]],
  ["agent.updated", ["reportServerName", "createdViaTokenId"]],
  ["agent_turn.updated", ["dotId", "workOrderId", "spend"]],
];
/** 里程碑 5 新加的事件种类（m5-spec 13.2）。 */
const M5_EVENT_TYPES = ["api_token.updated", "schedule.updated", "vault.updated", "data_dir.updated", "data_dir.moved"];
/** 迁移 014 的目录、工作流与冻结会话字段也不能混进模拟的 M3 事件。 */
const M14_TABLES = ["skill_packages", "model_profiles", "workflows", "workflow_artifacts"];
const M14_EVENT_TYPES = ["skill_package.updated", "model_profile.updated", "model_profile.deleted", "workflow.updated", "workflow_artifact.recorded"];
const M14_EVENT_KEYS: [string, readonly string[]][] = [
  ["dot.created", ["skillIds", "workflowPolicy"]], ["dot.updated", ["skillIds", "workflowPolicy"]],
  ...(["dot_session.started", "dot_session.ended", "dot_session.updated"] as const).map((type): [string, readonly string[]] => [type, ["skillSnapshot", "replyStyleVersion"]]),
  ["agent.updated", ["workflowId", "workflowOperationId", "workflowRole"]],
  ["work_order.updated", ["executionPolicy"]],
];

/** 里程碑 7（015_machines.sql，m7-spec 12.5）：机器、实例编号的事件，各实体的 machineId、Dot 的 hostMachineIds。 */
const M7_EVENT_TYPES = ["machine.updated", "machine.deleted", "remote.instance_created"];
const M7_EVENT_KEYS: [string, readonly string[]][] = [
  ["project.created", ["machineId"]], ["project.updated", ["machineId"]],
  ["workspace.updated", ["machineId"]], ["agent.updated", ["machineId"]], ["process.updated", ["machineId"]],
  ["dot.created", ["hostMachineIds"]], ["dot.updated", ["hostMachineIds"]],
];

let m: M4Scenario | null = null;
afterEach(async () => {
  await m?.sc.close();
  m = null;
});

async function finish(sess: FakeAgentSession, summary: string): Promise<void> {
  sess.message(summary);
  await sess.submitReport({ status: "done", summary });
  sess.endTurn("completed");
}

function columns(db: ReturnType<typeof openDatabase>, table: string): string[] {
  return db.all<{ name: string }>(`PRAGMA table_info(${table})`).map((r) => r.name);
}

/** 把数据目录里的库改回里程碑 3 的形状（迁移到 6，投影版本 6，事件里没有里程碑 4、5 的字段）。 */
function downgradeToM3(dataDir: string): void {
  const db = openDatabase(join(dataDir, "opendots.db"), { migrate: false });
  try {
    db.tx(() => {
      // 里程碑 3 没有外部智能体条目：没有 runtime.* 事件。里程碑 5 的新事件也去掉。
      db.run("DELETE FROM events WHERE event_type IN ('runtime.updated', 'runtime.deleted')");
      for (const t of M5_EVENT_TYPES) db.run("DELETE FROM events WHERE event_type = ?", t);
      for (const t of M14_EVENT_TYPES) db.run("DELETE FROM events WHERE event_type = ?", t);
      for (const t of M7_EVENT_TYPES) db.run("DELETE FROM events WHERE event_type = ?", t);
      const strip: [string, readonly string[]][] = [
        ["agent.updated", M4_AGENT_KEYS],
        ["account.updated", M4_ACCOUNT_KEYS],
        ["merge.updated", ["checkSkip"]],
        ...M5_EVENT_KEYS,
        ...M14_EVENT_KEYS,
        ...M7_EVENT_KEYS,
      ];
      for (const [type, keys] of strip) {
        for (const r of db.all<{ sequence: number; payload_json: string }>("SELECT sequence, payload_json FROM events WHERE event_type = ?", type)) {
          const p = JSON.parse(r.payload_json) as Record<string, unknown>;
          for (const k of keys) delete p[k];
          db.run("UPDATE events SET payload_json = ? WHERE sequence = ?", JSON.stringify(p), r.sequence);
        }
      }
      // 在合成库上撤销新结构。重跑 020 至 036 时应与真正的旧库一样。
      db.exec("DROP TABLE watch_notices; DROP TABLE watch_issues; DROP TABLE watch_rules; DROP TABLE watch_receipts; " +
        "DROP TABLE experience_limits; DROP TABLE experience_receipts; DROP TABLE experiences; DROP TABLE experience_sources");
      db.exec("DROP TRIGGER activity_insert; DROP TRIGGER activity_update; DROP TRIGGER activity_delete; " +
        "DROP TABLE activity_invalid_orders; DROP VIEW activity_invalid_evidence; DROP INDEX activity_request_owner; " +
        "DROP VIEW activity_costs; DROP INDEX activity_unsettled; DROP INDEX activity_order_owner; DROP INDEX activity_order_coordinator");
      db.exec("DROP TABLE coordination_pending; DROP TABLE coordination_rotation; DROP TABLE coordination_consumer");
      db.exec("DROP INDEX conversation_plan_lookup; DROP INDEX conversation_plan_action; DROP INDEX conversation_plan_owner");
      db.exec("DROP INDEX agents_pending_steer");
      db.exec("DROP TRIGGER all_order_insert; DROP TRIGGER all_order_update; DROP TRIGGER all_order_delete");
      db.exec("DROP VIEW current_order_summaries");
      db.exec("DROP TABLE all_order_summaries; DROP VIEW all_order_fields; DROP TABLE remote_continuations");
      db.exec("DROP TABLE purge_follow_up");
      // The current summary is a view over the single scalar projection.
      // Restore the pre-031 narrow task-stop index for the synthetic M3 schema.
      db.exec("DROP INDEX info_tasks_by_work_order");
      db.exec("CREATE INDEX info_tasks_by_work_order ON info_tasks(work_order_id) WHERE work_order_id IS NOT NULL");
      db.exec("DROP VIEW current_order_fields");
      db.exec("DROP INDEX processes_by_agent");
      db.exec("DROP INDEX work_orders_by_goal");
      db.exec("DROP INDEX work_orders_by_dot_updated");
      db.exec("DROP INDEX work_orders_by_updated");
      db.exec("DROP INDEX config_dot_version");
      db.exec("DROP INDEX config_settings_version");
      db.exec("DROP TABLE config_changes");
      db.exec("DROP INDEX deliveries_by_session_time");
      db.exec("DROP TABLE managed_memory_receipts");
      db.exec("DROP TABLE goal_receipts");
      db.exec("DROP TABLE managed_memory_origin");
      db.exec("DROP TABLE managed_memory_history");
      db.exec("DROP TABLE managed_pending");
      db.exec("DROP TABLE managed_memories");
      db.exec("DROP TABLE managed_memory_fts");
      db.exec("ALTER TABLE command_receipts DROP COLUMN managed_request_hash");
      db.exec("DROP TABLE IF EXISTS private_bots");
      db.exec("DROP TABLE IF EXISTS bot_receipts");
      // 里程碑 7 的迁移 015：machines 表、各表的 machine_id 列和索引，projects 改回 root_path 全局唯一。
      db.exec("DROP TABLE machines");
      for (const t of ["workspaces", "agents", "processes"]) {
        db.exec(`DROP INDEX ${t}_by_machine`);
        db.exec(`ALTER TABLE ${t} DROP COLUMN machine_id`);
      }
      db.exec("CREATE TABLE projects_m6 (project_id TEXT PRIMARY KEY, root_path TEXT NOT NULL UNIQUE, updated_at TEXT NOT NULL, payload_json TEXT NOT NULL) STRICT");
      db.exec("INSERT INTO projects_m6 SELECT project_id, root_path, updated_at, payload_json FROM projects");
      db.exec("DROP TABLE projects");
      db.exec("ALTER TABLE projects_m6 RENAME TO projects");
      // 里程碑 5 的迁移（009～012）先撤：新表、agent_turns 的新列和索引；requests 去掉 schedule_request，processes 去掉 'dot'。
      for (const t of ["scheduled_tasks", "api_tokens", "api_token_usage", "platform_state"]) db.exec(`DROP TABLE ${t}`);
      for (const t of M14_TABLES) db.exec(`DROP TABLE ${t}`);
      db.exec("DROP INDEX agent_turns_pending_reported_cost");
      db.exec("DROP INDEX agent_turns_by_dot_started");
      db.exec("DROP INDEX agent_turns_by_work_order");
      for (const c of ["dot_id", "work_order_id", "cost_usd", "cost_source"]) db.exec(`ALTER TABLE agent_turns DROP COLUMN ${c}`);
      const reqSql = db.get<{ sql: string }>("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'requests'")!.sql;
      db.exec(reqSql.replace(/CREATE TABLE "?requests"?/, "CREATE TABLE requests_m3").replace(/'workflow_approval'\s*,\s*/, "").replace(/,\s*'schedule_request'/, ""));
      db.exec("INSERT INTO requests_m3 SELECT * FROM requests");
      db.exec("DROP TABLE requests");
      db.exec("ALTER TABLE requests_m3 RENAME TO requests");
      db.exec("CREATE INDEX requests_pending ON requests(status, created_at)");
      db.run("DELETE FROM processes WHERE owner_kind = 'dot'");
      // 无项目支持的迁移 013 也撤掉，确保真实模拟旧库。
      db.exec("DROP INDEX idx_agents_execution_kind_status");
      db.exec("ALTER TABLE agents DROP COLUMN execution_kind");
      // 007 建的表、加的列都去掉。
      db.exec("DROP INDEX agents_by_runtime");
      db.exec("DROP TABLE agent_runtimes");
      for (const c of ["runtime_id", "level_requested", "effective_network", "capabilities", "state_dir", "cost_usd"]) db.exec(`ALTER TABLE agents DROP COLUMN ${c}`);
      db.exec("ALTER TABLE accounts DROP COLUMN runtime_id");
      // 008 重建过的 processes 表也改回去：里程碑 3 的 owner_kind 没有 'runtime'。
      db.run("DELETE FROM processes WHERE owner_kind = 'runtime'");
      const procSql = db.get<{ sql: string }>("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'processes'")!.sql;
      db.exec(procSql.replace(/CREATE TABLE "?processes"?/, "CREATE TABLE processes_m3").replace(",'runtime'", "").replace(",'dot'", ""));
      db.exec("INSERT INTO processes_m3 SELECT * FROM processes");
      db.exec("DROP TABLE processes");
      db.exec("ALTER TABLE processes_m3 RENAME TO processes");
      db.run("DELETE FROM schema_migrations WHERE version >= 7");
      db.run("UPDATE projection_meta SET schema_version = 6 WHERE name = ?", PROJECTION_NAME);
    });
    // 确实是里程碑 3 的形状。
    expect(db.all<{ version: number }>("SELECT version FROM schema_migrations ORDER BY version").map((r) => Number(r.version))).toEqual([1, 2, 3, 4, 5, 6]);
    expect(db.all("SELECT name FROM sqlite_master WHERE name = 'agent_runtimes'")).toEqual([]);
    expect(columns(db, "command_receipts")).not.toContain("managed_request_hash");
    expect(db.all("SELECT name FROM sqlite_master WHERE name IN ('managed_memories', 'managed_memory_receipts', 'deliveries_by_session_time')")).toEqual([]);
    expect(columns(db, "agents")).not.toContain("runtime_id");
    expect(columns(db, "accounts")).not.toContain("runtime_id");
    expect(db.get<{ sql: string }>("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'processes'")!.sql).not.toContain("'runtime'");
    expect(db.get<{ sql: string }>("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'processes'")!.sql).not.toContain("'dot'");
    expect(db.get<{ sql: string }>("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'requests'")!.sql).not.toContain("schedule_request");
    expect(db.get<{ sql: string }>("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'requests'")!.sql).not.toContain("workflow_approval");
    expect(db.all("SELECT name FROM sqlite_master WHERE name IN ('scheduled_tasks', 'api_tokens', 'api_token_usage', 'platform_state')")).toEqual([]);
    for (const table of M14_TABLES) expect(db.get("SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?", table)).toBeUndefined();
    expect(db.get("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'machines'")).toBeUndefined();
    for (const table of ["projects", "workspaces", "agents", "processes"]) expect(columns(db, table), table).not.toContain("machine_id");
    for (const type of M14_EVENT_TYPES) expect(db.get<{ n: number }>("SELECT COUNT(*) AS n FROM events WHERE event_type = ?", type)?.n).toBe(0);
    for (const [type, keys] of M14_EVENT_KEYS) for (const row of db.all<{ payload_json: string }>("SELECT payload_json FROM events WHERE event_type = ?", type)) {
      const payload = JSON.parse(row.payload_json) as Record<string, unknown>;
      for (const key of keys) expect(payload).not.toHaveProperty(key);
    }
    expect(columns(db, "agent_turns")).not.toContain("dot_id");
    expect(projectionMeta(db)?.schemaVersion).toBe(6);
    const agentEvents = db.all<{ payload_json: string }>("SELECT payload_json FROM events WHERE event_type = 'agent.updated'");
    expect(agentEvents.length).toBeGreaterThan(10);
    for (const e of agentEvents) {
      const p = JSON.parse(e.payload_json) as Record<string, unknown>;
      for (const k of M4_AGENT_KEYS) expect(p).not.toHaveProperty(k);
      expect(p).not.toHaveProperty("reportServerName");
      expect(p.driver).toBe("codex");
    }
    expect(db.get<{ n: number }>("SELECT COUNT(*) AS n FROM events WHERE event_type LIKE 'runtime.%' AND event_type <> 'runtime.reconciled'")?.n).toBe(0);
  } finally {
    db.close();
  }
}

test("场景 104：里程碑 3 的老事件重放成 rt:codex、Codex 的能力；受限、续跑、接着原线程做、插话都和以前一样", async () => {
  const clock = new ManualClock();
  let resetAt = "";
  let cur: Scenario | null = null;
  const title = (id: string) => cur?.app.store.get("agents", id)?.title ?? "";
  // 升级前：受限那个这一轮碰到账号上限（60 分钟后恢复），由测试来结束；其余的做完交汇报。
  const before: TurnScript = async (sess) => {
    const id = sess.input.agentId;
    if (title(id) === "受限") {
      resetAt = new Date(clock.peekMs() + 60 * MIN).toISOString();
      sess.emit({ type: "limit.reached", resetsAt: resetAt, message: "You've hit your usage limit." });
      return;
    }
    await finish(sess, `${title(id)}做完了`);
  };
  m = await createM4Scenario({ clock, script: before });
  cur = m.sc;
  let sc = m.sc;

  // ---- 里程碑 3 那时派的 Codex Agent ----
  // 完全访问要 Dot 的权限上限够高（照 s25）。
  await sc.run("user", { type: "dot.update", payload: { dotId: sc.dotId, permissionCeiling: "full_access" } });
  const ro = (await dotSpawn(sc, { title: "只读", preset: "read_only" })).agentId!;
  const net = await dotSpawn(sc, { title: "联网改", preset: "workspace_write", network: true });
  await answerSpawn(sc, net.approvalRequestId!, "approve");
  const full = await dotSpawn(sc, { title: "完全访问", preset: "full_access" });
  await answerSpawn(sc, full.approvalRequestId!, "approve");
  await waitUntil(m, "三个都做完", () => [ro, net.agentId!, full.agentId!].every((id) => sc.get("agents", id).status === "completed"));
  const limited = (await dotSpawn(sc, { title: "受限", preset: "read_only" })).agentId!;
  await waitUntil(m, "Codex 的账号受限", () => sc.get("accounts", CODEX_ACCOUNT).limitedUntil === resetAt);
  sc.codex.session(limited)!.endTurn("failed", { kind: "usage_limit", message: "You've hit your usage limit." });
  await waitUntil(m, "受限的那个进入 limited", () => sc.get("agents", limited).status === "limited");
  const old = { ro, net: net.agentId!, full: full.agentId!, limited };
  const roThread = sc.get("agents", ro).nativeThreadId;
  expect(roThread).toBeTruthy();
  const statusBefore = Object.fromEntries(Object.entries(old).map(([k, id]) => [k, sc.get("agents", id).status]));

  // ---- 升级：停下，把库改回里程碑 3 的形状，再用现在的代码启动 ----
  let held: FakeAgentSession | null = null;
  const after: TurnScript = async (sess, turn) => {
    const id = sess.input.agentId;
    // 给"只读"发的那条消息：这一轮先不结束，等测试插话。
    if (title(id) === "只读" && turn.text.includes("再看一下测试")) {
      held = sess;
      return;
    }
    await finish(sess, `${title(id)}做完了`);
  };
  const next = await sc.restart({
    script: after,
    app: {
      runtimeBindings: { probeAcpRuntime: m.acp.probeRuntime, probeClaudeRuntime: m.claude.probeClaudeRuntime },
      fetch: (() => Promise.reject(new Error("测试里不连网"))) as typeof globalThis.fetch,
    },
    beforeStart: downgradeToM3,
  });
  m = { ...m, sc: next };
  cur = next;
  sc = next;
  await sc.settle();

  // 迁移 007～028 跑过、读模型按事件重建了（投影版本是现在的）。
  const raw = sc.app.db;
  expect(columns(raw, "command_receipts")).toContain("managed_request_hash");
  expect(raw.all("SELECT * FROM purge_follow_up")).toEqual([]);
  expect(raw.all("SELECT name FROM sqlite_master WHERE name IN ('managed_memories', 'managed_memory_receipts', 'deliveries_by_session_time')")).toHaveLength(3);
  expect(raw.all<{ version: number }>("SELECT version FROM schema_migrations ORDER BY version").map((r) => Number(r.version))).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20, 21, 22, 23, 24, 25, 26, 27, 28, 29, 30, 31, 32, 33, 34, 35, 36]);
  expect(projectionMeta(raw)?.schemaVersion).toBe(PROJECTION_SCHEMA_VERSION);

  // ---- 老 Agent 投影成 rt:codex、Codex 的能力常量 ----
  const expectNet: Record<keyof typeof old, boolean> = { ro: false, net: true, full: true, limited: false };
  for (const [k, id] of Object.entries(old) as [keyof typeof old, string][]) {
    const a: Agent = sc.get("agents", id);
    expect(a, k).toMatchObject({ runtimeId: CODEX_RUNTIME_ID, driver: "codex", levelRequested: null, stateDir: null, costUsd: null, accountId: CODEX_ACCOUNT });
    expect(a.capabilities, k).toEqual({ ...codexCapabilities(), execution: { hostReadOnly: false, hostWorkspaceWrite: false, hostFullAccess: false } });
    // 实际联网照 Codex 的规则：完全访问关不住网为 true，其余就是联网开关。
    expect(a.effectiveNetwork, k).toBe(expectNet[k]);
    expect(a.status, k).toBe(statusBefore[k]);
  }
  // 新列也写上了（删条目时按 runtime_id 查有没有 Agent 在用）。
  const rows = raw.all<{ agent_id: string; runtime_id: string | null; effective_network: number | null }>("SELECT agent_id, runtime_id, effective_network FROM agents");
  expect(rows).toHaveLength(4);
  for (const r of rows) {
    expect(r.runtime_id).toBe(CODEX_RUNTIME_ID);
    expect(r.effective_network).toBe(sc.get("agents", r.agent_id).effectiveNetwork ? 1 : 0);
  }
  // 老账号是 rt:codex 的，受限时间还在。
  expect(sc.get("accounts", CODEX_ACCOUNT)).toMatchObject({ runtimeId: CODEX_RUNTIME_ID, driver: "codex", limitedUntil: resetAt });
  expect(raw.get<{ r: string }>("SELECT runtime_id AS r FROM accounts WHERE account_id = ?", CODEX_ACCOUNT)?.r).toBe(CODEX_RUNTIME_ID);
  // 内置条目由启动时补齐：rt:codex 用的就是这个老账号。
  expect(sc.get("agentRuntimes", CODEX_RUNTIME_ID)).toMatchObject({ kind: "codex", source: "builtin", enabled: true, accountId: CODEX_ACCOUNT });
  expect(sc.find("agentRuntimes", {}).map((r) => r.id).sort()).toEqual([CODEX_RUNTIME_ID, "rt:acp:deepseek-harness", "rt:antigravity", "rt:builtin", "rt:claude"].sort());

  // ---- 行为照旧：账号受限照样挡 rt:codex 的 Agent（新派的、给老 Agent 发消息的都等着） ----
  const queued = (await dotSpawn(sc, { title: "升级后新派", preset: "read_only" })).agentId!;
  expect(sc.get("agents", queued)).toMatchObject({ runtimeId: CODEX_RUNTIME_ID, status: "queued", queuedReason: "account_limited" });
  await sc.run("user", { type: "agent.message.send", payload: { agentId: ro, text: "再看一下测试", mode: "queue", from: "user" } });
  await sc.settle();
  expect(sc.get("agents", ro)).toMatchObject({ status: "queued", queuedReason: "account_limited" });
  expect(held).toBeNull();

  // ---- 到点：受限的老 Agent 自动续跑，排队的新 Agent 启动，老 Agent 接着做 ----
  await sc.advance(61 * MIN);
  await waitUntil(m, "受限的老 Agent 和新派的都做完", () => [limited, queued].every((id) => sc.get("agents", id).status === "completed"));
  expect(
    sc
      .find("agentTurns", { agentId: limited })
      .sort((x, y) => x.ordinal - y.ordinal)
      .map((t) => t.kind),
  ).toEqual(["brief", "limit_resume"]);
  expect(sc.codex.session(limited)!.input.resume?.nativeThreadId).toBeTruthy();
  expect(sc.get("accounts", CODEX_ACCOUNT).limitedUntil).toBeNull();

  // 跑完的老 Agent 收到的消息：在原来的线程上接着做（Codex 的会话能恢复，不附接续说明）。
  await waitUntil(m, "老 Agent 开了新一轮", () => held !== null && sc.get("agents", ro).status === "running");
  const sess = sc.codex.session(ro)!;
  expect(sess.input.resume?.nativeThreadId).toBe(roThread);
  expect(sess.turns.at(-1)!.text).not.toContain("平台的接续说明");

  // 这一轮里插话：Codex 能中途插话（能力常量 steering=immediate），过了合并窗口就送进当前这一轮，结果里没有"已排队"的说明。
  const steer = (await sc.run("user", { type: "agent.message.send", payload: { agentId: ro, text: "顺便看看 lint", mode: "steer", from: "user" } })) as { note?: string };
  expect(steer.note).toBeUndefined();
  await sc.advance(400);
  expect(sess.steers).toHaveLength(1);
  expect(sess.steers[0]!.text).toContain("顺便看看 lint");
  await finish(held!, "测试也看完了");
  await waitUntil(m, "老 Agent 这一轮做完", () => sc.get("agents", ro).status === "completed");
  expect(sc.find("agentTurns", { agentId: ro })).toHaveLength(2);
  // 升级后派出的、续跑的全在 Codex 上，没有起过别的外部智能体。
  expect(m.acp.processes).toHaveLength(0);
  expect(m.claude.spawns).toHaveLength(0);
});
