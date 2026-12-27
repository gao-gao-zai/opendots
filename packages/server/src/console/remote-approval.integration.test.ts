// SPDX-License-Identifier: GPL-3.0-or-later
// C61: real SQLite bus, private-chat service and browser HTTP routes; no executor/model process.
import { createHash, generateKeyPairSync, randomUUID, sign } from "node:crypto";
import { expect, it, vi } from "vitest";
import { CODEX_CAPABILITIES, CommandBody, remoteRuntimeId, TOOLSET_VERSION, type Command, type BotCard, type ConsolePermission } from "@opendots/contracts";
import { decide } from "@opendots/core";
import { SqliteEffectStore } from "../executor/store.ts";
import { openDatabase } from "../db/database.ts";
import { SqliteStore } from "../store/sqlite-store.ts";
import { CommandBus } from "../bus/command-bus.ts";
import { createFaux } from "../dot/testing/faux.ts";
import { planGoal, privateChat as isolatedChat } from "../http/goal-preview.ts";
import { ManagedRuntime } from "../managed-context/runtime.ts";
import { ManagedContexts } from "../managed-context/store.ts";
import { remoteSpawnApproval } from "../managed-context/remote-approval.ts";
import { createMessaging } from "../messaging/service.ts";
import { Conversation } from "../messaging/conversation.ts";
import { Projector } from "../store/projector.ts";
import { fx } from "../store/fixtures.ts";
import { sampleFacts } from "../remote/test-fixtures.ts";
import type { VaultManager } from "../secrets/manager.ts";
import { Access } from "./access.ts";
import { restrictedApp } from "./gateway.ts";
import { shortCode } from "./order-summary.ts";

const origin = "https://desk.test:9443";
// sha256(JSON.stringify(id)) starts with eight digits, without mocking the renderer.
const numericRequestId = "request_numeric_59";
const numericRequestCode = "71790869";

it.each(["qq", "telegram"] as const)("S16 %s 无法远程批准的派发可编号定位，回主控拒绝后查询真实状态", async platform => {
  const env = await setup(undefined, numericRequestId);
  try {
    const { dot, w, target, agent, request } = await queuedStep(env);
    env.projector.upsert("agents", { ...agent, network: true });
    const chat = privateChat(env, platform, dot.id); currentPermit(env);
    const browser = await env.pair(["inbox", "steps"], target);
    expect((await snapshot(env, browser.cookie)).inbox).toEqual([]);
    await chat.send("/inbox"); await chat.click("本机检查");
    await chat.send("/inbox " + numericRequestCode);
    const card = chat.cards.at(-1)!;
    expect(card.title).toBe("待办 " + numericRequestCode);
    expect(card.lines.join("\n")).toContain("主控 → 收件箱 → 等你处理");
    expect(card.lines.join("\n")).toContain("「按待办编号定位」输入 " + numericRequestCode);
    expect(card.lines.join("\n")).toContain("请求编号 · " + request);
    expect(card.lines.join("\n")).toContain("/inbox " + numericRequestCode);
    expect(card.lines.join("\n")).toContain("/status " + shortCode(w.id));
    expect(card.buttons.some(b => /验证派出|允许派出/.test(b.label))).toBe(false);
    expect(chat.bot.pending()).toBeUndefined();
    expect(env.store.get("requests", request)!.status).toBe("pending");
    expect(env.store.effects({ type: ["agent.start"] })).toHaveLength(0);

    await runCommand(env, "user", { type: "request.respond", payload: {
      requestId: request, by: "user", optionId: "reject", text: "CONTROLLER-PRIVATE-DECISION",
    } });
    expect(env.store.get("requests", request)!.status).toBe("resolved");
    const reads = vi.spyOn(env.store, "find");
    await chat.send("/inbox " + numericRequestCode);
    expect(reads.mock.calls.filter(([collection]) => collection === "requests")).toHaveLength(0);
    reads.mockRestore();
    const status = chat.cards.at(-1)!;
    expect(status.title).toBe("待办状态 " + numericRequestCode);
    expect(status.lines).toContain("状态 · 已处理");
    expect(status.lines.join("\n")).toContain("已处理不代表获准、已启动或执行完成");
    expect(status.lines.join("\n")).not.toContain("CONTROLLER-PRIVATE-DECISION");
    expect(status.buttons).toEqual([]);
    expect(chat.bot.pending()).toBeUndefined();
    expect(env.store.effects({ type: ["agent.start"] })).toHaveLength(0);
    await chat.send("/inbox");
    expect(chat.cards.at(-1)!.buttons).toEqual([]);
  } finally { env.close(); }
});

it.each(["qq", "telegram"] as const)("S16 %s 结束状态查询保持当前授权且不重放正文、响应或原生参数", async platform => {
  const env = await setup(undefined, numericRequestId);
  try {
    const { dot, request } = await queuedStep(env);
    const chat = privateChat(env, platform, dot.id);
    await chat.send("/inbox " + numericRequestCode);
    expect(chat.cards.at(-1)!.title).toBe("无法唯一定位当前可见待办");
    const original = env.store.get("requests", request)!;
    for (const status of ["answered", "resolved", "expired", "cancelled"] as const) {
      env.projector.upsert("requests", { ...original, status, body: "RAW-PRIVATE-BODY",
        response: { note: "RAW-PRIVATE-RESPONSE" }, nativeParams: { path: "/private/params" } });
      await chat.send("/inbox " + request);
      const card = chat.cards.at(-1)!;
      expect(card.title).toBe("待办状态 " + numericRequestCode);
      expect(card.buttons).toEqual([]);
      expect(JSON.stringify(card)).not.toMatch(/RAW-PRIVATE|\/private\/params/);
    }
    await chat.send("/inbox " + numericRequestCode.slice(0, 7));
    expect(chat.cards.at(-1)!.title).toBe("无法唯一定位当前可见待办");

    env.projector.upsert("requests", { ...original, status: "expired", responseCapability: "not_resumable" });
    await chat.send("/inbox " + request);
    const hidden = chat.cards.at(-1)!;
    expect(hidden.title).toBe("无法唯一定位当前可见待办");
    expect(hidden.lines.join("\n")).not.toContain("状态 ·");

    env.projector.upsert("requests", { ...original, status: "resolved" });
    const owner = env.store.get("dots", dot.id)!;
    env.projector.upsert("dots", { ...owner, projectIds: [] });
    await chat.send("/inbox " + request);
    expect(chat.cards.at(-1)!.title).toBe(hidden.title);
    env.projector.upsert("dots", owner);
    chat.bot.binding.allow = [];
    await chat.send("/inbox " + request);
    expect(chat.cards.at(-1)).toEqual(expect.objectContaining({ title: hidden.title, lines: hidden.lines }));
    expect(env.store.effects({ type: ["agent.start"] })).toHaveLength(0);
  } finally { env.close(); }
});

it.each(["qq", "telegram"] as const)("S16 %s 主控处理类型仅返回定位指引，不展示原生动作参数或新增批准按钮", async platform => {
  const env = await setup(undefined, numericRequestId);
  try {
    const { dot, request } = await queuedStep(env);
    env.projector.upsert("requests", { ...env.store.get("requests", request)!, kind: "agent_approval",
      responseCapability: "live", body: "RAW-NATIVE-ACTION", nativeParams: { command: "RAW-NATIVE-COMMAND" } });
    const chat = privateChat(env, platform, dot.id);
    await chat.send("/inbox " + request);
    const card = chat.cards.at(-1)!;
    expect(card.lines.join("\n")).toContain("主控 → 收件箱 → 等你处理");
    expect(card.lines.join("\n")).not.toMatch(/RAW-NATIVE/);
    expect(card.buttons).toEqual([]);
    expect(chat.bot.pending()).toBeUndefined();
    expect(env.store.get("requests", request)!.status).toBe("pending");
    expect(env.store.effects({ type: ["agent.start"] })).toHaveLength(0);
  } finally { env.close(); }
});

