// SPDX-License-Identifier: GPL-3.0-or-later
// 压缩（m3-spec 第 7 节、8.2）：发起、阶段推进、换上新会话、失败。
// 状态机见 m3-spec 2.4：saving_memory → summarizing → swapping → completed，任何一步都可能 failed。
// 归 D 块。阶段由 DotRuntime（server/src/dot/runtime.ts）推进，这里只管状态和副作用。
// 里程碑 5（A 块，m5-spec 2.12）：外部大脑的会话也用这套记录。主动压缩（method native）走到 swapping 就收尾（补发由
// reseedPending 记着）；对方自己压缩的记 dot.compaction.native_completed；第二层兜底（handover）照 m3 的 dot.session.compacted
// 换会话，新会话带 Dot 现在的大脑快照。压缩后第一条真实读数补记 tokensAfter，仍 ≥ 触发点算"效果不好"。
import {
  COMPACTION_TERMINAL,
  newSessionBrainFields,
  type CompactionStatus,
  type CompactionTrigger,
  type Dot,
  type DotBrain,
  type DotCompaction,
  type DotSession,
  type Settings,
} from "@opendots/contracts";
import { dotCostOnDay, localDayRange } from "../cost.ts";
import { hasManagedTurn } from "../managed-context.ts";
import type { HandlerMap } from "../decide.ts";
import type { Draft } from "../draft.ts";
import { brainNeedsHandover, dropStaleProfileDeliveries } from "./dot.ts";
import { must, notify, oneLine, reject } from "./helpers.ts";
import { noteDotHealthChange } from "./workorder-health.ts";
import { holdAutoResumeForPlatformPause } from "./platform.ts";

type H = Pick<
  HandlerMap,
  "dot.compact" | "dot.compaction.update" | "dot.session.compacted" | "dot.compaction.fail" | "dot.compaction.native_completed"
>;

/** 阶段的先后（只能往前走，m3-spec 8.2）。 */
const STATUS_ORDER: Record<CompactionStatus, number> = { saving_memory: 0, summarizing: 1, swapping: 2, completed: 3, failed: 3 };

/** 一小时（每小时次数上限，m3-spec 7.8）。 */
const HOUR_MS = 60 * 60 * 1000;

/** Dot 在这几种状态时手动压缩跳过存记忆：运行时已经拆掉了 Agent（m3-spec 7.4）。 */
const NO_FLUSH_STATUSES: readonly Dot["status"][] = ["paused", "error", "context_full"];

/** 存记忆要用的记忆工具从第 3 版工具集起才有（m3-spec 5.1、7.4）。 */
const MEMORY_TOOLSET_MIN = 3;

function openCompaction(d: Draft, id: string): DotCompaction {
  const c = must(d, "dotCompactions", id, "压缩");
  if (COMPACTION_TERMINAL.includes(c.status)) reject("conflict", `这次压缩已经结束（${c.status}）`);
  return c;
}

/** 这次压缩产生的 Dot 轮次的花费之和（m3-spec 7.11）。还没记花费的轮次算 0。 */
function costOfTurns(d: Draft, turnIds: readonly string[]): number {
  let sum = 0;
  for (const id of turnIds) sum += d.get("dotTurns", id)?.costUsd ?? 0;
  return sum;
}

/**
 * 结束时（完成、失败）汇总这次压缩的轮次：记下的 turnIds，加上旧会话上压缩开始以后 purpose 不是 batch 的轮次
 * （摘要那一轮失败时 runtime 没有机会再推进一次阶段把它记上；重启后重新生成摘要的那一轮也一样）。
 */
function settleTurns(d: Draft, c: DotCompaction): { turnIds: string[]; costUsd: number } {
  const turnIds = [...c.turnIds];
  for (const t of d.find("dotTurns", { sessionId: c.sessionId, startedAt: { gte: c.startedAt } }, { orderBy: "startedAt" })) {
    if (t.purpose !== "batch" && !turnIds.includes(t.id)) turnIds.push(t.id);
  }
  return { turnIds, costUsd: costOfTurns(d, turnIds) };
}

