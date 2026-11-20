// SPDX-License-Identifier: GPL-3.0-or-later
// 核对式配对（m6-spec 5.6，第 14 节第 17 题）：控制模式下浏览器不拿配对码，改成在托盘里核对一个 6 位数字。
//
// 1. 你点托盘的"打开"（没有任何有效网页会话时）、"配对新的浏览器"：openWindow() 开一个 2 分钟的配对窗口。
// 2. 配对页 POST /pair/requests：create() 在窗口里登记一次申请，给 6 位数字和等待凭证（只放进 HttpOnly、SameSite=Strict 的临时 Cookie），
//    同时经控制通道发 pair.confirm {requestId, code} 请托盘核对。
// 3. 托盘回 pair.answer {requestId, ok}：answer() 把申请标成通过或拒绝。
// 4. 配对页带着等待凭证轮询 GET /pair/requests/:id：poll() 核对凭证；通过的由 HTTP 层建会话 Cookie，再 complete()（申请删掉，
//    发"刚有一个浏览器完成了配对"的气泡）。
//
// 安全规则（第 5.6 节第 4 点）：
// - 窗口外的申请直接拒绝，不弹窗；
// - 一个窗口只收一个申请：同一个窗口里来了第二个申请，两个都作废，发 pair.cancel {reason: "duplicate"}，窗口关掉；
// - 申请 2 分钟没回答作废，发 pair.cancel {reason: "expired"}；托盘回答过（是我、不是）以后窗口也关掉；
// - 限频照领取令牌（D-294）：所有申请合计，一分钟内失败超过 10 次，这一分钟剩下的时间新的申请都回 429。
//   算失败的：窗口外的申请、作废的第二个申请、你点了"不是"、超时、带错等待凭证的轮询（没带的不算：多半是 Cookie 过期了）。
//   窗口开着时来的申请被限频了：这个窗口作废（关掉窗口，在等的申请发 pair.cancel expired），再经 onRateLimited 给托盘发一条
//   "可能有程序在冒充"的气泡。不然冒充的程序先把失败次数打满，等限频一过，就成了窗口里唯一的申请（审查 P2）。
// - 6 位数字、等待凭证不进任何日志、错误信息、事件（不变量 1）：等待凭证只存 sha256；日志里申请编号也只记前 6 位
//   （服务日志 Agent 读得到，不给它整个编号）。6 位数字本身不是秘密（显示在页面上，用来让你分清是不是这个浏览器发的申请），
//   照样不写进日志，免得日志里能对上号。
//
// 再点一次"打开""配对新的浏览器"：所有还在等核对的申请一律作废（expired，托盘关掉它的核对窗口，不算失败），不管是不是这个窗口的、
// 窗口到没到 2 分钟（审查 P3）；窗口里还没有申请就只是延长，否则重新开一个窗口——你多点了一次、又开了一个标签页时，
// 不至于被当成"两个申请"报冒充。
// 时间（窗口、限频的一分钟、申请和批准留多久）一律用单调时钟，墙上时钟往回调、往前跳都不影响；墙上时钟只用来算给页面的 expiresAt（审查 P5）。
// 只在内存里，跟着控制通道：一个服务进程只建一次（control/handlers.ts），同进程换一轮（搬家、搬家失败原地重启）时还在，
// 服务进程重启以后才没了，要重新点。终端里跑（不带 --control-stdio）不用它，照旧是 http/auth.ts 的 PairingManager 打印带码的链接（不变量 12）。
import { createHash, randomBytes, randomInt, timingSafeEqual } from "node:crypto";
import type { PairRequestStatus } from "@opendots/contracts";
import type { ControlLog } from "./channel.ts";

/** 配对窗口开多久（毫秒）。 */
export const PAIR_WINDOW_MS = 2 * 60_000;
/** 一次申请等核对等多久（毫秒）：托盘的核对窗口 2 分钟没回答就作废。 */
export const PAIR_REQUEST_TTL_MS = 2 * 60_000;
/** 限频（D-294）：一分钟内失败超过这么多次就拒绝。 */
export const PAIR_FAILURE_LIMIT = 10;
export const PAIR_FAILURE_WINDOW_MS = 60_000;
/** 结束了的申请（通过以外的）留多久，配对页还能查到结果。 */
export const PAIR_RECORD_KEEP_MS = 5 * 60_000;
/** 通过了、配对页一直没来取会话的，过了作废时间再等这么久就删掉（之后再来取当成没有这个申请）。 */
export const PAIR_APPROVED_GRACE_MS = 60_000;
/** 最多留多少条申请（窗口一次只收一个，正常远到不了；防万一）。 */
export const PAIR_RECORDS_MAX = 32;

