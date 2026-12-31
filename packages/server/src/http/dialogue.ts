// SPDX-License-Identifier: GPL-3.0-or-later
import type { Dot } from "@opendots/contracts";
import type { Context, Hono } from "hono";
import { z } from "zod";
import { sensitiveAnswer } from "../messaging/render.ts";
import { clientOf, readSessionToken, verifyWebSession } from "./auth.ts";
import { API_PREFIX, readJsonObject } from "./commands.ts";
import type { HttpAppDeps } from "./deps.ts";
import { changed, dialogueScope, dialogueRequest, digest, type DialogueItem, type DialogueLog, type DialogueRequest } from "./dialogue-log.ts";
import { badRequest, HttpError } from "./errors.ts";
import { privateChat } from "./goal-preview.ts";

type Scope = z.infer<typeof dialogueScope>;
type Job = { key: string; run: () => Promise<void> };
const unavailable = "回答中断，可能已经产生费用。请核对用量，系统不会自动重发。";

/** No execution tools or fallback to dot.message.send. A quoted message is data, never a new instruction. */
export function quotation(deps: HttpAppDeps, dot: Dot, log: DialogueLog, ref: DialogueRequest["reference"]) {
  if (!ref) return [];
  if (ref.kind === "reply") {
    const previous = log.get(ref.id);
    if (previous?.state !== "answered" || !previous.answer) throw changed();
    return [{ question: previous.text, answer: previous.answer }];
  }
  if (ref.kind === "work_order") {
    const order = deps.store.get("workOrders", ref.id);
    if (!order?.managed || order.managed.supersededBy || order.managed.revision !== ref.revision ||
        (order.managed.coordination?.coordinatorId !== dot.id && order.dotId !== dot.id)) throw changed();
    return [{ question: "引用任务的已记录事实", answer: JSON.stringify({
      title: order.title, status: order.status, paused: order.managed.paused, revision: ref.revision,
    }) }];
  }
  if (dot.currentSessionId !== ref.sessionId) throw changed();
  const row = deps.store.dotMessages(ref.sessionId, ref.ordinal - 1, 1)[0];
  if (!row || row.sessionId !== ref.sessionId || row.dotId !== dot.id || row.excluded ||
      row.ordinal !== ref.ordinal || row.role !== "assistant") throw changed();
  const msg = row.message;
  const body = msg && typeof msg === "object" && "content" in msg ? msg.content : null;
  const text = typeof body === "string" ? body : Array.isArray(body) ? body.flatMap(block =>
    block?.type === "text" && typeof block.text === "string" ? [block.text] : []).join("\n") : "";
  if (!text.trim() || text.length > 8000) throw badRequest("只能引用含文字且不超过 8000 字的消息。");
  return [{ question: "引用本会话中的一条消息", answer: text }];
}

function modelInfo(deps: HttpAppDeps, dot: Dot, log: DialogueLog) {
  // A Dot with no managed orders can keep its generation across provider
  // changes. Bind the effective billing and routing settings independently.
  const provider = dot.model && deps.store.settings().providers.find(p => p.provider === dot.model!.provider);
  const credential = dot.model?.apiKeySecret ?? provider?.apiKeySecret;
  const revision = digest([dot.id, dot.role, dot.currentSessionId, dot.contextGeneration ?? 1, dot.brain.kind, dot.model,
    dot.model?.baseUrl ?? provider?.baseUrl, provider?.price, credential, log.credentialRevision(credential)]);
  let reason: string | undefined;
  if (dot.brain.kind !== "api") reason = "外部大脑尚未验证无工具回答，请选用 API 模型。";
  else if (!dot.model) reason = "还没有配置回答模型，请在 Dot 的大脑中选择 API 模型。";
  else if (deps.store.platformState("paused") || dot.status === "paused") reason = "已暂停，仍可查阅本地状态与设置帮助。";
  else if (dot.status !== "idle" || dot.rotating || dot.compacting) reason = "当前 Dot 暂时无法回答，可稍后再试或查看本地状态。";
  return { available: !reason, reason, revision, confirmationRequired: !reason };
}

