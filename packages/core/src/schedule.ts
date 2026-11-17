// SPDX-License-Identifier: GPL-3.0-or-later
// 排队的 Agent、存着的消息、待送答案、排队的合并、排队的信息搜集：每条命令之后检查一遍（5.1、4.9、6.6，m2-spec 2.4）。
import { accountIdFor, type Agent } from "@opendots/contracts";
import { dotCostOnDay, localDayRange } from "./cost.ts";
import type { Draft } from "./draft.ts";
import { accountLimited, freeSlots, isResumableIdle, setAgent, writeLockFree } from "./handlers/helpers.ts";
import { startInfoTask } from "./handlers/info.ts";
import { LIMIT_RESUME_TEXT, beginTurn, startWithBrief } from "./handlers/lifecycle.ts";
import { MERGE_ACTIVE, startMerge } from "./handlers/workspace.ts";

type Blocker = NonNullable<Agent["queuedReason"]>;

function blocker(d: Draft, a: Agent): Blocker | null {
  if (a.spawnApprovalRequestId) return "spawn_approval";
  const ws = d.get("workspaces", a.workspaceId);
  if (!ws || ws.status !== "ready") return "workspace_not_ready";
  // 只挡同一个条目的 Agent（m4-spec 2.4）：账号按 Agent 所在的条目算。
  if (accountLimited(d, accountIdFor(a.runtimeId))) return "account_limited";
  if (freeSlots(d) <= 0) return "concurrency";
  if (!writeLockFree(d, a)) return "write_lock";
  return null;
}

function hasSomethingToSend(a: Agent): boolean {
  return a.outbox.length > 0 || a.pendingAnswerRequestIds.length > 0;
}

/** 名额、写锁都满足时启动；先来先启动（D-150）。 */
function startAgents(d: Draft): void {
  const queued = d.find("agents", { status: "queued" }, { orderBy: "queuedAt" });
  const resting = d
    .find("agents", { status: ["idle", "completed", "interrupted", "failed", "stopped"] })
    .filter((a) => hasSomethingToSend(a) && !a.archivePending)
    .sort((x, y) => (x.updatedAt < y.updatedAt ? -1 : x.updatedAt > y.updatedAt ? 1 : 0));
  for (const a0 of [...queued, ...resting]) {
    const a = d.get("agents", a0.id)!;
    if (a.status !== "queued" && !(isResumableIdle(a.status) && hasSomethingToSend(a))) continue;
    if (a.status === "failed") {
      const ws = d.get("workspaces", a.workspaceId);
      if (ws?.status === "init_failed") continue;
    }
    if (a.status === "queued" && a.pendingIntent === "send" && !hasSomethingToSend(a)) {
      // 排队是为了发消息，消息已经没了（比如重启清空了待发列表，5.8 第 3 步）：退回原来的状态，不自动开新一轮。
      setAgent(d, a.id, { status: a.queuedFrom ?? "idle", queuedReason: null, pendingIntent: null, queuedAt: null, queuedFrom: null });
      continue;
    }
    const b = blocker(d, a);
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
  }
}

