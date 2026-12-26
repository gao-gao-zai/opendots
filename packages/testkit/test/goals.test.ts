// SPDX-License-Identifier: GPL-3.0-or-later
import { expect, test } from "vitest";
import { mkdirSync, realpathSync, symlinkSync } from "node:fs";
import { join } from "node:path";
import { Scenario, webClient, fauxAssistantMessage, fauxToolCall } from "../src/index.ts";

test("T01 a new owner can configure a computer specialist without a project or implicit host access", async () => {
  const sc = await Scenario.create({ bare: true });
  try {
    const { dotId } = await sc.run("user", { type: "dot.create", payload: {
      name: "电脑助手", charter: "整理电脑上的资料", model: { provider: "faux", modelId: "m" }, projectIds: [],
    } }) as { dotId: string };
    await sc.settle();
    expect(sc.app.store.find("projects", {})).toEqual([]);
    expect(sc.app.store.find("dots", {})).toMatchObject([
      { id: dotId, projectIds: [], allowHostAgents: false, status: "idle", rotating: false },
    ]);
    const title = "检查本机";
    const result = await sc.try("user", { type: "goal.create", payload: { title, items: [
      { dotId, title, description: title, criteria: ["列出资料"], scope: { kind: "host", machineId: null } },
    ] } });
    expect(result).toMatchObject({ status: "rejected", message: expect.stringContaining("无权操作这台机器") });
    expect(sc.app.store.find("workOrders", {})).toEqual([]);
    expect(sc.app.store.find("agents", {})).toEqual([]);
    expect(sc.model.requests).toHaveLength(0);
  } finally { await sc.close(); }
});

test("T05 an approved directory cannot be registered twice via a local alias", async () => {
  const sc = await Scenario.create();
  try {
    const dir = join(realpathSync(sc.root), "owned");
    const alias = join(realpathSync(sc.root), "alias");
    mkdirSync(dir);
    symlinkSync(dir, alias, process.platform === "win32" ? "junction" : "dir");
    const ask = async (path: string) => {
      const { requestId } = await sc.run("dot", { type: "workspace.request", payload: {
        dotId: sc.dotId, projectId: sc.projectId, kind: "existing_dir", path,
      } }) as { requestId: string };
      return sc.try("user", { type: "request.respond", payload: { requestId, by: "user", optionId: "approve" } });
    };
    expect(await ask(dir)).toMatchObject({ status: "accepted" });
    expect(await ask(alias)).toMatchObject({ status: "rejected", code: "forbidden" });
    expect(sc.app.store.find("workspaces", { kind: "existing_dir" })).toMatchObject([{ path: dir }]);
  } finally { await sc.close(); }
});

test("T13 only the original live session can recover a paid proposal after a crash, without a second send", async () => {
  let sc = await Scenario.create({ http: true, dots: [{ name: "总管", role: "chief", charter: "统筹" }] });
  try {
    const paired = await fetch(sc.app.pairing!.issue(), { redirect: "manual" });
    const cookie = paired.headers.getSetCookie().map(c => c.split(";")[0]).join("; ");
    const path = "/goals/preview";
    const input = { commandId: crypto.randomUUID(), prompt: "只读核对" };
    const post = async (extra = {}) => {
      const origin = `http://127.0.0.1:${sc.app.http!.port}`;
      const r = await fetch(origin + "/api/v1" + path, { method: "POST",
        headers: { cookie, origin, "content-type": "application/json" }, body: JSON.stringify({ ...input, ...extra }) });
      return { status: r.status, body: await r.json() };
    };
    const answer = { title: "私有回执内容", questions: [], items: [
      { title: "准备", description: "核对清单", criteria: ["有出处"], dependsOn: [], candidate: null },
    ] };
    sc.model.script(fauxAssistantMessage(JSON.stringify(answer)), fauxAssistantMessage("没有可靠结果"));
    for (const commandId of [undefined, " "]) expect((await post({ commandId })).status).toBe(400);
    expect(sc.model.requests).toHaveLength(0);
    const paid = await post();
    expect(paid.status).toBe(200);
    expect(paid.body).toMatchObject({ title: answer.title });
    sc = await sc.restart({ crash: true, app: { port: 0 } });
    const db = sc.app.db;
    const row = db.get<{ ciphertext: Uint8Array }>("SELECT * FROM goal_receipts")!;
    expect(Buffer.from(row.ciphertext).toString()).not.toContain(answer.title);
    expect(JSON.stringify(row)).not.toContain(cookie.split("=")[1]);
    expect((await (await webClient(sc)).post(path, input)).status).toBe(409);
    expect((await post({ prompt: "换需求" })).status).toBe(409);
    expect(await post({ receiptOnly: true })).toEqual(paid);
    expect(await post()).toEqual(paid);
    db.run("UPDATE goal_receipts SET ciphertext=zeroblob(length(ciphertext))");
    expect((await post()).status).toBe(409);
    expect(sc.model.requests).toHaveLength(1);
    const unknown = { commandId: crypto.randomUUID() };
    expect((await post(unknown)).status).toBe(409);
    expect((await post(unknown)).status).toBe(409);
    expect(sc.model.requests).toHaveLength(2);
    db.run("DELETE FROM web_sessions WHERE session_hash IN (SELECT session_hash FROM goal_receipts)");
    expect(db.all("SELECT * FROM goal_receipts")).toEqual([]);
    expect((await post()).status).not.toBe(200);
    expect(sc.model.requests).toHaveLength(2);
  } finally { await sc.close(); }
});

