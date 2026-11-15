// SPDX-License-Identifier: GPL-3.0-or-later
// 各个处理函数共用的小工具：取实体、改 Agent、投递、通知、名额和写锁。
import {
  AGENT_HOLDS_SLOT,
  AGENT_HOLDS_WRITE_LOCK,
  AGENT_RESUMABLE_IDLE,
  CommandRejected,
  type Agent,
  type AgentStatus,
  type Command,
  type Delivery,
  type DeliveryKind,
  type DeliverySource,
  type Dot,
  type NotificationKind,
  type Request,
} from "@opendots/contracts";
import type { Draft } from "../draft.ts";
import type { Collection, Entities } from "../state.ts";

export function reject(code: CommandRejected["code"], message: string, details?: unknown): never {
  throw new CommandRejected(code, message, details);
}

export function must<C extends Collection>(d: Draft, c: C, id: string, what: string = c): Entities[C] {
  const e = d.get(c, id);
  if (!e) reject("not_found", `${what} ${id} 不存在`);
  return e;
}

/** 账号：里程碑 1 只有本机登录的那一个 Codex 账号（2.1）。 */
export const DEFAULT_ACCOUNT_ID = "acc:codex:default";

export function ensureAccount(d: Draft): Entities["accounts"] {
  const a = d.get("accounts", DEFAULT_ACCOUNT_ID);
  if (a) return a;
  return d.put("accounts", {
    id: DEFAULT_ACCOUNT_ID,
    driver: "codex",
    label: "本机 Codex",
    limitedUntil: null,
    lastSnapshot: null,
    updatedAt: d.now,
  });
}

export function accountLimited(d: Draft, accountId: string): boolean {
  const a = d.get("accounts", accountId);
  return !!a?.limitedUntil && a.limitedUntil > d.now;
}

const RESTING: readonly AgentStatus[] = ["idle", "completed", "limited"];

/**
 * 改 Agent：状态变了版本号加一（看门狗用，5.2）；进入 idle/completed/limited 且进程在时记下空闲开始的时间。
 * 到了可以归档的状态、带着"待归档"的，顺带归档（2.3）。
 */
export function setAgent(d: Draft, agentId: string, patch: Partial<Agent>): Agent {
  const cur = must(d, "agents", agentId);
  const next: Agent = { ...cur, ...patch, updatedAt: d.now };
  if (next.status !== cur.status) {
    next.version = cur.version + 1;
    if (next.status !== "queued") next.queuedReason = null;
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
  if (a.sessionLoaded || hasLiveProcesses(d, a.id)) {
    d.effect({ type: "process.terminate", payload: { processId: null, ownerKind: "agent", ownerId: a.id, reason: "archive" } });
  }
  const next: Agent = { ...a, status: "archived", archivePending: false, version: a.version + 1, idleSince: null, updatedAt: d.now };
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
  return d.settings().maxConcurrentAgents - slotsInUse(d);
}

/** 这个 Agent 能不能拿到工作区的写锁（6.1）。只读预设不受限；allowSharedWrite 的放开单写者规则。 */
export function writeLockFree(d: Draft, agent: Agent): boolean {
  if (agent.preset === "read_only" || agent.allowSharedWrite) return true;
  return !d
    .find("agents", { workspaceId: agent.workspaceId, status: [...AGENT_HOLDS_WRITE_LOCK] })
    .some((o) => o.id !== agent.id && o.preset !== "read_only");
}

/** 工作区的写锁是不是空着（合并时检查签出目标分支的工作区，6.6）。 */
export function workspaceWriteLockHeld(d: Draft, workspaceId: string): boolean {
  return d.find("agents", { workspaceId, status: [...AGENT_HOLDS_WRITE_LOCK] }).some((o) => o.preset !== "read_only");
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
}

export function deliver(d: Draft, x: DeliverInput): Delivery {
  const dl: Delivery = {
    id: d.newId("delivery"),
    dotId: x.dotId,
    sessionId: null,
    status: x.held ? "held" : "pending",
    kind: x.kind,
    source: x.source,
    attrs: x.attrs ?? {},
    text: x.text,
    agentId: x.agentId ?? null,
    droppedReason: null,
    createdAt: d.now,
    deliveredAt: null,
  };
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
  deliver(d, { dotId: a.dotId, kind, source, text, attrs: agentAttrs(a, extra), agentId: a.id });
}

export function notify(
  d: Draft,
  kind: NotificationKind,
  title: string,
  body: string,
  refs: { dotId?: string | null; agentId?: string | null } = {},
): void {
  d.put("notifications", {
    id: d.newId("notification"),
    kind,
    status: "unread",
    dotId: refs.dotId ?? null,
    agentId: refs.agentId ?? null,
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

// ---------- Dot 会话 ----------

/** Dot 工具调用的命令编号里带着会话编号（3.6）；旧会话的命令一律拒绝（3.8）。 */
export function checkDotCommand(d: Draft, cmd: Command, dot: Dot): void {
  if (cmd.actor !== "dot") return;
  const m = /^cmd:dot:([^:]+):/.exec(cmd.commandId);
  if (dot.rotating) reject("conflict", "Dot 正在换会话，这个调用已作废");
  if (m && m[1] !== dot.currentSessionId) reject("conflict", "这个调用属于已经结束的会话");
}

export function clip(text: string, max: number): string {
  return text.length <= max ? text : `${text.slice(0, max)}\n…（已截断，共 ${text.length} 字）`;
}

export function lastLines(text: string, n: number): string {
  const lines = text.split("\n");
  return lines.length <= n ? text : lines.slice(-n).join("\n");
}
