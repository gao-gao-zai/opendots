// SPDX-License-Identifier: GPL-3.0-or-later
import { dialogues } from "../managed-context/private-dialogue.ts";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { BotPlatform, type BotChange, type BotEvent, type BotView } from "@opendots/contracts";
import type { Clock, ReadStore } from "../types.ts";
import type { Db } from "../db/database.ts";
import type { VaultManager } from "../secrets/manager.ts";
import type { CommandBus } from "../bus/command-bus.ts";
import { HttpError } from "../http/errors.ts";
import { invalidateBotContinuations } from "../managed-context/remote-continuation.ts";
import { Conversation } from "./conversation.ts";
import { qq } from "./qq.ts";
import { telegram } from "./telegram.ts";
import type { Endpoint, Transport } from "./transport.ts";
import { StatusOutbox, statusAnchor, statusEvent, type StatusReference } from "./outbox.ts";

export interface BotDeps {
  db: Db;
  store: ReadStore;
  clock: Clock;
  vault: VaultManager;
  bus: CommandBus;
  redact: (s: string) => string;
  open: () => boolean;
  chat?: import("../http/goal-preview.ts").PrivateChat;
  plan?: (prompt: string, key: string, signal: AbortSignal, authorized: () => boolean, allowed: (id: string) => boolean)
    => Promise<import("../http/goal-preview.ts").Proposal>;
}
export interface Binding extends Endpoint {
  enabled: boolean;
  secretName: string;
  allow: string[];
  defaultDot: string;
  detailed?: boolean;
  account: string | null;
  epoch: string;
  since: number;
}
function blank(platform: BotPlatform): Binding {
  return { platform, botId: "", enabled: false, secretName: "", allow: [], defaultDot: "",
    features: { markdown: false, buttons: platform === "telegram", stream: false, template: "" },
    account: null, epoch: randomUUID(), since: Date.now() };
}
function conflict(message: string): never { throw new HttpError("conflict", message); }
const random = () => randomBytes(16).toString("hex");
const hash = (fields: string[]) => createHash("sha256").update(JSON.stringify(fields)).digest("hex");
export function createMessaging(deps: BotDeps) {
  const { db } = deps;
  const bots = new Map<BotPlatform, Bot>();
  return {
    dispatchVerifications() {
      return [...bots.values()].flatMap(bot => bot.dispatchVerification() ?? []);
    },
    isBotAudienceCurrent(dotId: string, audience: string) {
      for (const bot of bots.values()) if (bot.isAudienceCurrent(dotId, audience)) return true;
      return false;
    },
    start() {
      // 本地配对数据和收发回执不进公共事件流，投影重建不回放外发动作。
      db.exec(`CREATE TABLE IF NOT EXISTS private_bots(platform TEXT PRIMARY KEY, config TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS bot_receipts(
          key TEXT PRIMARY KEY, epoch TEXT NOT NULL, thread TEXT NOT NULL, at INTEGER NOT NULL, state TEXT NOT NULL,
          message TEXT, ref TEXT, target TEXT, revision INTEGER
        );
        CREATE INDEX IF NOT EXISTS bot_card ON bot_receipts(epoch,message);
        CREATE INDEX IF NOT EXISTS bot_expiry ON bot_receipts(at);`);
      const outbox = new StatusOutbox(db);
      for (const platform of BotPlatform.options) {
        const row = db.get<{ config: string }>("SELECT config FROM private_bots WHERE platform=?", platform);
        const cfg: Binding = row ? JSON.parse(row.config) : blank(platform);
        const bot = new Bot(deps, cfg, outbox);
        bots.set(platform, bot);
        if (cfg.enabled) bot.connect();
      }
    },
    stop() {
      for (const bot of bots.values()) bot.stop();
      bots.clear();
    },
    invalidateContent() {
      dialogues(db).invalidate();
      db.run("DELETE FROM remote_continuations");
      for (const bot of bots.values()) bot.invalidateContent();
    },
    get(platform: BotPlatform) {
      return bots.get(platform) ?? conflict("服务尚未就绪");
    },
  };
}
export type Messaging = ReturnType<typeof createMessaging>;

