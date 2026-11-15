// SPDX-License-Identifier: GPL-3.0-or-later
// 看门狗的规则（m1-spec 5.6）：纯函数，读读模型和内存里的最后活动时间，算出这一次要提交的 watchdog.fire。
// 去重靠命令编号（5.2）：编号里带对象版本，同一个状态只触发一次；审批提醒再带提醒序号，按间隔重复。
import { ids, type Agent, type Command, type CommandPayload, type Settings } from "@opendots/contracts";
import type { StateView } from "@opendots/core";
import type { ActivityTracker } from "../types.ts";

export type WatchdogFire = CommandPayload<"watchdog.fire">;
export type WatchdogRule = WatchdogFire["rule"];
export type WatchdogSettings = Settings["watchdog"];

export interface WatchdogInput {
  nowMs: number;
  settings: WatchdogSettings;
  activity: ActivityTracker;
}

const MINUTE_MS = 60_000;

function parseMs(iso: string | null | undefined): number | null {
  if (!iso) return null;
  const t = Date.parse(iso);
  return Number.isNaN(t) ? null : t;
}

/**
 * 最后一次有动静的时间：内存里的追踪器、快照里的 lastActivityAt、updatedAt 取最晚的。
 * 带上 updatedAt，是为了刚进入 running 的 Agent 不会因为上一轮留下的旧时间立即误报。
 */
export function lastActivityMs(agent: Agent, activity: ActivityTracker): number | null {
  let best: number | null = null;
  for (const t of [activity.lastActivity(agent.id), parseMs(agent.lastActivityAt), parseMs(agent.updatedAt)]) {
    if (t !== null && (best === null || t > best)) best = t;
  }
  return best;
}

export function evaluateWatchdog(view: Pick<StateView, "find">, input: WatchdogInput): WatchdogFire[] {
  const { nowMs, settings: s } = input;
  const out: WatchdogFire[] = [];
  const fire = (rule: WatchdogRule, objectId: string, version: number, repeat: number | null = null) =>
    out.push({ rule, objectId, version, repeat });
  const ageOf = (iso: string | null | undefined): number | null => {
    const t = parseMs(iso);
    return t === null ? null : nowMs - t;
  };

  // running 下多久没有动静
  for (const a of view.find("agents", { status: "running" })) {
    const last = lastActivityMs(a, input.activity);
    if (last !== null && nowMs - last >= s.runningSilentMin * MINUTE_MS) fire("running_silent", a.id, a.version);
  }

  // stopping 超时，从结束进程那一步开始算（4.5）
  for (const a of view.find("agents", { status: "stopping" })) {
    if (!a.stopping || a.stopping.timedOut) continue;
    const age = ageOf(a.stopping.terminateIssuedAt);
    if (age !== null && age >= s.stoppingTimeoutMin * MINUTE_MS) fire("stopping_timeout", a.id, a.version);
  }

  // finishing：第 1 步等命令结束（4.8），以及整个收尾卡住
  for (const a of view.find("agents", { status: "finishing" })) {
    if (!a.finishing) continue;
    const age = ageOf(a.finishing.startedAt);
    if (age === null) continue;
    // 已经强制结束过进程树（drainForced）的不再触发
    if (a.finishing.step === 1 && !a.finishing.drainForced && age >= s.drainCommandsMin * MINUTE_MS) {
      fire("drain_commands", a.id, a.version);
    }
    if (age >= s.finishingStuckMin * MINUTE_MS) fire("finishing_stuck", a.id, a.version);
  }

  // 空闲进程（D-150）
  for (const a of view.find("agents", { status: ["idle", "completed", "limited"] })) {
    if (!a.sessionLoaded) continue;
    const age = ageOf(a.idleSince);
    if (age !== null && age >= s.idleCloseMin * MINUTE_MS) fire("idle_close", a.id, a.version);
  }

  // 审批没人回复：第一次之后按间隔重复，提醒序号从 1 开始
  const firstMs = s.approvalRemindMin * MINUTE_MS;
  const repeatMs = s.approvalRepeatMin * MINUTE_MS;
  for (const r of view.find("requests", { kind: "agent_approval", status: "pending" })) {
    const age = ageOf(r.createdAt);
    if (age === null || age < firstMs) continue;
    fire("approval_waiting", r.id, 0, 1 + Math.floor((age - firstMs) / repeatMs));
  }

  // 提问没人回答：阻塞式和异步式的时限不同
  for (const r of view.find("requests", { kind: "agent_question", status: "pending" })) {
    const age = ageOf(r.createdAt);
    const limit = (r.isBlocking ? s.blockingQuestionMin : s.asyncQuestionMin) * MINUTE_MS;
    if (age !== null && age >= limit) fire("question_waiting", r.id, 0);
  }

  return out;
}

export function watchdogCommand(f: WatchdogFire, issuedAt: string): Command {
  return {
    commandId: ids.watchdog(f.rule, f.objectId, f.version, f.repeat ?? undefined),
    actor: "watchdog",
    issuedAt,
    body: { type: "watchdog.fire", payload: f },
  };
}
