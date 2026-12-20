// SPDX-License-Identifier: GPL-3.0-or-later
// 重启对账（5.8）：runtime.reconcile 一次性产生所有事件。
import { isProcessBound, type OutboxMessage } from "@opendots/contracts";
import { markUnconfirmed } from "../managed-repair.ts";
import { workflowTurnFinished } from "./workflow-state.ts";
import type { HandlerMap } from "../decide.ts";
import type { Draft } from "../draft.ts";
import { reconcileCompactions } from "./compaction.ts";
import { clip, deliver, notify, oneLine, setAgent } from "./helpers.ts";
import { reconcileReportedSpend } from "./spend.ts";
import { reconcileInfoTasks } from "./info.ts";
import { advanceFinishing, continueStop, formatReport, markUnconfirmedHostCommands, queueRecoveryCheckpoint } from "./lifecycle.ts";
import { settleReportStreak } from "../patrol.ts";
import { settleApprovalReview } from "../approval-review-response.ts";

type H = Pick<HandlerMap, "runtime.reconcile">;

const RESTART_REASON = "OpenDots 重启了，这个请求已无法回复";

interface DotNote {
  interrupted: string[];
  undelivered: string[];
  answers: string[];
}

export const reconcileHandlers: H = {
  "runtime.reconcile"(d, cmd) {
    const p = cmd.body.payload;
    const notes = new Map<string, DotNote>();
    const managedNotes = new Map<string, DotNote>();
    const noteOf = (dotId: string): DotNote => {
      let n = notes.get(dotId);
      if (!n) {
        n = { interrupted: [], undelivered: [], answers: [] };
        notes.set(dotId, n);
      }
      return n;
    };
    // 没有 Dot 的 Agent（你直接建的，m2-spec 6.2、7.8）：按 Agent 分段写进重启摘要，不产生投递。
    const userNotes = new Map<string, { title: string; note: DotNote }>();
    const userNoteOf = (agentId: string, title: string): DotNote => {
      let u = userNotes.get(agentId);
      if (!u) {
        u = { title, note: { interrupted: [], undelivered: [], answers: [] } };
        userNotes.set(agentId, u);
      }
      return u.note;
    };

    // Only the OS cleanup acknowledgements prove a whole owned tree is gone.
    // Unconfirmed records retain their lease and must block new writers.
    const confirmedCleaned = new Set(p.cleanedProcessIds);
    let cleaned = 0;
    for (const proc of d.find("processes", { status: "running" })) {
      if (!confirmedCleaned.has(proc.id)) continue;
      d.put("processes", { ...proc, status: "exited", terminateReason: "restart_cleanup", updatedAt: d.now });
      cleaned++;
    }

    // 第 5 步先做：绑定进程的动作取消，免得下面的状态变化又等着它们。
    let effectCount = 0;
    // 取消的动作里带着的、还没送到的消息正文（插话的正文还在待发列表里，下面会列出）。
    const unsentText = new Map<string, string[]>();
    const addUnsent = (agentId: string, text: string) => {
      if (!text.trim()) return;
      const l = unsentText.get(agentId) ?? [];
      l.push(text);
      unsentText.set(agentId, l);
    };
    for (const rec of d.effects({ status: ["pending", "running"] })) {
      if (!isProcessBound(rec.body.type)) continue;
      d.cancelEffect(rec, { force: true });
      effectCount++;
      const b = rec.body;
      const agentId = "agentId" in b.payload ? b.payload.agentId : null;
      const agent = agentId ? d.get("agents", agentId) : null;
      if (!agent || agent.pendingIntent === "limit_resume") continue;
      const pendingTurn = b.type === "agent.start" || b.type === "agent.send" ? b.payload.turnId :
        b.type === "agent.ensure_session" ? b.payload.turn?.turnId : undefined;
      if (pendingTurn && (rec.status === "running" || rec.attemptCount > 0) && agent.workOrderId &&
          d.get("workOrders", agent.workOrderId)?.managed) {
        markUnconfirmed(d, agent, pendingTurn, rec.effectId);
        continue;
      }
      if (b.type === "agent.send") addUnsent(agent.id, b.payload.text);
      else if (b.type === "agent.ensure_session" && b.payload.turn) addUnsent(agent.id, b.payload.turn.text);
      else if (b.type === "agent.start") {
        // 任务简报会重新发送，只列简报后面附带的部分。
        const t = b.payload.text;
        addUnsent(agent.id, t.startsWith(agent.brief) ? t.slice(agent.brief.length) : t);
      }
    }
    // 审核不可重放；待批派活拒绝，旧进程上的工具请求留待下面关闭。
    for (const request of d.find("requests", {})) {
      const audit = request.autoReview;
      if (!audit || !["queued", "reviewing"].includes(audit.status)) continue;
      if (request.kind === "spawn_approval") {
        settleApprovalReview(d, request, "deny", "服务重启，独立审核已停止，拒绝本次派活", audit.usage);
        continue;
      }
      d.put("requests", { ...request, autoReview: { ...audit,
        status: "stale", completedAt: d.now,
        reason: "服务重启，旧会话已失效，关闭本次审批", } });
    }

    // 第 3 步：Agent。
    let agentCount = 0;
    for (const a0 of d.find("agents", {})) {
      if (a0.status === "archived") {
        if (a0.sessionLoaded) setAgent(d, a0.id, { sessionLoaded: false });
        continue;
      }
      markUnconfirmedHostCommands(d, a0);
      const dropped: OutboxMessage[] = a0.outbox;
      // 进了外部智能体队列、还没处理的插话（Claude，m4-spec 5.8）：进程没了，和待发列表里的一样列为没送到。
      const cur0 = a0.currentTurnId ? d.get("agentTurns", a0.currentTurnId) : null;
      const queued = cur0 && cur0.status === "running" ? (cur0.queuedSteers ?? []) : [];
      if (cur0 && queued.length > 0) d.put("agentTurns", { ...cur0, queuedSteers: [] });
      const answerIds = a0.pendingAnswerRequestIds;
      let a = a0;
      if (a.sessionLoaded || dropped.length > 0 || answerIds.length > 0) {
        a = setAgent(d, a.id, { sessionLoaded: false, outbox: [], pendingAnswerRequestIds: [] });
      }
      const managed = !!a.workOrderId && !!d.get("workOrders", a.workOrderId)?.managed;
      const n: DotNote = managed ? { interrupted: [], undelivered: [], answers: [] } : a.dotId ? noteOf(a.dotId) : userNoteOf(a.id, a.title);
      if (managed) managedNotes.set(a.id, n);
      // 标题折成一行、截到 120 字，带上编号（和"被中断"那一行一样）：标题前 120 字相同的两个 Agent 也分得清，
      // Dot 要用 agent_send 重发时知道原来发给谁。
      const who = `「${oneLine(a.title, 120)}」（${a.id}）`;
      for (const m of [...dropped, ...queued]) n.undelivered.push(`- 给${who}：${clip(m.text, 300)}`);
      for (const t of unsentText.get(a.id) ?? []) n.undelivered.push(`- 给${who}：${clip(t.trim(), 300)}`);
      for (const rid of answerIds) {
        const r = d.get("requests", rid);
        if (r) n.answers.push(`- ${who}的提问「${clip(r.body, 120)}」已回答，下次它开新一轮时附上`);
      }
      const turn = a.currentTurnId ? d.get("agentTurns", a.currentTurnId) : null;
      const interruptTurn = () => {
        if (turn && turn.status === "running") d.put("agentTurns", { ...turn, status: "interrupted", completedAt: d.now });
      };
      switch (a.status) {
        case "starting": {
          agentCount++;
          if (managed || a.executionKind === "host" || a.workflowId) {
            setAgent(d, a.id, { briefSent: true, pendingIntent: null });
            interruptAgent(d, a.id, n);
            break;
          }
          if (a.pendingIntent === "limit_resume") {
            interruptTurn();
            setAgent(d, a.id, { status: "queued", queuedAt: d.now });
            break;
          }
          if (!a.nativeThreadId || !a.briefSent) {
            interruptTurn();
            setAgent(d, a.id, { status: "queued", pendingIntent: "start", queuedAt: d.now });
            break;
          }
          interruptAgent(d, a.id, n);
          break;
        }
        case "running":
        case "waiting":
          agentCount++;
          if (a.pendingIntent === "limit_resume") {
            // 额度续跑的这一轮还没真正开始（进程还在时走 agent.send）：退回 queued，照样续跑（5.8、D-156）。
            interruptTurn();
            setAgent(d, a.id, { status: "queued", queuedAt: d.now, finishing: null, interruptRequested: false });
            break;
          }
          interruptAgent(d, a.id, n);
          break;
        case "finishing": {
          agentCount++;
          const f = a.finishing;
          if (f) {
            setAgent(d, a.id, {
              finishing: { ...f, drainForced: true, followupSkippedReason: f.followupSkippedReason ?? "平台重启，没有追问汇报" },
            });
            advanceFinishing(d, a.id);
            // 重启后接着收尾，走过了项目检查、交过 done 或 partial 汇报的：清空 errorStreak（m2-spec 5.4）。
            settleReportStreak(d, a.id);
          }
          break;
        }
        case "stopping":
          agentCount++;
          continueStop(d, a.id);
          break;
        default:
          break;
      }
    }

    // 第 4 步：请求。
    let requestCount = 0;
    for (const r of d.find("requests", { responseCapability: "live", status: ["pending", "answered"] })) {
      requestCount++;
      if (r.kind === "agent_question" && (r.hasFullText || r.status === "answered")) {
        d.put("requests", { ...r, responseCapability: "message" });
      } else {
        d.put("requests", { ...r, status: "expired", responseCapability: "not_resumable", notResumableReason: RESTART_REASON, resolvedAt: d.now });
      }
    }

    // 第 8 步：Dot 自己。
    for (const dot of d.find("dots", {})) {
      if (dot.status === "running") d.update("dots", dot.id, { status: "idle" });
      for (const t of d.find("dotTurns", { dotId: dot.id, endedAt: null })) {
        d.put("dotTurns", { ...t, endedAt: d.now, errorKind: t.errorKind ?? "aborted", errorMessage: t.errorMessage ?? "平台重启" });
      }
    }

    // 所有被中断轮次已经收尾，必须在本命令末尾的第一次调度之前补齐花费。
    reconcileReportedSpend(d);
    reconcileMemoryRepos(d);
    // 压缩（m3-spec 7.10、8.8 第 2 条）：排着的 dot.compact 照常重跑；compacting 却没有动作的记失败。
    const compactions = reconcileCompactions(d);

    // 还在跑的信息搜集任务（m2-spec 4.8、7.8 第 1 条，D 块）：返回写进重启摘要的行。
    const info = reconcileInfoTasks(d);
    const infoLines = info.lines;

    // 第 6 步：通知 Dot 和你。"通知了几个 Dot"把只收到 info_failed 的也算上（同一个 Dot 只算一次）。
    const affectedDots = new Set(info.notifiedDotIds);
    for (const [agentId, n] of managedNotes) {
      const dotId = d.get("agents", agentId)?.dotId;
      const lines = [...n.interrupted, ...n.undelivered, ...n.answers];
      if (!dotId || !lines.length) continue;
      deliver(d, { dotId, agentId, kind: "platform_notice", source: "platform", text: ["平台重启，请先核对执行结果。", ...lines].join("\n") });
      affectedDots.add(dotId);
    }
    for (const [dotId, n] of notes) {
      if (n.interrupted.length + n.undelivered.length + n.answers.length === 0) continue;
      affectedDots.add(dotId);
      const parts = ["平台重启了。"];
      if (n.interrupted.length) parts.push(`以下 Agent 被中断：\n${n.interrupted.join("\n")}`);
      if (n.undelivered.length) parts.push(`以下消息没有送达：\n${n.undelivered.join("\n")}`);
      if (n.answers.length) parts.push(`以下答案还没送到：\n${n.answers.join("\n")}`);
      parts.push("是否续跑、是否重发由你决定：用 agent_send 发消息，平台会先恢复会话再开新一轮。");
      deliver(d, { dotId, kind: "platform_notice", source: "platform", text: parts.join("\n"), attrs: { restart: p.startedAt } });
    }
    if (!p.firstStart) {
      notify(
        d,
        "restart_summary",
        "OpenDots 已重启",
        [
          `清理残留进程 ${p.cleanedProcessIds.length} 个；中断或恢复的 Agent ${agentCount} 个；过期或转换的请求 ${requestCount} 个；取消的动作 ${effectCount} 个；通知了 ${affectedDots.size} 个 Dot。`,
          ...(d.count("processes", { status: "running" }) > 0 ? ["还有残留进程尚未确认整棵进程树退出，可写任务继续等待，不能假定上次命令没有执行。"] : []),
          ...userAgentSections(userNotes),
          ...(infoLines.length > 0 ? [`信息搜集：\n${infoLines.join("\n")}`] : []),
          ...(compactions > 0 ? [`${compactions} 个 Dot 的压缩在重启后接着做。`] : []),
        ].join("\n\n"),
      );
    }
    d.emit({
      type: "runtime.reconciled",
      payload: { startedAt: p.startedAt, agents: agentCount, requests: requestCount, effects: effectCount, cleanedProcesses: Math.max(cleaned, p.cleanedProcessIds.length) },
    });
  },
};

