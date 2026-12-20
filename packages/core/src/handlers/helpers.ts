// SPDX-License-Identifier: GPL-3.0-or-later
import { managedBinding } from "../managed-context.ts";
import { managedRecord } from "../visibility.ts";
// 各个处理函数共用的小工具：取实体、改 Agent、投递、通知、名额和写锁。
import {
  AGENT_HOLDS_SLOT,
  AGENT_HOLDS_WRITE_LOCK,
  AGENT_RESUMABLE_IDLE,
  CODEX_RUNTIME_ID,
  CommandRejected,
  accountIdFor,
  dotToolCommandSessionId,
  type Agent,
  type AgentStatus,
  type CheckResult,
  type CheckRun,
  type Command,
  type Delivery,
  type DeliveryKind,
  type DeliverySource,
  type Dot,
  type EffectRecord,
  type DotRole,
  type ManagedProcess,
  type NotificationKind,
  type Request,
  type WorkOrder,
} from "@opendots/contracts";
import type { Draft } from "../draft.ts";
import type { Collection, Entities } from "../state.ts";
import { runtimeOf } from "./runtime-records.ts";

export function reject(code: CommandRejected["code"], message: string, details?: unknown): never {
  throw new CommandRejected(code, message, details);
}

/** 里程碑 5 骨架的占位（m5-spec 第 14 节）：各块实现之前调到就抛错，错误信息写明归哪一块、哪个文件。 */
export function notImplemented(what: string): never {
  throw new Error(`not implemented in skeleton: ${what}`);
}

export function must<C extends Collection>(d: Draft, c: C, id: string, what: string = c): Entities[C] {
  const e = d.get(c, id);
  if (!e) reject("not_found", `${what} ${id} 不存在`);
  // 命令不能再操作归档的 Dot。原始读取仍保留它，历史查询和平台总花费都需要。
  if (c === "dots" && (e as Dot).archivedAt) reject("invalid_state", `Dot ${id} 已归档`);
  return e;
}

/**
 * 账号（m4-spec 2.4）：一个条目一个账号，编号由 accountIdFor(条目编号) 算；Codex 条目的仍是 acc:codex:default。
 * 按 Agent 所在的条目取，没有就建：额度受限、用量快照都记在这个账号上，只挡同一个条目的 Agent。
 */
export function ensureAccount(d: Draft, a: Pick<Agent, "runtimeId" | "driver">): Entities["accounts"] {
  const id = accountIdFor(a.runtimeId);
  const acc = d.get("accounts", id);
  if (acc) return acc;
  const rt = runtimeOf(d, a.runtimeId);
  return d.put("accounts", {
    id,
    driver: rt?.kind ?? a.driver,
    label: a.runtimeId === CODEX_RUNTIME_ID ? "本机 Codex" : (rt?.name ?? a.runtimeId),
    limitedUntil: null,
    lastSnapshot: null,
    updatedAt: d.now,
    runtimeId: a.runtimeId,
  });
}

export function accountLimited(d: Draft, accountId: string): boolean {
  const a = d.get("accounts", accountId);
  return !!a?.limitedUntil && a.limitedUntil > d.now;
}

const RESTING: readonly AgentStatus[] = ["idle", "completed", "limited"];

/**
 * 算"在跑"的状态（m2-spec 2.2、5.2）：runningSince 从别的状态进入这三个时记下，在它们之间转换不变。
 * 不用 AGENT_HOLDS_SLOT：那个集合含 waiting、stopping，等你审批的时间会被算成"在跑"。
 */
export const AGENT_RUNNING: readonly AgentStatus[] = ["starting", "running", "finishing"];

/** 按状态变化算 runningSince（m2-spec 2.2）。 */
export function nextRunningSince(prev: Pick<Agent, "status" | "runningSince">, status: AgentStatus, now: string): string | null {
  if (!AGENT_RUNNING.includes(status)) return null;
  if (AGENT_RUNNING.includes(prev.status)) return prev.runningSince;
  return now;
}

/**
 * 改 Agent：状态变了版本号加一（看门狗用，5.2）；进入 idle/completed/limited 且进程在时记下空闲开始的时间。
 * 维护 runningSince（m2-spec 2.2）。到了可以归档的状态、带着"待归档"的，顺带归档（2.3）。
 */
