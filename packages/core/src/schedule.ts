// SPDX-License-Identifier: GPL-3.0-or-later
// 排队的 Agent、存着的消息、待送答案、排队的合并、排队的信息搜集：每条命令之后检查一遍（5.1、4.9、6.6，m2-spec 2.4）。
import { AGENT_HOLDS_SLOT, WORK_ORDER_TERMINAL, accountIdFor, type Agent, type AgentTurn } from "@opendots/contracts";
import { agentMetered, anyCapConfigured, capStatus, totalCapStatus } from "./cost.ts";
import { dispatchWorkflowOperations } from "./handlers/workflow.ts";
import { workflowAgentProblem, workflowWorkspaceBlocker } from "./handlers/workflow-state.ts";
import type { Draft } from "./draft.ts";
import { hostWriteBlockers, idleHostWritersToSuspend } from "./host-write.ts";
import { noSandboxLevelProblem, staleSpawnReason } from "./handlers/agent.ts";
import { workOrderBudgetReached } from "./handlers/budget.ts";
import { maybeRepair } from "./managed-repair.ts";
import { managedAgentProblem } from "./handlers/goals.ts";
import { accountLimited, freeSlots, isResumableIdle, setAgent, slotsInUse, writeLockFree } from "./handlers/helpers.ts";
import { startInfoTask } from "./handlers/info.ts";
import { LIMIT_RESUME_TEXT, beginTurn, startWithBrief } from "./handlers/lifecycle.ts";
import { platformPaused, userActedInThisPause } from "./handlers/platform.ts";
import { MERGE_ACTIVE, startMerge } from "./handlers/workspace.ts";

type Blocker = NonNullable<Agent["queuedReason"]>;

/**
 * 花费上限、任务单预算（m5-spec 6.5、6.7）：同一遍调度里，每个 Dot（没有 Dot 的算一个"平台"）、每张任务单只求一次和。
 * "今天""这个月"用命令的时间（d.now）换算，不读时钟。没设任何上限、预算时一次查询都不做（不变量 16）。
 */
interface CostMemo {
  capped(dotId: string | null): boolean;
  woReached(workOrderId: string): boolean;
}

function costMemo(d: Draft): CostMemo {
  const nowMs = Date.parse(d.now);
  const caps = new Map<string, boolean>();
  const wos = new Map<string, boolean>();
  return {
    capped(dotId) {
      const key = dotId ?? "";
      let v = caps.get(key);
      if (v === undefined) {
        v = dotId ? capStatus(d, dotId, nowMs) !== null : totalCapStatus(d, nowMs) !== null;
        caps.set(key, v);
      }
      return v;
    },
    woReached(id) {
      let v = wos.get(id);
      if (v === undefined) {
        v = workOrderBudgetReached(d, id);
        wos.set(id, v);
      }
      return v;
    },
  };
}

/**
 * 有计量的 Agent 被花费上限挡住（cost_cap）或者任务单预算到了（work_order_budget）：新派出、新一轮、发消息都排队，不丢、不转 failed。
 * 不计量的（订阅、登录方式不明）不受影响。
 */
function costBlocker(d: Draft, a: Agent, memo: CostMemo): Blocker | null {
  const settings = d.settings();
  const dot = a.dotId ? d.get("dots", a.dotId) : null;
  const capOn = anyCapConfigured(settings, dot);
  const wo = a.workOrderId ? d.get("workOrders", a.workOrderId) : null;
  const woOn = !!wo && wo.budget.costUsd !== null && !WORK_ORDER_TERMINAL.includes(wo.status);
  if (!capOn && !woOn) return null;
  if (!agentMetered(d, a, d.now)) return null;
  if (capOn && memo.capped(a.dotId)) return "cost_cap";
  if (woOn && memo.woReached(wo.id)) return "work_order_budget";
  return null;
}

