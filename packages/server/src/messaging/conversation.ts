// SPDX-License-Identifier: GPL-3.0-or-later
import { dependenciesReady, managedBinding, readBotReply, remoteTarget, workOrderCost } from "@opendots/core";
import { listRuntimes, remoteRuntimeVersion } from "../http/runtimes.ts";
export { naturalLookup } from "@opendots/contracts";
import { activityBucket, activityReason, conversationIntent, needsConversationContext, preferIntentModel, type ConversationSuggestion, naturalExact, naturalCandidates, type NaturalOperation, BOT_MENU, quotedQuery, explanationQuestion, naturalLookup, configBatch, configFollowUp, configTargetClarification, declinedConfigEdit, requestedConfigChange, managedStopIntent, naturalIntent, type CommandBody, goalReport, runtimeDefaultModel, WORK_ORDER_TERMINAL, type BotCard, type BotEvent, type BotView,
  type Dot, type GoalScope, type Request, type WorkOrder } from "@opendots/contracts";
import { hash as cryptoHash, randomBytes } from "node:crypto";
import { noSecrets, remoteQuestion, sensitiveAnswer, pages as splitPages } from "./render.ts";
import { HttpError } from "../http/errors.ts";
import { remoteCancellation } from "../managed-context/cancel.ts";
import { dispatchSteps, remoteStepAttempt, remoteSteps, stepWritable } from "../managed-context/steps.ts";
import { executionState, recoveryPending, reviewProof, shortCode as code, initOrderSources, recordOrderSources, orderSource, questionPhase } from "../console/order-summary.ts";
import { currentOrderView, dispatchBudgetAvailable, listBinding, listBudget, listView, privateRuntime } from "../console/resources.ts";
import type { Binding, BotDeps } from "./service.ts";
import type { Proposal } from "../http/goal-preview.ts";
import { taskWindow } from "./task-window.ts";
import { targetedOrders } from "./targeted-orders.ts";
import { listReadEpoch, sameListReadEpoch, type ListReadEpoch } from "../store/list-validation.ts";
import { canRemoteAmend, remoteAmendPayload, remoteStructurePayload, structureSteps, structureCriteria, type RemoteStructure } from "../managed-context/remote-revision.ts";
import { remoteGoalControl, remoteGoalMembers, type RemoteGoalAction } from "../managed-context/remote-goal.ts";
import { remoteSpawnApproval } from "../managed-context/remote-approval.ts";
import { remotePlan, selectRemotePlan, type PlanSelection, type RemotePlan } from "../managed-context/remote-plan.ts";
import { dialogues } from "../managed-context/private-dialogue.ts";
import { RemoteContinuations, botContinuationSource, type ContinuationAccess } from "../managed-context/remote-continuation.ts";
import { activityQuery, decisionHint, referencedRequest, requestReference, type CardReference } from "./references.ts";

type Context = { e: BotEvent; key: string; follow?: boolean; question?: string; reference?: CardReference };
interface Output {
  card: BotCard;
  visible(): boolean;
  register(ids: string[], buttons?: boolean): void;
  follow?: ReturnType<Conversation["progress"]>;
  question?: string;
  target?: string;
  revision?: number;
  edit?: string;
}
type Action = {
  label: string;
  answer?: boolean;
  run(ctx: Context, text: string): Promise<void> | void;
};
type ListEntry = { id: string; shared: boolean; stamp: string; session: string; action: Action };
type ListSnapshot = { epoch: ListReadEpoch; allow: string };
type MenuView = { view: ReturnType<typeof listView>; withinBudget: ReturnType<typeof listBudget> };
const sameListSnapshot = (before: ListSnapshot | undefined, after: ListSnapshot | undefined) =>
  !!before && !!after && before.allow === after.allow && sameListReadEpoch(before.epoch, after.epoch);
type Selection = Action & { expires: number; thread: string; ids: string[]; buttons: boolean; valid: () => boolean;
  reference?: CardReference; used?: boolean };
type Pending = NonNullable<BotView["verification"]> & {
  ctx: Context; valid(): boolean; body: CommandBody;
};
type Control = Extract<CommandBody, { type: "work_order.control" }>;
type DeviceDecision = Extract<CommandBody, { type: "work_order.dispatch" | "work_order.review" | "dot.resume" }> |
  { type: "work_order.control"; payload: Extract<Control["payload"], { action: "confirm_step" }> } |
  Extract<CommandBody, { type: "request.respond" }>;
function deviceDecision(body: CommandBody): body is DeviceDecision {
  return body.type === "dot.resume" || body.type === "work_order.dispatch" ||
    (body.type === "work_order.review" && ["passed", "failed"].includes(body.payload.status)) ||
    (body.type === "work_order.control" && body.payload.action === "confirm_step") ||
    (body.type === "request.respond" && body.payload.by === "user" && body.payload.optionId === "approve" && body.payload.text === null);
}
const ref = () => randomBytes(12).toString("base64url");
const hash = (value: unknown) => cryptoHash("sha256", JSON.stringify(value), "hex");
const LIST_READ_BATCH = 128;
const expired = "操作已失效，请重新查询";
const readyDot = (dot: Dot | null): dot is Dot => !!dot && !dot.rotating && !dot.compacting &&
  (dot.status === "idle" || dot.status === "running");
const clip = (s: string, n = 64) => s.length > n ? Array.from(s).slice(0, n).join("") + "…" : s;

// 引用分步任务或受限任务的卡片时，只识别明确停写分句。普通步骤的修订另走 /revise。
function privateStop(text: string, quoted: boolean): "pause" | "clarify" | "none" {
  const intent = managedStopIntent(text);
  if (intent.kind === "pause") return intent.whole ? "clarify" : "pause";
  if (intent.kind === "change" && intent.reason === "restriction")
    return /^(?:先)?(?:只|仅)(?:做)?打包/u.test(text.trim()) ? "none" : "pause";
  if (intent.kind === "clarify") return quoted || /暂停|停止|停下|停写|取消|别继续|不要继续/u.test(text) ? "clarify" : "none";
  return "none";
}
export function quotedStop(text: string) {
  return privateStop(text, true) === "pause";
}

// 只渲染已完成的字段。分片先合并再做密钥匹配，拒绝从模型或日志直接转发流。
export function safeField(parts: string[], redact: (text: string) => string) {
  const text = redact(parts.join("")).replace(/\r\n?/g, "\n")
    .replace(/(?!\n)[\p{Cc}\u202a-\u202e\u2066-\u2069]/gu, " ");
  return noSecrets.test(text) ? "（敏感内容已隐藏）" : text.replace(/\/(?:do|bind)\s+(?=[\w-]+)/gi, "／操作 ");
}

export class Conversation {
  readonly deps: BotDeps;
  readonly binding: Binding;
  private current: () => boolean;
  private persist: () => void;
  private choices = new Map<string, Selection>();
  private chosen = new Map<string, string>();
  private audiences = new Set<string>();
  private requestIds = new Set<string>();
  private verification?: Pending;
  private signal: AbortSignal;
  onSend!: (e: BotEvent, key: string, output: Output) => void;

