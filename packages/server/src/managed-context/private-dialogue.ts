// SPDX-License-Identifier: GPL-3.0-or-later
import { randomUUID } from "node:crypto";
import type { Db } from "../db/database.ts";
import { HttpError } from "../http/errors.ts";
import { sensitiveAnswer } from "../messaging/render.ts";

export type Pair = Readonly<{ question: string; answer: string }>;
export type ChatAccess = { audience: string; dotId: string; owner?: string; grant?: string; expires?: number;
  live: () => boolean; redact: (s: string) => string };
type Thread = { version: string; started: number; ends: number; pairs: readonly Pair[]; busy?: string };
type Page = { access: ChatAccess; thread: Thread;
  offer?: { code: string; ends: number; link: boolean; previews: Map<string, string> }; source?: Page; peer?: Page };
const limit = 15 * 60_000;
const maximum = 60 * 60_000;
const copy = (pairs: readonly Pair[]) => pairs.map(pair => ({ ...pair }));
function conflict(): never { throw new HttpError("conflict", "临时问答不存在、正在处理或授权有变化。请重新查看，未自动发送。"); }
const windows = new WeakMap<Db, Dialogues>();
export function dialogues(db: Db) {
  let slot = windows.get(db);
  if (!slot) { slot = new Dialogues(); windows.set(db, slot); }
  return slot;
}
function key(a: ChatAccess) { return JSON.stringify([a.audience, a.dotId]); }
function grant(a: ChatAccess) { return JSON.stringify([a.owner, a.grant, a.expires]); }
function safe(a: ChatAccess, s: string) {
  return !sensitiveAnswer(s) && a.redact(s) === s && !/\bodchat-[\da-f-]+/i.test(s);
}