/**
 * 全局暂停（m6-spec 4.7 第 5 点，platform_paused）：排队的 Agent 不启动，平台不给 Agent 发待发列表里的消息、不开新的一轮。
 * 挡在决策函数里（和花费上限同一处），不挡在效果执行器：重放结果一样。
 * 你在这一次暂停期间直接对它做的事（你发消息、你回答它的提问、你新建它）照常：处理那条命令时在 Agent 上记下暂停的编号
 * （platform.ts 的 markUserActedInPause），这里只认编号相同的、而且还有你的东西要送的（hasUserWork），不比时间；
 * 开了一轮就清掉（startAgents），之后 Dot 发的、平台自己续跑的（额度恢复、提问过期）照样等继续以后。
 */
function platformBlocker(d: Draft, a: Agent): Blocker | null {
  const paused = platformPaused(d);
  if (!paused || (userActedInThisPause(paused, a) && hasUserWork(d, a))) return null;
  return "platform_paused";
}

/**
 * 还有你的东西要送：你发的待发消息、你回答的待送答案、你建的 Agent 还没发的简报。记号在、但你的都已经插话送进去了的，
 * 只剩 Dot 的不开新的一轮。
 */
function hasUserWork(d: Draft, a: Agent): boolean {
  if (a.outbox.some((m) => m.from === "user")) return true;
  if (a.pendingAnswerRequestIds.some((id) => d.get("requests", id)?.answeredBy === "user")) return true;
  return a.pendingIntent === "start" && !a.briefSent && a.createdBy === "user";
}

/** 暂停期间凭你的操作放行了一次（开了一轮）：清掉记号（下一次还得是你再做点什么）。 */
function consumePauseExemption(d: Draft, agentId: string): void {
  if (!platformPaused(d)) return;
  const a = d.get("agents", agentId);
  if (a?.userActedInPause) setAgent(d, agentId, { userActedInPause: null });
}

function blocker(d: Draft, a: Agent, memo: CostMemo): Blocker | null {
  if (managedAgentProblem(d, a, d.now)) return "workflow_stage";
  if (a.spawnApprovalRequestId) return "spawn_approval";
  if (workflowAgentProblem(d, a, d.now)) return "workflow_stage";
  if (a.workspaceId && workflowWorkspaceBlocker(d, a.workspaceId, a.workflowId)) return "workflow_stage";
  // 会话没加载、但还有进程记录在跑（没确认清掉）：远端的写"等机器连上"（m7-spec 4.6 第 7 条），本机的照旧。
  const unconfirmed = a.sessionLoaded ? [] : d.find("processes", { agentId: a.id, status: "running" });
  if (unconfirmed.length > 0) return unconfirmed.some((p) => p.machineId !== null) ? "machine_unavailable" : "host_write_lock";
  // 机器没连上（连不上、身份变了等你确认、指纹变了……）：不派活（m7-spec 2.5、3.5）。机器记录不在的同样等着，绝不落到本机。
  if (a.machineId && d.get("machines", a.machineId)?.link.state !== "ready") return "machine_unavailable";
  if (a.executionKind !== "host") {
    const ws = a.workspaceId ? d.get("workspaces", a.workspaceId) : null;
    if (!ws || ws.status !== "ready") return "workspace_not_ready";
  }
  // 只挡同一个条目的 Agent（m4-spec 2.4）：账号按 Agent 所在的条目算。
  if (accountLimited(d, accountIdFor(a.runtimeId))) return "account_limited";
  // 全局暂停放在花费上限前面：两种都挡着时排队原因写暂停（你刚做的、管得最宽的那个），也省得求和。继续以后下一遍调度重新判断。
  const platform = platformBlocker(d, a);
  if (platform) return platform;
  const cost = costBlocker(d, a, memo);
  if (cost) return cost;
  if (freeSlots(d) <= 0) return "concurrency";
  const projectLimit = d.settings().maxConcurrentAgentsPerProject;
  const projectId = a.workspaceId ? d.get("workspaces", a.workspaceId)?.projectId : null;
  if (projectLimit != null && projectId) {
    d.scheduling.maxConcurrentAgentsPerProject = projectLimit;
    const active = d.find("agents", { status: [...AGENT_HOLDS_SLOT] })
      .filter(other => other.id !== a.id && !(other.status === "stopping" && other.stopping?.timedOut) &&
        other.workspaceId && d.get("workspaces", other.workspaceId)?.projectId === projectId);
    if (active.length >= projectLimit) return "concurrency";
  }
  if (a.executionKind === "host") {
    // 电脑任务的并发按机器各算（m7-spec 11.2）：本机看设置里的上限，服务器看机器设置里的（默认 1）。
    const machineId = a.machineId ?? null;
    const activeHosts = d.find("agents", { executionKind: "host" }).filter((x) => x.id !== a.id && (x.machineId ?? null) === machineId && AGENT_HOLDS_SLOT.includes(x.status) &&
      !(x.status === "stopping" && x.stopping?.timedOut && d.find("processes", { agentId: x.id, status: "running" }).length === 0));
    const limit = machineId ? (d.get("machines", machineId)?.settings.maxConcurrentHostAgents ?? 1) : d.settings().maxConcurrentHostAgents;
    if (!machineId) d.scheduling.maxConcurrentHostAgents = limit;
    if (activeHosts.length >= limit) return "host_concurrency";
  }
  // 服务器上的 Codex 等这台机器的沙箱探测完（m7-spec 8.3）：没探测完不知道能不能用沙箱，也就不知道是不是只能完全访问、要不要写明风险的批准。
  if (a.machineId && a.driver === "codex" && (d.get("machines", a.machineId)?.facts?.sandbox ?? null) === null) return "machine_unavailable";
  if (!writeLockFree(d, a)) return "write_lock";
  if (hostWriteBlockers(d, a).length > 0) return "host_write_lock";
  if (a.executionKind === "host") {
    const env = a.hostEnvironment;
    if (!env || env.state !== "ready") {
      if (env?.state === "preparing" && d.effects({ queueKey: `agent:${a.id}`, status: ["pending", "running"], type: ["agent.environment.prepare", "agent.environment.clean"] }).length === 0) {
        d.effect({ type: "agent.environment.prepare", payload: { agentId: a.id, environmentGeneration: env.generation } });
      }
      return "host_environment";
    }
  }
  return null;
}