export function setAgent(d: Draft, agentId: string, patch: Partial<Agent>): Agent {
  const cur = must(d, "agents", agentId);
  const next: Agent = { ...cur, ...patch, updatedAt: d.now };
  if (next.status !== cur.status) {
    next.version = cur.version + 1;
    if (next.status !== "queued") next.queuedReason = null;
    next.runningSince = nextRunningSince(cur, next.status, d.now);
  }
  const resting = RESTING.includes(next.status) && next.sessionLoaded;
  if (resting && (!next.idleSince || !RESTING.includes(cur.status) || !cur.sessionLoaded)) next.idleSince = d.now;
  if (!resting) next.idleSince = null;
  d.put("agents", next);
  if (next.archivePending && ARCHIVABLE.includes(next.status)) return archiveNow(d, next);
  return next;
}

const ARCHIVABLE: readonly AgentStatus[] = ["idle", "completed", "interrupted", "failed", "stopped"];

function archiveNow(d: Draft, a: Agent): Agent {
  // 没有会话、没有进程时也发：结束进程那一步什么都不用做，但平台要借这一步删掉它的私有临时目录（D-170）。
  d.effect({ type: "process.terminate", payload: { processId: null, ownerKind: "agent", ownerId: a.id, reason: "archive" } });
  const next: Agent = {
    ...a,
    status: "archived",
    archivePending: false,
    version: a.version + 1,
    idleSince: null,
    runningSince: null,
    updatedAt: d.now,
  };
  return d.put("agents", next);
}

export function hasLiveProcesses(d: Draft, agentId: string): boolean {
  return d.find("processes", { agentId, status: "running" }).length > 0;
}

/** 占并发名额的 Agent 数（2.3）：停止超时的不再占。 */
export function slotsInUse(d: Draft): number {
  return d.find("agents", { status: [...AGENT_HOLDS_SLOT] }).filter((a) => !(a.status === "stopping" && a.stopping?.timedOut)).length;
}

export function freeSlots(d: Draft): number {
  const limit = d.settings().maxConcurrentAgents;
  d.scheduling.maxConcurrentAgents = limit;
  return limit - slotsInUse(d);
}

/** 这个 Agent 能不能拿到工作区的写锁（6.1）。只读预设不受限；allowSharedWrite 的放开单写者规则。 */
export function writeLockFree(d: Draft, agent: Agent): boolean {
  if (agent.executionKind === "host" || agent.preset === "read_only" || agent.allowSharedWrite) return true;
  if (!agent.workspaceId) return true;
  const byStatus = d
    .find("agents", { workspaceId: agent.workspaceId, status: [...AGENT_HOLDS_WRITE_LOCK] })
    .some((o) => o.id !== agent.id && o.preset !== "read_only");
  return !byStatus && workspaceLockProcesses(d, agent.workspaceId, agent.id).length === 0 && workspaceDeferredWrites(d, agent.workspaceId, agent.id).length === 0;
}

/**
 * 别的 Agent 还没做完的检查点提交、项目检查（排着的、正在跑的）：它们也写这个工作区，照样占写锁。
 * 断线时停下的 Agent，它的检查点、检查要等重新连上、清理确认以后才跑，那时进程记录已经结束、写锁按状态和进程算已经放了，
 * 新写入者会和它们同时动同一个工作区（N1 复核 LIFE-5）。本机意外退出后排的检查点同理。自己的不算（同一个队列，按顺序做）。
 */
export function workspaceDeferredWrites(d: Draft, workspaceId: string, except: string | null): EffectRecord[] {
  return d.effects({ status: ["pending", "running"], type: ["checkpoint.commit", "check_run.execute"] }).filter((rec) => {
    const b = rec.body;
    if (b.type === "checkpoint.commit") return b.payload.workspaceId === workspaceId && b.payload.agentId !== except;
    if (b.type === "check_run.execute") return b.payload.kind === "check" && b.payload.workspaceId === workspaceId && b.payload.agentId !== null && b.payload.agentId !== except;
    return false;
  });
}

