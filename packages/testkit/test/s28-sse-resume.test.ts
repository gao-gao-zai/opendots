// SPDX-License-Identifier: GPL-3.0-or-later
// 场景 28（9.4）：SSE 断线后带 Last-Event-ID 续传；漏掉超过 1000 条时改发 resync（m1-spec 7.3）。
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { request as httpRequest, type ClientRequest, type IncomingMessage } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, test } from "vitest";
import { Scenario } from "../src/index.ts";

let s: Scenario | null = null;
const clients: Sse[] = [];
const scratch: string[] = [];
afterEach(async () => {
  for (const c of clients.splice(0)) c.close();
  await s?.close();
  s = null;
  for (const d of scratch.splice(0)) rmSync(d, { recursive: true, force: true });
});

/**
 * 要造上千条事件的场景：数据目录放在内存盘上（有的话）。每条命令一个 synchronous=FULL 的事务，
 * 普通磁盘上一千多条要十几秒。复用数据目录的场景不会自动建项目和 Dot，这里也用不着。
 */
async function scenarioOnRamDisk(): Promise<Scenario> {
  const root = mkdtempSync(join(existsSync("/dev/shm") ? "/dev/shm" : tmpdir(), "opendots-s28-"));
  scratch.push(root);
  return Scenario.create({ http: true, dataDir: join(root, "data") });
}

// ---------- 最小的 SSE 客户端（node:http，按帧解析，等待靠收到的数据驱动，不用定时器） ----------

interface Frame {
  id: string | null;
  event: string | null;
  data: string;
}

class Sse {
  readonly frames: Frame[] = [];
  status = 0;
  ended = false;
  private buf = "";
  private waiters: { pred: (f: Frame[]) => boolean; resolve: () => void; reject: (e: Error) => void }[] = [];
  private req: ClientRequest | null = null;
  private res: IncomingMessage | null = null;

  static open(sc: Scenario, path: string, headers: Record<string, string> = {}): Promise<Sse> {
    const c = new Sse();
    clients.push(c);
    const port = sc.app.http!.port;
    return new Promise((resolve, reject) => {
      c.req = httpRequest({ host: "127.0.0.1", port, method: "GET", path, agent: false, headers: { Host: `127.0.0.1:${port}`, Accept: "text/event-stream", ...headers } }, (res) => {
        c.res = res;
        c.status = res.statusCode ?? 0;
        res.setEncoding("utf8");
        res.on("error", () => c.finish());
        res.on("data", (chunk: string) => c.feed(chunk));
        res.on("end", () => c.finish());
        res.on("close", () => c.finish());
        resolve(c);
      });
      c.req.on("error", (e) => {
        if (!c.ended) reject(e);
      });
      c.req.end();
    });
  }

  private feed(chunk: string): void {
    this.buf += chunk;
    let i: number;
    while ((i = this.buf.indexOf("\n\n")) >= 0) {
      const block = this.buf.slice(0, i);
      this.buf = this.buf.slice(i + 2);
      let id: string | null = null;
      let event: string | null = null;
      const data: string[] = [];
      let any = false;
      for (const line of block.split("\n")) {
        if (line.startsWith(":")) continue; // 注释（心跳）
        any = true;
        const k = line.indexOf(":");
        const field = k < 0 ? line : line.slice(0, k);
        const value = k < 0 ? "" : line.slice(k + 1).replace(/^ /, "");
        if (field === "id") id = value;
        else if (field === "event") event = value;
        else if (field === "data") data.push(value);
      }
      if (any) this.frames.push({ id, event, data: data.join("\n") });
    }
    this.check();
  }

  private check(): void {
    for (const w of Array.from(this.waiters)) {
      if (w.pred(this.frames)) {
        this.waiters.splice(this.waiters.indexOf(w), 1);
        w.resolve();
      }
    }
  }

  private finish(): void {
    if (this.ended) return;
    this.ended = true;
    this.check();
    for (const w of this.waiters.splice(0)) w.reject(new Error(`SSE 连接结束了，还没等到条件；已收到 ${this.frames.length} 帧`));
  }

  /** 等收到的帧满足条件（收到数据时才检查）。 */
  until(pred: (f: Frame[]) => boolean): Promise<void> {
    if (pred(this.frames)) return Promise.resolve();
    return new Promise((resolve, reject) => this.waiters.push({ pred, resolve, reject }));
  }

  untilEvent(name: string): Promise<void> {
    return this.until((f) => f.some((x) => x.event === name));
  }

  /** 持久化事件帧的序号。 */
  eventIds(): number[] {
    return this.frames.filter((f) => f.event === "event").map((f) => Number(f.id));
  }