test("owner goal controls survive restart and reject changed, partial and stale requests atomically", async () => {
  let sc = await Scenario.create({ http: true });
  try {
    let client = await webClient(sc);
    const item = { dotId: sc.dotId, title: "范围", description: "列出事实", scope: { kind: "materials" }, criteria: ["已核实"] };
    const create = { commandId: "create-goal", title: "整体", items: [item, { ...item, title: "方案", dependsOn: [0] }] };
    const r = await client.post("/goals", create);
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    const { goalId, workOrderIds } = r.body.result as { goalId: string, workOrderIds: string[] };
    const path = `/goals/${encodeURIComponent(goalId)}/control`;
    const revisions = workOrderIds.map(workOrderId => ({ workOrderId, revision: 1 }));
    const pause = { action: "pause", revisions };
    expect((await client.post(path, { ...pause, revisions: revisions.slice(1) })).status).toBe(409);
    expect((await client.post(path, { ...pause, revisions: [revisions[0], { ...revisions[1], revision: 2 }] })).status).toBe(409);
    expect(sc.app.store.get("workOrders", workOrderIds[0]!)?.managed?.paused).toBe(false);
    expect((await client.post(path, pause)).status).toBe(200);
    sc = await sc.restart({ app: { port: 0, hostEnv: { ...sc.hostEnv, OPENDOTS_DISABLE_NEW_GOALS: "1" } } });
    client = await webClient(sc);
    expect((await client.post("/goals", create)).body).toEqual(r.body);
    expect((await client.post("/goals", { ...create, title: "另一个" })).status).toBe(409);
    const denied = await client.post("/goals", { ...create, commandId: "after-maintenance" });
    expect(denied.status).toBe(409);
    expect(JSON.stringify(denied.body)).toContain("关闭新目标入口");
    const before = sc.model.requests.length;
    const preview = await client.post("/goals/preview", { prompt: "核查一下" });
    expect(preview.status).toBe(409);
    expect(JSON.stringify(preview.body)).toContain("未请求模型");
    expect(sc.model.requests.length).toBe(before);
    expect(sc.app.store.find("workOrders", {})).toHaveLength(2);
    const current = revisions.map(r => ({ ...r, revision: 2 }));
    expect((await client.post(path, { action: "cancel", revisions })).status).toBe(409);
    expect((await client.post(path, { action: "cancel", revisions: current })).status).toBe(200);
    for (const id of workOrderIds) expect(sc.app.store.get("workOrders", id)?.status).toBe("canceled");
  } finally {
    await sc.close();
  }
});

