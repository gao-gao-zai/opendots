// SPDX-License-Identifier: GPL-3.0-or-later
import { randomUUID } from "node:crypto";
import { Command, PlanEdit, evidenceCleared, satisfied, type ConversationPlan, type PlanItem } from "@opendots/contracts";
import { dependenciesReady, executionProofCurrent, managedAgentProblem, unresolvedCost } from "@opendots/core";
import type { Hono } from "hono";
import { z } from "zod";
import { sensitiveAnswer } from "../messaging/render.ts";
import { clientOf, readSessionToken, verifyWebSession } from "./auth.ts";
import { API_PREFIX, readJsonObject } from "./commands.ts";
import type { HttpAppDeps } from "./deps.ts";
import { quotation, selectedContext } from "./dialogue.ts";
import { changed, dialogueRequest, dialogueScope, digest, type DialogueRequest } from "./dialogue-log.ts";
import { badRequest, HttpError, normalizeCode } from "./errors.ts";
import { planDirectory } from "./plan-candidates.ts";
import { instructions, planContent } from "./plan-content.ts";

const address = dialogueScope.extend({ id: z.uuid(), version: z.string().regex(/^[a-f0-9]{64}$/) });
const input = z.discriminatedUnion("action", [
  dialogueScope.extend({ action: z.literal("list") }),
  dialogueScope.extend({ action: z.literal("preview"), requestId: z.uuid(), text: z.string().trim().min(1).max(6000),
    reference: dialogueRequest.shape.reference, suggestionId: z.uuid().optional() }),
  address.extend({ action: z.literal("edit"), items: z.array(PlanEdit).min(1).max(64) }),
  address.extend({ action: z.literal("save") }),
  address.extend({ action: z.literal("discard") }),
  address.extend({ action: z.literal("approve_group"), selected: z.array(z.int().min(0).max(63)).min(2).max(16) }),
  address.extend({ action: z.literal("approve"), selected: z.tuple([z.int().min(0).max(63)]) }),
]);
export type PlanRecord = ReturnType<typeof planContent> & {
  experienceRefs?: string[];
  id: string; text: string; seed: string; bindings: string[]; suggestionId?: string; reference?: DialogueRequest["reference"];
  labels: ReturnType<typeof selectedLabels>[];
  referenceHash: string; createdAt: number; approveUntil: number; saved?: boolean; discarded?: boolean;
};
// Once consumed, a member must show the exact scope that was approved, not today's
// labels for the same IDs. Persist just the selected labels inside the encrypted preview.
function selectedLabels(item: PlanItem) {
  return {
    projects: item.projects.filter(o => o.id === item.projectId),
    workspaces: item.workspaces.filter(o => o.id === item.workspaceId),
    owners: item.owners.filter(o => o.id === item.dotId),
    executors: item.executors.filter(o => o.id === item.runtimeId),
  };
}
const attemptKey = (id: string, i: number) => "cmd:plan:" + id + ":" + i;
const stale = () => new HttpError("conflict", "计划、授权或执行条件已变化，请重新核对。没有自动重试。");
const lifetime = 86_400_000;
const launchWindow = 600_000;
const actionReceipt = z.object({ planId: z.uuid(), index: z.int(), version: z.string(), fingerprint: z.string(),
  workOrderIds: z.tuple([z.string()]), agentId: z.string() });

type Decision = z.infer<typeof actionReceipt>;
const batchReceipt = z.object({ members: z.array(actionReceipt).min(2).max(16), workOrderIds: z.array(z.string()) });