/** 工作区的写锁是不是空着（合并时检查签出目标分支的工作区，6.6）。 */
export function workspaceWriteLockHeld(d: Draft, workspaceId: string): boolean {
  if (d.find("workflows", { workspaceId }).some((w) => { const op = w.operations.find((o) => o.id === w.activeOperationId); return op && !(op.status === "reserved" && op.agentId === null) && !["cancelled", "completed", "failed", "awaiting_approval"].includes(w.state); })) return true;
  if (d.find("agents", { workspaceId, status: [...AGENT_HOLDS_WRITE_LOCK] }).some((o) => o.preset !== "read_only")) return true;
  return workspaceLockProcesses(d, workspaceId, null).length > 0;
}

/**
 * 进程记录占写锁（m7-spec 4.6 第 4 条，D-345）：工作区里还有 running 的进程记录，写锁就算被占着，本机也一样
 * （本机重启后没确认清掉的进程记录本来就该挡住新写入者，reconcile.ts）。断线时远端的进程记录照旧 running，所以写锁不放。
 * 例外：只读 Agent 的进程（照 Agent 状态那条规则，它不占写锁）；except 自己的进程；会话还加载着的 Agent 的进程
 * ——那是平台管着的活会话（空闲时 app-server 还在，D-150 第 3 点），写锁照它的状态算；断线、重启以后 sessionLoaded 置成 false，
 * 它的进程就是"没确认清掉的"，照这条占着。
 * 进程归哪个工作区：Agent 的进程看 Agent，检查的看检查记录，工作区初始化的就是那个工作区。
 */
export function workspaceLockProcesses(d: Draft, workspaceId: string, except: string | null): ManagedProcess[] {
  return d.find("processes", { status: "running" }).filter((proc) => {
    if (except && proc.agentId === except) return false;
    const a = proc.agentId ? d.get("agents", proc.agentId) : null;
    if (proc.ownerKind === "agent") {
      if (!a) return false;
      return a.workspaceId === workspaceId && a.executionKind !== "host" && a.preset !== "read_only" && !a.sessionLoaded;
    }
    if (proc.ownerKind === "check_run") return d.get("checkRuns", proc.ownerId)?.workspaceId === workspaceId;
    if (proc.ownerKind === "workspace") return proc.ownerId === workspaceId;
    return false;
  });
}

export function isResumableIdle(s: AgentStatus): boolean {
  return AGENT_RESUMABLE_IDLE.includes(s);
}

// ---------- 投递和通知 ----------

export interface DeliverInput {
  dotId: string;
  kind: DeliveryKind;
  source: DeliverySource;
  text: string;
  attrs?: Record<string, string>;
  agentId?: string | null;
  held?: boolean;
  managed?: import("@opendots/contracts").ManagedBinding;
}

export function deliver(d: Draft, x: DeliverInput): Delivery {
  // 没有 Dot 的 Agent（m2-spec 6.2）要在调用点分流；漏掉的话 deliveries.dot_id NOT NULL 会让整条命令的事务失败。
  if (!x.dotId) throw new Error(`内部错误：${x.kind} 投递没有 dotId`);
  const archived = d.get("dots", x.dotId)?.archivedAt;
  const dl: Delivery = {
    id: d.newId("delivery"),
    dotId: x.dotId,
    sessionId: null,
    status: archived ? "dropped" : x.held ? "held" : "pending",
    kind: x.kind,
    source: x.source,
    ...(x.source === "user" ? { userInputSource: d.viaClient ? "client" as const : "user" as const } : {}),
    attrs: x.attrs ?? {},
    text: x.text,
    agentId: x.agentId ?? null,
    droppedReason: archived ? "Dot 已归档" : null,
    createdAt: d.now,
    deliveredAt: null,
  };
  // 受管单从不进入旧 pending/held 队列。晚到的旧执行结果仍在 Agent 账本，
  // 只有当前执行、原办理人和授权均匹配时才复制到该单会话。
  const agent = x.agentId ? d.get("agents", x.agentId) : null;
  const orderId = agent?.workOrderId ?? x.attrs?.work_order;
  const order = orderId ? d.get("workOrders", orderId) : null;
  if (x.managed || order?.managed || managedRecord(d, x)) {
    const dot = d.get("dots", x.dotId);
    const binding = x.managed ?? (dot && order?.managed && (!agent || order.managed.agentId === agent.id)
      ? managedBinding(d, dot, { workOrderId: order.id, revision: order.managed.revision }) : null);
    if (!binding || archived || (agent && order?.managed?.executionSessionId !== binding.sessionId)) {
      dl.status = "dropped";
      dl.text = "";
      dl.droppedReason = "受管会话已失效";
    } else {
      dl.managed = binding;
      dl.sessionId = binding.sessionId;
      dl.status = "delivered";
      dl.deliveredAt = d.now;
    }
    return d.put("deliveries", dl);
  }
  d.put("deliveries", dl);
  if (x.kind === "interim" && x.agentId) foldInterims(d, x.dotId, x.agentId);
  return dl;
}

