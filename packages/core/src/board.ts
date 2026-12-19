// SPDX-License-Identifier: GPL-3.0-or-later
// 状态板（m2-spec 3.3，D-27、D-91）：会话开始时完整版放在系统提示词的最后一节，之后每批投递的末尾追加一项
// 只写变化的"状态更新"。纯函数：buildBoard 从读模型算出快照和完整版，diffBoard 比两份快照写出状态更新。
// 并进了 M1 换会话时的"现状"（buildCurrentState）。正文一律转义（D-135）。
import {
  AGENT_HOLDS_SLOT,
  AGENT_NOT_ARCHIVED,
  INFO_TASK_ACTIVE,
  INFO_TASK_TERMINAL,
  WORK_ORDER_OPEN,
  WORK_ORDER_TERMINAL,
  type Agent,
  type BoardSnapshot,
  type Dot,
  type DotStatus,
  type InfoTask,
  type PlanStep,
  type Request,
  type ScheduledTask,
  type WorkOrder,
} from "@opendots/contracts";
import { legacyView } from "./visibility.ts";
import { escapeEnvelope, type BatchExtra } from "./envelope.ts";
import { describeSchedule } from "./schedule-time.ts";
import { sortAndLimit, type StateView } from "./state.ts";

/** 状态板在一批投递里的那一项：只写变化的状态更新，或者变化太长时的完整版（m2-spec 3.3）。 */
export interface BoardExtra extends BatchExtra {
  kind: "status_update" | "status_board";
}

export interface Board {
  /** 比较用的快照（m2-spec 3.3 的 BoardSnapshot）。 */
  snapshot: BoardSnapshot;
  /** 完整状态板，已经转义。 */
  full: string;
}

export interface BoardOptions {
  /**
   * 拿来比较的基线。给了的话，基线里还没结束、现在结束了的任务单、Agent、信息搜集任务，带着结束时的状态在快照里留一次，
   * 好让状态更新写一次"已结束"；下一次（基线里已经是结束状态）就不再出现。完整版不列它们。
   */
  prev?: BoardSnapshot | null;
  /** 完整版的字数上限；默认取 settings.dots.boardMaxChars。 */
  maxChars?: number;
}

type WorkOrderEntry = BoardSnapshot["workOrders"][string];
type AgentEntry = BoardSnapshot["agents"][string];
type DotHealth = BoardSnapshot["dots"][string]["health"];

/** 折成一行，超过 max 字截断。 */
function clip(text: string, max: number): string {
  const t = text.replace(/\s+/g, " ").trim();
  return t.length <= max ? t : `${t.slice(0, max)}…`;
}

function clipOrNull(text: string | null, max: number): string | null {
  if (text === null) return null;
  const t = clip(text, max);
  return t === "" ? null : t;
}

/** 职责的第一行（名册用）。 */
function firstLine(text: string): string {
  return clip(text.trim().split("\n")[0] ?? "", 200);
}

const TITLE_MAX = 120;
const SENTENCE_MAX = 300;

function isChief(dot: Dot): boolean {
  return (dot.role ?? "specialist") === "chief";
}

function healthOf(status: DotStatus): DotHealth {
  return status === "paused" || status === "error" || status === "context_full" ? status : "ok";
}

function isEndedOrder(status: WorkOrderEntry["status"]): boolean {
  return WORK_ORDER_TERMINAL.includes(status);
}

function isEndedInfo(status: InfoTask["status"]): boolean {
  return INFO_TASK_TERMINAL.includes(status);
}

/**
 * "未挂任务单"（m2-spec 2.3、3.3、6.3）：交给 Dot 接管（takenOverAt 有值）、还没挂任务单、没归档的 Agent。
 * Dot 自己没挂任务单就派的 Agent 不算（状态板列在"Agent"一节）。状态板、Dot 的 agent_list（server/src/dot/read-tools.ts）、
 * `/agents?untracked=1` 和层级图（server/src/http/reads.ts）用同一个条件。
 */
export function isUntrackedAgent(a: Pick<Agent, "dotId" | "workOrderId" | "takenOverAt" | "status">): boolean {
  return a.dotId !== null && a.takenOverAt !== null && a.workOrderId === null && a.status !== "archived";
}