/** 没有 Dot 的 Agent 在重启摘要里的段落，每个 Agent 一段；什么都没有的不写。 */
function userAgentSections(userNotes: ReadonlyMap<string, { title: string; note: DotNote }>): string[] {
  const out: string[] = [];
  for (const [agentId, { title, note: n }] of userNotes) {
    if (n.interrupted.length + n.undelivered.length + n.answers.length === 0) continue;
    const parts = [`你直接管的 Agent「${oneLine(title, 120)}」（${agentId}）：`];
    if (n.interrupted.length) parts.push(`被中断：\n${n.interrupted.join("\n")}`);
    if (n.undelivered.length) parts.push(`没有送达的消息：\n${n.undelivered.join("\n")}`);
    if (n.answers.length) parts.push(`还没送到的答案：\n${n.answers.join("\n")}`);
    out.push(parts.join("\n"));
  }
  return out;
}

/** running / waiting 的：这一轮改为 interrupted，Agent 改为 interrupted，做一次检查点提交（5.8 第 3 步）。 */
function interruptAgent(d: Draft, agentId: string, n: DotNote): void {
  const a = d.get("agents", agentId)!;
  const turn = a.currentTurnId ? d.get("agentTurns", a.currentTurnId) : null;
  if (turn && turn.status === "running") d.put("agentTurns", { ...turn, status: "interrupted", completedAt: d.now, endKind: "interrupt" });
  if (turn) workflowTurnFinished(d, a, turn, false);
  queueRecoveryCheckpoint(d, a);
  setAgent(d, a.id, { status: "interrupted", interruptRequested: false, finishing: null });
  const report = turn?.report ? `\n  这一轮交过汇报：\n${formatReport(turn.report, turn.reportFile)}` : "";
  n.interrupted.push(`- 「${oneLine(a.title, 120)}」（${a.id}）${a.executionKind === "host" ? "：系统操作结果可能未确认，续跑前请核实，不自动重放命令。" : ""}${report}`);
}

/**
 * 记忆仓库（m3-spec 8.8 第 1 条，B 块）：git 里落后于读模型、又没有排着的提交或重建的，补排一个 memory.commit。
 * 排着的（pending、running）不绑定进程，执行器重启后照常重跑（m3-spec 8.5）。
 */
function reconcileMemoryRepos(d: Draft): void {
  for (const repo of d.find("memoryRepos", {})) {
    if (repo.committedRev >= repo.headRev) continue;
    if (d.effects({ queueKey: `memory:${repo.id}`, type: ["memory.commit", "memory.repo.rebuild"] }).length > 0) continue;
    d.effect({ type: "memory.commit", payload: { scope: repo.id } });
  }
}
