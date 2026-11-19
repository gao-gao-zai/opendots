// SPDX-License-Identifier: GPL-3.0-or-later
// 场景 133（m5-spec 12.4、5.5、5.11；第 15 节第 14 条）：吊销令牌。
// - 在等的 opendots_wait、开着的事件流（带令牌的、用临时凭证的）都在 1 秒内断开；
// - 之后带这个令牌的请求一律 401（REST、/mcp、换临时凭证）；
// - 吊销之前已经接受的命令照常执行：正在跑的那一轮跑完，排着队的那条照样送到 Dot。
import { afterEach, expect, test } from "vitest";
import { Scenario, fauxAssistantMessage } from "../src/index.ts";
import { deferred } from "./m4-acp-helpers.ts";
import { activeToken, bearer, browser, mcp, rpc, Sse, tool } from "./m5-d-token-helpers.ts";

let s: Scenario | null = null;
const streams: Sse[] = [];
afterEach(async () => {
  for (const c of streams.splice(0)) c.close();
  await s?.close();
  s = null;
});

/** 等令牌服务的连接表里有 n 条这个令牌的连接（连接不是事件，只能看连接表；最多等 5 秒）。 */
async function connections(sc: Scenario, tokenId: string, n: number): Promise<void> {
  const deadline = Date.now() + 5000;
  while (sc.app.apiTokens.connectionCount(tokenId) !== n) {
    if (Date.now() > deadline) throw new Error(`连接数一直不是 ${n}：${sc.app.apiTokens.connectionCount(tokenId)}`);
    await new Promise((r) => setTimeout(r, 5));
  }
}

test("场景 133：吊销：在等的 opendots_wait 和开着的事件流 1 秒内断开；之后的请求 401；之前已接受的照常执行", async () => {
  s = await Scenario.create({ http: true });
  const sc = s;
  const web = await browser(sc);
  const op = await activeToken(web, sc, "operate", "终端Codex");

  // Dot 的第一轮停在模型调用里，等吊销以后再放行
  const started = deferred();
  const release = deferred();
  sc.model.script(
    async () => {
      started.resolve();
      await release.promise;
      return fauxAssistantMessage("第一句收到。");
    },
    fauxAssistantMessage("第二句也收到了。"),
  );
  expect((await bearer(sc, op.token, "POST", `/dots/${sc.dotId}/messages`, { commandId: "m-1", text: "第一句" })).status).toBe(200);
  await started.promise;
  // Dot 正忙：第二句排队
  expect((await bearer(sc, op.token, "POST", `/dots/${sc.dotId}/messages`, { commandId: "m-2", text: "第二句" })).status).toBe(200);

  // 两条事件流：带令牌的、用临时凭证的；一个在等的 opendots_wait
  const after = sc.app.store.lastSequence();
  const viaBearer = await Sse.open(sc, `/api/v1/events?after=${after}`, { Authorization: `Bearer ${op.token}` }, streams);
  const ticket = (await bearer(sc, op.token, "POST", "/stream-tickets", { commandId: "tk" })).json.ticket as string;
  const viaTicket = await Sse.open(sc, `/api/v1/events?after=${after}&ticket=${encodeURIComponent(ticket)}`, {}, streams);
  expect([viaBearer.status, viaTicket.status]).toEqual([200, 200]);
  await viaBearer.untilEvent("synchronized");
  await viaTicket.untilEvent("synchronized");
  const waiting = tool(sc, op.token, "opendots_wait", { timeoutSec: 50 });
  await connections(sc, op.tokenId, 3);

  const t0 = Date.now();
  const revoked = await web.command("POST", `/api-tokens/${op.tokenId}/revoke`);
  expect(revoked.status).toBe(200);
  const w = await waiting;
  await viaBearer.closed();
  await viaTicket.closed();
  expect(Date.now() - t0).toBeLessThan(1000);
  expect(w.isError).toBe(true);
  expect(w.text).toContain("吊销");
  expect(viaBearer.endedAt - t0).toBeLessThan(1000);
  expect(viaTicket.endedAt - t0).toBeLessThan(1000);
  expect(sc.app.apiTokens.connectionCount(op.tokenId)).toBe(0);
  // 流里没有推过令牌的事件
  for (const c of [viaBearer, viaTicket]) expect(c.events().some((e) => e.body.type.startsWith("api_token."))).toBe(false);

  // 之后的请求一律 401
  for (const r of [
    await bearer(sc, op.token, "GET", "/dots"),
    await bearer(sc, op.token, "POST", `/dots/${sc.dotId}/messages`, { commandId: "m-3", text: "第三句" }),
    await bearer(sc, op.token, "POST", "/stream-tickets", { commandId: "tk-2" }),
    await mcp(sc, op.token, rpc("tools/list")),
  ]) {
    expect(r.status).toBe(401);
    expect(r.headers.get("www-authenticate")).toContain("invalid_token");
  }
  const late = await Sse.open(sc, `/api/v1/events?after=${after}&ticket=${encodeURIComponent(ticket)}`, {}, streams);
  expect(late.status).toBe(401);
  expect(sc.get("apiTokens", op.tokenId).status).toBe("revoked");

  // 之前已接受的照常执行：第一轮跑完，排队的第二句也送到了；吊销以后发的第三句没有进来
  release.resolve();
  await sc.until("两句都处理完", () => sc.deliveries({ dotId: sc.dotId, source: "user" }).every((d) => d.status === "delivered") && sc.model.pending() === 0);
  const dl = sc.deliveries({ dotId: sc.dotId, source: "user" });
  expect(dl.map((d) => d.text)).toEqual(["第一句", "第二句"]);
  expect(dl.every((d) => d.attrs.via_client === "终端Codex")).toBe(true);
  expect(sc.model.lastInputText()).toContain("第二句");
});