function stepsOf(plan: readonly PlanStep[]): Record<string, PlanStep["status"]> {
  const out: Record<string, PlanStep["status"]> = {};
  for (const s of plan) out[s.id] = s.status;
  return out;
}

/** 总 Dot 的状态板不放专业 Dot 写的句子（进度、需要补充什么、受阻原因），只记受阻与否（m2-spec 3.3）。 */
function workOrderEntry(w: WorkOrder, chief: boolean): WorkOrderEntry {
  return {
    status: w.status,
    title: clip(w.title, TITLE_MAX),
    progress: chief ? null : clipOrNull(w.progress, SENTENCE_MAX),
    inputRequired: chief ? null : clipOrNull(w.inputRequired, SENTENCE_MAX),
    blocked: (w.blockedReason ?? null) !== null,
    blockedReason: chief ? null : clipOrNull(w.blockedReason ?? null, SENTENCE_MAX),
    toDotId: chief ? w.dotId : null,
    steps: stepsOf(w.plan),
  };
}

function agentEntry(a: Agent): AgentEntry {
  return { status: a.status, title: clip(a.title, TITLE_MAX), untracked: isUntrackedAgent(a) };
}

/** 计划进度 x/y：完成和跳过的步骤算 x。 */
function planProgress(steps: Record<string, PlanStep["status"]>): { done: number; total: number } {
  const all = Object.values(steps);
  return { done: all.filter((s) => s === "done" || s === "skipped").length, total: all.length };
}

// ---------------- 读模型里的内容 ----------------

interface BoardData {
  chief: boolean;
  orders: WorkOrder[];
  agents: Agent[];
  /** 总 Dot：其他专业 Dot。 */
  dots: Dot[];
  infos: InfoTask[];
  requests: Request[];
  /** 这个 Dot 生效中、暂停的定时任务（m5-spec 7.6）。 */
  schedules: ScheduledTask[];
}

/** 按 (createdAt, 主键) 升序排，和读模型 find 的 orderBy: "createdAt" 同一个次序（state.ts 的 sortAndLimit）。 */
function byCreated<T extends { id: string; createdAt: string }>(rows: T[]): T[] {
  return sortAndLimit(rows, { orderBy: "createdAt" }, (e) => e.id);
}

/**
 * 只读还没结束的对象（任务单、信息搜集、没归档的 Agent）：状态条件下推到查询，走 (dot_id|issuer_dot_id, status) 索引，
 * 不把几个月的历史整个读出来再筛（每批投递都要算一次，D-03）。查询不带 orderBy（Agent 的 createdAt 没有单独的列，
 * 按它排序要逐行 json_extract），取出后在这里排：结果集只有在办的那几个。刚结束、要在状态更新里说一次"已结束"的，snapshotOf 按基线逐个 get，不受影响。
 */
function collect(view: StateView, dot: Dot): BoardData {
  const chief = isChief(dot);
  const infos = byCreated(view.find("infoTasks", { dotId: dot.id, status: INFO_TASK_ACTIVE }));
  // 定时任务（m5-spec 7.6）：走 scheduled_tasks(dot_id, status) 索引，只读生效中、暂停的。
  const schedules = byCreated(view.find("scheduledTasks", { dotId: dot.id, status: ["active", "paused"] }));
  const pending = view.find("requests", { status: "pending" }, { orderBy: "createdAt" });
  if (chief) {
    return {
      chief,
      orders: byCreated(view.find("workOrders", { issuerDotId: dot.id, status: WORK_ORDER_OPEN })),
      agents: [],
      dots: view
        .find("dots", {}, { orderBy: "createdAt" })
        .filter((d) => !d.archivedAt && d.id !== dot.id && (d.role ?? "specialist") === "specialist"),
      infos,
      // 它自己的提问和建议（m2-spec 3.3）。
      requests: pending.filter((r) => r.dotId === dot.id),
      schedules,
    };
  }
  const agents = byCreated(view.find("agents", { dotId: dot.id, status: AGENT_NOT_ARCHIVED }));
  const agentIds = new Set(agents.map((a) => a.id));
  return {
    chief,
    orders: byCreated(view.find("workOrders", { dotId: dot.id, status: WORK_ORDER_OPEN })),
    agents,
    dots: [],
    infos,
    // 它自己的提问、手下 Agent 的审批和提问（M1 的写法）。
    requests: pending.filter((r) => r.dotId === dot.id || (r.agentId !== null && agentIds.has(r.agentId))),
    schedules,
  };
}

