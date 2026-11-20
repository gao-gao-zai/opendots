// SPDX-License-Identifier: GPL-3.0-or-later
// g3-board-patrol 组（m2-spec 9.2 场景 47、48、50、51、52、61）共用的小工具：
// 闸门（卡住 pi 的事件、命令提交、模型请求）、读一批消息里的状态更新、按 Dot 的身份提交命令、
// 给假 Codex 发错误 / 改文件 / 工具调用条目、按 30 秒一步推到下一次巡检、把库降成 M1 的形状。
import { copyFileSync, existsSync, mkdirSync, renameSync, rmSync } from "node:fs";
import { join } from "node:path";
import type { AgentEvent as PiAgentEvent } from "@earendil-works/pi-agent-core";
import type { TranscriptContext } from "@earendil-works/pi-ai";
import { dotToolJsonSchemasV1, type Command, type DriverItem } from "@opendots/contracts";
import { envelopeItems, textOf, type EnvelopeItem, type FakeAgentSession, type Scenario } from "../../src/index.ts";
import { openDatabase } from "../../../server/src/db/database.ts";
import { defaultMigrationsDir, listMigrations, runMigrations } from "../../../server/src/db/migrate.ts";
import { PROJECTION_NAME } from "../../../server/src/store/projector.ts";

export const MIN = 60_000;
export const HOUR = 60 * MIN;

// ---------- 闸门 ----------

/** 测试失败时别让卡住的闸门拖住 close：afterEach 里调 openAllGates()。 */
const gates: Gate[] = [];

export function openAllGates(): void {
  for (const g of gates.splice(0)) g.open();
}

/** 一个可以从测试里放行的闸门；被中止（pi 的 abort）时也放行。 */
export class Gate {
  readonly entered: Promise<void>;
  isEntered = false;
  private enter!: () => void;
  private readonly opened: Promise<void>;
  open!: () => void;
  constructor() {
    this.entered = new Promise((r) => (this.enter = r));
    this.opened = new Promise((r) => (this.open = r));
    gates.push(this);
  }
  async pass(signal?: AbortSignal): Promise<void> {
    this.isEntered = true;
    this.enter();
    if (!signal) return this.opened;
    if (signal.aborted) return;
    await Promise.race([this.opened, new Promise<void>((r) => signal.addEventListener("abort", () => r(), { once: true }))]);
  }
}

function piAgent(sc: Scenario, dotId: string) {
  const agent = sc.app.dots.inspect(dotId)?.agent;
  if (!agent) throw new Error(`Dot ${dotId} 的 pi Agent 还没建好`);
  return agent;
}

/** 在 pi 的第一个满足条件的事件上卡住（排在 DotRuntime 自己的监听器之后）。 */
export function holdAt(sc: Scenario, pred: (e: PiAgentEvent) => boolean, dotId = sc.dotId): Gate {
  const gate = new Gate();
  let used = false;
  const off = piAgent(sc, dotId).subscribe(async (e, signal) => {
    if (used || !pred(e)) return;
    used = true;
    off();
    await gate.pass(signal);
  });
  return gate;
}

/** 一条 user 消息的 message_start，消息里带着 needle。 */
export const userMessageStart = (needle: string) => (e: PiAgentEvent) =>
  e.type === "message_start" && e.message.role === "user" && textOf(e.message).includes(needle);

/** 卡住第一条满足条件的命令提交（在命令进总线之前）。看门狗、DotRuntime 都经 app.bus.submit 提交。 */
export function holdCommand(sc: Scenario, pred: (cmd: Command) => boolean): Gate {
  const bus = sc.app.bus;
  const orig = bus.submit.bind(bus);
  const gate = new Gate();
  let used = false;
  bus.submit = async (cmd: Command) => {
    if (!used && pred(cmd)) {
      used = true;
      await gate.pass();
    }
    return orig(cmd);
  };
  return gate;
}

// ---------- 一批消息、状态更新 ----------

/** 某个 Dot 当前会话里落库的、进入上下文的 user 消息（按序号）。 */
export function storedBatches(sc: Scenario, dotId = sc.dotId, sessionId?: string) {
  const sid = sessionId ?? sc.get("dots", dotId).currentSessionId;
  return sc
    .find("dotMessages", { dotId })
    .filter((m) => m.sessionId === sid && !m.excluded && m.role === "user")
    .sort((a, b) => a.ordinal - b.ordinal);
}