function hasSomethingToSend(a: Agent): boolean {
  return a.outbox.length > 0 || a.pendingAnswerRequestIds.length > 0;
}

// A managed dispatch pays for its brief. Only an approved workflow operation may use the
// general queue again. A one-shot repair is started separately by maybeRepair.
function allowManagedQueue(d: Draft, a: Agent) {
  if (!a.workOrderId || !d.get("workOrders", a.workOrderId)?.managed) return true;
  if (a.status === "queued" && a.pendingIntent === "start" && !a.briefSent && !a.turnCount) return true;
  const flow = a.workflowId && d.get("workflows", a.workflowId);
  const op = flow && flow.operations.find(o => o.id === flow.activeOperationId);
  if (op && op.id === a.workflowOperationId && op.agentId === a.id && op.status === "queued" &&
      !op.turnIds.length && a.outbox.some(m => m.mode === "queue" && m.from === "dot")) return true;
  // Approval feedback is audited on the original request. It may steer a live turn only.
  for (const e of d.effects({ queueKey: "agent:" + a.id, type: ["agent.steer"], status: ["pending"] })) d.cancelEffect(e);
  for (const id of a.pendingAnswerRequestIds) {
    const r = d.get("requests", id);
    if (r?.agentId === a.id && r.status === "answered")
      d.put("requests", { ...r, status: "expired", responseCapability: "not_resumable",
        notResumableReason: "未能在受管轮次中送达，请修订任务后重新确认", resolvedAt: d.now });
  }
  setAgent(d, a.id, { outbox: [], pendingAnswerRequestIds: [], ...(a.status === "queued" && {
    status: a.queuedFrom ?? "idle", pendingIntent: null, queuedReason: null, queuedFrom: null, queuedAt: null,
  }) });
  return false;
}

/** One FIFO per Dot and work object, rotated by the last durable turn start.
 * Only the small candidate set is read; no in-memory cursor is lost on restart.
 * Older unserved work wins ties, and blocked flows do not block unrelated work. */
