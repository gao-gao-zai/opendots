// SPDX-License-Identifier: GPL-3.0-or-later
// 压缩（m3-spec 第 7 节、8.2）：发起、阶段推进、换上新会话、失败。
// 状态机见 m3-spec 2.4：saving_memory → summarizing → swapping → completed，任何一步都可能 failed。
// 归 D 块。阶段由 DotRuntime（server/src/dot/runtime.ts）推进，这里只管状态和副作用。
import { COMPACTION_TERMINAL, newSessionBrainFields, type CompactionStatus, type Dot, type DotCompaction, type DotSession } from "@opendots/contracts";
import { dotCostOnDay, localDayRange } from "../cost.ts";
import type { HandlerMap } from "../decide.ts";
import type { Draft } from "../draft.ts";
import { dropStaleProfileDeliveries } from "./dot.ts";
import { must, notImplemented, notify, oneLine, reject } from "./helpers.ts";
import { noteDotHealthChange } from "./workorder-health.ts";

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
    if (!dot.currentSessionId) reject("invalid_state", "这个 Dot 还没有会话");
    const session = must(d, "dotSessions", dot.currentSessionId, "会话");
    const auto = p.trigger !== "manual";
    const name = oneLine(dot.name, 60);

    // 一次输入只试一次（m3-spec 7.9）：紧急压缩产生的新会话还没成功过一次请求，又要紧急压缩，就不压了。
    if (p.trigger === "emergency" && session.compactionId && session.contextTokensEstimated) {
      const parent = d.get("dotCompactions", session.compactionId);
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
      // 自动压缩失败到了上限，这个会话不再自动压缩，只等你点按钮或者长到硬上限（m3-spec 7.8）。
      if (p.trigger === "threshold" && session.compactFailures >= d.settings().compaction.autoFailuresMax) {
        reject("limit_exceeded", `自动压缩已经失败 ${session.compactFailures} 次，不再自动重试`);
      }
      // 日花费上限（m3-spec 7.7）：开始自动压缩前先查，到了就不开始，照现有规则暂停 Dot 并通知你。
      const daily = d.settings().runaway.dailyCostUsd;
      if (daily !== null && dotCostOnDay(d, dot.id, localDayRange(Date.parse(d.now))) >= daily) {
        // 已经暂停的不再暂停一次（没有事件可写），照"到了上限"拒绝。
        if (dot.status === "paused") reject("limit_exceeded", "今天的花费达到上限，没有开始压缩");
        noteDotHealthChange(d, dot, d.update("dots", dot.id, { status: "paused", pauseReason: "daily_cost" }));
        notify(d, "dot_auto_paused", `${dot.name} 已自动暂停`, "今天的花费达到上限（失控保护，3.7），没有开始压缩。检查对话后可以恢复。", {
          dotId: dot.id,
        });
        d.result = { compactionId: null, status: "paused" };
        return;
      }
    }

    // 什么时候跳过存记忆（m3-spec 7.4）：紧急压缩；会话里没有记忆工具；Dot 在 paused / error / context_full。
    const skipFlush = p.trigger === "emergency" || session.toolsetVersion < MEMORY_TOOLSET_MIN || NO_FLUSH_STATUSES.includes(dot.status);
    const id = d.newId("dotCompaction");
    const status: CompactionStatus = skipFlush ? "summarizing" : "saving_memory";
    d.put("dotCompactions", {
      id,
      dotId: dot.id,
      sessionId: session.id,
      newSessionId: null,
      trigger: p.trigger,
      resume: p.resume,
      status,
      memoryFlush: skipFlush ? "skipped" : "pending",
      // 里程碑 5（m5-spec 13.3）：平台做的压缩。外部大脑自己压缩的（brain）由 A 块的 dot.compaction.native_completed 记。
      by: "opendots",
      flushFromOrdinal: null,
      method: null,
      tokensBefore: p.tokensEstimate ?? session.lastContextTokens ?? 0,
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
    d.result = { compactionId: id, status };
  },

  "dot.compaction.update"(d, cmd) {
    const p = cmd.body.payload;
    const c = openCompaction(d, p.compactionId);
    if (STATUS_ORDER[p.status] < STATUS_ORDER[c.status]) reject("conflict", `压缩已经到了 ${c.status}，不能回到 ${p.status}`);
    const turnIds = p.turnIds ? [...new Set([...c.turnIds, ...p.turnIds])] : c.turnIds;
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
      // 里程碑 5（m5-spec 2.2）：API 大脑的初值；外部大脑由 A 块改写。
      ...newSessionBrainFields(),
    };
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
      tokensAfter: p.newSession.contextTokens,
      cutOrdinal: p.cutOrdinal,
      ...settleTurns(d, c),
      endedAt: d.now,
    });
    // context_full、error、running 回到 idle；paused 不论谁暂停的都保持（m3-spec 7.6）。
    const nextStatus = dot.status === "paused" ? "paused" : "idle";
    const next = d.update("dots", dot.id, {
      currentSessionId: sid,
      compacting: false,
      status: nextStatus,
      errorMessage: nextStatus === "idle" ? null : dot.errorMessage,
    });
    noteDotHealthChange(d, dot, next);
    // 新系统提示词里已经是 profileRev 那一版档案（m3-spec 6.3）。
    dropStaleProfileDeliveries(d, dot.id, p.newSession.profileRev);
    // 有排着的投递或者要接着做时唤醒；暂停的不唤醒（m3-spec 7.6、7.7）。
    if (nextStatus !== "paused") {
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

  // 里程碑 5（m5-spec 2.12）：外部大脑自己压缩完了，记一条 by=brain 的压缩。A 块。
  "dot.compaction.native_completed"() {
    notImplemented("dot.compaction.native_completed（A 块，core/src/handlers/compaction.ts）");
  },
};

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
  if (c.trigger === "threshold") {
    const s = d.get("dotSessions", c.sessionId);
    if (s) d.put("dotSessions", { ...s, compactFailures: s.compactFailures + 1 });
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
 * 没有动作的（只可能是数据被手动改过）记失败，原因"重启时没有找到进行中的压缩"。返回接着做的 Dot 个数。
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
      if (queued.has(c.id)) alive = true;
      else failCompaction(d, c, "重启时没有找到进行中的压缩", false);
    }
    if (alive) resumed++;
    else if (d.get("dots", dot.id)?.compacting) d.update("dots", dot.id, { compacting: false });
  }
  return resumed;
}