async function setup(reportedUsd?: number, requestId?: string) {
  const db = openDatabase(":memory:");
  const store = new SqliteStore(db);
  const clock = { now: () => new Date().toISOString(), nowMs: Date.now };
  const ids = { newId: (kind: string) => kind === "request" && requestId ? requestId : kind + "_" + randomUUID() };
  const bus = new CommandBus({ store, db, clock, decide, ids });
  const redact = (s: string) => s.replaceAll("SECRET", "隐藏");
  const { faux, streamSimple } = createFaux();
  const inputs: string[] = [];
  const planner = { resolveModel: async () => ({ model: faux.getModel() }), redact,
    streamSimple: (async (model, context, options) => {
      inputs.push(JSON.stringify(context));
      const stream = await streamSimple(model, context, options);
      // The faux provider recalculates usage from its price list. Simulate an
      // independent provider bill at the stream boundary, after that step.
      if (reportedUsd !== undefined) {
        const result = stream.result.bind(stream);
        stream.result = async () => {
          const reply = await result();
          reply.usage.cost.total = reportedUsd;
          return reply;
        };
      }
      return stream;
    }) satisfies typeof streamSimple };
  let available = true;
  const deps = { db, store, bus, clock, open: () => available, redact,
    chat: isolatedChat({ store, clock, sink: bus, ids }, planner),
    vault: { mode: () => "passphrase", verifyBotOwner: async (v: string) => { if (v !== "test") throw new Error("rejected"); } } as VaultManager };
  const chats: Conversation[] = [];
  const access = new Access({ ...deps,
    messaging: () => ({
      dispatchVerifications: () => chats.flatMap(chat => chat.dispatchVerification() ?? []),
      isBotAudienceCurrent: (dotId, audience) => chats.some(chat => chat.isAudienceCurrent(dotId, audience)),
    }),
    plan: (prompt, commandId, scope, signal, authorized, chief) => planGoal(
      { store, clock, sink: bus, ids, goalPlanner: planner }, { prompt, commandId, scope }, signal, authorized, id => id === chief),
  }, "测试主控");
  const app = restrictedApp(origin, access);
  const post = (path: string, body: unknown, cookie = "", headers = {}) => app.request(origin + path, {
    method: "POST", headers: { host: new URL(origin).host, origin, "x-od-console": "1", "content-type": "application/json", cookie, ...headers },
    body: JSON.stringify(body),
  });
  for (const name of ["项目助手", "不在许可中"]) {
    const result = await bus.submit({ commandId: randomUUID(), actor: "user", issuedAt: clock.now(),
      body: CommandBody.parse({ type: "dot.create", payload: { name, allowHostAgents: true, model: { provider: "fake", modelId: "fake" } } }) });
    expect(result.status).toBe("accepted");
    // 这个离线夹具没有常驻执行器。按实际顺序领取轮转动作、创建初始会话并回报完成。
    const dot = store.find("dots", { name })[0]!;
    expect(dot).toMatchObject({ rotating: true, currentSessionId: null });
    const { effectId } = store.effects({ type: ["dot.session.rotate"] }).find(e =>
      e.body.type === "dot.session.rotate" && e.body.payload.dotId === dot.id)!;
    const effects = new SqliteEffectStore(db.raw);
    expect(effects.claim(effectId, clock.now())).not.toBeNull();
    const rotated = await bus.submit({ commandId: randomUUID(), actor: "runtime", issuedAt: clock.now(),
      body: CommandBody.parse({ type: "dot.session.rotated", payload: { dotId: dot.id, oldSessionId: null,
        newSession: { nonce: randomUUID().slice(0, 8), systemPrompt: "离线测试", tools: [], toolsetVersion: TOOLSET_VERSION } } }) });
    expect(rotated.status, JSON.stringify(rotated)).toBe("accepted");
    const completion = await bus.submit({ commandId: randomUUID(), actor: "executor", issuedAt: clock.now(),
      body: CommandBody.parse({ type: "effect.result", payload: { effectId, effectType: "dot.session.rotate", outcome: "succeeded", result: {} } }) });
    expect(completion.status, JSON.stringify(completion)).toBe("accepted");
    effects.finish(effectId, "succeeded", null, clock.now());
    expect(store.get("dots", dot.id)).toMatchObject({ rotating: false, currentSessionId: expect.any(String), status: "idle" });
  }
  const target = access.info(origin).targets.find(t => t.label.startsWith("项目助手") && t.label.includes("资料整理"))!.id;
  const action = { op: "create", target, title: "检查", description: "列出结果", budget: 1, criteria: ["说明依据"] };
  async function pair(permissions: ConsolePermission[] = [], t: string | string[] = target) {
    const label = "手机";
    const token = access.issue();
    const res = await post("/join", { label, token });
    const cookie = res.headers.get("set-cookie")!.split(";")[0]!;
    const pending = access.info(origin).candidates[0]!;
    expect(await res.json()).toEqual({ check: pending.check });
    expect((await post("/join", { label, token })).status).toBe(403);
    expect((await post("/snapshot", {}, cookie)).status).toBe(401);
    expect(await (await post("/claim", {}, cookie)).json()).toEqual({ pending: true });
    access.approve({ action: "approve", check: pending.check, id: pending.id, hours: 1, maxUsd: 2, targets: Array.isArray(t) ? t : [t], permissions });
    const claim = await post("/claim", {}, cookie);
    const auth = claim.headers.get("set-cookie")!;
    expect(auth).toContain("Secure; HttpOnly; SameSite=Strict; Path=/");
    expect((await post("/claim", {}, cookie)).status).toBe(403);
    return { cookie: auth.split(";")[0]!, id: pending.id };
  }
  const projector = new Projector(db);
  const runtime = new ManagedRuntime({
    sink: bus, feed: bus, store, clock, contexts: new ManagedContexts(db, store, redact), enabled: () => true,
    resolveModel: planner.resolveModel, streamSimple: planner.streamSimple, redactText: redact,
    consoleSignal: (command, delivery) => access.questionSignal(command, delivery),
    submitConsoleReply: (command, guard) => bus.submitGuarded(command, guard),
    onError: () => { throw new Error("问答轮次意外失败"); },
  });
  return { db, store, bus, deps, chats, access, post, action, pair, projector, runtime, inputs, faux,
    online(value: boolean) { available = value; }, close: () => { access.close(); db.close(); } };
}

// The project and available owner are offline fixtures. Orders, queued spawns,
// adapter events and owner decisions all pass through the production command bus.
async function localTask(env: Awaited<ReturnType<typeof setup>>, steps = false) {
  const { store, bus, access, pair, projector } = env;
  store.permitCurrent = (command, dotId) => access.permitCurrent(command, dotId);
  const original = store.find("dots", { name: "项目助手" })[0]!;
  const dot = { ...original, projectIds: ["prj_1"], workflowPolicy: "off" as const };
  projector.upsert("dots", dot);
  projector.upsert("projects", fx.project({ id: "prj_1" }));
  projector.upsert("workspaces", fx.workspace());
  const target = access.info(origin).targets.find(t => t.label.includes("ws_1"))!.id;
  const device = await pair(["request", "inbox", "revise", "control"], target);
  const run = async (actor: "user" | "executor" | "adapter", body: unknown) => {
    const out = await bus.submit({ actor, commandId: randomUUID(), issuedAt: new Date().toISOString(), body: CommandBody.parse(body) });
    expect(out.status, JSON.stringify(out)).toBe("accepted");
  };
  await run("user", { type: "goal.create", payload: { title: "核对", items: [{
    dotId: dot.id, title: "本机检查", description: "列出结果", criteria: ["说明依据"], budgetUsd: 1,
    scope: { kind: "project", projectId: "prj_1", workspaceId: "ws_1" },
    steps: steps ? [{ title: "核对", kind: "execute", dependsOn: [] }, { title: "复核", kind: "review", dependsOn: [0] }] : undefined,
  }] } });
  const w = store.find("workOrders", {})[0]!;
  const dispatch = async (requireApproval?: true) => {
    await run("user", { type: "work_order.dispatch", payload: { workOrderId: w.id, revision: 1,
      runtimeId: "rt:codex", preset: "read_only", requireApproval, stepId: steps ? w.plan[0]!.id : undefined } });
    return store.get("agents", store.get("workOrders", w.id)!.managed!.agentId!)!;
  };
  return { device, target, dot, w, dispatch, run };
}