/** 作废的原因（pair.cancel 的 reason）。 */
export type PairCancelReason = "duplicate" | "expired";

export type PairCreateResult =
  | { ok: true; requestId: string; code: string; expiresAt: string; waitToken: string }
  | { ok: false; reason: "no_window" | "duplicate" | "rate_limited" };

export type PairPollResult =
  /** 没有这个申请，或者等待凭证不对、没带。 */
  | { kind: "unknown" }
  /** 你在托盘里点了"是我"：调用方建会话 Cookie，再 complete()。 */
  | { kind: "approved" }
  | { kind: "status"; status: Exclude<PairRequestStatus, "approved"> };

export interface PairingTimers {
  /** 单调时钟（毫秒）：窗口、限频的一分钟、申请和批准留多久都用它。 */
  elapsed(): number;
  /** 墙上时钟（毫秒）：只用来算给页面的 expiresAt。 */
  wallNow(): number;
  setTimeout(fn: () => void, ms: number): unknown;
  clearTimeout(handle: unknown): void;
}

export const realPairingTimers: PairingTimers = {
  elapsed: () => performance.now(),
  wallNow: () => Date.now(),
  setTimeout: (fn, ms) => {
    const t = setTimeout(fn, ms);
    t.unref();
    return t;
  },
  clearTimeout: (h) => clearTimeout(h as ReturnType<typeof setTimeout>),
};

export interface TrayPairingOptions {
  /** 经控制通道发给托盘：请你核对、这次核对作废了。 */
  send: {
    confirm(requestId: string, code: string): void;
    cancel(requestId: string, reason: PairCancelReason): void;
  };
  log: Pick<ControlLog, "info" | "warn">;
  /** 配对完成（会话 Cookie 发出去了）：发"刚有一个浏览器完成了配对"。 */
  onPaired?: () => void;
  /** 窗口开着时来的申请被限频、窗口作废了：发"可能有程序在冒充"的气泡。 */
  onRateLimited?: () => void;
  timers?: PairingTimers;
  /** 6 位数字（测试注入）。 */
  newCode?: () => string;
  /** 随机字节（申请编号、等待凭证；测试注入）。 */
  randomBytes?: (n: number) => Uint8Array;
  windowMs?: number;
  ttlMs?: number;
}

interface PairRecord {
  id: string;
  code: string;
  waitHash: Buffer;
  status: PairRequestStatus;
  /** 作废时间（单调时钟）。 */
  expiresMs: number;
  /** 结束（作废、拒绝）的时间（单调时钟）；还在等、通过了没用掉的为 null。 */
  finishedMs: number | null;
  timer: unknown;
}

function sha256(s: string): Buffer {
  return createHash("sha256").update(s, "utf8").digest();
}

/** 6 位数字（000000～999999），前面补 0。 */
export function randomPairCode(): string {
  return String(randomInt(0, 1_000_000)).padStart(6, "0");
}

/** 日志里的申请编号：只记前 6 位（去掉 pr_ 前缀），够对上同一次申请的几行，拿它问不到申请。 */
export function pairRequestRef(requestId: string): string {
  return requestId.replace(/^pr_/, "").slice(0, 6);
}

export class TrayPairing {
  private readonly o: TrayPairingOptions;
  private readonly timers: PairingTimers;
  private readonly windowMs: number;
  private readonly ttlMs: number;
  private readonly records = new Map<string, PairRecord>();
  /** 开着的窗口：到什么时候（单调时钟）、收到的那一个申请（还没有为 null）。 */
  private window: { untilMs: number; requestId: string | null } | null = null;
  private failWindowStart = Number.NEGATIVE_INFINITY;
  private failures = 0;

  constructor(o: TrayPairingOptions) {
    this.o = o;
    this.timers = o.timers ?? realPairingTimers;
    this.windowMs = o.windowMs ?? PAIR_WINDOW_MS;
    this.ttlMs = o.ttlMs ?? PAIR_REQUEST_TTL_MS;
  }