/** 一批消息的最后一项里平台附加的状态更新或完整状态板（m2-spec 3.3）；没有就 null。 */
export function boardExtraOf(batchText: string): EnvelopeItem | null {
  const last = envelopeItems(batchText).at(-1);
  return last && last.source === "platform" && (last.kind === "status_update" || last.kind === "status_board") ? last : null;
}

/** 状态更新里列出的变化（"- " 开头的行）。 */
export function changeLines(item: EnvelopeItem | null): string[] {
  return item ? item.text.split("\n").filter((l) => l.startsWith("- ")) : [];
}

/** 一批消息里带着 needle 的那一条（落库的），找不到就抛错。 */
export function batchWith(sc: Scenario, needle: string, dotId = sc.dotId): { text: string; row: ReturnType<typeof storedBatches>[number] } {
  const row = storedBatches(sc, dotId).find((m) => textOf(m.message).includes(needle));
  if (!row) throw new Error(`Dot ${dotId} 的会话里没有带「${needle}」的一批`);
  return { text: textOf(row.message), row };
}

/** 一次模型请求的系统提示词（第一条 system 消息）。 */
export function systemPromptOf(ctx: TranscriptContext): string {
  const m = ctx.messages[0] as { role?: string } | undefined;
  if (m?.role !== "system") throw new Error("请求的第一条不是 system 消息");
  return textOf(m);
}

/** 系统提示词里最后一节状态板（"# 状态板（平台在 …"到末尾）。 */
export function boardSection(systemPrompt: string): string {
  const i = systemPrompt.lastIndexOf("# 状态板（平台在 ");
  if (i < 0) throw new Error("系统提示词里没有状态板");
  return systemPrompt.slice(i);
}

// ---------- 以 Dot 的身份提交命令 ----------

export function rootWs(sc: Scenario): string {
  return sc.find("workspaces", { kind: "project_root" })[0]!.id;
}

/** Dot 开一个 worktree（和 workspace_request 提交同样的命令），等它建好。 */
export async function worktree(sc: Scenario, shortName: string, dotId = sc.dotId): Promise<string> {
  const r = (await sc.run("dot", { type: "workspace.request", payload: { dotId, projectId: sc.projectId, kind: "worktree", shortName } })) as { workspaceId: string };
  await sc.until("worktree 建好", () => sc.get("workspaces", r.workspaceId).status === "ready");
  return r.workspaceId;
}

export interface SpawnOpts {
  title: string;
  dotId?: string;
  workspaceId?: string;
  workOrderId?: string | null;
  preset?: "read_only" | "workspace_write" | "full_access";
}

/** 和 Dot 的 agent_spawn 提交同样的命令，返回 Agent 编号。简报的第一句是标题，脚本可以按它分派。 */
export async function spawn(sc: Scenario, o: SpawnOpts): Promise<string> {
  const r = (await sc.run("dot", {
    type: "agent.spawn",
    payload: {
      dotId: o.dotId ?? sc.dotId,
      workspaceId: o.workspaceId ?? rootWs(sc),
      workOrderId: o.workOrderId ?? null,
      title: o.title,
      brief: `${o.title}。照做，完成后用 submit_report 汇报。`,
      preset: o.preset ?? "read_only",
    },
  })) as { agentId: string };
  return r.agentId;
}

/** Dot 给 Agent 发一条消息（agent_send，queue）。 */
export function sendFromDot(sc: Scenario, agentId: string, text: string): Promise<unknown> {
  return sc.run("dot", { type: "agent.message.send", payload: { agentId, text, mode: "queue", from: "dot" } });
}

/** Dot 自己开一张任务单（work_order_open），返回编号。 */
export async function openWorkOrder(sc: Scenario, title: string, plan: { title: string; status?: "pending" | "in_progress" | "done" | "blocked" | "skipped" }[] = [], dotId = sc.dotId): Promise<string> {
  const r = (await sc.run("dot", { type: "work_order.open", payload: { dotId, title, description: "", plan } })) as { workOrderId: string };
  return r.workOrderId;
}

/** 专业 Dot 更新任务单（work_order_update）。 */
export function updateWorkOrder(sc: Scenario, workOrderId: string, patch: Record<string, unknown>, dotId = sc.dotId): Promise<unknown> {
  return sc.run("dot", { type: "work_order.update", payload: { dotId, workOrderId, ...patch } });
}

