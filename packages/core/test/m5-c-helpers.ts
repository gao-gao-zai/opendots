// SPDX-License-Identifier: GPL-3.0-or-later
// 里程碑 5 C 块（花费、预算、定时）的单元测试共用：有计量的 Claude Agent、记花费、设上限、看门狗的两条新规则。
import { CLAUDE_RUNTIME_ID, ids, type AgentSpend, type CommandBodyInput } from "@opendots/contracts";
import type { CoreSim } from "../src/testing.ts";
import { enableClaude, ensureBuiltin } from "./m4-a-helpers.ts";
import { setup, spawn } from "./regress/helpers.ts";

export const DAY_MS = 86_400_000;
export const HOUR_MS = 3_600_000;

let dedupe = 0;

/**
 * regress 的 setup()，再启用 Claude（API 密钥、经代理：有计量）。时钟先拨到 1 月 10 日 04:00（UTC），
 * 不管进程在哪个时区，"今天""这个月"都在月中，往后拨一两天不跨月。
 */
export function world(opts: { maxAgents?: number } = {}) {
  const x = setup({ maxAgents: opts.maxAgents ?? 10 });
  x.s.advance(9 * DAY_MS + 4 * HOUR_MS);
  ensureBuiltin(x.s);
  enableClaude(x.s);
  return x;
}

/** 你派一个 Claude Agent（有计量），返回编号。 */
export function claudeAgent(s: CoreSim, dotId: string, workspaceId: string, extra: Record<string, unknown> = {}): string {
  const r = spawn(s, dotId, workspaceId, { runtimeId: CLAUDE_RUNTIME_ID, preset: "read_only", dedupeKey: `c${++dedupe}`, ...extra });
  // 不是 Codex 的派活要你批准（m4-spec 3.5）：这里直接批。
  if (r.approvalRequestId) s.run("user", { type: "request.respond", payload: { requestId: r.approvalRequestId, by: "user", optionId: "approve" } });
  return r.agentId;
}

/** 你派一个 Codex Agent（还没记过花费时不计量）。 */
export function codexAgent(s: CoreSim, dotId: string, workspaceId: string, extra: Record<string, unknown> = {}): string {
  return spawn(s, dotId, workspaceId, { preset: "read_only", dedupeKey: `x${++dedupe}`, ...extra }).agentId;
}

/** 启动成功、这一轮跑起来。Claude 的线程编号是派活时生成的会话编号。 */
export function run(s: CoreSim, agentId: string) {
  const a = s.get("agents", agentId);
  const eff = s.one("agent.start", (e) => (e.body.payload as { agentId?: string }).agentId === agentId);
  s.succeed(eff, { nativeThreadId: a.nativeThreadId ?? `thr-${agentId.slice(-4)}`, processId: `prc_${agentId.slice(-4)}`, headCommit: "c0ffee" });
  const b = s.get("agents", agentId);
  s.ingest(agentId, { type: "turn.updated", turnId: b.currentTurnId!, status: "running", nativeTurnId: "t1" });
  return s.get("agents", agentId);
}

/** 这个 Agent 最近的一轮。 */
export function lastTurn(s: CoreSim, agentId: string) {
  return s.state.find("agentTurns", { agentId }, { orderBy: "ordinal", desc: true, limit: 1 })[0]!;
}

/** 一份累计用量（代理估的，complete 为 false）。 */
export function spendOf(seq: number, costUsd: number | null, over: Partial<AgentSpend> = {}): AgentSpend {
  return {
    seq,
    requests: seq,
    inputTokens: 100 * seq,
    outputTokens: 10 * seq,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    cacheWrite1hTokens: 0,
    model: "claude-sonnet-4-5",
    costUsd,
    source: "proxy_estimate",
    priceRef: "catalog:anthropic/claude-sonnet-4-5",
    complete: false,
    ...over,
  };
}

/** 记一次花费（命令编号照 ids.spendRecord）。不给 turnId 时记在最近的一轮上。 */
export function record(s: CoreSim, agentId: string, seq: number, costUsd: number | null, over: Partial<AgentSpend> & { turnId?: string } = {}) {
  const { turnId: t, ...rest } = over;
  const turnId = t ?? lastTurn(s, agentId).id;
  return s.try(
    "runtime",
    { type: "agent.spend.record", payload: { agentId, turnId, spend: spendOf(seq, costUsd, rest) } } as CommandBodyInput,
    ids.spendRecord(turnId, seq),
  );
}

/** 你给 Dot 设上限。 */
export function setDotBudget(s: CoreSim, dotId: string, budget: Record<string, unknown>) {
  return s.run("user", { type: "dot.update", payload: { dotId, budget } } as CommandBodyInput);
}

export function setBudgetSettings(s: CoreSim, budget: Record<string, unknown>) {
  return s.run("user", { type: "settings.update", payload: { patch: { budget } } } as CommandBodyInput);
}

let fires = 0;

/** 看门狗提交一条 watchdog.fire（命令编号照 ids.watchdog；同一个 version 再交一次时可以给 again 让编号不同）。 */
export function fire(s: CoreSim, rule: "schedule_due" | "budget_period", objectId: string, version: number, repeat: number | null = null, commandId?: string) {
  return s.run(
    "watchdog",
    { type: "watchdog.fire", payload: { rule, objectId, version, repeat } } as CommandBodyInput,
    commandId ?? `${ids.watchdog(rule, objectId, version, repeat ?? undefined)}:t${++fires}`,
  );
}

export function interrupts(s: CoreSim, agentId?: string) {
  return s.pending("agent.interrupt", (e) => !agentId || (e.body.payload as { agentId: string }).agentId === agentId);
}

export function notes(s: CoreSim, kind: string) {
  return s.state.find("notifications", { kind: kind as never }, { orderBy: "createdAt" });
}