// The first selected position owns the single durable receipt for a batch. Expand
// it on reads, never by writing separate receipts after the transaction.
function decisions(deps: HttpAppDeps, row: PlanRecord) {
  const receipts: (Decision | "unconfirmed" | null)[] = row.items.map(() => null);
  function record(i: number, receipt: Decision) {
    if (i < 0 || i >= receipts.length) throw stale();
    receipts[i] = receipts[i] || receipt.planId !== row.id || receipt.index !== i ||
      receipt.fingerprint !== row.bindings[i] ? "unconfirmed" : receipt;
  }
  for (let i = 0; i < row.items.length; i++) {
    const receipt = deps.store.receipt(attemptKey(row.id, i));
    if (!receipt) continue;
    if (receipt.commandType !== "goal.approve_plan" || receipt.status !== "accepted") {
      receipts[i] = "unconfirmed";
      continue;
    }
    const data = actionReceipt.safeParse(receipt.result);
    if (data.success) record(i, data.data);
    else {
      const batch = batchReceipt.safeParse(receipt.result);
      if (!batch.success) throw stale();
      const { members, workOrderIds } = batch.data;
      if (members[0]!.index !== i || members.length !== workOrderIds.length ||
          members.some((m, j) => m.version !== members[0]!.version || (j > 0 && members[j - 1]!.index >= m.index) ||
            m.workOrderIds[0] !== workOrderIds[j])) throw stale();
      for (const member of members) record(member.index, member);
    }
  }
  return { version: digest([row.seed, receipts]), receipts };
}

function attempt(deps: HttpAppDeps, result: z.infer<typeof actionReceipt>): PlanItem["attempt"] {
  const orderId = result.workOrderIds[0];
  const order = deps.store.get("workOrders", orderId);
  const agent = deps.store.get("agents", result.agentId);
  const m = order?.managed;
  const same = m?.planApproval?.planId === result.planId && m.planApproval.index === result.index &&
    m.planApproval.version === result.version && agent?.workOrderId === orderId;
  const state = !same || !agent || !m ? "unknown" : m.recovery && !m.recovery.confirmedAt ? "result_unknown"
    : agent.status === "stopping" ? "stopping" : order?.status === "canceled" ? "cancelled"
    : m.paused ? "paused" : agent.status;
  const base = { orderId, agentId: result.agentId, revision: m?.revision ?? 1, state,
    ...(m && !m.supersededBy && agent?.workOrderId === orderId && {
      goalId: m.goalId, groupSize: m.members?.length ?? 1,
    }) };
  if (!same || !agent || !m || !order || m.agentId !== agent.id || m.supersededBy)
    return { ...base, outcome: "changed", note: "原项已变更或已转交，请查原记录。旧批准不会用于新版本。" };
  const current = { ...base, goalId: m.goalId };
  if (state === "result_unknown") return { ...current, outcome: "unknown", note: "请先核实原轮次和费用，不能重复执行。" };
  if (state === "stopping" || m.paused || order.status === "canceled")
    return { ...current, outcome: "stopped", note: state === "stopping" ? "已阻止新执行，仍在等待停止回执。" : "本项不再推进，请在原记录核对在途动作。" };
  if (m.planApproval?.revision !== m.revision || m.blockedBy || m.changedHead || evidenceCleared(m, id => deps.store.get("workOrders", id)?.managed))
    return { ...current, outcome: "changed", note: "依据已失效或版本发生变化，请重新核对。" };
  if (order.status === "completed") {
    if (!m.criteria.length || !m.criteria.every(c => satisfied(c) && executionProofCurrent(deps.store, order.id, agent, c)))
      return { ...current, outcome: "changed", note: "原验收结论已存档，当前依据不齐。" };
    const pending = deps.store.find("agentTurns", { workOrderId: order.id }).some(unresolvedCost);
    return pending ? { ...current, outcome: "review", note: "结果已验收，仍需核实费用。" }
      : { ...current, outcome: "verified", note: "已按当前版本验收，可查看结果与依据。" };
  }
  if (agent.status === "failed" || m.criteria.some(c => c.status === "failed"))
    return { ...current, outcome: "failed", note: "检查未通过，请查看失败事实和处理建议。" };
  if (agent.status === "queued") {
    const issue = managedAgentProblem(deps.store, agent, deps.clock.now());
    return { ...current, outcome: "waiting", canPause: true,
      note: issue ?? (!dependenciesReady(deps.store, m) ? "等待前置验收。" : "已批准，等待可用的执行名额。") };
  }
  if (["idle", "completed", "archived", "stopped", "interrupted"].includes(agent.status))
    return { ...current, outcome: "review", note: "尚未验收，请核对执行记录和有效依据。" };
  return { ...current, outcome: "active", canPause: true, note: "正在办理，可单独暂停或转到原任务。" };
}