  close(): void {
    this.ended = true;
    this.res?.destroy();
    this.req?.destroy();
  }
}

// ---------- 配对 ----------

async function pair(sc: Scenario): Promise<string> {
  const port = sc.app.http!.port;
  const link = new URL(sc.app.pairing!.issue());
  return new Promise((resolve, reject) => {
    const req = httpRequest({ host: "127.0.0.1", port, method: "GET", path: link.pathname + link.search, agent: false, headers: { Host: `127.0.0.1:${port}` } }, (res) => {
      res.resume();
      if (res.statusCode !== 302) reject(new Error(`配对失败：${res.statusCode}`));
      else resolve(String(res.headers["set-cookie"]![0]).split(";")[0]!);
    });
    req.on("error", reject);
    req.end();
  });
}

/** 产生事件：改一下设置（每次都是不同的值）。 */
let knob = 0;
async function bump(sc: Scenario): Promise<void> {
  knob += 1;
  await sc.run("user", { type: "settings.update", payload: { patch: { runaway: { toolCallsPerBatch: 10 + (knob % 50) } } } });
}

/** 一直产生事件，直到最高序号比 base 多出 n 条。 */
async function bumpUntil(sc: Scenario, base: number, n: number): Promise<void> {
  while (sc.app.store.lastSequence() - base < n) await bump(sc);
  expect(sc.app.store.lastSequence() - base).toBe(n);
}

test("场景 28：连上先补发再发 synchronized，之后是实时事件；每条持久化事件的 id 就是序号", async () => {
  s = await Scenario.create({ http: true });
  const sc = s;
  const cookie = await pair(sc);
  const last = sc.app.store.lastSequence();
  expect(last).toBeGreaterThan(0);

  const c = await Sse.open(sc, "/api/v1/events?after=0", { Cookie: cookie });
  expect(c.status).toBe(200);
  await c.untilEvent("synchronized");
  // 补发了 1..last，按序，不重不漏。
  expect(c.eventIds()).toEqual(Array.from({ length: last }, (_, i) => i + 1));
  const sync = c.frames.find((f) => f.event === "synchronized")!;
  expect(Number(sync.id)).toBe(last);
  expect(JSON.parse(sync.data)).toEqual({ sequence: last });
  // synchronized 在所有补发之后。
  expect(c.frames.findIndex((f) => f.event === "synchronized")).toBe(last);
  // 每帧的数据是完整的持久化事件。
  const first = JSON.parse(c.frames[0]!.data) as { sequence: number; body: { type: string } };
  expect(first.sequence).toBe(1);
  expect(first.body.type).toBe(sc.events()[0]!.type);

  // 实时：新提交的事件马上推过来。
  await bump(sc);
  const now = sc.app.store.lastSequence();
  await c.until(() => c.eventIds().includes(now));
  expect(c.eventIds().slice(-(now - last))).toEqual(Array.from({ length: now - last }, (_, i) => last + i + 1));
  const live = JSON.parse(c.frames.at(-1)!.data) as { body: { type: string } };
  expect(live.body.type).toBe("settings.updated");
});

test("场景 28：断线期间的事件：带 Last-Event-ID 重连只补发漏掉的那些，Last-Event-ID 优先于 after", async () => {
  s = await Scenario.create({ http: true });
  const sc = s;
  const cookie = await pair(sc);
  const c1 = await Sse.open(sc, "/api/v1/events?after=0", { Cookie: cookie });
  await c1.untilEvent("synchronized");
  await bump(sc);
  const seen = sc.app.store.lastSequence();
  await c1.until(() => c1.eventIds().includes(seen));
  // 浏览器记住的是收到的最后一个 id。
  const lastId = c1.frames.filter((f) => f.id !== null).at(-1)!.id!;
  expect(Number(lastId)).toBe(seen);
  c1.close();

  // 断线期间又发生了几件事。
  for (let i = 0; i < 3; i++) await bump(sc);
  const now = sc.app.store.lastSequence();
  expect(now).toBeGreaterThan(seen);

  // EventSource 重连：带 Last-Event-ID（网址里还是 after=0）。
  const c2 = await Sse.open(sc, "/api/v1/events?after=0", { Cookie: cookie, "Last-Event-ID": lastId });
  await c2.untilEvent("synchronized");
  expect(c2.eventIds()).toEqual(Array.from({ length: now - seen }, (_, i) => seen + i + 1));
  expect(Number(c2.frames.find((f) => f.event === "synchronized")!.id)).toBe(now);
  // 再之后的事件实时到达，不重复。
  await bump(sc);
  const later = sc.app.store.lastSequence();
  await c2.until(() => c2.eventIds().includes(later));
  const ids = c2.eventIds();
  expect(new Set(ids).size).toBe(ids.length);
  expect(ids.at(-1)).toBe(later);
});