class Bot {
  private deps: BotDeps;
  private cfg: Binding;
  private controller = new AbortController();
  private content?: AbortController;
  private transport?: Transport;
  private connected = false;
  private status = "未启用";
  private candidate: BotView["candidate"] = null;
  private invite?: { token: string; expires: number };
  private conversation?: Conversation;
  private changing = false;
  private configVersion = randomUUID();
  private delivery?: BotView["delivery"];
  private outbox: StatusOutbox;

  constructor(deps: BotDeps, cfg: Binding, outbox: StatusOutbox) {
    this.deps = deps;
    this.cfg = cfg;
    this.outbox = outbox;
  }
  dispatchVerification() { return this.conversation?.dispatchVerification(); }
  isAudienceCurrent(dotId: string, audience: string) {
    return this.conversation?.isAudienceCurrent(dotId, audience) === true;
  }
  view(): BotView {
    const { platform, enabled, botId, secretName, account, allow, defaultDot, features } = this.cfg;
    return {
      platform, configVersion: this.configVersion, enabled, botId, configured: !!secretName, allow, defaultDot, features, account,
      connected: this.connected, status: this.status, delivery: this.delivery,
      deliveryEvidence: this.delivery ? { platform: this.delivery === "sent" ? "accepted" : this.delivery,
        visibility: "unknown" } : undefined,
      candidate: this.candidate && this.candidate.expires > Date.now() ? this.candidate : null,
      verification: this.conversation?.pending(),
      dots: this.deps.store.find("dots", {}).filter(d => !d.archivedAt).map(({ id, name }) => ({ id, name })),
    };
  }
  private persist() {
    // 私聊中的默认 Dot/偏好同样经过此处。轮换令牌也覆盖 ABA 和保存失败后的内存变动。
    this.configVersion = randomUUID();
    this.deps.db.run("INSERT OR REPLACE INTO private_bots(platform,config) VALUES (?,?)", this.cfg.platform, JSON.stringify(this.cfg));
  }
  stop() {
    this.controller.abort();
    this.transport = undefined;
    this.content = undefined;
    this.conversation = undefined;
    this.invite = undefined;
    this.candidate = null;
    this.connected = false;
    this.delivery = undefined;
    this.status = "已停用";
  }
  private reset(next: Binding) {
    this.outbox.invalidate(this.cfg.epoch);
    invalidateBotContinuations(this.deps.db, this.cfg.platform, this.cfg.epoch);
    this.stop();
    this.cfg = { ...next, epoch: randomUUID(), since: Date.now() };
    this.persist();
    if (this.cfg.enabled) this.connect();
  }
  async change(input: BotChange, session: () => boolean): Promise<BotView> {
    const { clock, bus, vault, open } = this.deps;
    const c = this.cfg;
    if (!open() || !session()) conflict("配对会话已失效");
    if (input.action === "verify") {
      const chat = this.conversation ?? conflict("请重新发起审批");
      await chat.verify(input.challenge, input.passphrase, session);
      if (!open() || !session()) conflict("配对会话已失效");
      return this.view();
    }
    if (this.changing || vault.isBusy()) conflict("正在保存或切换密钥库，请稍后重试");
    this.changing = true;
    try {
      if (input.action === "configure") {
        // 在统一变更锁内、写凭据或撤销旧绑定之前检查。旧手工 API 不传版本仍兼容。
        if (input.expectedVersion && input.expectedVersion !== this.configVersion)
          conflict("机器人配置已变化，请刷新状态并重新预览；未应用本次配置");
        const { botId, credential, allow, defaultDot, features } = input;
        if (!allow.includes(defaultDot) || allow.some(id => {
          const dot = this.deps.store.get("dots", id);
          return !dot || dot.archivedAt;
        })) conflict("请选择可用的 Dot 和其中一个默认值");
        if (credential && !(c.platform === "telegram" ?
            credential.startsWith(botId + ":") && /^\d+:[\w-]{12,}$/.test(credential) : /^[\w-]{8,256}$/.test(credential)))
          conflict("凭据格式或机器人编号不匹配");
        if (!credential && (!c.secretName || c.botId !== botId)) conflict("请先填写对应机器人的凭据");
        const secretName = c.secretName || "od-private-bot." + c.platform + "." + random();
        if (credential) {
          // 先撤销再换密钥。中途关机、写失败也不能让旧授权沿用新令牌。
          this.reset({ ...c, account: null, enabled: false, secretName, botId });
          const out = await bus.submitGuarded({ actor: "user", issuedAt: clock.now(), commandId: "cmd:bot:" + random(),
            body: { type: "secret.put", payload: { name: secretName, ...vault.encrypt(credential) } } },
            () => open() && session() && !vault.isBusy());
          if (out.status !== "accepted" || !open() || !session()) conflict("凭据保存未完成，连接已停用");
        }
        this.reset({ ...c, botId, secretName, features, allow: [...new Set(allow)], defaultDot,
          enabled: true, account: credential ? null : c.account });
      } else if (input.action === "forget") {
        this.reset({ ...c, enabled: false, account: null });
        if (c.secretName && this.deps.store.secretNames().includes(c.secretName)) {
          const out = await bus.submitGuarded({ actor: "user", issuedAt: clock.now(), commandId: "cmd:bot:" + random(),
            body: { type: "secret.delete", payload: { name: c.secretName } } }, () => open() && session() && !vault.isBusy());
          if (out.status !== "accepted" || !open()) conflict("已停用，请重试移除凭据");
        }
        this.reset(blank(c.platform));
      } else if (input.action === "disable" || input.action === "unbind") {
        this.reset({ ...c, account: null, enabled: input.action === "unbind" && c.enabled });
      } else if (!c.enabled) conflict("请先启用机器人");
      else if (input.action === "check") this.reset(c);
      else if (input.action === "invite") {
        if (c.account || !this.connected) conflict("请先连接机器人并解除旧绑定");
        this.candidate = null;
        this.invite = { token: random(), expires: Date.now() + 180_000 };
        return { ...this.view(), invitation: "/bind " + this.invite.token };
      } else if (input.action === "confirm") {
        const candidate = this.candidate;
        if (!candidate || c.account || candidate.expires <= Date.now() || candidate.account !== input.account ||
            candidate.challenge !== input.challenge) conflict("核对信息已失效，请重新邀请");
        this.reset({ ...c, account: candidate.account });
      }
      return this.view();
    } finally {
      this.changing = false;
    }
  }

