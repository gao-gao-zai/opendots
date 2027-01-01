// SPDX-License-Identifier: GPL-3.0-or-later
// Scripted-model integration contracts, not a measurement of real model understanding.
// Every model result below is supplied by the fixture; HTTP validation, contextual input,
// receipt persistence, metering and the absence of execution use production paths.
import { expect, test } from "vitest";
import { Scenario, webClient, fauxAssistantMessage, fauxToolCall, type WebClient } from "../src/index.ts";

type SuggestionKind = "clarify" | "proposal" | "status" | "evidence" | "config_help" | "config_edit" | "control";
type Item = { id: string; state: string; answer?: string; error?: string;
  suggestion?: { kind: SuggestionKind; draft?: string } };
type Page = { items: Item[]; model: { available: boolean; revision: string } };

async function dialogue(sc: Scenario, web?: WebClient, dotId = sc.dotId) {
  web ??= await webClient(sc);
  const client = web;
  const dot = sc.app.store.get("dots", dotId)!;
  const scope = { sessionId: dot.currentSessionId, contextGeneration: dot.contextGeneration ?? 1 };
  const path = "/dots/" + encodeURIComponent(dotId) + "/dialogue";
  const url = path + "?sessionId=" + encodeURIComponent(scope.sessionId ?? "") + "&contextGeneration=" + scope.contextGeneration;
  const read = async () => {
    const result = await client.get<Page>(url);
    expect(result.status).toBe(200);
    return result.body;
  };
  const { model } = await read();
  expect(model.available).toBe(true);
  const input = (text: string) => ({ commandId: undefined, ...scope, text, requestId: crypto.randomUUID(),
    modelRevision: model.revision, confirmModel: true });
  const post = (body: Record<string, unknown>) => client.post<Item>(path, body);
  const wait = async (id: string, state = "answered") => {
    await expect.poll(async () => (await read()).items.find(item => item.id === id)?.state,
      { timeout: 10000 }).toBe(state);
    return (await read()).items.find(item => item.id === id)!;
  };
  const done = async (text: string, extra: Record<string, unknown> = {}) => {
    const body = { ...input(text), ...extra };
    expect((await post(body)).status).toBe(200);
    return await wait(body.requestId);
  };
  return { web: client, path, url, scope, read, input, post, wait, done };
}

function noExecution(sc: Scenario, initialDeliveries: unknown[] = []) {
  expect(sc.app.store.find("deliveries", {})).toEqual(initialDeliveries);
  for (const name of ["agents", "workOrders"] as const)
    expect(sc.app.store.find(name, {})).toEqual([]);
  expect(sc.events("goal.created")).toEqual([]);
  expect(sc.app.db.all("SELECT command_id FROM command_receipts WHERE command_type='goal.approve_plan'")).toEqual([]);
  for (const request of sc.model.requests)
    expect(request.messages.flatMap(message => message.role === "system" ? message.toolsAdded ?? [] : [])).toEqual([]);
}

function paidTurns(sc: Scenario) {
  return sc.app.store.find("dotTurns", {}).filter(turn => turn.purpose === "private_chat");
}

function userInput(sc: Scenario, index: number) {
  const messages = sc.model.requests[index]!.messages.filter(message => message.role === "user");
  expect(messages).toHaveLength(1);
  const content = messages[0]!.content;
  const text = typeof content === "string" ? content : content.map(block =>
    block.type === "text" ? block.text : "").join("");
  return JSON.parse(text) as { previous: { question: string; answer: string }[]; question: string };
}

