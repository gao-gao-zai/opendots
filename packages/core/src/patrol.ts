// SPDX-License-Identifier: GPL-3.0-or-later
import { managedRecord } from "./visibility.ts";
// 巡检、停滞检测和规则检查（m2-spec 5.2–5.4）：
// - 模型巡检（model_patrol）什么时候到点、到点后给专业 Dot 的摘要；
// - 停滞检测：每次巡检按任务单算有没有实质进展，连续没有就提醒、再上报；
// - 按事件算的规则检查（同一错误反复出现、同一命令连跑、连续失败）的计数和提醒，由 ingest.ts、results.ts 调用；
// - 同一步派了太多 Agent（stepAgentWarning），写进工具结果。
import {
  type Agent,
  type AgentStatus,
  type AgentTurn,
  type Dot,
  type Item,
  type WorkOrder,
  type WorkOrderStall,
} from "@opendots/contracts";
import { isUntrackedAgent } from "./board.ts";
import type { Draft } from "./draft.ts";
import type { StateView } from "./state.ts";
import { AGENT_RUNNING, agentAttrs, clip, deliver, noteAgentUpdate, notify, roleOf } from "./handlers/helpers.ts";
import { checkSignature, commandHash, errorSignature } from "./signature.ts";

const MINUTE_MS = 60_000;
/** 巡检摘要超过这么多字时，每个 Agent 只留一行短的（m2-spec 5.2）。 */
export const PATROL_SUMMARY_MAX_CHARS = 4000;

// ---------- 小工具 ----------

function ms(iso: string): number {
  return Date.parse(iso);
}

/** 标题放进一行里：去掉换行，太长的截断。 */
function short(text: string, max = 60): string {
  const t = text.replace(/\s+/g, " ").trim();
  return t.length <= max ? t : `${t.slice(0, max)}…`;
}

/** 时长的写法：不到 1 分钟、N 分钟、N 小时 M 分钟。 */
export function durationText(milliseconds: number): string {
  const min = Math.floor(Math.max(0, milliseconds) / MINUTE_MS);
  if (min < 1) return "不到 1 分钟";
  if (min < 60) return `${min} 分钟`;
  const h = Math.floor(min / 60);
  const m = min % 60;
  return m === 0 ? `${h} 小时` : `${h} 小时 ${m} 分钟`;
}

function later(a: string, b: string): boolean {
  return ms(a) > ms(b);
}

// ---------- 模型巡检什么时候到点（5.2） ----------

/**
 * Agent 这次开始运行的时间：runningSince；从 M1 升级上来、还没有它的，回退到当前一轮的开始时间，再没有就用 updatedAt（5.2）。
 * 由 index.ts 导出，server 的看门狗规则（server/src/watchdog/rules.ts）用同一份。
 */
export function runStartOf(view: Pick<StateView, "get">, a: Agent): string {
  if (a.runningSince) return a.runningSince;
  const t = a.currentTurnId ? view.get("agentTurns", a.currentTurnId) : null;
  return t?.startedAt ?? a.updatedAt;
}

/** 巡检间隔（毫秒）：Dot 自己的，没有就用默认间隔（settings.patrol.intervalMin，5.2）。 */
export function patrolIntervalMs(dot: Pick<Dot, "patrolIntervalMin">, defaultIntervalMin: number): number {
  return (dot.patrolIntervalMin ?? defaultIntervalMin) * MINUTE_MS;
}

/**
 * 模型巡检到没到点（5.2），纯计算：专业 Dot、idle 或 running、有 starting/running/finishing 的 Agent，
 * 而且现在减基线（上次巡检和运行中 Agent 最早开始运行的时间里较晚的那个）不小于间隔。
 * 返回运行中的 Agent，或者不巡检的理由。看门狗（server/src/watchdog/rules.ts）每 30 秒按它判断要不要提交 model_patrol，
 * 决策函数处理 model_patrol 时再用它核对一遍（patrolDue），两边是同一份规则。时间解析不了的不参与比较。
 */
export function patrolDueAt(
  view: Pick<StateView, "get" | "find">,
  dot: Dot,
  nowMs: number,
  defaultIntervalMin: number,
  observe?: (intervalMs: number) => void,
): { agents: Agent[] } | string {
  if (roleOf(dot) !== "specialist") return "总 Dot 不巡检";
  if (dot.status !== "idle" && dot.status !== "running") return `Dot 处于 ${dot.status}，不巡检`;
  // 压缩期间跳过巡检，记 timer.skipped（m3-spec 7.7）。
  if (dot.compacting) return "正在压缩";
  const agents = view.find("agents", { dotId: dot.id, status: [...AGENT_RUNNING] }, { orderBy: "createdAt" }).filter(a => !managedRecord(view, a));
  if (agents.length === 0) return "没有运行中的 Agent";
  // A large same-Dot population must not become a function argument list.
  // Keep the identical valid-date minimum without allocating another two arrays.
  let earliest = Number.POSITIVE_INFINITY;
  for (const agent of agents) {
    const started = ms(runStartOf(view, agent));
    if (!Number.isNaN(started) && started < earliest) earliest = started;
  }
  if (earliest === Number.POSITIVE_INFINITY) return "取不到运行中的 Agent 开始运行的时间";
  const lastAt = dot.patrol?.lastAt ? ms(dot.patrol.lastAt) : Number.NaN;
  const base = Number.isNaN(lastAt) ? earliest : Math.max(lastAt, earliest);
  const interval = patrolIntervalMs(dot, defaultIntervalMin);
  observe?.(interval);
  if (nowMs - base < interval) return "还没到巡检时间";
  return { agents };
}