/** 插话（4.9）：running 且进程在时，把 steer 方式的消息和待送答案合成一次 agent.steer。同一轮里每条只插一次。 */
function steerAgents(d: Draft): void {
  const windowMs = d.settings().executor.steerMergeWindowMs;
  for (const a of d.find("agents", { status: "running", sessionLoaded: true })) {
    if (!a.currentTurnId) continue;
    // 不能中途插话的（m4-spec 6.2）：消息在 agent.message.send 里已经改成排队，待送答案也等这一轮结束、随新一轮发出。
    if (a.capabilities.turns.steering === "none") continue;
    const steerMsgs = a.outbox.filter((m) => m.mode === "steer");
    if (steerMsgs.length === 0 && a.pendingAnswerRequestIds.length === 0) continue;
    const tried = new Set<string>();
    // 还在等合并窗口的插话：新的这条用同一个执行时间，执行器会把它们合成一次（4.4）。
    let pendingAt: string | null = null;
    for (const rec of d.effects({ queueKey: `agent:${a.id}`, type: ["agent.steer"], status: ["pending", "running", "succeeded", "failed"] })) {
      if (rec.body.type !== "agent.steer" || rec.body.payload.turnId !== a.currentTurnId) continue;
      for (const id of rec.body.payload.outboxIds) tried.add(id);
      if (rec.status === "pending" && rec.availableAt > d.now && (pendingAt === null || rec.availableAt < pendingAt)) pendingAt = rec.availableAt;
    }
    const msgs = steerMsgs.filter((m) => !tried.has(m.id));
    const answers = a.pendingAnswerRequestIds.filter((id) => !tried.has(id)).map((id) => d.get("requests", id)).filter((r) => !!r && r.status === "answered");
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
 * 和 Codex 的名额分开计（D-61）。发起它的 Dot 暂停（含日花费到上限的自动暂停，3.7）或出错时不启动，
 * 跳过它、照样启动后面别的 Dot 的；等它恢复，下一条命令再看。
 * 设了日花费上限、这个 Dot 今天已经花到上限的也不启动（3.7）：自动暂停要等 DotRuntime 提交，崩溃重启前没来得及暂停、
 * 或者 Dot 正在跑一轮（这时不当场暂停）的，排着的任务也不会先跑起来。留在 queued，等你恢复它或者第二天。
 * 这里只挡住，不暂停（决策函数里不知道 Dot 是不是正在跑一轮）；"暂停并通知你"由 server 那边补上，和挡住成对
 * （第三轮审查 core-cap-1）：DotRuntime 这一轮花到上限时（抽水结束）、名额空出来时、改了设置时、启动对齐之后，
 * 有排着的任务的 Dot 查一次日花费，到了就提交 dot.pause(daily_cost)（见 server 的 DotRuntime.noteInfoCost）。
 */
function startInfoTasks(d: Draft): void {
  const max = d.settings().info.maxConcurrent;
  let running = d.find("infoTasks", { status: "running" }).length;
  if (running >= max) return;
  const atCap = dailyCostCap(d);
  for (const t of d.find("infoTasks", { status: "queued" }, { orderBy: "createdAt" })) {
    if (running >= max) return;
    const dot = d.get("dots", t.dotId);
    if (!dot || dot.status === "paused" || dot.status === "error") continue;
    if (atCap(dot.id)) continue;
    startInfoTask(d, t.id);
    running++;
  }
}

/**
 * 某个 Dot 今天的花费到没到 settings.runaway.dailyCostUsd（3.7）。和 DotRuntime 的 costToday 用同一个 dotCostOnDay，
 * "今天"用命令的时间（d.now）换算成本地 0 点到次日 0 点，不读时钟；在跑的那一轮还没记下的花费这里看不到，
 * 由 DotRuntime 发下一次请求前自己查。没设上限的不算。同一遍里每个 Dot 只算一次：这一遍启动的任务还没有用量，不改变结果。
 * 只对花费求和（StateView.sum，第三轮审查 storage-1），不读出行；用到时才算：没有空名额时、Dot 暂停或出错时都不求和。
 */
function dailyCostCap(d: Draft): (dotId: string) => boolean {
  const daily = d.settings().runaway.dailyCostUsd;
  if (daily === null) return () => false;
  const today = localDayRange(Date.parse(d.now));
  const seen = new Map<string, boolean>();
  return (dotId) => {
    let hit = seen.get(dotId);
    if (hit === undefined) {
      hit = dotCostOnDay(d, dotId, today) >= daily;
      seen.set(dotId, hit);
    }
    return hit;
  };
}

export function schedule(d: Draft): void {
  startAgents(d);
  steerAgents(d);
  startMerges(d);
  startInfoTasks(d);
}