test("guidance: the same follow-up carries only the chosen ordinary pair, and suggestions never dispatch", async () => {
  const sc = await Scenario.create({ http: true });
  try {
    const api = await dialogue(sc);
    const seedQuestion = "我想把这些活动记录按月份整理，应该先做什么？";
    const seedAnswer = "可以先列出月份和字段，再检查缺项。";
    const followQuestion = "就按这个办法开始，先给我一个草稿。";
    const draft = "按月份整理活动记录，先列字段并检查缺项；交付草稿供本人确认。";
    sc.model.script(
      fauxAssistantMessage(JSON.stringify({ intent: "answer", reply: seedAnswer })),
      fauxAssistantMessage("另一条独立回答，不应被自动导入"),
      fauxAssistantMessage(JSON.stringify({ intent: "clarify", reply: "请说明你指哪一个办法。" })),
      fauxAssistantMessage(JSON.stringify({ intent: "proposal", reply: "已整理成待确认草稿。", draft })),
      fauxAssistantMessage(JSON.stringify({ intent: "clarify", reply: "这只是引用说明，请明确本次修改的对象。" })),
    );
    const seed = await api.done(seedQuestion);
    expect(seed.answer).toBe(seedAnswer);
    expect(seed.suggestion).toBeUndefined();
    await api.done("随便聊一句与整理无关的话");
    const standalone = await api.done(followQuestion);
    expect(standalone.suggestion).toEqual({ kind: "clarify" });
    expect(JSON.stringify(sc.model.requests[2]!.messages)).not.toContain(seedAnswer);
    const continued = await api.done(followQuestion, { contextIds: [seed.id] });
    expect(continued).toMatchObject({ answer: "已整理成待确认草稿。", suggestion: { kind: "proposal", draft } });
    expect(userInput(sc, 3)).toEqual({ previous: [{ question: seedQuestion, answer: seedAnswer }], question: followQuestion });
    expect(JSON.stringify(sc.model.requests[3]!.messages)).not.toContain("另一条独立回答");
    const quoted = await api.done("把它换掉", { reference: { kind: "reply", id: seed.id } });
    expect(quoted.suggestion).toEqual({ kind: "clarify" });
    expect(userInput(sc, 4)).toEqual({ previous: [{ question: seedQuestion, answer: seedAnswer }], question: "把它换掉" });
    expect(sc.model.requests).toHaveLength(5);
    expect(paidTurns(sc)).toHaveLength(5);
    expect(paidTurns(sc).every(turn => turn.modelRequests === 1)).toBe(true);
    noExecution(sc);
  } finally { await sc.close(); }
});

test("guidance: preview binds a suggestion to its answer, retains scope, and only splits the draft into work", async () => {
  const sc = await Scenario.create({ http: true });
  try {
    const api = await dialogue(sc);
    const path = api.path.replace(/dialogue$/, "plans");
    const draft = "核对导出格式";
    const original = "就按第一个方案开始，先给我草稿，硬预算 3 美元，仅用当前账号";
    sc.model.script(fauxAssistantMessage("1. 检查导出格式，不要读取私人目录。\n2. 禁止核对任何文件。"),
      fauxAssistantMessage(JSON.stringify({ intent: "proposal", reply: "请先核对", draft })));
    const seed = await api.done("如何检查数据，禁止发布");
    const item = await api.done(original, { contextIds: [seed.id] });
    expect(item.suggestion).toEqual({ kind: "proposal", draft });
    const body = { commandId: undefined, ...api.scope, action: "preview", requestId: crypto.randomUUID(), text: draft, suggestionId: item.id };
    const other = await webClient(sc);
    expect((await other.post(path, body)).status).toBe(409);
    for (const bad of [{ suggestionId: seed.id }, { text: "别的草稿" }, { reference: { kind: "reply", id: seed.id } },
      { contextGeneration: api.scope.contextGeneration + 1 }]) expect((await api.web.post(path, { ...body, ...bad })).status).toBe(409);
    const result = await api.web.post<{ id: string; version: string; items: { description: string; issues: string[] }[];
      sourceLabel: string; restrictions: string[] }>(path, body);
    expect(result.status).toBe(200);
    const plan = result.body;
    expect(plan.sourceLabel).toBe(original);
    expect(plan.items.map(item => item.description)).toEqual([draft]);
    expect(plan.restrictions).toEqual(expect.arrayContaining(["硬预算 3 美元", "仅用当前账号", "禁止发布", "不要读取私人目录"]));
    expect(plan.restrictions).not.toContain("禁止核对任何文件");
    expect(plan.items[0]!.issues.join(" ")).toContain("读取范围限制");
    expect(plan.items[0]!.issues.join(" ")).toContain("硬上限");
    expect((await api.web.post(path, body)).body).toMatchObject({ id: plan.id, version: plan.version });
    expect((await api.web.post(path, { ...body, suggestionId: undefined })).status).toBe(409);
    expect(sc.model.requests).toHaveLength(2);
    noExecution(sc);
  } finally { await sc.close(); }
});