/** 每个 Agent 只保留最近 3 条中间消息的全文，更早的标为 dropped（3.2）。 */
function foldInterims(d: Draft, dotId: string, agentId: string): void {
  const held = d.find("deliveries", { dotId, agentId, kind: "interim", status: "held" }, { orderBy: "createdAt" });
  if (held.length <= 3) return;
  const drop = held.slice(0, held.length - 3);
  let folded = 0;
  for (const x of drop) {
    folded += 1 + Number(x.attrs.folded_before ?? 0);
    d.put("deliveries", { ...x, status: "dropped", droppedReason: "已折叠" });
  }
  const oldest = held[held.length - 3]!;
  const prev = Number(oldest.attrs.folded_before ?? 0);
  d.put("deliveries", { ...oldest, attrs: { ...oldest.attrs, folded_before: String(prev + folded) } });
}

export function agentAttrs(a: Agent, extra?: Record<string, string>): Record<string, string> {
  return { agent: a.id, ...(a.workOrderId ? { work_order: a.workOrderId } : {}), ...extra };
}

export function deliverToAgentDot(d: Draft, a: Agent, kind: DeliveryKind, source: DeliverySource, text: string, extra?: Record<string, string>): void {
  if (!a.dotId) {
    noteAgentUpdate(d, a, kind, text);
    return;
  }
  deliver(d, { dotId: a.dotId, kind, source, text, attrs: agentAttrs(a, extra), agentId: a.id });
}

/** 没有 Dot 时并进汇报那条通知、不单独发的种类（m2-spec 6.2）。 */
const MERGED_INTO_REPORT: readonly DeliveryKind[] = ["check_result", "check_artifacts", "scope_violation"];
/** 没有 Dot 时直接丢掉的种类（m2-spec 6.2）：中间消息你在时间线上能看到；你自己的操作不用再告诉你。 */
const DROPPED_WITHOUT_DOT: readonly DeliveryKind[] = ["interim", "user_agent_action"];
/** 通知正文取原文的前多少字（m2-spec 6.2）。 */
const AGENT_UPDATE_BODY_CHARS = 500;

function agentUpdateTitle(a: Agent, kind: DeliveryKind): string {
  const name = `Agent「${oneLine(a.title, 120)}」`;
  switch (kind) {
    case "agent_report":
      return `${name}交回了汇报`;
    case "agent_no_report":
      return `${name}一轮结束，没有汇报`;
    case "agent_error":
      return `${name}出错了`;
    case "agent_limited":
      return `${name}额度受限`;
    case "agent_message_undelivered":
      return `${name}有消息没有送到`;
    case "agent_stopped":
      return `${name}已停止`;
    case "watchdog":
      return `${name}的看门狗提醒`;
    default:
      return `${name}有新情况`;
  }
}

/**
 * 没有 Dot 的 Agent（你直接建的，m2-spec 6.2）：原来投给 Dot 的，改成给你的通知 agent_update（带 agentId），或者丢掉。
 * 检查结果、检查产物、改动范围并进同一条命令里刚产生的那条汇报通知，不单独发。
 */
export function noteAgentUpdate(d: Draft, a: Agent, kind: DeliveryKind, text: string): void {
  if (DROPPED_WITHOUT_DOT.includes(kind)) return;
  const body = clip(text, AGENT_UPDATE_BODY_CHARS);
  if (MERGED_INTO_REPORT.includes(kind)) {
    const n = d
      .find("notifications", { agentId: a.id, kind: "agent_update" }, { orderBy: "createdAt", desc: true })
      .find((x) => d.isNewInDraft("notifications", x.id));
    if (n) d.put("notifications", { ...n, body: `${n.body}\n\n${body}` });
    return;
  }
  notify(d, "agent_update", agentUpdateTitle(a, kind), body, { agentId: a.id });
}