function snapshotOf(view: StateView, data: BoardData, at: string, prev: BoardSnapshot | null): BoardSnapshot {
  const snap: BoardSnapshot = { at, workOrders: {}, agents: {}, dots: {}, infoTasks: {}, requests: {} };
  for (const w of data.orders) snap.workOrders[w.id] = workOrderEntry(w, data.chief);
  for (const a of data.agents) snap.agents[a.id] = agentEntry(a);
  for (const d of data.dots) snap.dots[d.id] = { health: healthOf(d.status) };
  for (const t of data.infos) snap.infoTasks[t.id] = { status: t.status, mode: t.mode };
  for (const r of data.requests) snap.requests[r.id] = { kind: r.kind, title: clip(r.title, TITLE_MAX) };
  if (!prev) return snap;
  // 基线里还在办、现在结束了的：带着结束状态留一次（见 BoardOptions.prev）。
  for (const [id, e] of Object.entries(prev.workOrders)) {
    if (id in snap.workOrders || isEndedOrder(e.status)) continue;
    const w = view.get("workOrders", id);
    if (w && isEndedOrder(w.status)) snap.workOrders[id] = workOrderEntry(w, data.chief);
  }
  for (const [id, e] of Object.entries(prev.agents)) {
    if (id in snap.agents || e.status === "archived") continue;
    const a = view.get("agents", id);
    if (a && a.status === "archived") snap.agents[id] = agentEntry(a);
  }
  for (const [id, e] of Object.entries(prev.infoTasks)) {
    if (id in snap.infoTasks || isEndedInfo(e.status)) continue;
    const t = view.get("infoTasks", id);
    if (t && isEndedInfo(t.status)) snap.infoTasks[id] = { status: t.status, mode: t.mode };
  }
  return snap;
}

// ---------------- 完整版 ----------------

interface Section {
  heading: string;
  /** 每一项是一个对象（任务单、Agent、请求……），可以占几行。 */
  blocks: string[][];
  /** 压缩时没列出的说明。 */
  note: string | null;
  /** 截断时从这一节去掉了几项（renderFull 里记）。 */
  dropped?: number;
}

/**
 * 压缩的程度（m2-spec 3.3）：0 不压缩；1 已完成和跳过的步骤只写个数；2 再把 Agent 只列占名额的和有待处理请求的。
 * 还超就截断（renderFull 里做）。
 */
type Level = 0 | 1 | 2;

function specialistOrderBlock(w: WorkOrder, level: Level): string[] {
  const from = w.origin === "dot" ? `总 Dot ${w.issuerDotId ?? "（未知）"}` : "用户";
  const lines = [`- ${w.id} [${w.status}] ${clip(w.title, TITLE_MAX)}（来源：${from}）`];
  if (w.progress) lines.push(`  进度：${clip(w.progress, SENTENCE_MAX)}`);
  if (w.inputRequired) lines.push(`  需要补充：${clip(w.inputRequired, SENTENCE_MAX)}`);
  if (w.blockedReason) lines.push(`  受阻：${clip(w.blockedReason, SENTENCE_MAX)}`);
  let done = 0;
  let skipped = 0;
  for (const s of w.plan) {
    if (level >= 1 && (s.status === "done" || s.status === "skipped")) {
      if (s.status === "done") done++;
      else skipped++;
      continue;
    }
    const who = s.agentIds.length > 0 ? `（${s.agentIds.join("、")}）` : "";
    const deps = s.dependsOn.length > 0 ? `，依赖 ${s.dependsOn.join("、")}` : "";
    lines.push(`  - 步骤 ${s.id} [${s.status}] ${clip(s.title, TITLE_MAX)}${who}${deps}`);
  }
  if (done + skipped > 0) lines.push(`  （另有已完成 ${done} 步、跳过 ${skipped} 步没有列出）`);
  return lines;
}

