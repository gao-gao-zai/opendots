// SPDX-License-Identifier: GPL-3.0-or-later
// 任务单和计划（2.3、design.md 6.4）；里程碑 2 的完整状态机、总 Dot 下单和取消（m2-spec 2.4、3.2、3.5）。
import { type Command, type Delivery, type Dot, type DotMessage, type DotSession, type WorkOrder, type WorkOrderTrigger } from "@opendots/contracts";
import { managedSpawn, newExecutionPolicy, workflowRuntime } from "./workflow-state.ts";
import { workspaceOrderProblem } from "../managed-context.ts";
import { cancelWorkflow } from "./workflow.ts";
import type { HandlerMap } from "../decide.ts";
import type { Draft } from "../draft.ts";
import { upcastEntity } from "../memory.ts";
import { stepAgentWarning } from "../patrol.ts";
import { callerDot, checkTitle, clip, deliver, must, notify, oneLine, reject, requireAccepted, requireRole, roleOf, setAgent } from "./helpers.ts";
import { stopInfoTasksOf, type InfoTaskStopOutcome } from "./info.ts";
import { archiveWorkOrderAgents, type WorkOrderAgentOutcome } from "./lifecycle.ts";
import { mergeSteps, remindReadySteps, validatePlan } from "./plan.ts";
import { deliverFromDot, hourlyLimitHit, oldSessionProblem, recipientNote } from "./dotmail-deliver.ts";
import {
  appendForwarded,
  cancelTransitionProblem,
  checkBasedOn,
  isResultStatus,
  isTerminal,
  orderLabel,
  parseDeadline,
  resolveForwardReports,
  resultBody,
  updateBody,
  updateTransitionProblem,
  workOrderBody,
} from "./workorder-rules.ts";

type H = Pick<HandlerMap, "work_order.open" | "work_order.update" | "work_order.cancel" | "plan.update" | "work_order.create">;

/** 可选的文字字段：null、空串、只有空白的都当没写。 */
function blankToNull(s: string | null): string | null {
  return s === null || s.trim() === "" ? null : s;
}

/** 新任务单的快照：没给的里程碑 2 字段取 contracts 的默认值（m2-spec 2.2）。work_order.open 和 work_order.create 共用。 */
export function newWorkOrderRecord(
  f: Pick<WorkOrder, "id" | "dotId" | "title" | "description" | "status" | "plan" | "createdAt" | "updatedAt"> & Partial<WorkOrder>,
): WorkOrder {
  return upcastEntity("workOrders", { origin: "user", progress: null, inputRequired: null, result: null, ...f } as WorkOrder);
}

function ownWorkOrder(d: Draft, dotId: string, workOrderId: string): WorkOrder {
  const wo = must(d, "workOrders", workOrderId, "任务单");
  if (wo.dotId !== dotId) reject("forbidden", "这张任务单不属于你");
  return wo;
}

/** 名下每个 Agent 的去向，写进取消通知。 */
function outcomeLine(o: WorkOrderAgentOutcome): string {
  const head = `- ${o.agent.id}「${oneLine(o.agent.title, 120)}」：`;
  if (o.outcome === "stopping") return `${head}正在停止，停下后归档；停下时另有一条"Agent 已停止"。`;
  const stoppedNow = o.before === "queued" || o.before === "limited";
  const lines = [`${head}${stoppedNow ? "还没在跑，已停止并归档" : "已归档"}。`];
  if (o.dropped.length > 0) lines.push(`  这些消息没有发出去：\n${o.dropped.map((m) => `  - ${clip(m.text, 500)}`).join("\n")}`);
  return lines.join("\n");
}

/** 名下每个信息搜集任务的去向（m2-spec 2.4）：都不另投 info_failed。 */
function infoOutcomeLine(o: InfoTaskStopOutcome): string {
  if (o.outcome === "stopping") return `- ${o.infoTaskId}：正在停止，停下后不另行通知；已有的部分结果可以用 info_read 查看。`;
  return `- ${o.infoTaskId}：${o.before === "awaiting_approval" ? "还在等用户批准" : "还没开始"}，已停止。`;
}

/** 按登记的 Dot 分开：mine 是 dotId 登记的，others 按 Dot 分组（挂在总 Dot 下发的单上的，可能是总 Dot 自己登记的，4.2）。 */
function splitInfos(infos: readonly InfoTaskStopOutcome[], dotId: string): { mine: InfoTaskStopOutcome[]; others: Map<string, InfoTaskStopOutcome[]> } {
  const mine: InfoTaskStopOutcome[] = [];
  const others = new Map<string, InfoTaskStopOutcome[]>();
  for (const o of infos) {
    if (o.dotId === dotId) mine.push(o);
    else others.set(o.dotId, [...(others.get(o.dotId) ?? []), o]);
  }
  return { mine, others };
}