/**
 * 把 Dot 设成 context_full 并通知你（m3-spec 7.8、7.9）。你暂停的保持 paused，状态变了照 noteDotHealthChange 告诉总 Dot。
 */
function toContextFull(d: Draft, dot: Dot, title: string, body: string): void {
  const cur = d.get("dots", dot.id)!;
  if (cur.status !== "paused" && cur.status !== "context_full") {
    noteDotHealthChange(d, cur, d.update("dots", dot.id, { status: "context_full" }));
  }
  notify(d, "context_full", title, body, { dotId: dot.id });
}

/** "<Dot> 紧急压缩后仍然放不下这一批"的数字部分：tokensEstimate、contextWindow 可能为 null。 */
function sizeText(tokens: number | null, window: number | null): string {
  const parts: string[] = [];
  if (tokens !== null) parts.push(`约 ${tokens} token`);
  if (window !== null && window > 0) parts.push(`窗口 ${window}`);
  return parts.length > 0 ? `（${parts.join("，")}）` : "";
}

export const compactionHandlers: H = {
  "dot.compact"(d, cmd) {
    const p = cmd.body.payload;
    // 你只能发"现在压缩"（m3-spec 8.2）：路由已经把 trigger、resume 固定了，这里再核对一次。
    if (cmd.actor === "user" && (p.trigger !== "manual" || p.resume)) reject("forbidden", "只能手动压缩");
    const dot = must(d, "dots", p.dotId, "Dot");
    if (dot.rotating) reject("conflict", "正在换会话");
    if (dot.compacting) reject("conflict", "已经在压缩了");
    if (hasManagedTurn(d, dot.id)) reject("conflict", "受管轮次尚未结束");
    if (!dot.currentSessionId) reject("invalid_state", "这个 Dot 还没有会话");
    const session = must(d, "dotSessions", dot.currentSessionId, "会话");
    const auto = p.trigger !== "manual";
    const name = oneLine(dot.name, 60);

    // 一次输入只试一次（m3-spec 7.9）：紧急压缩产生的新会话还没成功过一次请求，又要紧急压缩，就不压了。
    if (p.trigger === "emergency" && session.contextTokensEstimated) {
      // 外部大脑的会话上还要看本会话上次完成的压缩（对方自己压缩的、主动压缩的都在原会话上，m5-spec 2.12）。
      const parent = lastCompactionOf(d, session);
      if (parent?.trigger === "emergency") {
        toContextFull(
          d,
          dot,
          `${name} 的上下文已满`,
          `${name} 紧急压缩后仍然放不下这一批${sizeText(p.tokensEstimate, p.contextWindow)}。可以点"重试压缩"，或者"新开会话"从头开始。`,
        );
        d.result = { compactionId: null, status: "context_full" };
        return;
      }
    }

    if (auto) {
      // 每小时次数上限（m3-spec 7.8）：自动和紧急压缩加起来，按 startedAt 数，手动的不算。
      const since = new Date(Date.parse(d.now) - HOUR_MS).toISOString();
      const recent = d.count("dotCompactions", { dotId: dot.id, trigger: ["threshold", "emergency"], startedAt: { gte: since } });
      const max = d.settings().compaction.maxPerHour;
      if (recent >= max) {
        if (p.trigger === "threshold") reject("limit_exceeded", `一小时内已经压缩了 ${recent} 次，不再自动压缩`);
        toContextFull(
          d,
          dot,
          `${name} 的上下文已满`,
          `${name} 一小时内已经压缩了 ${recent} 次，可能在反复读大段内容。可以点"重试压缩"或"新开会话"。`,
        );
        d.result = { compactionId: null, status: "context_full" };
        return;
      }
      const failMax = d.settings().compaction.autoFailuresMax;
      if (session.brain.kind !== "api") {
        // 外部大脑（m5-spec 2.12）：主动压缩（阈值、越过硬线的紧急压缩都算）失败到了上限，运行时改走第二层兜底（接替）；
        // 接替也失败到上限，进 context_full。
        if (session.compactFailures >= 2 * failMax) {
          toContextFull(
            d,
            dot,
            `${name} 的上下文已满`,
            `${name} 压缩和接替都已经失败了 ${session.compactFailures} 次，不再自动重试。可以点"重试压缩"，或者"新开会话"从头开始。`,
          );
          d.result = { compactionId: null, status: "context_full" };
          return;
        }
      } else if (p.trigger === "threshold" && session.compactFailures >= failMax) {
        // 自动压缩失败到了上限，这个会话不再自动压缩，只等你点按钮或者长到硬上限（m3-spec 7.8）。
        reject("limit_exceeded", `自动压缩已经失败 ${session.compactFailures} 次，不再自动重试`);
      }
      // 日花费上限（m3-spec 7.7）：开始自动压缩前先查，到了就不开始，照现有规则暂停 Dot 并通知你。
      const daily = d.settings().runaway.dailyCostUsd;
      if (daily !== null && dotCostOnDay(d, dot.id, localDayRange(Date.parse(d.now))) >= daily) {
        // 已经暂停的不再暂停一次（没有事件可写），照"到了上限"拒绝。
        if (dot.status === "paused") reject("limit_exceeded", "今天的花费达到上限，没有开始压缩");
        noteDotHealthChange(d, dot, d.update("dots", dot.id, { status: "paused", pauseReason: "daily_cost" }));
        notify(d, "dot_auto_paused", `${dot.name} 已自动暂停`, "今天的花费达到上限（失控保护），没有开始压缩。检查对话后可以恢复。", {
          dotId: dot.id,
        });
        d.result = { compactionId: null, status: "paused" };
        return;
      }
    }

    d.result = beginCompaction(d, dot, session, { trigger: p.trigger, resume: p.resume, tokensEstimate: p.tokensEstimate });
  },

  "dot.compaction.update"(d, cmd) {
    const p = cmd.body.payload;
    const c = openCompaction(d, p.compactionId);
    if (STATUS_ORDER[p.status] < STATUS_ORDER[c.status]) reject("conflict", `压缩已经到了 ${c.status}，不能回到 ${p.status}`);
    const turnIds = p.turnIds ? [...new Set([...c.turnIds, ...p.turnIds])] : c.turnIds;
    // 外部大脑的主动压缩（method native，m5-spec 2.12 第 3、4 步）：对方压缩完、到了补回这一步就收尾。会话、线程、信封标记
    // 都不变；补发由会话的 reseedPending 记着，补完清空；tokensAfter 等下一条真实读数补记（noteExactReading）。
    if (p.status === "swapping" && (p.method ?? c.method) === "native") {
      finishNativeCompaction(d, { ...c, ...(p.memoryFlush !== undefined ? { memoryFlush: p.memoryFlush } : {}), ...(p.tokensBefore !== undefined ? { tokensBefore: p.tokensBefore } : {}), method: "native", turnIds });
      d.result = { compactionId: c.id, status: "completed" };
      return;
    }
    d.put("dotCompactions", {
      ...c,
      status: p.status,
      ...(p.memoryFlush !== undefined ? { memoryFlush: p.memoryFlush } : {}),
      ...(p.flushFromOrdinal !== undefined ? { flushFromOrdinal: p.flushFromOrdinal } : {}),
      ...(p.method !== undefined ? { method: p.method } : {}),
      ...(p.summary !== undefined ? { summary: p.summary } : {}),
      ...(p.coveredFrom !== undefined ? { coveredFrom: p.coveredFrom } : {}),
      ...(p.tokensBefore !== undefined ? { tokensBefore: p.tokensBefore } : {}),
      turnIds,
      costUsd: costOfTurns(d, turnIds),
    });
    d.result = { compactionId: c.id, status: p.status };
  },

  "dot.session.compacted"(d, cmd) {
    const p = cmd.body.payload;
    const c = openCompaction(d, p.compactionId);
    if (c.status !== "swapping") reject("invalid_state", `压缩还没到换会话这一步（${c.status}）`);
    const dot = must(d, "dots", c.dotId, "Dot");
    if (dot.currentSessionId !== c.sessionId) reject("conflict", "会话已经换过了");
    if (p.seedCount > p.messages.length) reject("bad_request", "种子消息比消息还多");
    const old = must(d, "dotSessions", c.sessionId, "会话");
    d.put("dotSessions", { ...old, status: "ended", endedAt: d.now });
    const sid = d.newId("dotSession");
    const session: DotSession = {
      id: sid,
      dotId: dot.id,
      status: "active",
      // 沿用旧会话的信封标记（m3-spec 7.2）：保留的原文里的条目都是用它包的。
      nonce: old.nonce,
      systemPrompt: p.newSession.systemPrompt,
      skillSnapshot: old.skillSnapshot,
      replyStyleVersion: Math.max(old.replyStyleVersion, p.newSession.replyStyleVersion),
      tools: p.newSession.tools,
      startedAt: d.now,
      endedAt: null,
      lastContextTokens: p.newSession.contextTokens,
      board: p.newSession.board,
      toolsetVersion: p.newSession.toolsetVersion,
      compactionId: c.id,
      parentSessionId: old.id,
      seedCount: p.seedCount,
      contextTokensEstimated: true,
      compactFailures: 0,
      // 里程碑 5（m5-spec 2.2、2.12）：新会话带 Dot 现在的大脑快照（第二层兜底的接替、换大脑都从这里换过去）。
      ...newSessionBrainFields(),
      brain: dot.brain,
    };
    const external = dot.brain.kind !== "api";
    if (external) session.usage = { tokens: p.newSession.contextTokens, quality: "estimate", at: d.now };
    d.put("dotSessions", session);
    // 序号从 0 起由决策函数排（m3-spec 8.2）。
    p.messages.forEach((m, ordinal) => {
      d.put("dotMessages", {
        dotId: dot.id,
        sessionId: sid,
        ordinal,
        messageId: d.newId("dotMessage"),
        role: m.role,
        excluded: false,
        createdAt: d.now,
        message: m.message,
        board: null,
      });
    });
    d.put("dotCompactions", {
      ...c,
      status: "completed",
      newSessionId: sid,
      // 外部大脑的新会话：等对方的第一条真实读数再补记（m5-spec 2.12 第 4 步），平台的估算不算。
      tokensAfter: external ? null : p.newSession.contextTokens,
      cutOrdinal: p.cutOrdinal,
      ...settleTurns(d, c),
      endedAt: d.now,
    });
    // context_full、error、running 回到 idle；paused 不论谁暂停的都保持（m3-spec 7.6）。
    const nextStatus = dot.status === "paused" ? "paused" : "idle";
    let next = d.update("dots", dot.id, {
      currentSessionId: sid,
      compacting: false,
      status: nextStatus,
      errorMessage: nextStatus === "idle" ? null : dot.errorMessage,
      // 换成外部大脑（m5-spec 2.1）：旧的 API 模型留到接替做完（存记忆、摘要还要用它），这里清掉。
      ...(external ? { model: null } : {}),
    });
    // 全局暂停期间做完（m6-spec 4.7）：本来从 context_full、error 回到 idle 的改成因 platform 暂停、不唤醒，继续时一起恢复。
    // running 的是你单独继续的 Dot，照常回到 idle。
    if ((dot.status === "context_full" || dot.status === "error") && holdAutoResumeForPlatformPause(d, dot, dot.status)) next = d.get("dots", dot.id)!;
    noteDotHealthChange(d, dot, next);
    // 新系统提示词里已经是 profileRev 那一版档案（m3-spec 6.3）。
    dropStaleProfileDeliveries(d, dot.id, p.newSession.profileRev);
    // 有排着的投递或者要接着做时唤醒；暂停的不唤醒（m3-spec 7.6、7.7）。
    if (next.status !== "paused") {
      const waiting = d.count("deliveries", { dotId: dot.id, status: "pending" }) > 0;
      if (waiting || c.resume) d.effect({ type: "dot.wake", payload: { dotId: dot.id } });
    }
    d.result = { compactionId: c.id, sessionId: sid };
  },

  "dot.compaction.fail"(d, cmd) {
    const p = cmd.body.payload;
    const c = openCompaction(d, p.compactionId);
    failCompaction(d, c, p.error, p.toContextFull);
    d.result = { compactionId: c.id, status: "failed" };
  },

  // 里程碑 5（m5-spec 2.12 第一层兜底、13.1）：外部大脑自己压缩完了，记一条 by=brain 的压缩，尽快补回状态板和记忆索引。
  "dot.compaction.native_completed"(d, cmd) {
    const p = cmd.body.payload;
    const dot = must(d, "dots", p.dotId, "Dot");
    if (dot.currentSessionId !== p.sessionId) reject("conflict", "这个会话已经结束");
    const s = must(d, "dotSessions", p.sessionId, "会话");
    if (s.brain.kind === "api") reject("bad_request", "API 大脑的会话不会自己压缩");
    const id = d.newId("dotCompaction");
    d.put("dotCompactions", {
      id,
      dotId: dot.id,
      sessionId: s.id,
      newSessionId: null,
      trigger: "emergency",
      resume: false,
      status: "completed",
      memoryFlush: "skipped",
      by: "brain",
      flushFromOrdinal: null,
      method: "native",
      tokensBefore: p.preTokens ?? s.lastContextTokens ?? 0,
      tokensAfter: null,
      cutOrdinal: null,
      summary: null,
      coveredFrom: null,
      costUsd: 0,
      turnIds: [],
      error: null,
      startedAt: d.now,
      endedAt: d.now,
    });
    // 压缩后读数是对方估的（m5-spec 2.11）：当未知，宁可估多，由运行时随后用 dot.session.usage 记自己的估算。
    d.put("dotSessions", {
      ...s,
      reseedPending: id,
      contextTokensEstimated: true,
      ...(p.postTokensEstimate !== null ? { usage: { tokens: Math.max(p.postTokensEstimate, s.usage?.quality === "estimate" ? s.usage.tokens : 0), quality: "estimate" as const, at: d.now } } : {}),
    });
    d.result = { compactionId: id };
  },
};