export function notify(
  d: Draft,
  kind: NotificationKind,
  title: string,
  body: string,
  refs: { dotId?: string | null; agentId?: string | null; workOrderId?: string | null; id?: string } = {},
): void {
  if (managedRecord(d, refs)) {
    title = "受管任务有更新";
    body = "请在本机打开对应的任务详情。";
  }
  d.put("notifications", {
    // id：要按编号认出同一件事时由调用方拼（`ntf:<确定性的部分>`，contracts 的 idSchema 认这种写法），比如 info_mcp_changed 的去重。
    id: refs.id ?? d.newId("notification"),
    kind,
    status: "unread",
    dotId: refs.dotId ?? null,
    agentId: refs.agentId ?? null,
    workOrderId: refs.workOrderId ?? null,
    title,
    body,
    createdAt: d.now,
    readAt: null,
  });
}

// ---------- 请求 ----------

export function newRequest(d: Draft, r: Partial<Request> & Pick<Request, "kind" | "title" | "body" | "responseCapability">): Request {
  return d.put("requests", {
    id: r.id ?? d.newId("request"),
    kind: r.kind,
    status: r.status ?? "pending",
    responseCapability: r.responseCapability,
    agentId: r.agentId ?? null,
    dotId: r.dotId ?? null,
    turnId: r.turnId ?? null,
    generation: r.generation ?? null,
    nativeMethod: r.nativeMethod ?? null,
    nativeParams: r.nativeParams ?? null,
    title: r.title,
    body: r.body,
    hasFullText: r.hasFullText ?? true,
    isBlocking: r.isBlocking ?? false,
    options: r.options ?? [],
    data: r.data ?? null,
    response: r.response ?? null,
    answeredBy: r.answeredBy ?? null,
    notResumableReason: r.notResumableReason ?? null,
    reminders: r.reminders ?? 0,
    createdAt: d.now,
    answeredAt: r.answeredAt ?? null,
    resolvedAt: r.resolvedAt ?? null,
  });
}

/**
 * Agent 那边已经不再等（轮次结束、进程退出、重启）：live 的审批过期；
 * 有完整问题文本的、或者已经回答过的提问改为"用新消息回答"，状态不变；其余提问过期（D-155）。
 */
export function releaseLiveRequests(d: Draft, agentId: string, reason: string, turnId?: string | null): void {
  for (const r of d.find("requests", { agentId, responseCapability: "live", status: ["pending", "answered"] })) {
    if (turnId && r.turnId && r.turnId !== turnId) continue;
    if (r.kind === "agent_question" && (r.hasFullText || r.status === "answered")) {
      // 已经回答、但回复没送到的提问（比如停止取消了 agent.respond）：和重启对账一样，下次开新一轮时附上（5.8 第 4 步）。
      d.put("requests", { ...r, responseCapability: "message" });
    } else {
      d.put("requests", { ...r, status: "expired", responseCapability: "not_resumable", notResumableReason: reason, resolvedAt: d.now });
    }
  }
}

// ---------- Dot 会话和调用方（m2-spec 3.2"平台怎么强制"） ----------

/**
 * 认准调用方：actor 不是 dot 时返回 null（你、运行时这些，照 M1 的规则）。
 * actor=dot 时命令编号必须是 `cmd:dot:<sessionId>:…`（D-163），否则 forbidden；用 sessionId 找到调用方 Dot。
 * 会话不是它的当前会话、或者它在换会话，照 M1 返回 conflict（3.8）。载荷里带 dotId 的必须等于调用方，否则 forbidden。
 */
export function callerDot(d: Draft, cmd: Command): Dot | null {
  if (cmd.actor !== "dot") return null;
  const sid = dotToolCommandSessionId(cmd.commandId);
  if (!sid) reject("forbidden", "Dot 的命令必须来自它的会话");
  const session = d.get("dotSessions", sid);
  if (!session) reject("forbidden", "找不到这个调用所属的会话");
  const dot = must(d, "dots", session.dotId, "Dot");
  if (dot.rotating) reject("conflict", "Dot 正在换会话，这个调用已作废");
  // compacting 时不拒绝（和 rotating 不同，m3-spec 7.14 第 3 条）：存记忆那一轮的记忆工具、
  // 手动压缩时正在跑完的那一轮的工具都要能提交；"只放行记忆工具"由 runtime 的 beforeToolCall 强制。
  if (sid !== dot.currentSessionId) reject("conflict", "这个调用属于已经结束的会话");
  const claimed = (cmd.body.payload as { dotId?: unknown }).dotId;
  if (typeof claimed === "string" && claimed !== dot.id) reject("forbidden", "命令里的 dotId 不是调用方自己");
  return dot;
}

