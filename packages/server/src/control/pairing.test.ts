// SPDX-License-Identifier: GPL-3.0-or-later
// 核对式配对（m6-spec 5.6、不变量 1）：窗口外拒绝、不弹窗；同一个窗口里两个申请都作废；2 分钟没核对作废；
// 限频（D-294：一分钟内失败超过 10 次就拒绝）；等待凭证不对、没带当成没有这个申请；6 位数字、等待凭证不进日志。
import { describe, expect, it } from "vitest";
import { ManualTimers } from "./test-timers.ts";
import {
  PAIR_FAILURE_LIMIT,
  PAIR_FAILURE_WINDOW_MS,
  PAIR_REQUEST_TTL_MS,
  PAIR_WINDOW_MS,
  TrayPairing,
  randomPairCode,
  type PairCancelReason,
} from "./pairing.ts";

function setup(o: { codes?: string[]; ttlMs?: number } = {}) {
  const timers = new ManualTimers();
  const confirms: { requestId: string; code: string }[] = [];
  const cancels: { requestId: string; reason: PairCancelReason }[] = [];
  const logs: { level: string; msg: string; extra?: Record<string, unknown> }[] = [];
  let paired = 0;
  const codes = [...(o.codes ?? [])];
  let n = 0;
  const p = new TrayPairing({
    send: {
      confirm: (requestId, code) => confirms.push({ requestId, code }),
      cancel: (requestId, reason) => cancels.push({ requestId, reason }),
    },
    log: {
      info: (msg, extra) => logs.push({ level: "info", msg, ...(extra ? { extra } : {}) }),
      warn: (msg, extra) => logs.push({ level: "warn", msg, ...(extra ? { extra } : {}) }),
    },
    onPaired: () => paired++,
    timers,
    newCode: () => codes.shift() ?? String(100000 + n),
    // 每次不一样的随机字节：编号、等待凭证都能分得清
    randomBytes: (len) => new Uint8Array(len).fill(++n % 256),
    ...(o.ttlMs ? { ttlMs: o.ttlMs } : {}),
  });
  return { p, timers, confirms, cancels, logs, paired: () => paired };
}

function created(r: ReturnType<TrayPairing["create"]>) {
  if (!r.ok) throw new Error(`申请没成功：${r.reason}`);
  return r;
}