/** 处理 model_patrol 时的复核（5.2）：按这条命令的处理时间和当前设置算 patrolDueAt。 */
export function patrolDue(d: Draft, dot: Dot): { agents: Agent[] } | string {
  return patrolDueAt(d, dot, ms(d.now), d.settings().patrol.intervalMin);
}

// ---------- 停滞检测（5.3） ----------

/**
 * 没结束的 Agent：还在跑、在等、在排队、受限、在停，以及跑完一轮在等 Dot 下一步的 idle。
 * idle 算在里面：它在等 Dot，不是在等你，名下只剩它和等额度的 Agent 时照常计数。
 */
const ACTIVE: readonly AgentStatus[] = ["queued", "starting", "running", "waiting", "finishing", "idle", "limited", "stopping"];
/** 都处在这几种时冻结：在等你、等额度、等名额（design 4.5、D-96）。 */
const FROZEN: readonly AgentStatus[] = ["waiting", "limited", "queued"];

/** 一个 Agent 自 since 以来的轮次：按开始时间倒着取，遇到早于 since 开始的那一轮（它可能在 since 之后才结束）取完就停。 */
function turnsSince(d: Draft, agentId: string, since: string): AgentTurn[] {
  for (let limit = 8; ; limit *= 4) {
    const rows = d.find("agentTurns", { agentId }, { orderBy: "startedAt", desc: true, limit });
    const out: AgentTurn[] = [];
    for (const t of rows) {
      out.push(t);
      if (!later(t.startedAt, since)) return out;
    }
    if (rows.length < limit) return out;
  }
}

/** 这一轮因为额度受限而失败（D-96、D-156）。 */
function limitedTurn(t: AgentTurn): boolean {
  return t.status === "failed" && t.failure?.kind === "usage_limit";
}

/**
 * 这段时间里最后一个失败的签名：失败的轮次、错误条目、失败的项目检查，取时间最晚的（5.3）。
 * 因为额度受限而失败的轮次整轮不看（D-96 受限期间不计数，和 noteTurnOutcome 一样）：Codex 撞上额度时会先发一条错误通知，
 * 只跳过失败原因、仍算它的错误条目的话，反复撞额度会被当成"一直报同一个错"。
 */
function lastFailureSignature(d: Draft, turns: readonly AgentTurn[], since: string): string | null {
  let best: { at: string; sig: string } | null = null;
  const consider = (at: string | null, sig: string) => {
    if (!at || !later(at, since)) return;
    if (!best || !later(best.at, at)) best = { at, sig };
  };
  for (const t of turns) {
    if (limitedTurn(t)) continue;
    if (t.status === "failed" && t.failure) consider(t.completedAt, errorSignature("error", t.failure.message));
    for (const it of d.find("items", { agentId: t.agentId, turnId: t.id, type: "error" }, { orderBy: "ordinal" })) {
      if (it.text) consider(it.createdAt, errorSignature("error", it.text));
    }
    const cr = t.checkRunId ? d.get("checkRuns", t.checkRunId) : null;
    if (cr && (cr.status === "failed" || cr.status === "timed_out")) consider(cr.completedAt, checkFailureSignature(cr.results));
  }
  return (best as { sig: string } | null)?.sig ?? null;
}

type StallOutcome = "progress" | "no_progress" | "same_error" | "frozen" | "pending" | "settled";

/** 这一轮的检查点提交还在等执行器（排着或在做）：结果出来之前算不出有没有新提交。 */
function checkpointPending(d: Draft, t: AgentTurn): boolean {
  if (t.checkpointCommit) return false;
  return d
    .effects({ queueKey: `agent:${t.agentId}`, type: ["checkpoint.commit"] })
    .some((e) => e.body.type === "checkpoint.commit" && e.body.payload.turnId === t.id);
}

/**
 * 这一轮结束时没交汇报，平台正在追问（收尾第 3 步开的 followup 轮次还在跑）：汇报会记在追问的那一轮上，
 * 等它结束才知道有没有 done 或 partial 的结论。追问的那一轮紧跟着这一轮（ordinal 加一）。
 * 只等一次巡检：追问不晚于上次巡检开始、到这次还没交回的，照常计数。追问的那一轮 Agent 也能一直干下去，
 * 不设这个界，它一直不结束，停滞检测就一直不算（普通的一轮跑很久是照常计数的）。lastPatrolAt 是这次之前那次巡检的时间。
 */
function followupPending(d: Draft, a: Agent, t: AgentTurn, lastPatrolAt: string | null): boolean {
  const cur = a.currentTurnId ? d.get("agentTurns", a.currentTurnId) : null;
  if (cur === null || cur.kind !== "followup" || cur.status !== "running" || cur.ordinal !== t.ordinal + 1) return false;
  return lastPatrolAt === null || later(cur.startedAt, lastPatrolAt);
}

