// SPDX-License-Identifier: GPL-3.0-or-later
import { createServer } from "node:net";
import { describe, expect, it } from "vitest";
import { PairingManager } from "./auth.ts";
import { createHttpApp } from "./app.ts";
import { startHttpServer } from "./server.ts";
import { FakeClock, FakeFeed, FakeReadStore, FakeSessions, FakeSink, FakeVault, ManualScheduler, SseReader } from "./test-helpers.ts";

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const s = createServer();
    s.once("error", reject);
    s.listen(0, "127.0.0.1", () => {
      const addr = s.address();
      const port = typeof addr === "object" && addr ? addr.port : 0;
      s.close(() => resolve(port));
    });
  });
}

describe("startHttpServer", () => {
  it("监听 127.0.0.1，配对、读写、SSE 都能走通，关闭时断开长连接", async () => {
    const port = await freePort();
    const clock = new FakeClock();
    const store = new FakeReadStore();
    const feed = new FakeFeed();
    // 连接断开后 node-server 会取消响应流，SSE 随之退订；等这个信号，不轮询
    let unsubscribed!: () => void;
    const gone = new Promise<void>((r) => (unsubscribed = r));
    const subscribe = feed.subscribe.bind(feed);
    feed.subscribe = (l) => {
      const off = subscribe(l);
      return () => {
        off();
        unsubscribed();
      };
    };
    const sink = new FakeSink();
    const pairing = new PairingManager({ port, clock });
    const app = createHttpApp({
      sink,
      feed,
      output: feed,
      store,
      clock,
      ids: { newId: (k) => `${k}_1` },
      vault: new FakeVault(),
      sessions: new FakeSessions(),
      pairing,
      systemInfo: async () => {
        throw new Error("not used");
      },
      port,
      readTextFile: async () => "",
      scheduler: new ManualScheduler(),
    });
    const server = await startHttpServer(app, port);
    expect(server.port).toBe(port);
    const base = `http://127.0.0.1:${port}`;
    try {
      const paired = await fetch(pairing.issue(), { redirect: "manual" });
      expect(paired.status).toBe(302);
      const cookie = (paired.headers.get("set-cookie") ?? "").split(";")[0] ?? "";
      expect(cookie).toMatch(/^od_session=/);

      expect((await fetch(`${base}/api/v1/settings`)).status).toBe(401);
      const settings = await fetch(`${base}/api/v1/settings`, { headers: { Cookie: cookie } });
      expect(settings.status).toBe(200);

      const post = await fetch(`${base}/api/v1/agents/ag_1/interrupt`, {
        method: "POST",
        headers: { Cookie: cookie, Origin: base, "Content-Type": "application/json" },
        body: JSON.stringify({ commandId: "c-1" }),
      });
      expect(post.status).toBe(200);
      expect(sink.last?.body).toEqual({ type: "agent.interrupt", payload: { agentId: "ag_1" } });

      const sseRes = await fetch(`${base}/api/v1/events`, { headers: { Cookie: cookie } });
      expect(sseRes.status).toBe(200);
      if (!sseRes.body) throw new Error("没有响应体");
      const sse = new SseReader(sseRes.body);
      expect((await sse.frames(1))[0]?.event).toBe("synchronized");
      const e = store.append({ type: "timer.skipped", payload: { commandType: "a", objectId: "b", reason: "c" } });
      feed.publish(e);
      expect((await sse.frames(1))[0]).toMatchObject({ event: "event", id: "1" });

      // 端口被占用时报错
      await expect(startHttpServer(app, port)).rejects.toThrow(/EADDRINUSE/);
    } finally {
      await server.close();
    }
    await gone;
    expect(feed.listeners.size).toBe(0);
  });
});