// Windows 没有 /dev/shm；1001 次 FULL 事务在并行磁盘负载下可超过默认 30 秒。
test("场景 28：漏掉正好 1000 条照常补发；超过 1000 条改发一条 resync（带最新序号），然后接实时", async () => {
  s = await scenarioOnRamDisk();
  const sc = s;
  const cookie = await pair(sc);

  // 断线期间发生了 1001 件事。
  const base = sc.app.store.lastSequence();
  await bumpUntil(sc, base, 1001);
  const last = sc.app.store.lastSequence();

  // 漏掉正好 1000 条：照常补发。
  const a = await Sse.open(sc, "/api/v1/events", { Cookie: cookie, "Last-Event-ID": String(base + 1) });
  await a.untilEvent("synchronized");
  expect(a.eventIds()).toEqual(Array.from({ length: 1000 }, (_, i) => base + 2 + i));
  expect(a.frames.some((f) => f.event === "resync")).toBe(false);
  a.close();

  // 漏掉 1001 条：不补发，改发 resync。
  const b = await Sse.open(sc, "/api/v1/events", { Cookie: cookie, "Last-Event-ID": String(base) });
  await b.untilEvent("resync");
  expect(b.eventIds()).toEqual([]);
  const resync = b.frames.find((f) => f.event === "resync")!;
  expect(Number(resync.id)).toBe(last);
  expect(JSON.parse(resync.data)).toEqual({ sequence: last });
  expect(b.frames.some((f) => f.event === "synchronized")).toBe(false);
  // resync 之后直接接实时事件。
  await bump(sc);
  const live = sc.app.store.lastSequence();
  await b.until(() => b.eventIds().includes(live));
  expect(b.eventIds()).toEqual(Array.from({ length: live - last }, (_, i) => last + i + 1));
  const resyncId = resync.id!;
  b.close();

  // 客户端重新拉读模型后从 resync 给的序号接着收：只补发之后的，然后 synchronized。
  const c = await Sse.open(sc, "/api/v1/events", { Cookie: cookie, "Last-Event-ID": resyncId });
  await c.untilEvent("synchronized");
  expect(c.eventIds()).toEqual(Array.from({ length: live - last }, (_, i) => last + i + 1));
  expect(c.frames.some((f) => f.event === "resync")).toBe(false);
}, 60_000);

test("场景 28：按流筛选：只收指定 Dot 的事件，补发和实时都一样", async () => {
  s = await Scenario.create({ http: true });
  const sc = s;
  const cookie = await pair(sc);
  const dotEvents = () => sc.app.store.eventsAfter(0, 1_000_000).filter((e) => e.streamKind === "dot" && e.streamId === sc.dotId).map((e) => e.sequence);
  expect(dotEvents().length).toBeGreaterThan(0);
  const c = await Sse.open(sc, `/api/v1/events?after=0&streams=dot:${sc.dotId}`, { Cookie: cookie });
  await c.untilEvent("synchronized");
  expect(c.eventIds()).toEqual(dotEvents());
  expect(Number(c.frames.find((f) => f.event === "synchronized")!.id)).toBe(sc.app.store.lastSequence());

  // 别的流的事件不推；这个 Dot 的推。
  await bump(sc);
  await sc.run("user", { type: "dot.update", payload: { dotId: sc.dotId, charter: "换个说法" } });
  const want = dotEvents().at(-1)!;
  await c.until(() => c.eventIds().includes(want));
  expect(c.eventIds()).toEqual(dotEvents());
  for (const f of c.frames.filter((x) => x.event === "event")) {
    const e = JSON.parse(f.data) as { streamKind: string; streamId: string };
    expect([e.streamKind, e.streamId]).toEqual(["dot", sc.dotId]);
  }
});

test("场景 28：事件流也要会话 Cookie 和正确的 Host；序号不合法返回 400", async () => {
  s = await Scenario.create({ http: true });
  const sc = s;
  const cookie = await pair(sc);
  const noCookie = await Sse.open(sc, "/api/v1/events?after=0");
  await noCookie.until(() => noCookie.ended);
  expect(noCookie.status).toBe(401);
  const badHost = await Sse.open(sc, "/api/v1/events?after=0", { Cookie: cookie, Host: "evil.example:80" });
  await badHost.until(() => badHost.ended);
  expect(badHost.status).toBe(403);
  const badId = await Sse.open(sc, "/api/v1/events", { Cookie: cookie, "Last-Event-ID": "abc" });
  await badId.until(() => badId.ended);
  expect(badId.status).toBe(400);
});