/**
 * 这个会话算上限用的手动覆盖窗口（m5-spec 2.11）：Dot 现在的大脑和会话的大脑快照只差窗口覆盖、退路的勾选（不用接替，2.1）时，
 * 用 Dot 现在的 brain.contextWindow：你改了马上算数，不等下一次接替（dot.update 也把它记进快照，syncSessionWindow）。
 * 要接替的（换了种类、条目、模型、强度，旧会话还在存记忆、做摘要）照会话快照里的：快照里是旧会话一直在用的覆盖。
 * dotBrain 为 null（Dot 不在了）也用快照。
 */
export function windowOverrideOf(sessionBrain: DotBrain, dotBrain: DotBrain | null): number | null {
  const brain = dotBrain && !brainNeedsHandover(sessionBrain, dotBrain) ? dotBrain : sessionBrain;
  return brain.kind === "api" ? null : brain.contextWindow;
}

/**
 * 实际上限和触发点（m5-spec 2.11）：实际上限 = min(窗口, 对方自动压缩的阈值)，窗口优先用手动覆盖的（windowOverrideOf：
 * Dot 现在的 brain.contextWindow），否则用对方上报的；触发点 = min(warnAbsoluteTokens, floor(实际上限 × warnFraction))，
 * 硬线 = floor(实际上限 × hardFraction)。都不知道时触发点只看 warnAbsoluteTokens，硬线为 null。
 * 服务端的 ExternalDotRuntime、读接口都调这一份（server/src/dot/external/usage.ts）。
 */