/** 专业 Dot 改计划（plan_update）。 */
export interface PlanStepPatch {
  id?: string;
  title: string;
  status?: "pending" | "in_progress" | "done" | "blocked" | "skipped";
  dependsOn?: string[];
  agentIds?: string[];
  notes?: string;
}

export function updatePlan(sc: Scenario, workOrderId: string, steps: PlanStepPatch[], dotId = sc.dotId): Promise<unknown> {
  return sc.run("dot", { type: "plan.update", payload: { dotId, workOrderId, steps } });
}

/** 你改设置（settings.update）。 */
export function patchSettings(sc: Scenario, patch: Record<string, unknown>): Promise<unknown> {
  return sc.run("user", { type: "settings.update", payload: { patch } });
}

/**
 * 把会自己冒出来的 M1 看门狗提醒推远（多久没有动静、审批等太久、提问等太久）：
 * 这些提醒会先唤醒 Dot，把攒着的中间消息先送进去，和要断言的那一批混在一起。
 */
export function quietM1Watchdog(sc: Scenario): Promise<unknown> {
  return patchSettings(sc, { watchdog: { runningSilentMin: 24 * 60, approvalRemindMin: 24 * 60, blockingQuestionMin: 24 * 60, asyncQuestionMin: 24 * 60 } });
}

// ---------- 假 Codex 的条目 ----------

let itemSeq = 0;

/** 发一个条目（item.updated），返回原生编号。 */
export function emitItem(sess: FakeAgentSession, item: Partial<DriverItem> & Pick<DriverItem, "type">): string {
  const nid = item.nativeId ?? `g3-${item.type}-${++itemSeq}`;
  sess.emit({
    type: "item.updated",
    turnId: sess.activeTurnId,
    item: {
      id: `itm:codex:${sess.input.agentId}:${nid}`,
      nativeId: nid,
      status: "completed",
      text: null,
      command: null,
      cwd: null,
      exitCode: null,
      output: null,
      files: null,
      requestId: null,
      ...item,
    },
  });
  return nid;
}

/** Codex 的错误通知（type=error）。 */
export function errorItem(sess: FakeAgentSession, text: string): string {
  return emitItem(sess, { type: "error", status: "failed", text });
}

/** 改了一个文件（type=file_change）。 */
export function fileChangeItem(sess: FakeAgentSession, path: string): string {
  return emitItem(sess, { type: "file_change", files: [{ path, kind: "update", added: 1, removed: 0 }] });
}

/** 一次工具调用（type=tool_call）。 */
export function toolCallItem(sess: FakeAgentSession, server: string | null, name: string): string {
  return emitItem(sess, { type: "tool_call", text: name, tool: { server, name } });
}

// ---------- 巡检 ----------

export function patrols(sc: Scenario, dotId = sc.dotId) {
  return sc.deliveries({ dotId, kind: "patrol" });
}

/**
 * 按 30 秒一步往前推，直到这个 Dot 多了一份巡检摘要（最多推 maxMs），返回新的那一份。
 * 看门狗每 30 秒检查一次，到点后最晚晚一步。
 */
export async function nextPatrol(sc: Scenario, dotId = sc.dotId, maxMs = 20 * MIN) {
  const before = patrols(sc, dotId).length;
  for (let left = maxMs; left > 0; left -= 30_000) {
    await sc.advance(30_000);
    const now = patrols(sc, dotId);
    if (now.length > before) {
      if (now.length !== before + 1) throw new Error(`一步里多了 ${now.length - before} 份巡检摘要`);
      return now.at(-1)!;
    }
  }
  throw new Error(`推了 ${maxMs / MIN} 分钟还没有新的巡检摘要：\n${sc.recentEvents(20)}`);
}

// ---------- 降成 M1 的库（场景 61） ----------

/** 里程碑 2 加的字段（m2-spec 第 2 节、7.7；照 server/src/db/migration-003.test.ts）：M1 写下的快照里没有它们。 */
export const M2_KEYS: Record<string, readonly string[]> = {
  dots: ["role", "patrolIntervalMin", "patrol"],
  dotSessions: ["board", "toolsetVersion"],
  dotMessages: ["board"],
  workOrders: [
    "issuerDotId", "trigger", "acceptanceCriteria", "decisionsNeeded", "refs", "deadline", "deadlineWarned", "unacceptedWarned", "dedupeKey",
    "basedOnWorkOrderId", "rejectReason", "blockedReason", "forwardedReports", "stall", "acceptedAt", "closedAt", "canceledBy",
  ],
  agents: ["createdBy", "takenOverAt", "runningSince", "patrolMark", "errorStreak", "failedTurnStreak"],
  agentTurns: ["toolCalls", "repeat"],
  items: ["tool"],
  notifications: ["workOrderId"],
};