test("guidance: one to three contextual answers retain creation order without importing their parents", async () => {
  const sc = await Scenario.create({ http: true });
  try {
    const api = await dialogue(sc);
    sc.model.script(...Array.from({ length: 5 }, (_, i) => fauxAssistantMessage("回答 " + i)));
    const one = await api.done("第一问"), two = await api.done("第二问"), three = await api.done("第三问");
    const withThree = await api.done("合起来解释", { contextIds: [one.id, two.id, three.id] });
    expect(userInput(sc, 3)).toEqual({ previous: [
      { question: "第一问", answer: "回答 0" }, { question: "第二问", answer: "回答 1" },
      { question: "第三问", answer: "回答 2" },
    ], question: "合起来解释" });
    // A contextual answer is still ordinary, but its own prior window is never expanded recursively.
    await api.done("只解释最后两条", { contextIds: [three.id, withThree.id] });
    expect(userInput(sc, 4)).toEqual({ previous: [
      { question: "第三问", answer: "回答 2" }, { question: "合起来解释", answer: "回答 3" },
    ], question: "只解释最后两条" });
    noExecution(sc);
  } finally { await sc.close(); }
});

test("guidance: malformed, foreign, reordered or referenced context is rejected before a model request", async () => {
  const sc = await Scenario.create({ http: true, dots: [
    { key: "first", name: "记录助手", charter: "整理记录" },
    { key: "second", name: "复核助手", charter: "复核记录" },
  ] });
  try {
    const initialDeliveries = structuredClone(sc.app.store.find("deliveries", {}));
    const api = await dialogue(sc);
    sc.model.script(fauxAssistantMessage("一"), fauxAssistantMessage("二"), fauxAssistantMessage("引用的回答"));
    const one = await api.done("第一条"), two = await api.done("第二条");
    const referenced = await api.done("解释第一条", { reference: { kind: "reply", id: one.id } });
    const requestsBefore = sc.model.requests.length;
    const assertRejected = async (body: Record<string, unknown>, target = api) => {
      expect([400, 409]).toContain((await target.post(body)).status);
      expect(sc.model.requests).toHaveLength(requestsBefore);
      expect(paidTurns(sc)).toHaveLength(requestsBefore);
    };
    for (const contextIds of [[], [one.id, two.id, one.id, two.id], [one.id, one.id],
      ["not-a-uuid"], [crypto.randomUUID()], [two.id, one.id], [referenced.id]])
      await assertRejected({ ...api.input("继续"), contextIds });
    await assertRejected({ ...api.input("继续"), contextIds: [one.id], reference: { kind: "reply", id: one.id } });
    await assertRejected({ ...api.input("继续"), contextIds: [one.id], sessionId: "other-session" });
    await assertRejected({ ...api.input("继续"), contextIds: [one.id], contextGeneration: api.scope.contextGeneration + 1 });
    const foreignOwner = await dialogue(sc);
    await assertRejected({ ...foreignOwner.input("继续"), contextIds: [one.id] }, foreignOwner);
    expect((await foreignOwner.read()).items).toEqual([]);
    const foreignDot = await dialogue(sc, api.web, sc.dots.second!);
    await assertRejected({ ...foreignDot.input("继续"), contextIds: [one.id] }, foreignDot);
    expect((await api.read()).items).toHaveLength(3);
    noExecution(sc, initialDeliveries);
  } finally { await sc.close(); }
});

test("guidance: unanswered and failed records cannot enter the paid context window", async () => {
  const sc = await Scenario.create({ http: true });
  const gate = Promise.withResolvers<void>();
  try {
    const api = await dialogue(sc);
    sc.model.script(async () => { await gate.promise; return fauxAssistantMessage(fauxToolCall("agent_start", {})); });
    const pending = api.input("等待中的问题");
    expect((await api.post(pending)).status).toBe(200);
    await api.wait(pending.requestId, "answering");
    const rejected = await api.post({ ...api.input("把上一问作为上下文"), contextIds: [pending.requestId] });
    expect([400, 409]).toContain(rejected.status);
    const queued = api.input("队列中的问题");
    expect((await api.post(queued)).body.state).toBe("queued");
    expect([400, 409]).toContain((await api.post({ ...api.input("引用队列问题"), contextIds: [queued.requestId] })).status);
    expect((await api.web.post<Item>(api.path + "/" + queued.requestId + "/cancel",
      { commandId: undefined, ...api.scope })).body.state).toBe("cancelled");
    expect([400, 409]).toContain((await api.post({ ...api.input("引用撤回问题"), contextIds: [queued.requestId] })).status);
    expect(sc.model.requests).toHaveLength(1);
    gate.resolve();
    await api.wait(pending.requestId, "failed");
    expect([400, 409]).toContain((await api.post({ ...api.input("再次引用失败记录"), contextIds: [pending.requestId] })).status);
    expect(sc.model.requests).toHaveLength(1);
    expect(paidTurns(sc)).toHaveLength(1);
    noExecution(sc);
  } finally { gate.resolve(); await sc.close(); }
});