function chiefOrderBlock(w: WorkOrder): string[] {
  const { done, total } = planProgress(stepsOf(w.plan));
  const parts = [`办理：${w.dotId}`, total > 0 ? `计划 ${done}/${total}` : "还没有计划"];
  if (w.deadline) parts.push(`截止 ${w.deadline}`);
  parts.push(`停滞 ${w.stall?.count ?? 0} 次`, `受阻：${w.blockedReason ? "是" : "否"}`);
  return [`- ${w.id} [${w.status}] ${clip(w.title, TITLE_MAX)}（${parts.join("，")}）`];
}

function agentBlock(a: Agent): string[] {
  const wo = a.workOrderId ? `，任务单 ${a.workOrderId}` : "";
  const slot = AGENT_HOLDS_SLOT.includes(a.status) ? "，运行中" : "";
  return [`- ${a.id} [${a.status}${slot}] ${clip(a.title, TITLE_MAX)}（${a.executionKind === "host" ? "电脑任务" : `工作区 ${a.workspaceId}`}${wo}，${a.preset}，已跑 ${a.turnCount} 轮）`];
}

function requestBlock(r: Request): string[] {
  const who = r.agentId ? `，来自 ${r.agentId}` : "";
  return [`- ${r.id} [${r.kind}${who}] ${clip(r.title, TITLE_MAX)}：${clip(r.body, SENTENCE_MAX)}`];
}

function infoBlock(t: InfoTask): string[] {
  return [`- ${t.id} [${t.status}] ${t.mode}`];
}

/**
 * 定时任务（m5-spec 7.6）：只列编号、标题、时间说法、状态，不列 nextRunAt 和 lastFiredAt，所以到点触发不会让状态板变。
 * 没有定时任务的 Dot 不加这一节（状态板和里程碑 4 一字不差，前缀缓存不变）。
 */
function scheduleBlock(t: ScheduledTask): string[] {
  return [`- ${t.id} [${t.status}] ${clip(t.title, TITLE_MAX)}（${describeSchedule(t.schedule, t.timezone)}）`];
}

function scheduleSection(data: BoardData): Section[] {
  return data.schedules.length > 0 ? [{ heading: "定时任务", blocks: data.schedules.map(scheduleBlock), note: null }] : [];
}

function agentSection(heading: string, agents: Agent[], level: Level, withRequests: Set<string>): Section {
  const shown = level >= 2 ? agents.filter((a) => AGENT_HOLDS_SLOT.includes(a.status) || withRequests.has(a.id)) : agents;
  const hidden = agents.length - shown.length;
  return {
    heading,
    blocks: shown.map(agentBlock),
    note: hidden > 0 ? `（另有 ${hidden} 个 Agent 不占名额、也没有待处理的请求，没有列出，用 agent_list 查看）` : null,
  };
}

function sectionsOf(data: BoardData, level: Level): Section[] {
  const infos: Section = { heading: "信息搜集", blocks: data.infos.map(infoBlock), note: null };
  const requests: Section = { heading: "待处理的请求", blocks: data.requests.map(requestBlock), note: null };
  if (data.chief) {
    const abnormal = data.dots.filter((d) => healthOf(d.status) !== "ok");
    return [
      { heading: "你下发的任务单", blocks: data.orders.map(chiefOrderBlock), note: null },
      {
        heading: "专业 Dot 的异常",
        blocks: abnormal.map((d) => [
          `- ${d.id}「${clip(d.name, TITLE_MAX)}」[${d.status}${d.status === "paused" && d.pauseReason ? `：${d.pauseReason}` : ""}]`,
        ]),
        note: null,
      },
      infos,
      requests,
      ...scheduleSection(data),
    ];
  }
  const withRequests = new Set(data.requests.flatMap((r) => (r.agentId ? [r.agentId] : [])));
  return [
    { heading: "在办的任务单", blocks: data.orders.map((w) => specialistOrderBlock(w, level)), note: null },
    agentSection("Agent", data.agents.filter((a) => !isUntrackedAgent(a)), level, withRequests),
    agentSection(
      "未挂任务单的 Agent（用户交给你、还没登记进任务单）",
      data.agents.filter(isUntrackedAgent),
      level,
      withRequests,
    ),
    infos,
    requests,
    ...scheduleSection(data),
  ];
}

