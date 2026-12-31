// SPDX-License-Identifier: GPL-3.0-or-later
import { randomUUID } from "node:crypto";
import { Command, PlanEdit, type ConversationPlan, type PlanItem } from "@opendots/contracts";
import type { Hono } from "hono";
import { z } from "zod";
import { sensitiveAnswer } from "../messaging/render.ts";
import { clientOf, readSessionToken, verifyWebSession } from "./auth.ts";
import { API_PREFIX, readJsonObject } from "./commands.ts";
import type { HttpAppDeps } from "./deps.ts";
import { quotation } from "./dialogue.ts";
import { changed, dialogueRequest, dialogueScope, digest, type DialogueRequest } from "./dialogue-log.ts";
import { badRequest, HttpError, normalizeCode } from "./errors.ts";
import { planDirectory } from "./plan-candidates.ts";
import { instructions, planContent } from "./plan-content.ts";

const address = dialogueScope.extend({ id: z.uuid(), version: z.string().regex(/^[a-f0-9]{64}$/) });
const input = z.discriminatedUnion("action", [
  dialogueScope.extend({ action: z.literal("list") }),
  dialogueScope.extend({ action: z.literal("preview"), requestId: z.uuid(), text: z.string().trim().min(1).max(6000),
    reference: dialogueRequest.shape.reference }),
  address.extend({ action: z.literal("edit"), items: z.array(PlanEdit).min(1).max(64) }),
  address.extend({ action: z.literal("save") }),
  address.extend({ action: z.literal("discard") }),
  address.extend({ action: z.literal("approve"), selected: z.tuple([z.int().min(0).max(63)]) }),
]);
export type PlanRecord = ReturnType<typeof planContent> & {
  id: string; text: string; seed: string; bindings: string[]; reference?: DialogueRequest["reference"];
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

/** One durable decision per member. Neither a second storage write nor a browser acknowledgement
 * is required after committing a dispatch. Reads can only reconcile its actual outcome. */
function decisions(deps: HttpAppDeps, row: PlanRecord) {
  const receipts = row.items.map((_, i) => {
    const receipt = deps.store.receipt(attemptKey(row.id, i));
    if (!receipt) return null;
    const data = actionReceipt.safeParse(receipt.result);
    if (receipt.commandType !== "goal.approve_plan" || receipt.status !== "accepted" || !data.success ||
        data.data.planId !== row.id || data.data.index !== i || data.data.fingerprint !== row.bindings[i])
      return "unconfirmed" as const;
    return data.data;
  });
  const version = digest([row.seed, receipts]);
  return { version, receipts };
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
  return { orderId, agentId: result.agentId, revision: m?.revision ?? 1, state };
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
    if (!parsed.success) throw badRequest("请核对计划、会话和本次选择。一次只能批准一项检查。");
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
    const log = planner.receipts.plans(token, dotId, body);
    const dialogue = planner.receipts.dialogue(token, dotId, body);
    const quoted = (ref: DialogueRequest["reference"]) => quotation(deps, current(), dialogue, ref);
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
    const original = (row: PlanRecord) => [row.text, ...row.decisions, ...row.restrictions].join("\n");
    const view = (row: PlanRecord): ConversationPlan => {
      const { receipts, version } = decisions(deps, row);
      const items = row.items.map((edit, i): PlanItem => {
        const done = receipts[i];
        if (done && done !== "unconfirmed")
          return { ...edit, ...row.labels[i]!, issues: [], attempt: attempt(deps, done) };
        const { binding, view } = catalog()(edit, original(row));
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
        if (prior.text !== body.text || digest(prior.reference ?? null) !== digest(body.reference ?? null)) throw stale();
        return c.json(view(prior));
      }
      if (planner.receipts.hasPlanDecision(id)) throw stale();
      const quotes = quoted(body.reference);
      [body.text, ...quotes.flatMap(q => [q.question, q.answer])].forEach(checkText);
      const content = planContent(body.text, quotes[0]);
      const row: PlanRecord = { ...content, text: body.text, reference: body.reference, referenceHash: digest(quotes),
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
    const index = body.action === "approve" ? body.selected[0] : -1;
    const done = receipts[index];
    if (done && done !== "unconfirmed" && done.version === body.version) return c.json(view(row));
    if (row.discarded || version !== body.version || receipts.every(Boolean)) throw stale();
    if (body.action === "save" || body.action === "discard")
      return c.json(view(log.put({ ...row, seed: randomUUID(), saved: true, discarded: body.action === "discard" })));
    const verifyReference = () => {
      if (digest(quoted(row.reference)) !== row.referenceHash) throw stale();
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
        const prior = row.items[i]!;
        // Only fill unique downstream choices after an explicit selection. Never
        // replace a specified target, silently choose among ties or approve here.
        const suggest = edit.projectId && edit.projectId !== prior.projectId ? "project"
          : edit.workspaceId && edit.workspaceId !== prior.workspaceId ? "workspace"
          : edit.dotId && edit.dotId !== prior.dotId ? "owner" : false;
        const refreshed = catalog()(edit, original(row), suggest);
        body.items[i] = refreshed.item;
        row.labels[i] = selectedLabels(refreshed.view);
        return refreshed.binding;
      });
      return c.json(view(log.put({ ...row, items: body.items, bindings, seed: randomUUID(),
        approveUntil: Math.min(now + launchWindow, row.createdAt + lifetime) })));
    }
    const edit = row.items[index];
    if (done || !edit || now >= row.approveUntil || !deps.sink.submitGuarded) throw stale();
    const result = catalog()(edit, original(row));
    const { rt, candidate, binding } = result;
    if (!rt || !candidate || result.view.issues.length || binding !== row.bindings[index]) throw stale();
    const budgetUsd = edit.budgetUsd ?? undefined;
    const commandId = attemptKey(row.id, index);
    const cmd = Command.safeParse({ commandId, actor: "user", issuedAt: deps.clock.now(), body: {
      type: "goal.approve_plan", payload: { planId: row.id, version, index, expires: row.approveUntil, fingerprint: binding,
        goal: { title: edit.title, origin: { dotId, sessionId: body.sessionId, resourceGeneration: body.contextGeneration },
          budgetUsd, items: [{ title: edit.title, description: instructions(edit, row.restrictions), dotId: edit.dotId,
            criteria: [edit.criterion], scope: { kind: "project", projectId: edit.projectId, workspaceId: edit.workspaceId }, budgetUsd }] },
        dispatch: { runtimeId: rt.id, runtimeVersion: { accountId: rt.accountId, updatedAt: rt.updatedAt,
          defaultModel: candidate.model }, reserveUsd: budgetUsd } },
    } });
    if (!cmd.success) throw badRequest("计划内容超出范围，请缩短或调整后重新核对。");
    const guard = () => {
      try {
        const dot = current();
        const latest = get(row.id);
        if (deps.store.receipt(commandId)) return true; // protected body comparison in the bus
        if (decisions(deps, latest).version !== version || latest.approveUntil <= deps.clock.nowMs()) return false;
        verifyReference();
        const check = planDirectory(deps, dot)(edit, original(latest));
        return !check.view.issues.length && check.binding === binding;
      } catch { return false; }
    };
    const outcome = await deps.sink.submitGuarded(cmd.data, guard);
    if (outcome.status !== "accepted") throw new HttpError(normalizeCode(outcome.code), outcome.message);
    current();
    directory = undefined;
    return c.json(view(get(row.id)));
  });
}