/** 快照事件 → 集合（照 core/src/memory.ts 的 EVENT_COLLECTION，只列有新字段的）。 */
const EVENT_KEYS: Record<string, keyof typeof M2_KEYS> = {
  "dot.created": "dots",
  "dot.updated": "dots",
  "dot_session.started": "dotSessions",
  "dot_session.ended": "dotSessions",
  "dot_session.updated": "dotSessions",
  "dot.message.appended": "dotMessages",
  "work_order.updated": "workOrders",
  "agent.updated": "agents",
  "agent_turn.updated": "agentTurns",
  "item.updated": "items",
  "notification.updated": "notifications",
};

/** 读模型的表 → 集合（有 payload_json、有新字段的那几张）。 */
const TABLE_KEYS: Record<string, keyof typeof M2_KEYS> = {
  dots: "dots",
  dot_sessions: "dotSessions",
  work_orders: "workOrders",
  agents: "agents",
  agent_turns: "agentTurns",
  items: "items",
  notifications: "notifications",
};

/** 里程碑 2 加的设置（m2-spec 7.6，contracts/src/settings.ts）：M1 的 settings.updated 和 settings 表里没有。 */
export const M2_SETTINGS_KEYS = ["patrol", "rules", "dots", "info", "defaultChiefOrchestrationGuide"] as const;

/** M1 的批次里没有状态更新、完整状态板这两种平台附加项（m2-spec 3.3）：从信封里去掉。 */
export function stripBoardItems(text: string): string {
  return text.replace(/<<od:(\w+):item source=platform kind=(?:status_update|status_board)>>\n[\s\S]*?\n(?=<<od:\1:(?:item|end)>>)/g, "");
}

function stripMessage(message: unknown): unknown {
  const m = message as { content?: unknown };
  if (typeof m.content === "string") return { ...m, content: stripBoardItems(m.content) };
  if (!Array.isArray(m.content)) return message;
  return { ...m, content: m.content.map((c: { type?: string; text?: string }) => (c.type === "text" && typeof c.text === "string" ? { ...c, text: stripBoardItems(c.text) } : c)) };
}

function stripM2(collection: keyof typeof M2_KEYS, payload: Record<string, unknown>): Record<string, unknown> {
  const out = { ...payload };
  for (const k of M2_KEYS[collection]!) delete out[k];
  if (collection === "dotMessages" && out.message !== undefined) out.message = stripMessage(out.message);
  if (collection === "dotSessions") {
    // M1 的会话：工具集是 M1 那一份（toolsetVersion 1），系统提示词里没有状态板这一节（m2-spec 3.3"M1 只在换会话时放现状"）。
    out.tools = dotToolJsonSchemasV1();
    if (typeof out.systemPrompt === "string") {
      const i = out.systemPrompt.lastIndexOf("\n# 状态板（平台在 ");
      if (i >= 0) out.systemPrompt = `${out.systemPrompt.slice(0, i)}\n`;
    }
  }
  return out;
}

/**
 * 里程碑 1（001 的 CHECK）只有这三种进程主人。后来加的（008 的 runtime：外部智能体的检测、Codex 的 dotToolCheck；
 * 009 的 dot）M1 的库里不可能有，降级时不搬（照搬会撞上 M1 的 CHECK）。里程碑 2（001～005）也一样。
 */
export const M1_PROCESS_FILTER = " WHERE owner_kind IN ('agent','check_run','workspace')";

/**
 * 把一个停下来的数据目录里的库降成里程碑 1 的形状（场景 61）：新建一个只跑 001、002 的库，
 * 把 M1 就有的表按 M1 的列原样搬过去（进程表只搬 M1 就有的主人，M1_PROCESS_FILTER）；事件和读模型的 payload 去掉第 2 节加的字段，会话换成 M1 的工具集；
 * 设置去掉第 2 个里程碑加的几组，批次原文去掉状态更新；投影版本记成 1。
 * 读模型里 Dot 的名字改成 tamperedDotName（事件里不改），升级后按事件重建就会改回来。
 */
