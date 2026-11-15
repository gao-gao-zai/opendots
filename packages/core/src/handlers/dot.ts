// SPDX-License-Identifier: GPL-3.0-or-later
// Dot 的命令（2.3、3.2、3.7、3.8）。
import type { Dot } from "@opendots/contracts";
import type { HandlerMap } from "../decide.ts";
import type { Draft } from "../draft.ts";
import { checkDotCommand, deliver, must, newRequest, notify, reject } from "./helpers.ts";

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
>;

function setDot(d: Draft, id: string, patch: Partial<Dot>): Dot {
  return d.update("dots", id, patch);
}

function requireCurrentSession(d: Draft, dot: Dot, sessionId: string): void {
  if (dot.currentSessionId !== sessionId) reject("conflict", "这个会话已经结束");
}

export const dotHandlers: H = {
  "dot.create"(d, cmd) {
    const p = cmd.body.payload;
    for (const pid of p.projectIds) must(d, "projects", pid, "项目");
    const id = d.newId("dot");
    d.put("dots", {
      id,
      name: p.name,
      charter: p.charter,
      model: p.model,
      projectIds: p.projectIds,
      permissionCeiling: p.permissionCeiling,
      orchestrationGuide: p.orchestrationGuide,
      status: "idle",
      pauseReason: null,
      errorMessage: null,
      currentSessionId: null,
      rotating: true,
      usageWarned: false,
      createdAt: d.now,
      updatedAt: d.now,
    });
    // 第一个会话由 DotRuntime 生成系统提示词和信封标记（3.8、3.9）。
    d.effect({ type: "dot.session.rotate", payload: { dotId: id, oldSessionId: null } });
    d.result = { dotId: id };
  },

  "dot.update"(d, cmd) {
    const p = cmd.body.payload;
    must(d, "dots", p.dotId, "Dot");
    if (p.projectIds) for (const pid of p.projectIds) must(d, "projects", pid, "项目");
    const patch: Partial<Dot> = {};
    if (p.name !== undefined) patch.name = p.name;
    if (p.charter !== undefined) patch.charter = p.charter;
    if (p.model !== undefined) patch.model = p.model;
    if (p.projectIds !== undefined) patch.projectIds = p.projectIds;
    if (p.permissionCeiling !== undefined) patch.permissionCeiling = p.permissionCeiling;
    if (p.orchestrationGuide !== undefined) patch.orchestrationGuide = p.orchestrationGuide;
    setDot(d, p.dotId, patch);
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
    setDot(d, p.dotId, { status: "paused", pauseReason: p.reason });
    if (p.reason !== "user") {
      const why = { runaway_tool_calls: "这一批工具调用次数超过上限", runaway_model_requests: "这一批模型请求次数超过上限", daily_cost: "今天的花费达到上限" }[p.reason];
      notify(d, "dot_auto_paused", `${dot.name} 已自动暂停`, `${why}（失控保护，3.7）。检查对话后可以恢复。`, { dotId: dot.id });
    }
    d.result = { dotId: dot.id, status: "paused" };
  },

  "dot.resume"(d, cmd) {
    const dot = must(d, "dots", cmd.body.payload.dotId, "Dot");
    if (dot.status !== "paused") reject("invalid_state", "Dot 没有暂停");
    setDot(d, dot.id, { status: "idle", pauseReason: null });
    d.effect({ type: "dot.wake", payload: { dotId: dot.id } });
    d.result = { dotId: dot.id, status: "idle" };
  },

  "dot.retry"(d, cmd) {
    const dot = must(d, "dots", cmd.body.payload.dotId, "Dot");
    if (dot.status !== "error") reject("invalid_state", "Dot 没有出错");
    setDot(d, dot.id, { status: "idle", errorMessage: null });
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
    });
    // 任何状态都回到 idle；你暂停的，新会话里仍是 paused（2.3）。
    const keepPaused = dot.status === "paused" && dot.pauseReason === "user";
    setDot(d, dot.id, {
      currentSessionId: sid,
      rotating: false,
      usageWarned: false,
      status: keepPaused ? "paused" : "idle",
      pauseReason: keepPaused ? "user" : null,
      errorMessage: null,
    });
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
      excluded: false,
      createdAt: d.now,
      message: p.message,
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
        notify(d, "usage_warning", `${dot.name} 的上下文用量较高`, `当前约 ${p.contextTokens} token。里程碑 1 没有压缩，可以\"新开会话\"。`, { dotId: dot.id });
      }
    }
  },

  "dot.ask_user"(d, cmd) {
    const p = cmd.body.payload;
    const dot = must(d, "dots", p.dotId, "Dot");
    checkDotCommand(d, cmd, dot);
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
};