function boardText(at: string, chief: boolean, sections: Section[], dropped: number): string {
  const lines = [
    `# 状态板（平台在 ${at} 生成）`,
    "",
    "以平台数据为准。下面是平台记录的现状；之后的变化，平台会在每批消息的末尾追加状态更新。",
  ];
  for (const s of sections) {
    lines.push("", `## ${s.heading}`);
    // 只有真被截掉了内容的节才写"见末尾"；本来就没有的照样写"没有。"。
    if (s.blocks.length === 0 && !s.note) lines.push((s.dropped ?? 0) > 0 ? "（没有列出，见末尾）" : "没有。");
    for (const b of s.blocks) lines.push(...b);
    if (s.note) lines.push(s.note);
  }
  if (dropped > 0) {
    const tools = chief ? "work_order_list / dot_status" : "work_order_read / agent_list";
    lines.push("", `（其余 ${dropped} 项没有列出，用 ${tools} 查看）`);
  }
  return escapeEnvelope(lines.join("\n"));
}

/** 超过上限依次压缩，最后截断（m2-spec 3.3）。 */
function renderFull(data: BoardData, at: string, maxChars: number): string {
  for (const level of [0, 1, 2] as const) {
    const text = boardText(at, data.chief, sectionsOf(data, level), 0);
    if (text.length <= maxChars || level < 2) {
      if (text.length <= maxChars) return text;
      continue;
    }
    // 截断：每次从对象最多的那一节去掉最后一项，各节都留一些。
    // 按超出的字数一次去掉几项再重排：每一项按转义后的长度加一个换行算，正好是它在全文里占的字数（`<<od:` 不跨行），
    // 节空了、末尾的说明变长时再来一轮。这样去掉的项数和一项一项去、每次重排一样少，但对象多时不是平方级（每批都要算）。
    const sections = sectionsOf(data, 2).map((s) => ({ ...s, blocks: [...s.blocks] }));
    let dropped = 0;
    let out = text;
    while (out.length > maxChars) {
      let excess = out.length - maxChars;
      const before = dropped;
      while (excess > 0) {
        let pick: Section | null = null;
        for (const s of sections) if (s.blocks.length > 0 && (!pick || s.blocks.length >= pick.blocks.length)) pick = s;
        if (!pick) break;
        excess -= escapeEnvelope(pick.blocks.pop()!.join("\n")).length + 1;
        pick.dropped = (pick.dropped ?? 0) + 1;
        dropped++;
      }
      // 只剩标题也放不下（上限设得太小）：硬截。
      if (dropped === before) return out.slice(0, maxChars);
      out = boardText(at, data.chief, sections, dropped);
    }
    return out;
  }
  /* c8 ignore next */
  throw new Error("unreachable");
}

/**
 * 算出当前的状态板（m2-spec 3.3）。`at` 是带时区的本地时间，写进标题和快照。
 * 专业 Dot：它办理的、没结束的任务单（两种来源），没归档的 Agent（交接过来、没挂任务单的单列），它发起的信息搜集，
 * 它自己的提问和手下 Agent 的审批、提问。总 Dot：它下发的、没结束的任务单，专业 Dot 的异常，信息搜集，它自己的请求。
 */
export function buildBoard(view: StateView, dot: Dot, at: string, opts: BoardOptions = {}): Board {
  view = legacyView(view);
  const data = collect(view, dot);
  const snapshot = snapshotOf(view, data, at, opts.prev ?? null);
  const full = renderFull(data, at, opts.maxChars ?? view.settings().dots.boardMaxChars);
  return { snapshot, full };
}

// ---------------- 状态更新 ----------------

function sameSteps(a: Record<string, string>, b: Record<string, string>): boolean {
  const ka = Object.keys(a);
  return ka.length === Object.keys(b).length && ka.every((k) => b[k] === a[k]);
}