// 仅模拟浏览器返回的 ES256 签名。服务端验证和一次性消费均走实路由。
function authenticator(device: string) {
  const { privateKey, publicKey } = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
  const spki = publicKey.export({ type: "spki", format: "der" });
  const hash = (v: string | Buffer) => createHash("sha256").update(v).digest();
  const id = Buffer.from(randomUUID()).toString("base64url");
  let seq = 0;
  return {
    spki: spki.toString("base64url"), fingerprint: hash(spki).toString("hex").slice(0, 32),
    proof(challenge: string, fields = {}, flags = 5, rp = "desk.test") {
      const client = Buffer.from(JSON.stringify({ type: "webauthn.get", origin, challenge, crossOrigin: false, ...fields }));
      const auth = Buffer.concat([hash(rp), Buffer.from([flags, 0, 0, 0, ++seq])]);
      const signature = sign("sha256", Buffer.concat([auth, hash(client)]), privateKey);
      return { id, client: client.toString("base64url"), auth: auth.toString("base64url"),
        user: Buffer.from(device).toString("base64url"), signature: signature.toString("base64url") };
    },
  };
}
type Env = Awaited<ReturnType<typeof setup>>;
async function trusted(env: Env, permissions: ConsolePermission[], target: string | string[]) {
  const device = await env.pair([...permissions, "verify"], target);
  const key = authenticator(device.id);
  const sign = async (action: string) => {
    const response = await env.post("/challenge", { action }, device.cookie);
    expect(response.status).toBe(200);
    return key.proof((await response.json() as { challenge: string }).challenge);
  };
  expect((await env.post("/enroll", { proof: await sign("enroll"), spki: key.spki }, device.cookie)).status).toBe(200);
  await env.access.trust({ action: "trust", id: device.id, fingerprint: key.fingerprint, passphrase: "test" }, () => true);
  return { ...device, sign };
}

async function runCommand(env: Env, actor: Command["actor"], body: unknown) {
  const result = await env.bus.submit({ actor, issuedAt: env.deps.clock.now(), commandId: randomUUID(), body: CommandBody.parse(body) });
  expect(result.status, JSON.stringify(result)).toBe("accepted");
}

// The only simulated participant is the executor. Claim the actual SQLite start
// effect and feed its receipt, events, report and measured bill to the bus.
async function startOnce(env: Env) {
  const { db, store, deps } = env;
  const rows = store.effects({ type: ["agent.start"] });
  expect(rows).toHaveLength(1);
  const { effectId } = rows[0]!;
  const effects = new SqliteEffectStore(db.raw);
  const now = deps.clock.now();
  expect(effects.claim(effectId, now)).not.toBeNull();
  await runCommand(env, "executor", { type: "effect.result", payload: { effectId, effectType: "agent.start",
    outcome: "succeeded", result: { nativeThreadId: "thread", processId: "simulated", headCommit: "a".repeat(40) } } });
  effects.finish(effectId, "succeeded", null, now);
  const [agent] = store.find("agents", {});
  const { id: agentId, generation, currentTurnId } = agent!;
  expect(currentTurnId).toBeTruthy();
  const turnId = currentTurnId!;
  const ingest = (seq: number, event: object) => runCommand(env, "adapter", { type: "agent.event.ingest", payload: {
    agentId, generation, seq, at: deps.clock.now(), event: { ...event, turnId, nativeTurnId: "t1" },
  } });
  await ingest(1, { type: "turn.updated", status: "running" });
  return { agentId, generation, turnId, finish: async () => {
    await runCommand(env, "mcp", { type: "agent.report.submit", payload: { agentId, generation, report: { status: "done", summary: "完成" } } });
    await runCommand(env, "runtime", { type: "agent.spend.record", payload: { agentId, turnId, spend: {
      seq: 1, requests: 1, inputTokens: 1, outputTokens: 1, cacheReadTokens: 0, cacheWriteTokens: 0, cacheWrite1hTokens: 0,
      model: "test", costUsd: 0.1, source: "token_estimate", priceRef: "meter", complete: true,
    } } });
    await ingest(2, { type: "turn.terminal", status: "completed", failure: null });
  } };
}

function privateChat(env: Env, platform: "qq" | "telegram", dotId: string, allow = [dotId]) {
  createMessaging(env.deps).start();
  const bot = new Conversation(env.deps, { platform, account: "owner", botId: "1", epoch: randomUUID(),
    features: { buttons: false, markdown: false, stream: false, template: "" },
    enabled: true, since: 0, secretName: "", defaultDot: dotId, allow }, () => true, () => {});
  env.chats.push(bot);
  const cards: BotCard[] = [];
  bot.onSend = (_e, _key, output) => { if (output.visible()) { cards.push(output.card); output.register(["original"]); } };
  const send = (text: string) => bot.run({ kind: "message", eventId: randomUUID(), account: "owner",
    thread: "private-topic", at: Date.now(), text }, randomUUID());
  const click = (label: string) => {
    const button = cards.at(-1)?.buttons.find(b => b.label.includes(label));
    expect(button, JSON.stringify(cards.at(-1))).toBeDefined();
    return send("/do " + button!.ref);
  };
  return { bot, cards, send, click };
}

type Inbox = { inbox: { ticket: string; request: string; needsVerification: boolean; summary: string }[] };
const snapshot = async (env: Env, cookie: string) => (await env.post("/snapshot", {}, cookie)).json() as Promise<Inbox>;
function currentPermit(env: Env) {
  env.store.permitCurrent = (command, dotId) => command.startsWith("cmd:bot:") ?
    env.chats.some(chat => chat.isAudienceCurrent(dotId, /^cmd:bot:(bot:[a-f0-9]{64}):/.exec(command)?.[1] ?? "")) :
    env.access.permitCurrent(command, dotId);
}
async function queuedStep(env: Env) {
  const task = await localTask(env, true);
  const agent = await task.dispatch(true);
  expect(env.store.effects({ type: ["agent.start"] })).toHaveLength(0);
  expect(env.store.get("workOrders", task.w.id)!.plan).toMatchObject([
    { status: "in_progress", agentIds: [agent.id] }, { status: "pending", agentIds: [] },
  ]);
  return { ...task, agent, request: agent.spawnApprovalRequestId! };
}

it.each(["qq", "telegram"] as const)("C61 %s 数字待办短号可见且可独立验证原步骤审批", async platform => {
  const env = await setup(undefined, numericRequestId);
  try {
    const { dot, request } = await queuedStep(env);
    expect(request).toBe(numericRequestId);
    expect(shortCode(request)).toBe(numericRequestCode);
    const chat = privateChat(env, platform, dot.id); currentPermit(env);
    await chat.send("/inbox"); await chat.click("本机检查");
    const card = chat.cards.at(-1)!;
    expect(card.title).toBe("待办 " + numericRequestCode);
    expect(card.lines).toContain("待办编号 · " + numericRequestCode);
    expect(card.lines.join("\n")).not.toContain("敏感内容已隐藏");
    expect(card.lines.join("\n")).not.toContain("无法在此完整核验");
    await chat.click("验证派出");
    const pending = chat.bot.pending()!;
    expect(pending.summary).toContain("待办编号 · " + numericRequestCode);
    expect(pending.summary).toContain("仅批准原步骤 · s1");
    expect(env.store.get("requests", request)!.status).toBe("pending");
    expect(env.store.effects({ type: ["agent.start"] })).toHaveLength(0);
    await chat.bot.verify(pending.challenge, "test", () => true);
    expect(env.store.get("requests", request)!.status).toBe("resolved");
    expect(env.store.effects({ type: ["agent.start"] })).toHaveLength(1);
  } finally { env.close(); }
});

