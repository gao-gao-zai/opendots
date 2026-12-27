// SPDX-License-Identifier: GPL-3.0-or-later
import { randomUUID } from "node:crypto";
import type { Db } from "../db/database.ts";
import { HttpError } from "../http/errors.ts";
import { sensitiveAnswer } from "../messaging/render.ts";

export type Pair = Readonly<{ question: string; answer: string }>;
export type ChatAccess = { audience: string; dotId: string; expires?: number; live: () => boolean; redact: (s: string) => string };
type Page = {
  access: ChatAccess; version: string; started: number; ends: number; pairs: readonly Pair[]; busy?: string;
  offer?: { code: string; ends: number }; source?: Page;
};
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
function safe(a: ChatAccess, s: string) {
  return !sensitiveAnswer(s) && a.redact(s) === s && !/\bodchat-[\da-f-]+/i.test(s);
}

/** Volatile, owner-only windows. A copied snapshot depends on both grants and cannot be forwarded again. */
export class Dialogues {
  private rows = new Map<string, Page>();
  private offerKeys = new Map<string, Page>();
  private timer?: ReturnType<typeof setTimeout>;
  private live(p: Page): boolean {
    return p.ends > Date.now() && (p.access.expires === undefined || p.access.expires > Date.now()) &&
      this.rows.get(key(p.access)) === p && p.access.live() &&
      (!p.source || this.live(p.source)) && p.pairs.every(t => safe(p.access, t.question) && safe(p.access, t.answer));
  }
  private drop(p: Page) {
    if (p.offer) this.offerKeys.delete(p.offer.code);
    delete p.offer;
    delete p.busy;
    if (this.rows.get(key(p.access)) === p) this.rows.delete(key(p.access));
    p.pairs = [];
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
      else if (p.offer && p.offer.ends <= now) { this.offerKeys.delete(p.offer.code); delete p.offer; }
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
    if (p && !this.live(p)) { this.drop(p); return; }
    return p;
  }
  private add(a: ChatAccess, source?: Page) {
    if (this.rows.size >= 128 || this.rows.has(key(a))) return conflict();
    const now = Date.now();
    const p: Page = { access: a, pairs: copy(source?.pairs ?? []), started: source?.started ?? now,
      ends: Math.min(source?.ends ?? now + limit, a.expires ?? Infinity), version: randomUUID(), source };
    this.rows.set(key(a), p);
    this.prune();
    return p;
  }
  read(a: ChatAccess) {
    const p = this.get(a);
    if (!p) return;
    return { version: p.version, expires: p.ends, latest: p.pairs.at(-1) && { ...p.pairs.at(-1)! },
      turns: p.pairs.length, busy: !!p.busy, canShare: !p.source, extensionExpires: this.extension(p) };
  }
  history(a: ChatAccess, version: string) {
    const p = this.get(a);
    if (!p || p.version !== version) return conflict();
    return copy(p.pairs);
  }
  private extension(p: Page) {
    return Math.min(p.ends + limit, p.started + maximum, p.access.expires ?? Infinity, p.source?.ends ?? Infinity);
  }
  /** Only an explicit confirmation extends retention; copied windows keep the source's ceiling. */
  extend(a: ChatAccess, version: string) {
    const p = this.get(a);
    if (!p || p.busy || p.version !== version) return conflict();
    const ends = this.extension(p);
    if (ends <= p.ends) return conflict();
    if (p.offer) this.offerKeys.delete(p.offer.code);
    delete p.offer;
    p.ends = ends;
    p.version = randomUUID();
  }
  clear(a: ChatAccess, version: string) {
    const p = this.get(a);
    if (!p || p.version !== version) return conflict();
    this.drop(p);
  }
  share(a: ChatAccess, version: string) {
    const p = this.get(a);
    if (!p || p.source || p.busy || !p.pairs.length || p.version !== version) return conflict();
    if (p.offer) this.offerKeys.delete(p.offer.code);
    const code = "odchat-" + randomUUID();
    p.offer = { code, ends: Math.min(Date.now() + 180_000, p.ends) };
    this.offerKeys.set(code, p);
    return code;
  }
  private offered(a: ChatAccess, code: string) {
    if (this.get(a)) return conflict();
    const p = this.offerKeys.get(code);
    if (!p || p.busy || p.access.dotId !== a.dotId || p.access.audience === a.audience ||
        p.offer?.code !== code || p.offer.ends <= Date.now() || !this.live(p) ||
        !p.pairs.every(t => safe(a, t.question) && safe(a, t.answer))) return conflict();
    return p;
  }
  inspect(a: ChatAccess, code: string) {
    const p = this.offered(a, code);
    // Confirmation gets metadata only. No prompt, answer, audience ID or capability is disclosed.
    return { version: p.version, turns: p.pairs.length, expires: Math.min(p.ends, a.expires ?? Infinity),
      codeExpires: p.offer!.ends };
  }
  take(a: ChatAccess, code: string, expected?: string) {
    const p = this.offered(a, code);
    if (expected !== undefined && p.version !== expected) return conflict();
    this.add(a, p);
    delete p.offer;
    this.offerKeys.delete(code);
  }
  /** Reserve before calling the model. Concurrent confirmations cannot both spend on a stale turn. */
  begin(a: ChatAccess, expected: string, question: string) {
    let p = this.get(a);
    if (!safe(a, question) || p?.busy || (p ? p.version !== expected : expected !== "new")) return conflict();
    p ??= this.add(a);
    const page = p, id = randomUUID();
    page.busy = id;
    if (page.offer) { this.offerKeys.delete(page.offer.code); delete page.offer; }
    const valid = () => page.busy === id && this.live(page) && a.live();
    return {
      history: copy(page.pairs), valid,
      finish: (answer: string) => {
        if (!valid() || !safe(a, answer)) return conflict();
        page.pairs = [...page.pairs.slice(-2), { question, answer }];
        delete page.busy;
        page.version = randomUUID();
        return page.version;
      },
      cancel: () => {
        if (page.busy !== id) return;
        delete page.busy;
        if (!page.pairs.length || !this.live(page)) this.drop(page);
      },
    };
  }
}