/** 信息搜集任务的去向写成一段，给登记它们的 Dot 看。 */
function infoSection(infos: readonly InfoTaskStopOutcome[], head = "你挂在这张单上的信息搜集任务："): string {
  return `${head}\n${infos.map(infoOutcomeLine).join("\n")}`;
}

/** 结束状态的说法（给 Dot 看的平台通知，不写英文的状态值）。 */
const ENDED_LABEL: Record<string, string> = {
  completed: "已完成",
  partially_completed: "部分完成",
  failed: "失败",
  rejected: "被拒绝",
  canceled: "已取消",
};

/**
 * 别的 Dot 挂在这张单上的信息搜集任务也停了（总 Dot 给自己下发的单登记的，4.2）：各投一条 source=platform 的通知，
 * 不然它不知道自己的任务为什么不回结果（2.4 只投给结束任务单的那一方）。
 * heldFor：这次给它的主投递（结果、拒绝）过了总闸、改成了 held 的 Dot（3.5）。这条通知跟着一起 held，不单独唤醒它，随下一批送进去。
 */
function noticeOthersInfos(
  d: Draft,
  wo: WorkOrder,
  others: ReadonlyMap<string, readonly InfoTaskStopOutcome[]>,
  heldFor: ReadonlySet<string> = new Set(),
): void {
  for (const [dotId, list] of others) {
    if (!d.get("dots", dotId)) continue;
    deliver(d, {
      dotId,
      kind: "platform_notice",
      source: "platform",
      text: [`任务单「${oneLine(wo.title, 120)}」（${wo.id}）已经结束：${ENDED_LABEL[wo.status] ?? wo.status}。`, infoSection(list)].join("\n"),
      attrs: { work_order: wo.id },
      held: heldFor.has(dotId),
    });
  }
}

/** 写进 work_order_update 工具结果的信息搜集去向（m2-spec 2.4"Dot 自己结束的，写进这次 work_order_update 的工具结果"）。 */
function infoOutcomesResult(infos: readonly InfoTaskStopOutcome[]): { infoTasks?: { infoTaskId: string; status: "stopped" | "stopping"; note: string }[] } {
  if (infos.length === 0) return {};
  return { infoTasks: infos.map((o) => ({ infoTaskId: o.infoTaskId, status: o.outcome, note: infoOutcomeLine(o).replace(/^- [^：]+：/, "") })) };
}

/**
 * 取消任务单时告诉办理的 Dot（2.3、m2-spec 3.5）：谁取消的、名下的 Agent 和信息搜集任务各自怎样了。
 * 你取消的照 M1 带你写的理由；总 Dot 取消的不带理由，理由另投一条 source=dot 的 work_order_canceled（第 12 节第 32 题）。
 */
function cancelNotice(
  wo: WorkOrder,
  by: { kind: "user"; reason: string } | { kind: "dot"; chief: Dot },
  outcomes: readonly WorkOrderAgentOutcome[],
  infos: readonly InfoTaskStopOutcome[],
): string {
  const who =
    by.kind === "user"
      ? `用户取消了任务单「${oneLine(wo.title, 120)}」（${wo.id}）${by.reason ? `，原因：${clip(by.reason, 500)}` : ""}。`
      : `总 Dot「${oneLine(by.chief.name, 60)}」（${by.chief.id}）取消了任务单「${oneLine(wo.title, 120)}」（${wo.id}）。它写的理由另有一条。`;
  const parts = [who, "这张任务单已经结束：不用再交回结果，也不要再为它派 Agent 或更新计划。"];
  if (outcomes.length === 0) parts.push("它名下没有还在用的 Agent。");
  else parts.push(`它名下的 Agent：\n${outcomes.map(outcomeLine).join("\n")}`);
  if (infos.length > 0) parts.push(infoSection(infos, "它名下的信息搜集任务："));
  return parts.join("\n");
}

const CLOSED_LABEL: Record<string, string> = {
  completed: "已完成",
  partially_completed: "部分完成",
  failed: "失败了",
  rejected: "被拒绝了",
  canceled: "被总 Dot 取消了",
};

/**
 * 任务单进入结束状态时给你的通知 work_order_closed（m2-spec 3.5，D-76）：两种来源都发。
 * 你自己取消的不发：你的操作不用再告诉你。总 Dot 下发的单，结果只投给总 Dot，你不在场时网页上原来什么提示都没有。
 */