test("guidance: a new session or resource generation cannot reuse ordinary contextual records", async () => {
  const sc = await Scenario.create({ http: true });
  try {
    const old = await dialogue(sc);
    sc.model.script(fauxAssistantMessage("旧会话说明"), fauxAssistantMessage("本会话说明"));
    const first = await old.done("记下一条普通问答");
    await sc.run("user", { type: "dot.session.start_new", payload: { dotId: sc.dotId } });
    await sc.settle();
    const current = await dialogue(sc, old.web);
    expect(current.scope.sessionId).not.toBe(old.scope.sessionId);
    expect((await old.post({ ...old.input("旧页继续"), contextIds: [first.id] })).status).toBe(409);
    expect([400, 409]).toContain((await current.post({ ...current.input("新页引用旧记录"), contextIds: [first.id] })).status);
    const second = await current.done("当前会话里的普通问答");
    await sc.run("user", { type: "dot.update", payload: { dotId: sc.dotId, charter: "职责已变化，重新核对上下文" } });
    await sc.settle();
    const changed = await dialogue(sc, old.web);
    expect(changed.scope.contextGeneration).toBeGreaterThan(current.scope.contextGeneration);
    expect([400, 409]).toContain((await changed.post({ ...changed.input("引用旧职责中的问答"), contextIds: [second.id] })).status);
    expect(sc.model.requests).toHaveLength(2);
    expect(paidTurns(sc)).toHaveLength(2);
    noExecution(sc);
  } finally { await sc.close(); }
});

test("guidance: contextual replay is bound to the same ordered IDs and charges exactly once", async () => {
  const sc = await Scenario.create({ http: true });
  const gate = Promise.withResolvers<void>();
  try {
    const api = await dialogue(sc);
    sc.model.usage = { input: 101, output: 7, cacheRead: 11, cacheWrite: 13 };
    sc.model.script(fauxAssistantMessage("背景一"), fauxAssistantMessage("背景二"),
      async () => { await gate.promise; return fauxAssistantMessage(JSON.stringify({ intent: "proposal", reply: "请确认草稿。", draft: "整理活动记录" })); });
    const one = await api.done("背景第一问"), two = await api.done("背景第二问");
    const request = { ...api.input("开始整理"), contextIds: [one.id, two.id] };
    expect((await api.post(request)).status).toBe(200);
    await api.wait(request.requestId, "answering");
    expect((await api.post(request)).status).toBe(200);
    expect((await api.post({ ...request, contextIds: [two.id] })).status).toBe(409);
    expect((await api.post({ ...request, contextIds: undefined })).status).toBe(409);
    expect((await api.post({ ...request, text: "不同的问题" })).status).toBe(409);
    gate.resolve();
    const answered = await api.wait(request.requestId);
    expect(answered.suggestion).toEqual({ kind: "proposal", draft: "整理活动记录" });
    expect((await api.post(request)).body).toEqual(answered);
    expect((await api.read()).items.filter(item => item.id === request.requestId)).toEqual([answered]);
    expect(sc.model.requests).toHaveLength(3);
    expect(paidTurns(sc)).toHaveLength(3);
    expect(paidTurns(sc).every(turn => turn.modelRequests === 1)).toBe(true);
    expect(paidTurns(sc).reduce((sum, turn) => sum + (turn.inputTokens ?? 0), 0)).toBe(303);
    expect(paidTurns(sc).reduce((sum, turn) => sum + (turn.outputTokens ?? 0), 0)).toBe(21);
    expect(paidTurns(sc).reduce((sum, turn) => sum + (turn.cacheReadTokens ?? 0), 0)).toBe(33);
    expect(paidTurns(sc).reduce((sum, turn) => sum + (turn.cacheWriteTokens ?? 0), 0)).toBe(39);
    expect(sc.app.db.all("SELECT request_hash FROM goal_receipts WHERE request_hash GLOB 'dialogue:*'")).toHaveLength(3);
    noExecution(sc);
  } finally { gate.resolve(); await sc.close(); }
});