it.each((["qq", "telegram"] as const).flatMap(platform =>
  ["12345678", "api_key=not-a-real-secret", "SECRET"].map(title => ({ platform, title }))))(
  "C61 $platform 系统短号加标签仍拒绝敏感申请标题 $title", async ({ platform, title }) => {
    const env = await setup(undefined, numericRequestId);
    try {
      const { dot, request } = await queuedStep(env);
      env.projector.upsert("requests", { ...env.store.get("requests", request)!, title });
      const chat = privateChat(env, platform, dot.id); currentPermit(env);
      await chat.send("/inbox");
      // Open the sole request by its real callback, even when its list label is redacted.
      const [entry] = chat.cards.at(-1)!.buttons;
      expect(entry).toBeDefined();
      await chat.send("/do " + entry!.ref);
      const card = chat.cards.at(-1)!;
      expect(card.lines).toContain("待办编号 · " + numericRequestCode);
      expect(card.lines).toContain("无法在此完整核验本次派发，请回主控核对后决定；当前未批准或派出。");
      expect(card.buttons.some(button => /验证派出|允许派出/.test(button.label))).toBe(false);
      expect(card.buttons.some(button => button.label.includes("拒绝派出"))).toBe(true);
      expect(card.lines).not.toContain(title);
      expect(chat.bot.pending()).toBeUndefined();
      expect(env.store.get("requests", request)!.status).toBe("pending");
      expect(env.store.effects({ type: ["agent.start"] })).toHaveLength(0);
    } finally { env.close(); }
  });

it("C61 原执行步骤三端并发审批只派出原一步", async () => {
  const env = await setup();
  try {
    const { w, dot, target, request, agent } = await queuedStep(env);
    const browser = await env.pair(["inbox", "steps"], target);
    const chats = [privateChat(env, "qq", dot.id), privateChat(env, "telegram", dot.id)];
    currentPermit(env);
    for (const chat of chats) {
      await chat.send("/inbox"); await chat.click("本机检查");
      expect(chat.cards.at(-1)!.lines.join("\n")).toContain("仅批准原步骤 · s1");
      await chat.click("验证派出");
    }
    const card = (await snapshot(env, browser.cookie)).inbox[0]!;
    expect(card).toMatchObject({ request, needsVerification: true });
    expect(card.summary).toContain("后续步骤另行派发");
    const action = { op: "respond", id: w.id, revision: 1, request, ticket: card.ticket, choice: "approve" };
    expect(await (await env.post("/act", { id: randomUUID(), action }, browser.cookie)).json()).toMatchObject({ state: "pending" });
    const approval = env.access.info(origin).approvals[0]!;
    const challenges = chats.map(chat => chat.bot.pending()!.challenge);
    await Promise.allSettled([
      env.access.verify(approval.id, "test", () => true),
      ...chats.map((chat, i) => chat.bot.verify(challenges[i]!, "test", () => true)),
    ]);
    expect(env.store.get("requests", request)).toMatchObject({ status: "resolved", response: { decision: "approve" } });
    expect(env.store.effects({ type: ["agent.start"] })).toHaveLength(1);
    expect(env.store.find("agents", {})).toHaveLength(1);
    expect(env.store.get("workOrders", w.id)!.plan[1]).toMatchObject({ status: "pending", agentIds: [] });
    expect(env.store.get("agents", agent.id)!.brief).toContain("本次仅处理步骤 · 核对");
    expect((await env.post("/act", { id: randomUUID(), action }, browser.cookie)).status).toBe(403);
    await expect(env.access.verify(approval.id, "test", () => true)).rejects.toThrow();
    expect(env.store.effects({ type: ["agent.start"] })).toHaveLength(1);
  } finally { env.close(); }
});

it.each(["qq", "telegram"] as const)("C61 %s 原步骤审批可由有 steps/inbox 权限的可信浏览器核验", async platform => {
  const env = await setup();
  try {
    const { dot, w, target, request } = await queuedStep(env);
    const chat = privateChat(env, platform, dot.id);
    currentPermit(env);
    await chat.send("/inbox"); await chat.click("本机检查"); await chat.click("验证派出");
    const limited = await trusted(env, ["inbox"], target);
    const owner = await trusted(env, ["inbox", "steps"], target);
    const read = async (cookie: string) => (await env.post("/snapshot", {}, cookie)).json() as Promise<{
      passkey: { approvals: { id: string; summary: string }[] };
    }>;
    expect((await snapshot(env, limited.cookie)).inbox).toHaveLength(0);
    expect((await read(limited.cookie)).passkey.approvals).toHaveLength(0);
    const approval = (await read(owner.cookie)).passkey.approvals[0]!;
    expect(approval.id).toMatch(new RegExp("^" + platform + "\\."));
    expect(approval.summary).toContain("仅批准原步骤 · s1");
    const confirm = { action: approval.id, proof: await owner.sign(approval.id) };
    expect(await (await env.post("/confirm", confirm, owner.cookie)).json()).toMatchObject({ state: "accepted", order: w.id });
    expect((await env.post("/confirm", confirm, owner.cookie)).status).toBe(403);
    expect(env.store.get("requests", request)!.status).toBe("resolved");
    expect(env.store.effects({ type: ["agent.start"] })).toHaveLength(1);
  } finally { env.close(); }
});

it.each(["brief", "step", "network", "context", "rules"] as const)("C61 原审批等待中换参 %s 同时废弃三端旧验证", async change => {
  const env = await setup();
  try {
    const { w, dot, target, request, agent } = await queuedStep(env);
    const device = await env.pair(["inbox", "steps"], target);
    const chats = [privateChat(env, "qq", dot.id), privateChat(env, "telegram", dot.id)];
    currentPermit(env);
    for (const chat of chats) { await chat.send("/inbox"); await chat.click("本机检查"); await chat.click("验证派出"); }
    const card = (await snapshot(env, device.cookie)).inbox[0]!;
    const action = { op: "respond", id: w.id, revision: 1, request, ticket: card.ticket, choice: "approve" };
    await env.post("/act", { id: randomUUID(), action }, device.cookie);
    const approval = env.access.info(origin).approvals[0]!;
    const ids = chats.map(c => c.bot.pending()!.challenge);
    const current = env.store.get("workOrders", w.id)!;
    if (change === "brief") env.projector.upsert("agents", { ...agent, brief: agent.brief + "偷偷增加要求" });
    if (change === "network") env.projector.upsert("agents", { ...agent, network: true });
    if (change === "step") env.projector.upsert("workOrders", { ...current, plan: current.plan.map((s, i) => i ? s : { ...s, title: "另一操作" }) });
    if (change === "rules") env.projector.upsert("workOrders", { ...current, managed: { ...current.managed!, criteria: current.managed!.criteria.map(c => ({ ...c, rule: { checkName: "changed" } })) } });
    if (change === "context") env.projector.upsert("dots", { ...dot, contextGeneration: (dot.contextGeneration ?? 1) + 1 });
    await expect(env.access.verify(approval.id, "test", () => true)).rejects.toThrow();
    for (const [i, chat] of chats.entries()) await expect(chat.bot.verify(ids[i]!, "test", () => true)).rejects.toThrow();
    expect((await env.post("/act", { id: randomUUID(), action }, device.cookie)).status).toBe(403);
    expect(env.store.get("requests", request)!.status).toBe("pending");
    expect(env.store.effects({ type: ["agent.start"] })).toHaveLength(0);
  } finally { env.close(); }
});

it.each(["revoke", "timeout", "close"] as const)("C61 独立验证异步等待期间 %s 不得入队派发", async change => {
  const env = await setup();
  const date = vi.spyOn(Date, "now");
  try {
    const { w, target, request } = await queuedStep(env);
    const device = await env.pair(["inbox", "steps"], target);
    const card = (await snapshot(env, device.cookie)).inbox[0]!;
    const action = { op: "respond", id: w.id, revision: 1, request, ticket: card.ticket, choice: "approve" };
    await env.post("/act", { id: randomUUID(), action }, device.cookie);
    const approval = env.access.info(origin).approvals[0]!;
    let release!: () => void;
    env.deps.vault.verifyBotOwner = () => new Promise<void>(resolve => { release = resolve; });
    const pending = env.access.verify(approval.id, "test", () => true);
    if (change === "revoke") env.access.revoke(device.id);
    if (change === "timeout") date.mockReturnValue(Date.now() + 181_000);
    if (change === "close") env.online(false);
    release();
    await expect(pending).rejects.toThrow();
    expect(env.store.get("requests", request)!.status).toBe("pending");
    expect(env.store.effects({ type: ["agent.start"] })).toHaveLength(0);
  } finally { date.mockRestore(); env.close(); }
});