interface StallCheck {
  wo: WorkOrder;
  outcome: StallOutcome;
  /** 有进展时说了哪些。 */
  signals: string[];
  /** 这次检查之后的计数。 */
  stall: WorkOrderStall;
  /** 这次触发了停滞提醒（触发后的 level）。 */
  triggeredLevel: number | null;
}

interface WorkOrderSample {
  wo: WorkOrder;
  agents: Agent[];
  since: string;
  turns: AgentTurn[];
  ended: AgentTurn[];
}

/** Read only the evidence needed to establish the check's scope first. Frozen
 * and inactive orders never join the batch of merge-history reads. */
function sampleWorkOrder(d: Draft, wo: WorkOrder, agents: Agent[]): WorkOrderSample | StallCheck | null {
  const prev = wo.stall;
  const since = prev.lastCheckedAt ?? wo.acceptedAt ?? wo.createdAt;
  const turns = agents.flatMap((a) => turnsSince(d, a.id, since));
  const ended = turns.filter((t) => t.completedAt !== null && later(t.completedAt, since));
  const running = agents.some((a) => AGENT_RUNNING.includes(a.status));
  if (!running && ended.length === 0) return null;
  const active = agents.filter((a) => ACTIVE.includes(a.status));
  if (active.length > 0 && active.every((a) => FROZEN.includes(a.status))) {
    return { wo, outcome: "frozen", signals: [], stall: prev, triggeredLevel: null };
  }
  return { wo, agents, since, turns, ended };
}

/**
 * 检查已经采样且未冻结的任务单（5.3）；结果还没出来的不改计数。
 * lastPatrolAt：这个 Dot 上一次巡检的时间（这次的还没记上），追问汇报只等一次巡检用它。
 */
function checkWorkOrder(d: Draft, sample: WorkOrderSample, lastPatrolAt: string | null, mergedAt: readonly string[]): StallCheck {
  const { wo, agents, since, turns, ended } = sample;
  const threshold = d.settings().patrol.stallPatrols;
  const prev = wo.stall;
  const keep = (outcome: StallOutcome): StallCheck => ({ wo, outcome, signals: [], stall: prev, triggeredLevel: null });

  const commits = ended.filter((t) => t.checkpointCommit).length;
  const conclusions = ended.filter((t) => t.report && (t.report.status === "done" || t.report.status === "partial")).length;
  const merged = mergedAt.filter((at) => later(at, since)).length;
  const signals: string[] = [];
  if (commits > 0) signals.push(`新的检查点提交 ${commits} 个`);
  if (conclusions > 0) signals.push(`done 或 partial 的汇报 ${conclusions} 份`);
  if (merged > 0) signals.push(`合并成功 ${merged} 次`);
  const sig = lastFailureSignature(d, turns, since);
  let progress = signals.length > 0;
  // 例外：只有新提交，却一直报同一个错（5.3）。
  let sameError = false;
  if (progress && conclusions === 0 && merged === 0 && sig !== null && sig === prev.lastErrorSignature) {
    progress = false;
    sameError = true;
  }
  if (!progress && !sameError) {
    // 有一轮刚结束、检查点或汇报还没出来：这次先不算，下次连同它一起看。除了收尾中的这一轮，还有停止、进程意外退出、
    // 重启时做的那次检查点提交（marker=stop）：结果出来时这一轮早已结束，过了这次检查就再也算不进进展。
    // 还有收尾第 3 步追问汇报（lifecycle.ts）：这时 Agent 回到 running、finishing 已经清掉，汇报要等追问的那一轮交回（只等一次巡检）。
    const byId = new Map(agents.map((a) => [a.id, a]));
    const pending = ended.some((t) => {
      const a = byId.get(t.agentId);
      if (a?.status === "finishing" && a.finishing?.turnId === t.id) return true;
      if (a?.status === "stopping" && a.stopping && !a.stopping.timedOut && a.stopping.turnIdAtStop === t.id) return true;
      if (a && followupPending(d, a, t, lastPatrolAt)) return true;
      return checkpointPending(d, t);
    });
    if (pending) return keep("pending");
  }
  const now = d.now;
  if (progress) {
    return { wo, outcome: "progress", signals, stall: { count: 0, level: 0, lastCheckedAt: now, lastErrorSignature: sig }, triggeredLevel: null };
  }
  const outcome: StallOutcome = sameError ? "same_error" : "no_progress";
  // 没有进展、这段时间也没出错：沿用上次记下的签名，免得"提交加报错、什么都没做、又是提交加同一个错"被当成新问题。
  const keptSig = sig ?? prev.lastErrorSignature;
  // level 到 2 以后不再加、不再触发，直到有了实质进展（5.3）。
  if (prev.level >= 2) return { wo, outcome: "settled", signals: [], stall: { ...prev, lastCheckedAt: now, lastErrorSignature: keptSig }, triggeredLevel: null };
  const count = prev.count + 1;
  if (count >= threshold) {
    const level = prev.level + 1;
    return { wo, outcome, signals: [], stall: { count: 0, level, lastCheckedAt: now, lastErrorSignature: keptSig }, triggeredLevel: level };
  }
  return { wo, outcome, signals: [], stall: { count, level: prev.level, lastCheckedAt: now, lastErrorSignature: keptSig }, triggeredLevel: null };
}

