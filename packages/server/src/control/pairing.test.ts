// SPDX-License-Identifier: GPL-3.0-or-later
// 核对式配对（m6-spec 5.6、不变量 1）：窗口外拒绝、不弹窗；同一个窗口里两个申请都作废；2 分钟没核对作废；
// 限频（D-294：一分钟内失败超过 10 次就拒绝；窗口开着时被限频，窗口作废、告诉托盘）；再开窗口时在等的一律作废；
// 等待凭证不对、没带当成没有这个申请（没带的不算失败）；时间用单调时钟（墙上时钟跳了不影响）；
// 6 位数字、等待凭证、整个申请编号不进日志。
import { describe, expect, it } from "vitest";
import { ManualTimers } from "./test-timers.ts";
import {
  PAIR_FAILURE_LIMIT,
  PAIR_FAILURE_WINDOW_MS,
  PAIR_RECORD_KEEP_MS,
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
  let rateLimited = 0;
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
    onRateLimited: () => rateLimited++,
    timers,
    newCode: () => codes.shift() ?? String(100000 + n),
    // 每次不一样的随机字节：编号、等待凭证都能分得清
    randomBytes: (len) => new Uint8Array(len).fill(++n % 256),
    ...(o.ttlMs ? { ttlMs: o.ttlMs } : {}),
  });
  return { p, timers, confirms, cancels, logs, paired: () => paired, rateLimited: () => rateLimited };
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
    expect(r.expiresAt).toBe(new Date(s.timers.wallNow() + PAIR_REQUEST_TTL_MS).toISOString());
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

  it("没带等待凭证的轮询不算失败（多半是 Cookie 过期了），带错的算", () => {
    const s = setup();
    for (let i = 0; i < PAIR_FAILURE_LIMIT * 3; i++) {
      expect(s.p.poll("pr_nope", null)).toEqual({ kind: "unknown" });
      expect(s.p.poll("pr_nope", "")).toEqual({ kind: "unknown" });
    }
    expect(s.p.blocked()).toBe(false);
    for (let i = 0; i <= PAIR_FAILURE_LIMIT; i++) s.p.poll("pr_nope", "wrong");
    expect(s.p.blocked()).toBe(true);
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

  it("再开窗口时，所有还在等核对的申请都作废（不管窗口过没过 2 分钟）：窗口快结束时来的申请，过了窗口再点'打开'也作废", () => {
    const s = setup();
    s.p.openWindow();
    s.timers.advance(PAIR_WINDOW_MS - 1000);
    const old = created(s.p.create());
    // 窗口过了（申请还在等核对：它有自己的 2 分钟）
    s.timers.advance(5000);
    expect(s.p.windowOpen()).toBe(false);
    expect(s.p.pendingCount()).toBe(1);
    s.p.openWindow();
    expect(s.cancels).toEqual([{ requestId: old.requestId, reason: "expired" }]);
    expect(s.p.poll(old.requestId, old.waitToken)).toEqual({ kind: "status", status: "cancelled" });
    // 旧的托盘晚到的"是我"不算
    s.p.answer(old.requestId, true);
    expect(s.p.poll(old.requestId, old.waitToken)).toEqual({ kind: "status", status: "cancelled" });
    // 新窗口里只有一个申请
    const fresh = created(s.p.create());
    expect(s.p.pendingCount()).toBe(1);
    s.p.answer(fresh.requestId, true);
    expect(s.p.poll(fresh.requestId, fresh.waitToken)).toEqual({ kind: "approved" });
    expect(s.p.blocked()).toBe(false);
  });
});