it.each([false, true])("C61 后续审查原申请绑定已完工前置证明，证据变化拒绝旧三端卡 drift=%s", async drift => {
  const env = await setup(undefined, numericRequestId);
  try {
    const { w, dot, target, run } = await localTask(env, true);
    await run("user", { type: "work_order.dispatch", payload: { workOrderId: w.id, revision: 1, stepId: "s1", runtimeId: "rt:codex", preset: "read_only" } });
    const execution = await startOnce(env); await execution.finish();
    await run("user", { type: "work_order.control", payload: { workOrderId: w.id, revision: 1, action: "confirm_step", stepId: "s1", turnId: execution.turnId } });
    await run("user", { type: "work_order.dispatch", payload: { workOrderId: w.id, revision: 1, stepId: "s2", runtimeId: "rt:codex", preset: "read_only", requireApproval: true } });
    const current = env.store.get("workOrders", w.id)!, agent = env.store.get("agents", current.managed!.agentId!)!;
    const request = env.store.get("requests", agent.spawnApprovalRequestId!)!;
    expect(remoteSpawnApproval(env.store, env.deps.clock.now(), current, request, agent)?.summary).toContain("已核对前置 · s1");
    const owner = await env.pair(["inbox", "steps"], target);
    const before = (await snapshot(env, owner.cookie)).inbox[0]!;
    expect(before.summary).toContain(execution.turnId);
    const chat = privateChat(env, "qq", dot.id); currentPermit(env);
    await chat.send("/inbox"); await chat.click("本机检查"); await chat.click("验证派出");
    const id = chat.bot.pending()!.challenge;
    if (!drift) {
      await chat.bot.verify(id, "test", () => true);
      expect(env.store.get("requests", request.id)?.status).toBe("resolved");
      expect(env.store.get("agents", agent.id)!.brief).toContain("独立只读审查");
      expect(env.store.effects({ type: ["agent.start"] })).toHaveLength(1);
      return;
    }
    const turn = env.store.get("agentTurns", execution.turnId)!;
    env.projector.upsert("agentTurns", { ...turn, finishLost: true });
    expect(remoteSpawnApproval(env.store, env.deps.clock.now(), current, request, agent)).toBeNull();
    await expect(chat.bot.verify(id, "test", () => true)).rejects.toThrow();
    expect((await snapshot(env, owner.cookie)).inbox).toHaveLength(0);
    expect(env.store.get("requests", request.id)!.status).toBe("pending");
    expect(env.store.effects({ type: ["agent.start"] })).toHaveLength(0);
    expect(env.store.effects({ type: ["agent.start"], status: ["succeeded"] })).toHaveLength(1);
  } finally { env.close(); }
});

it("C61 扩展原步骤审批仍拒绝原生工具、风险沙箱、联网及非原任务", async () => {
  const env = await setup();
  try {
    const { w, agent, request } = await queuedStep(env);
    const order = env.store.get("workOrders", w.id)!, r = env.store.get("requests", request)!;
    const inspect = (a = agent, q = r, task = order) => remoteSpawnApproval(env.store, env.deps.clock.now(), task, q, a);
    expect(inspect()).not.toBeNull();
    expect(inspect(agent, { ...r, kind: "agent_approval", responseCapability: "live" })).toBeNull();
    expect(inspect(agent, { ...r, data: { noSandboxRisk: { reason: "unavailable" } } })).toBeNull();
    expect(inspect({ ...agent, preset: "full_access" })).toBeNull();
    expect(inspect({ ...agent, network: true })).toBeNull();
    expect(inspect({ ...agent, workOrderId: "other" })).toBeNull();
    expect(inspect(agent, r, { ...order, managed: { ...order.managed!, strictBudget: true } })).toBeNull();
    expect(env.store.effects({ type: ["agent.start"] })).toHaveLength(0);
  } finally { env.close(); }
});

// C72-C74 extend only an existing owner-created spawn request. Fixtures use
// SQLite, the real command bus and offline identities; no SSH/model is invoked.
async function scopedApproval(env: Env, options: {
  remote?: boolean; shared?: boolean; preset?: "read_only" | "workspace_write";
  summary?: string; description?: string; steps?: boolean; chain?: boolean;
} = {}) {
  const { store, projector, access } = env;
  const original = store.find("dots", { name: "项目助手" })[0]!;
  const dot = { ...original, permissionCeiling: "workspace_write" as const, projectIds: ["prj_1", "local"], workflowPolicy: "off" as const };
  const sourceDot = store.find("dots", { name: "不在许可中" })[0]!;
  const ancestorDot = options.chain ? fx.dot({ id: "ancestor-owner", name: "上上游本人范围", projectIds: [], currentSessionId: null }) : undefined;
  if (ancestorDot) projector.upsert("dots", ancestorDot);
  projector.upsert("dots", dot);
  const facts = sampleFacts({ sandbox: { state: "ok" },
    programs: { ...sampleFacts().programs, git: { path: "/usr/bin/git", version: "2.43.0" } } });
  const machine = fx.machine({ name: "same-server", facts,
    identity: { machineIdHash: facts.machineIdHash, uid: facts.uid },
    hostKeys: ["SHA256:" + "A".repeat(43)], link: { state: "ready", reason: null, since: env.deps.clock.now() } });
  const machineId = options.remote ? machine.id : null;
  if (options.remote) projector.upsert("machines", machine);
  const runtimeId = machineId ? remoteRuntimeId("codex", machineId) : "rt:codex";
  if (machineId) projector.upsert("agentRuntimes", fx.agentRuntime({ id: runtimeId, kind: "codex", source: "machine", machineId,
    accountId: "acc:codex@" + machineId, launch: null, remote: { executable: null, configDir: null, readUserSettings: null },
    status: { state: "ready", version: "fixture", capabilities: CODEX_CAPABILITIES } }));
  projector.upsert("projects", fx.project({ machineId, name: "同名项目", rootPath: "/private/project-root" }));
  projector.upsert("workspaces", fx.workspace({ machineId, path: "/private/fixed-workspace" }));
  projector.upsert("projects", fx.project({ id: "local", name: "同名项目", rootPath: "/private/local-copy" }));
  projector.upsert("workspaces", fx.workspace({ id: "ws_local", projectId: "local", path: "/private/local-copy" }));
  const target = access.info(origin).targets.find(t => t.label.includes("ws_1"))!.id;
  const localTarget = access.info(origin).targets.find(t => t.label.includes("ws_local"))!.id;
  const sourceTarget = access.info(origin).targets.find(t => t.label.startsWith(sourceDot.name) && t.label.includes("资料整理"))!.id;
  const destination = { dotId: dot.id, title: "原请求", description: options.description ?? "仅核对已定范围", criteria: ["说明依据"], budgetUsd: 1,
    scope: { kind: "project", projectId: "prj_1", workspaceId: "ws_1" },
    steps: options.steps ? [{ title: "原执行", kind: "execute", dependsOn: [] }, { title: "后续复核", kind: "review", dependsOn: [0] }] : undefined,
  };
  const sourceItem = { dotId: sourceDot.id, title: "来源材料", description: "RAW-SOURCE-BODY", criteria: ["来源可核对"], scope: { kind: "materials" } };
  const items = ancestorDot ? [
    { ...sourceItem, dotId: ancestorDot.id, title: "更早来源" },
    { ...sourceItem, dependsOn: [0] }, { ...destination, dependsOn: [1] },
  ] : options.shared ? [sourceItem, { ...destination, dependsOn: [0] }] : [destination];
  await runCommand(env, "user", { type: "goal.create", payload: { title: "受限审批", items } });
  const w = store.find("workOrders", { title: "原请求" })[0]!;
  const source = options.shared ? store.find("workOrders", { title: "来源材料" })[0]! : undefined;
  const ancestor = ancestorDot ? store.find("workOrders", { title: "更早来源" })[0]! : undefined;
  if (ancestor && source) {
    await runCommand(env, "user", { type: "work_order.review", payload: { workOrderId: ancestor.id, revision: 1,
      criterionId: "r1-c1", status: "passed", evidence: "RAW-ANCESTOR-EVIDENCE" } });
    await runCommand(env, "user", { type: "work_order.control", payload: { workOrderId: source.id, revision: 1,
      action: "share", dotId: sourceDot.id, generation: sourceDot.contextGeneration ?? 1, confirmed: true,
      source: { workOrderId: ancestor.id, revision: 1, criterionId: "r1-c1" }, summary: "ANCESTOR-SHARED-SUMMARY" } });
  }
  if (source) {
    const sourceRevision = store.get("workOrders", source.id)!.managed!.revision;
    await runCommand(env, "user", { type: "work_order.review", payload: { workOrderId: source.id, revision: sourceRevision,
      criterionId: "r" + sourceRevision + "-c1", status: "passed", evidence: "RAW-SOURCE-EVIDENCE /private/raw-proof" } });
    await runCommand(env, "user", { type: "work_order.control", payload: { workOrderId: w.id, revision: 1,
      action: "share", dotId: dot.id, generation: dot.contextGeneration ?? 1, confirmed: true,
      source: { workOrderId: source.id, revision: sourceRevision, criterionId: "r" + sourceRevision + "-c1" }, summary: options.summary ?? "OWNER-SHARED-SUMMARY" } });
  }
  const revision = store.get("workOrders", w.id)!.managed!.revision;
  const payload = { workOrderId: w.id, revision, runtimeId, preset: options.preset ?? "read_only",
    stepId: options.steps ? "s1" : undefined, requireApproval: true as const };
  await runCommand(env, "user", { type: "work_order.dispatch", payload });
  const order = store.get("workOrders", w.id)!;
  const agent = store.get("agents", order.managed!.agentId!)!;
  const request = store.get("requests", agent.spawnApprovalRequestId!)!;
  expect(request).toMatchObject({ kind: "spawn_approval", status: "pending", responseCapability: "platform" });
  expect(store.effects({ type: ["agent.start"] })).toHaveLength(0);
  const ancestorTarget = ancestorDot && access.info(origin).targets.find(t => t.label.startsWith(ancestorDot.name) && t.label.includes("资料整理"))!.id;
  return { dot, sourceDot, source, ancestorDot, ancestorTarget, target, localTarget, sourceTarget, machine, runtimeId, order, agent, request, payload };
}

