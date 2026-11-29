// SPDX-License-Identifier: GPL-3.0-or-later
// 各种状态统一映射到几种色调，网页上同一种意思用同一种颜色（m1-spec 2.3）。
// 网页只从 contracts 引类型：引它的值会把全部 zod schema 打进包里，所以几个常量在这里另写一份。
import type { AgentPreset, AgentStatus, InfoTaskStatus, WorkOrderStatus } from "@opendots/contracts";

/** 任务单的结束状态（contracts 的 WORK_ORDER_TERMINAL）。 */
export const WORK_ORDER_DONE: readonly WorkOrderStatus[] = ["completed", "partially_completed", "failed", "canceled", "rejected"];

/** 信息搜集任务的结束状态（contracts 的 INFO_TASK_TERMINAL）。 */
export const INFO_TASK_DONE: readonly InfoTaskStatus[] = ["completed", "failed", "stopped", "interrupted"];
/** 你能在网页上停止的信息搜集任务（m2-spec 7.2 的 info.stop）。 */
export const INFO_TASK_STOPPABLE: readonly InfoTaskStatus[] = ["awaiting_approval", "queued", "running"];

/** OpenDots 自己注入的报告服务在 tool_call 条目 tool.server 里的名字（contracts 的 OPENDOTS_TOOL_SERVER）。 */
export const OPENDOTS_TOOL_SERVER = "opendots";
/**
 * 网页当成平台服务显示的全部名字（m5-spec 13.3）：M5 之前的 opendots，
 * 加上 contracts 的 PLATFORM_MCP_SERVER_NAMES（opendots_agent、opendots_dot、opendots）。
 */
export const PLATFORM_TOOL_SERVERS: readonly string[] = [OPENDOTS_TOOL_SERVER, "opendots_agent", "opendots_dot"];

/** 工具集的当前版本（contracts 的 TOOLSET_VERSION）；V6 支持电脑任务，V8 的电脑任务可以指定服务器（m7-spec 11.1）。 */
export const TOOLSET_VERSION = 8;
/** 能接总 Dot 的单、消息和交接的最低工具集版本（contracts 的 DOT_WORK_MIN_TOOLSET，m3-spec 5.1）。 */
export const DOT_WORK_MIN_TOOLSET = 2;

/**
 * 会话的工具集是旧版（M1 留下的）：总 Dot 不能给它下单、发消息，也不能把 Agent 交给它接管，要新开会话。
 * 和 DOT_WORK_MIN_TOOLSET 比，不和 TOOLSET_VERSION 比：M2 的会话（第 2 版）照常能接活（m3-spec 5.1）。没有会话的按新会话算。
 */
export function isOldToolset(toolsetVersion: number | null | undefined): boolean {
  return typeof toolsetVersion === "number" && toolsetVersion < DOT_WORK_MIN_TOOLSET;
}

/** 保留 V5 之前会话的工具升级提醒；V6 的电脑任务升级单独提示。没有会话的按新会话算。 */
export function lacksMemoryTools(toolsetVersion: number | null | undefined): boolean {
  return typeof toolsetVersion === "number" && toolsetVersion < 5;
}

export function lacksHostTools(toolsetVersion: number | null | undefined): boolean {
  return typeof toolsetVersion === "number" && toolsetVersion < 6;
}

export function lacksSkillTools(toolsetVersion: number | null | undefined): boolean {
  return typeof toolsetVersion === "number" && toolsetVersion < 7;
}

/**
 * "未挂任务单的 Agent"（m2-spec 2.3、3.3、6.3，8.1 的 untracked=1）：交给 Dot 接管（takenOverAt 有值）、还没挂任务单、没归档。
 * Dot 自己没挂任务单就派的（和 M1 留下的）不算。条件照抄 core 的 isUntrackedAgent（core/src/board.ts）：
 * 网页只依赖 contracts，不能引 core。服务端 GET /agents?untracked=1、层级图的 untracked（server/src/http/reads.ts）、
 * 状态板、Dot 的 agent_list 都是这个条件。网页上用到这个说法的地方都调它：列表缓存的本地匹配（cacheUpdates.ts）、
 * 层级图修补、Dot 页右栏、Agent 列表和详情。以后定义变了，这里跟着 core 改。
 * dotId、workOrderId、takenOverAt 缺了（不完整的快照）按 null 算：没有 takenOverAt 的不算。
 */