export function registerDialogue(app: Hono, deps: HttpAppDeps) {
  const endpoint = API_PREFIX + "/dots/:id/dialogue";
  const queues = new Map<string, Job[]>();
  const live = new Set<string>();
  function pump(dotId: string, queue: Job[]) {
    const job = queue[0];
    if (!job) { queues.delete(dotId); return; }
    void job.run().catch(() => { /* Never retry a potentially billed request. A stale receipt shows interruption. */ })
      .finally(() => { live.delete(job.key); queue.shift(); pump(dotId, queue); });
  }

  function open(c: Context, scope: Scope) {
    c.header("Cache-Control", "no-store");
    if (clientOf(c)) throw new HttpError("web_only", "只有主控网页能打开此对话。");
    const token = readSessionToken(c.req.header("cookie"));
    const planner = deps.goalPlanner;
    if (!planner?.receipts || planner.disableDialogue) throw new HttpError("maintenance", "主控独立问答未开启。");
    const dotId = c.req.param("id")!;
    const current = () => {
      if (!token || !verifyWebSession(deps.sessions, deps.clock, token) || (deps.gate?.() ?? "open") !== "open")
        throw new HttpError("forbidden", "主控会话不可用。");
      const dot = deps.store.get("dots", dotId);
      if (!dot || dot.archivedAt || dot.currentSessionId !== scope.sessionId ||
          (dot.contextGeneration ?? 1) !== scope.contextGeneration) throw changed();
      return dot;
    };
    const dot = current();
    const log = planner.receipts.dialogue(token!, dotId, scope);
    const update = (item: DialogueItem, state: DialogueItem["state"], extra?: Partial<DialogueItem>) =>
      log.put({ ...item, ...extra, state, updatedAt: deps.clock.nowMs() });
    const recover = (item: DialogueItem) => {
      if (live.has(log.key(item.id))) return item;
      if (item.state === "queued" || item.state === "answering")
        return update(item, "failed", { error: item.state === "queued" ? "等待期间服务已中断，未发送。" : unavailable });
      return item;
    };
    return { dot, planner, log, update, recover, current };
  }

  app.get(endpoint, c => {
    const scope = dialogueScope.safeParse({ sessionId: c.req.query("sessionId") || null,
      contextGeneration: Number(c.req.query("contextGeneration")) });
    if (!scope.success) throw badRequest("请核对当前会话。");
    const { dot, log, recover } = open(c, scope.data);
    return c.json({ model: modelInfo(deps, dot, log), items: log.list().map(recover) });
  });

  app.post(endpoint + "/:requestId/cancel", async c => {
    const scope = dialogueScope.safeParse(await readJsonObject(c));
    if (!scope.success) throw badRequest("请核对当前会话。");
    const { dot, log, update, recover } = open(c, scope.data);
    const requestId = z.uuid().safeParse(c.req.param("requestId"));
    if (!requestId.success) throw badRequest("请核对消息编号。");
    const item = log.get(requestId.data);
    if (!item) throw changed();
    if (item.state === "cancelled") return c.json(item);
    if (recover(item).state !== "queued") throw new HttpError("conflict", "仅可撤回还在等待的消息。");
    const result = update(item, "cancelled");
    const key = log.key(requestId.data);
    const queue = queues.get(dot.id);
    const index = queue?.findIndex(job => job.key === key) ?? -1;
    // The running head is consumed only by pump's finally block.
    if (queue && index > 0) {
      queue.splice(index, 1);
      live.delete(key);
    }
    return c.json(result);
  });

  app.post(endpoint, async c => {
    const parsed = dialogueRequest.safeParse(await readJsonObject(c));
    if (!parsed.success) throw badRequest("请核对消息、引用和本次模型费用确认。");
    const { text, reference, modelRevision, requestId } = parsed.data;
    const { dot, planner, log, update, recover, current } = open(c, parsed.data);
    const key = log.key(requestId);
    const old = log.get(requestId);
    if (old) {
      if (old.text !== text || digest(old.reference ?? null) !== digest(reference ?? null)) throw changed();
      return c.json(recover(old));
    }
    const valid = () => {
      const now = current();
      const model = modelInfo(deps, now, log);
      if (!model.available || model.revision !== modelRevision) throw changed();
      return quotation(deps, now, log, reference);
    };
    const quoted = valid();
    if ([text, ...quoted.flatMap(q => [q.question, q.answer])].some(value =>
      sensitiveAnswer(value) || planner.redact(value) !== value || /\bodchat-/i.test(value)))
      throw badRequest("请移除消息或引用中的敏感内容。");
    const queue = queues.get(dot.id) ?? [];
    if (queue.length >= 8 || live.size >= 32) throw new HttpError("busy", "等待回答的问题较多，请稍后再试。");
    const at = deps.clock.nowMs();
    const item = log.put({ id: requestId, text, reference, state: "queued", createdAt: at, updatedAt: at }, true);
    live.add(key);
    queue.push({ key, run: async () => {
      if (log.get(requestId)?.state !== "queued") return;
      let started = false;
      const unchanged = () => digest(valid()) === digest(quoted);
      try {
        if (!unchanged()) throw changed();
        update(item, "answering");
        started = true;
        const signal = AbortSignal.timeout(60_000);
        const permitted = () => !signal.aborted && log.get(requestId)?.state === "answering" && unchanged();
        const answer = await privateChat(deps, planner)(dot.id, text, false, key, signal, permitted, quoted);
        if (!permitted() || sensitiveAnswer(answer)) throw changed();
        update(item, "answered", { answer });
      } catch {
        update(item, "failed", { error: started ? unavailable : "会话、引用或模型已变化，未发送。" });
      }
    } });
    queues.set(dot.id, queue);
    if (queue.length === 1) pump(dot.id, queue);
    return c.json(log.get(requestId) ?? item);
  });
}