  // 保持平台连接和绑定。旧队列、在途重试及规划共用旧信号，迟到的回执不能重新注册按钮。
  invalidateContent(restore = false) {
    // Explicit content clearing invalidates even references. A normal process
    // restart alone may recover only records that never began a network call.
    if (!restore) this.outbox.invalidate(this.cfg.epoch);
    const transport = this.transport;
    if (!transport) return;
    this.content?.abort();
    this.content = new AbortController();
    const signal = AbortSignal.any([this.controller.signal, this.content.signal]);
    const { db, open } = this.deps;
    const current = () => !signal.aborted && open();
    let queue = Promise.resolve();
    const chat = this.conversation = new Conversation(this.deps, this.cfg, current, () => this.persist(), signal, this.conversation);
    const referenceFor = (event: BotEvent, key: string, target?: string, revision?: number): StatusReference | undefined => {
      if (!current() || event.account !== this.cfg.account || !target || !revision) return;
      const state = chat.progress(target);
      if (!state || state.revision !== revision) return;
      return { key, epoch: this.cfg.epoch, ...statusAnchor(event), target, revision, session: state.session,
        expires: Math.min(event.at + 300_000, Date.now() + 180_000) };
    };
    const recoverable = (r: StatusReference) => {
      if (!current() || r.epoch !== this.cfg.epoch || r.account !== this.cfg.account ||
          Date.now() >= r.expires || r.eventAt + 300_000 <= Date.now() ||
          r.eventAt > Date.now() + 30_000 || r.eventAt + 999 < this.cfg.since) return;
      return chat.recoveryStatus(r.target, r.revision, r.session);
    };
    type Progress = NonNullable<ReturnType<Conversation["progress"]>>;
    type Watch = { slot: string; question?: string; initial: Pick<Progress, "id" | "revision" | "session" | "stamp">; event: BotEvent; message: string; key: string; sequence: number; expires: number };
    const watches = new Map<string, Watch>();
    const epoch = this.cfg.epoch;
    const forget = (slot: string) => {
      watches.delete(slot);
      this.outbox.forget(epoch, slot);
    };
    const slotFor = (id: string, thread: string) => hash(["progress", thread,
      this.deps.store.get("workOrders", id)?.managed?.goalId ?? id]);
    const remember = (watch: Watch) => {
      const { slot, key, event, message, sequence, expires, initial } = watch;
      if (!watch.question && !this.outbox.observe({ epoch, key, slot, message, sequence, expires,
        ...statusAnchor(event), target: initial.id, revision: initial.revision,
        session: initial.session, stamp: initial.stamp })) return forget(slot);
      watches.set(slot, watch);
    };
    let timer: ReturnType<typeof setTimeout> | undefined;
    const changed = (watch: Watch) => {
      if (!current() || Date.now() >= watch.expires || watches.get(watch.slot) !== watch ||
          watch.event.account !== this.cfg.account) return;
      const snapshot = watch.question ? chat.replyProgress(watch.initial.id, watch.event.thread, watch.question) :
        chat.goalProgress(watch.initial.id);
      return snapshot?.session === watch.initial.session && snapshot.revision === watch.initial.revision ? snapshot : undefined;
    };
    const schedule = () => {
      if (!watches.size || timer || !current()) return;
      timer = setTimeout(() => {
        // Serialize with all ordinary responses. Coalesce changes before reading,
        // never replay a stale event or retry a notification with unknown delivery.
        queue = queue.then(async () => {
          for (const [id, watch] of watches) {
            const next = changed(watch);
            if (!next) {
              if (watches.get(id) === watch) forget(id);
              continue;
            }
            if (next.stamp === watch.initial.stamp) continue;
            const edit = transport.capabilities.edit;
            // QQ has a bounded passive reply allowance. Reserve at most one
            // additional reply, for a decision or a final state, per inbound message.
            if (!edit && !next.waiting && !next.terminal) continue;
            const visible = () => changed(watch)?.stamp === next.stamp;
            const key = hash([watch.key, "progress", String(++watch.sequence)]);
            if (!watch.question && !this.outbox.forget(epoch, id)) { watches.delete(id); continue; }
            db.run("INSERT INTO bot_receipts(key,epoch,thread,at,state,target,revision) VALUES(?,?,?,?,'unknown',?,?)",
              key, this.cfg.epoch, watch.event.thread, Date.now(), next.id, next.revision);
            // 只允许同一观察、版本和授权内的终态接替已经开始的 QQ 进度流。
            const latestFinal = () => {
              const latest = changed(watch);
              return latest?.terminal ? latest.card : undefined;
            };
            const sent = await transport.send(watch.event, next.card, signal, edit ? watch.message : undefined, visible, latestFinal);
            if (!current()) return;
            this.delivery = sent.state;
            db.run("UPDATE bot_receipts SET state=?,message=?,ref=? WHERE key=?", sent.state,
              sent.state === "sent" ? sent.id : null, sent.state === "sent" ? sent.index ?? null : null, key);
            if (watches.get(id) !== watch) continue;
            // 限流等待或获取 QQ 令牌期间，任务可能已完成。旧帧确实没发出时保留原额度，
            // 下一轮从投影读最新状态。解绑、过期、已开始的流和送达未知都不能沿用。
            if (sent.state === "expired" && sent.superseded && changed(watch)) { remember(watch); continue; }
            if (sent.state !== "sent" || next.terminal || !edit) forget(id);
            else { watch.initial = next; remember(watch); }
          }
        }).catch(() => {
          watches.clear();
          if (current()) this.delivery = "unknown";
        }).finally(() => { timer = undefined; schedule(); });
      }, 10_000);
      timer.unref();
    };
    signal.addEventListener("abort", () => { clearTimeout(timer); watches.clear(); }, { once: true });
    chat.onSend = (event, key, output) => {
      // Persist only the narrow status reference before joining the send queue.
      // The ordinary response still uses its original in-memory visibility guard.
      const ref = output.visible() ? referenceFor(event, key, output.target, output.revision) : undefined;
      const persisted = !!ref && this.outbox.enqueue(ref);
      queue = queue.then(async () => {
        if (!current() || !output.visible()) {
          if (persisted) this.outbox.expire(key);
          return;
        }
        if (persisted && !this.outbox.begin(key)) return;
        let result;
        try { result = await transport.send(event, output.card, signal, output.edit, output.visible); }
        catch (error) { if (persisted) this.outbox.settle(key, "unknown"); throw error; }
        if (persisted) this.outbox.settle(key, result.state);
        if (!current()) return;
        this.delivery = result.state;
        const mid = result.state === "sent" ? result.id : null;
        const idx = result.state === "sent" ? result.index : null;
        db.run("UPDATE bot_receipts SET state=?,message=?,ref=?,target=?,revision=? WHERE key=?",
          result.state, mid, idx ?? null, output.target ?? null, output.revision ?? null, key);
        if (result.state !== "sent") return;
        if (output.visible()) output.register([result.id, ...(result.index ? [result.index] : [])], result.buttons);
        const initial = output.follow;
        const cap = transport.capabilities;
        if (!initial || initial.terminal || !cap || !(cap.edit || cap.replyMs &&
            (event.kind === "message" || (output.question && event.kind === "callback")))) return;
        const expires = cap.replyMs ? event.at + cap.replyMs : event.at + 24 * 3600_000;
        // Never retain body text, callback references or model replies.
        const anchor = statusEvent({ key, epoch, ...statusAnchor(event), target: initial.id,
          revision: initial.revision, session: initial.session, expires });
        const slot = output.question ? hash(["question", initial.id, event.thread]) : slotFor(initial.id, event.thread);
        if (!watches.has(slot) && watches.size >= 32) forget(watches.keys().next().value!);
        remember({ slot, question: output.question, initial, event: anchor, key, message: result.id, sequence: 0,
          expires: output.question ? Math.min(expires, Date.now() + 180_000) : expires });
        schedule();
      }).catch(() => { if (current()) this.delivery = "unknown"; });
    };
    if (restore) {
      for (const r of this.outbox.observations(epoch)) {
        const cap = transport.capabilities;
        if (this.cfg.account !== r.account || !cap || r.eventAt + 999 < this.cfg.since ||
            r.eventAt > Date.now() + 30_000 || r.slot !== slotFor(r.target, r.thread) ||
            r.key !== hash([this.cfg.platform, this.cfg.botId, r.account, r.kind, r.eventId]) ||
            (!cap.edit && (!cap.replyMs || r.kind !== "message" || r.expires > r.eventAt + cap.replyMs))) {
          forget(r.slot); continue;
        }
        const watch = { slot: r.slot, event: statusEvent(r), key: r.key, message: r.message,
          sequence: r.sequence, expires: r.expires, initial: { id: r.target, revision: r.revision, session: r.session, stamp: r.stamp } };
        watches.set(r.slot, watch);
        if (!changed(watch)) forget(r.slot);
      }
      schedule();
    }
    if (restore) for (const ref of this.outbox.pending(this.cfg.epoch)) {
      queue = queue.then(async () => {
        const card = recoverable(ref);
        if (!card) { this.outbox.expire(ref.key); return; }
        // Recovery deliberately neither edits an old message nor recreates its
        // buttons, questions, commands, watches or original response body.
        if (!this.outbox.begin(ref.key)) return;
        try {
          const sent = await transport.send(statusEvent(ref), card, signal, undefined,
            () => JSON.stringify(recoverable(ref)) === JSON.stringify(card));
          this.outbox.settle(ref.key, sent.state);
          if (!current()) return;
          this.delivery = sent.state;
          db.run("UPDATE bot_receipts SET state=?,message=?,ref=?,target=?,revision=? WHERE key=?",
            sent.state, sent.state === "sent" ? sent.id : null,
            sent.state === "sent" ? sent.index ?? null : null, ref.target, ref.revision, ref.key);
        } catch { this.outbox.settle(ref.key, "unknown"); if (current()) this.delivery = "unknown"; }
      }).catch(() => { this.outbox.expire(ref.key); if (current()) this.delivery = "unknown"; });
    }
  }