describe("配对窗口", () => {
  it("窗口外的申请直接拒绝：不发核对（不弹窗），记一次失败", () => {
    const s = setup();
    expect(s.p.create()).toEqual({ ok: false, reason: "no_window" });
    expect(s.confirms).toEqual([]);
    expect(s.p.pendingCount()).toBe(0);
    // 窗口开过、2 分钟过了也一样
    s.p.openWindow();
    s.timers.advance(PAIR_WINDOW_MS);
    expect(s.p.windowOpen()).toBe(false);
    expect(s.p.create()).toEqual({ ok: false, reason: "no_window" });
    expect(s.confirms).toEqual([]);
  });

  it("窗口里的一次申请：发 pair.confirm {requestId, code}；托盘点'是我'，带对的等待凭证来取，用一次就没了", () => {
    const s = setup({ codes: ["482913"] });
    s.p.openWindow();
    expect(s.p.windowOpen()).toBe(true);
    const r = created(s.p.create());
    expect(r.code).toBe("482913");
    expect(r.requestId).toMatch(/^pr_[A-Za-z0-9_-]{16}$/);
    expect(r.waitToken.length).toBeGreaterThanOrEqual(40);
    expect(r.expiresAt).toBe(new Date(s.timers.ms + PAIR_REQUEST_TTL_MS).toISOString());
    expect(s.confirms).toEqual([{ requestId: r.requestId, code: "482913" }]);
    // 收了一个申请，窗口就不再收
    expect(s.p.windowOpen()).toBe(false);
    expect(s.p.poll(r.requestId, r.waitToken)).toEqual({ kind: "status", status: "pending" });
    s.p.answer(r.requestId, true);
    expect(s.p.poll(r.requestId, r.waitToken)).toEqual({ kind: "approved" });
    s.p.complete(r.requestId);
    expect(s.paired()).toBe(1);
    expect(s.p.poll(r.requestId, r.waitToken)).toEqual({ kind: "unknown" });
    // 托盘对同一个申请再回答一次：忽略
    s.p.answer(r.requestId, true);
    expect(s.paired()).toBe(1);
    expect(s.cancels).toEqual([]);
  });

  it("等待凭证只给发申请的那个页面：没带、带错的一律当成没有这个申请", () => {
    const s = setup();
    s.p.openWindow();
    const r = created(s.p.create());
    s.p.answer(r.requestId, true);
    expect(s.p.poll(r.requestId, null)).toEqual({ kind: "unknown" });
    expect(s.p.poll(r.requestId, "")).toEqual({ kind: "unknown" });
    expect(s.p.poll(r.requestId, `${r.waitToken}x`)).toEqual({ kind: "unknown" });
    expect(s.p.poll("pr_nope", r.waitToken)).toEqual({ kind: "unknown" });
    // 别人的错猜不影响真的页面
    expect(s.p.poll(r.requestId, r.waitToken)).toEqual({ kind: "approved" });
  });

  it("托盘点'不是'（关掉核对窗口也算）：这次作废，窗口关掉，再申请要重新开窗口", () => {
    const s = setup();
    s.p.openWindow();
    const r = created(s.p.create());
    s.p.answer(r.requestId, false);
    expect(s.p.poll(r.requestId, r.waitToken)).toEqual({ kind: "status", status: "rejected" });
    expect(s.p.windowOpen()).toBe(false);
    expect(s.p.create()).toEqual({ ok: false, reason: "no_window" });
    expect(s.paired()).toBe(0);
  });

  it("同一个窗口里来了第二个申请：两个都作废，发 pair.cancel {reason: duplicate}，窗口关掉；第一个之后'是我'也不算", () => {
    const s = setup();
    s.p.openWindow();
    const first = created(s.p.create());
    expect(s.p.create()).toEqual({ ok: false, reason: "duplicate" });
    expect(s.confirms).toHaveLength(1);
    expect(s.cancels).toEqual([{ requestId: first.requestId, reason: "duplicate" }]);
    expect(s.p.poll(first.requestId, first.waitToken)).toEqual({ kind: "status", status: "cancelled" });
    // 托盘那边慢了一步，核对窗口已经点了"是我"：不算
    s.p.answer(first.requestId, true);
    expect(s.p.poll(first.requestId, first.waitToken)).toEqual({ kind: "status", status: "cancelled" });
    // 窗口关了：第三个申请也不收
    expect(s.p.create()).toEqual({ ok: false, reason: "no_window" });
    expect(s.p.pendingCount()).toBe(0);
  });

  it("2 分钟没核对：作废，发 pair.cancel {reason: expired}，窗口关掉；之后托盘再回答也不算", () => {
    const s = setup();
    s.p.openWindow();
    const r = created(s.p.create());
    s.timers.advance(PAIR_REQUEST_TTL_MS - 1);
    expect(s.p.poll(r.requestId, r.waitToken)).toEqual({ kind: "status", status: "pending" });
    s.timers.advance(1);
    expect(s.cancels).toEqual([{ requestId: r.requestId, reason: "expired" }]);
    expect(s.p.poll(r.requestId, r.waitToken)).toEqual({ kind: "status", status: "expired" });
    s.p.answer(r.requestId, true);
    expect(s.p.poll(r.requestId, r.waitToken)).toEqual({ kind: "status", status: "expired" });
    expect(s.p.create()).toEqual({ ok: false, reason: "no_window" });
  });

  it("通过了以后不受 2 分钟的限制（还没来取的照样能取），定时器也停了", () => {
    const s = setup();
    s.p.openWindow();
    const r = created(s.p.create());
    s.p.answer(r.requestId, true);
    expect(s.timers.pending).toBe(0);
    s.timers.advance(PAIR_REQUEST_TTL_MS + 1000);
    expect(s.cancels).toEqual([]);
    expect(s.p.poll(r.requestId, r.waitToken)).toEqual({ kind: "approved" });
  });

  it("再点一次'打开''配对新的浏览器'：空窗口只是延长；窗口里在等核对的那个作废（托盘关掉它的核对窗口，不算失败）", () => {
    const s = setup();
    s.p.openWindow();
    s.timers.advance(PAIR_WINDOW_MS - 1000);
    s.p.openWindow();
    s.timers.advance(5000);
    expect(s.p.windowOpen()).toBe(true);
    const a = created(s.p.create());
    s.p.openWindow();
    expect(s.cancels).toEqual([{ requestId: a.requestId, reason: "expired" }]);
    expect(s.p.poll(a.requestId, a.waitToken)).toEqual({ kind: "status", status: "cancelled" });
    // 新窗口照常收一个申请
    const b = created(s.p.create());
    s.p.answer(b.requestId, true);
    expect(s.p.poll(b.requestId, b.waitToken)).toEqual({ kind: "approved" });
    expect(s.p.blocked()).toBe(false);
  });
});

