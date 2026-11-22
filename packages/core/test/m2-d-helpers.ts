// SPDX-License-Identifier: GPL-3.0-or-later
// D 块（信息搜集）单元测试共用的小工具：配好信息搜集模型的模拟器、总 Dot、直接改读模型、登记任务、执行器回结果。
import type { EffectRecord, InfoResult, InfoUsage } from "@opendots/contracts";
import { Draft } from "../src/draft.ts";
import { CoreSim, MODEL, setup } from "./regress/helpers.ts";

export { CoreSim, MODEL };

let mutations = 0;
/** 直接改读模型：造出别的块还没实现的状态（总 Dot、总 Dot 下发的单）。 */
export function mutate(s: CoreSim, fn: (d: Draft) => void): void {
  const d = new Draft(s.state, { now: s.now, newId: (k) => s.newId(k) });
  fn(d);
  s.state.apply(d.output(), `cmd:mutate:${++mutations}`, s.now);
}

/** 一个项目、一个专业 Dot，配好信息搜集模型。 */
export function infoSetup(info: Record<string, unknown> = {}) {
  const x = setup();
  x.s.run("user", { type: "settings.update", payload: { patch: { info: { model: MODEL, ...info } } } });
  return x;
}

/** 再建一个 Dot（有会话）；chief 时直接改成总 Dot（总 Dot 的创建归 A 块）。 */
export function addDot(s: CoreSim, opts: { name?: string; projectIds?: string[]; chief?: boolean } = {}): string {
  const dotId = (s.run("user", { type: "dot.create", payload: { workflowPolicy: "off", name: opts.name ?? "另一个", model: MODEL, projectIds: opts.projectIds ?? [] } }).result as { dotId: string }).dotId;
  const rot = s.one("dot.session.rotate", (e) => (e.body.payload as { dotId: string }).dotId === dotId);
  s.run("runtime", { type: "dot.session.rotated", payload: { dotId, oldSessionId: null, newSession: { nonce: "wxyz6789", systemPrompt: "sys", tools: [] } } });
  s.succeed(rot);
  if (opts.chief) mutate(s, (d) => d.update("dots", dotId, { role: "chief", projectIds: [], permissionCeiling: "read_only" }));
  return dotId;
}

export interface StartResult {
  infoTaskId: string;
  status: string;
  deduplicated?: boolean;
}

/** Dot 调 info_search。 */
export function infoStart(s: CoreSim, dotId: string, payload: Record<string, unknown> = {}): StartResult {
  return s.run("dot", { type: "info.start", payload: { dotId, mode: "web", question: "OpenDots 是什么", ...payload } }).result as StartResult;
}

export function tryStart(s: CoreSim, dotId: string, payload: Record<string, unknown> = {}) {
  return s.try("dot", { type: "info.start", payload: { dotId, mode: "web", question: "OpenDots 是什么", ...payload } });
}

/** 这个任务待执行的 info.run。 */
export function runEffect(s: CoreSim, infoTaskId: string): EffectRecord {
  return s.one("info.run", (e) => (e.body.payload as { infoTaskId: string }).infoTaskId === infoTaskId);
}

export function usage(extra: Partial<InfoUsage> = {}): InfoUsage {
  return { modelRequests: 3, toolCalls: 5, pagesFetched: 2, charsRead: 1200, inputTokens: 4000, outputTokens: 600, costUsd: 0.02, ...extra };
}

export function result(extra: Partial<InfoResult> = {}): InfoResult {
  return {
    summary: "OpenDots 是一个多 Agent 编排平台",
    findings: [{ claim: "它用 Codex 跑 Agent", sourceRefs: [1] }],
    sources: [{ n: 1, kind: "url", ref: "https://example.com/opendots", title: "OpenDots 介绍" }],
    gaps: ["没查到发布时间"],
    submitted: true,
    truncated: false,
    ...extra,
  };
}

/** 执行器开始跑（认领）这个动作：表里标成 running。 */
export function claim(s: CoreSim, e: EffectRecord): void {
  s.state.setEffectStatus(e.effectId, "running", s.now);
}

/** 执行器以某个结论送回 info.run 的结果（commandId 每次不同，模拟重复送达也能用）。 */
let resultSeq = 0;
export function settle(s: CoreSim, e: EffectRecord, outcome: "succeeded" | "failed" | "cancelled", payload: unknown, error: string | null = null) {
  // 已经被取消的（比如重启对账取消的）保持原样：执行器照样可能再送一条结果来。
  if (s.state.effectRows.get(e.effectId)?.status === "pending") s.state.setEffectStatus(e.effectId, "running", s.now);
  const r = s.run(
    "executor",
    { type: "effect.result", payload: { effectId: e.effectId, effectType: "info.run", outcome, result: payload, error } },
    `cmd:eff:${e.effectId}:${++resultSeq}`,
  );
  if (s.state.effectRows.get(e.effectId)?.status === "running") s.state.setEffectStatus(e.effectId, outcome, s.now);
  return r;
}

export function deliveriesOf(s: CoreSim, dotId: string, kind?: string) {
  return s.state.find("deliveries", { dotId }, { orderBy: "createdAt" }).filter((x) => !kind || x.kind === kind);
}

export function task(s: CoreSim, id: string) {
  return s.get("infoTasks", id);
}