export function fairAgentOrder(d: Draft, rows: readonly Agent[]): Agent[] {
  if (rows.length < 2) return [...rows];
  const recent = new Map<string, AgentTurn[]>();
  const groups = new Map<string, { rows: Agent[]; served: string; dotServed: string; at: string }>();
  for (const agent of rows) {
    const dotKey = agent.dotId ?? "user";
    // A bounded durable window gives forgotten/long-waiting work an aging boost.
    // Do not issue a query for every historical work order in a large queue.
    let turns = recent.get(dotKey);
    if (!turns) {
      turns = d.find("agentTurns", { dotId: agent.dotId }, { orderBy: "startedAt", desc: true, limit: 32 });
      recent.set(dotKey, turns);
    }
    const position = (turn: AgentTurn | undefined) => turn ? turn.startedAt + ":" + turn.id : "";
    const key = JSON.stringify([dotKey, agent.workOrderId ?? agent.id]);
    const group = groups.get(key) ?? { rows: [],
      served: position(turns.find(turn => agent.workOrderId ? turn.workOrderId === agent.workOrderId : turn.agentId === agent.id)),
      dotServed: position(turns[0]), at: agent.queuedAt ?? agent.updatedAt };
    group.rows.push(agent);
    groups.set(key, group);
  }
  const buckets = [...groups.entries()].sort(([ak, a], [bk, b]) =>
    a.dotServed.localeCompare(b.dotServed) || a.served.localeCompare(b.served) || a.at.localeCompare(b.at) || ak.localeCompare(bk));
  // Each dequeue appends at most one work object and one Dot. In particular
  // thousands of distinct orders on the same Dot must not rescan the backlog.
  type Flow = { rows: Agent[]; next: number };
  const dots = new Map<string, { flows: Flow[]; next: number }>();
  for (const [, group] of buckets) {
    const key = group.rows[0]!.dotId ?? "user";
    const dot = dots.get(key) ?? { flows: [] as Flow[], next: 0 };
    dot.flows.push({ rows: group.rows, next: 0 });
    dots.set(key, dot);
  }
  const ready = [...dots.values()];
  const out: Agent[] = [];
  for (const dot of ready) {
    const flow = dot.flows[dot.next++]!;
    out.push(flow.rows[flow.next++]!);
    if (flow.next < flow.rows.length) dot.flows.push(flow);
    if (dot.next < dot.flows.length) ready.push(dot);
  }
  return out;
}

/** Existing admission checks still own budgets, capabilities and write locks. */
function startAgents(d: Draft): void {
  dispatchWorkflowOperations(d);
  // Suspending idle sessions preserves their native thread; their process records
  // continue to block exclusive work until process.exited confirms the tree is gone.
  for (const a of idleHostWritersToSuspend(d)) {
    if (!d.effects({ queueKey: `agent:${a.id}`, type: ["agent.close_idle"], status: ["pending", "running", "succeeded", "failed"] }).some((e) => e.body.type === "agent.close_idle" && e.body.payload.generation === a.generation)) {
      d.effect({ type: "agent.close_idle", payload: { agentId: a.id, generation: a.generation } });
    }
  }
  const memo = costMemo(d);
  const queued = d.find("agents", { status: "queued" }, { orderBy: "queuedAt" });
  const resting = d.pendingRestingAgents()
    .filter(a => !a.archivePending)
    .sort((x, y) => (x.updatedAt < y.updatedAt ? -1 : x.updatedAt > y.updatedAt ? 1 : 0));
  const waiting = [...queued, ...resting];
  // Sorting is not an admission decision. freeSlots records actual consumption
  // of a settings value, so only call it inside blocker after earlier gates.
  const rotate = waiting.length > 1 && d.settings().maxConcurrentAgents > slotsInUse(d);
  for (const a0 of rotate ? fairAgentOrder(d, waiting) : waiting) {
    const a = d.get("agents", a0.id)!;
    if (a.status !== "queued" && !(isResumableIdle(a.status) && hasSomethingToSend(a))) continue;
    if (!allowManagedQueue(d, a)) continue;
    if (a.status === "failed") {
      const ws = a.workspaceId ? d.get("workspaces", a.workspaceId) : null;
      if (ws?.status === "init_failed") continue;
    }
    if (a.status === "queued" && a.pendingIntent === "send" && !hasSomethingToSend(a)) {
      // 排队是为了发消息，消息已经没了（比如重启清空了待发列表，5.8 第 3 步）：退回原来的状态，不自动开新一轮。
      setAgent(d, a.id, { status: a.queuedFrom ?? "idle", queuedReason: null, pendingIntent: null, queuedAt: null, queuedFrom: null });
      continue;
    }
    // 没有沙箱的服务器上还没开始、又不是完全访问的 Codex（m7-spec 8.3）：holdNoSandboxSpawns 已经转成 failed，存着的消息不拿去开会话
    if (noSandboxLevelProblem(d, a)) continue;
    if (a.executionKind === "host") {
      const why = staleSpawnReason(d, a);
      if (why) {
        setAgent(d, a.id, { status: "failed", failReason: why, queuedReason: null, pendingIntent: null });
        continue;
      }
    }
    const b = blocker(d, a, memo);
    if (b) {
      if (a.status === "queued") {
        if (a.queuedReason !== b) setAgent(d, a.id, { queuedReason: b });
      } else {
        // 存着消息但现在开不了：排队，名额空了再发（4.9）。
        setAgent(d, a.id, { status: "queued", queuedReason: b, pendingIntent: "send", queuedAt: d.now, queuedFrom: a.status });
      }
      continue;
    }
    const intent = a.status === "queued" ? (a.pendingIntent ?? "send") : "send";
    if (intent === "start" && !a.briefSent) startWithBrief(d, a.id);
    else if (intent === "limit_resume") beginTurn(d, a.id, "limit_resume", LIMIT_RESUME_TEXT);
    else beginTurn(d, a.id, a.outbox.length === 0 && a.pendingAnswerRequestIds.length > 0 ? "answer" : "message", null);
    consumePauseExemption(d, a.id);
  }
}