export function isUntrackedAgent(a: { dotId?: string | null; workOrderId?: string | null; takenOverAt?: string | null; status?: string }): boolean {
  return typeof a.dotId === "string" && typeof a.takenOverAt === "string" && (a.workOrderId ?? null) === null && a.status !== "archived";
}

/** 预设的权限高低（contracts 的 PRESET_RANK）：权限只能逐层收紧（D-45）。 */
export const PRESET_RANK: Record<AgentPreset, number> = { read_only: 0, ask: 1, workspace_write: 2, full_access: 3 };

/**
 * 可以直接归档的 Agent（m2-spec 6.4，core 的 agent.archive）：空闲的（AGENT_RESUMABLE_IDLE）当场归档；
 * 排队中、额度受限的先停下再归档（D-173），有进程的停下后才归档。
 */
const AGENT_ARCHIVABLE: readonly AgentStatus[] = ["idle", "completed", "interrupted", "failed", "stopped", "queued", "limited"];

/**
 * 能不能归档；不能时返回原因（和 core 的 agent.archive 拒绝的情形一致：已归档、正在停止而且没超时、还占着并发名额）。
 * 停止超时的（stopping.timedOut，已经不占名额）可以归档：core 记下待归档、再结束一次进程树，返回 status=stopping，停下后自动归档。
 * 已经记着待归档（archivePending）的不再让你点：停下后本来就会归档，再点一次 core 也只回 status=stopping、什么都不做；
 * 没超时、记着待归档的（归档排队中、额度受限的 Agent 时它还有进程要停）也说"停下后自动归档"，不说"等它停下后再归档"。
 */
export function agentArchiveBlock(a: { status: AgentStatus; stopping?: { timedOut?: boolean } | null; archivePending?: boolean }): string | null {
  const s = a.status;
  if (s === "archived") return "已经归档了";
  if (AGENT_ARCHIVABLE.includes(s)) return null;
  if (s === "stopping") {
    // 已经记着待归档的（停止超时后归档过一次，或者排队中、额度受限的归档时还有进程要停）：停下后自动归档，不用再点。
    if (a.archivePending) return "已经要求归档了：停下后自动归档";
    return a.stopping?.timedOut ? null : "正在停止：等它停下后再归档";
  }
  return "它正在占用名额，先停止再归档";
}

/** agent.archive 的结果（core 回 { agentId, status }）：status 是 stopping 表示还在停下，停下后才归档。 */
export function archiveResultNote(result: unknown): string | null {
  const status = typeof result === "object" && result !== null ? (result as { status?: unknown }).status : undefined;
  return status === "stopping" ? "它还在停下，停下后自动归档" : null;
}

/**
 * 归档结果的提示什么时候还显示：只在它还在停下的时候。停下归档了、或者归档后又重新打开了，
 * 那句"停下后自动归档"就过时了，不能再挂着。
 */
export function archiveNoteShown(note: string | null, status: AgentStatus): string | null {
  return note !== null && status === "stopping" ? note : null;
}

/** 可以直接给 Agent 发消息的状态（4.9 表：stopping、archived 拒绝）。 */
export function agentAcceptsMessages(s: AgentStatus): boolean {
  return s !== "stopping" && s !== "archived";
}

/** 这一轮正在进行，可以中断。 */
export function agentInterruptible(s: AgentStatus): boolean {
  return s === "running" || s === "waiting";
}

/** 可以停止：还没停、也没归档。 */
export function agentStoppable(s: AgentStatus): boolean {
  return s !== "stopped" && s !== "stopping" && s !== "archived";
}

export const AGENT_STATUSES: readonly AgentStatus[] = [
  "queued",
  "starting",
  "running",
  "waiting",
  "finishing",
  "idle",
  "completed",
  "limited",
  "stopping",
  "stopped",
  "interrupted",
  "failed",
  "archived",
];

