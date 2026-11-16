// SPDX-License-Identifier: GPL-3.0-or-later
// Dot 的命令（2.3、3.2、3.7、3.8）。
import { PATROL_MIN_INTERVAL_MIN, patrolIntervalProblem, type Dot, type ModelRef, type Request } from "@opendots/contracts";
import type { HandlerMap } from "../decide.ts";
import type { Draft } from "../draft.ts";
import { callerDot, clip, deliver, hasControlChar, must, newRequest, notify, oneLine, reject, requireRole, roleOf } from "./helpers.ts";
import { noteDotHealthChange } from "./workorder-health.ts";

type H = Pick<
  HandlerMap,
  | "dot.create"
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
>;

/**
 * 巡检间隔（m2-spec 5.2）：不小于 5 分钟，并且比 Dot 模型的缓存有效期至少短 5 分钟（有效期未知的不校验）。
 * intervalMin 为 null 时用设置里的默认间隔核对。
 */
export function checkPatrolInterval(d: Draft, intervalMin: number | null, model: ModelRef): void {
  if (intervalMin !== null && intervalMin < PATROL_MIN_INTERVAL_MIN) reject("bad_request", `巡检间隔不能小于 ${PATROL_MIN_INTERVAL_MIN} 分钟`);
  const problem = patrolIntervalProblem(intervalMin ?? d.settings().patrol.intervalMin, model);
  if (problem) reject("bad_request", problem);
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
    if (other.id === dot.id || other.id === skip) continue;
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

export const dotHandlers: H = {
  "dot.create"(d, cmd) {
    const p = cmd.body.payload;
    // 总 Dot（m2-spec 2.4、3.2）：每个用户最多一个，不绑项目，权限上限固定只读（它不派 Agent，这个字段只为保持类型一致）。
    const chief = p.role === "chief";
    if (chief) {
      if (d.find("dots", {}).some((x) => roleOf(x) === "chief")) reject("conflict", "已经有总 Dot 了：每个用户最多一个");
      if (p.projectIds.length > 0) reject("bad_request", "总 Dot 不绑项目：它能只读地看到所有项目");
      if (p.proposalRequestId !== null) reject("bad_request", "总 Dot 的建议只能用来建专业 Dot");
    }
    const name = checkDotName(p.name);
    const proposal = p.proposalRequestId !== null ? pendingProposal(d, p.proposalRequestId) : null;
    for (const pid of p.projectIds) must(d, "projects", pid, "项目");
    // 只有专业 Dot 巡检（m2-spec 5.2）：总 Dot 的模型缓存有效期再短也不用核对巡检间隔。
    if (!chief) checkPatrolInterval(d, p.patrolIntervalMin, p.model);
    const id = d.newId("dot");
    const dot = d.put("dots", {
      id,
      name,
      charter: p.charter,
      model: p.model,
      projectIds: p.projectIds,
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

  "dot.update"(d, cmd) {
    const p = cmd.body.payload;
    const dot = must(d, "dots", p.dotId, "Dot");
    // 身份建好后不能改（m2-spec 2.4）：工具集按身份生成、存进会话，换身份等于中途换工具集（D-118）。
    if (p.role !== undefined) reject("bad_request", "Dot 的身份建好后不能改");
    // 总 Dot 的项目和权限上限不能改（m2-spec 2.4）。原样写回（空项目、只读）照样放行，网页的表单可以整份提交。
    if (roleOf(dot) === "chief") {
      if (p.projectIds !== undefined && p.projectIds.length > 0) reject("bad_request", "总 Dot 不绑项目：它能只读地看到所有项目");
      if (p.permissionCeiling !== undefined && p.permissionCeiling !== "read_only") reject("bad_request", "总 Dot 的权限上限固定是只读：它不派 Agent");
    }
    if (p.projectIds) for (const pid of p.projectIds) must(d, "projects", pid, "项目");
    // 名字没改（网页整份提交原样写回）不核对：里程碑 1 留下的名字可能不合现在的规则，不能因此改不了别的设置。
    const name = p.name === undefined || p.name === dot.name ? undefined : checkDotName(p.name);
    // 只有专业 Dot 巡检（m2-spec 5.2）。
    if (roleOf(dot) === "specialist" && (p.patrolIntervalMin !== undefined || p.model !== undefined)) {
      checkPatrolInterval(d, p.patrolIntervalMin === undefined ? dot.patrolIntervalMin : p.patrolIntervalMin, p.model ?? dot.model);
    }
    const patch: Partial<Dot> = {};
    if (name !== undefined) patch.name = name;
    if (p.charter !== undefined) patch.charter = p.charter;
    if (p.model !== undefined) patch.model = p.model;
    if (p.projectIds !== undefined) patch.projectIds = p.projectIds;
    if (p.permissionCeiling !== undefined) patch.permissionCeiling = p.permissionCeiling;
    if (p.orchestrationGuide !== undefined) patch.orchestrationGuide = p.orchestrationGuide;
    if (p.patrolIntervalMin !== undefined) patch.patrolIntervalMin = p.patrolIntervalMin;
    const next = setDot(d, p.dotId, patch);
    // 名字、职责、绑定的项目真的变了：给其他 Dot 投 held 的名册通知（m2-spec 3.6 第 4 条）。
    const changes: string[] = [];
    if (next.name !== dot.name) changes.push(`名字从「${oneLine(dot.name, 60)}」改成「${oneLine(next.name, 60)}」`);
    if (next.charter !== dot.charter) changes.push(`职责改了，第一行：${charterHead(next.charter)}`);
    if (!sameSet(next.projectIds, dot.projectIds)) changes.push(`绑定的项目改成：${projectsLabel(d, next.projectIds)}`);
    if (changes.length > 0) {
      rosterNotice(d, next, `名册有变化：用户修改了${ROLE_LABEL[roleOf(next)]}「${oneLine(next.name, 60)}」（${next.id}）：${changes.join("；")}。`);
    }
    d.result = { dotId: p.dotId };
  },

  "dot.pause"(d, cmd) {
    const p = cmd.body.payload;
    const dot = must(d, "dots", p.dotId, "Dot");
    if (dot.status === "paused") {
      // 已经暂停：你暂停的保持原因；DotRuntime 的自动暂停不覆盖。
      d.put("dots", dot);
      return;
    }
    noteDotHealthChange(d, dot, setDot(d, p.dotId, { status: "paused", pauseReason: p.reason }));
    if (p.reason !== "user") {
      const why = { runaway_tool_calls: "这一批工具调用次数超过上限", runaway_model_requests: "这一批模型请求次数超过上限", daily_cost: "今天的花费达到上限" }[p.reason];
      notify(d, "dot_auto_paused", `${dot.name} 已自动暂停`, `${why}（失控保护，3.7）。检查对话后可以恢复。`, { dotId: dot.id });
    }
    d.result = { dotId: dot.id, status: "paused" };
  },

  "dot.resume"(d, cmd) {
    const dot = must(d, "dots", cmd.body.payload.dotId, "Dot");
    if (dot.status !== "paused") reject("invalid_state", "Dot 没有暂停");
    noteDotHealthChange(d, dot, setDot(d, dot.id, { status: "idle", pauseReason: null }));
    d.effect({ type: "dot.wake", payload: { dotId: dot.id } });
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
    });
    // 任何状态都回到 idle；你暂停的，新会话里仍是 paused（2.3）。
    const keepPaused = dot.status === "paused" && dot.pauseReason === "user";
    const rotated = setDot(d, dot.id, {
      currentSessionId: sid,
      rotating: false,
      usageWarned: false,
      status: keepPaused ? "paused" : "idle",
      pauseReason: keepPaused ? "user" : null,
      errorMessage: null,
    });
    noteDotHealthChange(d, dot, rotated);
    // 新系统提示词里已经是 profileRev 那一版档案：不大于它的档案投递作废（m3-spec 6.3、8.2）。
    dropStaleProfileDeliveries(d, dot.id, p.newSession.profileRev);
    d.effect({ type: "dot.wake", payload: { dotId: dot.id } });
    d.result = { dotId: dot.id, sessionId: sid };
  },

  "dot.message.send"(d, cmd) {
    const p = cmd.body.payload;
    const dot = must(d, "dots", p.dotId, "Dot");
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
    // 同一个事务里把拼进这条消息的投递标为送达（D-163）。
    for (const id of p.deliveryIds) {
      const dl = d.get("deliveries", id);
      if (dl && (dl.status === "pending" || dl.status === "held")) {
        d.put("deliveries", { ...dl, status: "delivered", sessionId: p.sessionId, deliveredAt: d.now });
      }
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
    requireCurrentSession(d, dot, p.sessionId);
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
        // 这一轮的用途（m3-spec 7.11）：第 0 步只记下来，不是 batch 的怎么处理归 D 块。
        purpose: p.purpose,
      });
      if (dot.status === "idle") setDot(d, dot.id, { status: "running" });
      d.result = { dotTurnId: p.dotTurnId };
      return;
    }
    const t = must(d, "dotTurns", p.dotTurnId, "Dot 轮次");
    d.put("dotTurns", {
      ...t,
      endedAt: d.now,
      inputTokens: p.inputTokens,
      outputTokens: p.outputTokens,
      cacheReadTokens: p.cacheReadTokens,
      cacheWriteTokens: p.cacheWriteTokens,
      costUsd: p.costUsd,
      toolCalls: p.toolCalls,
      modelRequests: p.modelRequests,
      errorKind: p.errorKind,
      errorMessage: p.errorMessage,
    });
    const sess = d.get("dotSessions", p.sessionId);
    if (sess && p.contextTokens !== null) d.put("dotSessions", { ...sess, lastContextTokens: p.contextTokens });
    let cur = d.get("dots", dot.id)!;
    if (p.errorKind === "retry_exhausted" || p.errorKind === "other") {
      if (cur.status === "running" || cur.status === "idle") {
        cur = setDot(d, dot.id, { status: "error", errorMessage: p.errorMessage ?? "模型调用失败" });
        notify(d, "dot_error", `${dot.name} 出错了`, p.errorMessage ?? "模型调用失败，可以在对话页点重试。", { dotId: dot.id });
      }
    } else if (p.errorKind === "context_overflow") {
      if (cur.status !== "paused") {
        cur = setDot(d, dot.id, { status: "context_full" });
        notify(d, "context_full", `${dot.name} 的上下文已满`, "请点\"新开会话\"继续（3.8）。", { dotId: dot.id });
      }
    } else if (cur.status === "running") {
      cur = setDot(d, dot.id, { status: "idle" });
    }
    // 用量提醒（3.8）：取绝对上限和实际上限约八成中较小的一个。
    if (p.contextTokens !== null && !cur.usageWarned) {
      const s = d.settings().usage;
      const window = p.contextWindow ?? dot.model.contextWindow;
      const threshold = Math.min(s.warnAbsoluteTokens, window ? window * s.warnFraction : Infinity);
      if (p.contextTokens >= threshold) {
        setDot(d, dot.id, { usageWarned: true });
        notify(d, "usage_warning", `${dot.name} 的上下文用量较高`, `当前约 ${p.contextTokens} token。里程碑 1 没有压缩，可以"新开会话"。`, { dotId: dot.id });
      }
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
    if (d.find("dots", {}).some((x) => x.name.trim() === name)) reject("conflict", `已经有叫「${clip(name, 60)}」的 Dot 了`);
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
};
