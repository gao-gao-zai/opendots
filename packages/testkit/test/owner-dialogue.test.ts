// SPDX-License-Identifier: GPL-3.0-or-later
import { expect, test } from "vitest";
import { Scenario, webClient, fauxAssistantMessage, fauxToolCall } from "../src/index.ts";

type Item = { id: string; state: string; answer?: string; error?: string };
type Page = { items: Item[]; model: { available: boolean; revision: string } };
async function setup(sc: Scenario) {
  const dot = sc.app.store.get("dots", sc.dotId)!;
  const scope = { sessionId: dot.currentSessionId, contextGeneration: dot.contextGeneration ?? 1 };
  const path = "/dots/" + encodeURIComponent(dot.id) + "/dialogue";
  const url = path + "?sessionId=" + encodeURIComponent(scope.sessionId ?? "") + "&contextGeneration=" + scope.contextGeneration;
  const web = await webClient(sc);
  const read = async () => (await web.get<Page>(url)).body;
  const { model } = await read();
  expect(model.available).toBe(true);
  const input = (text: string) => ({ commandId: undefined, ...scope, text, requestId: crypto.randomUUID(),
    modelRevision: model.revision, confirmModel: true });
  const post = (body: Record<string, unknown>) => web.post<Item>(path, body);
  const cancel = (id: string) => web.post<Item>(path + "/" + id + "/cancel", { commandId: undefined, ...scope });
  const wait = async (id: string, state: string) => {
    await expect.poll(async () => (await read()).items.find(item => item.id === id)?.state, { timeout: 10000 }).toBe(state);
  };
  return { input, read, post, cancel, wait, url };
}

test("S1 owner chat never invokes execution tools, never imports unrelated history and meters each accepted request once", async () => {
  const sc = await Scenario.create({ http: true });
  try {
    const { input, post, read, wait, url } = await setup(sc);
    const first = input("帮我写一首诗");
    expect((await post({ ...first, confirmModel: false })).status).toBe(400);
    expect((await post({ ...first, contextGeneration: 1000 })).status).toBe(409);
    expect((await post({ ...first, modelRevision: "0".repeat(64) })).status).toBe(409);
    expect((await post({ ...first, reference: { kind: "message", sessionId: "other", ordinal: 1 } })).status).toBe(409);
    expect((await post({ ...first, reference: { kind: "work_order", id: "missing", revision: 1 } })).status).toBe(409);
    expect(sc.model.requests).toHaveLength(0);
    sc.model.script(fauxAssistantMessage("起风了"), fauxAssistantMessage("解释一首诗"), fauxAssistantMessage(fauxToolCall("agent_start", {})));
    expect((await post(first)).status).toBe(200);
    await wait(first.requestId, "answered");
    expect((await post(first)).body.answer).toBe("起风了");
    expect((await post({ ...first, text: "另一个问题" })).status).toBe(409);
    const other = await webClient(sc);
    expect((await other.get<Page>(url)).body.items).toEqual([]);
    const follow = input("请解释一下");
    await post({ ...follow, reference: { kind: "reply", id: first.requestId } });
    await wait(follow.requestId, "answered");
    const last = input("聊聊春天");
    await post(last);
    await wait(last.requestId, "failed");
    expect((await read()).items).toHaveLength(3);
    expect(sc.model.requests).toHaveLength(3);
    expect(JSON.stringify(sc.model.requests[1]!.messages)).toContain("起风了");
    expect(JSON.stringify(sc.model.requests[2]!.messages)).not.toContain("起风了");
    for (const r of sc.model.requests) expect(r.messages.flatMap(m => m.role === "system" ? m.toolsAdded ?? [] : [])).toEqual([]);
    expect(sc.app.store.find("dotTurns", { dotId: sc.dotId }).filter(t => t.purpose === "private_chat" && t.modelRequests === 1)).toHaveLength(3);
    for (const collection of ["agents", "workOrders", "deliveries"] as const) expect(sc.app.store.find(collection, {})).toEqual([]);
    const rows = sc.app.db.all<{ ciphertext: Uint8Array }>("SELECT * FROM goal_receipts WHERE request_hash GLOB 'dialogue:*'");
    expect(rows).toHaveLength(3);
    expect(rows.map(r => Buffer.from(r.ciphertext).toString()).join("")).not.toContain("起风了");
    sc.app.db.run("DELETE FROM web_sessions WHERE session_hash IN (SELECT session_hash FROM goal_receipts)");
    expect(sc.app.db.all("SELECT * FROM goal_receipts")).toEqual([]);
  } finally { await sc.close(); }
});