function stallLine(c: StallCheck, threshold: number): string {
  const head = `- ${c.wo.id}「${short(c.wo.title)}」：`;
  const tally = (n: number) => `连续没有实质进展：${n}/${threshold}。`;
  if (c.triggeredLevel !== null) {
    const why = c.outcome === "same_error" ? "有新的检查点提交，但一直报同一个错" : "没有新提交，也没有新结论";
    return `${head}${why}。${tally(threshold)}已发出停滞提醒。`;
  }
  switch (c.outcome) {
    case "progress":
      return `${head}自上次巡检有${c.signals.join("、")}。${tally(0)}`;
    case "same_error":
      return `${head}有新的检查点提交，但一直报同一个错，不算进展。${tally(c.stall.count)}`;
    case "no_progress":
      return `${head}没有新提交，也没有新结论。${tally(c.stall.count)}`;
    case "frozen":
      return `${head}名下的 Agent 都在等你、等额度或等名额，这次不计数。${tally(c.stall.count)}`;
    case "pending":
      return `${head}有一轮刚结束，结果还没出来，这次不计数。${tally(c.stall.count)}`;
    case "settled":
      return `${head}没有实质进展。已经提醒并上报过，有了实质进展之前不再提醒。`;
  }
}

/** 停滞提醒（5.3 触发后）：专业 Dot 收到 stall_detected，你收到 work_order_stalled（同一张单只留一条），第二次时总 Dot 下的单再上报总 Dot。 */
function raiseStall(d: Draft, dot: Dot, c: StallCheck): void {
  const threshold = d.settings().patrol.stallPatrols;
  const wo = c.wo;
  const level = c.triggeredLevel!;
  const issuer = wo.origin === "dot" && wo.issuerDotId ? d.get("dots", wo.issuerDotId) : null;
  const title = short(wo.title, 120);
  const lines = [
    `任务单「${title}」（${wo.id}）连续 ${threshold} 次巡检没有实质进展：没有新的检查点提交、没有 done 或 partial 的汇报、没有合并成功（只改计划不算进展）。`,
  ];
  if (c.outcome === "same_error") lines.push("这期间一直在报同一个错：有提交，但问题没有解决。");
  if (level >= 2) lines.push(`这是第二次提醒：上次提醒之后又连续 ${threshold} 次没有进展。${issuer ? "已经上报给下单的总 Dot。" : ""}之后不再提醒，有了实质进展才重新计数。`);
  lines.push(
    "请二选一：",
    "1. 用 plan_update 重新规划：换个思路、把这一步拆小，或者换一个 Agent。",
    `2. 上报：用 work_order_update 转 input_required，写清要对方拍板什么（${wo.origin === "dot" ? "这张单是总 Dot 下发的，会转给总 Dot" : "这张单是用户交代的，会转给用户"}）；或者用 dot_send 求助。`,
    "平台不会自动取消任务单，也不会停掉 Agent。",
  );
  deliver(d, { dotId: dot.id, kind: "stall_detected", source: "platform", text: lines.join("\n"), attrs: { work_order: wo.id, patrols: String(threshold) } });

  // 给你的通知：同一张单只留一条，再触发时改写正文、重新标为未读（5.3）。
  const nTitle = `任务单停滞：${title}`;
  const nBody =
    `${dot.name} 办理的任务单「${title}」连续 ${threshold} 次巡检没有实质进展，已提醒它重新规划或上报。` +
    (level >= 2 ? `这是第二次：上次提醒之后又连续 ${threshold} 次没有进展${issuer ? "，已上报总 Dot" : ""}。` : "");
  const existing = d.find("notifications", { workOrderId: wo.id, kind: "work_order_stalled" }, { orderBy: "createdAt", desc: true })[0];
  if (existing) d.put("notifications", { ...existing, title: nTitle, body: nBody, status: "unread", readAt: null });
  else notify(d, "work_order_stalled", nTitle, nBody, { dotId: dot.id, workOrderId: wo.id });

  // 重新规划之后又停滞：总 Dot 下的单再上报总 Dot，由它决定取消、改派还是补充信息。你交代的单只通知你（5.3）。
  if (level >= 2 && issuer) {
    deliver(d, {
      dotId: issuer.id,
      kind: "stall_detected",
      source: "platform",
      text: [
        `你下发给「${short(dot.name, 120)}」（${dot.id}）的任务单「${title}」（${wo.id}）停滞了：提醒它重新规划之后，又连续 ${threshold} 次巡检没有实质进展。`,
        "可以用 work_order_cancel 取消；开一张新单、引用这张原单，改派给别的专业 Dot；或者用 dot_send 给它补充信息。",
      ].join("\n"),
      attrs: { work_order: wo.id, dot: dot.id },
    });
  }
}

// ---------- 巡检摘要（5.2） ----------

const FINISHING_STEP: Record<number, string> = {
  1: "等命令结束",
  2: "检查点提交",
  3: "看汇报",
  4: "项目检查",
  5: "投递结果",
  6: "结束收尾",
};

interface AgentLines {
  full: string;
  compact: string;
}