export function externalUsageLimits(
  settings: Pick<Settings, "usage">,
  session: Pick<DotSession, "brain" | "contextWindow" | "autoCompactLimit">,
  dotBrain: DotBrain | null,
): { limit: number | null; trigger: number; hard: number | null } {
  const u = settings.usage;
  const window = windowOverrideOf(session.brain, dotBrain) ?? session.contextWindow;
  const known = [window, session.autoCompactLimit].filter((n): n is number => n !== null && n > 0);
  const limit = known.length > 0 ? Math.min(...known) : null;
  if (limit === null) return { limit: null, trigger: u.warnAbsoluteTokens, hard: null };
  return { limit, trigger: Math.min(u.warnAbsoluteTokens, Math.floor(limit * u.warnFraction)), hard: Math.floor(limit * u.hardFraction) };
}

/**
 * 本会话上次完成的压缩（紧急压缩"一次输入只试一次"用）：外部大脑在原会话上的压缩（method native）里最新的那次；
 * 没有就是产生这个会话的那次（m3 的规则，API 会话只有这一种）。
 */
function lastCompactionOf(d: Draft, session: DotSession): DotCompaction | null {
  if (session.brain.kind !== "api") {
    const native = d
      .find("dotCompactions", { sessionId: session.id, status: "completed" }, { orderBy: "startedAt", desc: true, limit: 5 })
      .find((c) => c.method === "native");
    if (native) return native;
  }
  return session.compactionId ? (d.get("dotCompactions", session.compactionId) ?? null) : null;
}