describe("限频（D-294）", () => {
  it("所有申请合计，一分钟内失败超过 10 次：拒绝；过了这一分钟恢复", () => {
    const s = setup();
    for (let i = 0; i < PAIR_FAILURE_LIMIT; i++) expect(s.p.create()).toEqual({ ok: false, reason: "no_window" });
    expect(s.p.blocked()).toBe(false);
    // 第 11 次失败：带错的等待凭证也算
    expect(s.p.poll("pr_guess", "guess")).toEqual({ kind: "unknown" });
    expect(s.p.blocked()).toBe(true);
    // 窗口没开时被限频：只是拒绝
    expect(s.p.create()).toEqual({ ok: false, reason: "rate_limited" });
    expect(s.rateLimited()).toBe(0);
    s.timers.advance(PAIR_FAILURE_WINDOW_MS);
    expect(s.p.blocked()).toBe(false);
    s.p.openWindow();
    expect(created(s.p.create()).requestId).toMatch(/^pr_/);
  });

  it("审查 P2 的复现：先打满限频，开窗口，你的申请 429，窗口跟着作废、托盘收到警告；限频解除后冒充的申请是窗口外（不成为窗口里唯一的申请）", () => {
    const s = setup();
    for (let i = 0; i <= PAIR_FAILURE_LIMIT; i++) expect(s.p.create()).toEqual({ ok: false, reason: "no_window" });
    expect(s.p.blocked()).toBe(true);
    s.p.openWindow();
    expect(s.p.create()).toEqual({ ok: false, reason: "rate_limited" });
    expect(s.rateLimited()).toBe(1);
    expect(s.p.windowOpen()).toBe(false);
    // 这一分钟里再来的：照样 429，不再重复警告
    expect(s.p.create()).toEqual({ ok: false, reason: "rate_limited" });
    expect(s.rateLimited()).toBe(1);
    s.timers.advance(PAIR_FAILURE_WINDOW_MS);
    expect(s.p.blocked()).toBe(false);
    expect(s.p.create()).toEqual({ ok: false, reason: "no_window" });
    expect(s.confirms).toEqual([]);
  });

  it("窗口里已经有一个在等核对的、这时被限频：窗口作废，在等的那个也作废（pair.cancel expired）", () => {
    const s = setup();
    s.p.openWindow();
    const r = created(s.p.create());
    for (let i = 0; i <= PAIR_FAILURE_LIMIT; i++) s.p.poll("pr_guess", "guess");
    expect(s.p.create()).toEqual({ ok: false, reason: "rate_limited" });
    expect(s.rateLimited()).toBe(1);
    expect(s.cancels).toEqual([{ requestId: r.requestId, reason: "expired" }]);
    expect(s.p.poll(r.requestId, r.waitToken)).toEqual({ kind: "status", status: "cancelled" });
    expect(s.p.pendingCount()).toBe(0);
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

describe("单调时钟（审查 P5）", () => {
  it("墙上时钟往前跳 1 天、往回调 1 天：窗口、申请的 2 分钟、限频的一分钟、结束的申请留多久都照单调时钟算；expiresAt 用当时的墙上时钟", () => {
    const s = setup();
    s.p.openWindow();
    // 往前跳：照墙上时钟算的话窗口马上就过了
    s.timers.jumpWall(86_400_000);
    expect(s.p.windowOpen()).toBe(true);
    // 往回调：照墙上时钟算的话窗口要开一天多
    s.timers.jumpWall(-2 * 86_400_000);
    s.timers.advance(PAIR_WINDOW_MS);
    expect(s.p.windowOpen()).toBe(false);
    s.p.openWindow();
    const r = created(s.p.create());
    expect(r.expiresAt).toBe(new Date(s.timers.wallNow() + PAIR_REQUEST_TTL_MS).toISOString());
    expect(Date.parse(r.expiresAt)).toBeLessThan(s.timers.ms);
    s.timers.jumpWall(2 * 86_400_000);
    s.timers.advance(PAIR_REQUEST_TTL_MS - 1);
    expect(s.p.poll(r.requestId, r.waitToken)).toEqual({ kind: "status", status: "pending" });
    s.timers.advance(1);
    expect(s.p.poll(r.requestId, r.waitToken)).toEqual({ kind: "status", status: "expired" });
    // 结束了的申请留 5 分钟：墙上时钟往前跳一天也还在
    s.timers.jumpWall(86_400_000);
    expect(s.p.poll(r.requestId, r.waitToken)).toEqual({ kind: "status", status: "expired" });
    // 限频的一分钟：墙上时钟怎么跳都是一分钟
    for (let i = 0; i <= PAIR_FAILURE_LIMIT; i++) s.p.failed();
    s.timers.jumpWall(86_400_000);
    expect(s.p.blocked()).toBe(true);
    s.timers.jumpWall(-3 * 86_400_000);
    s.timers.advance(PAIR_FAILURE_WINDOW_MS - 1);
    expect(s.p.blocked()).toBe(true);
    s.timers.advance(1);
    expect(s.p.blocked()).toBe(false);
    // 结束 5 分钟以后才删
    s.timers.advance(PAIR_RECORD_KEEP_MS - PAIR_FAILURE_WINDOW_MS - 1);
    expect(s.p.poll(r.requestId, r.waitToken)).toEqual({ kind: "status", status: "expired" });
    s.timers.advance(1);
    expect(s.p.poll(r.requestId, r.waitToken)).toEqual({ kind: "unknown" });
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
    // 申请编号只记前 6 位（服务日志 Agent 读得到）
    for (const r of [a, b, c, d]) {
      expect(text).not.toContain(r.requestId);
      expect(text).toContain(`"request":"${r.requestId.slice(3, 9)}"`);
    }
  });

  it("6 位数字是 000000～999999，前面补 0", () => {
    for (let i = 0; i < 200; i++) expect(randomPairCode()).toMatch(/^\d{6}$/);
  });
});
