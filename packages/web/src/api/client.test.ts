// SPDX-License-Identifier: GPL-3.0-or-later
import { describe, expect, it } from "vitest";
import { ApiRequestError, createApiClient } from "./client.ts";

interface Call {
  url: string;
  init: RequestInit | undefined;
}

function fakeFetch(responses: Response[]) {
  const calls: Call[] = [];
  const fn = (async (url: string, init?: RequestInit) => {
    calls.push({ url, init });
    const r = responses.shift();
    if (!r) throw new TypeError("fetch failed");
    return r;
  }) as unknown as typeof fetch;
  return { fn, calls };
}

const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

describe("createApiClient", () => {
  it("GET 带查询参数，空值不带", async () => {
    const f = fakeFetch([json(200, { items: [] })]);
    const api = createApiClient({ fetch: f.fn });
    await api.get("/agents", { dotId: "dot_1", status: undefined, workOrderId: "" });
    expect(f.calls[0]!.url).toBe("/api/v1/agents?dotId=dot_1");
  });

  it("命令请求体带 commandId；DELETE 放在 Idempotency-Key 头里", async () => {
    const f = fakeFetch([json(200, { commandId: "c1", sequence: 9 }), json(200, { commandId: "c2", sequence: 10 })]);
    const ids = ["c1", "c2"];
    const api = createApiClient({ fetch: f.fn, newCommandId: () => ids.shift()! });
    const res = await api.command("POST", "/dots/dot_1/messages", { text: "hi" });
    expect(res).toEqual({ commandId: "c1", sequence: 9 });
    expect(JSON.parse(String(f.calls[0]!.init!.body))).toEqual({ text: "hi", commandId: "c1" });
    expect(f.calls[0]!.init!.method).toBe("POST");
    await api.command("DELETE", "/workspaces/ws_1");
    const init = f.calls[1]!.init!;
    expect(init.method).toBe("DELETE");
    expect(init.body).toBeUndefined();
    expect((init.headers as Record<string, string>)["idempotency-key"]).toBe("c2");
  });

  it("错误按统一格式解析；401 通知调用方", async () => {
    let unauthorized = 0;
    const f = fakeFetch([
      json(409, { error: { code: "invalid_state", message: "Agent 正在停止", details: { status: "stopping" } } }),
      new Response("nope", { status: 401 }),
    ]);
    const api = createApiClient({ fetch: f.fn, onUnauthorized: () => unauthorized++ });
    const e1 = await api.command("POST", "/agents/ag_1/messages", { text: "x" }).catch((e: unknown) => e);
    expect(e1).toBeInstanceOf(ApiRequestError);
    expect(e1).toMatchObject({ status: 409, code: "invalid_state", message: "Agent 正在停止", details: { status: "stopping" } });
    const e2 = await api.get("/system").catch((e: unknown) => e);
    expect(e2).toMatchObject({ status: 401, code: "unauthorized" });
    expect(unauthorized).toBe(1);
  });

  it("显式重试使用原命令编号，不受业务正文里的编号影响", async () => {
    const f = fakeFetch([json(200, { commandId: "same", sequence: 1 })]);
    const api = createApiClient({ fetch: f.fn, newCommandId: () => "other" });
    await api.command("POST", "/goals", { title: "目标", commandId: "in-body" }, "same");
    expect(JSON.parse(String(f.calls[0]!.init!.body))).toEqual({ title: "目标", commandId: "same" });
  });

  it("连不上服务", async () => {
    const api = createApiClient({ fetch: fakeFetch([]).fn });
    await expect(api.get("/system")).rejects.toMatchObject({ status: 0, code: "network" });
  });
});