/** 插话（4.9）：running 且进程在时，把 steer 方式的消息和待送答案合成一次 agent.steer。同一轮里每条只插一次。 */
function steerAgents(d: Draft): void {
  const windowMs = d.settings().executor.steerMergeWindowMs;
  // 全局暂停期间（m6-spec 4.7 第 5 点）只在你这一次暂停里直接对它做过事时插，而且只插你发的话、你回答的提问；
  // 别的（Dot 暂停那一刻还在路上的工具调用发的）留在待发列表里，这一轮被打断以后随继续以后的新一轮发出，不插进正在被打断的这一轮。
  const paused = platformPaused(d);
  for (const a of d.steeringAgents()) {
    if (!a.currentTurnId) continue;
    // 不能中途插话的（m4-spec 6.2）：消息在 agent.message.send 里已经改成排队，待送答案也等这一轮结束、随新一轮发出。
    if (a.capabilities.turns.steering === "none") continue;
    if (paused && !userActedInThisPause(paused, a)) continue;
    const steerMsgs = a.outbox.filter((m) => m.mode === "steer" && (!paused || m.from === "user"));
    const answerIds = paused ? a.pendingAnswerRequestIds.filter((id) => d.get("requests", id)?.answeredBy === "user") : a.pendingAnswerRequestIds;
    if (steerMsgs.length === 0 && answerIds.length === 0) continue;
    const tried = new Set<string>();
    // 还在等合并窗口的插话：新的这条用同一个执行时间，执行器会把它们合成一次（4.4）。
    let pendingAt: string | null = null;
    for (const rec of d.effects({ queueKey: `agent:${a.id}`, type: ["agent.steer"], status: ["pending", "running", "succeeded", "failed"] })) {
      if (rec.body.type !== "agent.steer" || rec.body.payload.turnId !== a.currentTurnId) continue;
      for (const id of rec.body.payload.outboxIds) tried.add(id);
      if (rec.status === "pending" && rec.availableAt > d.now && (pendingAt === null || rec.availableAt < pendingAt)) pendingAt = rec.availableAt;
    }
    const msgs = steerMsgs.filter((m) => !tried.has(m.id));
    const answers = answerIds.filter((id) => !tried.has(id)).map((id) => d.get("requests", id)).filter((r) => !!r && r.status === "answered");
    if (msgs.length === 0 && answers.length === 0) continue;
    const parts: string[] = [];
    for (const r of answers) {
      const resp = r!.response as { text?: string | null; optionId?: string | null } | null;
      const ans = resp?.text ?? r!.options.find((o) => o.id === resp?.optionId)?.label ?? resp?.optionId ?? "";
      parts.push(`【你之前的提问】${r!.body}\n【回答（来自${r!.answeredBy === "user" ? "用户" : "Dot"}）】${ans}`);
    }
    for (const m of msgs) parts.push(m.from === "user" ? `【用户】${m.text}` : m.text);
    const availableAt = pendingAt ?? new Date(Date.parse(d.now) + windowMs).toISOString();
    d.effect(
      {
        type: "agent.steer",
        payload: { agentId: a.id, turnId: a.currentTurnId, text: parts.join("\n\n"), outboxIds: [...answers.map((r) => r!.id), ...msgs.map((m) => m.id)] },
      },
      { availableAt },
    );
    // 插话不清记号：插话没送成（这一轮先结束了）的还留在待发列表里，这一轮结束后凭记号随新一轮发出；
    // 送成了的从待发列表里拿掉，只剩 Dot 的时排队判断（hasUserWork）照样挡着。
  }
}

