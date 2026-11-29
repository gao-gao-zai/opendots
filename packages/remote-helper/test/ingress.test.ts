// SPDX-License-Identifier: GPL-3.0-or-later
// 助手的转发端口（m7-spec 5.1、4.3 第 1 步）：只听 127.0.0.1、避开禁用端口、每条 TCP 连接一个偶数通道、
// 两边照转字节（含半关闭和重置）、≤ 32 条、握手前来的直接关、收尾时先关监听再交给进程管理。
// 本机和助手两头接在内存里的流上；TCP 是真的（只连服务器自己的 127.0.0.1，就是本机的 127.0.0.1）。
import { once } from "node:events";
import { connect, type Socket } from "node:net";
import { PassThrough } from "node:stream";
import { afterEach, describe, expect, it } from "vitest";
import { IngressForwarder, ingressPortOk } from "../src/forward/ingress.ts";
import { type Channel, helperHelloSchema, Mux } from "../src/protocol/index.ts";
import { createHelperRuntime } from "../src/runtime.ts";
import { localHello, NONCE } from "./fixtures.ts";
import { connectLocal } from "./local-end.ts";
import { isLinux, randHex, Reaper, testFacts, waitFor } from "./proc-fixtures.ts";

const reaper = new Reaper();
const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const c of cleanups.splice(0).reverse()) await c();
  reaper.cleanup();
});

async function start(o: { portOk?: (p: number) => boolean } = {}) {
  const root = reaper.tmp("odr-ingress-");
  const instanceId = randHex();
  const stdin = new PassThrough();
  const stdout = new PassThrough();
  const logs: string[] = [];
  const { helper, service, ingress } = createHelperRuntime({
    root,
    instanceId,
    nonce: NONCE,
    input: stdin,
    output: stdout,
    log: (l) => logs.push(l),
    facts: async () => testFacts(),
    heartbeat: null,
    process: { force: "pgroup", killWaitMs: 2000, lockTermWaitMs: 200 },
    ...(o.portOk ? { ingressPortOk: o.portOk } : {}),
  });
  const local = connectLocal(stdout, stdin);
  const opened: Channel[] = [];
  local.mux.on("open", (ch) => opened.push(ch));
  const got = once(local.mux, "hello");
  local.mux.sendHello(localHello({ instanceId }));
  const hello = helperHelloSchema.parse((await got)[0]);
  const stop = async (): Promise<void> => {
    stdin.end();
    await helper.done;
  };
  cleanups.push(stop);
  return { helper, service, ingress, local, hello, opened, logs, stop };
}

function tcp(port: number): Promise<Socket> {
  return new Promise((resolve, reject) => {
    const s = connect({ host: "127.0.0.1", port, allowHalfOpen: true });
    s.once("connect", () => resolve(s));
    s.once("error", reject);
    cleanups.push(() => void s.destroy());
  });
}

function collect(stream: import("node:stream").Readable): Promise<string> {
  return new Promise((resolve, reject) => {
    let out = "";
    stream.on("data", (b: Buffer) => (out += b.toString()));
    stream.on("end", () => resolve(out));
    stream.on("error", reject);
  });
}

/** 服务器那头关了这条连接（读到 FIN 或整条关了）。 */
function closed(s: Socket): Promise<void> {
  if (s.readableEnded || s.closed) return Promise.resolve();
  s.resume();
  return new Promise((r) => {
    s.once("end", () => r());
    s.once("close", () => r());
  });
}

