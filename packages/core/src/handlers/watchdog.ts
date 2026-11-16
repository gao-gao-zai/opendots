// SPDX-License-Identifier: GPL-3.0-or-later
// 看门狗（5.6）和两个定时器：额度续跑（D-156）、账号受限到期。
import type { HandlerMap } from "../decide.ts";
import type { Draft } from "../draft.ts";
import { deliverToAgentDot, notify, reject, setAgent } from "./helpers.ts";
import { advanceFinishing } from "./lifecycle.ts";

type H = Pick<HandlerMap, "watchdog.fire" | "limit.resume_due" | "account.limit_expired">;

function skip(d: Draft, commandType: string, objectId: string, reason: string): void {
  d.emit({ type: "timer.skipped", payload: { commandType, objectId, reason } });
}

export const watchdogHandlers: H = {
  "watchdog.fire"(d, cmd) {
    const p = cmd.body.payload;
    const fired = () => d.emit({ type: "watchdog.fired", payload: { rule: p.rule, objectId: p.objectId, version: p.version, repeat: p.repeat } });
    const s = d.settings().watchdog;
    switch (p.rule) {
      case "running_silent": {
        const a = d.get("agents", p.objectId);
        if (!a || a.status !== "running" || a.version !== p.version) return skip(d, "watchdog.fire", p.objectId, "状态已经变了");
        fired();
        deliverToAgentDot(d, a, "watchdog", "platform", `Agent「${a.title}」已经 ${s.runningSilentMin} 分钟没有动静了。可以用 agent_read 看看它在做什么，必要时中断或停止。`);
        return;
      }
      case "stopping_timeout": {
        const a = d.get("agents", p.objectId);
        if (!a || a.status !== "stopping" || !a.stopping || a.stopping.timedOut || a.version !== p.version) {
          return skip(d, "watchdog.fire", p.objectId, "状态已经变了");
        }
        fired();
        // 停止超时：释放并发名额，通知你（4.5）。
        setAgent(d, a.id, { stopping: { ...a.stopping, timedOut: true } });
        notify(d, "stop_timed_out", `${a.title} 停止超时`, `进程在 ${s.stoppingTimeoutMin} 分钟内没有全部退出，已释放并发名额。可能需要手动检查残留进程。`, {
          dotId: a.dotId,
          agentId: a.id,
        });
        return;
      }
      case "approval_waiting": {
        const r = d.get("requests", p.objectId);
        // 审批提醒会重复（第一次之后每 approvalRepeatMin 分钟一次）：用提醒序号去重，每个序号只提醒一回。
        const nth = p.repeat ?? 1;
        if (!r || r.status !== "pending" || r.kind !== "agent_approval" || nth <= r.reminders) return skip(d, "watchdog.fire", p.objectId, "已经处理过");
        fired();
        d.put("requests", { ...r, reminders: nth });
        const a = r.agentId ? d.get("agents", r.agentId) : null;
        const again = nth > 1 ? `（第 ${nth} 次提醒）` : "";
        notify(d, "approval_waiting", `有审批在等你：${r.title}${again}`, a ? `Agent「${a.title}」在等你的审批。` : r.body.slice(0, 200), { dotId: r.dotId, agentId: r.agentId });
        return;
      }
      case "question_waiting": {
        const r = d.get("requests", p.objectId);
        // 提问只提醒一次：版本用提醒次数（0），提醒过就加一。
        if (!r || r.status !== "pending" || r.reminders !== p.version) return skip(d, "watchdog.fire", p.objectId, "已经处理过");
        fired();
        d.put("requests", { ...r, reminders: r.reminders + 1 });
        const a = r.agentId ? d.get("agents", r.agentId) : null;
        if (r.isBlocking) {
          notify(d, "question_waiting", `Agent 的提问在等回答：${r.title}`, r.body.slice(0, 500), { dotId: r.dotId, agentId: r.agentId });
        } else if (a) {
          deliverToAgentDot(d, a, "watchdog", "platform", `Agent「${a.title}」的提问还没人回答（requestId=${r.id}）：\n${r.body.slice(0, 1000)}`, { request: r.id });
        }
        return;
      }
      case "drain_commands": {
        const a = d.get("agents", p.objectId);
        if (!a || a.status !== "finishing" || a.finishing?.step !== 1 || a.version !== p.version) return skip(d, "watchdog.fire", p.objectId, "状态已经变了");
        fired();
        // 等命令结束超时：结束进程树，继续收尾（4.8 第 1 步）。
        d.effect({ type: "process.terminate", payload: { processId: null, ownerKind: "agent", ownerId: a.id, reason: "command_timeout" } });
        setAgent(d, a.id, {
          sessionLoaded: false,
          finishing: { ...a.finishing, drainForced: true, followupSkippedReason: a.finishing.followupSkippedReason ?? "命令超时，进程已结束，没有追问汇报" },
        });
        advanceFinishing(d, a.id);
        return;
      }
      case "finishing_stuck": {
        const a = d.get("agents", p.objectId);
        if (!a || a.status !== "finishing" || a.version !== p.version) return skip(d, "watchdog.fire", p.objectId, "状态已经变了");
        fired();
        deliverToAgentDot(d, a, "watchdog", "platform", `Agent「${a.title}」的收尾已经 ${s.finishingStuckMin} 分钟没完成（第 ${a.finishing?.step ?? "?"} 步）。`);
        return;
      }
      case "idle_close": {
        const a = d.get("agents", p.objectId);
        if (!a || !["idle", "completed", "limited"].includes(a.status) || !a.sessionLoaded || a.version !== p.version) {
          return skip(d, "watchdog.fire", p.objectId, "状态已经变了");
        }
        fired();
        d.effect({ type: "agent.close_idle", payload: { agentId: a.id, generation: a.generation } });
        return;
      }
      // 里程碑 2 的三条（m2-spec 5.2、5.4）由 C 块实现。不写的话命令被接受却没有事件，decide 会抛错。
      case "model_patrol":
      case "work_order_deadline":
      case "work_order_unaccepted":
        reject("bad_request", `未实现：${p.rule}`);
    }
  },

  "limit.resume_due"(d, cmd) {
    const p = cmd.body.payload;
    const a = d.get("agents", p.agentId);
    if (!a || a.status !== "limited" || a.limited?.sinceSequence !== p.sinceSequence) {
      return skip(d, "limit.resume_due", p.agentId, "已经不在这一次受限里了");
    }
    // 记上"额度续跑"的意图，由 schedule 按名额和写锁续跑（D-156）。
    setAgent(d, a.id, { status: "queued", pendingIntent: "limit_resume", queuedAt: d.now, limited: null });
    d.result = { agentId: a.id };
  },

  "account.limit_expired"(d, cmd) {
    const p = cmd.body.payload;
    const acc = d.get("accounts", p.accountId);
    if (!acc || acc.limitedUntil !== p.limitedUntil) return skip(d, "account.limit_expired", p.accountId, "受限时间已经变了");
    d.put("accounts", { ...acc, limitedUntil: null, updatedAt: d.now });
    // 没有自动续跑时间、但存着消息或答案的受限 Agent：额度好了就按存着的消息开新一轮（4.8、4.9）。
    for (const a of d.find("agents", { accountId: acc.id, status: "limited" })) {
      if (a.limited?.resumeAt) continue;
      if (a.outbox.length === 0 && a.pendingAnswerRequestIds.length === 0) continue;
      setAgent(d, a.id, { status: "idle", limited: null });
    }
  },
};