/**
 * 对方报来一条真实读数（dot.turn.record 的 end、dot.session.usage 的 exact，m5-spec 2.12）：最近一次还没补记 tokensAfter
 * 的压缩（原会话上的 native，或者换出这个会话的那次）补记下来；平台发起的自动压缩（阈值、紧急）补记后仍 ≥ 触发点，算失败一次，
 * 会话的 compactFailures 加一（"效果不好"）。返回更新后的会话。
 */
export function noteExactReading(d: Draft, session: DotSession, tokens: number): DotSession {
  if (session.brain.kind === "api") return session;
  const recent = d.find("dotCompactions", { dotId: session.dotId, status: "completed" }, { orderBy: "startedAt", desc: true, limit: 5 });
  const c = recent.find((x) => x.tokensAfter === null && ((x.method === "native" && x.sessionId === session.id) || x.newSessionId === session.id));
  if (!c) return session;
  d.put("dotCompactions", { ...c, tokensAfter: tokens });
  // 平台发起的自动压缩（阈值、越过硬线的紧急压缩，A-COMPACT-4）才算；你点的、对方自己压缩的不算。
  if (c.by !== "opendots" || c.trigger === "manual") return session;
  if (tokens < externalUsageLimits(d.settings(), session, d.get("dots", session.dotId)?.brain ?? null).trigger) return session;
  const next = { ...session, compactFailures: session.compactFailures + 1 };
  d.put("dotSessions", next);
  return next;
}

