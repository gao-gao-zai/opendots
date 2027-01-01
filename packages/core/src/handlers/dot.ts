// SPDX-License-Identifier: GPL-3.0-or-later
import { dotQuotaRaw } from "../quota-snapshot.ts";
import { summaryReplyCurrent } from "./delivery-summary.ts";
import { revokeDeliveryAccess } from "./managed-delivery.ts";
import { goalHandlers } from "./goals.ts";
import { dependenciesReady, hasManagedTurn, managedBinding } from "../managed-context.ts";
// Dot 的命令（2.3、3.2、3.7、3.8）。
import {
  AGENT_NOT_ARCHIVED,
  dotBrainProblem,
  INFO_TASK_ACTIVE,
  WORK_ORDER_OPEN,
  PATROL_MIN_INTERVAL_MIN,
  DEFAULT_SKILL_IDS,
  newSessionBrainFields,
  patrolIntervalProblem,
  toolCheckAckable,
  toolCheckProblemText,
  managedStopIntent,
  type Dot,
  type DotBrain,
  type DotPauseReason,
  type DotSession,
  type ExternalBrain,
  type ModelRef,
  type Request,
} from "@opendots/contracts";
import { validateSessionSkillSnapshot, validateDotSkills } from "./skills-models.ts";
import type { HandlerMap } from "../decide.ts";
import type { Draft } from "../draft.ts";
import { DEFAULT_DOT_BUDGET, budgetOnPause, budgetOnResume, isBudgetPause, isBudgetResume, validateBudgetPatch } from "./budget.ts";
import { holdAutoResumeForPlatformPause } from "./platform.ts";
import { beginCompaction, noteExactReading, resumeStalledCompaction } from "./compaction.ts";
import { capStatus, dotMetered } from "../cost.ts";
import { callerDot, clip, deliver, ensureAccount, hasControlChar, must, newRequest, notify, oneLine, reject, requireRole, roleOf } from "./helpers.ts";
import { runtimeOf } from "./runtime-records.ts";
import { onDotDeleted } from "./scheduled-task.ts";
import { noteCostUntracked } from "./spend.ts";
import { noteDotHealthChange } from "./workorder-health.ts";

type H = Pick<
  HandlerMap,
  | "dot.create"
  | "dot.archive"
  | "dot.update"
  | "dot.pause"
  | "dot.resume"
  | "dot.retry"
  | "dot.session.start_new"
  | "dot.session.rotated"
  | "dot.message.send"
  | "dot.message.append"
  | "dot.message.exclude"
  | "dot.turn.record"
  | "dot.ask_user"
  | "dot.propose"
  | "dot.session.bind"
  | "dot.session.quota"
  | "dot.session.usage"
  | "dot.limit_resume_due"
>;

/** 自动暂停的通知里写的原因（花费上限的 monthly_cost、total_cost 走 budget.ts，不用这里的话）。 */
const AUTO_PAUSE_TEXT: Record<Exclude<DotPauseReason, "user">, string> = {
  runaway_tool_calls: "这一批工具调用次数超过上限（失控保护）",
  runaway_model_requests: "这一批模型请求次数超过上限（失控保护）",
  daily_cost: "今天的花费达到上限（失控保护）",
  monthly_cost: "这个月的花费达到上限",
  total_cost: "平台总的花费达到上限",
  // 里程碑 5（m5-spec 2.14、2.15）：外部大脑的额度用完、调了自带工具。A 块。
  account_limit: "大脑的额度用完了",
  builtin_tool: "大脑自带的工具被调用了",
  // 里程碑 6（m6-spec 4.7）：全局暂停由 platform.pause 一次设好，不逐个发通知（不走 dot.pause）；这一项只是兜底。
  platform: "平台暂停了所有工作",
};

/**
 * 巡检间隔（m2-spec 5.2）：不小于 5 分钟，并且比 Dot 模型的缓存有效期至少短 5 分钟（有效期未知的不校验）。
 * intervalMin 为 null 时用设置里的默认间隔核对。
 */
export function checkPatrolInterval(d: Draft, intervalMin: number | null, model: ModelRef): void {
  if (intervalMin !== null && intervalMin < PATROL_MIN_INTERVAL_MIN) reject("bad_request", `巡检间隔不能小于 ${PATROL_MIN_INTERVAL_MIN} 分钟`);
  const problem = patrolIntervalProblem(intervalMin ?? d.settings().patrol.intervalMin, model);
  if (problem) reject("bad_request", problem);
}

/**
 * 按大脑核对巡检间隔（m5-spec 2.1、2.15）：API 大脑照模型的缓存有效期；Claude 按 1 小时缓存算（第 4.7 节）；
 * Codex 的缓存时长未知，只核对下限。model 是 API 大脑的模型（外部大脑不看）。
 */
export function checkPatrolForBrain(d: Draft, intervalMin: number | null, brain: DotBrain, model: ModelRef | null): void {
  if (brain.kind === "api") {
    if (model) checkPatrolInterval(d, intervalMin, model);
    return;
  }
  if (intervalMin !== null && intervalMin < PATROL_MIN_INTERVAL_MIN) reject("bad_request", `巡检间隔不能小于 ${PATROL_MIN_INTERVAL_MIN} 分钟`);
  if (brain.kind === "claude") {
    const problem = patrolIntervalProblem(intervalMin ?? d.settings().patrol.intervalMin, { provider: "anthropic" });
    if (problem) reject("bad_request", problem);
  }
}

/**
 * 外部大脑的条目（m5-spec 2.1、3.3）：存在、不是 ACP、种类和 kind 一致、已启用；Codex 还要这个版本的 dotToolCheck
 * 核对过而且通过（失败即关闭）。核对结果按 Codex 的默认模型记；Dot 用别的模型时，驱动开线程前按那个模型再核对一次。
 * D-308 的退路（第 16 节第 23 题、D-310、D-311）：你给这个 Dot 勾了"我知道它可能执行只读命令"（readOnlyCommandsAck）时，
 * 核对过、多出了自带工具的 Codex 也能选（第 11.2 节：不置灰，要勾选）；没核对过、版本对不上、核对没跑成的照样不能选。
 */
export function checkExternalBrain(d: Draft, brain: ExternalBrain): void {
  const rt = runtimeOf(d, brain.runtimeId);
  if (!rt) reject("not_found", `条目 ${brain.runtimeId} 不存在`);
  if (rt.kind === "acp") reject("bad_request", "ACP 条目不能当 Dot 的大脑");
  if (rt.kind === "builtin") reject("bad_request", "内置轻量助手不能当 Dot 的大脑");
  if (rt.kind === "antigravity") reject("bad_request", "Antigravity 条目不能当 Dot 的大脑");
  // 里程碑 7（m7-spec 1.2、8.1）：Dot 的大脑只跑在本机，服务器上的条目选不了。
  if (rt.machineId || rt.source === "machine") reject("bad_request", `「${oneLine(rt.name, 60)}」是服务器上的条目，Dot 的大脑只能用本机的条目`);
  if (rt.kind !== brain.kind) reject("bad_request", `条目「${oneLine(rt.name, 60)}」是 ${rt.kind}，不是 ${brain.kind}`);
  if (!rt.enabled) reject("invalid_state", `条目「${oneLine(rt.name, 60)}」已停用`);
  if (brain.kind !== "codex") return;
  const version = rt.status.version;
  const check = rt.status.dotToolCheck ?? null;
  if (!check || check.version !== version) {
    reject("invalid_state", `Codex ${version ?? "（版本未知）"} 还没有核对过自带工具能不能关干净，请先在条目页"重新核对"`);
  }
  // 退路只放行"多出了自带工具"的结论；没跑成、Dot 的工具不对的等于没核对过（A 块收尾，网页审查 F-04）
  if (!check.ok && !(brain.readOnlyCommandsAck && toolCheckAckable(check))) {
    const next = toolCheckAckable(check) ? "" : `，请先在条目页"重新核对"`;
    reject("invalid_state", `${toolCheckProblemText(check, version)}${next}`);
  }
}

/** 只是收回了 D-308 的勾选（别的一字不差）：收回总是可以的，不再核对条目；跑在退路模式上的会话由运行时关掉。 */
function onlyAckWithdrawn(a: DotBrain, b: DotBrain): boolean {
  if (a.kind === "api" || b.kind === "api" || !a.readOnlyCommandsAck || b.readOnlyCommandsAck) return false;
  return sameBrain({ ...a, readOnlyCommandsAck: false }, b);
}

