// SPDX-License-Identifier: GPL-3.0-or-later
// 场景 165（m6-spec 11.4、5.8，不变量 11）：托盘通知的转发。用假托盘照托盘的做法起真的 main.ts。
// 事件的来源：Dot 用一个指到本机桩服务的自定义模型（不带密钥、桩服务一律回 400），收到消息就出错，平台发 dot_error 通知
// （"Dot 出状况"一类，默认开着）。不调任何模型，不联网。
// - 没有网页会话的事件流：转给托盘，标题"种类 · Dot 名"、正文一行；点气泡去那个 Dot 的页面；
// - 10 秒内多条：第一条马上发，后面的合成一条"还有 N 条，打开 OpenDots 查看"，点了去收件箱；
// - 开了"只显示种类"（settings.notify.kindOnly）：正文是 null；
// - 有网页连着（网页会话的事件流开着）：不转（网页弹），网页关了以后也不补；
// - 重启以后：库里已有的未读通知不重弹；新出的照转（"只显示种类"照旧）；网页从头补发事件（回放）也不转。
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import type { Settings } from "@opendots/contracts";
import { afterEach, expect, test } from "vitest";
import { FakeTray, seedWebSession, trayWebClient, type TrayRun, type TrayWebCall } from "../src/index.ts";

const linux = process.platform === "linux";

let tray: FakeTray | null = null;
let stub: Server | null = null;
afterEach(async () => {
  await tray?.close();
  tray = null;
  if (stub) await new Promise<void>((r) => stub!.close(() => r()));
  stub = null;
});

/** 本机的桩：什么请求都回 400（不是可以重试的错，Dot 一次就出错）。 */
async function startStub(): Promise<{ baseUrl: string; hits: () => number }> {
  let hits = 0;
  const s = createServer((req, res) => {
    hits++;
    req.resume();
    res.writeHead(400, { "content-type": "application/json" });
    res.end(JSON.stringify({ error: { message: "stub: this model is not available", type: "invalid_request_error", code: "model_not_found" } }));
  });
  await new Promise<void>((r) => s.listen(0, "127.0.0.1", () => r()));
  stub = s;
  return { baseUrl: `http://127.0.0.1:${(s.address() as AddressInfo).port}/v1`, hits: () => hits };
}

function portOf(run: TrayRun): number {
  return Number(new URL(run.lastState()!.url!).port);
}

async function openRun(t: FakeTray): Promise<TrayRun> {
  const run = t.launch();
  await run.waitFor("hello");
  run.hello();
  await run.waitForState((s) => s.phase === "open", { label: "state.phase 是 open" });
  return run;
}

/** 托盘"打开"一次，等 open.url：stdout 是按顺序的，之前写出的 notify 都已经收到了。 */
async function openUrl(run: TrayRun, notifyId?: string): Promise<string> {
  const from = run.messages.length;
  run.send(notifyId ? { t: "open", notifyId } : { t: "open" });
  return (await run.waitFor("open.url", () => true, { from })).url;
}

async function createDot(web: TrayWebCall, name: string, baseUrl: string): Promise<{ id: string; name: string }> {
  const res = await web("POST", "/dots", { name, model: { provider: "od-stub", modelId: "stub-400", baseUrl } });
  expect(res.status, await res.clone().text()).toBe(200);
  return { id: ((await res.json()) as { result: { dotId: string } }).result.dotId, name };
}

async function say(web: TrayWebCall, dotId: string): Promise<void> {
  const res = await web("POST", `/dots/${encodeURIComponent(dotId)}/messages`, { text: "你好" });
  expect(res.status, await res.clone().text()).toBe(200);
}

/** 网页会话的事件流（开着就是"有网页连着"）；读到满足条件的事件为止。 */
async function openWebStream(port: number, cookie: string) {
  const ac = new AbortController();
  const res = await fetch(`http://127.0.0.1:${port}/api/v1/events`, { headers: { cookie }, signal: ac.signal });
  expect(res.status).toBe(200);
  const reader = res.body!.getReader();
  const decoder = new TextDecoder();
  let text = "";
  return {
    async until(pred: (e: { body: { type: string; payload: Record<string, unknown> } }) => boolean): Promise<void> {
      for (;;) {
        let end: number;
        while ((end = text.indexOf("\n\n")) >= 0) {
          const block = text.slice(0, end);
          text = text.slice(end + 2);
          const lines = block.split("\n");
          if (!lines.includes("event: event")) continue;
          const data = lines.filter((l) => l.startsWith("data: ")).map((l) => l.slice(6)).join("\n");
          if (pred(JSON.parse(data))) return;
        }
        const { value, done } = await reader.read();
        if (done) throw new Error("事件流断了");
        text += decoder.decode(value, { stream: true });
      }
    },
    close() {
      ac.abort();
    },
  };
}