/** 外部大脑的主动压缩收尾（dot.compaction.update 到 swapping、method native）。 */
function finishNativeCompaction(d: Draft, c: DotCompaction): void {
  d.put("dotCompactions", { ...c, status: "completed", tokensAfter: null, ...settleTurns(d, c), endedAt: d.now });
  const s = d.get("dotSessions", c.sessionId);
  if (s) d.put("dotSessions", { ...s, reseedPending: c.id, contextTokensEstimated: true });
  const dot = d.get("dots", c.dotId);
  if (!dot) return;
  // context_full、error 回到 idle；paused 保持（和 dot.session.compacted 一样，m3-spec 7.6）。
  const nextStatus = dot.status === "context_full" || dot.status === "error" ? "idle" : dot.status;
  let next = d.update("dots", dot.id, { compacting: false, status: nextStatus, ...(nextStatus === "idle" && dot.status !== "idle" ? { errorMessage: null } : {}) });
  // 全局暂停期间做完（m6-spec 4.7）：同 dot.session.compacted，改成因 platform 暂停、不唤醒。
  if ((dot.status === "context_full" || dot.status === "error") && holdAutoResumeForPlatformPause(d, dot, dot.status)) next = d.get("dots", dot.id)!;
  noteDotHealthChange(d, dot, next);
  // 有排着的投递或者要接着做时唤醒（补发跟着下一批一起送，m5-spec 3.9）；暂停的不唤醒。
  if (next.status !== "paused") {
    const waiting = d.count("deliveries", { dotId: dot.id, status: "pending" }) > 0;
    if (waiting || c.resume) d.effect({ type: "dot.wake", payload: { dotId: dot.id } });
  }
}