test("chief coordination binds the full current group, meters once and never grants approval or sends order content", async () => {
  const sc = await Scenario.create({ http: true, dots: [{ name: "总管", role: "chief", charter: "统筹" },
    { name: "核查", charter: "核对服务" }] });
  try {
    const client = await webClient(sc);
    const chief = sc.get("dots", sc.chiefDotId!);
    const origin = { dotId: chief.id, sessionId: chief.currentSessionId };
    const item = { dotId: sc.dots["核查"], title: "内部标题", description: "内部材料", criteria: ["内部标准"], scope: { kind: "materials" } };
    const r = await client.post("/goals", { title: "原始目标", origin, items: [item, { ...item, dependsOn: [0] }] });
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    const { goalId, workOrderIds } = r.body.result as { goalId: string; workOrderIds: string[] };
    const revisions = workOrderIds.map(workOrderId => ({ workOrderId, revision: 1 }));
    const request = { origin, goalId, revisions, generation: chief.contextGeneration ?? 1,
      commandId: crypto.randomUUID(), prompt: "概括各项交付" };
    const path = "/goals/coordinate";
    const call = (name: string, args: Parameters<typeof fauxToolCall>[1]) =>
      fauxAssistantMessage([fauxToolCall(name, args)], { stopReason: "toolUse" });
    sc.model.script(call("goal_summary", {}), call("goal_draft", { additions: [{ title: "文档", criterion: "有索引" }] }),
      call("work_order.dispatch", {}));
    expect((await client.post(path, { ...request, revisions: revisions.slice(1) })).status).toBe(409);
    expect((await client.post(path, { ...request, generation: request.generation + 1 })).status).toBe(409);
    const result = await client.post(path, request);
    expect(result.status, JSON.stringify(result.body)).toBe(200);
    expect(result.body.result).toContain("共 2 项，可复核交付 0");
    expect(result.body.result).toContain("未检查 · 内部标准");
    expect(result.body.result).toContain("下一步");
    expect((await client.post(path, request)).body).toEqual(result.body);
    expect((await client.post(path, { ...request, receiptOnly: true })).body).toEqual(result.body);
    expect((await client.post(path, { ...request, receiptOnly: true, commandId: crypto.randomUUID() })).status).toBe(409);
    expect((await client.post(path, { ...request, prompt: "换个请求" })).status).toBe(409);
    expect((await (await webClient(sc)).post(path, request)).status).toBe(409);
    expect(sc.model.requests).toHaveLength(1);
    const first = sc.model.requests[0]!;
    expect(JSON.stringify(first.messages)).not.toMatch(/原始目标|内部|核查/);
    const tools = first.messages.flatMap(m => m.role === "system" ? m.toolsAdded ?? [] : []);
    expect(tools.map(t => t.name)).toEqual(["goal_current", "goal_evidence", "goal_diagnose", "goal_summary", "goal_propose", "goal_draft"]);
    const draft = await client.post(path, { ...request, commandId: crypto.randomUUID() });
    expect(draft.body.result).toContain("文档 · 验收要求 有索引");
    expect((await client.post(path, { ...request, commandId: crypto.randomUUID() })).status).toBe(409);
    expect(sc.app.store.find("workOrders", {})).toHaveLength(2);
    expect(sc.app.store.find("agents", {})).toHaveLength(0);
    expect(sc.app.store.find("dotTurns", { dotId: chief.id }).filter(t => t.purpose === "goal_preview" && t.endedAt)).toHaveLength(3);
    expect(sc.app.db.all("SELECT request_hash FROM goal_receipts")).toHaveLength(2);
    const purge = await client.post("/maintenance/purge-leak", { values: ["privateMarker734"] });
    expect(purge.status, JSON.stringify(purge.body)).toBe(200);
    expect(sc.app.db.all("SELECT * FROM goal_receipts")).toEqual([]);
    expect((await client.post(path, { ...request, receiptOnly: true })).status).toBe(409);
    expect(sc.model.requests).toHaveLength(3);
  } finally { await sc.close(); }
});

test("chief suggests only eligible specialists without tools, old messages or work order creation", async () => {
  const sc = await Scenario.create({ http: true, dots: [{ name: "总管", role: "chief", charter: "统筹" },
    { name: "未补职责的旧助手" }, { name: "后端", charter: "核对服务" }] });
  try {
    const client = await webClient(sc);
    const item = { title: "准备", description: "核对清单", criteria: ["有出处"], dependsOn: [], candidate: 0 };
    const answer = { title: "核查", items: [item, { ...item, candidate: 101, dependsOn: [0] }], questions: [] };
    sc.model.script(fauxAssistantMessage(JSON.stringify(answer)), fauxAssistantMessage("无效输出"));
    const input = { commandId: crypto.randomUUID(), prompt: "核查一下", scope: { kind: "materials" } };
    const r = await client.post("/goals/preview", input);
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(r.body.items[0].dotId).toBe(sc.dots["后端"]);
    expect(JSON.stringify(sc.model.requests.at(-1)?.messages)).not.toContain("未补职责的旧助手");
    expect(r.body.items[1].dotId).toBeNull();
    expect((await client.post("/goals/preview", input)).body).toEqual(r.body);
    const lookup = { ...input, receiptOnly: true };
    expect((await client.post("/goals/preview", lookup)).body).toEqual(r.body);
    expect((await client.post("/goals/preview", { ...lookup, commandId: crypto.randomUUID() })).status).toBe(409);
    expect((await client.post("/goals/preview", { ...input, prompt: "切换请求" })).status).toBe(409);
    expect((await (await webClient(sc)).post("/goals/preview", input)).status).toBe(409);
    await sc.advance(180_001);
    expect((await client.post("/goals/preview", lookup)).status).toBe(409);
    expect((await client.post("/goals/preview", input)).status).toBe(409);
    expect(sc.model.requests).toHaveLength(1);
    expect((await client.post("/goals/preview", { ...input, commandId: crypto.randomUUID() })).status).toBe(409);
    expect(sc.app.store.find("workOrders", {})).toHaveLength(0);
    expect(sc.app.store.find("dotTurns", { dotId: sc.chiefDotId }).filter(t => t.purpose === "goal_preview" && t.endedAt)).toHaveLength(2);
    expect(sc.model.requests.at(-1)?.messages.map(m => m.role)).toEqual(["system", "user"]);
    expect(sc.model.requests.at(-1)!.messages.flatMap(m => m.role === "system" ? m.toolsAdded ?? [] : [])).toEqual([]);
  } finally { await sc.close(); }
});
