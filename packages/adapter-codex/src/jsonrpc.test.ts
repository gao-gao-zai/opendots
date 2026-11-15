// SPDX-License-Identifier: GPL-3.0-or-later
import { describe, expect, it } from "vitest";
import { JsonRpcConnection, RpcClosedError, RpcError, type InboundNotification, type InboundRequest, type RpcTransport } from "./jsonrpc.ts";

type ExitInfo = { code: number | null; signal: string | null };

function fake(opts: { failWrite?: boolean } = {}) {
  const written: string[] = [];
  let listener: (c: string) => void = () => {};
  let resolveExit!: (i: ExitInfo) => void;
  const transport: RpcTransport = {
    write: (d) => {
      if (opts.failWrite) throw new Error("EPIPE");
      written.push(d);
    },
    onStdout: (l) => void (listener = l),
    exited: new Promise<ExitInfo>((r) => (resolveExit = r)),
  };
  return {
    transport,
    push: (c: string) => listener(c),
    exit: (i: ExitInfo = { code: 0, signal: null }) => resolveExit(i),
    frames: () => written.join("").split("\n").filter((l) => l !== "").map((l) => JSON.parse(l) as Record<string, unknown>),
    raw: written,
  };
}

function handlers() {
  const notes: InboundNotification[] = [];
  const reqs: InboundRequest[] = [];
  const errors: string[] = [];
  return {
    notes,
    reqs,
    errors,
    h: {
      onNotification: (n: InboundNotification) => void notes.push(n),
      onRequest: (r: InboundRequest) => void reqs.push(r),
      onProtocolError: (m: string) => void errors.push(m),
    },
  };
}