  /** 托盘点了"打开"（没有网页会话）或"配对新的浏览器"：在等核对的一律作废，开（或延长）2 分钟的配对窗口。 */
  openWindow(): void {
    this.cancelPending();
    const now = this.timers.elapsed();
    const w = this.window;
    if (w && w.requestId === null && now < w.untilMs) {
      w.untilMs = now + this.windowMs;
      this.o.log.info("配对窗口延长到 2 分钟以后");
      return;
    }
    this.window = { untilMs: now + this.windowMs, requestId: null };
    this.o.log.info("开了配对窗口（2 分钟）");
  }

  /** 配对窗口开着（而且还没收到申请）。 */
  windowOpen(): boolean {
    const w = this.window;
    return !!w && w.requestId === null && this.timers.elapsed() < w.untilMs;
  }

  /** 这一分钟里失败超过 10 次了：新的申请都拒绝（D-294）。 */
  blocked(): boolean {
    if (this.timers.elapsed() - this.failWindowStart >= PAIR_FAILURE_WINDOW_MS) return false;
    return this.failures > PAIR_FAILURE_LIMIT;
  }

  /** 记一次失败（窗口外的申请、作废的第二个申请、"不是"、超时、等待凭证不对）。 */
  failed(): void {
    const now = this.timers.elapsed();
    if (now - this.failWindowStart >= PAIR_FAILURE_WINDOW_MS) {
      this.failWindowStart = now;
      this.failures = 0;
    }
    this.failures++;
  }

  /** 配对页来申请（POST /pair/requests）。成功时 code、waitToken 只交给这个页面（waitToken 放进 Cookie），code 另经控制通道给托盘。 */
  create(): PairCreateResult {
    this.prune();
    const now = this.timers.elapsed();
    const w = this.window;
    if (this.blocked()) {
      if (w && now < w.untilMs) {
        // 窗口开着时被限频：这个窗口作废，在等的申请也作废，告诉你可能有程序在冒充（审查 P2）
        this.window = null;
        this.cancelPending();
        this.o.log.warn("配对申请失败的次数太多，这个配对窗口作废");
        try {
          this.o.onRateLimited?.();
        } catch (e) {
          this.o.log.warn("配对窗口作废后发通知出错", { error: e instanceof Error ? e.message : String(e) });
        }
      } else {
        this.o.log.warn("配对申请太频繁，拒绝");
      }
      return { ok: false, reason: "rate_limited" };
    }
    if (!w || now >= w.untilMs) {
      this.failed();
      this.o.log.warn("配对窗口没开时来了配对申请，拒绝（不弹窗）");
      return { ok: false, reason: "no_window" };
    }
    if (w.requestId !== null) {
      // 同一个窗口里的第二个申请：两个都作废，窗口关掉
      this.failed();
      const first = this.records.get(w.requestId);
      if (first && first.status === "pending") this.finish(first, "cancelled", "duplicate", false);
      this.window = null;
      this.o.log.warn("同一个配对窗口里来了第二个申请，两个都作废", { request: first ? pairRequestRef(first.id) : null });
      return { ok: false, reason: "duplicate" };
    }
    const random = this.o.randomBytes ?? ((n: number) => randomBytes(n));
    const id = `pr_${Buffer.from(random(12)).toString("base64url")}`;
    const waitToken = Buffer.from(random(32)).toString("base64url");
    const code = (this.o.newCode ?? randomPairCode)();
    const rec: PairRecord = { id, code, waitHash: sha256(waitToken), status: "pending", expiresMs: now + this.ttlMs, finishedMs: null, timer: null };
    rec.timer = this.timers.setTimeout(() => this.expire(id), this.ttlMs);
    this.records.set(id, rec);
    w.requestId = id;
    this.o.log.info("配对申请：等你在托盘里核对", { request: pairRequestRef(id) });
    this.o.send.confirm(id, code);
    return { ok: true, requestId: id, code, expiresAt: new Date(this.timers.wallNow() + this.ttlMs).toISOString(), waitToken };
  }