function agentLines(a: Agent, activity: Readonly<Record<string, string>>,
  turn: AgentTurn | undefined, held: { count: number; folded: number }, now: number, includeFull: boolean): AgentLines {
  // "未挂任务单"只给交接过来、还没登记进任务单的（状态板里单列的那些，board.ts 的 isUntrackedAgent），写法和 agent_list、
  // dot_status 一样；Dot 自己没挂单就派的、M1 留下的写中性的"没有任务单"（和 dot_status 一样，server/src/dot/read-tools.ts）。
  // The command already loaded every current turn. Reuse it for the M1
  // runningSince fallback instead of decoding the same row a second time.
  const ran = durationText(now - ms(a.runningSince || (turn?.startedAt ?? a.updatedAt)));
  const total = turn?.toolCalls ?? 0;
  const since = a.patrolMark && turn && a.patrolMark.turnId === turn.id ? total - a.patrolMark.toolCalls : total;
  const compact = `- ${a.id}「${short(a.title, 30)}」[${a.status}]：运行 ${ran}，工具 ${Math.max(0, since)} 次，中间消息 ${held.count} 条`;
  if (!includeFull) return { full: "", compact };
  const wo = a.workOrderId ? ` 任务单 ${a.workOrderId}` : isUntrackedAgent(a) ? " 交接过来、未挂任务单" : " 没有任务单";
  const head = `${a.id}「${short(a.title)}」[${a.status}]${wo}`;
  const folded = held.folded;
  const parts: string[] = [];
  if (a.status === "finishing" && a.finishing) {
    const step = a.finishing.step;
    parts.push(`收尾第 ${step} 步（${FINISHING_STEP[step] ?? "?"}），已 ${durationText(now - ms(a.finishing.startedAt))}`);
  } else {
    parts.push(`这次连续运行 ${ran}（不含等审批的时间）`);
    parts.push(`自上次巡检调用工具 ${Math.max(0, since)} 次（这一轮共 ${total} 次）`);
  }
  if (held.count > 0) parts.push(`新的中间消息 ${held.count} 条，随本批送达${folded > 0 ? `（更早的 ${folded} 条已折叠）` : ""}`);
  const last = activity[a.id];
  if (last && !Number.isNaN(ms(last))) {
    const ago = durationText(now - ms(last));
    parts.push(ago.startsWith("不到") ? `最后一次动静在${ago}前` : `最后一次动静在 ${ago}前`);
  }
  return {
    full: `- ${head}：${parts.join("；")}。`,
    compact,
  };
}

/** Keep only the visible prefix, but retain the exact length used by clip's
 * existing truncation suffix. A large patrol does not retain two complete
 * summaries that will both be discarded after 4,000 characters. */
class PatrolText {
  private prefix = "";
  private length = 0;
  private lines = 0;

  get overflow(): boolean { return this.length > PATROL_SUMMARY_MAX_CHARS; }

  line(text: string): void {
    if (this.lines++ > 0) this.append("\n");
    this.append(text);
  }

  private append(text: string): void {
    const remaining = PATROL_SUMMARY_MAX_CHARS - this.prefix.length;
    if (remaining > 0) this.prefix += text.slice(0, remaining);
    this.length += text.length;
  }

  text(): string {
    // Same suffix as clip(), including the original untruncated length.
    return this.overflow ? `${this.prefix}\n…（已截断，共 ${this.length} 字）` : this.prefix;
  }
}

function waitingLine(d: Draft, a: Agent): string {
  const reqs = d
    .find("requests", { agentId: a.id, status: "pending" }, { orderBy: "createdAt" })
    .filter((r) => r.isBlocking);
  const r = reqs[0];
  const what = r ? (r.kind === "agent_approval" ? "等审批" : "等回答") : "在等";
  const since = r?.createdAt ?? a.updatedAt;
  return `${a.id}「${short(a.title)}」${what} ${durationText(ms(d.now) - ms(since))}`;
}

/**
 * 模型巡检（5.2、5.3）：先按任务单做停滞检测，再推进 patrol（seq 加一，lastAt 记成现在），
 * 记下每个运行中 Agent 的 patrolMark，最后投巡检摘要（kind=patrol）和停滞提醒。调用方已经核对过条件。
 */