function workOrderLines(id: string, a: WorkOrderEntry | undefined, b: WorkOrderEntry | undefined): string[] {
  if (!b) {
    // 正常情况下结束的单会带着结束状态留一次（BoardOptions.prev）；这里只是兜底。
    return a && !isEndedOrder(a.status) ? [`- 任务单 ${id} 不再在状态板上`] : [];
  }
  // 别人办的单（总 Dot 的状态板）只写状态、计数和编号（m2-spec 3.5"来源标注"）。
  const others = b.toDotId !== null;
  if (!a) {
    if (isEndedOrder(b.status)) return [];
    return [`- 新任务单 ${id} [${b.status}] ${b.title}${others ? `（办理：${b.toDotId}）` : ""}`];
  }
  if (isEndedOrder(b.status)) return isEndedOrder(a.status) ? [] : [`- 任务单 ${id} 已结束：${b.status}`];
  const out: string[] = [];
  if (a.status !== b.status) out.push(`- 任务单 ${id}：从 ${a.status} 到 ${b.status}`);
  if (others) {
    if (a.blocked !== b.blocked) out.push(b.blocked ? `- 任务单 ${id} 受阻` : `- 任务单 ${id} 不再受阻`);
    const pa = planProgress(a.steps);
    const pb = planProgress(b.steps);
    if (pa.done !== pb.done || pa.total !== pb.total) out.push(`- 任务单 ${id} 的计划进度：从 ${pa.done}/${pa.total} 到 ${pb.done}/${pb.total}`);
    return out;
  }
  if (b.progress !== a.progress && b.progress !== null) out.push(`- 任务单 ${id} 进度更新：${b.progress}`);
  if (b.inputRequired !== a.inputRequired && b.inputRequired !== null) out.push(`- 任务单 ${id} 需要补充：${b.inputRequired}`);
  if (b.blockedReason !== a.blockedReason) {
    if (b.blockedReason !== null) out.push(`- 任务单 ${id} 受阻：${b.blockedReason}`);
    else if (a.blocked) out.push(`- 任务单 ${id} 不再受阻`);
  }
  if (!sameSteps(a.steps, b.steps)) {
    for (const [sid, st] of Object.entries(b.steps)) {
      const was = a.steps[sid];
      if (was === undefined) out.push(`- 任务单 ${id} 新增步骤 ${sid} [${st}]`);
      else if (was !== st) out.push(`- 任务单 ${id} 的步骤 ${sid}：从 ${was} 到 ${st}`);
    }
    for (const sid of Object.keys(a.steps)) if (!(sid in b.steps)) out.push(`- 任务单 ${id} 去掉了步骤 ${sid}`);
  }
  return out;
}

function agentLines(id: string, a: AgentEntry | undefined, b: AgentEntry | undefined): string[] {
  if (!b) return a && a.status !== "archived" ? [`- Agent ${id} 不再在状态板上`] : [];
  if (!a) {
    if (b.status === "archived") return [];
    return [`- 新 Agent ${id} [${b.status}] ${b.title}${b.untracked ? "（未挂任务单）" : ""}`];
  }
  if (b.status === "archived") return a.status === "archived" ? [] : [`- Agent ${id} 已结束：archived（已归档）`];
  const out: string[] = [];
  if (a.status !== b.status) out.push(`- Agent ${id}：从 ${a.status} 到 ${b.status}`);
  if (a.untracked !== b.untracked) out.push(b.untracked ? `- Agent ${id} 没有挂任务单` : `- Agent ${id} 已挂上任务单`);
  return out;
}

function dotLines(id: string, a: DotHealth | undefined, b: DotHealth | undefined): string[] {
  if (b === undefined || a === b) return [];
  if ((a ?? "ok") === b) return [];
  if (b === "ok") return [`- 专业 Dot ${id} 恢复正常`];
  return a === undefined || a === "ok" ? [`- 专业 Dot ${id} 进入 ${b}`] : [`- 专业 Dot ${id}：从 ${a} 到 ${b}`];
}

function infoLines(id: string, a: BoardSnapshot["infoTasks"][string] | undefined, b: BoardSnapshot["infoTasks"][string] | undefined): string[] {
  if (!b) return a && !isEndedInfo(a.status) ? [`- 信息搜集 ${id} 不再在状态板上`] : [];
  if (!a) return isEndedInfo(b.status) ? [] : [`- 新信息搜集 ${id} [${b.status}] ${b.mode}`];
  if (a.status === b.status) return [];
  if (isEndedInfo(b.status)) return isEndedInfo(a.status) ? [] : [`- 信息搜集 ${id} 已结束：${b.status}`];
  return [`- 信息搜集 ${id}：从 ${a.status} 到 ${b.status}`];
}

