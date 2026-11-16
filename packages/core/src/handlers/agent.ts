// SPDX-License-Identifier: GPL-3.0-or-later
// Agent 的命令：派活、发消息、中断、停止、重新打开、交回汇报（3.6、4.5、4.7、4.9）。
import { PRESET_RANK, WORK_ORDER_TERMINAL, type Agent, type OutboxMessage, type WorkOrder } from "@opendots/contracts";
import type { HandlerMap } from "../decide.ts";
import { escapeEnvelope } from "../envelope.ts";
import type { Draft } from "../draft.ts";
import { upcastEntity } from "../memory.ts";
import { stepAgentWarning } from "../patrol.ts";
import {
  DEFAULT_ACCOUNT_ID,
  agentAttrs,
  callerDot,
  clip,
  deliver,
  ensureAccount,
  must,
  newRequest,
  reject,
  requireAccepted,
  requireOwnedBy,
  requireRole,
  setAgent,
} from "./helpers.ts";
import { stopAgent } from "./lifecycle.ts";

type H = Pick<
  HandlerMap,
  | "agent.spawn"
  | "agent.message.send"
  | "agent.interrupt"
  | "agent.stop"
  | "agent.reopen"
  | "agent.report.submit"
  | "agent.create"
  | "agent.handover"
  | "agent.archive"
>;

/** 新 Agent 的初始快照：排队等启动。agent.spawn 和 agent.create（B 块）共用。里程碑 2 的字段取 contracts 的默认值。 */
export type NewAgentFields = Pick<
  Agent,
  | "id"
  | "dotId"
  | "workOrderId"
  | "workspaceId"
  | "title"
  | "brief"
  | "model"
  | "reasoningEffort"
  | "preset"
  | "network"
  | "changeScope"
  | "allowSharedWrite"
  | "dedupeKey"
  | "queuedReason"
  | "spawnApprovalRequestId"
> &
  Partial<Agent>;

export function newAgentRecord(d: Draft, f: NewAgentFields): Agent {
  const base = {
    accountId: DEFAULT_ACCOUNT_ID,
    driver: "codex",
    status: "queued",
    nativeThreadId: null,
    generation: 0,
    sessionLoaded: false,
    startCommit: null,
    currentTurnId: null,
    turnCount: 0,
    briefSent: false,
    outbox: [],
    pendingAnswerRequestIds: [],
    queuedAt: d.now,
    pendingIntent: "start",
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
    version: 0,
    createdAt: d.now,
    updatedAt: d.now,
  } as const;
  return upcastEntity("agents", { ...base, ...f } as Agent);
}

/**
 * 以 Dot 的身份操作 Agent（发消息、停止，m2-spec 3.2）：Dot 发的，调用方必须是专业 Dot、而且是这个 Agent 的 Dot；
 * 别人以 Dot 的名义发的（比如运行时），Agent 的 Dot 要存在、是专业 Dot。
 */
function checkDotActsOnAgent(d: Draft, cmd: Parameters<H["agent.stop"]>[1] | Parameters<H["agent.message.send"]>[1], a: Agent): void {
  const caller = callerDot(d, cmd);
  if (caller) {
    requireRole(d, caller, "specialist");
    requireOwnedBy(caller, a.dotId);
    return;
  }
  if (!a.dotId) reject("invalid_state", "这个 Agent 没有 Dot");
  requireRole(d, must(d, "dots", a.dotId, "Dot"), "specialist");
}

/** 计划某一步负责的 Agent 太多时的提醒（m2-spec 5.4），写进工具结果；没有时不加这个字段，结果和 M1 一样。 */
function withStepWarning<T extends object>(result: T, warning: string | null): T | (T & { warning: string }) {
  return warning ? { ...result, warning } : result;
}

const DEAD: readonly Agent["status"][] = ["interrupted", "failed", "stopped", "archived"];

const PRESET_LABEL = { read_only: "只读", workspace_write: "工作区可写", full_access: "完全访问" } as const;

/**
 * 你对 Agent 的任何操作都唤醒 Dot（D-50、D-146）。
 * 这条投递来源是你，但正文是平台拼的，会引用 Agent 写的提问、Dot 起的标题：整段转义，免得被引用的内容伪造信封（3.3、D-135）。
 */
export function userActedOnAgent(d: Draft, a: Agent, what: string): void {
  // 没有 Dot 的 Agent：你自己的操作不用再告诉你（m2-spec 6.2）。
  if (!a.dotId) return;
  deliver(d, { dotId: a.dotId, kind: "user_agent_action", source: "user", text: escapeEnvelope(what), attrs: agentAttrs(a), agentId: a.id });
}

