// SPDX-License-Identifier: GPL-3.0-or-later
import { randomUUID } from "node:crypto";
import type { ConversationPlan, PlanEdit } from "@opendots/contracts";
import { expect, test } from "vitest";
import { ManualClock, Scenario, fauxAssistantMessage, webClient } from "../src/index.ts";

type Scope = { sessionId: string | null; contextGeneration: number };
type Reference = { kind: "reply"; id: string } | { kind: "message"; sessionId: string; ordinal: number }
  | { kind: "work_order"; id: string; revision: number };
type Response<T> = { status: number; body: T; cache: string | null };

const scopeOf = (sc: Scenario, dotId = sc.dotId): Scope => {
  const dot = sc.get("dots", dotId);
  return { sessionId: dot.currentSessionId, contextGeneration: dot.contextGeneration ?? 1 };
};

// Keep the original cookie while allowing a Scenario restart to replace the HTTP port.
async function owner(current: () => Scenario) {
  const { cookie } = await webClient(current());
  const request = async <T>(method: string, path: string, body?: Record<string, unknown>): Promise<Response<T>> => {
    const origin = "http://127.0.0.1:" + current().app.http!.port;
    const response = await fetch(origin + "/api/v1" + path, { method,
      headers: { cookie, origin, "content-type": "application/json" },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    return { status: response.status, body: await response.json() as T, cache: response.headers.get("cache-control") };
  };
  const plans = (dotId = current().dotId, scope = scopeOf(current(), dotId)) => {
    const path = "/dots/" + encodeURIComponent(dotId) + "/plans";
    const post = <T = ConversationPlan>(body: Record<string, unknown>) => request<T>("POST", path, { ...scope, ...body });
    const preview = (text: string, requestId = randomUUID(), reference?: Reference) =>
      post({ action: "preview", text, requestId, ...(reference ? { reference } : {}) });
    const action = (plan: ConversationPlan, action: string, extra: Record<string, unknown> = {}) =>
      post({ action, id: plan.id, version: plan.version, ...extra });
    const list = () => post<{ plans: ConversationPlan[] }>({ action: "list" });
    return { path, scope, post, preview, action, list };
  };
  return { cookie, request, plans };
}

function editable(item: ConversationPlan["items"][number]): PlanEdit {
  const { title, description, criterion, projectId, workspaceId, dotId, runtimeId, budgetUsd } = item;
  return { title, description, criterion, projectId, workspaceId, dotId, runtimeId, budgetUsd };
}

function noExecution(sc: Scenario) {
  for (const collection of ["agents", "workOrders", "deliveries"] as const)
    expect(sc.app.store.find(collection, {})).toEqual([]);
  expect(sc.events("goal.created")).toEqual([]);
  expect(sc.app.db.all("SELECT command_id FROM command_receipts WHERE command_type='goal.approve_plan'"))
    .toEqual([]);
}

async function appendMessage(sc: Scenario, text: string, options: { role?: "assistant" | "user"; excluded?: boolean } = {}) {
  const sessionId = scopeOf(sc).sessionId!;
  const ordinal = sc.find("dotMessages", { sessionId }).reduce((n, row) => Math.max(n, row.ordinal + 1), 0);
  const role = options.role ?? "assistant";
  const message = role === "assistant" ? fauxAssistantMessage(text) : { role, content: text };
  await sc.run("runtime", { type: "dot.message.append", payload: {
    dotId: sc.dotId, sessionId, ordinal, role, message, excluded: options.excluded ?? false,
  } });
  return { kind: "message" as const, sessionId, ordinal };
}

test("S2 preview receipts are deterministic, encrypted and idempotent without any model or execution", async () => {
  const sc = await Scenario.create({ http: true });
  try {
    const web = await owner(() => sc), api = web.plans();
    const requestId = randomUUID(), text = "检查 demo 的独有回执标记 cedarReceipt754";
    const first = await api.preview(text, requestId);
    expect(first.status, JSON.stringify(first.body)).toBe(200);
    expect(first.cache).toBe("no-store");
    expect(first.body).toMatchObject({ state: "preview", text, decisions: [], restrictions: [], items: [{ title: text }] });
    expect(first.body.version).toMatch(/^[a-f0-9]{64}$/);
    expect(await api.preview(text, requestId)).toEqual(first);
    expect((await api.preview("另一个检查", requestId)).status).toBe(409);
    expect((await api.preview(text, requestId, { kind: "reply", id: randomUUID() })).status).toBe(409);
    expect((await api.list()).body.plans).toEqual([first.body]);
    const rows = sc.app.db.all<{ ciphertext: Uint8Array; nonce: Uint8Array; expires_ms: number }>(
      "SELECT * FROM goal_receipts WHERE request_hash GLOB 'plan:*'");
    expect(rows).toHaveLength(1);
    expect(rows[0]!.expires_ms).toBe(first.body.expires);
    expect(Buffer.from(rows[0]!.ciphertext).toString()).not.toContain(text);
    expect(JSON.stringify(rows)).not.toContain(web.cookie.split("=")[1]);
    expect(JSON.stringify(sc.events())).not.toContain("cedarReceipt754");
    expect(sc.model.requests).toHaveLength(0);
    noExecution(sc);
  } finally { await sc.close(); }
});

test("S2 unapproved text and all editable text fields reject secret patterns, chat tokens and vault values", async () => {
  const sc = await Scenario.create({ http: true });
  try {
    const api = (await owner(() => sc)).plans();
    const vaultValue = "synthVaultValueReceipt538";
    await sc.putSecret("S2_RECEIPT_ONLY", vaultValue);
    const secrets = ["sk-synthetic-only-12345678", "password=syntheticReceipt", "odchat-synthetic-only", vaultValue];
    for (const secret of secrets) {
      const denied = await api.preview("检查材料 " + secret);
      expect(denied.status, JSON.stringify(denied.body)).toBe(400);
      expect(JSON.stringify(denied.body)).not.toContain(secret);
    }
    expect((await api.list()).body.plans).toEqual([]);
    const card = await api.preview("检查 demo 的文档目录");
    expect(card.status).toBe(200);
    const plan = card.body, base = editable(plan.items[0]!);
    for (const field of ["title", "description", "criterion"] as const) {
      for (const secret of secrets) {
        const denied = await api.action(plan, "edit", { items: [{ ...base, [field]: "检查 " + secret }] });
        expect(denied.status, field + ": " + JSON.stringify(denied.body)).toBe(400);
        expect(JSON.stringify(denied.body)).not.toContain(secret);
      }
    }
    const quoted = await appendMessage(sc, "password=syntheticQuotedReceipt");
    expect((await api.preview("检查引用中的说明", randomUUID(), quoted)).status).toBe(400);
    expect((await api.list()).body.plans).toEqual([plan]);
    expect(sc.app.db.all("SELECT request_hash FROM goal_receipts WHERE request_hash GLOB 'plan:*'")).toHaveLength(1);
    expect(sc.model.requests).toHaveLength(0);
    noExecution(sc);
  } finally { await sc.close(); }
});

test("S2 edits and saves replace the button version, preserve every item and never grant execution", async () => {
  const sc = await Scenario.create({ http: true });
  try {
    const api = (await owner(() => sc)).plans();
    const first = await api.preview("检查 demo 文档；检查 demo 配置");
    expect(first.status).toBe(200);
    const plan = first.body;
    expect(plan.items).toHaveLength(2);
    const items = plan.items.map(editable);
    expect((await api.action(plan, "edit", { items: items.slice(0, 1) })).status).toBe(400);
    expect((await api.action(plan, "edit", { items: [{ ...items[0], state: "approved" }, items[1]] })).status).toBe(400);
    expect((await api.action(plan, "approve", { selected: [0, 1] })).status).toBe(400);
    expect((await api.action(plan, "approve", { selected: [] })).status).toBe(400);
    expect((await api.list()).body.plans).toEqual([plan]);
    const edited = await api.action(plan, "edit", { items: [{ ...items[0], title: "核对文档索引" }, items[1]] });
    expect(edited.status, JSON.stringify(edited.body)).toBe(200);
    expect(edited.body.version).not.toBe(plan.version);
    expect(edited.body.items.map(i => i.title)).toEqual(["核对文档索引", plan.items[1]!.title]);
    for (const action of ["edit", "save", "discard", "approve"])
      expect((await api.action(plan, action, action === "edit" ? { items } : action === "approve" ? { selected: [0] } : {})).status)
        .toBe(409);
    const saved = await api.action(edited.body, "save");
    expect(saved.status).toBe(200);
    expect(saved.body.state).toBe("saved");
    expect(saved.body.version).not.toBe(edited.body.version);
    expect(saved.body.expires).toBe(plan.expires);
    expect((await api.action(edited.body, "approve", { selected: [0] })).status).toBe(409);
    const discarded = await api.action(saved.body, "discard");
    expect(discarded.status).toBe(200);
    expect(discarded.body.state).toBe("discarded");
    for (const action of ["edit", "save", "discard", "approve"])
      expect((await api.action(discarded.body, action, action === "edit" ? { items } : action === "approve" ? { selected: [1] } : {})).status)
        .toBe(409);
    expect((await api.list()).body.plans).toEqual([discarded.body]);
    expect(sc.model.requests).toHaveLength(0);
    noExecution(sc);
  } finally { await sc.close(); }
});

test("S2 the original browser recovers a saved card after a crash and a different browser cannot address it", async () => {
  let sc = await Scenario.create({ http: true });
  try {
    const web = await owner(() => sc), api = web.plans();
    const requestId = randomUUID(), text = "检查 demo 的重启回读资料 mapleReceipt815";
    const preview = await api.preview(text, requestId);
    expect(preview.status).toBe(200);
    const saved = await api.action(preview.body, "save");
    expect(saved.status).toBe(200);
    sc = await sc.restart({ crash: true, app: { port: 0 } });
    expect((await api.list()).body.plans).toEqual([saved.body]);
    expect((await api.preview(text, requestId)).body).toEqual(saved.body);
    const other = (await owner(() => sc)).plans();
    expect((await other.list()).body.plans).toEqual([]);
    expect((await other.action(saved.body, "save")).status).toBe(409);
    expect((await other.action(saved.body, "edit", { items: saved.body.items.map(editable) })).status).toBe(409);
    expect((await other.action(saved.body, "approve", { selected: [0] })).status).toBe(409);
    const independent = await other.preview(text, requestId);
    expect(independent.status).toBe(200);
    expect(independent.body.id).not.toBe(saved.body.id);
    expect((await api.list()).body.plans).toEqual([saved.body]);
    expect(sc.model.requests).toHaveLength(0);
    noExecution(sc);
  } finally { await sc.close(); }
});

test("S2 revoking the original browser cascades its cards and cannot recreate them with stale controls", async () => {
  const sc = await Scenario.create({ http: true });
  try {
    const web = await owner(() => sc), api = web.plans();
    const card = await api.preview("检查 demo 的待撤销卡片");
    expect(card.status).toBe(200);
    const other = await owner(() => sc), otherApi = other.plans();
    const ownOtherCard = await otherApi.preview("检查 demo 的另一主控卡片");
    expect(ownOtherCard.status).toBe(200);
    const sessions = await web.request<{ items: { id: string; current: boolean }[] }>("GET", "/web-sessions");
    expect(sessions.status).toBe(200);
    const current = sessions.body.items.find(s => s.current)!;
    expect(current).toBeDefined();
    expect((await other.request("DELETE", "/web-sessions/" + current.id)).status).toBe(200);
    expect((await api.list()).status).toBe(401);
    expect((await api.action(card.body, "save")).status).toBe(401);
    expect((await api.action(card.body, "approve", { selected: [0] })).status).toBe(401);
    expect((await otherApi.list()).body.plans).toEqual([ownOtherCard.body]);
    expect(sc.app.db.all("SELECT request_hash FROM goal_receipts WHERE request_hash GLOB 'plan:*'"))
      .toHaveLength(1);
    expect(sc.model.requests).toHaveLength(0);
    noExecution(sc);
  } finally { await sc.close(); }
});

test("S2 changing the Dot session invalidates the old page and does not import cards into the new session", async () => {
  const sc = await Scenario.create({ http: true });
  try {
    const web = await owner(() => sc), old = web.plans();
    const card = await old.preview("检查 demo 的旧会话卡片");
    expect(card.status).toBe(200);
    expect((await old.post({ action: "list", contextGeneration: old.scope.contextGeneration + 1 })).status).toBe(409);
    await sc.run("user", { type: "dot.session.start_new", payload: { dotId: sc.dotId } });
    await sc.settle();
    expect(scopeOf(sc).sessionId).not.toBe(old.scope.sessionId);
    expect((await old.list()).status).toBe(409);
    expect((await old.action(card.body, "approve", { selected: [0] })).status).toBe(409);
    const current = web.plans();
    expect((await current.list()).body.plans).toEqual([]);
    expect((await current.action(card.body, "save")).status).toBe(409);
    expect(sc.model.requests).toHaveLength(0);
    noExecution(sc);
  } finally { await sc.close(); }
});

test("S2 approval windows can be refreshed only by a new edit and card lifetime never extends", async () => {
  const sc = await Scenario.create({ http: true, clock: new ManualClock("2026-11-15T09:00:00.000Z", { tickMs: 0 }) });
  try {
    const api = (await owner(() => sc)).plans();
    const createdAt = sc.clock!.nowMs();
    const requestId = randomUUID();
    const result = await api.preview("检查 demo 的期限边界", requestId);
    expect(result.status).toBe(200);
    const card = result.body;
    expect(card.approveUntil).toBe(createdAt + 600_000);
    expect(card.expires).toBe(createdAt + 86_400_000);
    sc.clock!.advance(600_000);
    expect((await api.action(card, "approve", { selected: [0] })).status).toBe(409);
    expect((await api.list()).body.plans).toEqual([card]);
    const saved = await api.action(card, "save");
    expect(saved.status).toBe(200);
    expect(saved.body.approveUntil).toBe(card.approveUntil);
    const edited = await api.action(saved.body, "edit", { items: card.items.map(editable) });
    expect(edited.status).toBe(200);
    expect(edited.body.approveUntil).toBe(sc.clock!.nowMs() + 600_000);
    expect(edited.body.expires).toBe(card.expires);
    sc.clock!.advance(card.expires - sc.clock!.nowMs() - 1);
    const finalEdit = await api.action(edited.body, "edit", { items: card.items.map(editable) });
    expect(finalEdit.status).toBe(200);
    expect(finalEdit.body.approveUntil).toBe(card.expires);
    expect(finalEdit.body.expires).toBe(card.expires);
    sc.clock!.advance(1);
    expect((await api.list()).body.plans).toEqual([]);
    for (const action of ["edit", "save", "discard", "approve"])
      expect((await api.action(finalEdit.body, action,
        action === "edit" ? { items: card.items.map(editable) } : action === "approve" ? { selected: [0] } : {})).status)
        .toBe(409);
    const fresh = await api.preview(card.text, requestId);
    expect(fresh.status).toBe(200);
    expect(fresh.body.version).not.toBe(card.version);
    expect((await api.action(finalEdit.body, "save")).status).toBe(409);
    expect(sc.model.requests).toHaveLength(0);
    noExecution(sc);
  } finally { await sc.close(); }
});

test("S2 invalid, nonassistant and withdrawn references cannot become or update a plan", async () => {
  const sc = await Scenario.create({ http: true });
  try {
    const api = (await owner(() => sc)).plans();
    const user = await appendMessage(sc, "这是一条用户消息", { role: "user" });
    const excluded = await appendMessage(sc, "已撤回的回答", { excluded: true });
    for (const ref of [user, excluded, { ...user, sessionId: "other-session" }, { ...user, ordinal: 100000 },
      { kind: "reply" as const, id: randomUUID() }, { kind: "work_order" as const, id: "missing", revision: 1 }])
      expect((await api.preview("检查引用资料", randomUUID(), ref)).status).toBe(409);
    expect((await api.preview("使用第二个方案")).status).toBe(400);
    expect((await api.post({ action: "preview", requestId: randomUUID(), text: "检查引用资料",
      reference: { kind: "reply", id: "not-a-uuid" } })).status).toBe(400);
    expect((await api.list()).body.plans).toEqual([]);
    const reference = await appendMessage(sc, "方案一：检查 demo 的文档目录。");
    const card = await api.preview("检查引用资料", randomUUID(), reference);
    expect(card.status).toBe(200);
    await sc.run("runtime", { type: "dot.message.exclude", payload: {
      dotId: sc.dotId, sessionId: reference.sessionId, ordinal: reference.ordinal,
    } });
    expect((await api.action(card.body, "edit", { items: card.body.items.map(editable) })).status).toBe(409);
    expect((await api.action(card.body, "approve", { selected: [0] })).status).toBe(409);
    expect(sc.model.requests).toHaveLength(0);
    noExecution(sc);
  } finally { await sc.close(); }
});

test("S2 selecting the second quoted scheme preserves the chosen facts and owner prohibitions without approval", async () => {
  const sc = await Scenario.create({ http: true });
  try {
    const web = await owner(() => sc), api = web.plans();
    const path = "/dots/" + encodeURIComponent(sc.dotId) + "/dialogue";
    const url = path + "?sessionId=" + encodeURIComponent(api.scope.sessionId ?? "")
      + "&contextGeneration=" + api.scope.contextGeneration;
    const model = await web.request<{ model: { revision: string; available: boolean } }>("GET", url);
    expect(model.body.model.available).toBe(true);
    const requestId = randomUUID();
    sc.model.script(fauxAssistantMessage("方案一：检查 demo 的构建日志，不要安装依赖。\n方案二：检查 demo 的文档目录，不要发布。"));
    expect((await web.request("POST", path, { ...api.scope, requestId, text: "给我两个检查方案，不要联网",
      modelRevision: model.body.model.revision, confirmModel: true })).status).toBe(200);
    await expect.poll(async () => (await web.request<{ items: { id: string; state: string }[] }>("GET", url))
      .body.items.find(i => i.id === requestId)?.state, { timeout: 10000 }).toBe("answered");
    const card = await api.preview("使用第二个方案；不要改文件", randomUUID(), { kind: "reply", id: requestId });
    expect(card.status, JSON.stringify(card.body)).toBe(200);
    expect(card.body.state).toBe("preview");
    expect(card.body.items).toHaveLength(1);
    expect(card.body.items[0]!.description).toContain("检查 demo 的文档目录");
    expect(card.body.items[0]!.description).not.toContain("构建日志");
    expect(card.body.decisions).toEqual([expect.stringContaining("第二个方案 · 检查 demo 的文档目录")]);
    expect(card.body.restrictions).toEqual(expect.arrayContaining(["不要改文件", "不要联网", "不要发布"]));
    expect(card.body.restrictions).not.toContain("不要安装依赖");
    expect(card.body.sourceLabel).toBe("给我两个检查方案，不要联网");
    const other = (await owner(() => sc)).plans();
    expect((await other.preview("使用第二个方案", randomUUID(), { kind: "reply", id: requestId })).status).toBe(409);
    const ambiguous = await appendMessage(sc, "方案二：检查 demo 的目录。\n方案二：检查 demo 的日志。");
    expect((await api.preview("使用第二个方案", randomUUID(), ambiguous)).status).toBe(400);
    expect(sc.model.requests).toHaveLength(1);
    noExecution(sc);
  } finally { await sc.close(); }
});

test("S2 damaged encrypted cards fail closed without a plaintext fallback or a replacement execution", async () => {
  const sc = await Scenario.create({ http: true });
  try {
    const api = (await owner(() => sc)).plans();
    const card = await api.preview("检查 demo 的损坏回执恢复");
    expect(card.status).toBe(200);
    sc.app.db.run("UPDATE goal_receipts SET ciphertext=zeroblob(length(ciphertext)) WHERE request_hash GLOB 'plan:*'");
    expect((await api.list()).status).toBe(409);
    expect((await api.action(card.body, "save")).status).toBe(409);
    expect((await api.action(card.body, "approve", { selected: [0] })).status).toBe(409);
    expect(sc.model.requests).toHaveLength(0);
    noExecution(sc);
  } finally { await sc.close(); }
});

test.each(["OPENDOTS_DISABLE_CONVERSATION_PLANS", "OPENDOTS_DISABLE_NEW_GOALS"])(
  "S2 %s disables card actions after restart while the Dot status remains readable", async flag => {
    let sc = await Scenario.create({ http: true });
    try {
      const web = await owner(() => sc), api = web.plans();
      const card = await api.preview("检查 demo 的开关边界");
      expect(card.status).toBe(200);
      sc = await sc.restart({ app: { port: 0, hostEnv: { ...sc.hostEnv, [flag]: "1" } } });
      expect((await api.list()).status).toBe(503);
      expect((await api.preview("检查另一个项目资料")).status).toBe(503);
      for (const action of ["edit", "save", "discard", "approve"])
        expect((await api.action(card.body, action,
          action === "edit" ? { items: card.body.items.map(editable) } : action === "approve" ? { selected: [0] } : {})).status)
          .toBe(503);
      expect((await web.request("GET", "/dots/" + encodeURIComponent(sc.dotId))).status).toBe(200);
      expect(sc.model.requests).toHaveLength(0);
      noExecution(sc);
    } finally { await sc.close(); }
  });
