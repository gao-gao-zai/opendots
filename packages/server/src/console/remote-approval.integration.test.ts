// SPDX-License-Identifier: GPL-3.0-or-later
// C61: real SQLite bus, private-chat service and browser HTTP routes; no executor/model process.
import { createHash, generateKeyPairSync, randomUUID, sign } from "node:crypto";
import { expect, it, vi } from "vitest";
import { CommandBody, TOOLSET_VERSION, type Command, type BotCard, type ConsolePermission } from "@opendots/contracts";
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
import type { VaultManager } from "../secrets/manager.ts";
import { Access } from "./access.ts";
import { restrictedApp } from "./gateway.ts";
import { shortCode } from "./order-summary.ts";

const origin = "https://desk.test:9443";
// sha256(JSON.stringify(id)) starts with eight digits, without mocking the renderer.
const numericRequestId = "request_numeric_59";
const numericRequestCode = "71790869";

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
async function trusted(env: Env, permissions: ConsolePermission[], target: string) {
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

function privateChat(env: Env, platform: "qq" | "telegram", dotId: string) {
  createMessaging(env.deps).start();
  const bot = new Conversation(env.deps, { platform, account: "owner", botId: "1", epoch: randomUUID(),
    features: { buttons: false, markdown: false, stream: false, template: "" },
    enabled: true, since: 0, secretName: "", defaultDot: dotId, allow: [dotId] }, () => true, () => {});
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
      expect(card.lines).toContain("无法在此完整核验本次派发，请回主控批准。");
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