/** 没有 role 的 Dot（M1 留下的）一律算专业 Dot。 */
export function roleOf(dot: Pick<Dot, "role">): DotRole {
  return dot.role ?? "specialist";
}

/**
 * 按身份核对（m2-spec 3.2）。传调用方（callerDot 的结果）；不是 Dot 发的命令，传命令作用的那个 Dot。
 * d 留着给以后按状态核对用。
 */
export function requireRole(_d: Draft, dot: Pick<Dot, "role">, role: DotRole): void {
  if (roleOf(dot) === role) return;
  if (role === "specialist") reject("forbidden", "总 Dot 不能这样做：它不派 Agent、不办任务单，只能只读查看");
  reject("forbidden", "只有总 Dot 能这样做");
}

/** Agent 或请求必须是调用方自己的（m2-spec 3.2）。不返回 conflict：模型看到"会话已结束"可能去重试。 */
export function requireOwnedBy(caller: Pick<Dot, "id">, ownerDotId: string | null, what: "Agent" | "请求" = "Agent"): void {
  if (ownerDotId !== caller.id) reject("forbidden", what === "Agent" ? "这个 Agent 不归你管" : `这个${what}不归你管`);
}

/** 先接受再干活（m2-spec 2.4）：总 Dot 下发、还在 submitted 的单，不能派活、申请工作区、合并、改计划、交回结果。 */
export function requireAccepted(_d: Draft, wo: Pick<WorkOrder, "status">): void {
  if (wo.status === "submitted") reject("invalid_state", "先用 work_order_update 接受任务单");
}

export function clip(text: string, max: number): string {
  return text.length <= max ? text : `${text.slice(0, max)}\n…（已截断，共 ${text.length} 字）`;
}

/** C0、DEL、C1 控制字符和 Unicode 的行分隔符、段分隔符。 */
function isControlCode(c: number): boolean {
  return c <= 0x1f || (c >= 0x7f && c <= 0x9f) || c === 0x2028 || c === 0x2029;
}

/** 有没有换行或别的控制字符（范围见 isControlCode）。Dot 的名字、Dot 写的标题都不许有。 */
export function hasControlChar(text: string): boolean {
  for (let i = 0; i < text.length; i++) if (isControlCode(text.charCodeAt(i))) return true;
  return false;
}

/**
 * 别人写的标题、名字放进平台拼的一行里（m2-spec 3.5"来源标注"）：换行、别的控制字符和空白连着的压成一个空格，
 * 超过 max 字截断加省略号。带换行的标题能在 source=user、platform 的条目里另起一段，冒充用户或平台写的话。
 * 新的标题和名字 core 已经拒绝换行（checkTitle、checkDotName），这里兜住以前存下的。
 */
export function oneLine(text: string, max: number): string {
  let s = "";
  for (const ch of text) s += isControlCode(ch.charCodeAt(0)) ? " " : ch;
  const t = s.replace(/\s+/g, " ").trim();
  return t.length <= max ? t : `${t.slice(0, max)}…`;
}

/**
 * Dot 写的标题（agent.spawn、work_order.open、work_order.create）：不能有换行和别的控制字符。
 * 标题会拼进平台写的条目（交接说明、你对 Agent 的操作、平台通知），带换行就能在 source=user 的条目里另起一段，
 * 冒充用户写的说明。写法照 checkDotName：先去掉首尾空白再核对，返回去掉首尾空白的标题。
 * 在去重之前核对：同样的标题不会因为命中了去重就通过、没命中就被拒绝。
 */
export function checkTitle(raw: string, what: "任务单" | "Agent"): string {
  const title = raw.trim();
  // 中英文之间空一格，照"Dot 的名字"的写法。
  if (hasControlChar(title)) reject("bad_request", `${what === "Agent" ? "Agent 的" : "任务单的"}标题不能有换行或控制字符`);
  return title;
}

export function lastLines(text: string, n: number): string {
  const lines = text.split("\n");
  return lines.length <= n ? text : lines.slice(-n).join("\n");
}

// ---------- 没有沙箱（m4-spec 第 10 节；服务器上按机器写，m7-spec 6.6、8.3） ----------