export function runModelPatrol(d: Draft, dot: Dot, agents: readonly Agent[], activity: Readonly<Record<string, string>>): void {
  const seq = dot.patrol?.seq ?? 0;
  const threshold = d.settings().patrol.stallPatrols;
  const checks: StallCheck[] = [];
  const activeOrders = d.find("workOrders", { dotId: dot.id, status: "working" }, { orderBy: "createdAt" }).filter(w => !w.managed);
  // Group one page at a time. Keep all statuses and cross-Dot assignments,
  // with the same createdAt / primary key order within each work order.
  for (let i = 0; i < activeOrders.length; i += 128) {
    const page = activeOrders.slice(i, i + 128);
    const assigned = new Map(page.map(w => [w.id, [] as Agent[]]));
    for (const a of d.find("agents", { workOrderId: page.map(w => w.id) }, { orderBy: "createdAt" })) {
      if (a.workOrderId != null) assigned.get(a.workOrderId)?.push(a);
    }
    const samples = page.flatMap(wo => {
      const sample = sampleWorkOrder(d, wo, assigned.get(wo.id)!);
      return sample ? [sample] : [];
    });
    const mergeIds = samples.flatMap(sample => "outcome" in sample ? [] : [sample.wo.id]);
    const merged = new Map(mergeIds.map(id => [id, [] as string[]]));
    if (mergeIds.length) {
      for (const merge of d.find("merges", { workOrderId: mergeIds, status: "merged" })) {
        if (merge.workOrderId !== null) merged.get(merge.workOrderId)?.push(merge.updatedAt);
      }
    }
    // Sample and evaluate in the original work-order order. Only merge-history
    // reads are combined; each order keeps its own strict timestamp boundary.
    for (const sample of samples) {
      const c = "outcome" in sample ? sample : checkWorkOrder(d, sample, dot.patrol?.lastAt ?? null, merged.get(sample.wo.id)!);
      const wo = c.stall !== c.wo.stall ? d.put("workOrders", { ...c.wo, stall: c.stall }) : c.wo;
      checks.push({ ...c, wo });
    }
  }

  agents = agents.filter(a => !managedRecord(d, a));
  // A large patrol used to query the same Dot's held deliveries per agent
  // and decode every turn again when recording its marker. Keep both reads
  // local to this command so concurrent arrivals are handled next time.
  const held = new Map<string, { count: number; folded: number }>();
  for (const item of d.find("deliveries", { dotId: dot.id, kind: "interim", status: "held" })) {
    if (!item.agentId) continue;
    const group = held.get(item.agentId) ?? { count: 0, folded: 0 };
    group.count++;
    group.folded += Number(item.attrs.folded_before ?? 0);
    held.set(item.agentId, group);
  }
  const turns = new Map<string, AgentTurn>();
  for (let from = 0; from < agents.length; from += 128) {
    const ids = agents.slice(from, from + 128).flatMap(a => a.currentTurnId ? [a.currentTurnId] : []);
    if (ids.length) for (const t of d.find("agentTurns", { id: ids })) turns.set(t.id, t);
  }
  const waiting = d.find("agents", { dotId: dot.id, status: "waiting" }, { orderBy: "createdAt" }).filter(a => !managedRecord(d, a));
  const lastAt = dot.patrol?.lastAt ?? null;
  const header = `模型巡检（第 ${seq + 1} 次${lastAt ? `，距上次 ${durationText(ms(d.now) - ms(lastAt))}` : ""}）。手下运行中的 Agent：`;
  const full = new PatrolText(), compact = new PatrolText();
  full.line(header); compact.line(header);
  const now = ms(d.now);
  for (const a of agents) {
    const lines = agentLines(a, activity, a.currentTurnId ? turns.get(a.currentTurnId) : undefined,
      held.get(a.id) ?? { count: 0, folded: 0 }, now, !full.overflow);
    if (!full.overflow) full.line(lines.full);
    compact.line(lines.compact);
  }
  const tail = (line: string) => {
    if (!full.overflow) full.line(line);
    compact.line(line);
  };
  if (waiting.length) tail(`在等你的（不算运行中）：${waiting.map(a => waitingLine(d, a)).join("；")}。`);
  if (checks.length) {
    tail("任务单进展（停滞检测，只改计划不算进展）：");
    for (const c of checks) tail(stallLine(c, threshold));
  }
  tail("没有问题就直接结束这一轮。发现有 Agent 在兜圈子，可以用 agent_send 纠正、agent_stop 停掉，或者用 plan_update 改计划。");
  const text = full.overflow ? compact.text() : full.text();

  d.put("dots", { ...dot, patrol: { seq: seq + 1, lastAt: d.now } });
  // "自上次巡检以来"的起点（5.2）：不走 setAgent，免得 updatedAt 变了把"多久没有动静"的看门狗推后。
  for (const a of agents) {
    const turn = a.currentTurnId ? turns.get(a.currentTurnId) : undefined;
    if (turn ? a.patrolMark?.turnId === turn.id && a.patrolMark.toolCalls === turn.toolCalls : !a.patrolMark) continue;
    d.put("agents", { ...a, patrolMark: turn ? { turnId: turn.id, toolCalls: turn.toolCalls } : null });
  }
  deliver(d, { dotId: dot.id, kind: "patrol", source: "platform", text, attrs: { patrol: String(seq) } });
  for (const c of checks) if (c.triggeredLevel !== null) raiseStall(d, dot, c);
}

// ---------- 同一步派了太多 Agent（5.4） ----------

function stepLabel(wo: WorkOrder, stepId: string): string {
  const i = wo.plan.findIndex((s) => s.id === stepId);
  return i < 0 ? stepId : `第 ${i + 1} 步「${short(wo.plan[i]!.title)}」（${stepId}）`;
}

const STEP_ADVICE = "同一步反复派 Agent，往往说明思路要换：先用 agent_read 看看前面的为什么没做成，再考虑用 plan_update 把这一步拆小、换个做法。";

/**
 * 同一步派了太多 Agent（m2-spec 5.4）：计划的某一步负责的 Agent 到了 settings.rules.stepAgentsWarn 个时，
 * 返回一句提醒，写进这次 agent_spawn 或 plan_update 的工具结果；不用提醒时返回 null。
 * - plan.update（逐步问）：这一步负责的 Agent 到了上限，而且这次更新给它加了 Agent，才提醒；只改别的字段不重复提醒。
 * - agent.spawn（stepId 为 null，派活没有步骤参数）：计划里正好一步在进行中、新 Agent 算上它就到了上限时提醒，
 *   说法是"如果也是做这一步的"。几步同时进行时认不出是哪一步，不提醒。
 */