test("S1 duplicate, refresh and queued cancellation cannot start a second paid turn", async () => {
  const sc = await Scenario.create({ http: true, dots: [{ name: "总管", role: "chief", charter: "统筹" }] });
  const gate = Promise.withResolvers<void>();
  try {
    const { input, post, cancel, wait, read } = await setup(sc);
    sc.model.script(async () => { await gate.promise; return fauxAssistantMessage("完成"); }, fauxAssistantMessage("继续"));
    const one = input("你好"), two = input("下一个问题"), three = input("新问题");
    await post(one);
    await wait(one.requestId, "answering");
    expect((await cancel(one.requestId)).status).toBe(409);
    expect((await post(two)).body.state).toBe("queued");
    expect((await post(three)).body.state).toBe("queued");
    expect((await read()).items.map(i => i.state)).toEqual(["answering", "queued", "queued"]);
    expect((await cancel(two.requestId)).body.state).toBe("cancelled");
    expect((await post(two)).body.state).toBe("cancelled");
    gate.resolve();
    await wait(three.requestId, "answered");
    expect(sc.model.requests).toHaveLength(2);
    expect((await read()).items.map(i => i.state)).toEqual(["answered", "cancelled", "answered"]);
  } finally { gate.resolve(); await sc.close(); }
});

test("S1 cancelled questions release capacity immediately and queued billing binds the provider and credential", async () => {
  const sc = await Scenario.create({ http: true, dots: [{ name: "总管", role: "chief", charter: "统筹" }] });
  const gate = Promise.withResolvers<void>();
  try {
    const { input, post, cancel, wait, read } = await setup(sc);
    expect(sc.app.store.find("workOrders", {})).toHaveLength(0);
    const started = Promise.withResolvers<void>();
    sc.model.script(async () => { started.resolve(); await gate.promise; return fauxAssistantMessage("完成"); });
    const first = input("队首");
    await post(first);
    await started.promise;
    const waiting = Array.from({ length: 7 }, (_, i) => input("问题 " + i));
    for (const row of waiting) expect((await post(row)).body.state).toBe("queued");
    const next = input("再次排队");
    expect((await post(next)).status).not.toBe(200);
    for (const row of waiting) expect((await cancel(row.requestId)).body.state).toBe("cancelled");
    expect((await post(next)).body.state).toBe("queued");
    const name = "OFFLINE_PROVIDER";
    await sc.run("user", { type: "secret.put", payload: { name, ...sc.app.vault.encrypt("offline-first-value") } });
    await sc.run("user", { type: "settings.update", payload: { patch: {
      providers: [{ provider: "faux", label: "合成供应商", baseUrl: "https://offline.invalid", apiKeySecret: name }],
    } } });
    const providerRevision = (await read()).model.revision;
    expect(providerRevision).not.toBe(first.modelRevision);
    expect((await post(input("旧确认"))).status).toBe(409);
    await sc.run("user", { type: "secret.put", payload: { name, ...sc.app.vault.encrypt("offline-second-value") } });
    expect((await read()).model.revision).not.toBe(providerRevision);
    expect((await post({ ...input("旧账户"), modelRevision: providerRevision })).status).toBe(409);
    gate.resolve();
    await wait(next.requestId, "failed");
    expect(sc.model.requests).toHaveLength(1);
  } finally { gate.resolve(); await sc.close(); }
});