function notifyClosed(d: Draft, wo: WorkOrder): void {
  const dot = d.get("dots", wo.dotId);
  const by = dot ? `「${clip(dot.name, 60)}」` : wo.dotId;
  const lines = [`${by}办理的${orderLabel(wo)}${CLOSED_LABEL[wo.status] ?? wo.status}。`];
  if (wo.origin === "dot" && wo.issuerDotId) {
    const chief = d.get("dots", wo.issuerDotId);
    lines.push(`这张单是总 Dot${chief ? `「${clip(chief.name, 60)}」` : ` ${wo.issuerDotId}`}下发的${wo.status === "canceled" ? "" : "，结果已经交给它"}。`);
  }
  if (wo.status === "rejected" && wo.rejectReason) lines.push(`拒绝理由：${clip(wo.rejectReason, 500)}`);
  else if (wo.result) lines.push(`结果：${clip(wo.result, 500)}`);
  notify(d, "work_order_closed", `${orderLabel(wo)}${CLOSED_LABEL[wo.status] ?? wo.status}`, lines.join("\n"), { dotId: wo.dotId, workOrderId: wo.id });
}

/**
 * 任务单进入任何结束状态之后都要做的（m2-spec 2.4、3.5）：名下的 Agent 照 M1 归档（取消的由调用方按 D-173 处理）、
 * 停下挂在上面的信息搜集任务、通知你。返回信息搜集任务的去向。
 */
function afterClosed(d: Draft, wo: WorkOrder, opt: { notify: boolean }): InfoTaskStopOutcome[] {
  if (wo.status === "rejected" || wo.status === "canceled") {
    // 目录请求没有 Agent，归档 Agent 不会撤销它。
    for (const r of d.find("requests", { dotId: wo.dotId, kind: "workspace_request", status: "pending" })) {
      if ((r.data as { workOrderId?: string } | null)?.workOrderId === wo.id)
        d.put("requests", { ...r, status: "cancelled", resolvedAt: d.now });
    }
  }
  const infos = stopInfoTasksOf(d, wo.id);
  if (opt.notify) notifyClosed(d, wo);
  return infos;
}

/**
 * 总 Dot 下单时，这张单是不是由你的消息引起的（m2-spec 3.4）：找到这个调用前面最近的那一批投递（role 为 user 或 system、
 * 没被排除的消息），里面有你发的消息、你的回答或你对 Agent 的操作（source=user，kind 见 USER_TRIGGER_KINDS）就记 user，
 * 否则记 other（m3-spec 7.6）。尽力而为：你的消息和被注入的内容可能在同一批里。命令编号认不出、找不到会话，记 other。
 * - API 大脑：命令编号是会话 + 消息序号 + 调用序号（D-163 第 4 点），找序号比它小的那一批。
 * - 外部大脑（Codex、Claude）：命令编号是 MCP 的拼法（m5-spec 2.5），没有消息序号，见 mcpTriggerOf。
 * 批次消息里每条投递都渲染成 `<<od:<nonce>:item source=<来源> …>>`，来源不是你的正文里 `<<od:` 已经转义，伪造不了。
 */
export function triggerOf(d: Draft, cmd: Command): WorkOrderTrigger {
  const mcp = /^cmd:dot:([^:]+):mcp:(\d+):/.exec(cmd.commandId);
  if (mcp) return mcpTriggerOf(d, mcp[1]!, Number(mcp[2]));
  const m = /^cmd:dot:([^:]+):(\d+):/.exec(cmd.commandId);
  if (!m) return "other";
  const session = d.get("dotSessions", m[1]!);
  if (!session) return "other";
  const ordinal = Number(m[2]);
  const batch = d
    .find("dotMessages", { sessionId: session.id, role: ["user", "system"] }, { orderBy: "ordinal", desc: true, limit: 50 })
    .find((x) => x.ordinal < ordinal && !x.excluded);
  return batch && userAskedIn(JSON.stringify(batch.message), session.nonce) ? "user" : "other";
}