export type Tone = "active" | "wait" | "ok" | "warn" | "bad" | "muted";

const TONES: Record<string, Tone> = {
  // 正在进行
  running: "active",
  starting: "active",
  finishing: "active",
  creating: "active",
  initializing: "active",
  working: "active",
  in_progress: "active",
  preparing: "active",
  checking: "active",
  applying: "active",
  // 在等
  queued: "wait",
  awaiting_approval: "wait",
  waiting: "wait",
  pending: "wait",
  submitted: "wait",
  input_required: "wait",
  proposed: "wait",
  held: "wait",
  answered: "wait",
  unread: "wait",
  // 正常
  idle: "ok",
  completed: "ok",
  ready: "ok",
  passed: "ok",
  merged: "ok",
  done: "ok",
  approved: "ok",
  resolved: "ok",
  delivered: "ok",
  active: "ok",
  // 需要留意
  paused: "warn",
  limited: "warn",
  stopping: "warn",
  context_full: "warn",
  partially_completed: "warn",
  blocked: "warn",
  timed_out: "warn",
  // 出错
  error: "bad",
  failed: "bad",
  init_failed: "bad",
  conflicted: "bad",
  check_failed: "bad",
  rejected: "bad",
  declined: "bad",
  // 结束、不再活动
  stopped: "muted",
  archived: "muted",
  removing: "muted",
  removed: "muted",
  interrupted: "muted",
  cancelled: "muted",
  canceled: "muted",
  expired: "muted",
  superseded: "muted",
  skipped: "muted",
  dropped: "muted",
  ended: "muted",
  read: "muted",
};

export function statusTone(status: string): Tone {
  return TONES[status] ?? "muted";
}

/**
 * 界面重做后的状态点（8px 圆点，base.css 的 .st-*）：颜色只表达状态。
 * run 绿 = 正在进行；wait 琥珀 = 等你（审批、补充、暂停、上下文满）；err 红 = 出错；idle 灰 = 空闲、已结束；todo 空心灰 = 待接受、排队。
 */
export type DotKind = "run" | "wait" | "err" | "idle" | "todo";

const DOT_OVERRIDES: Record<string, DotKind> = {
  submitted: "todo",
  queued: "todo",
  // 结束了、不用你管的：灰
  partially_completed: "idle",
  stopping: "idle",
  answered: "idle",
  timed_out: "err",
};

const TONE_DOT: Record<Tone, DotKind> = { active: "run", wait: "wait", ok: "idle", warn: "wait", bad: "err", muted: "idle" };

export function statusDotKind(status: string): DotKind {
  return DOT_OVERRIDES[status] ?? TONE_DOT[statusTone(status)];
}

/**
 * Dot 在导航里的状态点（侧栏头像、对话页顶栏、层级图、设置里的 Dot 列表都用它，README 第 5 条）。
 * Dot 自己的 status 大多时候是 idle（这一轮做完就空闲），只看它导航里全是灰点；所以把它名下的事算进来：
 * - err 红：Dot 出错，或者被失控保护停下（暂停原因不是"你暂停的"）；
 * - wait 琥珀：有等你回复的请求归在它名下（审批、提问都算）；你暂停的、上下文满了的也在等你；
 * - run 绿：Dot 正在跑一轮，或者它名下有 Agent 正在跑；
 * - idle 灰：别的情况。
 * requests 只传还在等的（GET /requests?status=pending）。
 */
export function dotDisplayKind(
  dot: { id: string; status: string; pauseReason?: string | null },
  agents: readonly { dotId?: string | null; status: string }[],
  requests: readonly { dotId?: string | null }[],
): DotKind {
  if (dot.status === "error") return "err";
  if (dot.status === "paused" && dot.pauseReason && dot.pauseReason !== "user") return "err";
  if (requests.some((r) => r.dotId === dot.id)) return "wait";
  if (dot.status === "paused" || dot.status === "context_full") return "wait";
  if (dot.status === "running") return "run";
  if (agents.some((a) => a.dotId === dot.id && statusDotKind(a.status) === "run")) return "run";
  return "idle";
}