export const agentHandlers: H = {
  "agent.spawn"(d, cmd) {
    const p = cmd.body.payload;
    const dot = must(d, "dots", p.dotId, "Dot");
    callerDot(d, cmd);
    requireRole(d, dot, "specialist");
    if (p.dedupeKey) {
      const same = d.find("agents", { dotId: dot.id, dedupeKey: p.dedupeKey }).find((a) => !DEAD.includes(a.status));
      if (same) {
        d.put("agents", same);
        d.result = { agentId: same.id, status: same.status, deduplicated: true };
        return;
      }
    }
    const ws = must(d, "workspaces", p.workspaceId, "工作区");
    if (!dot.projectIds.includes(ws.projectId)) reject("forbidden", "这个工作区不属于你绑定的项目");
    if (ws.kind === "merge_temp") reject("bad_request", "合并检查用的临时工作区不能派 Agent");
    if (ws.status === "init_failed") reject("invalid_state", "工作区初始化失败：请先修好初始化命令，或者换一个工作区");
    if (ws.status === "removing" || ws.status === "removed") reject("invalid_state", "工作区已被清理");
    if (PRESET_RANK[p.preset] > PRESET_RANK[dot.permissionCeiling]) {
      reject("forbidden", `权限超过上限：你的上限是"${PRESET_LABEL[dot.permissionCeiling]}"`);
    }
    let wo: WorkOrder | null = null;
    if (p.workOrderId) {
      wo = must(d, "workOrders", p.workOrderId, "任务单");
      if (wo.dotId !== dot.id) reject("forbidden", "这张任务单不属于你");
      if (WORK_ORDER_TERMINAL.includes(wo.status)) reject("invalid_state", "任务单已经结束");
      requireAccepted(d, wo);
    }
    ensureAccount(d);
    const id = d.newId("agent");
    let approvalId: string | null = null;
    if (p.preset === "full_access" || p.network) {
      const what = [p.preset === "full_access" ? "完全访问：能读写你所有的文件，包括 ~/.ssh，做不到拒绝读取" : null, p.network ? "联网" : null]
        .filter(Boolean)
        .join("；");
      approvalId = newRequest(d, {
        kind: "spawn_approval",
        responseCapability: "platform",
        dotId: dot.id,
        agentId: id,
        title: `批准派出 Agent：${p.title}（${what}）`,
        body: p.brief,
        options: [
          { id: "approve", label: "批准" },
          { id: "reject", label: "拒绝" },
        ],
        data: { preset: p.preset, network: p.network, workspaceId: ws.id, workspacePath: ws.path, title: p.title },
      }).id;
    }
    d.put(
      "agents",
      newAgentRecord(d, {
        id,
        dotId: dot.id,
        workOrderId: p.workOrderId,
        workspaceId: ws.id,
        title: p.title,
        brief: p.brief,
        model: p.model,
        reasoningEffort: p.reasoningEffort,
        preset: p.preset,
        network: p.network,
        changeScope: p.changeScope,
        allowSharedWrite: p.allowSharedWrite,
        dedupeKey: p.dedupeKey,
        queuedReason: approvalId ? "spawn_approval" : null,
        spawnApprovalRequestId: approvalId,
      }),
    );
    // 名额、写锁、工作区是否 ready 由 schedule 判断；返回的是判断之后的状态。
    // 同一步派了太多 Agent 的提醒（m2-spec 5.4，C 块）：agent.spawn 不指定步骤，传 null。
    const warning = wo ? stepAgentWarning(d, wo, null) : null;
    d.result = () => {
      const a = d.get("agents", id)!;
      return withStepWarning({ agentId: id, status: a.status, queuedReason: a.queuedReason, approvalRequestId: approvalId }, warning);
    };
  },

  "agent.message.send"(d, cmd) {
    const p = cmd.body.payload;
    const a = must(d, "agents", p.agentId, "Agent");
    if (cmd.actor === "dot" && p.from !== "dot") reject("forbidden", "Dot 只能以自己的身份发消息");
    if (p.from === "dot") {
      checkDotActsOnAgent(d, cmd, a);
    }
    if (a.status === "stopping" || a.status === "archived") reject("invalid_state", `Agent 处于 ${a.status}，不能发消息`);
    const ws = d.get("workspaces", a.workspaceId);
    if (a.status === "failed" && ws?.status === "init_failed") {
      reject("invalid_state", "工作区初始化失败：请先修好初始化命令，或者换一个工作区派新的 Agent");
    }
    if (ws && (ws.status === "removing" || ws.status === "removed")) reject("invalid_state", "Agent 的工作区已被清理");
    const msg: OutboxMessage = { id: d.newId("outbox"), text: p.text, mode: p.mode, from: p.from, createdAt: d.now };
    let patch: Partial<Agent> = { outbox: [...a.outbox, msg] };
    if (p.mode === "interrupt_then_send" && (a.status === "running" || a.status === "waiting") && a.currentTurnId) {
      patch.interruptRequested = true;
      if (a.sessionLoaded) d.effect({ type: "agent.interrupt", payload: { agentId: a.id, turnId: a.currentTurnId } });
    }
    if (a.status === "limited") {
      // 当作手动续跑：撤销自动续跑；账号仍然受限的，保持 limited 等恢复（4.9）。
      const acc = d.get("accounts", a.accountId);
      const still = !!acc?.limitedUntil && acc.limitedUntil > d.now;
      if (!still) patch = { ...patch, status: "idle", limited: null };
    }
    const next = setAgent(d, a.id, patch);
    if (p.from === "user") {
      const how = { queue: "排队发送", steer: "插话", interrupt_then_send: "打断后发送" }[p.mode];
      userActedOnAgent(d, next, `你给 Agent「${a.title}」发了消息（${how}）：\n${clip(p.text, 2000)}`);
    }
    // 插话：running 且进程在时由 schedule 立即产生 agent.steer；其余情况先存着（4.9）。
    d.result = () => {
      const cur = d.get("agents", a.id)!;
      return { agentId: a.id, status: cur.status, outboxId: msg.id, queued: cur.outbox.some((m) => m.id === msg.id) };
    };
  },

  "agent.interrupt"(d, cmd) {
    const a = must(d, "agents", cmd.body.payload.agentId, "Agent");
    if (!(a.status === "running" || a.status === "waiting") || !a.currentTurnId) reject("invalid_state", "Agent 没有进行中的轮次");
    setAgent(d, a.id, { interruptRequested: true });
    if (a.sessionLoaded) d.effect({ type: "agent.interrupt", payload: { agentId: a.id, turnId: a.currentTurnId } });
    userActedOnAgent(d, a, `你中断了 Agent「${a.title}」这一轮。`);
    d.result = { agentId: a.id };
  },

  "agent.stop"(d, cmd) {
    const p = cmd.body.payload;
    const a = must(d, "agents", p.agentId, "Agent");
    if (cmd.actor === "dot" && p.by !== "dot") reject("forbidden", "Dot 只能以自己的身份停止 Agent");
    if (p.by === "dot") {
      checkDotActsOnAgent(d, cmd, a);
    }
    if (a.status === "stopping") reject("invalid_state", "Agent 已经在停止");
    if (a.status === "stopped" || a.status === "archived") reject("invalid_state", `Agent 已经是 ${a.status}`);
    const next = stopAgent(d, a.id, { by: p.by, reason: p.reason || (p.by === "user" ? "你停止了它" : "Dot 停止了它") });
    if (p.by === "user") userActedOnAgent(d, next, `你停止了 Agent「${a.title}」。`);
    d.result = { agentId: a.id, status: d.get("agents", a.id)!.status };
  },

  "agent.reopen"(d, cmd) {
    const a = must(d, "agents", cmd.body.payload.agentId, "Agent");
    if (a.status !== "archived") reject("invalid_state", "只有已归档的 Agent 可以重新打开");
    setAgent(d, a.id, { status: "idle", archivePending: false, sessionLoaded: false });
    d.result = { agentId: a.id, status: "idle" };
  },

  "agent.report.submit"(d, cmd) {
    const p = cmd.body.payload;
    const a = must(d, "agents", p.agentId, "Agent");
    if (p.generation !== a.generation) reject("conflict", "这个令牌属于已经结束的进程");
    const turnId = a.finishing?.turnId ?? a.currentTurnId;
    if (!turnId) reject("invalid_state", "没有进行中的轮次");
    const turn = must(d, "agentTurns", turnId, "轮次");
    // 只记录，不触发检查（D-137）。
    d.put("agentTurns", { ...turn, report: p.report, reportFile: p.fullTextFile });
    d.result = { turnId: turn.id };
  },

  // ---- 里程碑 2 的新命令：B 块填（m2-spec 6.1、6.3、6.4） ----

  "agent.create"() {
    reject("bad_request", "未实现");
  },

  "agent.handover"() {
    reject("bad_request", "未实现");
  },

  "agent.archive"() {
    reject("bad_request", "未实现");
  },
};
