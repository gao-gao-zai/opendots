// SPDX-License-Identifier: GPL-3.0-or-later
// 关口中间件（http/gate.ts，m5-spec 9.9、10.8）：关口没开时命令回 423/503、外部程序在认证之前就挡、豁免的路径照常，
// 关口开着时密钥库正在切换就挡写入、删除密钥（409）。
import { COMMAND_ROUTES, PROBE_ROUTES, type Gate } from "@opendots/contracts";
import { describe, expect, it } from "vitest";
import { concretePath } from "./m5-d-harness.ts";
import { RUNTIME_COMMAND_ROUTES } from "./runtimes.ts";
import { makeHarness } from "./test-helpers.ts";

async function harness(initial: Gate, busy = false) {
  const state = { gate: initial, busy };
  const h = await makeHarness({ gate: () => state.gate, vaultBusy: () => state.busy });
  return { h, state };
}

async function errorOf(res: Response): Promise<{ code: string; message: string }> {
  const body = (await res.json()) as { error: { code: string; message: string } };
  return body.error;
}


describe("关口中间件", () => {
  it("locked：命令回 423 locked；读接口、网页会话的事件流照常", async () => {
    const { h } = await harness("locked");
    const res = await h.request("PATCH", "/api/v1/settings", { body: {} });
    expect(res.status).toBe(423);
    expect(await errorOf(res)).toMatchObject({ code: "locked" });
    expect(h.sink.commands).toHaveLength(0);
    expect((await h.request("GET", "/api/v1/agents")).status).toBe(200);
    const ev = await h.request("GET", "/api/v1/events?after=0");
    expect(ev.status).toBe(200);
    await ev.body?.cancel();
  });

  it("confirm_move 回 423 confirm_move，maintenance 回 503 maintenance", async () => {
    const { h, state } = await harness("confirm_move");
    const a = await h.request("PATCH", "/api/v1/settings", { body: {} });
    expect(a.status).toBe(423);
    expect((await errorOf(a)).code).toBe("confirm_move");
    state.gate = "maintenance";
    const b = await h.request("PATCH", "/api/v1/settings", { body: {} });
    expect(b.status).toBe(503);
    expect((await errorOf(b)).code).toBe("maintenance");
  });

  it("外部程序的请求（Bearer、事件流的 ticket、领取令牌）在认证之前挡掉，事件流也回 423", async () => {
    const { h } = await harness("locked");
    const bearer = { headers: { Authorization: "Bearer odt_whatever" }, cookie: null, origin: null } as const;
    const ev = await h.request("GET", "/api/v1/events?after=0", bearer);
    expect(ev.status).toBe(423);
    expect((await errorOf(ev)).code).toBe("locked");
    const agents = await h.request("GET", "/api/v1/agents", bearer);
    expect(agents.status).toBe(423);
    const ticket = await h.request("GET", "/api/v1/events?ticket=abc", { cookie: null, origin: null });
    expect(ticket.status).toBe(423);
    const claim = await h.request("POST", "/api/v1/api-tokens/claim", { body: { claimCode: "x" }, cookie: null, origin: null });
    expect(claim.status).toBe(423);
  });

  it("关口开着时 Bearer 请求照常走认证（无效令牌是 401，不是 423）", async () => {
    const { h } = await harness("open");
    const res = await h.request("GET", "/api/v1/agents", { headers: { Authorization: "Bearer odt_whatever" }, cookie: null, origin: null });
    expect(res.status).toBe(401);
  });

  it("/vault/**、/data-dir/**、GET /system 不挡；POST /system 之类照样挡", async () => {
    const { h } = await harness("locked");
    const sys = await h.request("GET", "/api/v1/system");
    expect(sys.status).toBe(200);
    // 没有这些路由时是 404（中间件放过了），不是 423
    expect((await h.request("POST", "/api/v1/vault/unlock", { body: {} })).status).not.toBe(423);
    expect((await h.request("POST", "/api/v1/data-dir/confirm", { body: {} })).status).not.toBe(423);
  });

  it("要用密钥的读接口（ACP 注册表）关口没开时挡", async () => {
    const { h } = await harness("locked");
    expect((await h.request("GET", "/api/v1/acp-registry")).status).toBe(423);
  });

  it("网页会话的列表和吊销：locked 时能用，maintenance 时挡", async () => {
    const { h, state } = await harness("locked");
    // 测试的依赖里没接网页会话的管理（404），只看中间件放没放过
    expect((await h.request("GET", "/api/v1/web-sessions")).status).toBe(404);
    state.gate = "maintenance";
    expect((await h.request("DELETE", "/api/v1/web-sessions/whatever")).status).toBe(503);
  });

  it("配对（要写库建会话）：maintenance 时按关口回 503、不消耗配对码，开了以后同一个链接照样能配对；locked、confirm_move 时照常配对", async () => {
    // 测试的工具建好时要先配对一次：开着建好，再设成 maintenance
    const { h, state } = await harness("open");
    state.gate = "maintenance";
    const url = new URL(h.pairing.issue());
    const before = h.sessions.rows.size;
    const res = await h.request("GET", `${url.pathname}${url.search}`, { cookie: null, origin: null });
    expect(res.status).toBe(503);
    expect(await errorOf(res)).toMatchObject({ code: "maintenance" });
    expect(res.headers.get("set-cookie")).toBeNull();
    expect(res.headers.get("cache-control")).toBe("no-store");
    expect(h.sessions.rows.size).toBe(before);
    state.gate = "open";
    const ok = await h.request("GET", `${url.pathname}${url.search}`, { cookie: null, origin: null });
    expect(ok.status).toBe(302);
    expect(h.sessions.rows.size).toBe(before + 1);
    for (const g of ["locked", "confirm_move"] as const) {
      state.gate = g;
      const link = new URL(h.pairing.issue());
      const r = await h.request("GET", `${link.pathname}${link.search}`, { cookie: null, origin: null });
      expect(r.status, g).toBe(302);
    }
  });

  it("关口开着、密钥库正在切换：写入、删除密钥回 409，别的命令照常", async () => {
    const { h, state } = await harness("open", true);
    const put = await h.request("PUT", "/api/v1/secrets/K1", { body: { value: "v" } });
    expect(put.status).toBe(409);
    expect((await errorOf(put)).code).toBe("conflict");
    expect((await h.request("DELETE", "/api/v1/secrets/K1")).status).toBe(409);
    expect((await h.request("PATCH", "/api/v1/settings", { body: {} })).status).not.toBe(409);
    state.busy = false;
    expect((await h.request("PUT", "/api/v1/secrets/K1", { body: { value: "v" } })).status).not.toBe(409);
  });

  it("关口没开时每个命令路由、探测接口的状态码：locked、confirm_move 423，maintenance 503；一条命令都没提交", async () => {
    const { h, state } = await harness("locked");
    const routes = [...COMMAND_ROUTES, ...RUNTIME_COMMAND_ROUTES, ...PROBE_ROUTES];
    expect(routes.length).toBeGreaterThan(50);
    for (const [gate, status] of [["locked", 423], ["confirm_move", 423], ["maintenance", 503]] as const) {
      state.gate = gate;
      for (const r of routes) {
        const res = await h.request(r.method, concretePath(r), { body: {} });
        expect(res.status, `${gate} ${r.method} ${r.path}`).toBe(status);
        expect((await errorOf(res)).code).toBe(gate);
      }
    }
    expect(h.sink.commands).toHaveLength(0);
  });

  it("没给关口（老的测试和调用方）：等于一直开着", async () => {
    const h = await makeHarness();
    const res = await h.request("PATCH", "/api/v1/settings", { body: {} });
    expect(res.status).not.toBe(423);
    expect(res.status).not.toBe(503);
  });
});