test.runIf(linux)("场景 165：没有网页时转给托盘、网页连着不转、回放不转、10 秒内合成一条、只显示种类不带正文；重启以后", async () => {
  tray = new FakeTray();
  const { cookie } = await seedWebSession(tray);
  const model = await startStub();
  const run = await openRun(tray);
  const port = portOf(run);
  const web = trayWebClient(port, cookie);
  const dots: { id: string; name: string }[] = [];
  for (let i = 1; i <= 7; i++) dots.push(await createDot(web, `桩 ${i} 号`, model.baseUrl));
  await openUrl(run);
  expect(run.of("notify")).toEqual([]);

  // 没有网页连着：转给托盘
  let from = run.messages.length;
  await say(web, dots[0]!.id);
  const first = await run.waitFor("notify", () => true, { from });
  expect(first).toEqual({ t: "notify", id: first.id, title: `Dot 出错 · ${dots[0]!.name}`, body: `${dots[0]!.name} 出错了` });
  expect(await openUrl(run, first.id)).toBe(`http://127.0.0.1:${port}/#/dots/${encodeURIComponent(dots[0]!.id)}`);

  // 10 秒内又来三条：到 10 秒时合成一条
  from = run.messages.length;
  for (const d of dots.slice(1, 4)) await say(web, d.id);
  const merged = await run.waitFor("notify", () => true, { from, timeoutMs: 30_000 });
  expect(merged).toEqual({ t: "notify", id: merged.id, title: "OpenDots", body: "还有 3 条，打开 OpenDots 查看" });
  expect(await openUrl(run, merged.id)).toBe(`http://127.0.0.1:${port}/#/inbox`);
  expect(run.of("notify")).toHaveLength(2);
  // 三条都真的进了库（是合成的，不是丢了）
  const unread = (await (await web("GET", "/notifications?status=unread")).json()) as { items: { kind: string; dotId: string | null }[] };
  for (const d of dots.slice(0, 4)) expect(unread.items.some((n) => n.kind === "dot_error" && n.dotId === d.id)).toBe(true);

  // 只显示种类：正文是 null
  const settings = (await (await web("GET", "/settings")).json()) as Settings;
  const patched = await web("PATCH", "/settings", { patch: { notify: { ...settings.notify, kindOnly: true } } });
  expect(patched.status, await patched.clone().text()).toBe(200);
  from = run.messages.length;
  await say(web, dots[4]!.id);
  const kindOnly = await run.waitFor("notify", () => true, { from, timeoutMs: 30_000 });
  expect(kindOnly).toEqual({ t: "notify", id: kindOnly.id, title: `Dot 出错 · ${dots[4]!.name}`, body: null });

  // 有网页连着：不转；网页关了以后也不补
  const stream = await openWebStream(port, cookie);
  from = run.messages.length;
  await say(web, dots[5]!.id);
  await stream.until((e) => e.body.type === "notification.updated" && e.body.payload.kind === "dot_error" && e.body.payload.dotId === dots[5]!.id);
  await openUrl(run);
  expect(run.messages.slice(from).filter((m) => m.t === "notify")).toEqual([]);
  stream.close();
  run.send({ t: "shutdown", reason: "user" });
  expect((await run.waitExit()).code).toBe(0);
  expect(run.of("notify")).toHaveLength(3);
  expect(run.nonProtocol).toEqual([]);

  // 重启以后：未读的那几条不重弹；新出的照转（只显示种类照旧）；网页从头补发事件也不转
  const again = await openRun(tray);
  const port2 = portOf(again);
  const web2 = trayWebClient(port2, cookie);
  await openUrl(again);
  expect(again.of("notify")).toEqual([]);
  await say(web2, dots[6]!.id);
  const fresh = await again.waitFor("notify", () => true, { timeoutMs: 30_000 });
  expect(fresh).toEqual({ t: "notify", id: fresh.id, title: `Dot 出错 · ${dots[6]!.name}`, body: null });
  expect(await openUrl(again, fresh.id)).toBe(`http://127.0.0.1:${port2}/#/dots/${encodeURIComponent(dots[6]!.id)}`);
  // 网页从 0 开始补发：上一轮的、这一轮的通知事件都在里面，托盘那边一条都不多
  const replay = await openWebStream(port2, cookie);
  await replay.until((e) => e.body.type === "notification.updated" && e.body.payload.dotId === dots[0]!.id);
  await replay.until((e) => e.body.type === "notification.updated" && e.body.payload.dotId === dots[6]!.id);
  replay.close();
  await openUrl(again);
  expect(again.of("notify")).toHaveLength(1);
  again.closeStdin();
  expect((await again.waitExit()).code).toBe(0);
  expect(again.nonProtocol).toEqual([]);
}, 180_000);