/**
 * 换大脑要不要接替（m5-spec 2.1）：种类、条目、外部大脑的模型或强度变了要；只改窗口覆盖、退路的勾选不要。
 */
export function brainNeedsHandover(a: DotBrain, b: DotBrain): boolean {
  if (a.kind !== b.kind) return true;
  if (a.kind === "api" || b.kind === "api") return false;
  return a.runtimeId !== b.runtimeId || a.model !== b.model || a.effort !== b.effort;
}

/**
 * 只改窗口覆盖不接替（m5-spec 2.1、2.11 实现注）：覆盖对这个会话马上生效，会话的大脑快照记下它，快照一直是"这个会话实际按什么跑"。
 * 之后再做要接替的改动时，旧会话存记忆、做摘要照快照，还是它一直在用的覆盖，不会退回会话开始时的（审查 W2）。
 * 会话还在接替里（快照和新大脑要接替）的不动：新的覆盖是给新大脑的。
 * Codex 把覆盖换算成线程配置的自动压缩阈值 floor(覆盖 × codexAutoCompactFraction)（第 3.2 节，驱动只在开线程、恢复时下发）：
 * 会话记的阈值同时改成新覆盖换算的，去掉覆盖时清空（恢复以后驱动照你的 config.toml 报）。下一轮开始前运行时一定照新覆盖重开，
 * 所以触发点、硬线马上按新的算；不改的话，旧覆盖换算的阈值会一直留在 min() 里（审查 F1、F2）。
 */
function syncSessionWindow(d: Draft, session: DotSession, brain: DotBrain): void {
  const s = session.brain;
  if (s.kind === "api" || brain.kind === "api" || brainNeedsHandover(s, brain) || s.contextWindow === brain.contextWindow) return;
  const next: DotSession = { ...session, brain: { ...s, contextWindow: brain.contextWindow } };
  if (s.kind === "codex") {
    const fraction = d.settings().dotBrain.codexAutoCompactFraction;
    next.autoCompactLimit = brain.contextWindow === null ? null : Math.floor(brain.contextWindow * fraction);
  }
  d.put("dotSessions", next);
}

/** 两个大脑一字不差（网页整份提交原样写回时不再核对条目）。 */
function sameBrain(a: DotBrain, b: DotBrain): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}

/** Dot 名字的字数上限：名字原样进每个 Dot 的系统提示词（角色行、名册），总 Dot 用 dot_propose 也能写。 */
export const DOT_NAME_MAX_CHARS = 100;

/**
 * Dot 的名字（dot.create、dot.update、dot.propose）：不能为空，不能有换行和别的控制字符，不超过 DOT_NAME_MAX_CHARS 字。
 * 名字原样拼进系统提示词的角色行、名册和各种平台文字，带换行就能在提示词里另起一行，冒充平台写的角色行（测试外壳也按角色行认 Dot）；
 * 太长的名字会撑大每个 Dot 的系统提示词。返回去掉首尾空白的名字。
 */
export function checkDotName(raw: string): string {
  const name = raw.trim();
  if (!name) reject("bad_request", "Dot 的名字不能为空");
  if (hasControlChar(name)) reject("bad_request", "Dot 的名字不能有换行或控制字符");
  if (name.length > DOT_NAME_MAX_CHARS) reject("bad_request", `Dot 的名字不能超过 ${DOT_NAME_MAX_CHARS} 字（现在 ${name.length} 字）`);
  return name;
}

/** 作废档案投递时写的原因。 */
export const STALE_PROFILE_DROPPED_REASON = "新会话的系统提示词里已经是这一版或更新的用户档案";

/**
 * 新会话开始时（dot.session.rotated；压缩换会话 dot.session.compacted 也该调它），这个 Dot 还没送出去的档案投递
 * （held / pending 的 user_profile 和配套的 platform_notice，用 attrs.profile_rev 认）里，profile_rev 不大于
 * 新系统提示词里那一版的改成 dropped（m3-spec 6.3）：新系统提示词里已经是它了，再送就是重复的全文。
 * profileRev 为 0（还没有档案、旧版 runtime 提交的）时什么都不做。
 */
export function dropStaleProfileDeliveries(d: Draft, dotId: string, profileRev: number): void {
  if (profileRev <= 0) return;
  for (const x of d.find("deliveries", { dotId, status: ["held", "pending"] })) {
    if (x.kind !== "user_profile" && x.kind !== "platform_notice") continue;
    const raw = x.attrs.profile_rev;
    if (raw === undefined || !/^\d+$/.test(raw)) continue;
    if (Number(raw) > profileRev) continue;
    d.put("deliveries", { ...x, status: "dropped", droppedReason: STALE_PROFILE_DROPPED_REASON });
  }
}

function setDot(d: Draft, id: string, patch: Partial<Dot>): Dot {
  return d.update("dots", id, patch);
}

function requireCurrentSession(d: Draft, dot: Dot, sessionId: string): void {
  if (dot.currentSessionId !== sessionId) reject("conflict", "这个会话已经结束");
}

const ROLE_LABEL = { chief: "总 Dot", specialist: "专业 Dot" } as const;

/** 名册里的项目写"名字（编号）"（m2-spec 3.4、3.6 第 4 条）。 */
function projectsLabel(d: Draft, ids: readonly string[]): string {
  if (ids.length === 0) return "没有绑定项目";
  return ids.map((id) => `${oneLine(d.get("projects", id)?.name ?? id, 60)}（${id}）`).join("、");
}

/** 职责第一行（名册的写法，m2-spec 3.4）。 */
function charterHead(charter: string): string {
  const first = charter.split("\n").find((l) => l.trim() !== "")?.trim() ?? "";
  return first ? oneLine(first, 200) : "（没写）";
}

/** 两组编号是不是同一个集合（不看顺序和重复）。 */
const sameSet = (a: readonly string[], b: readonly string[]) => a.every((x) => b.includes(x)) && b.every((x) => a.includes(x));

/** 名册上的一行：职责第一行；专业 Dot 再写绑定的项目。 */
function rosterLine(d: Draft, dot: Pick<Dot, "charter" | "projectIds" | "role">): string {
  const projects = roleOf(dot) === "chief" ? "" : `；绑定的项目：${projectsLabel(d, dot.projectIds)}`;
  return `职责第一行：${charterHead(dot.charter)}${projects}`;
}

/**
 * 名册变化（m2-spec 3.6 第 4 条）：中途的变化一律追加，不改系统提示词。给其他 Dot 各投一条 held 的 platform_notice，
 * 随下一批送进去，不单独唤醒。skip：已经另外收到通知的 Dot（照建议创建时的总 Dot）。
 */
function rosterNotice(d: Draft, dot: Dot, text: string, skip: string | null = null): void {
  for (const other of d.find("dots", {}, { orderBy: "createdAt" })) {
    if (other.archivedAt || other.id === dot.id || other.id === skip) continue;
    deliver(d, { dotId: other.id, kind: "platform_notice", source: "platform", text, attrs: { dot: dot.id }, held: true });
  }
}

/** 建议里的名字（dot.propose 存在 data 里）。 */
function proposalName(r: Request): string {
  const data = (r.data ?? {}) as { name?: unknown };
  return typeof data.name === "string" ? data.name : "";
}

/** 照建议创建时引用的 dot_proposal 请求（m2-spec 3.2）：必须是待处理的建议。 */
function pendingProposal(d: Draft, requestId: string): Request {
  const r = must(d, "requests", requestId, "建议");
  if (r.kind !== "dot_proposal") reject("bad_request", "这条请求不是新建 Dot 的建议");
  if (r.status !== "pending") reject("invalid_state", `这条建议已经处理过了（${r.status}）`);
  return r;
}

function updatedResponsibility(d: Draft, profile: NonNullable<Dot["responsibility"]>, dot: Pick<Dot, "role" | "projectIds" | "hostMachineIds" | "allowHostAgents" | "responsibility" | "archivedAt">) {
  if (d.viaClient || dot.role !== "specialist" || dot.archivedAt) reject("forbidden", "只能在网页上为在用的专业 Dot 设置推荐偏好");
  if (profile.version !== (dot.responsibility?.version ?? 0)) reject("conflict", "职责已在其他窗口修改，请刷新后核对");
  if (profile.defaultProjects.some((p) => !dot.projectIds.includes(p))) reject("bad_request", "只能设为已绑定项目的默认负责人");
  if (profile.defaultMachines.some((m) => !dot.allowHostAgents || (m !== null && !dot.hostMachineIds.includes(m)))) reject("bad_request", "只能设为已允许电脑的默认负责人");
  return { ...profile, version: profile.version + 1 };
}