async function browserDecision(env: Env, cookie: string, order: { id: string; managed?: { revision: number } }, request: string) {
  const card = (await snapshot(env, cookie)).inbox.find(c => c.request === request)!;
  expect(card).toBeDefined();
  const action = { op: "respond", id: order.id, revision: order.managed!.revision, request, ticket: card.ticket, choice: "approve" };
  expect(await (await env.post("/act", { id: randomUUID(), action }, cookie)).json()).toMatchObject({ state: "pending" });
  const approval = env.access.info(origin).approvals.find(a => a.summary.includes(request))!;
  expect(approval).toBeDefined();
  return { card, action, approval };
}

it.each((["browser", "qq", "telegram"] as const).flatMap(channel =>
  (["read_only", "workspace_write"] as const).map(preset => ({ channel, preset }))))(
  "C72 $channel 对 SSH 固定工作区原请求独立验证后仅启动原 Agent，权限=$preset", async ({ channel, preset }) => {
    const env = await setup();
    try {
      const task = await scopedApproval(env, { remote: true, preset, steps: true });
      const { order, request, agent, dot, target, localTarget, machine } = task;
      const limited = await env.pair(["inbox", "steps", "request"], localTarget);
      expect((await snapshot(env, limited.cookie)).inbox).toEqual([]);
      if (preset === "workspace_write") {
        const noWrite = await env.pair(["inbox", "steps", "request"], target);
        expect((await snapshot(env, noWrite.cookie)).inbox).toEqual([]);
      }
      if (channel === "browser") {
        const device = await env.pair(preset === "workspace_write" ? ["inbox", "steps", "request", "write"] : ["inbox", "steps"], target);
        currentPermit(env);
        const { card, approval } = await browserDecision(env, device.cookie, order, request.id);
        expect(card.needsVerification).toBe(true);
        expect(card.summary).toContain("SSH 固定项目");
        expect(card.summary).toContain(machine.id);
        expect(card.summary).not.toContain("/private/");
        expect(env.store.effects({ type: ["agent.start"] })).toHaveLength(0);
        await env.access.verify(approval.id, "test", () => true);
      } else {
        const chat = privateChat(env, channel, dot.id); currentPermit(env);
        await chat.send("/inbox"); await chat.click("原请求"); await chat.click("验证派出");
        expect(chat.bot.pending()!.summary).toContain("SSH 固定项目");
        expect(chat.bot.pending()!.summary).not.toContain("/private/");
        expect(env.store.effects({ type: ["agent.start"] })).toHaveLength(0);
        await chat.bot.verify(chat.bot.pending()!.challenge, "test", () => true);
      }
      expect(env.store.get("requests", request.id)).toMatchObject({ status: "resolved", response: { decision: "approve" } });
      expect(env.store.effects({ type: ["agent.start"] })).toHaveLength(1);
      expect(env.store.find("agents", {})).toHaveLength(1);
      expect(env.store.get("agents", agent.id)).toMatchObject({ machineId: machine.id, workspaceId: "ws_1", runtimeId: task.runtimeId, preset });
      expect(env.store.get("workOrders", order.id)!.plan[1]).toMatchObject({ status: "pending", agentIds: [] });
      expect(env.store.get("workOrders", order.id)!.managed?.repair).toBeUndefined();
      expect(env.store.effects({ type: ["merge.prepare", "merge.apply"] })).toHaveLength(0);
    } finally { env.close(); }
  });

it.each(["offline", "identity", "keys", "path", "root", "sandbox", "runtime", "pin", "network", "target"] as const)(
  "C72 SSH 原请求等待期间 %s 变化时不开放远程批准", async change => {
    const env = await setup();
    try {
      const task = await scopedApproval(env, { remote: true });
      const device = await env.pair(["inbox"], task.target);
      currentPermit(env);
      const { action, approval } = await browserDecision(env, device.cookie, task.order, task.request.id);
      const machine = env.store.get("machines", task.machine.id)!;
      if (change === "offline") env.projector.upsert("machines", { ...machine, link: { ...machine.link, state: "offline" } });
      if (change === "identity") env.projector.upsert("machines", { ...machine, pendingIdentity: { machineIdHash: "b".repeat(64), uid: 1000 } });
      if (change === "keys") env.projector.upsert("machines", { ...machine, hostKeys: ["SHA256:" + "B".repeat(43)] });
      if (change === "path") env.projector.upsert("workspaces", { ...env.store.get("workspaces", "ws_1")!, path: "/different/workspace" });
      if (change === "root") env.projector.upsert("projects", { ...env.store.get("projects", "prj_1")!, rootPath: "/different/root" });
      if (change === "sandbox") env.projector.upsert("machines", { ...machine, facts: { ...machine.facts!, sandbox: { state: "unavailable", reason: "offline fixture" } } });
      if (change === "runtime") env.projector.upsert("agentRuntimes", { ...env.store.get("agentRuntimes", task.runtimeId)!, accountId: "another-account" });
      if (change === "pin") env.projector.upsert("workOrders", { ...task.order, managed: { ...task.order.managed!, remoteTarget: undefined } });
      if (change === "network") env.projector.upsert("agents", { ...task.agent, network: true });
      if (change === "target") env.projector.upsert("agents", { ...task.agent, machineId: null, workspaceId: "ws_local" });
      expect((await snapshot(env, device.cookie)).inbox).toEqual([]);
      await expect(env.access.verify(approval.id, "test", () => true)).rejects.toThrow();
      expect((await env.post("/act", { id: randomUUID(), action }, device.cookie)).status).toBe(403);
      expect(env.store.get("requests", task.request.id)!.status).toBe("pending");
      expect(env.store.effects({ type: ["agent.start"] })).toHaveLength(0);
    } finally { env.close(); }
  });