/**
 * 开始一次压缩（dot.compact 核对完之后；dot.update 换大脑时排的接替也走这里，m5-spec 2.1）：建 DotCompaction、
 * Dot.compacting=true、排 dot.compact 动作。什么时候跳过存记忆照 m3-spec 7.4：紧急压缩；会话里没有记忆工具；
 * Dot 在 paused / error / context_full。
 */
export function beginCompaction(
  d: Draft,
  dot: Dot,
  session: DotSession,
  opts: { trigger: CompactionTrigger; resume: boolean; tokensEstimate: number | null },
): { compactionId: string; status: CompactionStatus } {
  const skipFlush = opts.trigger === "emergency" || session.toolsetVersion < MEMORY_TOOLSET_MIN || NO_FLUSH_STATUSES.includes(dot.status);
  const id = d.newId("dotCompaction");
  const status: CompactionStatus = skipFlush ? "summarizing" : "saving_memory";
  d.put("dotCompactions", {
    id,
    dotId: dot.id,
    sessionId: session.id,
    newSessionId: null,
    trigger: opts.trigger,
    resume: opts.resume,
    status,
    memoryFlush: skipFlush ? "skipped" : "pending",
    // 平台做的压缩。外部大脑自己压缩的（brain）由 dot.compaction.native_completed 记。
    by: "opendots",
    flushFromOrdinal: null,
    method: null,
    tokensBefore: opts.tokensEstimate ?? session.lastContextTokens ?? 0,
    tokensAfter: null,
    cutOrdinal: null,
    summary: null,
    coveredFrom: null,
    costUsd: 0,
    turnIds: [],
    error: null,
    startedAt: d.now,
    endedAt: null,
  });
  // status 不变（m3-spec 7.7）：存记忆那一轮、摘要那一轮不把它改成 running。
  d.update("dots", dot.id, { compacting: true });
  d.effect({ type: "dot.compact", payload: { dotId: dot.id, compactionId: id } });
  return { compactionId: id, status };
}

/**
 * 一次压缩失败（m3-spec 7.8、7.9）：DotCompaction failed；Dot.compacting=false；自动压缩的旧会话 compactFailures 加一；
 * toContextFull 时 Dot 进 context_full 并通知你，否则发 compaction_failed；排 dot.wake，对齐照常续跑（7.10）。
 * dot.compaction.fail、重启对账（compacting 却没有动作）、dot.compact 动作本身失败（结果处理）共用。
 */
export function failCompaction(d: Draft, c: DotCompaction, reason: string, toFull: boolean): void {
  const error = oneLine(reason, 500);
  d.put("dotCompactions", { ...c, status: "failed", error, ...settleTurns(d, c), endedAt: d.now });
  const dot = d.get("dots", c.dotId);
  if (!dot) return;
  d.update("dots", dot.id, { compacting: false });
  // 自动压缩失败记一次（m3-spec 7.8）。外部大脑的会话上越过硬线的紧急压缩也记（m5-spec 2.12，A-COMPACT-4）：
  // 不然一直越线、一直在旧线程上失败，永远走不到接替和 context_full。API 大脑的紧急压缩失败照 m3 进 context_full，不用记。
  const s = d.get("dotSessions", c.sessionId);
  if (s && (c.trigger === "threshold" || (c.trigger === "emergency" && s.brain.kind !== "api"))) {
    d.put("dotSessions", { ...s, compactFailures: s.compactFailures + 1 });
  }
  const name = oneLine(dot.name, 60);
  if (toFull) {
    toContextFull(d, dot, `${name} 的上下文已满`, `${name} 压缩失败：${error}。可以点"重试压缩"，或者"新开会话"从头开始。`);
  } else {
    notify(d, "compaction_failed", `${name} 压缩失败`, `${name} 压缩失败：${error}。${failedNextStep(dot.status)}`, { dotId: dot.id });
  }
  d.effect({ type: "dot.wake", payload: { dotId: dot.id } });
}