  constructor(deps: BotDeps, binding: Binding, current: () => boolean, persist: () => void,
      signal = new AbortController().signal, previous?: Conversation) {
    this.deps = deps;
    initOrderSources(deps.db);
    this.binding = binding;
    this.current = current;
    this.persist = persist;
    this.signal = signal;
    // 清除泄露时只沿用话题路由和受众标识，不复用持有原文的分页、操作或验证。
    if (previous) {
      this.chosen = previous.chosen;
      this.audiences = previous.audiences;
    }
  }
  private dot(id: string, view: Pick<BotDeps["store"], "get"> = this.deps.store) {
    if (!this.current() || !this.binding.allow.includes(id)) return null;
    const d = view.get("dots", id);
    return d && !d.archivedAt ? d : null;
  }
  private safe(value: string) { return safeField([value], this.deps.redact); }
  private audience(thread: string) {
    const b = this.binding;
    return "bot:" + hash([b.platform, b.botId, b.epoch, b.account, thread]);
  }
  isAudienceCurrent(dotId: string, audience: string) {
    return this.audiences.has(audience) && !!this.binding.account && !!this.dot(dotId);
  }
  private say(ctx: Context, title: string, lines: string[] = [], actions: Action[] = [],
      valid: () => boolean = this.current, order?: WorkOrder, edit?: string) {
    if (!this.current()) return;
    // 先对整个字段脱敏。翻页只向原会话签发下一页引用，确认动作留在末页。
    const heading = this.safe(title);
    const body = lines.map(s => this.safe(s));
    const text = [heading, ...body].join("\n");
    if (text.length > 1020) {
      const pages = splitPages(text);
      const page = (c: Context, n: number): void => {
        const last = n + 1 === pages.length;
        const label = "第 " + (n + 1) + "/" + pages.length + " 页 · " + clip(heading, 36);
        this.output(c, label, pages[n]!.split("\n"), last ? actions :
          [{ label: "继续查看下一页", run: next => page(next, n + 1) }], valid, order);
      };
      return page(ctx, 0);
    }
    this.output(ctx, heading, body, actions, valid, order, edit);
  }
  private output(ctx: Context, title: string, lines: string[], actions: Action[],
      valid: () => boolean, order?: WorkOrder, edit?: string) {
    const pending = actions.slice(0, 5).map(a => ({ ...a, ref: ref() }));
    const card: BotCard = { title, lines,
      buttons: pending.map(a => ({ label: clip(this.safe(a.label), 46), ref: a.ref })) };
    // A committed action may advance the order. The new message and every
    // button it issues must point at the object displayed on this card.
    const reference = order?.managed ? { target: order.id, revision: order.managed.revision } : ctx.reference;
    this.onSend(ctx.e, ctx.key, {
      question: ctx.question,
      follow: (ctx.follow || ctx.question) && order && !title.startsWith("第 ") ? (ctx.question ? this.progress(order.id) : this.goalProgress(order.id)) : undefined,
      card, visible: valid, target: reference?.target ?? order?.id, revision: reference?.revision, edit,
      register: (ids, buttons = this.binding.features.buttons) => {
        const now = Date.now();
        for (const [key, item] of this.choices) if (item.expires <= now) this.choices.delete(key);
        for (const a of pending) {
          if (this.choices.size >= 150) this.choices.delete(this.choices.keys().next().value!);
          this.choices.set(a.ref, { ...a, ids, buttons, thread: ctx.e.thread, expires: now + 180_000, valid,
            reference });
        }
      },
    });
  }
  private async execute(ctx: Context, body: CommandBody, valid: () => boolean, remaining?: string[], indices?: number[], pendingPlan?: RemotePlan): Promise<void> {
    if (!this.current() || !valid()) return this.say(ctx, expired);
    const result = await this.deps.bus.submitGuarded({ actor: "user", issuedAt: this.deps.clock.now(),
      commandId: "cmd:bot:" + this.audience(ctx.e.thread) + ":" + ctx.key, body }, () => this.current() && valid());
    if (!this.current()) return;
    if (result.status === "rejected") {
      this.say(ctx, "操作未生效", [result.code === "forbidden" ? expired : "目标状态或策略不允许，请在主控检查。"]);
      return;
    }
    if (body.type === "dot.pause" || body.type === "dot.resume") {
      return this.settings(ctx, body.type === "dot.pause" ? "已暂停 Dot" : "已提交恢复");
    }
    if (body.type === "request.respond") return this.requestStatus(ctx, body.payload.requestId, true);
    if (body.type === "dot.message.send" && body.payload.managed) {
      const order = this.deps.store.get("workOrders", body.payload.managed.workOrderId);
      const question = (result.result as { deliveryId: string }).deliveryId;
      if (order && valid()) return this.say({ ...ctx, question }, "已提交私聊提问", ["正在等待回复，请勿重复提问。使用 /reply " + code(order.id) + " 查询。"],
        [{ label: "查看回复", run: c => this.ask(c, order, "") }], valid, order);
      return;
    }
    if (body.type === "goal.control") {
      const order = this.deps.store.get("workOrders", body.payload.revisions[0]!.workOrderId);
      if (order && this.readable(order)) return this.goal(ctx, order, undefined,
        body.payload.action === "pause" ? "整个目标已暂停新派发；停止请求已发出，在途结果仍需核实。" :
        body.payload.action === "resume" ? "整个目标已提交恢复；后续执行仍按当前授权和前置条件。" : "整个目标已取消；已发生费用和改动保留，在途结果仍需核实。");
      return this.say(ctx, "整目标操作已受理，请在获准入口重新查询");
    }
    const created = (result.result as { workOrderIds?: string[] } | null)?.workOrderIds;
    if (body.type === "goal.create" && created) recordOrderSources(this.deps.db, created, this.binding.platform);
    const id = created?.[0] ??
      ("workOrderId" in body.payload ? body.payload.workOrderId : undefined);
    const order = typeof id === "string" ? this.deps.store.get("workOrders", id) : null;
    if (order && created && remaining?.length && this.readable(order)) {
      const guard = this.guard(order);
      const registered = created.map((order, i) => ({ index: indices?.[i] ?? i, order }));
      const actions: Action[] = [{ label: "查看已登记目标", run: c => this.goal(c, order) }];
      if (pendingPlan) for (const shared of [false, true]) actions.push({
        label: shared ? "保存并允许获准本人端接续" : "仅为本话题保存待办",
        run: c => {
          try {
            const saved = this.continuationStore().save(pendingPlan, registered, this.continuationAccess(c), shared);
            return this.say(c, "已保存最小未办清单", ["七天内可用 /pending 查看、/continue " + saved.id + " 接续。",
              shared ? "允许当前获准查看完整目标的本人端读取。" : "仅原绑定和原话题可读。",
              "未保存原消息、答案、审批或派发许可。恢复后逐项重选范围并确认。"], [], this.current);
          } catch { return this.say(c, "待办未保存，请重新核对总 Dot、原目标和授权"); }
        },
      });
      return this.say({ ...ctx, follow: true }, "所选项已登记，其余仍待办", [
        "原目标任一单号 · " + code(order.id),
        ...created.map((id, i) => "已登记原第 " + ((indices?.[i] ?? i) + 1) + " 项 · " + code(id)),
        "未登记项不会执行。可主动保存以下结构化交付、序号和依赖；保存不复制私聊原消息、答案或审批。",
        ...remaining,
      ], actions, guard, order);
    }
    if (order && this.dot(order.dotId)) return this.status({ ...ctx,
      follow: body.type === "goal.create" || body.type === "work_order.dispatch" }, order, "已生效");
    this.say(ctx, "本次决定已提交", ["发送 /inbox 查看其余待办。"]);
  }
  pending(): BotView["verification"] {
    const v = this.verification;
    if (!v) return undefined;
    if (v.expires <= Date.now() || !this.current() || !v.valid()) {
      this.verification = undefined;
      return undefined;
    }
    return { challenge: v.challenge, summary: v.summary, expires: v.expires };
  }
  private challenge(ctx: Context, summary: string, body: CommandBody, valid: () => boolean) {
    if (this.deps.vault.mode() !== "passphrase") return this.say(ctx, "需要独立身份验证", ["请在主控预先设置密钥库口令，当前未执行。"]);
    if (this.pending()) return this.say(ctx, "已有一项待验证操作", ["请先在主控核验，或等三分钟后重新申请。"]);
    if (!valid() || this.safe(summary) === "（敏感内容已隐藏）" || this.deps.redact(summary) !== summary)
      return this.say(ctx, "无法完整核对动作，未申请验证，请在主控检查");
    const challenge = ref();
    this.verification = { ctx, summary: this.safe(summary), challenge, expires: Date.now() + 180_000, body, valid };
    this.verificationStatus(ctx);
  }
  private verificationStatus(ctx: Context) {
    const v = this.verification;
    if (!v || v.ctx.e.thread !== ctx.e.thread) return this.say(ctx, "本话题没有待验证操作");
    if (!this.pending()) return this.say(ctx, "验证已过期或目标已变化，本次操作未执行");
    const valid = () => this.verification === v && !!this.pending();
    this.say(ctx, "等待本人验证", ["请在主控「设置 → 私用机器人」核验操作 " + v.challenge,
      ...(deviceDecision(v.body) ? ["若可信私网浏览器获准处理此项，也可用已登记的通行密钥核验。"] : []),
      "剩余 " + Math.ceil((v.expires - Date.now()) / 1000) + " 秒。不要在聊天中发送口令。"], [{
        label: "撤回本次验证", run: c => {
          this.verification = undefined;
          this.say(c, "已撤回验证，本次操作未执行");
        },
      }], valid);
  }
  // 私网服务按动作重新核对设备权限和完整参数。平台身份和话题不发给浏览器。
  dispatchVerification() {
    const v = this.verification;
    if (!v || !deviceDecision(v.body) || !this.pending()) return;
    const body = v.body;
    const { platform, botId, account, epoch } = this.binding;
    const audience = this.audience(v.ctx.e.thread);
    const request = body.type === "request.respond" ? this.deps.store.get("requests", body.payload.requestId) : null;
    const dotId = body.type === "dot.resume" ? body.payload.dotId : body.type === "request.respond" ? request?.dotId :
      this.deps.store.get("workOrders", body.payload.workOrderId)?.dotId;
    if (!dotId) return;
    const active = () => this.current() && this.binding.epoch === epoch && this.binding.account === account &&
      this.isAudienceCurrent(dotId, audience);
    const valid = () => active() && v.expires > Date.now() && v.valid();
    return {
      id: platform + "." + v.challenge, expires: v.expires, summary: v.summary, body, dotId, audience, valid,
      identity: hash([platform, botId, account, epoch, audience, v.ctx.key, v.challenge]),
      consume: () => {
        if (v !== this.verification || !valid()) throw new HttpError("conflict", expired);
        this.verification = undefined;
        const key = hash([v.ctx.key, v.challenge]);
        const ctx = { e: v.ctx.e, key };
        this.deps.db.run("INSERT INTO bot_receipts(key,epoch,thread,at,state) VALUES(?,?,?,?,'unknown')",
          key, epoch, ctx.e.thread, Date.now());
        return (ok: boolean) => {
          if (!this.current()) return;
          if (!ok) return this.say(ctx, "未确认操作生效，请查询当前状态，勿重复提交");
          if (body.type === "dot.resume") return this.settings(ctx, "本人验证已生效 · 已提交恢复");
          const orderId = body.type === "request.respond" ? request?.agentId && this.deps.store.get("agents", request.agentId)?.workOrderId : body.payload.workOrderId;
          const w = orderId ? this.deps.store.get("workOrders", orderId) : null;
          const dispatch = body.type === "work_order.dispatch";
          if (w && this.readable(w)) this.status({ ...ctx, follow: dispatch }, w,
            "本人验证已生效 · " + (dispatch ? "派发" : body.type === "request.respond" ? "原派发审批" : body.type === "work_order.review" ? "人工验收" : "步骤核对"));
          else this.say(ctx, "核验完成，请查询当前任务状态");
        };
      },
    };
  }
  async verify(id: string, passphrase: string, session: () => boolean) {
    const v = this.verification;
    if (!v || v.challenge !== id || !this.pending()) throw new HttpError("conflict", expired);
    this.verification = undefined;
    const key = hash([v.ctx.key, id]);
    const ctx = { e: v.ctx.e, key };
    this.deps.db.run("INSERT INTO bot_receipts(key,epoch,thread,at,state) VALUES(?,?,?,?,'unknown')", key, this.binding.epoch, ctx.e.thread, Date.now());
    try {
      await this.deps.vault.verifyBotOwner(passphrase);
    } catch (e) {
      if (this.current()) this.say(ctx, "验证失败，本次操作已作废");
      throw e;
    }
    await this.execute(ctx, v.body, () => Date.now() < v.expires && session() && v.valid());
  }
  private list(ctx: Context, title: string, items: Action[], page = 0, valid: () => boolean = this.current) {
    if (!valid()) return this.say(ctx, expired);
    return this.showListPage(ctx, title, items, page, valid);
  }
  private showListPage(ctx: Context, title: string, items: Action[], page: number, valid: () => boolean) {
    const actions = items.slice(page, page + 4);
    if (items.length > page + 4) actions.push({ label: "下一页", run: c => this.list(c, title, items, page + 4, valid) });
    this.say(ctx, title, actions.length ? ["按钮或 /do 引用三分钟内有效。"] : ["没有可用项。"], actions, valid);
  }
  private choose(ctx: Context, mode: string, query: string) {
    const dots = this.binding.allow.map(id => this.dot(id)).filter((d): d is Dot => !!d);
    const change = (c: Context, d: Dot) => {
      if (!this.dot(d.id)) return this.say(c, expired);
      if (mode === "default") {
        const previous = this.binding.defaultDot;
        return this.say(c, "确认新会话默认负责人", [d.name + " · " + d.id, "现有会话和任务不变。"], [{
          label: "设为默认 " + d.name, run: next => {
            this.binding.defaultDot = d.id;
            this.persist();
            this.say(next, "已设为新会话默认负责人");
          },
        }], () => this.binding.defaultDot === previous && this.dot(d.id)?.name === d.name);
      }
      this.chosen.set(c.e.thread, d.id);
      this.say(c, "已切换当前负责人", [d.name + " · 历史任务仍由原负责人处理。"]);
    };
    const exact = dots.filter(d => query && [d.id, code(d.id)].includes(query));
    if (exact.length === 1 && mode !== "dots") return change(ctx, exact[0]!);
    this.list(ctx, mode === "default" ? "选择新会话默认负责人" : "选择当前负责人", dots
      .filter(d => !query || d.name.includes(query) || d.id.includes(query) || code(d.id) === query)
      .map(d => ({ label: code(d.id) + " " + d.name + (d.role === "chief" ? " · 总 Dot" : ""), run: c => change(c, d) })),
      0, () => dots.every(d => this.dot(d.id)?.name === d.name));
  }
  private settings(ctx: Context, title = "本人私聊设置") {
    const current = () => this.dot(this.chosen.get(ctx.e.thread) ?? this.binding.defaultDot);
    const d = current();
    const fallback = this.dot(this.binding.defaultDot);
    const name = (dot: Dot | null) => dot ? dot.name + " · " + code(dot.id) : "不可用，请重新选择";
    const lines = ["当前话题 · " + name(d), "新会话默认 · " + name(fallback), "切换不改变已有任务的负责人。"];
    const actions: Action[] = [
      { label: "切换当前 Dot", run: c => this.choose(c, "use", "") },
      { label: "选择默认 Dot", run: c => this.choose(c, "default", "") },
    ];
    const detailed = !!this.binding.detailed;
    lines.push("本机器人独立问答 · " + (detailed ? "详细" : "简洁"));
    const style = detailed ? "简洁" : "详细";
    actions.push({ label: "问答改为" + style, run: c => this.say(c, "本机器人所有私聊话题改为" + style,
      ["只影响后续 /chat。不改变模型或任务。"], [{ label: "确认修改偏好", run: next => {
        this.binding.detailed = !detailed;
        try { this.persist(); } catch { this.binding.detailed = detailed; throw Error("未保存"); }
        this.settings(next, "问答偏好已保存");
      } }], valid) });
    const stamp = () => hash([!!this.binding.detailed, current(), this.dot(this.binding.defaultDot), this.deps.store.platformState("paused")]);
    const before = stamp();
    const valid = () => !this.signal.aborted && this.current() && stamp() === before;
    if (d) {
      lines.push((d.role === "chief" ? "总 Dot" : "专业 Dot") + " · " + d.status);
      const resume = d.status === "paused" && d.pauseReason === "user" && !d.pausedPeriod && !d.pausedUntil &&
        !d.platformHeldFrom && !this.deps.store.platformState("paused");
      if (resume && this.deps.vault.mode() !== "passphrase") lines.push("请在主控设置独立验证后再恢复。");
      else if (resume || d.status === "idle" || d.status === "running") {
        const action = (resume ? "恢复" : "暂停") + " Dot " + name(d);
        const detail = ["影响该 Dot 在全部入口的工作，包含私聊中不可见的任务。", resume ?
          "将唤醒积压工作，可能恢复巡检、调用模型并产生费用。需独立验证。" :
          "不会停止已经启动的执行器。要暂停单项任务，请用 /pause 编号。"];
        actions.push({ label: action, run: c => this.say(c, action, detail, [{
          label: resume ? "发起恢复验证" : "确认暂停整个 Dot",
          run: next => resume ? this.challenge(next, [action, d.id, ...detail].join(" · "),
            { type: "dot.resume", payload: { dotId: d.id } }, valid) :
            this.execute(next, { type: "dot.pause", payload: { dotId: d.id, reason: "user", dotTurnId: null } }, valid),
        }], valid) });
      } else lines.push("请在主控核对异常、额度或平台暂停状态。私聊不能解除保护。");
    }
    this.say(ctx, title, lines, actions, valid);
  }
  private chat(ctx: Context, prompt: string, literal = false) {
    const selected = () => this.dot(this.chosen.get(ctx.e.thread) ?? this.binding.defaultDot);
    const d = selected(), request = this.deps.chat;
    if (!request || !readyDot(d) || !d.model || d.brain.kind !== "api")
      return this.say(ctx, "请先用 /use 选择已授权且可回答的 API Dot");
    const help = () => this.say(ctx, "独立与临时问答", [
      "/chat 问题 · 只问一次，不留上下文", "/chat + 问题 · 新建临时问答", "/chat > 问题 · 追问",
      "/chat last · 重查上次临时回答", "/chat history · 回看保留的三轮", "/chat extend · 核对并延长保留",
      "/chat clear · 删除", "/chat share · 一次性复制", "/chat link · 显式双向接续", "/chat take 交接码 · 预览后确认接收",
      "默认仅在主控内存保留最近三轮、15 分钟。每次主动延长最多 15 分钟，总共不超过一小时。双向接续最多两个本人端，重启失效，不能转授。每次提问仍需确认费用。"]);
    if (!prompt || prompt.length > 900 || !literal && /^(?:help|take|[+>])$/i.test(prompt)) return help();
    const stamp = () => {
      const dot = selected();
      return hash([dot?.id, dot?.name, readyDot(dot), dot?.model, dot?.contextGeneration,
        dot?.currentSessionId, dot?.brain.kind, this.binding.detailed, this.deps.store.platformState("paused")]);
    };
    const before = stamp();
    const valid = () => !this.signal.aborted && this.current() && stamp() === before;
    const slots = dialogues(this.deps.db);
    const grantStamp = () => hash([this.binding.platform, this.binding.botId, this.binding.epoch,
      this.binding.account, this.binding.allow, before]);
    const grant = grantStamp();
    const access = { dotId: d.id, audience: this.audience(ctx.e.thread), owner: "local-owner", grant, redact: this.deps.redact,
      live: () => grantStamp() === grant && !this.signal.aborted && valid() && !this.deps.store.platformState("paused") };
    const unavailable = (c: Context) => this.say(c, "临时问答不可用，请核对 Dot、话题与时限。已有问答请先重查或删除。");
    const local = (c: Context, action: () => void) => { try { action(); } catch { unavailable(c); } };
    if (!literal && /^take\s/i.test(prompt)) return local(ctx, () => {
      const code = prompt.slice(4).trim(), offer = slots.inspect(access, code);
      const fresh = () => {
        try { return valid() && slots.inspect(access, code).version === offer.version; } catch { return false; }
      };
      const linked = offer.mode === "link";
      this.say(ctx, "接收临时问答" + (linked ? " · 双向接续" : " · 一次性复制"), [d.name,
        "当前 " + offer.turns + " 轮 · 保留至 " + new Date(offer.expires).toLocaleTimeString(),
        linked ? "确认后两端共享最新三轮。任一端删除、撤权或到期会撤回双方；不能转授。每次提问仍需确认费用，同时仅允许一次生成。主控重启失效。接续本身不调用模型。" :
          "只接收此刻的临时副本，不包含另一端之后的新问答。来源删除、撤权或到期后副本失效，不能再次转交。不调用模型。"], [
        { label: linked ? "确认双向接续" : "确认接收副本", run: next => local(next, () => {
          slots.take(access, code, offer.version);
          this.say(next, "已接收 · 用 /chat history 回看或 /chat > 问题 追问");
        }) }], fresh);
    });
    if (!access.live()) return unavailable(ctx);
    const window = slots.read(access);
    if (!literal && /^(last|history|share|link|clear|extend)$/i.test(prompt)) {
      if (!window) return unavailable(ctx);
      const fresh = () => access.live() && slots.read(access)?.version === window.version;
      if (/^last$/i.test(prompt)) return this.say(ctx, window.busy ? "正在处理，稍后重查" : "最近一次临时问答",
        window.latest ? [window.latest.question, window.latest.answer] : [], [], fresh);
      if (/^history$/i.test(prompt)) return this.say(ctx, "当前保留的 " + window.turns + " 轮临时问答",
        ["仅包含当前内存中的最近三轮，不调用模型。至 " + new Date(window.expires).toLocaleTimeString(),
          ...slots.history(access, window.version).flatMap((pair, i) => ["第 " + (i + 1) + " 轮 · 问：" + pair.question, "答：" + pair.answer])], [], fresh);
      if (/^extend$/i.test(prompt)) {
        if (window.busy || window.extensionExpires <= window.expires) return this.say(ctx, "暂不能延长临时问答", [
          "正在处理或已到来源、设备或一小时时限。副本需要原端先主动延长。过期问答无法恢复。"], [], fresh);
        return this.say(ctx, "延长临时问答保留", [d.name,
          "从 " + new Date(window.expires).toLocaleTimeString() + " 延长至 " + new Date(window.extensionExpires).toLocaleTimeString(),
          window.linked ? "将共同延长双方窗口，受双方授权和一小时时限约束。不调用模型，旧版本失效。" :
            "仍只保留最近三轮，不调用模型。未使用的交接码会失效。其他端的副本不会自动延长。"], [
          { label: "确认延长保留", run: next => local(next, () => {
            slots.extend(access, window.version);
            this.say(next, "已主动延长 · 用 /chat last 核对，/chat clear 随时删除");
          }) }], fresh);
      }
      const share = /^share$/i.test(prompt);
      const link = /^link$/i.test(prompt);
      if ((share || link) && (!window.canShare || window.busy)) return unavailable(ctx);
      return this.say(ctx, link ? "双向接续临时问答" : share ? "一次性复制临时问答" : "删除临时问答", [d.name, "当前 " + window.turns + " 轮",
        link ? "另一有同一 Dot 独立问答权限的本人端需用 /chat take 预览并确认。双方共享后续三轮，任一端清除、撤权或到期即撤回，不能转授。重启后失效。每次提问仍需确认费用，不自动调用模型。" :
          share ? "交接码只复制此刻最近三轮，后续不共享。另一端需独立问答权限并确认。请勿转发。" :
            window.linked ? "删除将撤回双向接续双方的临时问答。" : "来源删除后，已接收的副本也失效。"], [
        { label: link ? "生成双向接续码" : share ? "生成交接码" : "确认删除问答", run: next => local(next, () => {
          if (share || link) this.say(next, "本人交接码 · 三分钟内一次有效",
            [link ? slots.link(access, window.version) : slots.share(access, window.version)], [], fresh);
          else { slots.clear(access, window.version); this.say(next, "已删除临时问答"); }
        }) }], fresh);
    }
    const op = literal ? null : /^([+>])\s+/.exec(prompt);
    const question = op ? prompt.slice(op[0].length).trim() : prompt;
    if (!question || /\bodchat-/i.test(question) || sensitiveAnswer(question)) return this.say(ctx, "请移除敏感信息和交接码");
    if (op && (op[1] === "+" ? !!window : !window?.latest || window.busy)) return unavailable(ctx);
    const expected = op && (op[1] === "+" ? "new" : window!.version);
    this.say(ctx, d.name + (op ? " · 临时问答" : " · 独立问答"), [question,
      op ? (expected === "new" ? "新建临时问答，最近三轮在主控内存保留最多 15 分钟。" : window?.linked ?
        "将连同两端最新三轮发送，回答会出现在另一端。" : "将连同最近三轮临时问答发送。") + "不执行任务。调用一次模型，可能计费。" :
        "只发送本次问题，不读取历史或执行任务。调用一次模型，可能计费。",
      ...(literal && needsConversationContext(question) ? ["本次没有附带历史。若需要上轮内容，请明确用 /chat > 追问，或先核对临时问答。"] : []),
      this.binding.detailed ? "详细回答" : "简洁回答"], [{ label: op ? "确认临时问答" : "确认独立问答", run: c => local(c, () => {
      const slot = expected ? slots.begin(access, expected, question) : undefined;
      const signal = AbortSignal.any([this.signal, AbortSignal.timeout(60_000)]);
      const permitted = () => !signal.aborted && valid() && (!slot || slot.valid());
      const understood: { suggestion?: ConversationSuggestion } = {};
      void request(d.id, question, !!this.binding.detailed, c.key, signal, permitted, slot?.history,
        literal || op ? next => { understood.suggestion = next; } : undefined).then(text => {
        if (!permitted()) return;
        const version = slot?.finish(text);
        const fresh = () => access.live() && (!version || slots.read(access)?.version === version);
        const advisory = understood.suggestion && this.conversationSuggestion(understood.suggestion, fresh);
        this.say(c, op ? "临时回答 · /chat > 问题 可追问" : "独立回答 · 仅供参考",
          [text, ...(advisory?.lines ?? [])], advisory?.actions ?? [], fresh);
      }).catch(() => { if (valid()) this.say(c, "没有可用的回答，请先核对状态与用量", [], [], valid); })
        .finally(() => slot?.cancel());
    }) }], valid);
  }
  /** Model text is displayed before navigation. It never becomes a command,
   * task parameter, target address or a second automatic model request. */
  private conversationSuggestion(suggestion: ConversationSuggestion, valid: () => boolean) {
    const next = { proposal: "请核对草案，再自行填写本次需求、验收条件与预算。", status: "请从获准任务中选择本次查询对象。",
      evidence: "请选择获准任务，再查看已登记的验收依据。", control: "请选择本次任务，核对原版本后使用原操作逐次确认。",
      config_help: "配置说明请在主控设置搜索核对。", config_edit: "请回主控设置核对对象、字段和差异，逐次独立批准。",
      clarify: "请补充对象、范围或缺少的上下文。临时追问需明确选择，不会自动读取其他会话。" }[suggestion.kind];
    if (!next) return;
    const lines = ["AI 理解建议 · 尚未执行", ...(suggestion.draft ? [suggestion.draft] : []), next];
    const actions: Action[] = [];
    if (["status", "evidence", "control"].includes(suggestion.kind)) actions.push({ label: "选择获准任务", run: c => {
      if (!valid()) return this.say(c, expired);
      const snapshot = this.listSnapshot();
      if (!snapshot || !this.windowTasks(c, "", snapshot)) this.say(c, "请用 /tasks 选择获准任务", [], [], valid);
    } });
    if (suggestion.kind === "proposal") actions.push({ label: "核对新任务入口", run: c => {
      if (valid()) this.begin(c, "");
    } });
    return { lines, actions };
  }
  private plan(ctx: Context, prompt: string) {
    const chief = this.dot(this.chosen.get(ctx.e.thread) ?? this.binding.defaultDot);
    const request = this.deps.plan;
    if (!readyDot(chief) || chief.status !== "idle" || chief.role !== "chief" || chief.brain.kind !== "api" || !chief.model || !request)
      return this.say(ctx, "请先用 /use 切换到已授权的 API 总 Dot");
    if (!this.binding.allow.some(id => {
      const owner = this.dot(id);
      return readyDot(owner) && owner.role === "specialist";
    })) return this.say(ctx, "没有可用的专业负责人，未调用模型");
    if (!prompt || prompt.length > 900) return this.say(ctx, "请在 /plan 后填写需求，最多 900 字");
    const permitted = (id: string) => !!this.dot(id);
    const stamp = () => hash(this.binding.allow.map(id => {
      const dot = this.dot(id);
      return [id, dot?.contextGeneration, dot?.responsibility?.version, dot?.name, dot?.model, dot?.brain.kind,
        dot?.currentSessionId, readyDot(dot), dot?.role === "chief" && dot.status === "idle"];
    }));
    const initial = stamp();
    const valid = () => this.current() && this.chosen.get(ctx.e.thread) === chief.id && stamp() === initial;
    this.say(ctx, "确认请求总 Dot 拆解", [prompt,
      "将发送需求及已授权候选的名称、职责和示例摘要。调用一次模型，可能计费。你逐项选定负责人和范围后才能建单。"], [{
      label: "生成提案", run: c => {
        const signal = AbortSignal.any([this.signal, AbortSignal.timeout(60000)]);
        // Keep receiving pause and revoke events while the model is working.
        void request(prompt, c.key, signal, valid, permitted).then(proposal => {
          if (!valid()) return;
          if (proposal.items.some(i => i.description.length + i.criteria.join("").length > 1000) ||
              noSecrets.test(JSON.stringify(proposal))) return this.say(c, "提案过长或含敏感内容，请在主控中分项规划");
          this.assignPlan(c, proposal, valid, chief);
        }).catch(() => { if (valid()) this.say(c, "未得到可用提案，未建单或重试"); });
      },
    }], valid);
  }
  private assignPlan(ctx: Context, proposal: Proposal, authorized: () => boolean, chief: Dot) {
    const plan = remotePlan(proposal);
    const selected: { dotId: string; scope: GoalScope; expectedRemoteTarget?: string; title: string; description: string; criteria: string[]; dependsOn: number[] }[] = [];
    const selections: PlanSelection[] = [];
    const globalAnswers: string[] = [];
    let cursor = 0;
    let step = 0;
    const once = (n: number) => () => authorized() && n === step &&
      selected.every(i => remoteTarget(this.deps.store, i.scope) === i.expectedRemoteTarget);
    const next = (c: Context): void => {
      const item = proposal.items[cursor];
      const n = ++step;
      if (!item) {
        const reviewed = selectRemotePlan(plan, selections, globalAnswers);
        if (!reviewed) return this.say(c, "尚无可登记的独立交付项", ["请补充问题后重新 /plan，未创建任务。"], [], once(n));
        const recap = selected.map((s, i) => "原第 " + (selections[i]!.index + 1) + " 项 → 本批第 " + (i + 1) + " 项 · " + clip(s.title, 34) + " · " + this.dot(s.dotId)?.name);
        const remaining = reviewed.remaining.map(i => (i.index + 1) + ". " + i.title + " · 原前置 " +
          (i.dependsOn.map(n => n + 1).join("、") || "无") + "\n要求 · " + i.description + "\n验收 · " + i.criteria.join("；") +
          (i.questions?.length ? "\n待确认 · " + i.questions.join("；") : ""));
        const items = selected.map(({ dotId, scope, expectedRemoteTarget }, i) =>
          ({ ...reviewed.items[i]!, dotId, scope, expectedRemoteTarget }));
        this.say(c, "确认登记 · " + proposal.title, [...recap, "由原总 Dot 协调；建单不派发，未设置预算。每单执行另行批准。",
          ...(remaining.length ? ["其余事项仍待办，登记后在主控按原目标追加并核对依赖。", ...remaining] : [])], [{
          label: "确认全部建单", run: event => this.execute(event,
            { type: "goal.create", payload: { title: proposal.title, items, origin: {
              dotId: chief.id, sessionId: chief.currentSessionId,
              remotePlan: { channel: this.binding.platform, generation: chief.contextGeneration ?? 1, confirmed: true },
              manualItems: items.map((_, i) => i),
            } } }, once(n), remaining, selections.map(s => s.index), plan),
        }], once(n));
        return;
      }
      const index = cursor;
      const title = "第 " + (index + 1) + "/" + proposal.items.length + " 项 · " + item.title;
      if (item.dependsOn.some(i => !selections.some(s => s.index === i))) {
        return this.say(c, title, ["前置项尚未核对，当前项保留待办。", "原前置项 · " + item.dependsOn.map(i => i + 1).join("、")], [{
          label: "保留待办，继续独立项", run: event => { cursor++; next(event); },
        }], once(n));
      }
      const candidates = this.binding.allow.map(id => this.dot(id)).filter((d): d is Dot =>
        readyDot(d) && d.role === "specialist");
      if (!candidates.length) return this.say(c, "没有可用的专业负责人，未建单");
      const lines = [item.description, "验收 · " + item.criteria.join("、"),
        "前置项 · " + (item.dependsOn.map(i => i + 1).join("、") || "无"),
        ...(plan.globalQuestions ?? plan.questions).map((q, i) => "全局补充 · " + q + "：" + globalAnswers[i])];
      const answers: string[] = [];
      const choose = (event: Context): void => {
        const pick = ++step;
        this.list(event, title, candidates.map(d => ({
          label: (item.dotId === d.id ? "建议 · " : "") + d.name + " · " + code(d.id),
          run: choose => {
            const scopeStep = ++step;
            const choices = this.scopes(d);
            this.list(choose, "选择范围 · " + d.name, choices.map(({ scope, name, expectedRemoteTarget }) => ({
              label: name, run: confirm => {
                const matches = () => this.scopes(d).some(x => hash(x) === hash({ name, scope, expectedRemoteTarget }));
                if (!matches()) return this.say(confirm, "目标已变化，请重新选择", [],
                  [{ label: "重新选择本项", run: next }], once(scopeStep));
                const review = ++step;
                const check = () => once(review)() && matches();
                this.say(confirm, title, [d.name, name, ...lines], [{ label: "确认此项", run: pickNext => {
                  selected.push({ ...item, scope, dotId: d.id, expectedRemoteTarget });
                  selections.push({ index, answers }); cursor++;
                  next(pickNext);
                } }], check);
              },
            })), 0, once(scopeStep));
          },
        })), 0, once(pick));
      };
      const clarify = (event: Context): void => {
        const question = item.questions?.[answers.length];
        if (!question) return choose(event);
        const q = ++step;
        this.say(event, title, [...lines, "待确认 · " + question], [{ label: "填写答案（引用后加答案）", answer: true,
          run: (answer, text) => {
            if (!once(q)() || !text.trim() || text.length > 1000 || sensitiveAnswer(text)) return this.say(answer, "答案无效，请重新 /plan");
            answers.push(text.trim()); lines.push("本人补充 · " + question + "：" + text.trim()); clarify(answer);
          } }, { label: "暂缓本项，继续独立项", run: skip => { cursor++; next(skip); } }], once(q));
      };
      this.say(c, title, lines, [{ label: "选择负责人", run: clarify }, {
        label: "暂缓本项，继续独立项", run: event => { cursor++; next(event); },
      }], once(n));
    };
    const global = plan.globalQuestions ?? plan.questions;
    const clarifyGlobal = (c: Context): void => {
      const question = global[globalAnswers.length];
      if (!question) return next(c);
      const n = ++step;
      this.say(c, "全局问题 · " + proposal.title, [question, "影响全部交付项，回答后才可逐项核对；不再调用模型。"], [{
        label: "填写答案（引用后加答案）", answer: true, run: (event, text) => {
          if (!once(n)() || !text.trim() || text.length > 1000 || sensitiveAnswer(text)) return this.say(event, "答案无效，请重新 /plan");
          globalAnswers.push(text.trim()); clarifyGlobal(event);
        },
      }], once(n));
    };
    clarifyGlobal(ctx);
  }
  private continuationStore() { return new RemoteContinuations(this.deps.db, this.deps.vault, this.deps.store); }
  private continuationAccess(ctx: Context): ContinuationAccess {
    const chiefId = this.chosen.get(ctx.e.thread) ?? this.binding.defaultDot;
    const chief = this.dot(chiefId);
    if (!readyDot(chief) || chief.role !== "chief" || chief.brain.kind !== "api" || !chief.model ||
        ctx.e.account !== this.binding.account) throw new Error("请先切换到原总 Dot");
    return { source: botContinuationSource(this.binding.platform, this.binding.epoch) + ":" + hash(ctx.e.thread),
      channel: this.binding.platform, visible: order => this.readable(order),
      chief: id => this.current() && id === chief.id &&
        (this.chosen.get(ctx.e.thread) ?? this.binding.defaultDot) === chief.id && !!this.dot(id) };
  }
  private continuePlan(ctx: Context, key: string): void {
    const saved = this.continuationStore();
    try {
      const access = this.continuationAccess(ctx);
      if (!key) {
        const drafts = saved.list(access);
        return this.list(ctx, "已保存的分批待办", drafts.map(d => ({ label: clip(d.title, 32) + " · 剩余 " + d.remaining,
          run: c => this.continuePlan(c, d.id) })), 0, () => { try { this.continuationAccess(ctx); return true; } catch { return false; } });
      }
      const view = saved.read(key, access), draft = view.draft;
      if (view.busy) return this.say(ctx, "原追加操作待核对", ["只查询原命令，不重放。稍后用 /continue " + key + " 核对。"]);
      const valid = () => { try { return saved.read(key, this.continuationAccess(ctx)).version === view.version; } catch { return false; } };
      const pending = draft.items.flatMap((item, index) => "registered" in item ? [] : [{ item, index }]);
      const lines = draft.items.map((item, index) => "原第 " + (index + 1) + " 项 · " +
        ("registered" in item ? "已登记 " + code(item.registered) : item.title + " · 原前置 " + (item.dependsOn.map(i => i + 1).join("、") || "无")));
      this.say(ctx, draft.title + " · 原目标接续", ["原总 Dot 继续协调；不恢复原答案、审批或执行许可。", ...lines], [{
        label: "选择本次补办项", run: c => this.list(c, "选择原序号", pending.map(({ item, index }) => ({
          label: "原第 " + (index + 1) + " 项 · " + item.title,
          run: event => {
            if (item.dependsOn.some(i => !("registered" in draft.items[i]!))) return this.say(event, "请先补办原前置项", [], [], valid);
            const answers: string[] = [], globalAnswers: string[] = [];
            const questions = [...draft.questions, ...(item.questions ?? [])];
            let step = 0;
            const once = (n: number) => () => n === step && valid();
            const choose = (e: Context): void => {
              const n = ++step;
              const dots = this.binding.allow.map(id => this.dot(id)).filter((d): d is Dot => readyDot(d) && d.role === "specialist");
              this.list(e, "重新选择负责人", dots.map(dot => ({ label: dot.name + " · " + code(dot.id), run: owner => {
                const s = ++step;
                this.list(owner, "重新选择范围 · " + dot.name, this.scopes(dot).map(({ scope, name, expectedRemoteTarget }) => ({
                  label: name, run: review => {
                    const r = ++step;
                    const matches = () => once(r)() && this.scopes(dot).some(t => hash([t.scope, t.name, t.expectedRemoteTarget]) === hash([scope, name, expectedRemoteTarget]));
                    this.say(review, "确认追加原第 " + (index + 1) + " 项", [dot.name, name, item.description,
                      "验收 · " + item.criteria.join("；"), ...questions.map((q, i) => q + "：" + [...globalAnswers, ...answers][i]),
                      "前置单 · " + (item.dependsOn.map(i => code((draft.items[i] as { registered: string }).registered)).join("、") || "无"),
                      "追加到同一目标，由原总 Dot 协调。未设执行预算，不接单、不派发，执行另行批准。"], [{
                      label: "确认追加到原目标", run: async confirm => {
                        if (!matches()) return this.say(confirm, expired);
                        try {
                          const currentAccess = this.continuationAccess(confirm);
                          const payload = saved.prepare(key, view.version, currentAccess, index, answers, globalAnswers,
                            { dotId: dot.id, scope, expectedRemoteTarget, title: item.title, description: item.description, criteria: item.criteria },
                            this.dot(dot.id)?.contextGeneration ?? 1);
                          const command = "cmd:bot:" + this.audience(confirm.e.thread) + ":" + confirm.key;
                          saved.reserve(key, view.version, command, index, currentAccess);
                          const out = await this.deps.bus.submitGuarded({ actor: "user", issuedAt: this.deps.clock.now(), commandId: command,
                            body: { type: "goal.extend", payload } }, () => {
                              try { return saved.reserved(key, command, this.continuationAccess(confirm)) &&
                                this.scopes(dot).some(t => hash([t.scope, t.name, t.expectedRemoteTarget]) === hash([scope, name, expectedRemoteTarget])); } catch { return false; }
                            });
                          if (out.status === "rejected") saved.rejected(key, command);
                          if (!this.current()) return;
                          const updated = saved.read(key, this.continuationAccess(confirm));
                          const id = out.status === "accepted" ? (out.result as { workOrderId: string }).workOrderId : undefined;
                          if (id) recordOrderSources(this.deps.db, [id], this.binding.platform);
                          const order = id ? this.deps.store.get("workOrders", id) : null;
                          this.say({ ...confirm, follow: !!order }, id ? "已追加到原目标" : "本项未追加", [
                            ...(id ? ["原第 " + (index + 1) + " 项 · " + code(id)] : []),
                            "剩余 " + updated.draft.items.filter(i => !("registered" in i)).length + " 项。/continue " + key,
                            "没有派发执行器或沿用原审批。"], [{ label: "继续核对待办", run: c => this.continuePlan(c, key) }],
                            order ? this.guard(order) : this.current, order ?? undefined);
                        } catch { this.say(confirm, "原操作或版本待核对", ["用 /continue " + key + " 查询，不要重复登记。"]); }
                      },
                    }], matches);
                  },
                })), 0, once(s));
              } })), 0, once(n));
            };
            const clarify = (e: Context): void => {
              const position = globalAnswers.length + answers.length, question = questions[position];
              if (!question) return choose(e);
              const n = ++step;
              this.say(e, "原第 " + (index + 1) + " 项 · 重新核对", [item.description, question], [{
                label: "填写答案（引用后加答案）", answer: true, run: (answer, text) => {
                  if (!once(n)() || !text.trim() || text.length > 1000 || sensitiveAnswer(text)) return this.say(answer, expired);
                  (position < draft.questions.length ? globalAnswers : answers).push(text.trim()); clarify(answer);
                },
              }], once(n));
            };
            clarify(event);
          },
        })), 0, valid),
      }, { label: "删除这份待办", run: c => {
        try { saved.remove(key, view.version, this.continuationAccess(c)); this.say(c, "已删除保存的待办", ["已登记任务保持原状。"]); }
        catch { this.say(c, expired); }
      } }], valid);
    } catch { this.say(ctx, "无法恢复这份待办", ["请先切换到原总 Dot，并核对当前绑定、完整目标权限、原版本与保存期限。未重新调用模型或派发。"]); }
  }
  private begin(ctx: Context, text: string, specialist?: string): void {
    const d = this.dot(specialist ?? this.chosen.get(ctx.e.thread) ?? this.binding.defaultDot);
    if (!readyDot(d)) return this.say(ctx, "当前负责人不可用，请用 /use 重新选择");
    if (d.role === "chief") {
      const options = this.binding.allow.map(id => this.dot(id)).filter((v): v is Dot => readyDot(v) && v.role === "specialist");
      if (!options.length) return this.say(ctx, "没有可用的专业负责人，未建单");
      if (!text) return this.say(ctx, "请发送交给总 Dot 的需求", ["先核对规划请求，点击生成提案后才调用模型。"]);
      return this.plan(ctx, text);
    }
    if (!text) return this.say(ctx, "请发送需求", ["用「需求 | 验收条件」描述工作，开头可加「预算 1 」，单位美元。发送 /use 可更换负责人。"]);
    const budget = /^预算\s*(\d+(?:\.\d{1,2})?)\s+/.exec(text);
    const budgetUsd = budget ? Number(budget[1]) : undefined;
    if (budget && (!budgetUsd || !Number.isFinite(budgetUsd))) return this.say(ctx, "请填写有效的美元预算");
    const [description, ...rest] = text.slice(budget?.[0].length ?? 0).split("|").map(x => x.trim());
    const criteria = rest.length ? rest : [description ?? ""];
    if (!description || criteria.length > 20 || criteria.some(x => !x || x.length > 1000)) return this.say(ctx, "请补充需求及验收条件，每项不超过 1000 字");
    const title = clip(description, 70);
    const choices = this.scopes(d);
    const valid = () => {
      const current = this.dot(d.id);
      return readyDot(current) && current.updatedAt === d.updatedAt && hash(this.scopes(current)) === hash(choices);
    };
    this.list(ctx, "选择目标 · " + d.name, choices.map(({ name, scope, expectedRemoteTarget }) => ({
      label: name, run: c => {
        const item = { title, description, criteria, scope, dotId: d.id, budgetUsd, expectedRemoteTarget };
        this.say(c, "确认登记 · " + d.name, [name, description, "美元预算 · " + (budgetUsd ?? "未设置"), "验收 · " + criteria.join("；"), "只登记。派发执行另行批准。"], [
          { label: "确认建单", run: next => this.execute(next, { type: "goal.create", payload: { title, items: [item] } }, valid) },
        ], valid);
      },
    })), 0, valid);
  }
  private scopes(d: Dot) {
    const choices: { name: string; scope: GoalScope }[] = [{ name: "资料任务（不执行）", scope: { kind: "materials" } }];
    for (const projectId of d.projectIds) {
      const project = this.deps.store.get("projects", projectId);
      if (!project) continue;
      for (const ws of this.deps.store.find("workspaces", { projectId, status: "ready" })) {
        if (ws.workOrderId || ws.machineId !== project.machineId) continue;
        choices.push({ name: [project.name, project.machineId ?? "本机", code(project.id), code(ws.id)].join(" · "),
          scope: { kind: "project", projectId, workspaceId: ws.id } });
      }
    }
    if (d.allowHostAgents) for (const machineId of [null, ...d.hostMachineIds]) {
      choices.push({ name: "电脑只读 · " + (machineId ?? "本机"), scope: { kind: "host", machineId } });
    }
    return choices.flatMap(choice => {
      const expectedRemoteTarget = remoteTarget(this.deps.store, choice.scope);
      return expectedRemoteTarget === null ? [] : [{ ...choice, expectedRemoteTarget }];
    });
  }
  private execution(w: WorkOrder) {
    const { store } = this.deps;
    const { scope } = w.managed!;
    const project = scope.kind === "project" ? store.get("projects", scope.projectId) : null;
    const machineId = scope.kind === "host" ? scope.machineId : scope.kind === "materials" ? null : project?.machineId;
    const machine = machineId ? store.get("machines", machineId) : null;
    const host = machineId === null ? "主控本机" : machine ? machine.name + " · " + code(machine.id) : "执行机待核实";
    const location = scope.kind === "materials" ? "资料任务 · 不执行" : scope.kind === "host" ? "电脑任务 · " + host :
      ["项目", project?.name, code(scope.projectId), "工作区", scope.workspaceId ? code(scope.workspaceId) : "未指定", host].join(" · ");
    const offline = machineId !== null && (!machine || machine.link.state !== "ready" || !!machine.pendingCleanup);
    const state = executionState(store, w, machineId === null ? "local" : machineId ?? "");
    return { location, ...state, offline, uncertain: offline || state.needsCheck || state.costPending };
  }
  private canReview(w: WorkOrder, view: ReturnType<typeof listView> = this.deps.store) {
    const m = w.managed!;
    if (this.deps.vault.mode() !== "passphrase" || !readyDot(this.dot(w.dotId, view)) || w.status !== "working" ||
        m.paused || m.blockedBy || !dependenciesReady(view, m) || !m.criteria.some(c => c.status === "pending")) return false;
    const state = this.execution(w);
    return !state.uncertain && !state.reviewPending &&
      remoteSteps(w) !== null && w.plan.every(s => s.status === "done" && s.managed?.proof?.revision === m.revision);
  }
  private stepAttempt(w: WorkOrder) {
    const m = w.managed!;
    if (this.deps.vault.mode() !== "passphrase" || !readyDot(this.dot(w.dotId)) || w.status !== "working" ||
        m.paused || m.blockedBy || !dependenciesReady(this.deps.store, m)) return null;
    const state = this.execution(w);
    return state.uncertain || state.reviewPending ? null : remoteStepAttempt(this.deps.store, w);
  }
  private dispatchOptions(w: WorkOrder, reserveUsd?: number, menu?: MenuView) {
    const m = w.managed!;
    const { scope } = m;
    const { store, vault, clock } = this.deps;
    const view = menu?.view ?? store;
    if (!readyDot(this.dot(w.dotId, view)) || w.status !== "working" || m.paused || m.blockedBy ||
        scope.kind === "materials" || (scope.kind === "project" && !scope.workspaceId) || !remoteSteps(w) ||
        (w.plan.length ? !dispatchSteps(w).length : m.agentId || m.criteria.some(c => c.status !== "pending")) ||
        !dependenciesReady(view, m) || this.execution(w).uncertain ||
        !(menu && reserveUsd === undefined ? menu.withinBudget(w) : dispatchBudgetAvailable(store, w, reserveUsd))) return;
    const machine = scope.kind === "host" ? scope.machineId : store.get("projects", scope.projectId)?.machineId;
    if (machine === undefined) return;
    const verify = vault.mode() === "passphrase";
    const direct = scope.kind === "project" && machine === null && !!w.budget.costUsd && w.budget.costUsd <= 1;
    if (!verify && !direct) return;
    const runtimes = listRuntimes(store, clock.now()).filter(rt => privateRuntime(rt, scope, machine, store));
    return runtimes.length ? { machine, runtimes, direct, verify } : undefined;
  }
  private canRevise(w: WorkOrder) {
    return remoteSteps(w) !== null && !recoveryPending(w) &&
      !w.managed!.criteria.some(c => c.rule?.checkName || c.rule?.applicableWhen);
  }
  private async amend(ctx: Context, w: WorkOrder, description: string): Promise<void> {
    const text = description.trim();
    if (!text || text.length > 12000 || text === w.description.trim())
      return this.say(ctx, "请填写不同的新要求，原验收规则与步骤会全部保留");
    if (!canRemoteAmend(w)) return this.say(ctx, "请先在主控核对原轮次或专用工作流，再修订");
    const valid = this.guard(w);
    const m = w.managed!;
    if (!m.paused) {
      const result = await this.deps.bus.submitGuarded({ actor: "user", commandId: "cmd:bot:" + ctx.key,
        issuedAt: this.deps.clock.now(), body: { type: "work_order.control",
          payload: { workOrderId: w.id, revision: m.revision, action: "pause" } } }, valid);
      if (!this.current()) return;
      const paused = this.deps.store.get("workOrders", w.id);
      if (result.status !== "accepted" || !paused?.managed?.paused || paused.managed.revision !== m.revision + 1)
        return this.say(ctx, "未能确认已暂停，请重新查看进度");
      return this.amend(ctx, paused, text);
    }
    const payload = remoteAmendPayload(w, text);
    if (!payload) return this.say(ctx, "无法完整保留原规则，请在主控核对");
    this.say(ctx, "已暂停，仅修改要求 " + code(w.id), [
      "原要求 · " + w.description, "新要求 · " + payload.description,
      "保留全部验收项、指定检查、适用条件、步骤和依赖。原执行与验收记录需按新版重新办理，保存后仍暂停。",
      ...m.criteria.map(c => [c.id, c.title, c.rule?.checkName && "指定检查 · " + c.rule.checkName,
        c.rule?.applicableWhen && "适用条件 · " + c.rule.applicableWhen].filter(Boolean).join(" · ")),
      ...w.plan.map(s => [s.id, s.title, s.dependsOn.length ? "依赖 " + s.dependsOn.join("、") : ""].filter(Boolean).join(" · ")),
    ], [{ label: "保存要求修订", run: c => this.execute(c, { type: "work_order.control", payload }, valid) }], valid, w);
  }
  private structure(ctx: Context, w: WorkOrder): void {
    if (!canRemoteAmend(w)) return this.say(ctx, "请先在主控核实原轮次或专用工作流");
    const valid = this.guard(w);
    if (!w.managed!.paused) return this.say(ctx, "请先暂停任务，再分步修改", ["暂停会冻结本版派发，停止结果仍需核实。"], [{
      label: "暂停并打开修订模板", run: async c => {
        await this.control(c, w, "pause", "");
        const fresh = this.deps.store.get("workOrders", w.id);
        if (fresh?.managed?.paused && fresh.managed.revision === w.managed!.revision + 1 && this.readable(fresh)) this.structure(c, fresh);
      },
    }], valid, w);
    let phase = 0;
    const draft: RemoteStructure = { description: w.description, steps: remoteSteps(w)!,
      criteria: w.managed!.criteria.map(c => c.title), criterionRules: w.managed!.criteria.map(c => ({ ...c.rule })) };
    const current = (n: number) => () => valid() && phase === n;
    const next = (c: Context): void => {
      const n = phase;
      if (n === 3) {
        const payload = remoteStructurePayload(w, draft);
        if (!payload) return this.say(c, "模板不符合约束，请重新 /structure，尚未修订");
        return this.say(c, "确认完整结构修订 " + code(w.id), [
          "版本 " + w.managed!.revision + "；保存后仍暂停，原执行记录、批准和验收结论需按新版重新核对。",
          "原要求 · " + w.description, "新要求 · " + draft.description,
          ...w.plan.map(s => "原步骤 · " + s.title + " · " + s.managed?.kind + " · 依赖 " + (s.dependsOn.join(",") || "无")),
          ...w.managed!.criteria.map(item => "原验收 · " + item.title + " · 检查 " + (item.rule?.checkName ?? "无") + " · 条件 " + (item.rule?.applicableWhen ?? "无")),
          ...draft.steps.map((s, i) => "新步骤 " + (i + 1) + " · " + s.title + " · " + s.kind + " · 前置 " + (s.dependsOn.map(x => x + 1).join(",") || "无")),
          ...draft.criteria.map((title, i) => "新验收 · " + title + " · 检查 " + (draft.criterionRules[i]!.checkName ?? "无") + " · 条件 " + (draft.criterionRules[i]!.applicableWhen ?? "无")),
        ], [{ label: "保存完整结构修订", run: confirm => this.execute(confirm, { type: "work_order.control", payload }, current(n)) }], current(n), w);
      }
      const titles = ["1/3 · 填写完整要求", "2/3 · 填写全部步骤与依赖", "3/3 · 填写全部验收与规则"];
      const help = [
        ["输入新要求，或填写 保留。尚未保存。", "原要求 · " + draft.description],
        ["每行：执行或审查 | 标题 | 前置步骤序号（逗号分隔，无则 -）", "示例：执行 | 实现 | -", "审查 | 复核 | 1", "填写 保留 沿用全部步骤，填写 无 明确删除全部步骤。"],
        ["每行：验收标题 | 指定检查名（无则 -） | 适用条件（无则 -）", "示例：离线回归通过 | offline | 修改代码时", "填写 保留 沿用所有验收规则。删除或替换必需验收将作为本次明确修订留存。"],
      ];
      const answer: Action = { label: "填写本步（引用后加答案）", answer: true, run: (event, text) => {
        if (!current(n)()) return this.say(event, expired);
        if (text.trim() !== "保留") {
          if (n === 0) { if (!text.trim() || text.length > 4000) return this.say(event, "要求最多 4000 字，请重新 /structure"); draft.description = text.trim(); }
          else if (n === 1) { const steps = structureSteps(text); if (!steps) return this.say(event, "步骤模板无效，请重新 /structure；依赖只能指向前面的序号"); draft.steps = steps; }
          else { const criteria = structureCriteria(text); if (!criteria) return this.say(event, "验收模板无效，请重新 /structure；每行三栏，最多 12 项"); Object.assign(draft, criteria); }
        }
        phase++; next(event);
      } };
      this.say(c, titles[n]!, help[n]!, [answer], current(n), w);
    };
    next(ctx);
  }
  private status(ctx: Context, w: WorkOrder, prefix = "任务", evidence = false, edit?: string) {
    const m = w.managed;
    const dot = this.dot(w.dotId);
    if (!dot || !m || !this.readable(w)) return this.say(ctx, expired);
    const key = code(w.id);
    const actions: Action[] = [];
    const state = this.execution(w);
    const terminal = WORK_ORDER_TERMINAL.includes(w.status);
    const lines = [dot.name + " · " + w.title, "发起端 · " + orderSource(this.deps.db, w.id), state.location, "版本 " + m.revision + " · " + (m.paused && !terminal ? "暂停" : w.status),
      "验收通过 " + m.criteria.filter(c => c.status === "passed").length + "/" + m.criteria.length];
    if (state.agentLabel && !state.offline && !state.needsCheck) lines.push("执行器 · " + state.agentLabel);
    if (state.offline || state.needsCheck) lines.push("执行机或收尾状态待核实，请在主控核对进程和检查点，不能据此认定已停止。");
    lines.push("已计量 USD " + workOrderCost(this.deps.store, w.id).toFixed(4) + " · 预算 USD " + (w.budget.costUsd ?? "未设"));
    if (state.costPending) lines.push("费用待核对，已计量金额不代表最终支出。");
    if (m.accepted) lines.push("已接单 · 第 " + m.accepted.revision + " 版");
    const ready = !m.blockedBy && dependenciesReady(this.deps.store, m);
    if (!ready) lines.push("前置交付未完成或已失效，请在主控核对。");
    for (const s of w.plan) {
      lines.push([s.id, s.managed?.kind === "review" ? "独立只读审查" : "执行", s.title, s.status,
        s.dependsOn.length ? "依赖 " + s.dependsOn.join("、") : ""].filter(Boolean).join(" · "));
      const proof = s.managed?.proof;
      if (evidence && proof) lines.push(["轮次 " + proof.turnId, proof.checkRunId, proof.checkpointCommit,
        proof.proofHead, proof.checkTree].filter(Boolean).join(" · "));
    }
    if (evidence) for (const c of m.criteria) {
      lines.push([c.id, c.status, c.title].join(" · "));
      if (c.evidenceClearedAt || c.evidenceExpiredAt) { lines.push(c.evidenceClearedAt ? "证据已清除，当前无法复核" : "证据已标记过期，当前无法复核"); continue; }
      if (c.source) lines.push([c.source === "owner" ? "本人核对" : "自动检查", c.reviewedAt].filter(Boolean).join(" · "));
      if (c.evidence) lines.push(c.evidence);
      if (c.checkRunId) lines.push("检查编号 " + c.checkRunId);
      if (c.checkpointCommit) lines.push("提交 " + c.checkpointCommit);
      if (c.proofHead && c.proofHead !== c.checkpointCommit) lines.push("核验 HEAD " + c.proofHead);
      if (c.checkTree) lines.push("检查树 " + c.checkTree);
    }
    else actions.push({ label: "查看验收证据", run: c => this.status(c, w, prefix, true) });
    if ((m.members?.length ?? 0) > 1) actions.push({ label: "交付汇总", run: c => this.goal(c, w) });
    if (!terminal) {
      const onController = remoteSteps(w) === null;
      if (state.recoveryPending) lines.push("请先在主控核实原轮次，再修订或验收。");
      if (onController) lines.push("请在主控逐步核对计划、修订和派发。");
      else if (w.plan.length && this.stepAttempt(w))
        lines.push("核对已结束步骤 /step " + key);
      const op = m.paused ? "resume" : "pause";
      if (!m.paused || (!m.blockedBy && !state.uncertain)) actions.push({ label: m.paused ? "恢复" : "暂停", run: c => this.control(c, w, op, "") });
      if (!m.accepted && ready && !m.paused && !m.agentId && m.criteria.every(c => c.status === "pending")) {
        lines.push("接单 /accept " + key);
        actions.push({ label: "核对接单", run: c => this.control(c, w, "accept", "") });
      }
      if (m.strictBudget) lines.push("严格限额下，当前执行器不可派发。");
      if (this.dispatchOptions(w)) {
        if (m.goalBudgetUsd !== undefined) lines.push("需预留美元金额 · /dispatch " + key + " 金额");
        else actions.push({ label: w.plan.length ? "选择执行步骤" : "选择执行器", run: c => this.dispatch(c, w) });
      }
      if (this.canRevise(w)) lines.push("修改 /revise " + key + " 新需求 | 验收条件");
      if (canRemoteAmend(w)) lines.push("仅改要求并保留规则 /amend " + key + " 新需求", "分步修改步骤、依赖与验收规则 /structure " + key);
      if (remoteCancellation(this.deps.store, w, o => this.readable(o))) lines.push("取消 /cancel " + key);
      if (!m.paused && dot.brain.kind === "api" && dot.model) {
        lines.push("提问 /ask " + key + " 问题", "查看私聊回复 /reply " + key);
        actions.push({ label: "私聊回复", run: c => this.ask(c, w, "") });
      }
      if (evidence && this.canReview(w)) lines.push("核对 /review " + key + " 验收项编号 通过或失败 核对依据");
    }
    this.say(ctx, prefix + " " + key, lines, actions, this.guard(w), w, edit);
  }
  private goalPreview(w: WorkOrder) {
    return remoteGoalControl(this.deps.store, w, o => this.readable(o), o => {
      const dot = this.dot(o.dotId);
      return !!dot && readyDot(dot) && !this.execution(o).uncertain && !!o.budget.costUsd &&
        !o.budget.reached && workOrderCost(this.deps.store, o.id) < o.budget.costUsd;
    });
  }
  private goal(ctx: Context, w: WorkOrder, action?: RemoteGoalAction, notice?: string): void {
    const preview = this.goalPreview(w), report = preview && goalReport(preview.orders);
    if (!preview || !report) return this.say(ctx, "成员、依赖或授权不完整，请在主控查看完整目标，未执行整目标操作");
    const authorization = hash([this.binding.epoch, this.binding.account, this.binding.allow]);
    const valid = () => this.current() && hash([this.binding.epoch, this.binding.account, this.binding.allow]) === authorization &&
      this.goalPreview(w)?.version === preview.version && hash(this.goalPreview(w)?.actions) === hash(preview.actions);
    const lines = report.rows.map(row => [code(row.id), clip(row.title, 40), row.status, "验收 " + row.passed + "/" + row.total].join(" · "));
    if (notice) lines.unshift(notice);
    lines.push("整目标控制影响全部成员及依赖；已发生费用和改动保留。暂停冻结新派发并请求停止，在途动作仍需另行核实。");
    for (const order of preview.orders) {
      const impact = preview.impact.get(order.id)!;
      lines.push([code(order.id), "版本 " + order.managed!.revision, this.execution(order).location,
        "前置 " + (order.managed!.dependsOn.map(code).join("、") || "无"),
        impact.agents + " 个排队或在途执行器、" + impact.processes + " 个运行进程、" + impact.merges + " 个待完成合并",
        impact.stopping ? "正在停止，等待回执" : "", impact.applying ? "合并应用可能已发出，需主控核实" : ""].filter(Boolean).join(" · "));
    }
    const labels = { pause: "暂停整个目标", resume: "恢复整个目标", cancel: "取消整个目标" };
    const safe = lines.every(line => this.safe(line) === line);
    const actions: Action[] = [];
    if (action) {
      const body = preview.command(action);
      if (!body) lines.push("当前无法整目标执行此操作，请在主控核对；未执行。");
      else if (safe) {
        lines.push("请逐项核对以上版本、依赖和在途影响。恢复会重查全部成员授权，不沿用过期派发或批准。");
        actions.push({ label: "确认" + labels[action], run: c => this.execute(c, body, valid) });
      }
    } else if (safe) for (const op of preview.actions) actions.push({ label: labels[op], run: c => this.goal(c, w, op) });
    if (!safe) lines.push("无法完整显示影响，整目标操作请在主控核对。");
    lines.push("文本路径 /goal " + code(w.id) + " pause、resume 或 cancel，随后确认原影响卡。");
    this.say(ctx, notice?.startsWith("未执行") ? "未执行 · 整目标影响预览" :
      "已验收 " + report.state.completed + "/" + report.state.total + " · 整目标", lines, actions, valid, w);
  }
  // Reconstruct from the current projection, never from a delayed event payload.
  // The status projection deliberately contains no user, agent or tool text.
  progress(id: string) {
    const { store } = this.deps;
    const w = store.get("workOrders", id);
    const m = w?.managed;
    if (!w || !m || m.supersededBy) return;
    const dot = this.dot(w.dotId);
    const binding = dot && managedBinding(store, dot, { workOrderId: id, revision: m.revision });
    if (!binding) return;
    const a = m.agentId ? store.get("agents", m.agentId) : null;
    if (m.agentId && (!a || a.dotId !== w.dotId || a.workOrderId !== id)) return;
    const terminal = WORK_ORDER_TERMINAL.includes(w.status);
    const waiting = !terminal && (w.status === "input_required" || !!a && store.find("requests", {
      agentId: a.id, status: "pending" }).some(r => r.dotId === w.dotId));
    const execution = this.execution(w);
    const state = terminal ? w.status : waiting ? "等待本人处理" : m.paused ? "暂停" :
      m.blockedBy ? "前置项已失效" : a && !execution.needsCheck && !execution.offline ? "执行器 · " + execution.agentLabel : w.status;
    const summary = "验收通过 " + m.criteria.filter(c => c.status === "passed").length + "/" + m.criteria.length;
    const lines = [state, summary];
    if (execution.offline || execution.needsCheck) lines.push("执行机或收尾状态待核实");
    if (execution.costPending) lines.push("费用待核对");
    lines.push(waiting ? "/inbox" : "/status " + code(id));
    const card: BotCard = { title: "任务 " + code(id) + " · 版本 " + m.revision,
      lines, buttons: [] };
    return { id, revision: m.revision, session: binding.sessionId, card, terminal, waiting, stamp: hash(card) };
  }
  goalProgress(id: string) {
    const first = this.progress(id);
    const w = this.deps.store.get("workOrders", id);
    if (!w || !first || (w.managed?.members?.length ?? 0) < 2) return first;
    const members = remoteGoalMembers(this.deps.store, w, item => this.readable(item));
    if (!members || !goalReport(members)) return first;
    const states = members.map(item => this.progress(item.id));
    if (!states.every(x => !!x)) return;
    const waiting = states.filter(x => x.waiting).length;
    const terminal = states.every(x => x.terminal);
    const completed = members.filter(x => x.status === "completed").length;
    const ended = states.filter(x => x.terminal).length;
    const card: BotCard = { title: "目标进度 · " + code(id), lines: [
      "已验收 " + completed + "/" + states.length + " · 其他已结束 " + (ended - completed) + " · 等待本人处理 " + waiting,
      ...states.map(x => code(x.id) + " · " + x.card.lines.slice(0, 2).join(" · ")),
      waiting ? "/inbox" : "/goal " + code(id),
    ], buttons: [] };
    return { ...first, card, terminal, waiting: waiting > 0,
      session: hash(states.map(x => [x.id, x.revision, x.session])), stamp: hash(states.map(x => x.stamp)) };
  }
  // A persisted reference can only recover this fixed vocabulary. It cannot
  // recreate model replies, user text, evidence, actions or a previous closure.
  recoveryStatus(id: string, revision: number, session: string): BotCard | undefined {
    const state = this.progress(id);
    if (!state || state.revision !== revision || state.session !== session) return;
    const w = this.deps.store.get("workOrders", id);
    if (!w?.managed) return;
    const lines = ["原回复未开始发送，已重新核对当前任务状态。",
      state.terminal ? w.status : w.managed.paused ? "暂停" : state.waiting ? "等待本人处理" : "任务仍未结束",
      "验收通过 " + w.managed.criteria.filter(c => c.status === "passed").length + "/" + w.managed.criteria.length,
      "原内容和操作未恢复，请发送 /status " + code(id) + " 查看当前详情。"];
    return { title: "任务 " + code(id) + " · 版本 " + revision, lines, buttons: [] };
  }
  // 仅投递原话题最新一轮。生成阶段只显示状态，结束后整段脱敏，长回复沿用查询分页。
  replyProgress(id: string, thread: string, question: string) {
    const state = this.progress(id);
    const { store } = this.deps;
    const w = store.get("workOrders", id);
    const audience = this.audience(thread);
    if (!state || !w?.managed || state.terminal || w.managed.paused || !this.isAudienceCurrent(w.dotId, audience)) return;
    const latest = readBotReply(store, w.dotId, { workOrderId: id, revision: state.revision, audience });
    const dl = store.get("deliveries", question);
    if (!latest || latest.deliveryId !== question || !dl?.managed || !dl.sessionId ||
        dl.managed.sessionId !== dl.sessionId || dl.managed.audience !== audience) return;
    const turn = store.get("dotTurns", "managed:" + question);
    if (turn && turn.sessionId !== dl.sessionId) return;
    const terminal = !!latest.reply || !!turn?.endedAt;
    const content = latest.reply ? this.safe(latest.reply) : questionPhase(store, question, dl.sessionId);
    const lines = [content.length > 950 ? "完整回复较长，请查询后逐页阅读。" : content, "/reply " + code(id)];
    const card: BotCard = { title: "问答 " + code(id) + " · 版本 " + state.revision +
      (latest.reply ? " · 模型回复仅供参考" : ""), lines, buttons: [] };
    return { ...state, terminal, waiting: false, card, stamp: hash(card) };
  }
  private readable(w: WorkOrder) {
    const d = this.dot(w.dotId);
    return !!(d && w.managed && managedBinding(this.deps.store, d, { workOrderId: w.id, revision: w.managed.revision }));
  }
  /** 同步读取列表时复用刚取出的根单。需要完整复核时重新查单和资源。 */
  private listSession(w: WorkOrder, view = listView(this.deps.store)) {
    const dot = this.dot(w.dotId, view);
    return dot && w.managed && listBinding(currentOrderView(view, w), dot,
      { workOrderId: w.id, revision: w.managed.revision })?.sessionId;
  }
  private listEntry(w: WorkOrder, session: string, pause = false): ListEntry {
    // 翻页/按钮只保留标识和摘要，不为每张卡保留整批任务正文。
    const id = w.id, stamp = hash(w);
    const read = () => {
      const fresh = this.deps.store.get("workOrders", id);
      return fresh && this.listSession(fresh) === session && hash(fresh) === stamp ? fresh : null;
    };
    return { id, shared: !!w.managed?.inputs?.length, stamp, session, action: { label: code(id) + " · " + w.title, run: (ctx: Context) => {
      const fresh = read();
      if (!fresh) return this.say(ctx, expired);
      return pause ? this.control(ctx, fresh, "pause", "") : this.status(ctx, fresh);
    } } };
  }
  private listValid(entries: readonly ListEntry[]) {
    if (!this.current()) return false;
    // 每轮从库中分块重读全部原候选。视图只在本次同步复核内共享资源，
    // 不跨发送、翻页或下一次复核保留正文、资源或授权结果。
    try {
      const view = listView(this.deps.store);
      for (let offset = 0; offset < entries.length; offset += LIST_READ_BATCH) {
        const chunk = entries.slice(offset, offset + LIST_READ_BATCH);
        const pending = new Map(chunk.map(entry => [entry.id, entry]));
        if (pending.size !== chunk.length) return false;
        const fresh = this.deps.store.find("workOrders", { id: [...pending.keys()] });
        if (fresh.length !== pending.size) return false;
        for (const w of fresh) {
          const entry = pending.get(w.id);
          if (!entry || this.listSession(w, view) !== entry.session || hash(w) !== entry.stamp) return false;
          pending.delete(w.id);
        }
        if (pending.size) return false;
      }
      return this.current();
    } catch {
      return false;
    }
  }
  private listSnapshot(): ListSnapshot | undefined {
    if (!this.current()) return;
    const allow = JSON.stringify(this.binding.allow);
    const epoch = listReadEpoch(this.deps.store, this.deps.db);
    return epoch && this.current() && JSON.stringify(this.binding.allow) === allow ? { epoch, allow } : undefined;
  }
  private suggestRevision(ctx: Context, w: WorkOrder) {
    this.say(ctx, "已识别为修改现有任务", ["请发送 /structure " + code(w.id) + " 分步修订，或 /amend " +
      code(w.id) + " 新要求。未新建或修改任务。"], [], this.guard(w), w);
  }
  private windowTasks(ctx: Context, query: string, start: ListSnapshot, intent?: "status" | "evidence" | "change") {
    const window = taskWindow(this.deps.store, [...this.binding.allow], query, start.epoch);
    if (!window) return false;
    const valid = () => {
      try {
        const now = this.listSnapshot();
        return !!now && now.allow === start.allow && window.compatible(now.epoch) &&
          sameListSnapshot(now, this.listSnapshot());
      } catch { return false; }
    };
    const page = (c: Context, cursor?: { id: string; at: string }) => {
      if (!valid()) return this.say(c, expired);
      const actions: Action[] = [];
      let last: typeof cursor;
      let first: WorkOrder | undefined;
      outer: for (const { orders, stamps } of window.batches(cursor)) {
        const view = listView(this.deps.store, orders);
        for (const w of orders) {
          if (w.managed?.supersededBy || !stamps.has(w.id)) continue;
          const session = this.listSession(w, view);
          if (!session) continue;
          if (actions.length === 4) {
            const after = last!;
            actions.push({ label: "下一页", run: next => page(next, after) });
            break outer;
          }
          first ??= w;
          last = stamps.get(w.id);
          actions.push(this.listEntry(w, session).action);
        }
      }
      if (!valid()) return this.say(c, expired);
      if (!cursor && intent && actions.length === 1 && first)
        return intent === "change" ? this.suggestRevision(c, first) : this.status(c, first, "任务", intent === "evidence");
      const title = intent === "change" ? "选择要修改的任务，随后使用 /structure；未新建或修改" :
        intent ? "选择要查询的任务，未新建任务" : "选择任务，查看后再操作";
      this.say(c, title, actions.length ?
        ["按钮或 /do 引用三分钟内有效。列表发生变化时请重新查询。"] : ["没有可用项。"], actions, valid);
    };
    page(ctx);
    return true;
  }
  private listTasks(ctx: Context, entries: ListEntry[], initial?: ListSnapshot, title = "选择任务，查看后再操作") {
    // The synchronous initial traversal already checked every entry. Only an
    // stable, connection-owned epoch can carry that proof to another check.
    // Only input edges read other orders and execution proofs. Keep the
    // original full guard for shared inputs, resource changes and uncertain reads.
    const independent = entries.every(entry => !entry.shared);
    const after = this.listSnapshot();
    let snapshot = sameListSnapshot(initial, after) && new Set(entries.map(entry => entry.id)).size === entries.length ? after : undefined;
    const valid = () => {
      if (!this.current()) { snapshot = undefined; return false; }
      const before = this.listSnapshot();
      if (sameListSnapshot(snapshot, before) && sameListSnapshot(before, this.listSnapshot())) return true;
      let check = entries;
      if (independent && snapshot && before && snapshot.allow === before.allow &&
          snapshot.epoch.owner === before.epoch.owner && snapshot.epoch.dataVersion === before.epoch.dataVersion) {
        const delta = before.epoch.scope - snapshot.epoch.scope;
        if (!delta && sameListSnapshot(before, this.listSnapshot())) return true;
        if (delta === 1 && before.epoch.updated) {
          const match = entries.find(entry => entry.id === before.epoch.updated);
          if (match) check = [match];
        }
      }
      snapshot = undefined;
      const result = this.listValid(check);
      const next = this.listSnapshot();
      if (before && !sameListSnapshot(before, next)) return false;
      if (result && before) snapshot = next;
      return result;
    };
    // Closures retain only IDs, digests, labels and the epoch, never root bodies
    // or resource views. Selection still reads and checks its chosen order.
    return this.showListPage(ctx, title, entries.map(entry => entry.action), 0,
      valid);
  }
  private guard(w: WorkOrder) {
    const stamp = hash(w);
    const session = () => {
      const dot = this.dot(w.dotId);
      return dot && w.managed && managedBinding(this.deps.store, dot,
        { workOrderId: w.id, revision: w.managed.revision })?.sessionId;
    };
    const initial = session();
    return () => !!initial && session() === initial &&
      hash(this.deps.store.get("workOrders", w.id)) === stamp;
  }
  private ask(ctx: Context, w: WorkOrder, text: string): void {
    const dot = this.dot(w.dotId);
    const audience = this.audience(ctx.e.thread);
    const m = w.managed;
    if (!dot || !m || !this.isAudienceCurrent(dot.id, audience)) return this.say(ctx, expired);
    const address = { workOrderId: w.id, revision: m.revision, audience };
    const binding = managedBinding(this.deps.store, dot, address);
    if (!binding) return this.say(ctx, expired);
    const stable = this.guard(w);
    const valid = () => stable() && this.isAudienceCurrent(dot.id, audience) &&
      managedBinding(this.deps.store, this.dot(dot.id)!, address)?.sessionId === binding.sessionId;
    if (!text) {
      const latest = readBotReply(this.deps.store, dot.id, address);
      const note = !latest ? "当前版本在此私聊中尚未提问。" : !latest.reply ? questionPhase(this.deps.store, latest.deliveryId, binding.sessionId) + "，不会自动重发。" :
        "模型回复，仅作参考，不代表通过验收。";
      if (latest?.reply && this.binding.features.stream) {
        return this.say(ctx, dot.name + " · " + code(w.id), [note, latest.reply], [], valid, w);
      }
      return this.say(ctx, dot.name + " · " + code(w.id), [note, latest?.reply ?? ""],
        [{ label: "刷新私聊回复", run: c => this.ask(c, w, "") }], valid, w);
    }
    if (m.paused || WORK_ORDER_TERMINAL.includes(w.status) || dot.brain.kind !== "api" || !dot.model || text.length > 1500)
      return this.say(ctx, "无法提问", ["请使用未暂停的 API 任务，问题最多 1500 字。"]);
    this.say(ctx, "确认向 " + dot.name + " 提问", [w.title, text,
      "将任务和验收状态、当前私聊对话交给已配置模型，可能产生费用。不会派发 Agent。"],
      [{ label: "确认提问", run: c => this.execute(c, { type: "dot.message.send", payload: {
        dotId: dot.id, text, managed: { ...address, sessionId: binding.sessionId },
      } }, valid) }], valid, w);
  }
  private step(ctx: Context, w: WorkOrder, args: string[]) {
    const attempt = this.stepAttempt(w);
    const step = attempt && w.plan.find(s => s.id === attempt.stepId);
    const m = w.managed!;
    if (!attempt || !step)
      return this.say(ctx, "没有可核对的已结束步骤，请先查进度");
    const [id, verdict, ...reason] = args;
    const failure = reason.join(" ").trim();
    const lines = [w.id + " · 版本 " + m.revision, w.title, this.execution(w).location,
      step.id + " · " + step.title, "轮次 " + attempt.turnId + " · " + attempt.status,
      ...[attempt.report && "报告 " + attempt.report, attempt.checkStatus && "检查 " + attempt.checkStatus,
        attempt.checkRunId, attempt.checkpointCommit, attempt.proofHead, attempt.checkTree].filter((s): s is string => !!s)];
    const orderValid = this.guard(w);
    const valid = () => orderValid() && hash(this.stepAttempt(w)) === hash(attempt);
    const command = "/step " + code(w.id) + " " + step.id;
    if (!args.length) return this.say(ctx, "核对当前步骤", [...lines, command + " 通过", command + " 失败 原因"], [], valid, w);
    if (id !== step.id || (verdict === "失败" ? !failure || failure.length > 500 : verdict !== "通过" || !!failure))
      return this.say(ctx, "请核对步骤编号和决定", [command + " 通过", command + " 失败 原因（1 至 500 字）"]);
    const body: CommandBody = { type: "work_order.control", payload: { action: "confirm_step",
      workOrderId: w.id, revision: m.revision, stepId: step.id, turnId: attempt.turnId, ...(failure && { failure }) } };
    const summary = ["步骤核对", ...lines, failure ? "失败 · " + failure : "通过 · 保留平台检查要求，后续步骤另行派发"].join(" · ");
    this.say(ctx, "核对本步执行记录", [summary], [
      { label: "发起验证 · " + step.id + " " + verdict, run: c => this.challenge(c, summary, body, valid) },
    ], valid, w);
  }
  private review(ctx: Context, w: WorkOrder, args: string[]) {
    if (remoteSteps(w) === null)
      return this.say(ctx, "请在主控逐步核对计划与验收");
    if (recoveryPending(w)) return this.say(ctx, "请先在主控核实原轮次，再验收");
    if (!this.canReview(w)) return this.say(ctx, "当前不可验收，请核对任务状态和步骤");
    const [criterionId, verdict, ...rest] = args;
    const evidence = rest.join(" ").trim();
    const m = w.managed!;
    const criterion = m.criteria.find(c => c.id === criterionId && c.status === "pending");
    if (!criterion || !["通过", "失败"].includes(verdict ?? "") || !evidence || evidence.length > 500)
      return this.say(ctx, "请核对验收项", ["使用 /evidence " + code(w.id) + " 查看编号。核对依据为 1 到 500 字。"]);
    const orderValid = this.guard(w);
    const proof = () => hash(reviewProof(this.deps.store, w));
    const initial = proof();
    const valid = () => orderValid() && this.canReview(w) && proof() === initial;
    const summary = ["人工验收", w.id, w.title, this.execution(w).location, "版本 " + m.revision,
      criterion.id, criterion.title, criterion.rule?.checkName, verdict!, evidence].filter(Boolean).join(" · ");
    const body: CommandBody = { type: "work_order.review", payload: { workOrderId: w.id, revision: m.revision,
      criterionId: criterion.id, status: verdict === "通过" ? "passed" : "failed", evidence } };
    this.say(ctx, "记录人工核对", [summary, "通过全部验收项会结束任务，提交后需修订才能重做。"],
      [{ label: "发起验证", run: c => this.challenge(c, summary, body, valid) }], valid, w);
  }
  private dispatch(ctx: Context, w: WorkOrder, amounts: string[] = [], stepId?: string): void {
    if (remoteSteps(w) === null)
      return this.say(ctx, "请在主控逐步核对计划与派发");
    const m = w.managed!;
    if (this.execution(w).uncertain) return this.say(ctx, "请先在主控核对执行机、收尾和费用");
    const scope = m.scope;
    const options = this.dispatchOptions(w);
    if (!options) return this.say(ctx, "当前任务不可派发，请核对执行器、授权和独立验证设置");
    const { machine, runtimes, direct, verify } = options;
    const reserveUsd = amounts.length === 1 && /^\d+(?:\.\d{1,6})?$/.test(amounts[0]!) ? Number(amounts[0]) : undefined;
    if (m.goalBudgetUsd === undefined ? amounts.length > 0 : !reserveUsd || reserveUsd > m.goalBudgetUsd ||
        (w.budget.costUsd !== null && reserveUsd > w.budget.costUsd))
      return this.say(ctx, m.goalBudgetUsd === undefined ? "此任务不需要预留金额，请核对参数" :
        "请输入有效的预留金额 · /dispatch " + code(w.id) + " 美元金额");
    if (reserveUsd && !dispatchBudgetAvailable(this.deps.store, w, reserveUsd))
      return this.say(ctx, "当前预算不足或费用待核对，请核对预留金额");
    const candidates = dispatchSteps(w);
    if (w.plan.length && !stepId) return this.list(ctx, "选择本次步骤 · " + code(w.id), candidates.map(s => ({
      label: [s.id, s.managed?.kind === "review" ? "只读审查" : "执行", s.title].join(" · "),
      run: c => this.dispatch(c, w, amounts, s.id),
    })), 0, this.guard(w));
    const step = candidates.find(s => s.id === stepId);
    if (stepId && !step) return this.say(ctx, expired);
    const actions: Action[] = [];
    for (const rt of runtimes) {
      for (const preset of ["read_only", "workspace_write"] as const) {
        if (preset === "workspace_write" && (!verify || !stepWritable(w, stepId) || scope.kind !== "project" ||
          !["workspace_write", "full_access"].includes(this.dot(w.dotId)?.permissionCeiling ?? ""))) continue;
        const label = (preset === "read_only" ? "只读" : "工作区写入") + " · " + rt.name;
        const stamp = () => hash([this.dot(w.dotId), remoteRuntimeVersion(this.deps, rt.id),
          machine && this.deps.store.get("machines", machine),
          scope.kind === "project" && this.deps.store.get("projects", scope.projectId),
          scope.kind === "project" && scope.workspaceId && this.deps.store.get("workspaces", scope.workspaceId)]);
        const before = stamp();
        const orderValid = this.guard(w);
        const high = preset !== "read_only" || !direct;
        const valid = () => {
          if (!orderValid() || stamp() !== before) return false;
          const current = this.dispatchOptions(w, reserveUsd);
          return !!current && (high ? current.verify : current.direct) && current.runtimes.some(r => r.id === rt.id);
        };
        actions.push({ label, run: c => {
          if (!valid()) return this.say(c, expired);
          const body: CommandBody = { type: "work_order.dispatch",
            payload: { workOrderId: w.id, runtimeId: rt.id, revision: m.revision, preset, reserveUsd, ...(stepId && { stepId }) } };
          const lines = [w.id + " · 版本 " + m.revision, w.title, w.description, "验收 · " + m.criteria.map(c => c.title).join("；"),
            ...(step ? ["仅此步骤 · " + step.id + " · " + step.title + (step.managed?.kind === "review" ? " · 独立只读审查" : "")] : []),
            label + " · " + rt.id, "模型 · " + (runtimeDefaultModel(rt, this.deps.store.settings().codex.defaultModel) ?? "驱动默认模型"), machine ?? "本机",
            scope.kind === "project" ? scope.projectId + " · " + scope.workspaceId : "电脑任务",
            "执行器断网 · 模型可能产生费用 · 预算 " + (w.budget.costUsd ?? "未设置")];
          if (m.inputs?.length) lines.push("包含已授权前置摘要 " + m.inputs.length + " 项");
          if (lines.some(s => noSecrets.test(s) || this.deps.redact(s) !== s))
            return this.say(c, "无法完整显示派发依据，请回主控核对");
          if (reserveUsd) lines.push("本次预留 USD " + reserveUsd + "，实际费用可能更高。");
          this.say(c, "批准本次派发", lines, [{ label: (high ? "发起验证 · " : "允许派发 · ") + label,
            run: next => high ? this.challenge(next, lines.join(" · "), body, valid) : this.execute(next, body, valid) }], valid, w);
        } });
      }
    }
    this.list(ctx, "选择本次执行器 · " + code(w.id), actions, 0, this.guard(w));
  }
  private async control(ctx: Context, w: WorkOrder, op: string, text: string): Promise<void> {
    const current = this.guard(w);
    const valid = () => current() && (op !== "resume" || !this.execution(w).uncertain);
    if (op === "resume" && !valid()) return this.say(ctx, "请先在主控核对执行机、收尾和费用");
    const m = w.managed!;
    const address = { workOrderId: w.id, revision: m.revision };
    if (op === "revise" && m.paused && recoveryPending(w)) return this.say(ctx, "请先在主控核实原轮次，再修订");
    const steps = remoteSteps(w);
    if (op === "revise" && (!steps || m.criteria.some(c => c.rule?.checkName || c.rule?.applicableWhen)))
      return this.say(ctx, "请在主控逐步核对计划与验收规则后修订");
    if (op === "accept") {
      const dot = this.dot(w.dotId);
      if (!dot || m.paused || m.blockedBy || m.accepted || m.agentId || !dependenciesReady(this.deps.store, m))
        return this.say(ctx, expired);
      const generation = dot.contextGeneration ?? 1;
      return this.say(ctx, "核对负责人 · " + code(w.id), [
        dot.name + " · " + w.title, "第 " + m.revision + " 版 · 验收项 " + m.criteria.length,
        "仅确认本版负责人，不启动执行器，不批准配置变更。接单后更换材料需先修订。",
      ], [{ label: "确认接单", run: c => this.execute(c, { type: "work_order.control",
        payload: { ...address, action: "accept", dotId: w.dotId, generation } }, valid) }], valid, w);
    }
    if (op === "pause" || op === "resume")
      return this.execute(ctx, { type: "work_order.control", payload: { ...address, action: op } }, valid);
    if (op === "cancel") {
      const preview = () => remoteCancellation(this.deps.store, w, o => this.readable(o));
      const cancel = preview();
      if (!cancel) return this.say(ctx, "任务涉及其他权限或依赖，请回主控核对取消范围");
      const current = () => valid() && hash(preview()) === hash(cancel);
      return this.say(ctx, "确认取消 " + code(w.id), [w.title, "第 " + m.revision + " 版 · 将停止相关执行，已发生的费用和改动不会撤回。"], [{
        label: "取消任务 " + code(w.id), run: c => this.execute(c, cancel, current),
      }], current, w);
    }
    const [description, ...rest] = text.split("|").map(x => x.trim());
    if (!description) return this.say(ctx, "请填写新的任务要求");
    if (!m.paused && recoveryPending(w)) return this.control(ctx, w, "pause", "");
    if (!m.paused) {
      const result = await this.deps.bus.submitGuarded({ actor: "user", commandId: "cmd:bot:" + ctx.key,
        issuedAt: this.deps.clock.now(), body: { type: "work_order.control", payload: { ...address, action: "pause" } } }, valid);
      if (!this.current()) return;
      const paused = this.deps.store.get("workOrders", w.id);
      if (result.status !== "accepted" || !paused?.managed?.paused || paused.managed.revision !== m.revision + 1)
        return this.say(ctx, "未能确认已暂停，请重新查看进度");
      return this.control(ctx, paused, "revise", text);
    }
    const criteria = rest.length ? rest : m.criteria.map(x => x.title);
    this.say(ctx, "已暂停，确认修订 " + code(w.id), ["原要求 · " + w.description, "新要求 · " + description,
      ...(steps?.length ? ["保留全部步骤和依赖，原步骤执行及核对记录不再适用于新版，需重新派发。", ...w.plan.map(s => s.id + " · " + s.title)] : []),
      "验收 · " + criteria.join("；"), "修订会清空本版验收结论。完成后请单独恢复。"], [{
      label: "保存修订", run: c => this.execute(c, { type: "work_order.control",
        payload: { ...address, action: "revise", description, criteria, ...(steps?.length && { steps }) } }, valid),
    }], valid, w);
  }
  private mayReadRequest(r: Request, includeClosed = false) {
    if (!r.dotId || !this.dot(r.dotId) || (!includeClosed && r.status !== "pending") || r.responseCapability === "not_resumable") return false;
    const agent = r.agentId && this.deps.store.get("agents", r.agentId);
    if (r.agentId && (!agent || agent.dotId !== r.dotId)) return false;
    if (r.kind === "agent_question" && (!agent || r.status === "pending" && !remoteQuestion(this.deps.store, agent, r))) return false;
    const data = r.data as { workOrderId?: unknown } | null;
    const ids = [agent && agent.workOrderId, data?.workOrderId];
    return ids.every(id => {
      if (typeof id !== "string") return true;
      const order = this.deps.store.get("workOrders", id);
      return !!order && order.dotId === r.dotId && (!order.managed || this.readable(order));
    });
  }
  // A lookup code locates a request; it is never a grant or a response ticket.
  // Closed lookups retain every current visibility check and emit no response,
  // native parameters, original body or saved approval action.
  private requestStatus(ctx: Context, key: string, readOnly = false, prefix = "待办状态") {
    // Full IDs are direct primary-key reads. Short codes resolve only against
    // cards shown by this live conversation; never scan historical request bodies.
    const exact = this.deps.store.get("requests", key);
    const ids = exact ? [exact.id] : [...this.requestIds].filter(id => code(id) === key.toUpperCase());
    const matches = ids.flatMap(id => {
      const r = exact?.id === id ? exact : this.deps.store.get("requests", id);
      return r && this.mayReadRequest(r, true) ? [r] : [];
    });
    if (matches.length !== 1) return this.say(ctx, "无法唯一定位当前可见待办", [
      "短号仅定位本轮已查看的待办。请使用完整请求编号，或重新发送 /inbox 选择待办。已撤权、不可恢复或已移除的请求不会显示状态。"]);
    const r = matches[0]!;
    if (r.status === "pending" && !readOnly) return this.request(ctx, r);
    const a = r.agentId ? this.deps.store.get("agents", r.agentId) : null;
    const orderId = a?.workOrderId ?? (r.data as { workOrderId?: unknown } | null)?.workOrderId;
    const w = typeof orderId === "string" ? this.deps.store.get("workOrders", orderId) : null;
    const state = { pending: "待处理", answered: "已提交答复", resolved: "已处理", expired: "已过期", cancelled: "已取消" }[r.status];
    const valid = () => this.mayReadRequest(r, true) && hash(this.deps.store.get("requests", r.id)) === hash(r);
    this.say({ ...ctx, reference: requestReference(r) }, prefix + " " + code(r.id), ["待办编号 · " + code(r.id), "请求编号 · " + r.id,
      "状态 · " + state, "负责人 · " + this.dot(r.dotId!)!.name,
      r.status === "pending" ? "原操作没有执行。请重新 /inbox " + r.id + " 核对当前请求后决定。" :
        "请求已离开待处理列表；本次查询没有提交决定，已处理不代表获准、已启动或执行完成。",
      ...(w?.managed ? ["任务进度另查 /status " + code(w.id)] : [])], [], valid);
  }
  /** A persisted card is a location only. Always reload its current authorization. */
  private cardReference(e: BotEvent): CardReference | undefined {
    if (!e.replyTo) return;
    try {
      const row = this.deps.db.get<{ target: string | null; revision: number | null }>(
        "SELECT target,revision FROM bot_receipts WHERE epoch=? AND thread=? AND state='sent' AND (message=? OR ref=?) ORDER BY at DESC LIMIT 1",
        this.binding.epoch, e.thread, e.replyTo, e.replyTo);
      if (row?.target && typeof row.revision === "number" && Number.isFinite(row.revision))
        return { target: row.target, revision: row.revision };
    } catch { /* Standalone read fixtures may not have private transport receipts. */ }
  }
  private staleAction(ctx: Context, reference = this.cardReference(ctx.e)) {
    const requestId = referencedRequest(reference);
    if (requestId) return this.requestStatus(ctx, requestId, true, "操作已失效 · 当前待办");
    const w = reference && this.deps.store.get("workOrders", reference.target);
    const latest = w && this.readable(w) && this.progress(w.id);
    if (latest && w) return this.say(ctx, "操作已失效 · 最新任务状态", [...latest.card.lines,
      "没有再次提交决定或执行。重新 /status " + code(w.id) + " 核对当前版本。"], [], this.guard(w), w);
    return this.say(ctx, expired);
  }
  private pendingRequests(ctx: Context, title = "待本人处理", requests?: Request[]) {
    const items = requests ?? this.deps.store.find("requests", { status: "pending" }).filter(r => this.mayReadRequest(r));
    const stamp = hash(items.map(r => [r.id, hash(r)]));
    const valid = () => this.current() && hash(items.flatMap(r => {
      const current = this.deps.store.get("requests", r.id);
      return current && this.mayReadRequest(current) ? [[current.id, hash(current)]] : [];
    })) === stamp;
    return this.list(ctx, title, items.map(r => ({ label: code(r.id) + " · " + r.title,
      run: c => { const fresh = this.deps.store.get("requests", r.id); if (valid() && fresh) return this.request(c, fresh); return this.say(c, expired); } })), 0, valid);
  }
  private activity(ctx: Context, selected = "") {
    const labels = { attention: "需要你", running: "进行中", watching: "持续关注", done: "已完成" };
    type Bucket = keyof typeof labels;
    if (selected && !Object.hasOwn(labels, selected)) return this.say(ctx, "请使用 /activity，或选择 attention、running、watching、done");
    // Commands only show a bounded recent window. Pending decisions remain
    // discoverable even when the parent is outside it. /tasks keeps full paging.
    const snapshot = () => {
      const candidates = this.deps.store.find("workOrders", { dotId: this.binding.allow, "managed.revision": { gte: 1 } }, { orderBy: "updatedAt", desc: true, limit: 60 });
      const view = listView(this.deps.store, candidates);
      const orders = candidates.filter(w => !w.managed?.supersededBy && this.listSession(w, view));
      const requests = this.deps.store.find("requests", { status: "pending" }).filter(r => this.mayReadRequest(r));
      const decisions = new Map<string, Request[]>();
      for (const r of requests) {
        const agent = r.agentId ? this.deps.store.get("agents", r.agentId) : null;
        if (!agent?.workOrderId || agent.dotId !== r.dotId) continue;
        const rows = decisions.get(agent.workOrderId) ?? [];
        rows.push(r);
        decisions.set(agent.workOrderId, rows);
      }
      const entries: { id: string; bucket: Bucket; label: string; run(c: Context): void }[] = orders.map(w => {
        const pending = (decisions.get(w.id) ?? []).filter(r => r.dotId === w.dotId);
        const m = w.managed!;
        const group = this.execution(w).uncertain ? "执行结果待核实" : activityReason(w);
        return { id: w.id, bucket: activityBucket(w.status, m.paused, group, !!pending.length),
          label: code(w.id) + " · " + w.title + (pending.length ? " · " + pending.length + " 项待办" : ""),
          run: c => { const fresh = this.deps.store.get("workOrders", w.id); if (!fresh || !this.readable(fresh)) return this.say(c, expired);
            if (pending.length === 1) return this.requestStatus(c, pending[0]!.id);
            if (pending.length > 1) return this.pendingRequests(c, "原事项待办 " + code(w.id), pending);
            return this.status(c, fresh); } };
      });
      const merged = new Set(orders.flatMap(w => (decisions.get(w.id) ?? []).filter(r => r.dotId === w.dotId).map(r => r.id)));
      for (const r of requests) if (!merged.has(r.id)) entries.push({ id: "request:" + r.id, bucket: "attention",
        label: code(r.id) + " · " + r.title, run: c => this.requestStatus(c, r.id) });
      return { entries, stamp: hash([this.binding.allow, orders.map(w => [w.id, hash(w)]), requests.map(r => [r.id, hash(r)])]) };
    };
    const initial = snapshot();
    const valid = () => this.current() && snapshot().stamp === initial.stamp;
    if (selected) return this.list(ctx, labels[selected as Bucket] + " · 本人私聊", initial.entries.filter(row => row.bucket === selected)
      .map(row => ({ label: row.label, run: (c: Context) => valid() ? row.run(c) : this.say(c, expired) })), 0, valid);
    this.say(ctx, "本人活动 · 最近 60 个候选任务与待办，更多见 /tasks", Object.entries(labels).map(([key, label]) => label + " · " + initial.entries.filter(row => row.bucket === key).length),
      Object.entries(labels).map(([key, label]) => ({ label, run: c => this.activity(c, key) })), valid);
  }
  private request(ctx: Context, r: Request, reply?: string) {
    if (!r.dotId || !this.mayReadRequest(r)) return this.say(ctx, expired);
    const agent = r.agentId ? this.deps.store.get("agents", r.agentId) : null;
    const orderId = agent?.workOrderId ?? (r.data as { workOrderId?: unknown } | null)?.workOrderId;
    const w = typeof orderId === "string" ? this.deps.store.get("workOrders", orderId) : null;
    const owner = this.dot(r.dotId);
    const guard = w?.managed ? this.guard(w) : () => !w || hash(w) === hash(this.deps.store.get("workOrders", w.id));
    const resources = () => agent ? hash([
      this.deps.store.get("agents", agent.id), remoteRuntimeVersion(this.deps, agent.runtimeId),
      agent.workspaceId && this.deps.store.get("workspaces", agent.workspaceId),
      agent.machineId && this.deps.store.get("machines", agent.machineId),
    ]) : null;
    const before = resources();
    const approval = w && agent && r.kind === "spawn_approval" ?
      remoteSpawnApproval(this.deps.store, this.deps.clock.now(), w, r, agent, source => this.readable(source)) : null;
    const valid = () => this.mayReadRequest(r) && hash(this.dot(r.dotId!)) === hash(owner) &&
      hash(this.deps.store.get("requests", r.id)) === hash(r) && resources() === before && guard() &&
      (!approval || !!w && !!agent && hash(remoteSpawnApproval(this.deps.store, this.deps.clock.now(), w, r, agent, source => this.readable(source))) === hash(approval));
    if (!valid()) return this.say(ctx, expired);
    ctx = { ...ctx, reference: requestReference(r) };
    // Keep the system lookup code distinct from an untrusted standalone OTP.
    if (this.requestIds.size >= 150) this.requestIds.delete(this.requestIds.values().next().value!);
    this.requestIds.add(r.id);
    if (reply && (r.kind === "dot_question" || r.kind === "agent_question")) {
      if (sensitiveAnswer(reply) || reply.length > 4000) return this.say(ctx, "请移除敏感信息，答复最多 4000 字");
      return this.say(ctx, "核对原待办答复 " + code(r.id), [r.title, r.body, "本次答复 · " + reply,
        "仅答复当前原请求，不批准其他动作。请核对后明确提交。"], [{ label: "提交本次答复",
        run: c => this.execute(c, { type: "request.respond", payload: { requestId: r.id, by: "user", optionId: null, text: reply } }, valid) }], valid);
    }
    const lines = [r.kind, "待办编号 · " + code(r.id), r.title, "负责人 · " + owner!.name];
    if (w) lines.push("任务 · " + code(w.id) + (w.managed ? " · 版本 " + w.managed.revision : ""));
    const handoff = () => lines.push("主控 → 收件箱 → 等你处理；在「按待办编号定位」输入 " + code(r.id) + "，核对负责人和原始动作后再决定。",
      "请求编号 · " + r.id, "后续查此请求 /inbox " + code(r.id) +
      (w?.managed ? "；任务进度另查 /status " + code(w.id) : ""));
    const actions: Action[] = [];
    const respond = (optionId: string | null, text: string | null): CommandBody =>
      ({ type: "request.respond", payload: { requestId: r.id, by: "user", optionId, text } });
    if (r.kind === "spawn_approval" && agent && agent.dotId === r.dotId && agent.spawnApprovalRequestId === r.id && agent.status === "queued") {
      if (approval) {
        lines.push(approval.summary);
        if (lines.every(s => !noSecrets.test(s) && this.deps.redact(s) === s)) {
          actions.push({ label: (approval.needsVerification ? "验证派出 " : "允许派出 ") + code(agent.id),
            run: c => approval.needsVerification ? this.challenge(c, lines.join(" · "), respond("approve", null), valid) :
              this.execute(c, respond("approve", null), valid) });
        }
      }
      if (!actions.length) {
        lines.push("无法在此完整核验本次派发，请回主控核对后决定；当前未批准或派出。");
        handoff();
      }
      actions.push({ label: "拒绝派出 " + code(agent.id), run: c => this.execute(c, respond("reject", null), valid) });
    } else if (r.kind === "dot_question" || r.kind === "agent_question") {
      lines.push(r.body, "在 /do 引用后加空格和答案，请勿发送口令或验证码。");
      if (r.kind === "agent_question") lines.push("多个问题请分行回答，每行依次以 q0、q1 等编号开头。");
      actions.push({ label: "回答 " + code(r.id), answer: true,
        run: (c, text) => this.execute(c, respond(null, text), valid) });
      if (r.kind === "dot_question" && r.options.length) {
        const options = r.options.filter(o => o.label && !noSecrets.test(o.label) && this.deps.redact(o.label) === o.label);
        if (options.length) actions.push({ label: "从选项回答", run: c => this.list(c, "选择答案", options.map(o => ({
          label: o.label, run: next => this.say(next, "确认回答 " + code(r.id), [r.body, "答案 · " + o.label],
            [{ label: "提交本次回答", run: confirm => this.execute(confirm, respond(o.id, null), valid) }], valid),
        })), 0, valid) });
      }
    } else {
      lines.push("此类型需在主控查看原始动作并处理；当前未代为提交决定。");
      handoff();
    }
    this.say(ctx, "待办 " + code(r.id), lines, actions, valid);
  }
  // The Telegram command scope covers the entire private chat. Topic-specific
  // help can narrow it further. Inbound actions always perform their own checks.
  menu(thread?: string) {
    if (!this.current() || !this.binding.account) return {};
    const candidates = this.deps.store.find("workOrders", { dotId: this.binding.allow, "managed.revision": { gte: 1 } });
    const view = listView(this.deps.store, candidates);
    const dots = this.binding.allow.map(id => this.dot(id, view)).filter((d): d is Dot => !!d);
    const available = dots.filter(readyDot);
    // 平台菜单各话题共用，取已选话题和新会话默认值的交集。/help 只核对当前话题。
    const selected = thread === undefined ? [...new Set([this.binding.defaultDot, ...this.chosen.values()])] :
      [this.chosen.get(thread) ?? this.binding.defaultDot];
    const chief = selected.every(id => available.some(d => d.id === id && d.role === "chief" &&
      d.status === "idle" && d.brain.kind === "api" && d.model));
    const specialist = available.some(d => d.role === "specialist");
    const orders = candidates.filter(w => !w.managed?.supersededBy && this.listSession(w, view));
    const orderIds = new Set(orders.map(w => w.id));
    const menu = { view, withinBudget: listBudget(this.deps.store) };
    const active = orders.filter(w => !WORK_ORDER_TERMINAL.includes(w.status));
    const ready = active.filter(w => {
      const m = w.managed!;
      return !m.paused && !m.blockedBy && dependenciesReady(view, m) &&
        available.some(d => d.id === w.dotId);
    });
    const askable = (w: WorkOrder) => {
      const d = this.dot(w.dotId, view);
      return d?.brain.kind === "api" && !!d.model;
    };
    const allowed: Record<keyof typeof BOT_MENU, boolean> = {
      help: true, settings: true, verification: !!this.pending() && (!this.verification || thread === undefined || this.verification.ctx.e.thread === thread),
      dots: !!dots.length, use: !!dots.length, default: !!dots.length,
      new: specialist && selected.every(id => available.some(d => d.id === id)) &&
        available.some(d => d.id === this.binding.defaultDot),
      chat: !!this.deps.chat && selected.every(id => available.some(d =>
        d.id === id && d.brain.kind === "api" && d.model)),
      plan: !!this.deps.plan && chief && specialist, activity: !!dots.length, tasks: !!dots.length, status: !!dots.length,
      evidence: !!orders.length, open: !!orders.length, goal: orders.some(w => w.managed!.members?.every(id => orderIds.has(id))),
      ask: ready.some(askable), reply: orders.some(askable),
      pause: active.some(w => !w.managed!.paused),
      resume: active.some(w => w.managed!.paused && !w.managed!.blockedBy && !this.execution(w).uncertain),
      cancel: active.some(w => remoteCancellation(view, w, o => orderIds.has(o.id))),
      structure: active.some(canRemoteAmend), revise: active.some(w => this.canRevise(w)), inbox: this.deps.store.find("requests", { status: "pending" }).some(r => this.mayReadRequest(r)),
      review: ready.some(w => this.canReview(w, view)),
      step: ready.some(w => w.plan.length && this.stepAttempt(w)),
      accept: ready.some(w => !w.managed!.accepted && !w.managed!.agentId && w.managed!.criteria.every(c => c.status === "pending")),
      dispatch: ready.some(w => this.dispatchOptions(w, undefined, menu)),
    };
    return { ...Object.fromEntries(Object.entries(BOT_MENU).filter(([k]) => allowed[k as keyof typeof BOT_MENU])),
      ...(dots.length ? { activity: "按权查看活动与原事项待办" } : {}),
      ...(chief ? { pending: "查看已主动保存的分批待办", continue: "按待办编号接续原目标" } : {}),
      ...(active.some(canRemoteAmend) ? { amend: "仅修改要求，保留全部验收规则与步骤" } : {}) };
  }
  private naturalPreview(ctx: Context, w: WorkOrder, operation: NaturalOperation): void | Promise<void> {
    if (operation.whole && ["pause", "resume", "cancel"].includes(operation.action))
      return this.goal(ctx, w, operation.action as RemoteGoalAction);
    if (operation.action === "status" || operation.action === "evidence")
      return this.status(ctx, w, "任务", operation.action === "evidence");
    if (operation.action === "pause") return w.managed!.paused || WORK_ORDER_TERMINAL.includes(w.status) ? this.status(ctx, w) : this.control(ctx, w, "pause", "");
    if (operation.action === "cancel") return this.control(ctx, w, "cancel", "");
    if (operation.action === "resume") {
      if (!w.managed!.paused || WORK_ORDER_TERMINAL.includes(w.status)) return this.status(ctx, w);
      const valid = this.guard(w);
      return this.say(ctx, "确认恢复 " + code(w.id), [w.title, "第 " + w.managed!.revision + " 版", this.execution(w).location,
        "恢复时重新核对权限、前置、执行收尾和费用，不自动重派，也不沿用旧执行批准。"], [{
        label: "确认恢复本项", run: c => this.control(c, w, "resume", ""),
      }], valid, w);
    }
    // A correction first opens a version-bound preview. Keep all existing
    // criteria/rules/steps; the existing amend path owns pause and save.
    if (operation.reason === "assignment" || operation.reason === "addition") return this.suggestRevision(ctx, w);
    const valid = this.guard(w);
    return this.say(ctx, "已识别为修改现有任务", [w.title, "第 " + w.managed!.revision + " 版", this.execution(w).location,
      "本次输入 · " + operation.text, "原要求 · " + w.description,
      "先暂停原单，再核对完整新要求。保留全部步骤、依赖、验收项、指定检查和适用条件，保存后仍暂停。",
      "/structure " + code(w.id) + " 可分步修改；/amend " + code(w.id) + " 完整新要求可保留规则修订。"], [{
      label: "暂停并预览要求修订", run: c => this.amend(c, w, operation.text),
    }], valid, w);
  }
  private naturalTask(ctx: Context, operation: NaturalOperation, quoted?: { target: string | null; revision: number }) {
    const sessions = new Map<string, string>();
    const readable = (orders: WorkOrder[]) => {
      const view = listView(this.deps.store, orders);
      return orders.filter(w => {
        const session = !w.managed!.supersededBy && this.listSession(w, view);
        if (!session) return false;
        sessions.set(w.id, session); return true;
      });
    };
    const address = quoted?.target || operation.address;
    const narrowed = address ? readable(targetedOrders(this.deps.store, this.binding.allow, address, !quoted)) : [];
    const authorized = narrowed.length ? narrowed : readable(this.deps.store.find("workOrders",
      { dotId: this.binding.allow, "managed.revision": { gte: 1 } }, { orderBy: "updatedAt", desc: true }));
    if (quoted) {
      const w = authorized.find(w => w.id === quoted.target && w.managed!.revision === quoted.revision);
      if (!w || operation.address && !naturalExact({ id: w.id, title: w.title, code: code(w.id) }, operation.address))
        return this.say(ctx, "引用或版本不一致，请重新查询并选择任务，未执行操作");
      return this.naturalPreview(ctx, w, operation);
    }
    const matches = naturalCandidates(authorized.map(w => ({ id: w.id, title: w.title, code: code(w.id), order: w })), operation.address).map(item => item.order);
    if (matches.length === 1 && (!operation.address || naturalExact({ id: matches[0]!.id, title: matches[0]!.title, code: code(matches[0]!.id) }, operation.address))) return this.naturalPreview(ctx, matches[0]!, operation);
    const candidates = matches.length ? matches : authorized;
    const entries = candidates.map(w => this.listEntry(w, sessions.get(w.id)!));
    const valid = () => this.listValid(entries);
    const title = operation.action === "change" ? "选择要修改的任务，尚未暂停或修订" :
      operation.action === "status" || operation.action === "evidence" ? "选择要查询的任务，未新建任务" : "选择本次要" + ({ pause: "暂停", resume: "恢复", cancel: "取消" })[operation.action] + "的任务，未执行操作";
    return this.list(ctx, title + (matches.length ? "，不会选择最近一项" : "；未精确匹配，请明确选择获准对象"), entries.map(({ id, action }) => ({
      label: action.label, run: (c: Context) => {
        const w = this.deps.store.get("workOrders", id);
        if (!valid() || !w) return this.say(c, expired);
        return this.naturalPreview(c, w, operation);
      },
    })), 0, valid);
  }
  async run(e: BotEvent, key: string) {
    if (!this.current() || !this.binding.account || e.account !== this.binding.account) return;
    this.audiences.add(this.audience(e.thread));
    const ctx = { e, key };
    if (!this.chosen.has(e.thread)) this.chosen.set(e.thread, this.binding.defaultDot);
    // /tasks 只要求至少一个仍可读取的 Dot。不要为打开列表预演其余菜单的派发、恢复和验收。
    if (e.kind === "menu" && !(e.command === "tasks" ? this.binding.allow.some(id => this.dot(id)) :
      Object.hasOwn(this.menu(e.thread), e.command)))
      return this.say(ctx, "本话题当前不可用，请发送 /help");
    const text = e.kind === "callback" ? "/do " + e.ref : e.kind === "menu" ? "/" + e.command : e.text.trim();
    if (this.deps.redact(text) !== text || noSecrets.test(text)) return this.say(ctx, "请勿在聊天中发送密钥或口令");
    if (/odchat-[a-f0-9-]{30,}/i.test(text) && !/^\/chat\s+take\s+odchat-[a-f0-9-]{36}$/i.test(text))
      return this.say(ctx, "交接码只能用于接收临时问答");
    const match = /^\/(\w+)(?:\s+([\s\S]*))?$/.exec(text);
    const cmd = match?.[1] ?? "";
    const arg = match?.[2]?.trim() ?? "";
    let [id = "", ...args] = arg.split(/\s+/);
    if (cmd === "do") {
      const a = this.choices.get(id);
      if (!a) return this.staleAction(ctx);
      if (a.thread !== e.thread ||
          (e.replyTo && !a.ids.includes(e.replyTo)) || (e.kind === "callback" && (!e.replyTo || !a.buttons)) ||
          (args.length && (!a.answer || e.kind !== "message"))) return this.say(ctx, expired);
      if (a.used || a.expires <= Date.now() || !a.valid()) return this.staleAction(ctx, a.reference);
      if (a.answer && !args.length) return this.say(ctx, "请在原卡的 /do 引用后填写答案，原引用仍有效");
      const answer = arg.slice(id.length).trim();
      if (a.answer && sensitiveAnswer(answer)) return this.say(ctx, "请勿在聊天中发送密钥、口令或验证码");
      a.used = true;
      return a.run({ ...ctx, reference: a.reference }, answer);
    }
    if (cmd === "start" || cmd === "help") return this.say(ctx, "本人私聊", [
      ...Object.entries(this.menu(e.thread)).map(([k, v]) => "/" + k + " · " + v),
      "主控对话中的新计划卡仍须在主控核对批准；本端 /new 沿用原受管任务与逐项审批。",
      "请勿发送密钥或口令。"]);
    if (cmd === "settings") return arg ? this.say(ctx, "请单独发送 /settings，不能在聊天中写入配置") : this.settings(ctx);
    if (cmd === "verification") return this.verificationStatus(ctx);
    if (["use", "default", "dots"].includes(cmd)) return this.choose(ctx, cmd, arg);
    if (cmd === "chat") return this.chat(ctx, arg);
    if (cmd === "plan") return this.plan(ctx, arg);
    if (cmd === "pending" || cmd === "continue") return this.continuePlan(ctx, cmd === "continue" ? arg : "");
    if (cmd === "activity" || !cmd && !e.replyTo && activityQuery(text)) return this.activity(ctx, arg);
    if (cmd === "inbox") {
      if (arg) return this.requestStatus(ctx, arg);
      return this.pendingRequests(ctx);
    }
    const quoted = this.cardReference(e);
    if (e.replyTo && (!quoted || !quoted.target)) return this.say(ctx, "无法确认引用，请用 /tasks 选择任务");
    const requestId = referencedRequest(quoted);
    if (requestId) {
      const request = this.deps.store.get("requests", requestId);
      if (!request || !this.mayReadRequest(request, true)) return this.say(ctx, "无法确认当前可见引用，请重新 /inbox 选择待办");
      if (request.status !== "pending" || requestReference(request).revision !== quoted!.revision)
        return this.requestStatus(ctx, requestId, true, "原卡已变化 · 当前待办");
      const answer = !cmd && !decisionHint(text) && !/[?？]|为什么|怎么|如何|解释|介绍|什么|进度|状态|查看/u.test(text) ? text : undefined;
      return this.request(ctx, request, answer);
    }
    if (!cmd && !quoted && decisionHint(text)) return this.pendingRequests(ctx, "请选择要核对的待办，普通同意尚未提交决定");
    if (cmd === "new") {
      if (!arg) this.chosen.set(e.thread, this.binding.defaultDot);
      return this.begin(ctx, arg);
    }
    if (text.startsWith("/") && !["tasks", "status", "evidence", "open", "pause", "resume", "cancel", "revise", "amend", "structure", "dispatch", "ask", "reply", "review", "step", "goal", "accept"].includes(cmd)) {
      const options = Object.keys(this.menu(e.thread)).filter(k => k.startsWith(cmd));
      return this.say(ctx, "未执行，请选择完整命令", options.length ? options.map(k => "/" + k) : ["/help"]);
    }
    const route = !cmd ? conversationIntent(text, { source: "owner", reference: quoted ? "explicit" : "none" }) : null;
    if (route && !quoted && preferIntentModel(text, route, "independent")) return this.chat(ctx, text, true);
    if (route?.kind === "clarify" && route.explanation) return this.say(ctx, "未执行暂停，请核对影响范围", [route.explanation]);
    if (route?.kind === "clarify" && route.reason === "target") return this.say(ctx, "未执行，请明确本次查询或操作对象", [
      "回复当前有效任务卡，或用 /tasks 选择对应事项。不会因为只有一张历史任务就自动关联，也没有执行或调用模型。",
    ]);
    if (route?.kind === "config" && route.intent === "help") return this.say(ctx, "配置说明", [
      "轻量助手：主控 → 设置 → Dot 与智能体 → 外部智能体 → 轻量助手 → 更多设置。核对供应商、模型和启用条件。",
      "其他配置可在主控设置搜索中定位。本端可以解释和定位，实际变更须在主控逐次独立批准。",
    ]);
    if (route?.kind === "answer" && declinedConfigEdit(text))
      return this.say(ctx, "请在主控的本版任务会话核对配置", ["没有修改配置或发送给模型。已有待批方案需在原预览中另行拒绝。"]);
    if (route?.kind === "answer" && !quoted) return this.chat(ctx, text, true);
    const configHint = route?.kind !== "control" && !cmd && configTargetClarification(text);
    if (configHint) return this.say(ctx, "请在主控的本版任务会话核对配置", [configHint]);
    if (!cmd && route?.kind !== "control" && (route?.kind === "config" || requestedConfigChange(text) || configFollowUp(text) || declinedConfigEdit(text)))
      return this.say(ctx, "请在主控的本版任务会话核对配置", ["这里只能指引，不会修改配置、代为批准或调用模型。"]);
    const operation = route?.kind === "control" || route?.kind === "fact" ? route.operation : null;
    if (quoted && route?.kind === "fact")
      return this.naturalTask(ctx, route.operation, quoted);
    // Existing emergency and quoted-revision flows keep their stricter
    // mixed-clause handling, eligible-order filter and version-bound receipts.
    if (operation && operation.action !== "status" && operation.action !== "evidence" &&
        !(operation.action === "pause" && (operation.whole || !operation.address && privateStop(text, !!quoted) === "pause")) &&
        !(quoted && operation.action === "change" && !operation.address))
      return this.naturalTask(ctx, operation, quoted || undefined);
    // A natural-language stop is control, never a new goal or an implicit
    // description revision. Resolve only an explicit ID, verified card or a
    // single eligible task; multiple candidates require a deliberate choice.
    const stopId = !cmd && /^(?:([A-Fa-f0-9]{8}|(?:wo[:_]|workOrder_)[\w:-]+)\s+([\s\S]+)|([\s\S]+?)\s+([A-Fa-f0-9]{8}|(?:wo[:_]|workOrder_)[\w:-]+))[。！! ]*$/.exec(text);
    const stopText = stopId ? stopId[2] ?? stopId[3]! : text;
    const wholeIntent = !cmd && managedStopIntent(stopText);
    const wholePause = !!wholeIntent && wholeIntent.kind === "pause" && wholeIntent.whole;
    const wholePreviewOnly = wholePause && /[，,。！!；;\n]/u.test(stopText.trim().replace(/[。！!]+$/u, ""));
    const stop = wholePause ? "none" : cmd ? "none" : privateStop(stopText, !!quoted);
    if (wholePause && stopId) id = stopId[1] ?? stopId[4]!;
    if (stop === "clarify") return this.say(ctx, "未执行，请明确操作对象", [
      "使用 /tasks 选择单项，再发 /pause 任务编号。整目标使用 /goal 任务编号 pause 核对全部影响。未暂停或修订任务。",
    ]);
    const pause = stop === "pause";
    if (pause && stopId) id = stopId[1] ?? stopId[4]!;
    const lookup = !cmd && !quoted ? naturalLookup(text) : null;
    const natural = !cmd ? naturalIntent(text, quoted ? "existing" : "new") : null;
    const change = !cmd && !quoted && natural?.kind === "change";
    if (!cmd && !quoted && !pause && !wholePause && !lookup && !change) {
      if (configBatch(text) !== null) return this.say(ctx, "请在主控的本版任务会话核对分项配置提议", ["未修改配置、暂停任务或调用模型。"]);
      if (route?.kind === "proposal") return this.begin(ctx, text);
      // Free questions use the same explicit billing gate as /chat. Never
      // interpret natural text as a window management command.
      if (route?.kind === "answer" &&
          !/\bodchat-/i.test(text)) return this.chat(ctx, text, true);
      return this.say(ctx, natural?.kind === "clarify" ? "未执行，请明确本次要求" : "收到普通消息，未执行操作", [
        "查询已有任务请用 /tasks 或回复任务卡；自由提问请用 /chat 问题。明确交办可直接描述，或用 /new 填写需求。",
      ]);
    }
    // Filter authorized Dot candidates in SQL; keep the original readable check,
    // global ordering and all-candidate guards for cross-page invalidation.
    const sessions = new Map<string, string>();
    const initial = this.listSnapshot();
    if (cmd === "tasks" && initial && this.windowTasks(ctx, arg, initial)) return;
    if ((lookup || change) && initial && this.windowTasks(ctx, lookup?.search ?? "", initial, change ? "change" : lookup!.kind)) return;
    const orders = (() => {
      // An exact identifier may also collide with a short code. Check every
      // matching candidate; keep the original list on ambiguity or no match.
      const address = cmd !== "tasks" && (id || (quoted && quoted.target));
      if (address) {
        const narrowed = targetedOrders(this.deps.store, this.binding.allow, address, !!id);
        const direct = narrowed.filter(w => this.listSession(w));
        if (direct.length === 1) return direct;
      }
      const candidates = this.deps.store.find("workOrders", { dotId: this.binding.allow, "managed.revision": { gte: 1 } }, { orderBy: "updatedAt", desc: true });
      const view = listView(this.deps.store, candidates);
      return candidates.filter(w => {
        const session = this.listSession(w, view);
        if (!session) return false;
        sessions.set(w.id, session);
        return true;
      });
    })();
    if (lookup || change) {
      const candidates = orders.filter(w => !w.managed!.supersededBy && (!lookup?.search || w.title.includes(lookup.search) || code(w.id).includes(lookup.search.toUpperCase())));
      if (candidates.length === 1) return change ? this.suggestRevision(ctx, candidates[0]!) : this.status(ctx, candidates[0]!, "任务", lookup?.kind === "evidence");
      const entries = candidates.map(w => this.listEntry(w, sessions.get(w.id)!));
      return this.listTasks(ctx, entries, initial, change ? "选择要修改的任务，随后使用 /structure；未新建或修改" : "选择要查询的任务，未新建任务");
    }
    if (wholePause && !id && !quoted) {
      const goals = [...new Map(orders.filter(w => this.goalPreview(w)).map(w => [w.managed!.goalId, w])).values()];
      return this.list(ctx, "未执行，选择要暂停的整个目标，随后核对全部影响", goals.map(w => ({
        label: code(w.id) + " · " + w.managed!.goalTitle, run: c => this.goal(c, w, "pause"),
      })), 0, this.current);
    }
    if (pause && !id && !quoted) {
      const eligible = orders.filter(w => !w.managed!.supersededBy && !w.managed!.paused && !WORK_ORDER_TERMINAL.includes(w.status));
      if (eligible.length === 1) return this.control(ctx, eligible[0]!, "pause", "");
      const entries = eligible.map(w => this.listEntry(w, sessions.get(w.id)!, true));
      return this.listTasks(ctx, entries, initial, "选择要暂停的任务，不会自动选择最近一项");
    }
    const matches = cmd === "tasks" ? [] : orders.filter(w => id ? w.id === id || code(w.id) === id.toUpperCase() : quoted && w.id === quoted.target);
    if (matches.length !== 1) {
      const visible = orders.filter(w => !w.managed?.supersededBy &&
        (cmd !== "tasks" || !arg || w.title.includes(arg) || code(w.id).includes(arg.toUpperCase())));
      const entries = visible.map(w => this.listEntry(w, sessions.get(w.id)!));
      return this.listTasks(ctx, entries, initial);
    }
    const w = matches[0]!;
    if (quoted && (quoted.target !== w.id || quoted.revision !== w.managed!.revision))
      return this.say(ctx, "引用或版本不一致，请重新查询 /status " + code(w.id));
    if (wholePause) return wholePreviewOnly ? this.goal(ctx, w, undefined,
      "未执行：这条消息包含其他要求，请先核对完整目标，再用明确动作卡确认。") : this.goal(ctx, w, "pause");
    if (pause) {
      if (w.managed!.paused || WORK_ORDER_TERMINAL.includes(w.status)) return this.status(ctx, w);
      return this.control(ctx, w, "pause", "");
    }
    if (cmd === "open") return this.say(ctx, "定位任务 " + code(w.id), [w.title, "版本 " + w.managed!.revision + " · " + orderSource(this.deps.db, w.id), this.execution(w).location, "主控 → 任务单 · " + w.id,
      "已配对的私网浏览器可搜索短号 " + code(w.id) + "，核对名称和执行机后再操作。"], [], this.guard(w), w);
    const query = !cmd && quoted && quotedQuery(text);
    if (query) return this.status(ctx, w, "任务", query === "evidence");
    if (!cmd && quoted) {
      if (configBatch(text) !== null) return this.say(ctx, "请在主控的本版任务会话核对分项配置提议", ["未修改配置、暂停任务或调用模型。"]);
      if (route?.kind === "answer" && explanationQuestion(text) &&
          !w.managed!.paused && !WORK_ORDER_TERMINAL.includes(w.status)) return this.ask(ctx, w, text);
      if (route?.kind === "answer" && explanationQuestion(text))
        return this.status(ctx, w, "已记录的检查依据（未恢复或重派）", true);
      if (route?.kind === "answer") {
        if (route.restrictions?.length && !/[?？]/u.test(text))
          return this.say(ctx, "未执行变更", ["本条没有修改任务或调用模型。已有批准仍需单独核对。"]);
        return this.chat(ctx, text, true);
      }
      if (natural?.kind !== "change") return this.status(ctx, w);
      if (operation?.action === "change" && natural.reason === "revision" && !w.managed!.paused)
        return this.naturalPreview(ctx, w, operation);
      if (natural.reason !== "revision" || w.plan.length || !this.canRevise(w)) return this.suggestRevision(ctx, w);
    }
    if (cmd === "dispatch") return this.dispatch(ctx, w, args);
    if (cmd === "goal") {
      if (args.length > 1 || args.length && !["pause", "resume", "cancel"].includes(args[0]!))
        return this.say(ctx, "请使用 /goal 任务编号，或在编号后填写 pause、resume、cancel");
      return this.goal(ctx, w, args[0] as RemoteGoalAction | undefined);
    }
    if (cmd === "amend") return this.amend(ctx, w, args.join(" "));
    if (cmd === "structure") return args.length ? this.say(ctx, "请只发送 /structure 任务编号，随后按模板填写") : this.structure(ctx, w);
    if (cmd === "review") return this.review(ctx, w, args);
    if (cmd === "step") return this.step(ctx, w, args);
    if (cmd === "ask" && !args.length) return this.say(ctx, "请在编号后输入问题");
    if (cmd === "ask" || cmd === "reply") return this.ask(ctx, w, cmd === "ask" ? args.join(" ") : "");
    if (cmd === "status" || cmd === "evidence") return this.status(ctx, w, "任务", cmd === "evidence");
    if (cmd && cmd !== "revise" && args.length) return this.say(ctx, "参数不明确，请使用 /help");
    return this.control(ctx, w, pause ? "pause" : cmd || "revise", cmd ? args.join(" ") : text);
  }
}
