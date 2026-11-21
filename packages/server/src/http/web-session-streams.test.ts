// SPDX-License-Identifier: GPL-3.0-or-later
// 网页会话开着的事件流（整体审查 sec-pairing-1，m5-spec 5.11）：吊销（DELETE /api/v1/web-sessions/:id）以后马上断开；
// 过期、被别的路径删掉的，巡检（每秒一次）断开；别的会话的流不受影响；被吊销的再连回 401；没有流时巡检的定时器停掉。
import { describe, expect, it } from "vitest";
import { createWebSession, readSessionToken, sessionHashOf, WEB_STREAM_SWEEP_MS, WebSessionStreams } from "./auth.ts";
import { API, tokenHarness } from "./m5-d-harness.ts";
import { FakeClock, FakeSessions, ManualScheduler, SseReader } from "./test-helpers.ts";

/** 一直读，读到流结束为 true（中途收到的帧不管）；读了很多帧还没结束为 false。 */
async function ended(r: SseReader): Promise<boolean> {
  for (let i = 0; i < 200; i++) {
    try {
      await r.frames(1);
    } catch (e) {
      if (String(e).includes("SSE 流已结束")) return true;
      throw e;
    }
  }
  return false;
}

async function setup() {
  const h = await tokenHarness();
  const other = createWebSession(h.sessions, h.clock).cookie.split(";")[0]!;
  const open = async (cookie: string) => {
    const res = await h.request("GET", `${API}/events`, { cookie, origin: null });
    expect(res.status).toBe(200);
    const r = new SseReader(res.body!);
    await r.frames(1);
    return r;
  };
  const hashOf = (cookie: string) => sessionHashOf(readSessionToken(cookie)!);
  return { h, other, open, hashOf };
}

describe("网页会话的事件流：吊销、过期以后断开", () => {
  it("吊销一个会话：它开着的流马上断开（两条都断）；别的会话的流照常；被吊销的再连回 401", async () => {
    const { h, other, open } = await setup();
    const a1 = await open(h.cookie);
    const a2 = await open(h.cookie);
    const b = await open(other);
    const list = (await (await h.request("GET", `${API}/web-sessions`, { cookie: other })).json()) as { items: { id: string; current: boolean }[] };
    const victim = (await (await h.request("GET", `${API}/web-sessions`)).json()) as { items: { id: string; current: boolean }[] };
    const id = victim.items.find((s) => s.current)!.id;
    expect(list.items.some((s) => s.id === id && !s.current)).toBe(true);
    // 在另一个会话的页面上吊销它：不等巡检
    const del = await h.request("DELETE", `${API}/web-sessions/${id}`, { cookie: other });
    expect(del.status).toBe(200);
    expect(await ended(a1)).toBe(true);
    expect(await ended(a2)).toBe(true);
    expect((await h.request("GET", `${API}/events`, { origin: null })).status).toBe(401);
    // 别的会话的流还在：心跳照常到
    h.scheduler.tick();
    expect((await b.frames(1))[0]).toEqual({ comment: "ping" });
    await b.cancel();
  });

  it("吊销当前这个（相当于退出）：自己的流也断开", async () => {
    const { h, open } = await setup();
    const a = await open(h.cookie);
    const me = (await (await h.request("GET", `${API}/web-sessions`)).json()) as { items: { id: string; current: boolean }[] };
    expect((await h.request("DELETE", `${API}/web-sessions/${me.items.find((s) => s.current)!.id}`)).status).toBe(200);
    expect(await ended(a)).toBe(true);
  });

  it("会话过期：巡检时断开；没过期的照常", async () => {
    const { h, other, open, hashOf } = await setup();
    const a = await open(h.cookie);
    const b = await open(other);
    const row = h.sessions.rows.get(hashOf(h.cookie))!;
    h.sessions.rows.set(row.sessionHash, { ...row, expiresAt: new Date(h.clock.nowMs() - 1).toISOString() });
    h.scheduler.tick();
    expect(await ended(a)).toBe(true);
    expect((await b.frames(1))[0]).toEqual({ comment: "ping" });
    await b.cancel();
  });

  it("库里的会话被别的路径删掉了（不经 DELETE 路由）：巡检时断开", async () => {
    const { h, open, hashOf } = await setup();
    const a = await open(h.cookie);
    h.sessions.delete(hashOf(h.cookie));
    h.scheduler.tick();
    expect(await ended(a)).toBe(true);
  });

  it("没有流登记着时巡检的定时器停掉；没开成的事件流（参数不对）不留登记", async () => {
    const { h, open } = await setup();
    expect(h.scheduler.timers.size).toBe(0);
    const bad = await h.request("GET", `${API}/events?after=abc`, { origin: null });
    expect(bad.status).toBe(400);
    expect(h.scheduler.timers.size).toBe(0);
    const a = await open(h.cookie);
    // 心跳一个、巡检一个
    expect(h.scheduler.timers.size).toBe(2);
    await a.cancel();
    expect(h.scheduler.timers.size).toBe(0);
  });
});

describe("WebSessionStreams", () => {
  function make() {
    const sessions = new FakeSessions();
    const clock = new FakeClock();
    const scheduler = new ManualScheduler();
    const reg = new WebSessionStreams({ sessions, clock, scheduler });
    const put = (hash: string, expiresMs: number) =>
      sessions.put({ sessionHash: hash, createdAt: clock.now(), lastSeenAt: clock.now(), expiresAt: new Date(expiresMs).toISOString() });
    return { sessions, clock, scheduler, reg, put };
  }

  it("登记、释放（释放两次只算一次）；吊销时 signal 触发并带原因", () => {
    const s = make();
    s.put("h1", s.clock.nowMs() + 60_000);
    const a = s.reg.connect("h1");
    const b = s.reg.connect("h1");
    expect(s.reg.count("h1")).toBe(2);
    a.release();
    a.release();
    expect(s.reg.count()).toBe(1);
    s.reg.revoke("h1");
    expect(b.signal.aborted).toBe(true);
    expect((b.signal.reason as Error).message).toBe("网页会话已被吊销");
    expect(s.reg.count()).toBe(0);
    expect(s.scheduler.timers.size).toBe(0);
    // 已经吊销了再 release：没事
    b.release();
    expect(s.reg.count()).toBe(0);
  });

  it("巡检：过期的断开（原因是已过期），被删的断开，读库出错的这次跳过", () => {
    const s = make();
    s.put("h1", s.clock.nowMs() + WEB_STREAM_SWEEP_MS);
    s.put("h2", s.clock.nowMs() + 60_000);
    const a = s.reg.connect("h1");
    const b = s.reg.connect("h2");
    s.clock.advance(WEB_STREAM_SWEEP_MS);
    s.scheduler.tick();
    expect((a.signal.reason as Error).message).toBe("网页会话已过期");
    expect(b.signal.aborted).toBe(false);
    const get = s.sessions.get.bind(s.sessions);
    s.sessions.get = () => {
      throw new Error("库关了");
    };
    s.scheduler.tick();
    expect(b.signal.aborted).toBe(false);
    s.sessions.get = get;
    s.sessions.delete("h2");
    s.scheduler.tick();
    expect(b.signal.aborted).toBe(true);
    expect(s.scheduler.timers.size).toBe(0);
  });
});