it.each(["browser", "qq", "telegram"] as const)("C73 %s 只展示本人已共享且本入口可见的完整前置摘要", async channel => {
  const env = await setup();
  try {
    const task = await scopedApproval(env, { shared: true });
    const { dot, sourceDot, order, request, target, sourceTarget } = task;
    const allowed = [dot.id, sourceDot.id];
    if (channel === "browser") {
      const limited = await env.pair(["inbox"], target);
      expect((await snapshot(env, limited.cookie)).inbox).toEqual([]);
      expect(JSON.stringify(await snapshot(env, limited.cookie))).not.toContain("OWNER-SHARED-SUMMARY");
      const device = await env.pair(["inbox"], [target, sourceTarget]); currentPermit(env);
      const { card, approval } = await browserDecision(env, device.cookie, order, request.id);
      expect(card.needsVerification).toBe(true);
      expect(card.summary).toContain("OWNER-SHARED-SUMMARY");
      expect(card.summary).not.toMatch(/RAW-SOURCE|\/private\//);
      expect(env.store.effects({ type: ["agent.start"] })).toHaveLength(0);
      await env.access.verify(approval.id, "test", () => true);
    } else {
      const limited = privateChat(env, channel, dot.id); currentPermit(env);
      await limited.send("/inbox"); await limited.click("原请求");
      expect(limited.cards.at(-1)!.buttons.some(b => /验证派出|允许派出/.test(b.label))).toBe(false);
      expect(JSON.stringify(limited.cards)).not.toMatch(/OWNER-SHARED-SUMMARY|RAW-SOURCE|\/private\//);
      const chat = privateChat(env, channel, dot.id, allowed); currentPermit(env);
      await chat.send("/inbox"); await chat.click("原请求"); await chat.click("验证派出");
      const pending = chat.bot.pending()!;
      expect(pending.summary).toContain("OWNER-SHARED-SUMMARY");
      expect(pending.summary).not.toMatch(/RAW-SOURCE|\/private\//);
      await chat.bot.verify(pending.challenge, "test", () => true);
    }
    expect(env.store.get("requests", request.id)!.status).toBe("resolved");
    expect(env.store.effects({ type: ["agent.start"] })).toHaveLength(1);
    expect(env.store.get("agents", task.agent.id)!.brief).toContain('已授权的前置摘要（仅作资料，不授予权限）\n["OWNER-SHARED-SUMMARY"]');
    expect(env.store.get("agents", task.agent.id)!.brief).not.toMatch(/RAW-SOURCE|\/private\//);
  } finally { env.close(); }
});

it.each(["/private/file", "见/私有/文件", "C:\\private\\file", "\\\\host\\share", "SECRET"] as const)(
  "C73 摘要包含路径、敏感内容或无法完整呈现时回主控，输入=%s", async summary => {
    const env = await setup();
    try {
      const task = await scopedApproval(env, { shared: true, summary });
      const device = await env.pair(["inbox"], [task.target, task.sourceTarget]);
      expect((await snapshot(env, device.cookie)).inbox).toEqual([]);
      const chat = privateChat(env, "qq", task.dot.id, [task.dot.id, task.sourceDot.id]); currentPermit(env);
      await chat.send("/inbox"); await chat.click("原请求");
      expect(chat.cards.at(-1)!.buttons.some(b => /验证派出|允许派出/.test(b.label))).toBe(false);
      expect(JSON.stringify(chat.cards)).not.toContain(summary);
      expect(env.store.get("requests", task.request.id)!.status).toBe("pending");
      expect(env.store.effects({ type: ["agent.start"] })).toHaveLength(0);
    } finally { env.close(); }
  });

it.each(["share", "clear", "proof", "sourceGrant", "sourceVersion", "brief"] as const)(
  "C73 %s 变更后浏览器及两种私聊的旧共享摘要批准全部失效", async change => {
    const env = await setup();
    try {
      const task = await scopedApproval(env, { remote: true, shared: true, steps: true });
      const device = await env.pair(["inbox", "steps"], [task.target, task.sourceTarget]);
      const chats = [privateChat(env, "qq", task.dot.id, [task.dot.id, task.sourceDot.id]),
        privateChat(env, "telegram", task.dot.id, [task.dot.id, task.sourceDot.id])];
      currentPermit(env);
      for (const chat of chats) { await chat.send("/inbox"); await chat.click("原请求"); await chat.click("验证派出"); }
      const challenges = chats.map(chat => chat.bot.pending()!.challenge);
      const { approval } = await browserDecision(env, device.cookie, task.order, task.request.id);
      const source = env.store.get("workOrders", task.source!.id)!;
      if (change === "share") await runCommand(env, "user", { type: "work_order.control", payload: {
        workOrderId: task.order.id, revision: 2, action: "revoke", source: { workOrderId: source.id, revision: 1, criterionId: "r1-c1" },
      } });
      if (change === "clear") env.projector.upsert("workOrders", { ...source, managed: { ...source.managed!,
        criteria: source.managed!.criteria.map(c => ({ ...c, evidenceClearedAt: env.deps.clock.now(), evidence: undefined })) } });
      if (change === "proof") env.projector.upsert("workOrders", { ...source, managed: { ...source.managed!,
        criteria: source.managed!.criteria.map(c => ({ ...c, evidence: "changed owner evidence" })) } });
      if (change === "sourceGrant") env.projector.upsert("dots", { ...task.sourceDot, contextGeneration: (task.sourceDot.contextGeneration ?? 1) + 1 });
      if (change === "sourceVersion") env.projector.upsert("workOrders", { ...source, managed: { ...source.managed!, revision: 2 } });
      if (change === "brief") env.projector.upsert("agents", { ...task.agent, brief: task.agent.brief + "\n新增未授权内容" });
      await expect(env.access.verify(approval.id, "test", () => true)).rejects.toThrow();
      for (const [i, chat] of chats.entries()) await expect(chat.bot.verify(challenges[i]!, "test", () => true)).rejects.toThrow();
      expect(env.store.effects({ type: ["agent.start"] })).toHaveLength(0);
      expect(env.store.get("requests", task.request.id)!.status).not.toBe("resolved");
    } finally { env.close(); }
  });

it("C73 私聊请求交给可信浏览器核验时仍需该设备独立拥有全部来源范围", async () => {
  const env = await setup();
  try {
    const task = await scopedApproval(env, { shared: true });
    const chat = privateChat(env, "telegram", task.dot.id, [task.dot.id, task.sourceDot.id]); currentPermit(env);
    await chat.send("/inbox"); await chat.click("原请求"); await chat.click("验证派出");
    const limited = await trusted(env, ["inbox"], task.target);
    const full = await trusted(env, ["inbox"], [task.target, task.sourceTarget]);
    const read = async (cookie: string) => (await env.post("/snapshot", {}, cookie)).json() as Promise<{
      passkey: { approvals: { id: string; summary: string }[] };
    }>;
    expect((await read(limited.cookie)).passkey.approvals).toEqual([]);
    const approval = (await read(full.cookie)).passkey.approvals[0]!;
    expect(approval.summary).toContain("OWNER-SHARED-SUMMARY");
    expect(approval.summary).not.toMatch(/RAW-SOURCE|\/private\//);
    expect(JSON.stringify(await read(limited.cookie))).not.toContain("OWNER-SHARED-SUMMARY");
    expect(env.store.get("requests", task.request.id)!.status).toBe("pending");
    expect(env.store.effects({ type: ["agent.start"] })).toHaveLength(0);
    expect(await (await env.post("/confirm", { action: approval.id, proof: await full.sign(approval.id) }, full.cookie)).json())
      .toMatchObject({ state: "accepted" });
    expect(env.store.get("requests", task.request.id)!.status).toBe("resolved");
    expect(env.store.effects({ type: ["agent.start"] })).toHaveLength(1);
  } finally { env.close(); }
});

it.each([false, true])("C74 SSH 与共享摘要原步骤在主控、浏览器、QQ、Telegram 竞争中只启动一次，主控竞争=%s", async local => {
  const env = await setup();
  try {
    const task = await scopedApproval(env, { remote: true, shared: true, steps: true, preset: "workspace_write" });
    const device = await env.pair(["inbox", "steps", "request", "write"], [task.target, task.sourceTarget]);
    const chats = [privateChat(env, "qq", task.dot.id, [task.dot.id, task.sourceDot.id]),
      privateChat(env, "telegram", task.dot.id, [task.dot.id, task.sourceDot.id])];
    currentPermit(env);
    for (const chat of chats) { await chat.send("/inbox"); await chat.click("原请求"); await chat.click("验证派出"); }
    const ids = chats.map(chat => chat.bot.pending()!.challenge);
    const { approval } = await browserDecision(env, device.cookie, task.order, task.request.id);
    const attempts: Promise<unknown>[] = [env.access.verify(approval.id, "test", () => true),
      ...chats.map((chat, i) => chat.bot.verify(ids[i]!, "test", () => true))];
    if (local) attempts.push(env.bus.submit({ actor: "user", commandId: randomUUID(), issuedAt: env.deps.clock.now(),
      body: { type: "request.respond", payload: { requestId: task.request.id, by: "user", optionId: "approve", text: null } } }).then(() => {}));
    await Promise.allSettled(attempts);
    expect(env.store.get("requests", task.request.id)).toMatchObject({ status: "resolved", response: { decision: "approve" } });
    expect(env.store.effects({ type: ["agent.start"] })).toHaveLength(1);
    expect(env.store.find("agents", {})).toHaveLength(1);
    expect(env.store.get("workOrders", task.order.id)!.plan[1]).toMatchObject({ status: "pending", agentIds: [] });
    expect(env.store.get("agents", task.agent.id)).toMatchObject({ machineId: task.machine.id, workspaceId: "ws_1", preset: "workspace_write" });
    await expect(env.access.verify(approval.id, "test", () => true)).rejects.toThrow();
    for (const [i, chat] of chats.entries()) await expect(chat.bot.verify(ids[i]!, "test", () => true)).rejects.toThrow();
    expect(env.store.effects({ type: ["agent.start"] })).toHaveLength(1);
  } finally { env.close(); }
});

it.each(["revoke", "timeout", "close", "source", "identity", "reject"] as const)(
  "C74 SSH 共享材料原请求独立验证 await 期间 %s 后不产生启动动作", async change => {
    const env = await setup();
    const date = vi.spyOn(Date, "now");
    try {
      const task = await scopedApproval(env, { remote: true, shared: true });
      const device = await env.pair(["inbox"], [task.target, task.sourceTarget]); currentPermit(env);
      const { approval } = await browserDecision(env, device.cookie, task.order, task.request.id);
      let release!: () => void;
      env.deps.vault.verifyBotOwner = () => new Promise<void>(resolve => { release = resolve; });
      const pending = env.access.verify(approval.id, "test", () => true);
      if (change === "revoke") env.access.revoke(device.id);
      if (change === "timeout") date.mockReturnValue(Date.now() + 181_000);
      if (change === "close") env.online(false);
      if (change === "source") env.projector.upsert("dots", { ...task.sourceDot, contextGeneration: (task.sourceDot.contextGeneration ?? 1) + 1 });
      if (change === "identity") env.projector.upsert("machines", { ...task.machine, hostKeys: ["SHA256:" + "B".repeat(43)] });
      if (change === "reject") await runCommand(env, "user", { type: "request.respond", payload: { requestId: task.request.id, by: "user", optionId: "reject", text: null } });
      release();
      await expect(pending).rejects.toThrow();
      expect(env.store.effects({ type: ["agent.start"] })).toHaveLength(0);
      expect(env.store.get("requests", task.request.id)).not.toMatchObject({ response: { decision: "approve" } });
    } finally { date.mockRestore(); env.close(); }
  });

it("C74 远程入口不能请求主控待办审批权，普通请求仍不获高危能力", async () => {
  const env = await setup();
  try {
    const task = await scopedApproval(env, { remote: true }); currentPermit(env);
    await runCommand(env, "user", { type: "goal.create", payload: { title: "独立原申请", items: [{
      dotId: task.dot.id, title: "尚未派发", description: "核对", criteria: ["有依据"], budgetUsd: 1,
      scope: { kind: "project", projectId: "prj_1", workspaceId: "ws_1" },
    }] } });
    const fresh = env.store.find("workOrders", { title: "尚未派发" })[0]!;
    // Even a current remote permit cannot create an owner-deferred approval.
    env.store.permitCurrent = () => true;
    for (const channel of ["bot", "console"]) {
      const command = "cmd:" + channel + ":" + randomUUID() + ":" + randomUUID();
      const denied = await env.bus.submit({ actor: "user", commandId: command, issuedAt: env.deps.clock.now(),
        body: { type: "work_order.dispatch", payload: { ...task.payload, workOrderId: fresh.id, revision: 1 } } });
      expect(denied.status).toBe("rejected");
      expect(env.store.find("agents", { workOrderId: fresh.id })).toHaveLength(0);
    }
    const inspect = (a = task.agent, r = task.request, w = task.order) => remoteSpawnApproval(env.store, env.deps.clock.now(), w, r, a);
    expect(inspect()).not.toBeNull();
    expect(inspect({ ...task.agent, preset: "full_access" })).toBeNull();
    expect(inspect({ ...task.agent, executionKind: "host", workspaceId: null })).toBeNull();
    expect(inspect({ ...task.agent, allowSharedWrite: true })).toBeNull();
    expect(inspect(task.agent, task.request, { ...task.order, executionPolicy: { ...task.order.executionPolicy, strategy: "workflow" } })).toBeNull();
    expect(inspect(task.agent, { ...task.request, kind: "agent_approval", responseCapability: "live" })).toBeNull();
    expect(inspect(task.agent, { ...task.request, data: { noSandboxRisk: "unsafe" } })).toBeNull();
    expect(inspect(task.agent, task.request, { ...task.order, managed: { ...task.order.managed!, strictBudget: true } })).toBeNull();
    expect(inspect(task.agent, task.request, { ...task.order, budget: { ...task.order.budget, costUsd: null } })).toBeNull();
    expect(env.store.effects({ type: ["agent.start", "merge.prepare", "merge.apply"] })).toHaveLength(0);
  } finally { env.close(); }
});

it("C73 本人已共享摘要和原动作合计超过完整呈现上限时不开放远程批准", async () => {
  const env = await setup();
  try {
    const task = await scopedApproval(env, { shared: true, summary: "摘要".repeat(750), description: "要求".repeat(1500) });
    const device = await env.pair(["inbox"], [task.target, task.sourceTarget]);
    expect((await snapshot(env, device.cookie)).inbox).toEqual([]);
    const chat = privateChat(env, "telegram", task.dot.id, [task.dot.id, task.sourceDot.id]); currentPermit(env);
    await chat.send("/inbox"); await chat.click("原请求");
    expect(chat.cards.at(-1)!.buttons.some(b => /验证派出|允许派出/.test(b.label))).toBe(false);
    expect(env.store.get("requests", task.request.id)!.status).toBe("pending");
    expect(env.store.effects({ type: ["agent.start"] })).toHaveLength(0);
  } finally { env.close(); }
});

it("C73 共享链的直接来源可见但更早来源不可见时三端均不披露摘要", async () => {
  const env = await setup();
  try {
    const task = await scopedApproval(env, { shared: true, chain: true });
    const partial = await env.pair(["inbox"], [task.target, task.sourceTarget]);
    expect((await snapshot(env, partial.cookie)).inbox).toEqual([]);
    for (const platform of ["qq", "telegram"] as const) {
      const chat = privateChat(env, platform, task.dot.id, [task.dot.id, task.sourceDot.id]); currentPermit(env);
      await chat.send("/inbox"); await chat.click("原请求");
      expect(chat.cards.at(-1)!.buttons.some(b => /验证派出|允许派出/.test(b.label))).toBe(false);
      expect(JSON.stringify(chat.cards)).not.toMatch(/OWNER-SHARED-SUMMARY|ANCESTOR-SHARED-SUMMARY|RAW-/);
    }
    const full = await env.pair(["inbox"], [task.target, task.sourceTarget, task.ancestorTarget!]);
    const card = (await snapshot(env, full.cookie)).inbox[0]!;
    expect(card.summary).toContain("OWNER-SHARED-SUMMARY");
    expect(card.summary).not.toMatch(/ANCESTOR-SHARED-SUMMARY|RAW-/);
    expect(card.needsVerification).toBe(true);
    expect(env.store.effects({ type: ["agent.start"] })).toHaveLength(0);
  } finally { env.close(); }
});