  /** 托盘回 pair.answer：你点了"是我"（ok）或"不是"（关掉核对窗口也算"不是"）。 */
  answer(requestId: string, ok: boolean): void {
    const rec = this.records.get(requestId);
    if (!rec || rec.status !== "pending") {
      this.o.log.warn("托盘回答的配对申请已经不在等核对了，忽略", { request: pairRequestRef(requestId), ok });
      return;
    }
    if (ok) {
      this.clearTimer(rec);
      rec.status = "approved";
      this.closeWindowOf(rec.id);
      this.o.log.info("托盘核对：是我", { request: pairRequestRef(requestId) });
    } else {
      this.finish(rec, "rejected", null, true);
      this.o.log.info("托盘核对：不是我，这次申请作废", { request: pairRequestRef(requestId) });
    }
  }

  /**
   * 配对页轮询（GET /pair/requests/:id）。等待凭证不对、没带都当成没有这个申请；带错的记一次失败，
   * 没带的不记（多半是等待凭证的 Cookie 过期了，审查 P4）。
   */
  poll(requestId: string, waitToken: string | null): PairPollResult {
    this.prune();
    if (!waitToken) return { kind: "unknown" };
    const rec = this.records.get(requestId);
    if (!rec || !timingSafeEqual(sha256(waitToken), rec.waitHash)) {
      this.failed();
      return { kind: "unknown" };
    }
    if (rec.status === "approved") return { kind: "approved" };
    return { kind: "status", status: rec.status };
  }

  /** 通过的申请已经换成了会话 Cookie：删掉（只能用一次），发"刚有一个浏览器完成了配对"。 */
  complete(requestId: string): void {
    const rec = this.records.get(requestId);
    if (!rec || rec.status !== "approved") return;
    this.records.delete(requestId);
    this.o.log.info("配对完成：一个浏览器拿到了会话", { request: pairRequestRef(requestId) });
    try {
      this.o.onPaired?.();
    } catch (e) {
      this.o.log.warn("配对完成后发通知出错", { error: e instanceof Error ? e.message : String(e) });
    }
  }

  /** 还在等核对的申请个数（测试、诊断用）。 */
  pendingCount(): number {
    let n = 0;
    for (const r of this.records.values()) if (r.status === "pending") n++;
    return n;
  }

  /** 还在等核对的一律作废（expired：托盘关掉核对窗口；不算失败）。 */
  private cancelPending(): void {
    for (const rec of this.records.values()) {
      if (rec.status !== "pending") continue;
      this.finish(rec, "cancelled", "expired", false);
      this.o.log.info("重新开配对窗口（或者窗口作废了）：在等核对的申请作废", { request: pairRequestRef(rec.id) });
    }
  }

  private expire(requestId: string): void {
    const rec = this.records.get(requestId);
    if (!rec || rec.status !== "pending") return;
    rec.timer = null;
    this.finish(rec, "expired", "expired", true);
    this.o.log.info("配对申请 2 分钟没有核对，作废", { request: pairRequestRef(requestId) });
  }

  /** 申请结束（作废、拒绝、超时）：停定时器、关窗口；cancel 不为 null 时告诉托盘关掉核对窗口。 */
  private finish(rec: PairRecord, status: "cancelled" | "rejected" | "expired", cancel: PairCancelReason | null, countFailure: boolean): void {
    this.clearTimer(rec);
    rec.status = status;
    rec.finishedMs = this.timers.elapsed();
    this.closeWindowOf(rec.id);
    if (countFailure) this.failed();
    if (cancel) this.o.send.cancel(rec.id, cancel);
  }

  private clearTimer(rec: PairRecord): void {
    if (rec.timer !== null) this.timers.clearTimeout(rec.timer);
    rec.timer = null;
  }

  private closeWindowOf(requestId: string): void {
    if (this.window?.requestId === requestId) this.window = null;
  }

  /** 删掉结束了很久的申请；条数超了从最早的删（还在等的不删）。通过了没来取的，过了作废时间一分钟也删。 */
  private prune(): void {
    const now = this.timers.elapsed();
    for (const [id, r] of this.records) {
      if (r.finishedMs !== null && now - r.finishedMs >= PAIR_RECORD_KEEP_MS) this.records.delete(id);
      else if (r.status === "approved" && now >= r.expiresMs + PAIR_APPROVED_GRACE_MS) this.records.delete(id);
    }
    if (this.records.size <= PAIR_RECORDS_MAX) return;
    for (const [id, r] of this.records) {
      if (this.records.size <= PAIR_RECORDS_MAX) break;
      if (r.status !== "pending") this.records.delete(id);
    }
  }
}