export const dotHandlers: H = {
  "dot.create"(d, cmd) {
    const p = cmd.body.payload;
    // 总 Dot（m2-spec 2.4、3.2）：每个用户最多一个，不绑项目，权限上限固定只读（它不派 Agent，这个字段只为保持类型一致）。
    const chief = p.role === "chief";
    if (chief) {
      if (d.find("dots", {}).some((x) => roleOf(x) === "chief")) reject("conflict", "已经有总 Dot 了：每个用户最多一个");
      if (p.allowHostAgents) reject("bad_request", "总 Dot 不直接派电脑任务");
      if (p.projectIds.length > 0) reject("bad_request", "总 Dot 不绑项目：它能只读地看到所有项目");
      if (p.proposalRequestId !== null) reject("bad_request", "总 Dot 的建议只能用来建专业 Dot");
    }
    const name = checkDotName(p.name);
    const proposal = p.proposalRequestId !== null ? pendingProposal(d, p.proposalRequestId) : null;
    for (const pid of p.projectIds) must(d, "projects", pid, "项目");
    // 里程碑 5（m5-spec 2.1）：API 大脑要选模型；外部大脑时 model 为空，模型写在 brain.model，条目要能承载 Dot。
    if (p.brain.kind === "api") {
      if (p.model === null) reject("bad_request", "API 大脑的 Dot 要选模型");
    } else {
      if (p.model !== null) reject("bad_request", "外部大脑的 Dot 不选 API 模型：模型写在大脑设置里");
      checkExternalBrain(d, p.brain);
    }
    // 只有专业 Dot 巡检（m2-spec 5.2）：总 Dot 的模型缓存有效期再短也不用核对巡检间隔。
    if (!chief) checkPatrolForBrain(d, p.patrolIntervalMin, p.brain, p.model);
    // 花费上限（m5-spec 6.4）：只有你能设，C 块核对。
    const budget = p.budget === undefined ? DEFAULT_DOT_BUDGET : validateBudgetPatch(d, DEFAULT_DOT_BUDGET, p.budget);
    const id = d.newId("dot");
    const dot = d.put("dots", {
      id,
      name,
      charter: p.charter,
      ...(p.responsibility && { responsibility: updatedResponsibility(d, p.responsibility, { ...p, hostMachineIds: [] }) }),
      skillIds: validateDotSkills(d, p.skillIds ?? (d.viaClient ? [] : DEFAULT_SKILL_IDS)),
      workflowPolicy: p.workflowPolicy ?? (d.viaClient ? "off" : "ask_before_design_build"),
      model: p.model,
      projectIds: p.projectIds,
      allowHostAgents: chief ? false : p.allowHostAgents,
      // 里程碑 7（m7-spec 11.1）：能在哪几台服务器上派电脑任务，只能你在网页上改（O1 块）；新建的为空。
      hostMachineIds: [],
      permissionCeiling: chief ? "read_only" : p.permissionCeiling,
      orchestrationGuide: p.orchestrationGuide,
      status: "idle",
      pauseReason: null,
      errorMessage: null,
      currentSessionId: null,
      rotating: true,
      usageWarned: false,
      compacting: false,
      createdAt: d.now,
      updatedAt: d.now,
      role: p.role,
      patrolIntervalMin: p.patrolIntervalMin,
      patrol: { seq: 0, lastAt: null },
      // 里程碑 5（m5-spec 2.1、6.4～6.6）
      brain: p.brain,
      budget,
      pausedPeriod: null,
      pausedUntil: null,
      capOverride: {},
    });
    // 第一个会话由 DotRuntime 生成系统提示词和信封标记（3.8、3.9）。
    d.effect({ type: "dot.session.rotate", payload: { dotId: id, oldSessionId: null } });
    const label = `${ROLE_LABEL[p.role]}「${oneLine(name, 60)}」（${id}）`;
    let notified: string | null = null;
    if (proposal) {
      // 照建议创建（m2-spec 3.2）：请求直接转 resolved，给总 Dot 投一条平台通知。不用 answered：平台请求没有后续动作把它推到 resolved。
      d.put("requests", {
        ...proposal,
        status: "resolved",
        response: { decision: "created", dotId: id },
        answeredBy: "user",
        answeredAt: d.now,
        resolvedAt: d.now,
      });
      if (proposal.dotId && d.get("dots", proposal.dotId)) {
        notified = proposal.dotId;
        deliver(d, {
          dotId: proposal.dotId,
          kind: "platform_notice",
          source: "platform",
          text: `用户照你的建议创建了${label}。${rosterLine(d, dot)}。它的会话准备好之后，就可以给它下任务单。`,
          attrs: { request: proposal.id, dot: id },
        });
      }
    }
    rosterNotice(d, dot, `名册有变化：用户新建了${label}。${rosterLine(d, dot)}。`, notified);
    d.result = { dotId: id };
  },

  "dot.archive"(d, cmd) {
    const { dotId } = cmd.body.payload;
    const dot = must(d, "dots", dotId, "Dot");
    if (roleOf(dot) === "chief") reject("forbidden", "不能归档总 Dot");
    if (dot.rotating || dot.compacting || dot.status === "running" || d.count("dotTurns", { dotId, endedAt: null })) {
      reject("conflict", "Dot 还在工作或切换会话，请等它停下再归档");
    }
    if (d.count("workOrders", { dotId, status: WORK_ORDER_OPEN })) reject("conflict", "请先结束或取消这个 Dot 的任务单");
    if (d.count("agents", { dotId, status: AGENT_NOT_ARCHIVED })) reject("conflict", "请先归档这个 Dot 的所有 Agent");
    if (d.count("infoTasks", { dotId, status: INFO_TASK_ACTIVE })) reject("conflict", "请先停止这个 Dot 的信息搜集任务");
    if (d.find("workflows", { dotId }).some((w) => !["completed", "failed", "cancelled"].includes(w.state))) {
      reject("conflict", "请先结束或取消这个 Dot 的工作流");
    }
    const merges = d.find("merges", { status: ["queued", "preparing", "checking", "applying", "blocked"] }).filter((m) => m.dotId === dotId);
    if (merges.some((m) => m.status !== "blocked")) reject("conflict", "这个 Dot 还有未完成的合并，请先处理");
    if (d.find("requests", { dotId, status: ["pending", "answered"] }).some((r) => r.kind !== "schedule_request")) {
      reject("conflict", "请先处理这个 Dot 尚未解决的请求");
    }
    const queued = d.find("deliveries", { dotId, status: ["pending", "held"] });
    // 交接说明由用户填写，即使后来归档了 Agent，也要等说明送达。user_agent_action 则包含归档操作本身的通知。
    if (queued.some((x) => x.kind === "user_message" || x.kind === "user_reply" || x.kind === "agent_handover" || (x.source === "dot" && x.kind !== "scheduled_task"))) {
      reject("conflict", "还有用户或其他 Dot 的消息没有送达，请先让 Dot 处理");
    }

    // 没有沙箱而停下的合并只能由用户批准跳过检查。归档时撤销待批准项，保留分支和合并记录。
    for (const m of merges) {
      if (m.checkSkip === "awaiting_user") {
        d.update("merges", m.id, { checkSkip: null, message: "缺少沙箱，未运行检查，也未合并。Dot 已归档，跳过检查的申请已撤销。" });
      }
    }
    // 归档、撤销定时任务、结束会话在同一条命令中落盘。留存历史记录和费用归属。
    onDotDeleted(d, dotId);
    for (const x of d.find("deliveries", { dotId, status: ["pending", "held"] })) {
      d.put("deliveries", { ...x, status: "dropped", droppedReason: "Dot 已归档" });
    }
    for (const e of d.effects({ queueKey: `dot:${dotId}`, status: ["pending", "running"] })) d.cancelEffect(e);
    if (dot.currentSessionId) {
      const session = must(d, "dotSessions", dot.currentSessionId, "会话");
      d.put("dotSessions", { ...session, status: "ended", endedAt: d.now });
    }
    setDot(d, dotId, {
      archivedAt: d.now, currentSessionId: null, status: "paused", pauseReason: "user",
      pausedPeriod: null, pausedUntil: null, platformHeldFrom: null, capOverride: {}, errorMessage: null,
    });
    rosterNotice(d, dot, `名册有变化：用户归档了专业 Dot「${oneLine(dot.name, 60)}」（${dotId}）。它不再接收消息和任务单。`);
    d.result = { dotId, archivedAt: d.now };
  },

  "dot.update"(d, cmd) {
    const p = cmd.body.payload;
    const dot = must(d, "dots", p.dotId, "Dot");
    // 身份建好后不能改（m2-spec 2.4）：工具集按身份生成、存进会话，换身份等于中途换工具集（D-118）。
    if (p.role !== undefined) reject("bad_request", "Dot 的身份建好后不能改");
    // 总 Dot 的项目和权限上限不能改（m2-spec 2.4）。原样写回（空项目、只读）照样放行，网页的表单可以整份提交。
    if (roleOf(dot) === "chief") {
      if (p.allowHostAgents === true) reject("bad_request", "总 Dot 不直接派电脑任务");
      if (p.hostMachineIds !== undefined && p.hostMachineIds.length > 0) reject("bad_request", "总 Dot 不直接派电脑任务，不用选服务器");
      if (p.projectIds !== undefined && p.projectIds.length > 0) reject("bad_request", "总 Dot 不绑项目：它能只读地看到所有项目");
      if (p.permissionCeiling !== undefined && p.permissionCeiling !== "read_only") reject("bad_request", "总 Dot 的权限上限固定是只读：它不派 Agent");
    }
    if (p.projectIds) for (const pid of p.projectIds) must(d, "projects", pid, "项目");
    // 能在哪几台服务器上派电脑任务（m7-spec 11.1，第 20 节第 16 题）：只有你在网页上能改，外部程序的令牌改不了
    let hostMachineIds: string[] | undefined;
    if (p.hostMachineIds !== undefined) {
      hostMachineIds = [...new Set(p.hostMachineIds)];
      if (d.viaClient && !sameSet(hostMachineIds, dot.hostMachineIds ?? [])) reject("forbidden", "能在哪些服务器上派电脑任务只能由你在网页上改");
      for (const id of hostMachineIds) must(d, "machines", id, "服务器");
    }
    // 名字没改（网页整份提交原样写回）不核对：里程碑 1 留下的名字可能不合现在的规则，不能因此改不了别的设置。
    const name = p.name === undefined || p.name === dot.name ? undefined : checkDotName(p.name);
    // 里程碑 5（m5-spec 2.1）：换大脑。API 大脑要选模型；外部大脑不选 API 模型。
    const brain = p.brain === undefined ? dot.brain : p.brain;
    const brainChanged = p.brain !== undefined && !sameBrain(dot.brain, p.brain);
    if (brainChanged && brain.kind !== "api" && !onlyAckWithdrawn(dot.brain, brain)) checkExternalBrain(d, brain);
    const handover = brainChanged && brainNeedsHandover(dot.brain, brain);
    const session = dot.currentSessionId ? d.get("dotSessions", dot.currentSessionId) : undefined;
    if (handover && session) {
      // 换大脑走第二层兜底的接替（m5-spec 2.1、2.12）：正在换会话、压缩时不能换。
      if (dot.rotating) reject("conflict", "正在换会话，等它做完再换大脑");
      if (dot.compacting) reject("conflict", "正在压缩，等它做完再换大脑");
    } else if (handover && dot.rotating) {
      reject("conflict", "正在换会话，等它做完再换大脑");
    }
    let model: ModelRef | null;
    if (brain.kind === "api") {
      model = p.model === undefined ? dot.model : p.model;
      if (model === null) reject("bad_request", "API 大脑的 Dot 要选模型");
    } else {
      if (p.model !== undefined && p.model !== null) reject("bad_request", "外部大脑的 Dot 不选 API 模型：模型写在大脑设置里");
      // 从 API 换过来、还有会话要接替时，旧的 API 模型留到接替做完（存记忆、摘要还要用它），dot.session.compacted、
      // dot.session.rotated 再清空。大脑没变时原样留着（接替可能还没做完）。
      model = !brainChanged ? dot.model : dot.brain.kind === "api" && handover && session ? dot.model : null;
    }
    // 只有专业 Dot 巡检（m2-spec 5.2）。
    if (roleOf(dot) === "specialist" && (p.patrolIntervalMin !== undefined || p.model !== undefined || brainChanged)) {
      checkPatrolForBrain(d, p.patrolIntervalMin === undefined ? dot.patrolIntervalMin : p.patrolIntervalMin, brain, brain.kind === "api" ? model : null);
    }
    const patch: Partial<Dot> = {};
    if (name !== undefined) patch.name = name;
    if (p.charter !== undefined) patch.charter = p.charter;
    if (p.skillIds !== undefined) patch.skillIds = validateDotSkills(d, p.skillIds);
    if (p.workflowPolicy !== undefined) patch.workflowPolicy = p.workflowPolicy;
    if (model !== dot.model) patch.model = model;
    if (brainChanged) patch.brain = brain;
    if (p.projectIds !== undefined) patch.projectIds = p.projectIds;
    if (p.permissionCeiling !== undefined) patch.permissionCeiling = p.permissionCeiling;
    if (p.allowHostAgents !== undefined) patch.allowHostAgents = p.allowHostAgents;
    if (hostMachineIds !== undefined && !sameSet(hostMachineIds, dot.hostMachineIds ?? [])) patch.hostMachineIds = hostMachineIds;
    if (p.orchestrationGuide !== undefined) patch.orchestrationGuide = p.orchestrationGuide;
    if (p.patrolIntervalMin !== undefined) patch.patrolIntervalMin = p.patrolIntervalMin;
    // 花费上限（m5-spec 6.4）：C 块核对。
    if (p.budget !== undefined) patch.budget = validateBudgetPatch(d, dot.budget, p.budget);
    if (p.responsibility) {
      patch.responsibility = updatedResponsibility(d, p.responsibility, { ...dot, ...patch });
    } else if (dot.responsibility && (patch.projectIds || patch.hostMachineIds || patch.allowHostAgents !== undefined || patch.charter !== undefined)) {
      // 旧客户端解绑后清掉偏好，重新绑定时也不能复活。
      const next = { ...dot, ...patch };
      const r = dot.responsibility;
      patch.responsibility = {
        ...r, version: r.version + 1,
        defaultProjects: r.defaultProjects.filter((id) => next.projectIds.includes(id)),
        defaultMachines: r.defaultMachines.filter((id) => next.allowHostAgents && (id === null || next.hostMachineIds.includes(id))),
      };
    }
    if (brainChanged || JSON.stringify(model) !== JSON.stringify(dot.model) ||
        (patch.projectIds && !sameSet(patch.projectIds, dot.projectIds)) || patch.hostMachineIds ||
        (patch.allowHostAgents !== undefined && patch.allowHostAgents !== dot.allowHostAgents) ||
        (patch.permissionCeiling && patch.permissionCeiling !== dot.permissionCeiling) ||
        (patch.charter !== undefined && patch.charter !== dot.charter)) {
      patch.contextGeneration = (dot.contextGeneration ?? 1) + 1;
    }
    const next = setDot(d, p.dotId, patch);
    if (patch.contextGeneration) revokeDeliveryAccess(d, dot.id);
    // 名字、职责、绑定的项目真的变了：给其他 Dot 投 held 的名册通知（m2-spec 3.6 第 4 条）。
    const changes: string[] = [];
    if (next.name !== dot.name) changes.push(`名字从「${oneLine(dot.name, 60)}」改成「${oneLine(next.name, 60)}」`);
    if (next.charter !== dot.charter) changes.push(`职责改了，第一行：${charterHead(next.charter)}`);
    if (!sameSet(next.projectIds, dot.projectIds)) changes.push(`绑定的项目改成：${projectsLabel(d, next.projectIds)}`);
    if (changes.length > 0) {
      rosterNotice(d, next, `名册有变化：用户修改了${ROLE_LABEL[roleOf(next)]}「${oneLine(next.name, 60)}」（${next.id}）：${changes.join("；")}。`);
    }
    if (brainChanged && session) syncSessionWindow(d, session, brain);
    // 换大脑：有会话就排一次接替（manual，m5-spec 2.1），新会话跑在新的大脑上。
    if (handover && session) {
      const r = beginCompaction(d, next, session, { trigger: "manual", resume: false, tokensEstimate: null });
      d.result = { dotId: p.dotId, compactionId: r.compactionId };
      return;
    }
    d.result = { dotId: p.dotId };
  },

  "dot.pause"(d, cmd) {
    const p = cmd.body.payload;
    const dot = must(d, "dots", p.dotId, "Dot");
    // 花费上限的暂停（新原因 monthly_cost、total_cost，或者带周期的）整条交给 C 块（m5-spec 6.5、第 14 节"文件冲突"）。
    if (isBudgetPause(p)) {
      budgetOnPause(d, dot, p);
      return;
    }
    // 全局暂停着（原因 platform）又来了更强的自动暂停（自带工具、失控保护、额度用完、日花费保护）：记上它、照常发通知，
    // 往下走没暂停时的那条路，platform.resume 就不会把它一起恢复（m6-spec 4.7）。
    // 你暂停的（pauseReason user）不在这里：再来自动暂停照旧不覆盖原因、不通知（M5 的规则，这次不改），继续要你点。
    const overPlatform = dot.status === "paused" && dot.pauseReason === "platform" && p.reason !== "user" && p.reason !== "platform";
    if (dot.status === "paused" && !overPlatform) {
      // 你在全局暂停着的 Dot 上再点暂停：改成你暂停的，继续时不再一起恢复（m6-spec 4.7）。
      // 总 Dot 没收到过"暂停了"的（只因全局暂停而暂停）按你手动暂停告诉它（held，不唤醒）；之前收到过异常说明的不再投。
      if (p.reason === "user" && dot.pauseReason === "platform") {
        noteDotHealthChange(d, dot.platformHeldFrom ? dot : { ...dot, status: "idle" }, setDot(d, dot.id, { pauseReason: "user", platformHeldFrom: null }));
        d.result = { dotId: dot.id, status: "paused" };
        return;
      }
      // 你手动暂停一个因花费上限暂停的 Dot：改成你暂停的，不再随周期翻过自动恢复（m5-spec 6.6；审查 C-MONEY-2）。
      if (cmd.actor === "user" && p.reason === "user" && dot.pausedPeriod !== null) {
        setDot(d, dot.id, { pauseReason: "user", pausedPeriod: null });
        d.result = { dotId: dot.id, status: "paused" };
        return;
      }
      // 已经暂停：你暂停的保持原因；DotRuntime 的自动暂停不覆盖。
      // 你在额度用完暂停的 Dot 上再点暂停：改成你暂停的，不再到点自动恢复（m5-spec 2.14；你手动暂停的不自动恢复，6.6）。
      if (p.reason === "user" && dot.pauseReason === "account_limit") {
        setDot(d, dot.id, { pauseReason: "user", pausedUntil: null });
        d.result = { dotId: dot.id, status: "paused" };
        return;
      }
      d.put("dots", dot);
      return;
    }
    // 额度用完（m5-spec 2.14）：记下到点自动恢复的时间，平台的定时器到点提交 dot.limit_resume_due。
    const pausedUntil = p.reason === "account_limit" ? (p.resumesAt ?? null) : null;
    const paused = setDot(d, p.dotId, { status: "paused", pauseReason: p.reason, pausedUntil, ...(overPlatform ? { platformHeldFrom: null } : {}) });
    // 盖过全局暂停的：总 Dot 没收到过"暂停了"的（全局暂停不告诉它），按从正常进入异常告诉它，继续以后它知道这个 Dot 还停着；
    // 暂停期间被接管的（platformHeldFrom，之前收到过异常说明）不再投。
    noteDotHealthChange(d, overPlatform && !dot.platformHeldFrom ? { ...dot, status: "idle" } : dot, paused);
    if (p.reason === "builtin_tool") {
      // 自带工具被调用了（m5-spec 2.9）：说明自带工具没关干净，单独一种通知。
      const brain = dot.brain.kind === "codex" ? "Codex" : dot.brain.kind === "claude" ? "Claude" : "大脑";
      const tool = p.builtinTool ? oneLine(p.builtinTool, 60) : "";
      if (p.builtinInferred === true) {
        // 按采样边界推断出来的（没有条目，m5-spec 2.16、3.3）：分不清自带工具真跑了还是模型调了不存在的工具，照实写。
        notify(
          d,
          "dot_builtin_tool",
          `${dot.name}：${brain} 在一轮里调用了一个看不见的工具`,
          `${brain} 在这一轮里调用了一个看不见的工具（可能是自带工具真的执行了，也可能是模型试了一个不存在的工具，平台分不清），平台已经打断这一轮、暂停了 Dot。` +
            `如果是自带工具，看出来时它已经跑完了（只读、断网、拒绝读取的权限配置挡住了写和读）。检查对话后可以恢复。`,
          { dotId: dot.id },
        );
      } else {
        notify(
          d,
          "dot_builtin_tool",
          `${dot.name}：${brain} 自带的${tool ? ` ${tool} ` : ""}工具被调用了`,
          `${brain} 自带的${tool ? ` ${tool} ` : ""}工具被调用了，说明自带工具没有关干净，平台已经打断这一轮、暂停了 Dot。` +
            `命令可能在打断之前已经跑完了（只读、断网、拒绝读取的权限配置挡住了写和读）。检查对话后可以恢复。`,
          { dotId: dot.id },
        );
      }
    } else if (p.reason === "account_limit") {
      const when = pausedUntil ? `，${pausedUntil} 自动恢复` : "，额度恢复后点继续";
      notify(d, "dot_auto_paused", `${dot.name} 已自动暂停`, `${AUTO_PAUSE_TEXT[p.reason]}${when}。没送出的消息都留着。`, { dotId: dot.id });
    } else if (p.reason !== "user") {
      notify(d, "dot_auto_paused", `${dot.name} 已自动暂停`, `${AUTO_PAUSE_TEXT[p.reason]}。检查对话后可以恢复。`, { dotId: dot.id });
    }
    d.result = { dotId: dot.id, status: "paused" };
  },

  // 里程碑 5 A 块补充（m5-spec 2.14）：额度用完暂停的 Dot 到点了（平台的定时器提交）。还停在同一次额度暂停里才恢复；
  // 这时花费到了上限，改成花费上限的暂停（m5-spec 6.5），不自动跑。
  "dot.limit_resume_due"(d, cmd) {
    const p = cmd.body.payload;
    if (cmd.actor !== "timer") reject("forbidden", "只有平台的定时器能提交");
    const dot = d.get("dots", p.dotId);
    if (!dot || dot.status !== "paused" || dot.pauseReason !== "account_limit" || dot.pausedUntil !== p.pausedUntil) {
      d.emit({ type: "timer.skipped", payload: { commandType: "dot.limit_resume_due", objectId: p.dotId, reason: "已经不在这一次额度暂停里了" } });
      return;
    }
    // 不计量的（订阅登录）不受花费上限影响（m5-spec 2.15、6.5）：照常恢复。
    const cap = dotMetered(d, dot) ? capStatus(d, dot.id, Date.parse(d.now)) : null;
    const resumed = setDot(d, dot.id, { status: "idle", pauseReason: null, pausedUntil: null });
    if (cap) {
      // 花费上限的暂停照 dot.pause 的规则：带周期（或新原因）的交给 C 块，日花费保护（骨架不给周期）照旧。
      const pause = { dotId: dot.id, reason: cap.reason, dotTurnId: null, ...(cap.period === null ? {} : { period: cap.period }) } as const;
      if (isBudgetPause(pause)) budgetOnPause(d, resumed, pause);
      else {
        setDot(d, dot.id, { status: "paused", pauseReason: cap.reason });
        notify(d, "dot_auto_paused", `${dot.name} 已自动暂停`, `${AUTO_PAUSE_TEXT[cap.reason]}。检查对话后可以恢复。`, { dotId: dot.id });
      }
      d.result = { dotId: dot.id, status: "paused" };
      return;
    }
    // 全局暂停期间到点（m6-spec 4.7）：不恢复，改成因 platform 暂停，等 platform.resume 一起恢复。
    if (holdAutoResumeForPlatformPause(d, resumed, "account_limit")) {
      d.result = { dotId: dot.id, status: "paused" };
      return;
    }
    noteDotHealthChange(d, dot, resumed);
    d.effect({ type: "dot.wake", payload: { dotId: dot.id } });
    resumeStalledCompaction(d, dot.id);
    d.result = { dotId: dot.id, status: "idle" };
  },

  "dot.resume"(d, cmd) {
    const p = cmd.body.payload;
    const dot = must(d, "dots", p.dotId, "Dot");
    // 放行（overCap）、因花费上限暂停的恢复（pausedPeriod）整条交给 C 块（m5-spec 6.6、第 14 节"文件冲突"）。
    if (isBudgetResume(dot, p)) {
      budgetOnResume(d, dot, p);
      return;
    }
    if (dot.status !== "paused") reject("invalid_state", "Dot 没有暂停");
    const resumed = setDot(d, dot.id, { status: "idle", pauseReason: null, pausedUntil: null, platformHeldFrom: null });
    // 全局暂停期间你单独继续一个只因全局暂停而暂停的 Dot：总 Dot 没收到过"暂停了"，也不发"恢复了"（同 platform.resume）。
    if (dot.pauseReason !== "platform" || dot.platformHeldFrom) noteDotHealthChange(d, dot, resumed);
    d.effect({ type: "dot.wake", payload: { dotId: dot.id } });
    resumeStalledCompaction(d, dot.id);
    d.result = { dotId: dot.id, status: "idle" };
  },

  "dot.retry"(d, cmd) {
    const dot = must(d, "dots", cmd.body.payload.dotId, "Dot");
    if (dot.status !== "error") reject("invalid_state", "Dot 没有出错");
    noteDotHealthChange(d, dot, setDot(d, dot.id, { status: "idle", errorMessage: null }));
    d.effect({ type: "dot.wake", payload: { dotId: dot.id } });
    d.result = { dotId: dot.id, status: "idle" };
  },

  "dot.session.start_new"(d, cmd) {
    const dot = must(d, "dots", cmd.body.payload.dotId, "Dot");
    if (dot.rotating) reject("conflict", "正在换会话");
    // 压缩期间不能新开（m3-spec 7.7、8.2）。
    if (dot.compacting) reject("conflict", "正在压缩，等它做完再新开");
    if (hasManagedTurn(d, dot.id)) reject("conflict", "受管轮次尚未结束");
    setDot(d, dot.id, { rotating: true });
    d.effect({ type: "dot.session.rotate", payload: { dotId: dot.id, oldSessionId: dot.currentSessionId } });
    d.result = { dotId: dot.id };
  },

  "dot.session.rotated"(d, cmd) {
    const p = cmd.body.payload;
    const dot = must(d, "dots", p.dotId, "Dot");
    if (dot.currentSessionId !== p.oldSessionId) reject("conflict", "会话已经换过了");
    if (p.oldSessionId) {
      const old = d.get("dotSessions", p.oldSessionId);
      if (old) d.put("dotSessions", { ...old, status: "ended", endedAt: d.now });
    }
    const sid = d.newId("dotSession");
    d.put("dotSessions", {
      id: sid,
      dotId: dot.id,
      status: "active",
      nonce: p.newSession.nonce,
      systemPrompt: p.newSession.systemPrompt,
      skillSnapshot: p.newSession.toolsetVersion >= 7 ? validateSessionSkillSnapshot(d, dot, p.newSession.skillSnapshot) : [],
      replyStyleVersion: p.newSession.replyStyleVersion,
      tools: p.newSession.tools,
      startedAt: d.now,
      endedAt: null,
      lastContextTokens: null,
      board: p.newSession.board,
      toolsetVersion: p.newSession.toolsetVersion,
      // 里程碑 3（m3-spec 2.2）：换会话开的新会话不是压缩出来的。
      compactionId: null,
      parentSessionId: null,
      seedCount: 0,
      contextTokensEstimated: false,
      compactFailures: 0,
      // 里程碑 5（m5-spec 2.2）：新会话带 Dot 现在的大脑快照，会话内不变。
      ...newSessionBrainFields(),
      brain: dot.brain,
    });
    // 任何状态都回到 idle；你暂停的，新会话里仍是 paused（2.3）。全局暂停的（platform）也一样：原因不变、不唤醒，继续时一起恢复，
    // 暂停期间你点"新开会话"的也是（m6-spec 4.7；你想让它跑可以单独继续它）。
    const keepPaused = dot.status === "paused" && (dot.pauseReason === "user" || dot.pauseReason === "platform");
    // 全局暂停期间做完、本来要回到 idle 的（出错、上下文满了、别的原因暂停的）：改成因 platform 暂停，继续时一起恢复。
    // 你单独继续的（idle、running）照常回到 idle。
    const heldFrom = keepPaused || dot.status === "idle" || dot.status === "running" ? null : dot.status === "paused" ? dot.pauseReason : dot.status;
    const rotated = setDot(d, dot.id, {
      currentSessionId: sid,
      rotating: false,
      status: keepPaused ? "paused" : "idle",
      pauseReason: keepPaused ? dot.pauseReason : null,
      errorMessage: null,
      // 外部大脑（m5-spec 2.1）：换大脑后留着的旧 API 模型到这里清掉。
      ...(dot.brain.kind !== "api" && dot.model !== null ? { model: null } : {}),
    });
    const held = heldFrom !== null && holdAutoResumeForPlatformPause(d, rotated, heldFrom);
    noteDotHealthChange(d, dot, held ? d.get("dots", dot.id)! : rotated);
    // 新系统提示词里已经是 profileRev 那一版档案：不大于它的档案投递作废（m3-spec 6.3、8.2）。
    dropStaleProfileDeliveries(d, dot.id, p.newSession.profileRev);
    if (!held && !(keepPaused && dot.pauseReason === "platform")) d.effect({ type: "dot.wake", payload: { dotId: dot.id } });
    d.result = { dotId: dot.id, sessionId: sid };
  },

  "dot.message.send"(d, cmd) {
    const p = cmd.body.payload;
    const dot = must(d, "dots", p.dotId, "Dot");
    const channel = /^cmd:(bot|console):/.exec(cmd.commandId)?.[1];
    if (channel !== p.managed?.audience?.split(":")[0]) reject("forbidden", "远程对话必须绑定对应入口的受众");
    if (p.managed) {
      if (d.viaClient || cmd.actor !== "user") reject("forbidden", "受管会话仅限已验证的本人入口");
      const managed = managedBinding(d, dot, p.managed);
      if (!managed) reject("forbidden", "受管会话无效或授权已变更");
      const order = d.get("workOrders", managed.workOrderId)!;
      if (p.text.length > 24000 || !p.text.trim()) reject("bad_request", "消息为空或过长");
      const stop = managedStopIntent(p.text);
      if (stop.kind !== "none") {
        // A question-only remote audience cannot acquire control authority by wording a message as a stop.
        if (managed.audience || channel || stop.kind === "clarify" || stop.kind === "change" && stop.reason === "addition" || stop.whole)
          reject("bad_request", "未发送模型消息，也未改变任务。请在本人主控选择对应任务，使用暂停按钮或明确单项改口；整个目标请核对全部成员后停止。");
        if (order.managed?.paused) reject("conflict", "任务已暂停，未重复发送停止指令。请核对原回执。");
        goalHandlers["work_order.control"](d, { ...cmd, body: {
          type: "work_order.control", payload: { workOrderId: order.id, revision: managed.revision, action: "pause" },
        } });
        d.result = { ...(d.result as Record<string, unknown>), stoppedBeforeMessage: true,
          message: "停止指令已生效，已阻止新执行并请求停止在途动作。未发送模型消息；修订或改派仍需本人核对，执行是否停妥需核对原回执。" };
        return;
      }
      if (dot.brain.kind !== "api" || !dot.model) reject("invalid_state", "当前大脑无法隔离原生线程。请使用 API 大脑。");
      if (!order.managed || !dependenciesReady(d, order.managed)) reject("invalid_state", "前置交付尚未通过验收");
      if (!WORK_ORDER_OPEN.includes(order.status) || order.managed.paused || d.platformState("paused") ||
          !["idle", "running"].includes(dot.status) || dot.rotating || dot.compacting ||
          capStatus(d, dot.id, Date.parse(d.now))) reject("invalid_state", "受管会话当前不可运行，请检查状态和预算");
      const dl = deliver(d, { dotId: dot.id, managed, kind: "user_message", source: "user", text: p.text });
      d.result = { deliveryId: dl.id, sessionId: managed.sessionId };
      return;
    }
    const dl = deliver(d, { dotId: dot.id, kind: "user_message", source: "user", text: p.text });
    d.result = { deliveryId: dl.id };
  },

  "dot.message.append"(d, cmd) {
    const p = cmd.body.payload;
    const dot = must(d, "dots", p.dotId, "Dot");
    requireCurrentSession(d, dot, p.sessionId);
    if (d.get("dotMessages", `${p.sessionId}:${p.ordinal}`)) reject("conflict", `消息 ${p.ordinal} 已经存在`);
    const prev = d.find("dotMessages", { sessionId: p.sessionId }, { orderBy: "ordinal", desc: true, limit: 1 })[0];
    const expected = prev ? prev.ordinal + 1 : 0;
    if (p.ordinal !== expected) reject("conflict", `消息序号应为 ${expected}`);
    d.put("dotMessages", {
      dotId: dot.id,
      sessionId: p.sessionId,
      ordinal: p.ordinal,
      messageId: d.newId("dotMessage"),
      role: p.role,
      // 影子 Agent 的消息一条命令里就标好（m3-spec 7.5）。
      excluded: p.excluded === true,
      createdAt: d.now,
      message: p.message,
      board: p.board ?? null,
    });
    if (p.replyStyleVersion !== undefined) {
      if (cmd.actor !== "runtime") reject("forbidden", "只有平台能记录可信回复规则的版本");
      const session = must(d, "dotSessions", p.sessionId, "会话");
      if (p.replyStyleVersion <= session.replyStyleVersion) reject("conflict", "这个会话已应用此版本或更新的回复规则，不能重复追加");
      d.put("dotSessions", { ...session, replyStyleVersion: p.replyStyleVersion });
    }
    // 同一个事务里把拼进这条消息的投递标为送达（D-163）。
    for (const id of p.deliveryIds) {
      const dl = d.get("deliveries", id);
      if (dl && (dl.status === "pending" || dl.status === "held")) {
        d.put("deliveries", { ...dl, status: "delivered", sessionId: p.sessionId, deliveredAt: d.now });
      }
    }
    // 压缩后的补发送到了（m5-spec 2.12 第 3 步）：清掉会话的 reseedPending。
    if (p.reseedFor) {
      const sess = d.get("dotSessions", p.sessionId);
      if (sess && sess.reseedPending === p.reseedFor) d.put("dotSessions", { ...sess, reseedPending: null });
    }
    d.result = { ordinal: p.ordinal };
  },

  "dot.message.exclude"(d, cmd) {
    const p = cmd.body.payload;
    const dot = must(d, "dots", p.dotId, "Dot");
    requireCurrentSession(d, dot, p.sessionId);
    const m = must(d, "dotMessages", `${p.sessionId}:${p.ordinal}`, "消息");
    if (m.excluded) reject("conflict", "已经标过");
    d.put("dotMessages", { ...m, excluded: true });
  },

  "dot.turn.record"(d, cmd) {
    const p = cmd.body.payload;
    const dot = must(d, "dots", p.dotId, "Dot");
    const managed = p.managedDeliveryId ? d.get("deliveries", p.managedDeliveryId)?.managed : undefined;
    if (p.purpose === "goal_preview" || p.purpose === "private_chat") {
      const chat = p.purpose === "private_chat";
      if (cmd.actor !== "runtime" || (!chat && dot.role !== "chief") || p.managedDeliveryId ||
          p.sessionId !== (chat ? "managed:chat:" : "managed:preview:") + p.dotTurnId)
        reject("forbidden", "无效的独立轮次");
      const rt = dot.brain.kind === "api" ? null : d.get("agentRuntimes", dot.brain.runtimeId);
      if (p.phase === "start" && (dot.archivedAt || (chat ? !["idle", "running"].includes(dot.status) : dot.status !== "idle") || dot.rotating || dot.compacting ||
          dotBrainProblem(dot, rt) || rt?.machineId || rt?.source === "machine" || d.platformState("paused") ||
          d.find("dotTurns", { dotId: dot.id, endedAt: null }).some(turn => !chat || turn.purpose === "private_chat" || turn.purpose === "goal_preview") ||
          capStatus(d, dot.id, Date.parse(d.now)))) reject("invalid_state", "请检查 Dot 的可用性和预算");
    } else if (managed) {
      if (cmd.actor !== "runtime" || managed.dotId !== dot.id || managed.sessionId !== p.sessionId ||
          p.dotTurnId !== "managed:" + p.managedDeliveryId) reject("forbidden", "无效的受管轮次");
      if (p.phase === "start") {
        const order = d.get("workOrders", managed.workOrderId);
        if (dot.status !== "idle" || dot.rotating || dot.compacting || dot.brain.kind !== "api" || !dot.model ||
            d.platformState("paused") || !order?.managed || order.managed.paused || !WORK_ORDER_OPEN.includes(order.status) ||
            !dependenciesReady(d, order.managed) || managedBinding(d, dot, managed)?.sessionId !== p.sessionId || d.count("dotTurns", { dotId: dot.id, endedAt: null }) ||
            capStatus(d, dot.id, Date.parse(d.now))) reject("invalid_state", "受管会话当前不可运行");
      }
    } else {
      requireCurrentSession(d, dot, p.sessionId);
      if (p.phase === "start" && hasManagedTurn(d, dot.id)) {
        reject("conflict", "受管轮次尚未结束");
      }
    }
    if (p.phase === "start") {
      if (d.get("dotTurns", p.dotTurnId)) reject("conflict", "这一轮已经开始过");
      d.put("dotTurns", {
        id: p.dotTurnId,
        sessionId: p.sessionId,
        dotId: dot.id,
        startedAt: d.now,
        endedAt: null,
        inputTokens: null,
        outputTokens: null,
        cacheReadTokens: null,
        cacheWriteTokens: null,
        costUsd: null,
        toolCalls: 0,
        modelRequests: 0,
        errorKind: null,
        errorMessage: null,
        // 这一轮的用途（m3-spec 7.11）。
        purpose: p.purpose,
        // 花费来源（m5-spec 2.15、6.1）。
        costSource: p.costSource ?? null,
      });
      // purpose 不是 batch 的（存记忆那一轮、摘要那一轮）不改状态（m3-spec 7.14 第 4 条）。
      if (p.purpose === "batch" && dot.status === "idle") setDot(d, dot.id, { status: "running" });
      d.result = { dotTurnId: p.dotTurnId };
      return;
    }
    const t = must(d, "dotTurns", p.dotTurnId, "Dot 轮次");
    if ((managed || p.purpose === "goal_preview" || p.purpose === "private_chat") && (t.dotId !== dot.id || t.sessionId !== p.sessionId || t.endedAt)) reject("conflict", "轮次已结束或所属会话不匹配");
    d.put("dotTurns", {
      ...t,
      endedAt: d.now,
      ...(managed && p.managedSummaryVersion !== undefined ? {
        managedSummaryVersion: p.managedSummaryVersion, managedSummarySource: p.managedSummarySource,
      } : {}),
      inputTokens: p.inputTokens,
      outputTokens: p.outputTokens,
      cacheReadTokens: p.cacheReadTokens,
      cacheWriteTokens: p.cacheWriteTokens,
      costUsd: p.costUsd,
      toolCalls: p.toolCalls,
      modelRequests: p.modelRequests,
      ...((t.purpose === "goal_preview" || t.purpose === "private_chat") && p.costSource && { costSource: p.costSource }),
      errorKind: p.errorKind,
      errorMessage: p.errorMessage,
    });
    if (managed) {
      const order = d.get("workOrders", managed.workOrderId);
      if (p.managedReply && order && summaryReplyCurrent(d, order, p.managedSummaryVersion, p.managedSummarySource, p.managedTaskSource) && dot.status === "running" && !d.platformState("paused") && order?.managed &&
          !order.managed.paused && WORK_ORDER_OPEN.includes(order.status) && dependenciesReady(d, order.managed) &&
          managedBinding(d, dot, managed)?.sessionId === p.sessionId) {
        deliver(d, { dotId: dot.id, managed, kind: "platform_notice", source: "platform", text: p.managedReply,
          attrs: { reply_to: p.managedDeliveryId! } });
      }
      if (dot.status === "running") setDot(d, dot.id, { status: "idle" });
      return;
    }
    // 拿到供应商的读数以后，lastContextTokens 不再是平台的估算（m3-spec 2.2）。
    const sess = d.get("dotSessions", p.sessionId);
    if (sess && p.contextTokens !== null) {
      const next: DotSession = { ...sess, lastContextTokens: p.contextTokens, contextTokensEstimated: false };
      // 外部大脑（m5-spec 2.11）：轮次末的读数是对方的真实读数，记进 usage；压缩后第一条真实读数补记 tokensAfter。
      if (sess.brain.kind !== "api") next.usage = { tokens: p.contextTokens, quality: "exact", at: d.now };
      d.put("dotSessions", next);
      if (sess.brain.kind !== "api") noteExactReading(d, next, p.contextTokens);
    }
    // 外部大脑的登录方式不明（m5-spec 2.15 的 unknown_auth）：这个 Dot 或平台设了上限时通知你一次（cost_untracked，每个条目一次）。
    if (t.costSource === "unknown_auth" && sess && sess.brain.kind !== "api") noteCostUntracked(d, sess.brain.runtimeId, dot.id);
    // purpose 不是 batch 的：不改状态、不发通知，失败由压缩自己处理（m3-spec 7.14 第 4 条）。
    if (p.purpose !== "batch") return;
    const cur = d.get("dots", dot.id)!;
    if (p.errorKind === "retry_exhausted" || p.errorKind === "other") {
      if (cur.status === "running" || cur.status === "idle") {
        setDot(d, dot.id, { status: "error", errorMessage: p.errorMessage ?? "模型调用失败" });
        notify(d, "dot_error", `${dot.name} 出错了`, p.errorMessage ?? "模型调用失败，可以在对话页点重试。", { dotId: dot.id });
      }
    } else if (cur.status === "running") {
      // context_overflow 在里程碑 3 起改走紧急压缩（m3-spec 7.9、8.2）：不再设 context_full、不再通知，由 DotRuntime 提交 dot.compact。
      // 用量提醒（usage_warning）去掉了（m3-spec 7.12）。
      setDot(d, dot.id, { status: "idle" });
    }
    // 专业 Dot 出错、上下文满了：告诉给它下过单的总 Dot（m2-spec 3.5）。
    noteDotHealthChange(d, dot, d.get("dots", dot.id)!);
  },

  "dot.ask_user"(d, cmd) {
    const p = cmd.body.payload;
    const dot = must(d, "dots", p.dotId, "Dot");
    callerDot(d, cmd);
    const req = newRequest(d, {
      kind: "dot_question",
      responseCapability: "platform",
      dotId: dot.id,
      title: `${dot.name} 的提问`,
      body: p.question,
      options: p.options.map((label, i) => ({ id: String(i + 1), label })),
      data: { workOrderId: p.workOrderId },
    });
    d.result = { requestId: req.id, status: "pending" };
  },

  "dot.propose"(d, cmd) {
    const p = cmd.body.payload;
    // 总 Dot 建议新建专业 Dot（m2-spec 3.2，D-14）：只进你的收件箱，平台不替你建，模型和密钥由你在网页上选。
    const chief = callerDot(d, cmd) ?? must(d, "dots", p.dotId, "Dot");
    requireRole(d, chief, "chief");
    if (!p.name.trim()) reject("bad_request", "请写建议的名字");
    const name = checkDotName(p.name);
    if (d.find("dots", {}).some((x) => !x.archivedAt && x.name.trim() === name)) reject("conflict", `已经有叫「${clip(name, 60)}」的 Dot 了`);
    for (const pid of p.projectIds) must(d, "projects", pid, "项目");
    const pending = d.find("requests", { kind: "dot_proposal", status: "pending" }, { orderBy: "createdAt" });
    if (pending.some((r) => proposalName(r).trim() === name)) reject("conflict", `「${clip(name, 60)}」已经有一条待处理的建议`);
    // 待处理的建议最多 settings.dots.pendingProposalsMax 条（m2-spec 3.2、3.5 防来回，D-181）。
    const maxPending = d.settings().dots.pendingProposalsMax;
    if (pending.length >= maxPending) reject("limit_exceeded", `待处理的建议已有 ${pending.length} 条，等用户处理后再提`);
    const req = newRequest(d, {
      kind: "dot_proposal",
      responseCapability: "platform",
      dotId: chief.id,
      title: `总 Dot 建议新建 Dot「${clip(name, 60)}」`,
      body: p.reason,
      // "按建议创建"由网页打开预填的新建 Dot 表单，提交带 proposalRequestId 的 dot.create；"不建"走 request.respond。
      options: [{ id: "decline", label: "不建" }],
      data: { name, charter: p.charter, projectIds: p.projectIds, reason: p.reason },
    });
    d.result = { requestId: req.id };
  },

  // ---- 里程碑 5（m5-spec 2.2、2.11、13.1）：外部大脑的会话绑定和上下文读数。 ----
  "dot.session.bind"(d, cmd) {
    const p = cmd.body.payload;
    const dot = must(d, "dots", p.dotId, "Dot");
    requireCurrentSession(d, dot, p.sessionId);
    const s = must(d, "dotSessions", p.sessionId, "会话");
    if (s.brain.kind === "api") reject("bad_request", "API 大脑的会话没有对方的线程");
    const next: DotSession = { ...s };
    // 大脑代数只增（m5-spec 2.2、2.5）：Dot 的 MCP 命令编号里有它，回到用过的值，新调用会被当成重复吞掉。
    if (p.brainGeneration !== undefined) {
      if (p.brainGeneration <= s.brainGeneration) reject("conflict", `大脑代数只能增加（现在是 ${s.brainGeneration}，给的是 ${p.brainGeneration}）`);
      next.brainGeneration = p.brainGeneration;
    }
    // 会话编号以 OpenDots 记的为准（m5-spec 2.2）：绑定过的不能换成别的。
    if (p.nativeThreadId !== undefined && p.nativeThreadId !== null) {
      if (s.nativeThreadId !== null && s.nativeThreadId !== p.nativeThreadId) reject("conflict", "这个会话已经绑定了别的线程");
      next.nativeThreadId = p.nativeThreadId;
    }
    if (p.pending !== undefined) next.nativeThreadPending = p.pending;
    // 固定开销（m5-spec 2.11）取本会话第一条真实读数减去当时的估算：只记第一次，已经有了的不改（重发、晚到的照收不改）。
    if (p.baseOverheadTokens !== undefined && s.baseOverheadTokens === null) next.baseOverheadTokens = p.baseOverheadTokens;
    d.put("dotSessions", next);
    d.result = { sessionId: s.id, brainGeneration: next.brainGeneration, nativeThreadId: next.nativeThreadId, baseOverheadTokens: next.baseOverheadTokens };
  },

  "dot.session.quota"(d, cmd) {
    if (cmd.actor !== "runtime") reject("forbidden", "只有平台能记额度快照");
    const p = cmd.body.payload;
    const dot = must(d, "dots", p.dotId, "Dot");
    requireCurrentSession(d, dot, p.sessionId);
    const s = must(d, "dotSessions", p.sessionId, "会话");
    if ((s.brain.kind !== "codex" && s.brain.kind !== "claude") || s.brainGeneration !== p.brainGeneration) reject("conflict", "不是当前的外部大脑");
    // 按开会话时绑定的条目记。百分比不代表已经受限，已有的受限时间也不受本次采样影响。
    const account = ensureAccount(d, { runtimeId: s.brain.runtimeId, driver: s.brain.kind });
    const rt = runtimeOf(d, s.brain.runtimeId);
    const raw = dotQuotaRaw(s.brain.kind, p.raw, account.lastSnapshot?.raw, {
      sessionId: s.id, brainGeneration: s.brainGeneration,
      runtimeUpdatedAt: rt?.updatedAt ?? null, loginGeneration: rt?.status.loginGeneration ?? null,
    }, d.now);
    d.put("accounts", { ...account, lastSnapshot: { usedPercent: p.usedPercent, resetsAt: p.resetsAt, at: d.now, raw }, updatedAt: d.now });
    d.result = { accountId: account.id };
  },

  "dot.session.usage"(d, cmd) {
    const p = cmd.body.payload;
    const dot = must(d, "dots", p.dotId, "Dot");
    requireCurrentSession(d, dot, p.sessionId);
    const s = must(d, "dotSessions", p.sessionId, "会话");
    if (s.brain.kind === "api") reject("bad_request", "API 大脑的会话不用 dot.session.usage");
    // 不在轮次里的读数（m5-spec 2.11）：压缩后、恢复后的估算，或者对方的真实读数。
    const next: DotSession = {
      ...s,
      usage: { tokens: p.contextTokens, quality: p.quality, at: d.now },
      lastContextTokens: p.contextTokens,
      ...(p.window !== null ? { contextWindow: p.window } : {}),
      ...(p.autoCompactLimit !== null ? { autoCompactLimit: p.autoCompactLimit } : {}),
      ...(p.quality === "exact" ? { contextTokensEstimated: false } : {}),
    };
    d.put("dotSessions", next);
    if (p.quality === "exact") noteExactReading(d, next, p.contextTokens);
    d.result = { sessionId: s.id };
  },
};