/** Volatile owner windows. Share copies once; link needs independent grants and explicit take confirmation. */
export class Dialogues {
  private rows = new Map<string, Page>();
  private offerKeys = new Map<string, Page>();
  private timer?: ReturnType<typeof setTimeout>;
  private localLive(p: Page): boolean {
    return p.thread.ends > Date.now() && (p.access.expires === undefined || p.access.expires > Date.now()) &&
      this.rows.get(key(p.access)) === p && p.access.live() &&
      p.thread.pairs.every(t => safe(p.access, t.question) && safe(p.access, t.answer));
  }
  private live(p: Page): boolean {
    return this.localLive(p) && (!p.source || this.live(p.source)) &&
      (!p.peer || p.peer.peer === p && p.peer.thread === p.thread && this.localLive(p.peer));
  }
  private closeOffer(p: Page) {
    if (p.offer) this.offerKeys.delete(p.offer.code);
    delete p.offer;
  }
  private drop(p: Page) {
    this.closeOffer(p);
    delete p.thread.busy;
    if (this.rows.get(key(p.access)) === p) this.rows.delete(key(p.access));
    p.thread.pairs = [];
    const peer = p.peer;
    delete p.peer;
    if (peer) { delete peer.peer; this.drop(peer); }
    for (const child of this.rows.values()) if (child.source === p) this.drop(child);
  }
  invalidate() {
    if (this.timer) clearTimeout(this.timer);
    this.timer = undefined;
    for (const p of this.rows.values()) this.drop(p);
  }
  private prune() {
    // Expiry is also checked synchronously on every use, even if the event loop is busy.
    const now = Date.now();
    for (const p of this.rows.values()) {
      if (!this.live(p)) this.drop(p);
      else if (p.offer && p.offer.ends <= now) this.closeOffer(p);
    }
    if (!this.timer && this.rows.size) {
      this.timer = setTimeout(() => { this.timer = undefined; this.prune(); }, 15_000);
      this.timer.unref();
    }
  }
  private get(a: ChatAccess) {
    this.prune();
    if (!a.live() || (a.expires !== undefined && a.expires <= Date.now())) return conflict();
    const p = this.rows.get(key(a));
    // A new pairing/ticket cannot inherit an old audience's authorization or content.
    if (p && (p.access.owner !== a.owner || p.access.grant !== a.grant)) { this.drop(p); return conflict(); }
    if (p && !this.live(p)) { this.drop(p); return; }
    return p;
  }
  private add(a: ChatAccess, source?: Page) {
    if (this.rows.size >= 128 || this.rows.has(key(a))) return conflict();
    const now = Date.now();
    const p: Page = { access: a, source, thread: {
      pairs: copy(source?.thread.pairs ?? []), started: source?.thread.started ?? now,
      ends: Math.min(source?.thread.ends ?? now + limit, a.expires ?? Infinity), version: randomUUID() } };
    this.rows.set(key(a), p);
    this.prune();
    return p;
  }
  read(a: ChatAccess) {
    const p = this.get(a);
    if (!p) return;
    const t = p.thread;
    return { version: t.version, expires: t.ends, latest: t.pairs.at(-1) && { ...t.pairs.at(-1)! },
      turns: t.pairs.length, busy: !!t.busy, canShare: !p.source && !p.peer, extensionExpires: this.extension(p),
      ...(p.peer ? { linked: true } : {}) };
  }
  history(a: ChatAccess, version: string) {
    const p = this.get(a);
    if (!p || p.thread.version !== version) return conflict();
    return copy(p.thread.pairs);
  }
  private extension(p: Page) {
    const t = p.thread;
    return Math.min(t.ends + limit, t.started + maximum, p.access.expires ?? Infinity,
      p.source?.thread.ends ?? Infinity, p.peer?.access.expires ?? Infinity);
  }
  /** Only explicit confirmation extends retention; shared links retain both grants' ceilings. */
  extend(a: ChatAccess, version: string) {
    const p = this.get(a);
    if (!p || p.thread.busy || p.thread.version !== version) return conflict();
    const ends = this.extension(p);
    if (ends <= p.thread.ends) return conflict();
    this.closeOffer(p);
    p.thread.ends = ends;
    p.thread.version = randomUUID();
  }
  clear(a: ChatAccess, version: string) {
    const p = this.get(a);
    if (!p || p.thread.version !== version) return conflict();
    this.drop(p);
  }
  private offer(a: ChatAccess, version: string, link: boolean) {
    const p = this.get(a);
    if (!p || p.source || p.peer || p.thread.busy || !p.thread.pairs.length || p.thread.version !== version ||
        link && (!a.owner || !a.grant)) return conflict();
    this.closeOffer(p);
    const code = "odchat-" + randomUUID();
    p.offer = { code, link, ends: Math.min(Date.now() + 180_000, p.thread.ends), previews: new Map() };
    this.offerKeys.set(code, p);
    return code;
  }
  share(a: ChatAccess, version: string) { return this.offer(a, version, false); }
  link(a: ChatAccess, version: string) { return this.offer(a, version, true); }
  private offered(a: ChatAccess, code: string) {
    if (this.get(a)) return conflict();
    const p = this.offerKeys.get(code);
    if (!p || p.thread.busy || p.access.dotId !== a.dotId || p.access.audience === a.audience ||
        p.offer?.code !== code || p.offer.ends <= Date.now() || !this.live(p) ||
        p.offer.link && (!a.owner || a.owner !== p.access.owner || !a.grant || !p.access.grant) ||
        !p.thread.pairs.every(t => safe(a, t.question) && safe(a, t.answer))) return conflict();
    return p;
  }
  inspect(a: ChatAccess, code: string) {
    const p = this.offered(a, code);
    if (p.offer!.link) {
      if (p.offer!.previews.size >= 128 && !p.offer!.previews.has(key(a))) return conflict();
      p.offer!.previews.set(key(a), grant(a));
    }
    // Confirmation gets metadata only: no prompt, answer, audience ID or grant.
    return { version: p.thread.version, turns: p.thread.pairs.length, expires: Math.min(p.thread.ends, a.expires ?? Infinity),
      codeExpires: p.offer!.ends, ...(p.offer!.link ? { mode: "link" as const } : {}) };
  }
  take(a: ChatAccess, code: string, expected?: string) {
    const p = this.offered(a, code);
    if ((expected !== undefined || p.offer!.link) && p.thread.version !== expected) return conflict();
    if (p.offer!.link && p.offer!.previews.get(key(a)) !== grant(a)) return conflict();
    const offer = p.offer!;
    const child = this.add(a, p);
    // add/prune may cross a deadline: never retain a partially installed recipient.
    if (p.offer !== offer || offer.ends <= Date.now() || !this.live(p) || !this.live(child)) {
      this.drop(child); return conflict();
    }
    if (offer.link) {
      delete child.source;
      child.thread = p.thread;
      p.peer = child; child.peer = p;
      p.thread.ends = Math.min(p.thread.ends, a.expires ?? Infinity);
      // Old spending cards from either endpoint cannot survive a topology change.
      p.thread.version = randomUUID();
    }
    this.closeOffer(p);
  }
  /** Shared thread reservation runs before a model call; both endpoints compete for one slot. */
  begin(a: ChatAccess, expected: string, question: string) {
    let p = this.get(a);
    if (!safe(a, question) || p?.thread.busy || (p ? p.thread.version !== expected : expected !== "new")) return conflict();
    if (p?.peer && !safe(p.peer.access, question)) return conflict();
    p ??= this.add(a);
    const page = p, thread = p.thread, id = randomUUID();
    thread.busy = id;
    this.closeOffer(page);
    const valid = () => thread.busy === id && this.live(page) && a.live() && safe(a, question) &&
      (!page.peer || safe(page.peer.access, question));
    return {
      history: copy(thread.pairs), valid,
      finish: (answer: string) => {
        if (!valid() || !safe(a, answer) || page.peer && !safe(page.peer.access, answer)) return conflict();
        thread.pairs = [...thread.pairs.slice(-2), { question, answer }];
        delete thread.busy;
        thread.version = randomUUID();
        return thread.version;
      },
      cancel: () => {
        if (thread.busy !== id) return;
        delete thread.busy;
        if (!thread.pairs.length || !this.live(page)) this.drop(page);
      },
    };
  }
}