export function registerConversationPlans(app: Hono, deps: HttpAppDeps) {
  app.post(API_PREFIX + "/dots/:id/plans", async c => {
    c.header("Cache-Control", "no-store");
    if (clientOf(c)) throw new HttpError("web_only", "请在主控网页核对计划。");
    const token = readSessionToken(c.req.header("cookie"));
    const planner = deps.goalPlanner;
    if (!token || !planner?.receipts || planner.disablePlans || planner.disableNewGoals)
      throw new HttpError("maintenance", "对话计划未开启。");
    const parsed = input.safeParse(await readJsonObject(c));
    if (!parsed.success) throw badRequest("请核对计划、会话和本次选择。一次可批准 1 至 16 项已列明的检查。");
    const body = parsed.data;
    const dotId = c.req.param("id")!;
    function current() {
      if (!token || !verifyWebSession(deps.sessions, deps.clock, token) || (deps.gate?.() ?? "open") !== "open")
        throw new HttpError("forbidden", "主控会话不可用。");
      const dot = deps.store.get("dots", dotId);
      if (!dot || dot.archivedAt || dot.currentSessionId !== body.sessionId ||
          (dot.contextGeneration ?? 1) !== body.contextGeneration) throw changed();
      return dot;
    }
    current();
    const log = planner.receipts.plans(token, dotId, body, deps.experiences);
    const dialogue = planner.receipts.dialogue(token, dotId, body, deps.experiences);
    // Only the verified draft supplies work items. Original questions can
    // restrict scope, but never become tasks, grants or numbered choices.
    const quoted = (source: Pick<PlanRecord, "suggestionId" | "text" | "reference">) => {
      const quote = (ref: DialogueRequest["reference"]) => quotation(deps, current(), dialogue, ref);
      if (!source.suggestionId) return quote(source.reference);
      const item = dialogue.get(source.suggestionId);
      if (source.reference || item?.state !== "answered" || !item.answer ||
          item.suggestion?.kind !== "proposal" || item.suggestion.draft !== source.text) throw stale();
      const previous = item.contextIds ? selectedContext(dialogue, item.contextIds) : quote(item.reference);
      return [{ question: item.text, answer: item.answer }, ...previous];
    };
    const checkText = (text: string) => {
      if (sensitiveAnswer(text) || planner.redact(text) !== text || /\bodchat-/i.test(text))
        throw badRequest("请移除计划或引用中的敏感内容。");
    };
    const get = (id: string) => {
      const row = log.get(id);
      if (!row) throw stale();
      return row;
    };
    let directory: ReturnType<typeof planDirectory> | undefined;
    const catalog = () => directory ??= planDirectory(deps, current());
    const original = (row: PlanRecord) => [row.text, ...(row.suggestionId ? [row.sourceLabel] : []), ...row.decisions, ...row.restrictions].join("\n");
    const allowedProject = (row: PlanRecord, projectId?: string | null) =>
      !row.experienceRefs?.length || !projectId || deps.experiences?.permitsPlan(dotId, row.experienceRefs, projectId);
    const view = (row: PlanRecord): ConversationPlan => {
      const { receipts, version } = decisions(deps, row);
      const items = row.items.map((edit, i): PlanItem => {
        const done = receipts[i];
        if (done && done !== "unconfirmed")
          return { ...edit, ...row.labels[i]!, issues: [], attempt: attempt(deps, done) };
        const { binding, view } = catalog()(edit, original(row));
        if (!allowedProject(row, edit.projectId)) view.issues.push("引用的经验不适用于此项目。请回到原范围或单独描述新计划。");
        if (done) view.issues.push("已有未确认或拒绝的决定，请查看原记录，不能重复执行。");
        if (binding !== row.bindings[i]) view.issues.push("原范围、负责人或账户已变化，请更新计划并重新核对。");
        return view;
      });
      const count = items.filter(item => item.attempt).length;
      return { id: row.id, version, text: row.text, decisions: row.decisions, restrictions: row.restrictions,
        sourceLabel: row.sourceLabel, items, expires: row.createdAt + lifetime, approveUntil: row.approveUntil,
        state: row.discarded ? "discarded" : count === items.length ? "approved" : count ? "partial" : row.saved ? "saved" : "preview" };
    };
    const now = deps.clock.nowMs();
    if (body.action === "list") return c.json({ plans: log.list().reverse().map(view) });
    if (body.action === "preview") {
      const hash = digest([log.key(body.requestId)]);
      const id = [hash.slice(0, 8), hash.slice(8, 12), "4" + hash.slice(13, 16), "8" + hash.slice(17, 20), hash.slice(20, 32)].join("-");
      planner.receipts.prune();
      const prior = log.get(id);
      if (prior) {
        if (prior.text !== body.text || prior.suggestionId !== body.suggestionId ||
            digest(prior.reference ?? null) !== digest(body.reference ?? null) ||
            (body.suggestionId && digest(quoted(body)) !== prior.referenceHash)) throw stale();
        return c.json(view(prior));
      }
      if (planner.receipts.hasPlanDecision(id)) throw stale();
      const quotes = quoted(body);
      [body.text, ...quotes.flatMap(q => [q.question, q.answer])].forEach(checkText);
      const content = body.suggestionId ? planContent(body.text, undefined, quotes)
        : planContent(body.text, quotes[0]);
      const origin = body.suggestionId ?? (body.reference?.kind === "reply" ? body.reference.id : undefined);
      const experienceRefs = origin ? dialogue.get(origin)?.experienceRefs : undefined;
      const row: PlanRecord = { ...content, experienceRefs, text: body.text, suggestionId: body.suggestionId, reference: body.reference, referenceHash: digest(quotes),
        createdAt: now, id, seed: randomUUID(), bindings: [], labels: [], approveUntil: now + launchWindow };
      row.items = content.items.map(edit => {
        const result = catalog()(edit, original(row), "preview");
        row.bindings.push(result.binding);
        row.labels.push(selectedLabels(result.view));
        return result.item;
      });
      return c.json(view(log.put(row, true)));
    }
    const row = get(body.id);
    const { version, receipts } = decisions(deps, row);
    const selected = body.action === "approve" || body.action === "approve_group" ? body.selected : [];
    const index = selected[0] ?? -1;
    if (selected.some((n, j) => !row.items[n] || (j > 0 && n <= selected[j - 1]!)))
      throw badRequest("请按原顺序选择不同的检查。");
    if (selected.some(i => receipts[i])) {
      // Only the exact original decision may be replayed. A single approved item
      // cannot be regrouped to silently add a second grant.
      const originalIndices = receipts.flatMap((r, i) => r && r !== "unconfirmed" && r.version === body.version ? [i] : []);
      if (originalIndices.length === selected.length && selected.every((n, j) => n === originalIndices[j])) return c.json(view(row));
      throw stale();
    }
    if (row.discarded || version !== body.version || receipts.every(Boolean)) throw stale();
    if (body.action === "save" || body.action === "discard")
      return c.json(view(log.put({ ...row, seed: randomUUID(), saved: true, discarded: body.action === "discard" })));
    const verifyReference = () => {
      if (digest(quoted(row)) !== row.referenceHash) throw stale();
    };
    verifyReference();
    if (body.action === "edit") {
      if (body.items.length !== row.items.length) throw badRequest("请保留所有事项。");
      const bindings = body.items.map((edit, i) => {
        if (receipts[i]) {
          if (digest(PlanEdit.parse(row.items[i])) !== digest(edit)) throw stale();
          return row.bindings[i]!;
        }
        [edit.title, edit.description, edit.criterion].forEach(checkText);
        const edges = edit.dependsOn ?? [];
        if (new Set(edges).size !== edges.length || edges.some(j => j >= i || receipts[j] === "unconfirmed"))
          throw badRequest("请在本批待批准项中选择排在当前项之前的前置检查。");
        const prior = row.items[i]!;
        // Only fill unique downstream choices after an explicit selection. Never
        // replace a specified target, silently choose among ties or approve here.
        const suggest = edit.projectId && edit.projectId !== prior.projectId ? "project"
          : edit.workspaceId && edit.workspaceId !== prior.workspaceId ? "workspace"
          : edit.dotId && edit.dotId !== prior.dotId ? "owner" : false;
        const refreshed = catalog()(edit, original(row), suggest);
        if (!allowedProject(row, refreshed.item.projectId)) throw stale();
        body.items[i] = refreshed.item;
        row.labels[i] = selectedLabels(refreshed.view);
        return refreshed.binding;
      });
      return c.json(view(log.put({ ...row, items: body.items, bindings, seed: randomUUID(),
        approveUntil: Math.min(now + launchWindow, row.createdAt + lifetime) })));
    }
    if (!selected.length || now >= row.approveUntil || !deps.sink.submitGuarded) throw stale();
    if (planner.disableCoordination && (selected.length > 1 || selected.some(i => row.items[i]?.dependsOn?.length)))
      throw new HttpError("maintenance", "自动跟进已关闭，请单独批准独立检查。");
    const checks = selected.map(i => {
      const edit = row.items[i]!;
      const priorChecks = (edit.dependsOn ?? []).filter(j => !selected.includes(j)).map(j => {
        const parent = receipts[j];
        if (!parent || parent === "unconfirmed")
          throw badRequest("请先批准前置检查，或一起勾选前后项。");
        const proof = attempt(deps, parent);
        if (proof?.outcome !== "verified") throw stale();
        return { index: j, version: parent.version, workOrderId: proof.orderId, revision: proof.revision, agentId: proof.agentId };
      });
      const { rt, candidate, binding, view: choice } = catalog()(edit, original(row));
      if (!allowedProject(row, edit.projectId) || !rt || !candidate || choice.issues.length || binding !== row.bindings[i]) throw stale();
      const budgetUsd = edit.budgetUsd ?? undefined;
      return {
        edit,
        item: { title: edit.title, description: instructions(edit, row.restrictions), dotId: edit.dotId,
          criteria: [edit.criterion], scope: { kind: "project", projectId: edit.projectId, workspaceId: edit.workspaceId },
          dependsOn: edit.dependsOn?.filter(j => selected.includes(j)).map(j => selected.indexOf(j)), budgetUsd },
        pin: { index: i, ...(priorChecks.length && { priorChecks }), fingerprint: binding, dispatch: { runtimeId: rt.id, runtimeVersion: {
          accountId: rt.accountId, updatedAt: rt.updatedAt, defaultModel: candidate.model }, reserveUsd: budgetUsd } },
      };
    });
    const keys = checks.map(({ item }) => digest([item.scope, item.description.trim(), item.criteria]));
    if (new Set(keys).size !== keys.length) throw badRequest("同一范围内有重复的检查，请先区分成果或只批准其中一项。");
    const budgetUsd = checks.every(c => c.item.budgetUsd !== undefined)
      ? checks.reduce((sum, c) => sum + c.item.budgetUsd!, 0) : undefined;
    const commandId = attemptKey(row.id, index);
    const cmd = Command.safeParse({ commandId, actor: "user", issuedAt: deps.clock.now(), body: {
      type: "goal.approve_plan", payload: { planId: row.id, version, expires: row.approveUntil, ...checks[0]!.pin,
        ...(checks.length > 1 && { companions: checks.slice(1).map(c => c.pin) }),
        goal: { title: checks[0]!.item.title, origin: { dotId, sessionId: body.sessionId, resourceGeneration: body.contextGeneration },
          budgetUsd, items: checks.map(c => c.item) } },
    } });
    if (!cmd.success) throw badRequest("计划内容超出范围，请缩短或调整后重新核对。");
    const guard = () => {
      try {
        const dot = current();
        const latest = get(row.id);
        if (deps.store.receipt(commandId)) return true; // protected body comparison in the bus
        if (decisions(deps, latest).version !== version || latest.approveUntil <= deps.clock.nowMs()) return false;
        verifyReference();
        const verify = planDirectory(deps, dot);
        return checks.every(({ edit, pin }) => {
          if (pin.priorChecks?.some(prior => {
            const parent = receipts[prior.index];
            return !parent || parent === "unconfirmed" || attempt(deps, parent)?.outcome !== "verified";
          })) return false;
          const check = verify(edit, original(latest));
          return allowedProject(latest, edit.projectId) === true && !check.view.issues.length && check.binding === pin.fingerprint;
        });
      } catch { return false; }
    };
    const outcome = await deps.sink.submitGuarded(cmd.data, guard);
    if (outcome.status !== "accepted") throw new HttpError(normalizeCode(outcome.code), outcome.message);
    current();
    directory = undefined;
    return c.json(view(get(row.id)));
  });
}