/** 本机没有沙箱的原因。 */
export const LOCAL_NO_SANDBOX_WHERE = "本机没有装 Codex";

/** 服务器上没有沙箱的原因："服务器 gpu1 上 Codex 的沙箱用不了"（m7-spec 6.6）。 */
export function remoteNoSandboxWhere(machineName: string): string {
  return `服务器 ${machineName} 上 Codex 的沙箱用不了`;
}

/** 这个项目的命令为什么没有沙箱：本机的写"本机没有装 Codex"，服务器上的写那台机器（记录不在时写编号）。 */
export function noSandboxWhere(d: Draft, projectId: string | null | undefined): string {
  const machineId = projectId ? (d.get("projects", projectId)?.machineId ?? null) : null;
  return machineId === null ? LOCAL_NO_SANDBOX_WHERE : remoteNoSandboxWhere(d.get("machines", machineId)?.name ?? machineId);
}

/** 工作区所在项目的说法（工作区不在时按本机）。 */
export function noSandboxWhereOfWorkspace(d: Draft, workspaceId: string | null | undefined): string {
  return noSandboxWhere(d, workspaceId ? d.get("workspaces", workspaceId)?.projectId : null);
}

/** 没有沙箱、命令没跑时，记在每条检查结果上的说明。也用它认出"因为没有沙箱没跑"的检查。 */
export function noSandboxTail(where: string = LOCAL_NO_SANDBOX_WHERE): string {
  return `跳过：没有沙箱（${where}），没有在沙箱外跑`;
}

/** 本机的那句（m4-spec 第 10 节，逐字不变）。 */
export const NO_SANDBOX_TAIL = noSandboxTail();

const REMOTE_NO_SANDBOX_TAIL = /^跳过：没有沙箱（服务器 [^\n]+ 上 Codex 的沙箱用不了），没有在沙箱外跑$/;

/** 是不是"因为没有沙箱没跑"的那句（本机的，或者某台服务器的）。 */
export function isNoSandboxTail(text: string): boolean {
  return text === NO_SANDBOX_TAIL || REMOTE_NO_SANDBOX_TAIL.test(text);
}

/** 没有沙箱时的检查结果：给了的每条都记为 skipped；一条都没给的，补一条叫 name 的。where 见 noSandboxWhere。 */
export function noSandboxResults(results: readonly CheckResult[], name: string, where: string = LOCAL_NO_SANDBOX_WHERE): CheckResult[] {
  const base: readonly CheckResult[] =
    results.length > 0 ? results : [{ commandConfigId: null, name, commandLine: "", status: "skipped", exitCode: null, durationMs: 0, outputTail: "", outputFile: null }];
  const tail = noSandboxTail(where);
  return base.map((r) => ({ ...r, status: "skipped", exitCode: null, durationMs: 0, outputTail: tail }));
}

/** 这次检查（或初始化）是不是因为没有沙箱没跑：记为取消，每条结果都是 noSandboxResults 写的。 */
export function skippedNoSandbox(cr: Pick<CheckRun, "status" | "results"> | null): boolean {
  return !!cr && cr.status === "cancelled" && cr.results.length > 0 && cr.results.every((r) => r.status === "skipped" && isNoSandboxTail(r.outputTail));
}

/** 工作区的初始化命令因为没有沙箱没跑（m4-spec 第 10 节）：派活结果和任务简报里要写明。 */
export function initSkippedNoSandbox(d: Draft, workspaceId: string): boolean {
  const ws = d.get("workspaces", workspaceId);
  return !!ws?.initCheckRunId && skippedNoSandbox(d.get("checkRuns", ws.initCheckRunId));
}

/** 写进任务简报和派活结果的那句（m4-spec 第 10 节）。本机的逐字不变。 */
export const INIT_SKIPPED_TEXT = "本机没有沙箱，这个工作区没有跑初始化命令，需要的依赖自己装。";

/** 那句话按工作区所在的机器写（m7-spec 6.6）。 */
export function initSkippedText(d: Draft, workspaceId: string): string {
  const where = noSandboxWhereOfWorkspace(d, workspaceId);
  return where === LOCAL_NO_SANDBOX_WHERE ? INIT_SKIPPED_TEXT : `${where}，这个工作区没有跑初始化命令，需要的依赖自己装。`;
}