/** 先按新快照的顺序，再补上只在旧快照里的。 */
function keysOf(a: Record<string, unknown>, b: Record<string, unknown>): string[] {
  return [...Object.keys(b), ...Object.keys(a).filter((k) => !(k in b))];
}

/**
 * 和基线比，写出这一批要追加的那一项（m2-spec 3.3、design 4.4）：没有变化返回 null；没有基线（M1 留下的会话）、
 * 或者变化写出来比完整版还长，返回完整版（kind=status_board）。`full` 是和 next 一起由 buildBoard 算出的完整版。
 */
export function diffBoard(prev: BoardSnapshot | null, next: BoardSnapshot, full: string): BoardExtra | null {
  if (!prev) return { kind: "status_board", text: full };
  const lines: string[] = [];
  for (const id of keysOf(prev.workOrders, next.workOrders)) lines.push(...workOrderLines(id, prev.workOrders[id], next.workOrders[id]));
  for (const id of keysOf(prev.agents, next.agents)) lines.push(...agentLines(id, prev.agents[id], next.agents[id]));
  for (const id of keysOf(prev.dots, next.dots)) lines.push(...dotLines(id, prev.dots[id]?.health, next.dots[id]?.health));
  for (const id of keysOf(prev.infoTasks, next.infoTasks)) lines.push(...infoLines(id, prev.infoTasks[id], next.infoTasks[id]));
  for (const id of keysOf(prev.requests, next.requests)) {
    const a = prev.requests[id];
    const b = next.requests[id];
    if (!a && b) lines.push(`- 新的待处理请求 ${id} [${b.kind}] ${b.title}`);
    else if (a && !b) lines.push(`- 请求 ${id} 已经处理掉了`);
  }
  if (lines.length === 0) return null;
  const text = escapeEnvelope(
    [`# 状态更新（平台在 ${next.at} 生成）`, "", "只写上次以来的变化，以平台数据为准。", "", ...lines].join("\n"),
  );
  return text.length > full.length ? { kind: "status_board", text: full } : { kind: "status_update", text };
}

/** 名册里用的"职责第一行"（prompt.ts 也用）。 */
export function charterFirstLine(charter: string): string {
  return firstLine(charter);
}

// ---------------- 里程碑 5（C 块）：花费和定时任务的纯计算 ----------------
// server（代理、巡检、HTTP、DotRuntime）要用；包的入口 index.ts 不归 C 块，先经这里导出（index.ts 有 `export * from "./board.ts"`）。
export {
  COST_SOURCES,
  agentMetered,
  anyCapConfigured,
  capReport,
  costBySource,
  dotCapLimit,
  dotCostInRange,
  dotCostParts,
  dotMetered,
  localMonth,
  localMonthRange,
  periodKey,
  periodKindOf,
  periodRange,
  reachedUsd,
  reviewCostInRange,
  totalCapLimit,
  totalCapStatus,
  totalCostInRange,
  unmeteredUsage,
  unownedAgentCost,
  unpricedAgentTurns,
  unpricedReviews,
  UNMETERED_SOURCES,
  workOrderCost,
  workOrderCostParts,
  type CapLine,
  type CapPeriodKind,
  type CostOptions,
  type CostParts,
  type CostSourceName,
  type SourceCosts,
  type UnmeteredSourceName,
  type UnmeteredUsage,
  type WorkOrderCostParts,
} from "./cost.ts";
export * from "./schedule-time.ts";
export {
  BUDGET_PLATFORM,
  BUDGET_TOTAL,
  COST_PAUSE_REASONS,
  budgetNeedMask,
  budgetNeeds,
  budgetPauseStale,
  budgetPeriodVersion,
  staleOverride,
  usd,
  workOrderBudgetNeeds,
} from "./handlers/budget.ts";
export { nextRuns, scheduleGraceMs } from "./handlers/scheduled-task.ts";