describe("JsonRpcConnection", () => {
  it("编号从 1 递增，没有参数时不写 params，不带 jsonrpc 字段", async () => {
    const f = fake();
    const c = new JsonRpcConnection(f.transport);
    const a = c.request("initialize", { clientInfo: { name: "opendots", title: null, version: "0.1.0" }, capabilities: null });
    const b = c.request("windowsSandbox/readiness", undefined);
    c.notify("initialized");
    expect(f.raw.every((l) => l.endsWith("\n"))).toBe(true);
    expect(f.frames()).toEqual([
      { id: 1, method: "initialize", params: { clientInfo: { name: "opendots", title: null, version: "0.1.0" }, capabilities: null } },
      { id: 2, method: "windowsSandbox/readiness" },
      { method: "initialized" },
    ]);
    f.push('{"id":2,"result":{"status":"ready"}}\n{"id":1,"result":{"userAgent":"x"}}\n');
    expect(await b).toEqual({ status: "ready" });
    expect(await a).toEqual({ userAgent: "x" });
  });

  it("按行缓冲：拆开的帧、CRLF、空行", async () => {
    const f = fake();
    const t = handlers();
    const c = new JsonRpcConnection(f.transport, t.h);
    const p = c.request("thread/unsubscribe", { threadId: "t" });
    f.push('{"method":"warn');
    f.push('ing","params":{"message":"a"}}\r\n\n{"id":1,');
    expect(t.notes).toEqual([{ method: "warning", params: { message: "a" } }]);
    f.push('"result":{"status":"unsubscribed"}}\n');
    expect(await p).toEqual({ status: "unsubscribed" });
    expect(t.errors).toEqual([]);
  });

  it("错误响应以 RpcError 失败，带上 code 和 data", async () => {
    const f = fake();
    const c = new JsonRpcConnection(f.transport);
    const p = c.request("turn/steer", { threadId: "t", input: [], expectedTurnId: "x" });
    f.push('{"id":1,"error":{"code":-32600,"message":"cannot steer a compact turn","data":{"codexErrorInfo":{"activeTurnNotSteerable":{"turnKind":"compact"}}}}}\n');
    const e = await p.catch((x: unknown) => x);
    expect(e).toBeInstanceOf(RpcError);
    expect(e).toMatchObject({ code: -32600, message: "cannot steer a compact turn", data: { codexErrorInfo: { activeTurnNotSteerable: { turnKind: "compact" } } } });
  });

  it("onResult 在同一块里后面的通知之前同步执行；抛错让调用失败", async () => {
    const f = fake();
    const order: string[] = [];
    const c = new JsonRpcConnection(f.transport, { onNotification: (n) => void order.push(n.method) });
    const ok = c.request("thread/unsubscribe", { threadId: "t" }, { onResult: () => void order.push("result") });
    const bad = c.request("thread/unsubscribe", { threadId: "t" }, {
      onResult: () => {
        throw new Error("坏的响应");
      },
    });
    f.push('{"id":1,"result":{"status":"unsubscribed"}}\n{"method":"turn/started","params":{}}\n{"id":2,"result":{"status":"unsubscribed"}}\n');
    expect(order).toEqual(["result", "turn/started"]);
    await ok;
    await expect(bad).rejects.toThrow("坏的响应");
  });

  it("服务端请求：交给 onRequest，回复和错误的格式", () => {
    const f = fake();
    const t = handlers();
    const c = new JsonRpcConnection(f.transport, t.h);
    f.push('{"id":0,"method":"item/tool/call","params":{"x":1}}\n{"id":"s-1","method":"attestation/generate"}\n');
    expect(t.reqs).toEqual([
      { id: 0, method: "item/tool/call", params: { x: 1 } },
      { id: "s-1", method: "attestation/generate", params: undefined },
    ]);
    c.respond(0, { decision: "accept" });
    c.respondError("s-1", -32601, "nope");
    c.respondError(7, -32603, "bad", { why: 1 });
    expect(f.frames()).toEqual([
      { id: 0, result: { decision: "accept" } },
      { id: "s-1", error: { code: -32601, message: "nope" } },
      { id: 7, error: { code: -32603, message: "bad", data: { why: 1 } } },
    ]);
  });

  it("解析不了的行、对不上的响应、不认识的报文都报给 onProtocolError，不影响后面的帧", () => {
    const f = fake();
    const t = handlers();
    new JsonRpcConnection(f.transport, t.h);
    f.push('not json\n[1,2]\n{"id":99,"result":{}}\n{"foo":1}\n{"method":"warning","params":null}\n');
    expect(t.errors).toEqual(["无法解析的行", "不是 JSON 对象", "对不上的响应", "不认识的报文"]);
    expect(t.notes).toEqual([{ method: "warning", params: null }]);
  });

  it("进程退出：先处理没有换行的最后一行，再让挂起的调用失败；之后的调用立即失败", async () => {
    const f = fake();
    const t = handlers();
    const c = new JsonRpcConnection(f.transport, t.h);
    const p = c.request("thread/unsubscribe", { threadId: "t" });
    f.push('{"method":"warning","params":{"message":"bye"}}');
    expect(t.notes).toEqual([]);
    f.exit({ code: 1, signal: null });
    await expect(p).rejects.toBeInstanceOf(RpcClosedError);
    expect(await c.closed).toEqual({ code: 1, signal: null });
    expect(t.notes).toEqual([{ method: "warning", params: { message: "bye" } }]);
    expect(c.isClosed).toBe(true);
    await expect(c.request("thread/unsubscribe", { threadId: "t" })).rejects.toBeInstanceOf(RpcClosedError);
    c.notify("initialized");
    c.respond(1, {});
    expect(f.frames()).toHaveLength(1);
    f.push('{"method":"late"}\n');
    expect(t.notes).toHaveLength(1);
  });

  it("写入失败时调用以 RpcClosedError 失败", async () => {
    const f = fake({ failWrite: true });
    const t = handlers();
    const c = new JsonRpcConnection(f.transport, t.h);
    await expect(c.request("thread/unsubscribe", { threadId: "t" })).rejects.toThrow("写入 codex app-server 失败");
    expect(t.errors).toEqual(["写入失败"]);
  });
});