/** 同一个"项目 + 目标分支"一次只处理一个合并（6.6）。 */
function startMerges(d: Draft): void {
  for (const m of d.find("merges", { status: "queued" }, { orderBy: "createdAt" })) {
    const busy = d.find("merges", { projectId: m.projectId, targetBranch: m.targetBranch, status: [...MERGE_ACTIVE] });
    if (busy.length > 0) continue;
    startMerge(d, m.id);
  }
}

/**
 * 排队的信息搜集任务（m2-spec 2.4、4.6）：按 createdAt 先来先启动，在跑的不超过 settings.info.maxConcurrent，
 * 和 Codex 的名额分开计（D-61）。发起它的 Dot 暂停（含花费到上限的自动暂停）或出错时不启动，
 * 跳过它、照样启动后面别的 Dot 的；等它恢复，下一条命令再看。
 * 这个 Dot 到了花费上限（日、月、总三种，m5-spec 6.5，core/cost.ts 的 capStatus）的也不启动：自动暂停要等服务端提交，
 * 崩溃重启前没来得及暂停、或者 Dot 正在跑一轮（这时不当场暂停）的，排着的任务也不会先跑起来。留在 queued，
 * 等你放行、调高上限，或者下一个周期（budget_period）。
 * 这里只挡住，不暂停（决策函数里不知道 Dot 是不是正在跑一轮）；"暂停并通知你"由 server 那边补上，和挡住成对
 * （第三轮审查 core-cap-1；DotRuntime.noteInfoCost、proxy/spend.ts 的 SpendService）。
 * 同一遍里每个 Dot 只算一次：这一遍启动的任务还没有用量，不改变结果。没设上限的不求和；用到时才算。
 * 全局暂停期间一个都不启动（m6-spec 4.7 第 3 点、不变量 10）：发起它的 Dot 多半暂停着，本来就跳过；你单独继续的 Dot、
 * 暂停期间你新建的 Dot 登记的也一样排着，继续以后照常按先来先启动。
 */
function startInfoTasks(d: Draft): void {
  if (platformPaused(d)) return;
  const max = d.settings().info.maxConcurrent;
  d.scheduling["info.maxConcurrent"] = max;
  let running = d.find("infoTasks", { status: "running" }).length;
  if (running >= max) return;
  const memo = costMemo(d);
  for (const t of d.find("infoTasks", { status: "queued" }, { orderBy: "createdAt" })) {
    if (running >= max) return;
    const dot = d.get("dots", t.dotId);
    if (!dot || dot.status === "paused" || dot.status === "error") continue;
    if (anyCapConfigured(d.settings(), dot) && memo.capped(dot.id)) continue;
    startInfoTask(d, t.id);
    running++;
  }
}

export function schedule(d: Draft): void {
  startAgents(d);
  if (d.failedRepairCheck) maybeRepair(d, d.failedRepairCheck, a => blocker(d, a, costMemo(d)));
  steerAgents(d);
  startMerges(d);
  startInfoTasks(d);
}