export function stepAgentWarning(d: Draft, wo: WorkOrder, stepId: string | null): string | null {
  const limit = d.settings().rules.stepAgentsWarn;
  if (stepId === null) {
    const active = wo.plan.filter((s) => s.status === "in_progress");
    if (active.length !== 1) return null;
    const st = active[0]!;
    const have = new Set(st.agentIds).size;
    if (have + 1 < limit) return null;
    return `提醒：计划的${stepLabel(wo, st.id)}正在进行，已经有 ${have} 个 Agent 负责；这个新 Agent 如果也是做这一步的，就是第 ${have + 1} 个了。${STEP_ADVICE}`;
  }
  const st = wo.plan.find((s) => s.id === stepId);
  if (!st) return null;
  const have = new Set(st.agentIds).size;
  if (have < limit) return null;
  const before = d.base.get("workOrders", wo.id)?.plan.find((s) => s.id === stepId);
  if (before && new Set(before.agentIds).size >= have) return null;
  return `提醒：计划的${stepLabel(wo, st.id)}已经有 ${have} 个 Agent 负责了。${STEP_ADVICE}`;
}

// ---------- 按事件算的规则检查（5.4） ----------

export type AgentRule = "repeated_error" | "command_loop" | "turn_failures";

/**
 * 规则检查触发（5.4）：投给 Agent 的 Dot（kind=watchdog，attrs rule），Agent 写的内容（命令行、错误原文）另起一项 source=agent
 * （第 12 节第 32 题）；没有 Dot 的 Agent 改成给你的通知 agent_update。照 M1 记一条 watchdog.fired 留痕。
 */
function alertAgentRule(d: Draft, a: Agent, rule: AgentRule, text: string, detail: string | null): void {
  d.emit({ type: "watchdog.fired", payload: { rule, objectId: a.id, version: a.version, repeat: null } });
  if (!a.dotId) {
    noteAgentUpdate(d, a, "watchdog", detail ? `${text}\n${detail}` : text);
    return;
  }
  deliver(d, { dotId: a.dotId, kind: "watchdog", source: "platform", text, attrs: agentAttrs(a, { rule }), agentId: a.id });
  if (detail) deliver(d, { dotId: a.dotId, kind: "watchdog", source: "agent", text: detail, attrs: agentAttrs(a, { rule }), agentId: a.id });
}

/** 一个错误怎么说：签名、提醒正文、Agent 写的原文（没有就 null）。 */
export interface ErrorOccurrence {
  signature: string;
  /** 提醒正文里的说法，比如"同一个错误"或"项目检查「test」以同样的方式失败（退出码 1）"。 */
  what: string;
  /** 原文（错误消息），另起一项 source=agent。 */
  detail: string | null;
}

/** 错误条目、失败的轮次（5.4）：签名用同一个种类，Codex 先发的错误通知和随后的"这一轮失败"能认成同一个。 */
export function errorOccurrence(message: string): ErrorOccurrence {
  return { signature: errorSignature("error", message), what: "同一个错误", detail: `最近一次的错误：\n${clip(message.trim(), 1000)}` };
}

/** 项目检查失败（5.4）：`check:<命令名>:<退出码>`，取第一条没通过的命令。 */
export function checkFailureSignature(results: readonly { name: string; status: string; exitCode: number | null }[]): string {
  const f = results.find((r) => r.status !== "passed" && r.status !== "skipped");
  return f ? checkSignature(f.name, f.exitCode, f.status) : checkSignature("项目检查", null, "failed");
}

export function checkOccurrence(results: readonly { name: string; status: string; exitCode: number | null }[]): ErrorOccurrence {
  const f = results.find((r) => r.status !== "passed" && r.status !== "skipped");
  const how = f ? (f.exitCode !== null ? `退出码 ${f.exitCode}` : f.status) : "failed";
  return { signature: checkFailureSignature(results), what: `项目检查「${short(f?.name ?? "项目检查", 60)}」以同样的方式失败（${how}）`, detail: null };
}

/** 同一个错误又出现了一次（5.4）：签名相同就加一，不同就重新计；到了 repeatedErrorCount 提醒一次。 */
export function noteAgentError(d: Draft, agentId: string, occ: ErrorOccurrence): void {
  const a = d.get("agents", agentId);
  if (!a) return;
  const prev = a.errorStreak;
  const next = prev && prev.signature === occ.signature ? { ...prev, count: prev.count + 1 } : { signature: occ.signature, count: 1, warned: false };
  const fire = !next.warned && next.count >= d.settings().rules.repeatedErrorCount;
  if (fire) next.warned = true;
  const cur = d.put("agents", { ...a, errorStreak: next });
  if (fire) {
    alertAgentRule(
      d,
      cur,
      "repeated_error",
      `Agent「${short(a.title, 120)}」${occ.what}已经连续出现 ${next.count} 次，可能在兜圈子。可以用 agent_read 看看它在做什么，用 agent_send 给它换个思路，或者用 agent_stop 停掉。`,
      occ.detail,
    );
  }
}