describe.runIf(isLinux)("转发端口（5.1）", () => {
  it("端口报在 HELLO 里，只听 127.0.0.1，不在禁用表里", async () => {
    const t = await start();
    expect(t.hello.forwardPort).toBe(t.ingress.port);
    expect(ingressPortOk(t.hello.forwardPort!)).toBe(true);
    expect(t.ingress.listening).toBe(true);
    const s = await tcp(t.hello.forwardPort!);
    expect(s.remoteAddress).toBe("127.0.0.1");
  });

  it("选到不能用的端口就换一个", async () => {
    const seen: number[] = [];
    const t = await start({ portOk: (p) => (seen.push(p), seen.length > 2) });
    expect(seen).toHaveLength(3);
    expect(t.hello.forwardPort).toBe(seen[2]);
    expect(t.logs.filter((l) => l.includes("换一个"))).toHaveLength(2);
  });

  it("一直选到不能用的：握手失败，不回 HELLO", async () => {
    const stdin = new PassThrough();
    const stdout = new PassThrough();
    const instanceId = randHex();
    const { helper } = createHelperRuntime({
      root: reaper.tmp("odr-ingress-"),
      instanceId,
      nonce: NONCE,
      input: stdin,
      output: stdout,
      log: () => {},
      facts: async () => testFacts(),
      heartbeat: null,
      process: { force: "pgroup", killWaitMs: 2000, lockTermWaitMs: 200 },
      ingressPortOk: () => false,
    });
    const local = connectLocal(stdout, stdin);
    let hellos = 0;
    local.mux.on("hello", () => hellos++);
    local.mux.sendHello(localHello({ instanceId }));
    const reason = await helper.done;
    expect(reason).toMatchObject({ kind: "closed", message: "握手失败" });
    expect(hellos).toBe(0);
  });

  it("每条连接一个偶数通道，两边照转字节，半关闭照传", async () => {
    const t = await start();
    const s = await tcp(t.hello.forwardPort!);
    await waitFor(() => t.opened.length === 1);
    const ch = t.opened[0]!;
    expect(ch.id % 2).toBe(0);
    expect(ch.kind).toBe("ingress");
    const fromServer = collect(ch);
    const fromLocal = collect(s);
    // 大于一个通道的初始额度，走流量控制
    const big = "x".repeat(600 * 1024);
    s.end(`GET /mcp HTTP/1.1\r\n\r\n${big}`);
    expect(await fromServer).toBe(`GET /mcp HTTP/1.1\r\n\r\n${big}`);
    ch.end("HTTP/1.1 404 Not Found\r\n\r\n");
    expect(await fromLocal).toBe("HTTP/1.1 404 Not Found\r\n\r\n");
    await closed(s);
    await waitFor(() => t.ingress.connectionCount === 0 && t.helper.mux.channelCount.ingress === 0);
    // 第二条连接换一个通道编号
    await tcp(t.hello.forwardPort!);
    await waitFor(() => t.opened.length === 2);
    expect(t.opened[1]!.id).toBeGreaterThan(ch.id);
    expect(t.opened[1]!.id % 2).toBe(0);
  });

  it("本机重置通道：服务器上的 TCP 连接断掉；TCP 连接断了：本机的通道被重置", async () => {
    const t = await start();
    const a = await tcp(t.hello.forwardPort!);
    await waitFor(() => t.opened.length === 1);
    t.opened[0]!.reset("本机不要了");
    await closed(a);

    const b = await tcp(t.hello.forwardPort!);
    await waitFor(() => t.opened.length === 2);
    const chB = t.opened[1]!;
    const err = new Promise<Error | undefined>((r) => chB.once("close", () => r(chB.errored ?? undefined)));
    b.resetAndDestroy();
    expect((await err)?.message).toMatch(/通道被对方重置：服务器上的转发连接(出错|断了)/);
    await waitFor(() => t.ingress.connectionCount === 0);
  });

  it("转发通道最多 32 个，超了直接关新连接", async () => {
    const t = await start();
    const port = t.hello.forwardPort!;
    for (let i = 0; i < 32; i++) await tcp(port);
    await waitFor(() => t.opened.length === 32);
    const extra = await tcp(port);
    await closed(extra);
    expect(t.opened).toHaveLength(32);
    expect(t.logs.some((l) => l.includes("不收新的转发连接"))).toBe(true);
    // 关掉一条，又能连
    t.opened[0]!.reset("腾一个");
    await waitFor(() => t.ingress.connectionCount === 31);
    await tcp(port);
    await waitFor(() => t.opened.length === 33);
  });

  it("断线收尾：先关监听和转发连接，再交给进程管理", async () => {
    const t = await start();
    const port = t.hello.forwardPort!;
    const s = await tcp(port);
    await waitFor(() => t.opened.length === 1);
    const order: string[] = [];
    const orig = t.service.shutdown.bind(t.service);
    t.service.shutdown = async () => {
      order.push(`进程管理收尾时还在监听：${t.ingress.listening}，还开着的转发连接 ${t.ingress.connectionCount}`);
      return orig();
    };
    await t.stop();
    expect(order).toEqual(["进程管理收尾时还在监听：false，还开着的转发连接 0"]);
    await closed(s);
    await expect(tcp(port)).rejects.toMatchObject({ code: "ECONNREFUSED" });
  });
});

describe.runIf(isLinux)("IngressForwarder 单独用", () => {
  it("握手完成前来的连接直接关；关了以后不再开", async () => {
    const l2h = new PassThrough();
    const h2l = new PassThrough();
    const mux = new Mux({ role: "helper", input: l2h, output: h2l, heartbeat: null });
    cleanups.push(() => mux.close());
    const logs: string[] = [];
    const f = new IngressForwarder({ log: (l) => logs.push(l) });
    cleanups.push(() => f.close());
    const port = await f.start();
    expect(await f.start()).toBe(port);
    // 还没 attach
    await closed(await tcp(port));
    // attach 了，但还没发 HELLO
    f.attach(mux);
    await closed(await tcp(port));
    expect(logs.some((l) => l.includes("握手还没完成"))).toBe(true);
    expect(mux.channelCount.ingress).toBe(0);
    await f.close();
    expect(f.listening).toBe(false);
    await expect(f.start()).rejects.toThrow(/已经关了/);
  });
});