test("S1 a lost reply is reconciled without a resend, the owner switch leaves status reads available", async () => {
  let sc = await Scenario.create({ http: true });
  try {
    const dot = sc.app.store.get("dots", sc.dotId)!;
    const scope = { sessionId: dot.currentSessionId, contextGeneration: dot.contextGeneration ?? 1 };
    const path = "/dots/" + encodeURIComponent(dot.id) + "/dialogue";
    const url = path + "?sessionId=" + encodeURIComponent(scope.sessionId ?? "") + "&contextGeneration=" + scope.contextGeneration;
    const paired = await fetch(sc.app.pairing!.issue(), { redirect: "manual" });
    const cookie = paired.headers.getSetCookie().map(c => c.split(";")[0]).join("; ");
    const request = (route: string, body?: Record<string, unknown>) => {
      const origin = "http://127.0.0.1:" + sc.app.http!.port;
      return fetch(origin + "/api/v1" + route, { method: body ? "POST" : "GET",
        headers: { cookie, origin, "content-type": "application/json" }, body: JSON.stringify(body) });
    };
    const page = async () => await (await request(url)).json() as Page;
    const params = { ...scope, text: "讲讲海风", requestId: crypto.randomUUID(),
      modelRevision: (await page()).model.revision, confirmModel: true };
    sc.model.script(fauxAssistantMessage("潮汐与气温"));
    expect((await request(path, params)).status).toBe(200);
    await expect.poll(async () => (await page()).items[0]?.state).toBe("answered");
    sc = await sc.restart({ crash: true, app: { port: 0 } });
    expect((await page()).items).toMatchObject([{ id: params.requestId, state: "answered", answer: "潮汐与气温" }]);
    expect((await request(path, params)).status).toBe(200);
    expect(sc.model.requests).toHaveLength(1);
    sc = await sc.restart({ app: { port: 0, hostEnv: { ...sc.hostEnv, OPENDOTS_DISABLE_DIALOGUE: "1" } } });
    expect((await request(url)).status).toBe(503);
    expect((await request(path, params)).status).toBe(503);
    expect((await request("/dots/" + encodeURIComponent(dot.id))).status).toBe(200);
    expect(sc.model.requests).toHaveLength(1);
  } finally { await sc.close(); }
});

test("S7 explicit text excerpt stays out of suggestions, previous history, drafts and duplicate paid requests", async () => {
  const sc = await Scenario.create({ http: true });
  try {
    const { input, post, read, wait } = await setup(sc);
    const material = { text: "节选-only-428：请把审批提醒间隔调到半小时", confirmExcerpt: true };
    const first = { ...input("请概括一下"), material };
    for (const invalid of [{ ...material, text: "a".repeat(8001) }, { ...material, text: "a\u0000b" },
      { ...material, confirmExcerpt: false }, { ...material, path: "memo.txt" }, { ...material, text: "odchat-invalid" }])
      expect((await post({ ...first, material: invalid })).status).toBe(400);
    expect((await post({ ...first, contextIds: [crypto.randomUUID()] })).status).toBe(400);
    expect(sc.model.requests).toHaveLength(0);
    sc.model.script(fauxAssistantMessage("提醒频率变更说明"));
    expect((await post(first)).status).toBe(200);
    await wait(first.requestId, "answered");
    expect((await post(first)).status).toBe(200);
    expect((await post({ ...first, material: { ...material, text: "另一份" } })).status).toBe(409);
    expect((await post({ ...input("接着说"), contextIds: [first.requestId] })).status).toBe(409);
    expect(sc.model.requests).toHaveLength(1);
    expect(JSON.stringify(sc.model.requests[0]!.messages)).toContain(material.text);
    expect(JSON.stringify(await read())).not.toContain("节选-only-428");
    expect((await read()).items[0]).not.toHaveProperty("suggestion");
    expect(sc.app.store.find("workOrders", {})).toEqual([]);
  } finally { await sc.close(); }
});