  connect() {
    const c = this.cfg;
    const { vault, db, open } = this.deps;
    if (!c.enabled || !open() || !/^od-private-bot\.(telegram|qq)\.[a-f0-9]{32}$/.test(c.secretName)) return;
    const token = vault.values().find(v => v.name === c.secretName)?.value;
    if (!token) { this.status = "凭据不可用，请重新录入"; return; }
    this.controller = new AbortController();
    const signal = this.controller.signal;
    const current = () => !signal.aborted && open() && this.cfg === c;
    const transport: Transport = c.platform === "telegram" ? telegram(c, token, c.account) : qq(c, token);
    this.status = "正在连接";
    this.transport = transport;
    this.invalidateContent(true);
    let ordered = Promise.resolve();
    const fresh = (event: BotEvent) => event.eventId.trim().length > 0 && Number.isFinite(event.at) &&
      Date.now() - event.at <= 300_000 && event.at <= Date.now() + 30_000 && event.at + 999 >= c.since;
    const accept = async (event: BotEvent) => {
      if (!current() || !fresh(event)) return;
      if (!c.account) {
        if (event.kind !== "message" || event.replyTo || event.thread || !this.invite ||
            this.invite.expires <= Date.now() || event.text !== "/bind " + this.invite.token) return;
        this.invite = undefined;
        const challenge = random().slice(0, 10);
        this.candidate = { account: event.account, challenge, expires: Date.now() + 180_000 };
        await transport.send(event, { title: "请在主控核对", lines: [event.account, challenge, "核对一致后在主控确认，请勿向聊天发送口令。"], buttons: [] }, signal);
        return;
      }
      if (c.account !== event.account) return;
      const key = hash([c.platform, c.botId, c.account, event.kind, event.eventId]);
      db.run("DELETE FROM bot_receipts WHERE at < ?", Date.now() - 30 * 86400_000);
      if (!db.run("INSERT OR IGNORE INTO bot_receipts(key,epoch,thread,at,state) VALUES(?,?,?,?,'unknown')", key, c.epoch, event.thread, Date.now()).changes) return;
      if (event.kind !== "message") void transport.ack(event, signal).catch(() => {});
      // Receipt and ACK are immediate. Preserve update order for commands, and
      // never carry queued input across a purge, disconnect or account change.
      const target = this.conversation;
      const next = ordered.then(async () => {
        if (current() && fresh(event) && target && this.conversation === target) await target.run(event, key);
      });
      ordered = next.catch(() => {});
      await next;
    };
    void transport.listen({ signal, accept, menu: () => this.conversation?.menu() ?? {},
      ready: (connected, status) => { if (current()) { this.connected = connected; this.status = status; } },
    }).catch(() => {
      if (current()) { this.connected = false; this.status = "连接失败，检查网络和凭据后重试"; }
    });
  }
}