/**
 * 外部大脑经 Dot 的 MCP 服务下的单（命令编号 `cmd:dot:<会话>:mcp:<代数>:…`）。编号里没有消息序号，模型下这张单时看到了哪一批，
 * 只能从下单时库里的记录往回推，而且只能推得保守（只会多记 other）：
 * - 新开一轮的那一批（运行时在消息上记 `opendots.startsTurn`）在对方开始这一轮时就进了上下文，这一轮的每次采样都看得到；
 *   运行时执行 work_order_create 之前先等它的送达确认落库（ExternalDotRuntime.mcpCall）。
 * - 这一轮里插话送进去的批，什么时候进模型的上下文说不准（Codex 可能不等在跑的工具返回就确认送达，docs/spikes/codex-app-server.md
 *   3.1），下单的那次采样可能看到了，也可能没看到。所以从最近的一批往回数到这一轮开头那一批，每一批都要有你的消息才记 user。
 * - 代数不是会话现在的（旧进程的调用）记 other；只认平台确实用这条消息送达的投递（userDeliveredBy），对方记录里认不出的
 *   用户消息（Codex 的 item user，可能是旧批的回显）、补发、种子都不算，碰到就记 other；往回 50 条还没到这一轮开头，也记 other。
 */
function mcpTriggerOf(d: Draft, sessionId: string, generation: number): WorkOrderTrigger {
  const session = d.get("dotSessions", sessionId);
  if (!session || session.brainGeneration !== generation) return "other";
  for (const row of d.find("dotMessages", { sessionId, role: ["user", "system"] }, { orderBy: "ordinal", desc: true, limit: 50 })) {
    if (row.excluded) continue;
    if (!userDeliveredBy(d, row, session)) return "other";
    if (startsTurn(row)) return "user";
  }
  return "other";
}

/** 这一批是新开一轮送进去的（不是插话）：运行时送达时在消息上记 `opendots.startsTurn: true`（m5-spec 2.8）。 */
function startsTurn(row: DotMessage): boolean {
  const tags = (row.message as { opendots?: { startsTurn?: unknown } } | null)?.opendots;
  return tags?.startsTurn === true;
}

/**
 * 算"你要求的"只认这三种 source=user 的条目（m3-spec 7.6"triggerOf 要改"）：你发的消息、你的回答、你对 Agent 的操作。
 * 压缩后种子里的原话（earlier_user_message）、档案投递（user_profile，可能标 source=user）都不算，
 * 不然压缩后总 Dot 派的单全会变成"你要求的"。kind 后面紧跟属性的空格或条目头的结尾。
 */
const USER_TRIGGER_KINDS = ["user_message", "user_reply", "user_agent_action"] as const;

function userAskedIn(text: string, nonce: string): boolean {
  return USER_TRIGGER_KINDS.some((k) => {
    const marker = `<<od:${nonce}:item source=user kind=${k}`;
    for (let i = text.indexOf(marker); i >= 0; i = text.indexOf(marker, i + 1)) {
      const next = text[i + marker.length];
      if (next === " " || next === ">") return true;
    }
    return false;
  });
}

/**
 * 外部大脑的一批（m5-spec 2.8）：投递条目头里带 `delivery=<投递编号>`。这条消息里有 USER_TRIGGER_KINDS 的条目，而且那个投递
 * 正是这条消息送达的：同一个会话、来源和种类对得上、送达时间就是这条消息落库的时间（dot.message.append 在同一个命令里标送达）。
 * 属性值里的空白和 > 都换成了 _（envelope.ts 的 attrString），条目头到第一个 > 为止，` delivery=` 只能是属性名。
 */
function userDeliveredBy(d: Draft, row: DotMessage, session: DotSession): boolean {
  const text = JSON.stringify(row.message);
  return USER_TRIGGER_KINDS.some((k) => {
    const marker = `<<od:${session.nonce}:item source=user kind=${k}`;
    for (let i = text.indexOf(marker); i >= 0; i = text.indexOf(marker, i + 1)) {
      const at = i + marker.length;
      const end = text.indexOf(">", at);
      if (end < 0 || (text[at] !== " " && text[at] !== ">")) continue;
      const id = / delivery=([\w-]+)/.exec(text.slice(at, end))?.[1];
      const dl = id ? d.get("deliveries", id) : null;
      if (dl?.status === "delivered" && dl.sessionId === session.id && dl.deliveredAt === row.createdAt && dl.source === "user" && dl.kind === k) return true;
    }
    return false;
  });
}

/** 总 Dot：调用方，或者（不是 Dot 发的命令时）载荷里那个 Dot。必须是总 Dot。 */
function chiefOf(d: Draft, cmd: Command, dotId: string | null): Dot {
  const caller = callerDot(d, cmd);
  if (!caller && !dotId) reject("bad_request", "总 Dot 的操作要带 dotId");
  const chief = caller ?? must(d, "dots", dotId!, "Dot");
  requireRole(d, chief, "chief");
  return chief;
}