describe("限频（D-294）", () => {
  it("所有申请合计，一分钟内失败超过 10 次：窗口开着也拒绝；过了这一分钟恢复", () => {
    const s = setup();
    for (let i = 0; i < PAIR_FAILURE_LIMIT; i++) expect(s.p.create()).toEqual({ ok: false, reason: "no_window" });
    expect(s.p.blocked()).toBe(false);
    // 第 11 次失败：带错的等待凭证也算
    expect(s.p.poll("pr_guess", "guess")).toEqual({ kind: "unknown" });
    expect(s.p.blocked()).toBe(true);
    s.p.openWindow();
    expect(s.p.create()).toEqual({ ok: false, reason: "rate_limited" });
    expect(s.confirms).toEqual([]);
    s.timers.advance(PAIR_FAILURE_WINDOW_MS);
    expect(s.p.blocked()).toBe(false);
    s.p.openWindow();
    expect(created(s.p.create()).requestId).toMatch(/^pr_/);
  });

  it("'不是'、超时、作废的第二个申请都算失败：凑满 10 次不拒绝，第 11 次以后拒绝", () => {
    const s = setup({ ttlMs: 1000 });
    for (let i = 0; i < 4; i++) {
      s.p.openWindow();
      s.p.answer(created(s.p.create()).requestId, false);
    }
    for (let i = 0; i < 4; i++) {
      s.p.openWindow();
      created(s.p.create());
      expect(s.p.create()).toEqual({ ok: false, reason: "duplicate" });
    }
    for (let i = 0; i < 2; i++) {
      s.p.openWindow();
      created(s.p.create());
      s.timers.advance(1000);
    }
    expect(s.cancels.filter((c) => c.reason === "expired")).toHaveLength(2);
    expect(s.p.blocked()).toBe(false);
    s.p.openWindow();
    s.p.answer(created(s.p.create()).requestId, false);
    expect(s.p.blocked()).toBe(true);
    s.p.openWindow();
    expect(s.p.create()).toEqual({ ok: false, reason: "rate_limited" });
  });

  it("固定窗口：一分钟以前的失败不累计", () => {
    const s = setup();
    for (let i = 0; i < PAIR_FAILURE_LIMIT; i++) s.p.failed();
    s.p.openWindow();
    created(s.p.create());
    s.timers.advance(PAIR_REQUEST_TTL_MS);
    // 超时发生在 2 分钟以后，前面那 10 次已经不在这一分钟里
    expect(s.p.blocked()).toBe(false);
    for (let i = 0; i < PAIR_FAILURE_LIMIT; i++) s.p.failed();
    expect(s.p.blocked()).toBe(true);
  });
});

describe("6 位数字和等待凭证不进日志（不变量 1）", () => {
  it("整个流程（通过、拒绝、作废、超时、限频）的日志里都没有 6 位数字和等待凭证", () => {
    const s = setup({ codes: ["482913", "550071", "613370", "702288"] });
    const secrets: string[] = [];
    s.p.openWindow();
    const a = created(s.p.create());
    secrets.push(a.code, a.waitToken);
    s.p.answer(a.requestId, true);
    s.p.poll(a.requestId, a.waitToken);
    s.p.complete(a.requestId);
    s.p.openWindow();
    const b = created(s.p.create());
    secrets.push(b.code, b.waitToken);
    s.p.answer(b.requestId, false);
    s.p.openWindow();
    const c = created(s.p.create());
    secrets.push(c.code, c.waitToken);
    s.p.create();
    s.p.openWindow();
    const d = created(s.p.create());
    secrets.push(d.code, d.waitToken);
    s.timers.advance(PAIR_REQUEST_TTL_MS);
    s.p.poll(d.requestId, "wrong");
    for (let i = 0; i < 12; i++) s.p.create();
    expect(s.logs.length).toBeGreaterThan(5);
    const text = JSON.stringify(s.logs);
    for (const x of secrets) expect(text).not.toContain(x);
  });

  it("6 位数字是 000000～999999，前面补 0", () => {
    for (let i = 0; i < 200; i++) expect(randomPairCode()).toMatch(/^\d{6}$/);
  });
});