export function downgradeToM1(root: string, dataDir: string, opts: { tamperedDotName?: string } = {}): void {
  const file = join(dataDir, "opendots.db");
  const m1Dir = join(root, "m1-migrations");
  mkdirSync(m1Dir, { recursive: true });
  for (const m of listMigrations().filter((x) => x.version <= 2)) copyFileSync(join(defaultMigrationsDir(), m.name), join(m1Dir, m.name));

  // 先把 WAL 里的内容并回主文件（崩溃停下时可能还没并）。
  const src = openDatabase(file, { migrate: false });
  src.get("PRAGMA wal_checkpoint(TRUNCATE)");
  src.close();

  const tmp = join(dataDir, "opendots-m1.db");
  rmSync(tmp, { force: true });
  const db = openDatabase(tmp, { migrate: false });
  try {
    runMigrations(db, { dir: m1Dir });
    db.exec(`ATTACH DATABASE '${file.replaceAll("'", "''")}' AS m2`);
    const tables = db
      .all<{ name: string }>("SELECT name FROM main.sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' AND name <> 'schema_migrations' ORDER BY name")
      .map((r) => r.name);
    for (const t of tables) {
      const m1Cols = db.all<{ name: string }>(`PRAGMA main.table_info(${t})`).map((c) => c.name);
      const m2Cols = new Set(db.all<{ name: string }>(`PRAGMA m2.table_info(${t})`).map((c) => c.name));
      const cols = m1Cols.filter((c) => m2Cols.has(c)).join(", ");
      db.exec(`INSERT INTO main.${t} (${cols}) SELECT ${cols} FROM m2.${t}${t === "processes" ? M1_PROCESS_FILTER : ""}`);
    }
    db.exec("DETACH DATABASE m2");

    // 事件里的快照：去掉新字段；设置去掉第 2 个里程碑加的几组。
    for (const e of db.all<{ sequence: number; event_type: string; payload_json: string }>("SELECT sequence, event_type, payload_json FROM events")) {
      const payload = JSON.parse(e.payload_json) as Record<string, unknown>;
      let next: Record<string, unknown>;
      if (e.event_type === "settings.updated") {
        next = { ...payload };
        for (const k of M2_SETTINGS_KEYS) delete next[k];
      } else {
        const c = EVENT_KEYS[e.event_type];
        if (!c) continue;
        next = stripM2(c, payload);
      }
      db.run("UPDATE events SET payload_json = ? WHERE sequence = ?", JSON.stringify(next), e.sequence);
    }
    for (const k of M2_SETTINGS_KEYS) db.run("DELETE FROM settings WHERE key = ?", k);
    // 会话表的系统提示词、工具集两列和 payload 保持一致；消息表的原文去掉状态更新。
    for (const r of db.all<{ dot_session_id: string; payload_json: string }>("SELECT dot_session_id, payload_json FROM dot_sessions")) {
      const p = stripM2("dotSessions", JSON.parse(r.payload_json) as Record<string, unknown>);
      db.run("UPDATE dot_sessions SET system_prompt = ?, tools_json = ? WHERE dot_session_id = ?", p.systemPrompt as string, JSON.stringify(p.tools), r.dot_session_id);
    }
    for (const r of db.all<{ message_id: string; message_json: string }>("SELECT message_id, message_json FROM dot_messages")) {
      db.run("UPDATE dot_messages SET message_json = ? WHERE message_id = ?", JSON.stringify(stripMessage(JSON.parse(r.message_json))), r.message_id);
    }
    // 读模型：同样去掉新字段。
    for (const [table, c] of Object.entries(TABLE_KEYS)) {
      const key = db.all<{ name: string; pk: number }>(`PRAGMA main.table_info(${table})`).find((x) => x.pk === 1)!.name;
      for (const r of db.all<Record<string, string>>(`SELECT ${key} AS k, payload_json FROM ${table}`)) {
        const payload = stripM2(c, JSON.parse(r.payload_json!) as Record<string, unknown>);
        if (table === "dots" && opts.tamperedDotName) payload.name = opts.tamperedDotName;
        db.run(`UPDATE ${table} SET payload_json = ? WHERE ${key} = ?`, JSON.stringify(payload), r.k!);
      }
    }
    db.run("UPDATE projection_meta SET schema_version = 1 WHERE name = ?", PROJECTION_NAME);
    db.get("PRAGMA journal_mode=DELETE");
  } finally {
    db.close();
  }
  for (const suffix of ["", "-wal", "-shm"]) rmSync(`${file}${suffix}`, { force: true });
  renameSync(tmp, file);
  if (existsSync(`${tmp}-wal`)) throw new Error("降级后的库还留着 WAL 文件");
}
