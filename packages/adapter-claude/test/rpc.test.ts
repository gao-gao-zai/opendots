// SPDX-License-Identifier: GPL-3.0-or-later
// runner 协议的客户端：每一行、每个结果、每条通知都校验（m4-spec 5.1）。
import { describe, expect, it } from "vitest";
import { RunnerClosedError, RunnerProtocolError, RunnerRpc, RunnerRpcError } from "../src/rpc.ts";

function pipe() {
  const written: string[] = [];
  let stdout: ((c: string) => void) | null = null;
  let exit!: (v: { code: number | null; signal: string | null }) => void;
  const exited = new Promise<{ code: number | null; signal: string | null }>((r) => (exit = r));
  const notes: [string, unknown][] = [];
  const errors: string[] = [];
  const rpc = new RunnerRpc(
    { write: (d) => written.push(d), onStdout: (l) => (stdout = l), exited },
    { onNotification: (m, p) => notes.push([m, p]), onProtocolError: (m) => errors.push(m) },
  );
  return { rpc, written, send: (s: string) => stdout!(s), exit, notes, errors };
}

const item = {
  id: "itm:claude:agt_1:x",
  nativeId: "x",
  type: "assistant_message",
  status: "completed",
  text: "hi",
  command: null,
  cwd: null,
  exitCode: null,
  output: null,
  files: null,
  requestId: null,
};

describe("RunnerRpc", () => {
  it("请求带 jsonrpc 2.0；结果按方法校验", async () => {
    const t = pipe();
    const p = t.rpc.request("turn.steer", { turnId: "t", text: "x", uuid: "u" });
    expect(JSON.parse(t.written[0]!)).toEqual({ jsonrpc: "2.0", id: 1, method: "turn.steer", params: { turnId: "t", text: "x", uuid: "u" } });
    t.send('{"jsonrpc":"2.0","id":1,"result":"steered"}\n');
    expect(await p).toBe("steered");

    const bad = t.rpc.request("turn.steer", { turnId: "t", text: "x", uuid: "u2" });
    t.send('{"jsonrpc":"2.0","id":2,"result":"maybe"}\n');
    await expect(bad).rejects.toBeInstanceOf(RunnerProtocolError);

    const err = t.rpc.request("request.respond", { requestId: "r", response: { kind: "decision", optionId: "allow" } });
    t.send('{"jsonrpc":"2.0","id":3,"error":{"code":-32005,"message":"不在等了"}}\n');
    const e = await err.catch((x: unknown) => x);
    expect(e).toBeInstanceOf(RunnerRpcError);
    expect((e as RunnerRpcError).code).toBe(-32005);
  });

  it("通知校验：event 按 AgentEvent（补默认值），不合格的丢掉并记下", () => {
    const t = pipe();
    t.send(`${JSON.stringify({ jsonrpc: "2.0", method: "event", params: { type: "usage.updated", contextTokens: 1, isEstimate: false, totalTokens: 2, window: null } })}\n`);
    t.send(`${JSON.stringify({ jsonrpc: "2.0", method: "event", params: { type: "item.updated", turnId: null, item } })}\n`);
    t.send(`${JSON.stringify({ jsonrpc: "2.0", method: "event", params: { type: "item.updated", turnId: null, item: { ...item, status: "weird" } } })}\n`);
    t.send(`${JSON.stringify({ jsonrpc: "2.0", method: "output", params: { itemId: "i", kind: "assistant_text", chunk: "a" } })}\n`);
    t.send(`${JSON.stringify({ jsonrpc: "2.0", method: "telemetry", params: {} })}\n`);
    t.send("not json\n");
    t.send(`${JSON.stringify({ id: 9, result: null })}\n`);
    t.send(`${JSON.stringify({ jsonrpc: "2.0", id: 99, result: null })}\n`);
    expect(t.notes.map(([m]) => m)).toEqual(["event", "event", "output"]);
    expect(t.notes[0]![1]).toMatchObject({ type: "usage.updated", costUsd: null });
    expect(t.errors).toHaveLength(5);
    expect(t.errors[0]).toContain("通知 event 的参数不对");
  });

  it("一行分几块到、几行一块到都行；退出时最后一行没有换行也处理，挂着的调用失败", async () => {
    const t = pipe();
    const a = t.rpc.request("turn.interrupt", { turnId: "t" });
    const b = t.rpc.request("session.close", {});
    const c = t.rpc.request("turn.start", { turnId: "t", text: "x", uuid: "u" });
    t.send('{"jsonrpc":"2.0","id":1,');
    t.send('"result":null}\n{"jsonrpc":"2.0","id":2,"result":null}');
    expect(await a).toBeNull();
    t.exit({ code: 0, signal: null });
    expect(await b).toBeNull();
    await expect(c).rejects.toBeInstanceOf(RunnerClosedError);
    expect(t.rpc.isClosed).toBe(true);
    await expect(t.rpc.request("turn.interrupt", { turnId: "t" })).rejects.toBeInstanceOf(RunnerClosedError);
  });
});