export const workOrderHandlers: H = {
  "work_order.open"(d, cmd) {
    const p = cmd.body.payload;
    const dot = must(d, "dots", p.dotId, "Dot");
    callerDot(d, cmd);
    requireRole(d, dot, "specialist");
    const title = checkTitle(p.title, "任务单");
    // 把交给它、还没挂任务单的 Agent 挂到这张新单上（m2-spec 6.3、D-92）。
    const adopt = [...new Set(p.adoptAgentIds)].map((agentId) => {
      const a = must(d, "agents", agentId, "Agent");
      if (a.dotId !== dot.id) reject("forbidden", `Agent ${a.id} 不归你管`);
      if (a.status === "archived") reject("invalid_state", `Agent ${a.id} 已经归档`);
      if (a.workOrderId) reject("invalid_state", `Agent ${a.id} 已经挂在任务单 ${a.workOrderId} 上`);
      const mismatch = workspaceOrderProblem(d, a.workspaceId, null, dot.id);
      if (mismatch) reject("forbidden", mismatch);
      return a;
    });
    const id = d.newId("workOrder");
    const plan = mergeSteps(d, p.plan);
    validatePlan(plan);
    d.put(
      "workOrders",
      newWorkOrderRecord({
        id,
        dotId: dot.id,
        executionPolicy: newExecutionPolicy(d, dot.id),
        origin: "user",
        title,
        description: p.description,
        status: "working",
        plan,
        createdAt: d.now,
        updatedAt: d.now,
        // 花费预算（m5-spec 6.7）：专员登记时可以设；之后只有你能调（work_order.set_budget）。
        budget: { costUsd: p.budgetUsd ?? null, warned: false, reached: false },
      }),
    );
    for (const a of adopt) {
      const binding = managedSpawn(d, { dotId: dot.id, workOrderId: id, preset: a.preset, network: a.network, model: a.model }, a.workspaceId, workflowRuntime(d, a.runtimeId, d.now));
      setAgent(d, a.id, { workOrderId: id, model: binding.model });
    }
    d.result = { workOrderId: id, status: "working", ...(adopt.length > 0 ? { adoptedAgentIds: adopt.map((a) => a.id) } : {}) };
  },

  "work_order.update"(d, cmd) {
    const p = cmd.body.payload;
    const dot = must(d, "dots", p.dotId, "Dot");
    callerDot(d, cmd);
    requireRole(d, dot, "specialist");
    const wo = ownWorkOrder(d, dot.id, p.workOrderId);
    const to = p.status ?? null;
    const problem = updateTransitionProblem(wo.origin, wo.status, to);
    if (problem) reject(problem.code, problem.message);
    const nextStatus = to ?? wo.status;

    // ---- 字段校验（M1 的两条，加 m2-spec 3.2"work_order_update 的新校验"） ----
    if (p.rejectReason !== undefined && to !== "rejected") reject("bad_request", "rejectReason 只在拒绝任务单（status=rejected）时写");
    if (to === "rejected" && !p.rejectReason?.trim()) reject("bad_request", "拒绝任务单时请写明理由（rejectReason）");
    if (to === "input_required" && !(p.inputRequired ?? wo.inputRequired)) reject("bad_request", "要求补充信息时请写明需要什么（inputRequired）");
    if (isResultStatus(to) && !(p.result ?? wo.result)) reject("bad_request", "交回结果时请带上 result");
    // 空串和 null 一样表示清掉（模型常把可选字段写成空串）。
    const blockedReason = p.blockedReason === undefined ? undefined : p.blockedReason?.trim() ? p.blockedReason : null;
    if (blockedReason && nextStatus !== "working") {
      reject("bad_request", "blockedReason 只用于保持 working 的单；需要对方拍板的，写 inputRequired 并转 input_required");
    }
    const blocking = !!blockedReason && nextStatus === "working";
    if (p.refs) {
      for (const agentId of p.refs.agentIds) {
        const a = d.get("agents", agentId);
        if (!a || a.workOrderId !== wo.id) reject("bad_request", `refs.agentIds 里的 ${agentId} 不是这张任务单上的 Agent`);
      }
    }
    const forwardInputs = p.forwardReports ?? [];
    if (forwardInputs.length > 0 && !(to === "input_required" || isResultStatus(to) || blocking)) {
      reject("bad_request", "forwardReports 只能在转 input_required、写 blockedReason、交回结果（completed、partially_completed、failed）时附");
    }
    const forwarded = resolveForwardReports(d, forwardInputs, (a) => (a.workOrderId === wo.id ? null : `Agent ${a.id} 没有挂在这张任务单上`));

    // ---- 改状态 ----
    const patch: Partial<WorkOrder> = {};
    if (p.progress !== undefined) patch.progress = p.progress;
    if (p.inputRequired !== undefined) patch.inputRequired = p.inputRequired;
    if (p.result !== undefined) patch.result = p.result;
    if (p.decisionsNeeded !== undefined) patch.decisionsNeeded = p.decisionsNeeded;
    if (p.refs !== undefined) patch.refs = p.refs;
    if (blockedReason !== undefined) patch.blockedReason = blockedReason;
    if (to) {
      patch.status = to;
      if (to === "working") {
        patch.inputRequired = p.inputRequired ?? null;
        // 接受：submitted → working（m2-spec 2.4）。不给总 Dot 投递，它的状态更新里会写（3.3）。
        if (wo.status === "submitted") patch.acceptedAt = d.now;
        // 拿到回答、转回 working：上次待拍板的问题已经有了答案，没重写就清掉。
        if (wo.status === "input_required" && p.decisionsNeeded === undefined) patch.decisionsNeeded = [];
      } else {
        // 转 input_required 或结束时，"受阻但不需要拍板"自动清空（D-102）。
        patch.blockedReason = null;
      }
      if (to === "rejected") patch.rejectReason = p.rejectReason!;
    }
    if (forwarded.length > 0) patch.forwardedReports = appendForwarded(wo.forwardedReports, forwarded.map((r) => r.ref));
    const merged = { ...wo, ...patch };
    // working 时不能同时受阻又待拍板（D-102）：不然看板上的"需要补充信息"就不准了。只看这次写的：
    // 总 Dot 下单时写的 decisionsNeeded 是问你的，不算你在等对方拍板。
    const writesDecisions = (p.decisionsNeeded?.length ?? 0) > 0;
    if (merged.status === "working" && merged.blockedReason && writesDecisions) {
      reject("bad_request", "需要对方拍板的，请转 input_required；只是受阻、不需要拍板的，decisionsNeeded 写空数组");
    }
    if (isTerminal(merged.status)) patch.closedAt = d.now;
    const next = d.update("workOrders", wo.id, patch);

    // ---- 总 Dot 下发的单：投给下单的总 Dot（m2-spec 3.5 的表）。接受、进度更新不投递。 ----
    const chief = next.origin === "dot" && next.issuerDotId ? d.get("dots", next.issuerDotId) : null;
    /** 主投递过了总闸、改成 held 的 Dot：之后给它的平台通知跟着 held。 */
    const heldFor = new Set<string>();
    if (chief) {
      const item = (kind: "work_order_update" | "work_order_result", text: string) => ({
        kind,
        text,
        attrs: { work_order: next.id, from_dot: dot.id, status: next.status },
      });
      const forward = { reports: forwarded, via: { kind: "work_order", workOrderId: next.id } as const };
      // 待拍板的问题只放这次写的：没重写时 next.decisionsNeeded 可能还是总 Dot 下单时问专业 Dot 的（见 updateBody）。
      const ds = p.decisionsNeeded ?? [];
      let main: Delivery | null = null;
      if (to === "rejected") main = deliverFromDot(d, chief, dot, item("work_order_update", updateBody(next, "rejected", ds)), forward);
      else if (to === "input_required") main = deliverFromDot(d, chief, dot, item("work_order_update", updateBody(next, "input_required", ds)), forward);
      else if (isResultStatus(to)) main = deliverFromDot(d, chief, dot, item("work_order_result", resultBody(next, ds)), forward);
      else if (blocking) main = deliverFromDot(d, chief, dot, item("work_order_update", updateBody(next, "blocked", ds)), forward);
      if (main?.status === "held") heldFor.add(chief.id);
    }

    let infos: InfoTaskStopOutcome[] = [];
    if (isTerminal(next.status)) {
      archiveWorkOrderAgents(d, next.id);
      const split = splitInfos(afterClosed(d, next, { notify: true }), dot.id);
      infos = split.mine;
      // 下单的总 Dot 自己挂在这张单上的信息搜集任务：在结果那条投递之后另告诉它。
      noticeOthersInfos(d, next, split.others, heldFor);
    }
    d.result = { workOrderId: wo.id, status: next.status, ...infoOutcomesResult(infos) };
  },

  "work_order.cancel"(d, cmd) {
    const p = cmd.body.payload;
    // 照 agent.stop 的写法（m2-spec 3.2）：Dot 只能以自己的身份取消。
    if (cmd.actor === "dot" && p.by !== "dot") reject("forbidden", "Dot 只能以自己的身份取消任务单");
    const wo = must(d, "workOrders", p.workOrderId, "任务单");
    // by=dot：只有下单的总 Dot 能取消，只能取消自己下发的（m2-spec 3.2 总 Dot 的工具表）。
    const chief = p.by === "dot" ? chiefOf(d, cmd, p.dotId) : null;
    if (chief && wo.issuerDotId !== chief.id) reject("forbidden", "这张任务单不是你下发的");
    const problem = cancelTransitionProblem(wo.status);
    if (problem) reject(problem.code, problem.message);
    if (chief && !p.reason.trim()) reject("bad_request", "取消任务单时请写明理由（reason）");

    const next = d.update("workOrders", wo.id, {
      status: "canceled",
      result: p.reason ? `已取消：${p.reason}` : "已取消",
      canceledBy: chief ? "dot" : "user",
      blockedReason: null,
      closedAt: d.now,
    });
    // 当场停下的 Agent 不另投"Agent 已停止"，没发出去的消息并进这条通知；还在跑的停下后照常投（4.5、D-173）。
    for (const w of d.find("workflows", { workOrderId: wo.id })) if (!["completed", "cancelled"].includes(w.state)) cancelWorkflow(d, w, "任务单已取消，停止后续付费操作");
    const outcomes = archiveWorkOrderAgents(d, wo.id, { reason: chief ? "总 Dot 取消了任务单" : "用户取消了任务单", silentImmediateStop: true });
    // 你自己取消的不通知你；总 Dot 取消的通知你（m2-spec 3.5 work_order_closed）。
    // 信息搜集任务按登记的 Dot 分开告诉：办理的 Dot 的写进取消通知；总 Dot 自己的，它取消的写进工具结果，你取消的写进给它的通知。
    const { mine: infos, others } = splitInfos(afterClosed(d, next, { notify: !!chief }), wo.dotId);
    const issuerInfos = wo.issuerDotId ? (others.get(wo.issuerDotId) ?? []) : [];
    if (wo.issuerDotId) others.delete(wo.issuerDotId);
    deliver(d, {
      dotId: wo.dotId,
      kind: "platform_notice",
      source: "platform",
      text: cancelNotice(next, chief ? { kind: "dot", chief } : { kind: "user", reason: p.reason }, outcomes, infos),
      attrs: { work_order: wo.id },
    });
    const handler = d.get("dots", wo.dotId);
    if (chief && handler) {
      // 总 Dot 写的理由另起一项，标它原来的来源（m2-spec 3.5"来源标注"）。
      deliverFromDot(d, handler, chief, { kind: "work_order_canceled", text: p.reason, attrs: { work_order: wo.id, from_dot: chief.id } });
    } else if (!chief && wo.origin === "dot" && wo.issuerDotId && d.get("dots", wo.issuerDotId)) {
      // 你取消总 Dot 下发的单：总 Dot 也收到一条（m2-spec 3.5）。
      const to = handler ? `「${oneLine(handler.name, 60)}」（${handler.id}）` : wo.dotId;
      const head = `用户取消了你下发给${to}的任务单「${oneLine(wo.title, 120)}」（${wo.id}）${p.reason ? `，原因：${clip(p.reason, 500)}` : ""}。这张单已经结束，不会再有结果交回。`;
      deliver(d, {
        dotId: wo.issuerDotId,
        kind: "platform_notice",
        source: "platform",
        text: issuerInfos.length > 0 ? [head, infoSection(issuerInfos)].join("\n") : head,
        attrs: { work_order: wo.id, dot: wo.dotId },
      });
    }
    noticeOthersInfos(d, next, others);
    d.result = { workOrderId: wo.id, status: "canceled", ...(chief ? infoOutcomesResult(issuerInfos) : {}) };
  },

  "plan.update"(d, cmd) {
    const p = cmd.body.payload;
    const dot = must(d, "dots", p.dotId, "Dot");
    callerDot(d, cmd);
    requireRole(d, dot, "specialist");
    const wo = ownWorkOrder(d, dot.id, p.workOrderId);
    if (isTerminal(wo.status)) reject("invalid_state", "任务单已经结束");
    requireAccepted(d, wo);
    const steps = mergeSteps(d, p.steps, wo.plan);
    validatePlan(steps);
    const next = d.update("workOrders", wo.id, { plan: steps });
    remindReadySteps(d, next, wo.plan, steps);
    // 同一步派了太多 Agent 的提醒（m2-spec 5.4，C 块）：逐步问一遍，有提醒才加 warnings，没有时结果和 M1 一样。
    const warnings = steps.map((st) => stepAgentWarning(d, next, st.id)).filter((w): w is string => w !== null);
    d.result = {
      workOrderId: wo.id,
      steps: steps.map((s) => ({ id: s.id, title: s.title, status: s.status })),
      ...(warnings.length > 0 ? { warnings } : {}),
    };
  },

  "work_order.create"(d, cmd) {
    // 可选的去重键、原单编号、截止时间写成空串（只有空白的也算）的，当成没写（存 null，不存空串），
    // 和 server 的工具层一样（server/src/dot/tools.ts 的 optId）。
    const raw = cmd.body.payload;
    const p = { ...raw, dedupeKey: blankToNull(raw.dedupeKey), basedOnWorkOrderId: blankToNull(raw.basedOnWorkOrderId), deadline: blankToNull(raw.deadline) };
    const chief = chiefOf(d, cmd, p.dotId);
    const title = checkTitle(p.title, "任务单");
    if (!title) reject("bad_request", "任务单的标题不能为空");
    // 去重（D-59 第 5 点）：同一个总 Dot、相同 dedupeKey、还没结束的单直接返回原单；办理方不同就拒绝，免得悄悄拿回别人的单。
    if (p.dedupeKey) {
      const same = d.find("workOrders", { issuerDotId: chief.id, dedupeKey: p.dedupeKey }, { orderBy: "createdAt" }).find((w) => !isTerminal(w.status));
      if (same) {
        if (same.dotId !== p.toDotId) {
          const other = d.get("dots", same.dotId);
          reject("conflict", `这个 dedupeKey 已经用在给「${clip(other?.name ?? same.dotId, 60)}」（${same.dotId}）的单 ${same.id} 上，换一个`);
        }
        d.put("workOrders", same);
        d.result = { workOrderId: same.id, status: same.status, deduplicated: true };
        return;
      }
    }
    const to = d.get("dots", p.toDotId);
    if (!to) reject("not_found", `收件方 ${p.toDotId} 不存在`);
    if (roleOf(to) !== "specialist") reject("bad_request", "收件方不是专业 Dot：任务单只能交给专业 Dot");
    if (!p.acceptanceCriteria.trim()) reject("bad_request", "请写验收标准（acceptanceCriteria）");
    const deadline = p.deadline === null ? null : parseDeadline(p.deadline, d.now);
    if (p.basedOnWorkOrderId) checkBasedOn(d, p.basedOnWorkOrderId);
    const old = oldSessionProblem(d, to);
    if (old) reject("invalid_state", old);
    // 每个总 Dot 每小时最多下 settings.dots.workOrdersPerHour 张（m2-spec 3.5 防来回）。
    const perHour = d.settings().dots.workOrdersPerHour;
    const recent = d.find("workOrders", { issuerDotId: chief.id }, { orderBy: "createdAt", desc: true, limit: perHour });
    if (hourlyLimitHit(d, recent, perHour)) reject("limit_exceeded", `这一小时已经下了 ${perHour} 张任务单，先等已下的单有结果再下`);

    const trigger = triggerOf(d, cmd);
    const id = d.newId("workOrder");
    const wo = d.put(
      "workOrders",
      newWorkOrderRecord({
        id,
        dotId: to.id,
        origin: "dot",
        issuerDotId: chief.id,
        trigger,
        title,
        description: p.description,
        acceptanceCriteria: p.acceptanceCriteria,
        decisionsNeeded: p.decisionsNeeded,
        refs: p.refs,
        deadline,
        dedupeKey: p.dedupeKey,
        basedOnWorkOrderId: p.basedOnWorkOrderId,
        executionPolicy: newExecutionPolicy(d, to.id, p.basedOnWorkOrderId),
        status: "submitted",
        plan: [],
        createdAt: d.now,
        updatedAt: d.now,
        // 花费预算（m5-spec 6.7）：总 Dot 下单时可以设；Dot 不能调高，只有你能（work_order.set_budget）。
        budget: { costUsd: p.budgetUsd ?? null, warned: false, reached: false },
      }),
    );
    deliverFromDot(d, to, chief, {
      kind: "work_order",
      text: workOrderBody(wo),
      attrs: {
        work_order: id,
        from_dot: chief.id,
        trigger,
        ...(wo.basedOnWorkOrderId ? { based_on: wo.basedOnWorkOrderId } : {}),
        ...(wo.deadline ? { deadline: wo.deadline } : {}),
        ...(wo.budget.costUsd !== null ? { budget_usd: String(wo.budget.costUsd) } : {}),
      },
    });
    const note = recipientNote(to);
    d.result = { workOrderId: id, status: "submitted", ...(note ? { note } : {}) };
  },
};