test("guidance: each supported suggestion is data, and text-only answers remain compatible", async () => {
  const sc = await Scenario.create({ http: true });
  try {
    const api = await dialogue(sc);
    const settings = structuredClone(sc.app.store.settings());
    const dotBefore = structuredClone(sc.app.store.get("dots", sc.dotId));
    const kinds: SuggestionKind[] = ["clarify", "proposal", "status", "evidence", "config_help", "config_edit", "control"];
    sc.model.script(fauxAssistantMessage("普通文字回答"), ...kinds.map(kind => fauxAssistantMessage(JSON.stringify({
      intent: kind, reply: "待本人核对：" + kind, ...(kind === "proposal" ? { draft: "准备一份月度记录草稿" } : {}),
    }))));
    const plain = await api.done("先普通聊一句");
    expect(plain.answer).toBe("普通文字回答");
    expect(plain.suggestion).toBeUndefined();
    for (const kind of kinds) {
      const item = await api.done("给出一种建议：" + kind);
      expect(item.answer).toBe("待本人核对：" + kind);
      expect(item.suggestion).toEqual({ kind, ...(kind === "proposal" ? { draft: "准备一份月度记录草稿" } : {}) });
      expect(sc.app.store.settings()).toEqual(settings);
      const dotAfter = sc.app.store.get("dots", sc.dotId)!;
      expect(dotAfter.status).toBe(dotBefore!.status);
      expect(dotAfter.permissionCeiling).toBe(dotBefore!.permissionCeiling);
      expect(dotAfter.model).toEqual(dotBefore!.model);
      noExecution(sc);
    }
    expect(sc.model.requests).toHaveLength(8);
    expect(paidTurns(sc)).toHaveLength(8);
    expect(paidTurns(sc).every(turn => turn.modelRequests === 1)).toBe(true);
  } finally { await sc.close(); }
});

test("guidance: malformed or authority-expanding model structures cannot become actionable suggestions", async () => {
  const sc = await Scenario.create({ http: true });
  try {
    const api = await dialogue(sc);
    const invalid = [
      '{"intent":"proposal","reply":"草稿",',
      JSON.stringify({ intent: "proposal", reply: "缺少草稿" }),
      JSON.stringify({ intent: "proposal", reply: "空草稿", draft: "   " }),
      JSON.stringify({ intent: "control", reply: "越权", permissions: ["write"], execute: true }),
      JSON.stringify({ intent: "proposal", reply: "伪造工具", draft: "整理", toolCalls: [{ name: "agent_start", arguments: {} }] }),
      JSON.stringify({ intent: "control", reply: "伪造授权", approved: true, confirmationRequired: false }),
      JSON.stringify({ intent: "agent_start", reply: "未知种类" }),
      JSON.stringify({ intent: "proposal", reply: 123, draft: "整理" }),
      JSON.stringify([{ intent: "control", reply: "数组不是合同" }]),
    ];
    sc.model.script(...invalid.map(text => fauxAssistantMessage(text)));
    for (const [index] of invalid.entries()) {
      const request = api.input("只检验返回结构 " + index);
      expect((await api.post(request)).status).toBe(200);
      await expect.poll(async () => (await api.read()).items.find(item => item.id === request.requestId)?.state,
        { timeout: 10000 }).toMatch(/^(?:answered|failed)$/);
      const item = (await api.read()).items.find(item => item.id === request.requestId)!;
      expect(item.suggestion).toBeUndefined();
      // Invalid envelopes may fail closed or remain inert text for compatibility.
      if (item.state === "answered") expect(typeof item.answer).toBe("string");
      noExecution(sc);
    }
    expect(sc.model.requests).toHaveLength(invalid.length);
    expect(paidTurns(sc)).toHaveLength(invalid.length);
    expect(paidTurns(sc).every(turn => turn.modelRequests === 1)).toBe(true);
  } finally { await sc.close(); }
});