/**
 * 交回 done 或 partial 的汇报时清空 errorStreak（5.4）。汇报要等这一轮的收尾走到项目检查之后才算数：
 * 检查没过的不清空（失败另算一次错误），这样"说做完了、检查却一直以同样方式失败"也能被发现。
 * 只看 Agent 当前这一轮：开了新一轮之后，旧轮次的汇报不再管。
 */
export function settleReportStreak(d: Draft, agentId: string): void {
  const a = d.get("agents", agentId);
  if (!a || !a.errorStreak || !a.currentTurnId) return;
  const t = d.get("agentTurns", a.currentTurnId);
  if (!t || t.status === "running") return;
  if (!t.report || (t.report.status !== "done" && t.report.status !== "partial")) return;
  if (a.status === "finishing" && a.finishing?.turnId === t.id && a.finishing.step < 4) return;
  const cr = t.checkRunId ? d.get("checkRuns", t.checkRunId) : null;
  if (cr && cr.status !== "passed" && cr.status !== "cancelled") return;
  d.put("agents", { ...a, errorStreak: null });
}

/**
 * 一轮结束（ingest 的 turn.terminal，5.4）：这一轮的错误条目和失败原因按签名去重后逐个记进 errorStreak；
 * 连续失败的轮次加一，正常结束清零，到了 failedTurnsCount 提醒一次。因为额度受限而失败的轮次两样都不算（D-96）。
 */
export function noteTurnOutcome(d: Draft, agentId: string, turn: AgentTurn): void {
  if (limitedTurn(turn)) return;
  const seen = new Set<string>();
  const occs: ErrorOccurrence[] = [];
  for (const it of d.find("items", { agentId, turnId: turn.id, type: "error" }, { orderBy: "ordinal" })) {
    if (!it.text) continue;
    const o = errorOccurrence(it.text);
    if (!seen.has(o.signature)) {
      seen.add(o.signature);
      occs.push(o);
    }
  }
  if (turn.status === "failed" && turn.failure) {
    const o = errorOccurrence(turn.failure.message);
    if (!seen.has(o.signature)) occs.push(o);
  }
  for (const o of occs) noteAgentError(d, agentId, o);

  const a = d.get("agents", agentId);
  if (!a) return;
  if (turn.status === "completed") {
    if (a.failedTurnStreak !== 0) d.put("agents", { ...a, failedTurnStreak: 0 });
    return;
  }
  if (turn.status !== "failed") return;
  const n = a.failedTurnStreak + 1;
  const cur = d.put("agents", { ...a, failedTurnStreak: n });
  // 每一串只提醒一次：正好到阈值时提醒，之后的不再提醒，有一轮正常结束清零后重新计。
  if (n === d.settings().rules.failedTurnsCount) {
    alertAgentRule(
      d,
      cur,
      "turn_failures",
      `Agent「${short(a.title, 120)}」已经连续 ${n} 轮失败了。可以用 agent_read 看看每一轮失败的原因，必要时换个做法，或者用 agent_stop 停掉。`,
      null,
    );
  }
}

/**
 * 新条目第一次出现（ingest 的 item.updated，5.2、5.4）：command、file_change、tool_call 各算一次工具调用；
 * 同一条命令（命令行加目录）连续跑的次数记在这一轮上，中间有 file_change 或别的命令就重新计，到了 commandLoopCount 提醒一次。
 * OpenDots 自己的报告服务（tool.server 是这个 Agent 的 reportServerName）不算工具调用，也不打断计数。
 */
export function noteNewItem(d: Draft, a: Agent, item: Item): void {
  if (item.type !== "command" && item.type !== "file_change" && item.type !== "tool_call") return;
  // 平台自己的汇报服务：名字是这个 Agent 注入时用的（M5 之前开始的会话是 opendots，新会话是 opendots_agent，m5-spec 5.10）。
  if (item.type === "tool_call" && item.tool?.server === a.reportServerName) return;
  if (!item.turnId) return;
  const t = d.get("agentTurns", item.turnId);
  if (!t) return;
  const next: AgentTurn = { ...t, toolCalls: t.toolCalls + 1 };
  let fire = false;
  if (item.type === "file_change") next.repeat = null;
  if (item.type === "command" && item.command) {
    const hash = commandHash(item.command, item.cwd);
    const r = t.repeat && t.repeat.hash === hash ? { ...t.repeat, count: t.repeat.count + 1 } : { hash, count: 1, warned: false };
    fire = !r.warned && r.count >= d.settings().rules.commandLoopCount;
    if (fire) r.warned = true;
    next.repeat = r;
  }
  d.put("agentTurns", next);
  if (fire) {
    const cur = d.get("agents", a.id) ?? a;
    alertAgentRule(
      d,
      cur,
      "command_loop",
      `Agent「${short(a.title, 120)}」在这一轮里把同一条命令连续跑了 ${next.repeat!.count} 次，中间没有改文件，可能在兜圈子。可以用 agent_read 看看它在做什么，用 agent_send 纠正，或者用 agent_stop 停掉。`,
      `命令：${clip(item.command!.trim(), 500)}${item.cwd ? `\n目录：${clip(item.cwd, 300)}` : ""}`,
    );
  }
}