/**
 * 外部大脑的压缩停在了某个阶段（Dot 暂停时进程要结束，压缩停在那一阶段、不算失败，m5-spec 2.12、2.13、2.14）：Dot 恢复成
 * 不暂停时（你恢复、放行、额度到点、下一个周期自动恢复）再排一个 dot.compact 动作，从停下的阶段接着做。
 * API 大脑的会话上的压缩暂停期间照做（m3-spec 7.7），不用排。动作重复了没关系：同一个队列串行，做完的压缩直接返回。
 */
export function resumeStalledCompaction(d: Draft, dotId: string): void {
  const dot = d.get("dots", dotId);
  if (!dot?.compacting || dot.status === "paused") return;
  for (const c of d.find("dotCompactions", { dotId, status: ["saving_memory", "summarizing", "swapping"] })) {
    const s = d.get("dotSessions", c.sessionId);
    if (!s || s.brain.kind === "api") continue;
    d.effect({ type: "dot.compact", payload: { dotId, compactionId: c.id } });
  }
}

/** 外部大脑的会话上、Dot 暂停着、停在某个阶段的压缩（重启时留着，恢复后接着做，见 resumeStalledCompaction）。 */
function stalledByPause(d: Draft, dot: Dot, c: DotCompaction): boolean {
  if (dot.status !== "paused") return false;
  const s = d.get("dotSessions", c.sessionId);
  return s !== null && s.brain.kind !== "api";
}

/**
 * compaction_failed 通知的后半句，按失败时 Dot 的状态说接下来会怎样（手动压缩可以从 context_full、error、paused 发起，7.12）。
 */
function failedNextStep(status: Dot["status"]): string {
  if (status === "context_full") return `上下文还是满的，可以再点"重试压缩"，或者"新开会话"从头开始。`;
  if (status === "error") return `它还停在出错状态，可以点"重试"或者"新开会话"。`;
  if (status === "paused") return "它还暂停着，恢复后在原来的会话上继续。";
  return "它会在原来的会话上继续。";
}

/**
 * 重启对账（m3-spec 7.10、8.8 第 2 条）：compacting 的 Dot，有没结束的 dot.compact 动作的照常重跑（数一个）；
 * 外部大脑的会话上因为暂停停下的也留着（恢复后接着做）；别的没有动作的（只可能是数据被手动改过）记失败，
 * 原因"重启时没有找到进行中的压缩"。返回接着做的 Dot 个数。
 */
export function reconcileCompactions(d: Draft): number {
  let resumed = 0;
  for (const dot of d.find("dots", {})) {
    if (!dot.compacting) continue;
    const queued = new Set<string>();
    for (const rec of d.effects({ queueKey: `dot:${dot.id}`, type: ["dot.compact"] })) {
      if (rec.body.type === "dot.compact") queued.add(rec.body.payload.compactionId);
    }
    const open = d.find("dotCompactions", { dotId: dot.id, status: ["saving_memory", "summarizing", "swapping"] });
    let alive = false;
    for (const c of open) {
      // 外部大脑的压缩因为暂停停在某个阶段（没有排着的动作）：留着，恢复后接着做（m5-spec 2.12）。
      if (queued.has(c.id) || stalledByPause(d, dot, c)) alive = true;
      else failCompaction(d, c, "重启时没有找到进行中的压缩", false);
    }
    if (alive) resumed++;
    else if (d.get("dots", dot.id)?.compacting) d.update("dots", dot.id, { compacting: false });
  }
  return resumed;
}
