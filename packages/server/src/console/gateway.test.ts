// SPDX-License-Identifier: GPL-3.0-or-later
import { createHash, generateKeyPairSync, randomUUID, sign } from "node:crypto";
import { createServer, request } from "node:https";
import type { AddressInfo } from "node:net";
import { getRequestListener } from "@hono/node-server";
import { TEST_CERT, TEST_KEY } from "../info/testing/tls-fixture.ts";
import { Script } from "node:vm";
import { Hono } from "hono";
import { registerActivity } from "../http/activity.ts";
import { sessionHashOf } from "../http/auth.ts";
import { SqliteWebSessionStore } from "../store/web-sessions.ts";
import type { HttpAppDeps } from "../http/deps.ts";
import type { ActivityPage } from "@opendots/contracts";
import { describe, expect, it, vi } from "vitest";
import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import { CODEX_CAPABILITIES, CommandBody, remoteProcessContainer, remoteRuntimeId, TOOLSET_VERSION,
  type Command, type BotCard, type ConsolePermission } from "@opendots/contracts";
import { sampleFacts } from "../remote/test-fixtures.ts";
import { builtinRuntime, decide, managedAgentProblem } from "@opendots/core";
import { SqliteEffectStore } from "../executor/store.ts";
import { openDatabase } from "../db/database.ts";
import { SqliteStore } from "../store/sqlite-store.ts";
import { CommandBus } from "../bus/command-bus.ts";
import { createFaux, Gate, gated } from "../dot/testing/faux.ts";
import { planGoal, privateChat as isolatedChat } from "../http/goal-preview.ts";
import { ManagedRuntime } from "../managed-context/runtime.ts";
import { ManagedContexts } from "../managed-context/store.ts";
import { createMessaging } from "../messaging/service.ts";
import { plainSimulator, replayStatus } from "../messaging/transport.ts";
import { Conversation } from "../messaging/conversation.ts";
import { Projector } from "../store/projector.ts";
import { fx } from "../store/fixtures.ts";
import type { VaultManager } from "../secrets/manager.ts";
import { Access, Intent } from "./access.ts";
import { privateIp, restrictedApp } from "./gateway.ts";
import { JS } from "./page.ts";

const origin = "https://desk.test:9443";
async function setup(reportedUsd?: number) {
  const db = openDatabase(":memory:");
  const store = new SqliteStore(db);
  const clock = { now: () => new Date().toISOString(), nowMs: Date.now };
  const ids = { newId: (kind: string) => kind + "_" + randomUUID() };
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
      runtimeId: "rt:codex", preset: "read_only", requireApproval } });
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
type Paired = Awaited<ReturnType<Env["pair"]>>;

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

for (const platform of ["telegram", "qq"] as const) {
  it(platform + " 无引用查询多候选不建单，改口不被当成新目标", async () => {
    const env = await setup();
    try {
      const { dot, w } = await localTask(env);
      await runCommand(env, "user", { type: "goal.create", payload: { title: "另一目标", items: [{
        dotId: dot.id, title: "另一任务", description: "只读整理", criteria: ["清单"], scope: { kind: "materials" },
      }] } });
      const chat = privateChat(env, platform, dot.id), count = env.store.find("workOrders", {}).length;
      await chat.send("现在有哪些任务？");
      expect(chat.cards.at(-1)!.title).toContain("选择要查询");
      expect(chat.cards.at(-1)!.buttons.filter(b => b.label.includes("本机检查") || b.label.includes("另一任务"))).toHaveLength(2);
      await chat.click("本机检查");
      expect(chat.cards.at(-1)!.title).toContain("任务");
      await chat.send("本机检查的进度怎么样了？");
      expect(chat.cards.at(-1)!.lines.join(" ")).toContain("本机检查");
      await chat.send("把发布改为只打包");
      expect(chat.cards.at(-1)!.title).toContain("选择要修改");
      expect(env.store.find("workOrders", {})).toHaveLength(count);
      expect(env.store.get("workOrders", w.id)!.managed!.paused).toBe(false);
      expect(env.inputs).toHaveLength(0);
    } finally { env.close(); }
  });

  it(platform + " 分步结构修订与浏览器旧版本冲突，依赖和规则完整保存", async () => {
    const env = await setup();
    try {
      const { dot, w, target } = await localTask(env, true);
      const browser = await env.pair(["revise", "steps", "control"], target);
      const chat = privateChat(env, platform, dot.id);
      await chat.send("/structure " + w.id);
      await chat.click("暂停并打开");
      expect(env.store.get("workOrders", w.id)!.managed!.revision).toBe(2);
      const answer = (text: string) => chat.send("/do " + chat.cards.at(-1)!.buttons[0]!.ref + " " + text);
      await answer("只打包并核对离线结果");
      await answer("执行 | 打包 | -\n审查 | 独立核对 | 1");
      await answer("离线检查通过 | offline | 修改代码时");
      await chat.click("保存完整结构");
      const latest = env.store.get("workOrders", w.id)!;
      expect(latest).toMatchObject({ managed: { revision: 3, paused: true }, plan: [
        { title: "打包", dependsOn: [] }, { title: "独立核对", dependsOn: ["s1"] },
      ] });
      expect(latest.managed!.criteria[0]!.rule).toEqual({ checkName: "offline", applicableWhen: "修改代码时" });
      const stale = await env.post("/act", { id: randomUUID(), action: { op: "structure", id: w.id, revision: 2,
        description: "迟到修订", steps: [], criteria: ["覆盖"], criterionRules: [{}] } }, browser.cookie);
      expect(stale.status).toBe(403);
      expect(env.store.get("workOrders", w.id)!.managed!.revision).toBe(3);
    } finally { env.close(); }
  });
}

it("浏览器结构修订检查步骤权限，整目标影响预览拒绝不完整成员", async () => {
  const env = await setup();
  try {
    const { w, device, target } = await localTask(env);
    const privileged = await env.pair(["control", "revise", "steps"], target);
    const send = (cookie: string, action: object) => env.post("/act", { id: randomUUID(), action: { id: w.id, ...action } }, cookie);
    await send(privileged.cookie, { op: "pause", revision: 1 });
    const draft = { op: "structure", revision: 2, description: "分两步执行", steps: [
      { title: "实现", kind: "execute", dependsOn: [] }, { title: "复核", kind: "review", dependsOn: [0] },
    ], criteria: ["检查通过"], criterionRules: [{ checkName: "offline" }] };
    expect((await send(device.cookie, draft)).status).toBe(403);
    expect(await (await send(privileged.cookie, draft)).json()).toMatchObject({ state: "accepted" });
    const before = env.store.get("workOrders", w.id)!;
    const address = { id: w.id, target, revision: 3 };
    expect(await (await env.post("/impact", address, privileged.cookie)).json()).toMatchObject({ readonly: true, members: [{ revision: 3 }] });
    env.projector.upsert("workOrders", { ...before, managed: { ...before.managed!, members: [w.id, "missing"] } });
    expect((await env.post("/impact", address, privileged.cookie)).status).toBe(403);
    expect(env.store.get("workOrders", w.id)!.managed!.revision).toBe(3);
  } finally { env.close(); }
});

describe("独立的私网控制台", () => {
  it.each(["console", "telegram", "qq"] as const)("T39 %s 同一资料任务的建单、暂停、修订、恢复、查证据和取消", async platform => {
    const env = await setup();
    const { action, pair, post, store, close } = env;
    try {
      const dot = store.find("dots", { name: "项目助手" })[0]!;
      const device = await pair(["create", "control", "revise"]);
      const chat = platform === "console" ? null : privateChat(env, platform, dot.id);
      const act = async (body: object) => {
        const result = await post("/act", { id: randomUUID(), action: body }, device.cookie);
        expect(await result.json()).toMatchObject({ state: "accepted" });
      };
      if (chat) {
        await chat.send("预算 1 检查 | 说明依据");
        await chat.click("资料任务");
        await chat.click("确认建单");
      } else await act({ ...action, description: "检查" });
      const rows = store.find("workOrders", {});
      expect(rows).toHaveLength(1);
      const id = rows[0]!.id;
      const check = async (revision: number, paused: boolean, status = "working") => {
        expect(store.get("workOrders", id)).toMatchObject({ status, dotId: dot.id, budget: { costUsd: 1 },
          managed: { scope: { kind: "materials" }, revision, paused } });
        expect(await (await post("/snapshot", {}, device.cookie)).json()).toMatchObject({ orders: [{ id, revision, paused, status }] });
      };
      await check(1, false);
      if (chat) await chat.send("/pause " + id);
      else await act({ op: "pause", id, revision: 1 });
      await check(2, true);
      if (chat) {
        await chat.send("/revise " + id + " 重新核对 | 核对清单");
        await chat.click("保存修订");
      } else await act({ op: "revise", id, revision: 2, description: "重新核对", criteria: ["核对清单"] });
      await check(3, true);
      if (chat) await chat.send("/resume " + id);
      else await act({ op: "resume", id, revision: 3 });
      await check(4, false);
      expect(await (await post("/snapshot", {}, device.cookie)).json()).toMatchObject({
        orders: [{ criteria: [{ id: "r4-c1", title: "核对清单", status: "pending" }] }] });
      if (chat) {
        await chat.send("/evidence " + id);
        expect(chat.cards.at(-1)?.lines.join(" ")).toContain("r4-c1 · pending · 核对清单");
        await chat.send("/cancel " + id);
        await chat.click("取消任务");
      } else await act({ op: "cancel", id, revision: 4 });
      expect(store.get("workOrders", id)?.status).toBe("canceled");
      expect(store.find("agents", {})).toEqual([]);
    } finally { close(); }
  });
  it("T34 撤销手机后，已授权子项也不能启动，未用许可、旧回执、控制和新提案同时失效", async () => {
    const env = await setup();
    const { access, store, projector, pair, post, faux, inputs, close } = env;
    try {
      store.permitCurrent = (command, id) => access.permitCurrent(command, id);
      projector.upsert("dots", fx.dot({ role: "chief", projectIds: [], name: "规划助手" }));
      projector.upsert("dotSessions", fx.dotSession());
      const dot = store.find("dots", { name: "项目助手" })[0]!;
      projector.upsert("dots", { ...dot, projectIds: ["prj_1"], workflowPolicy: "off" });
      projector.upsert("projects", fx.project());
      projector.upsert("workspaces", fx.workspace());
      const target = access.info(origin).targets.find(t => t.label.includes("ws_1"))!.id;
      const phone = await pair(["plan", "request", "create", "control", "ask"], target);
      const laptop = await pair(["control"], target);
      const proposal = randomUUID();
      const item = { title: "第一项", description: "核对资料", criteria: ["依据"], dependsOn: [], candidate: null };
      faux.setResponses([fauxAssistantMessage(JSON.stringify({ title: "提案", questions: [],
        items: [item, { ...item, title: "第二项" }] }))]);
      const plan = { op: "plan", prompt: "两项", target };
      const send = (action: object, id = randomUUID()) => post("/act", { id, action }, phone.cookie);
      expect(await (await send(plan, proposal)).json()).toMatchObject({ state: "accepted" });
      const assignment = { target, budget: 1 };
      const register = { op: "register", proposal, target, assignments: [assignment, assignment] };
      expect(await (await send(register)).json()).toMatchObject({ state: "accepted" });
      const orders = store.find("workOrders", {});
      expect(orders).toHaveLength(2);
      const chief = store.find("dots", { role: "chief" })[0]!;
      expect(orders.every(w => w.managed?.coordination?.coordinatorId === chief.id)).toBe(true);
      expect(orders[0]!.managed?.coordination?.remotePlan).toEqual({ channel: "console", generation: chief.contextGeneration ?? 1, confirmed: true });
      expect(JSON.stringify(await (await post("/receipt", { id: proposal }, phone.cookie)).json())).not.toContain("sessionId");
      const [a, b] = orders.map(w => ({ op: "request", id: w.id, revision: 1, runtime: "rt:codex" }));
      for (const request of [a!, b!]) expect(await (await send(request)).json()).toEqual({ state: "pending" });
      const [first, unused] = access.info(origin).approvals;
      await access.verify(first!.id, "test", () => true);
      const agent = store.find("agents", {})[0]!;
      expect(managedAgentProblem(store, agent, env.deps.clock.now())).toBeNull();
      access.revoke(phone.id);
      expect(managedAgentProblem(store, agent, env.deps.clock.now())).toContain("撤销");
      await expect(access.verify(unused!.id, "test", () => true)).rejects.toThrow();
      const pause = { op: "pause", id: a!.id, revision: 1 };
      for (const action of [pause, plan, register, b!, { ...a, repair: { budgetUsd: 1 } }])
        expect((await send(action)).status).toBe(401);
      for (const [path, body] of [["/snapshot", {}], ["/receipt", { id: proposal }],
        ["/thread", { target, id: a!.id, revision: 1 }]] as const)
        expect((await post(path, body, phone.cookie)).status).toBe(401);
      expect(await (await post("/snapshot", {}, laptop.cookie)).json()).toMatchObject({ permissions: ["control"] });
      expect(await (await post("/act", { id: randomUUID(), action: pause }, laptop.cookie)).json()).toMatchObject({ state: "accepted" });
      expect(access.recent().some(r => r.operation === "revoke" && r.device === phone.id)).toBe(true);
      expect(store.find("agents", {})).toHaveLength(1);
      expect(store.find("workOrders", {})).toHaveLength(2);
      expect(store.effects({ type: ["agent.send"] })).toHaveLength(0);
      expect(inputs).toHaveLength(1);
    } finally { close(); }
  });

  it("手机局部澄清只登记独立分支，原依赖与未登记清单保留；代次变化拒绝旧提案", async () => {
    const { store, pair, action, projector, post, faux, close } = await setup();
    try {
      const chief = fx.dot({ role: "chief", projectIds: [], name: "规划助手" });
      projector.upsert("dots", chief);
      projector.upsert("dotSessions", fx.dotSession());
      const phone = await pair(["plan", "create"]);
      const item = { title: "需澄清", description: "只读核对", criteria: ["依据"], dependsOn: [], candidate: null };
      const response = () => fauxAssistantMessage(JSON.stringify({ title: "局部先行", questions: [], items: [
        { ...item, questions: ["哪台机器"] }, { ...item, title: "依赖项", dependsOn: [0] },
        { ...item, title: "独立项" }, { ...item, title: "独立审查", dependsOn: [2] },
      ] }));
      faux.setResponses([response(), response()]);
      const plan = async () => { const id = randomUUID(); expect((await post("/act", { id, action: {
        op: "plan", prompt: "需要分项核对", target: action.target,
      } }, phone.cookie)).status).toBe(200); return id; };
      const proposal = await plan();
      const send = (assignments: object[], id = proposal) => post("/act", { id: randomUUID(), action: {
        op: "register", proposal: id, target: action.target, assignments,
      } }, phone.cookie);
      const assignment = (index: number) => ({ index, target: action.target, budget: 1 });
      expect((await send([assignment(0)])).status).toBe(403);
      expect((await send([assignment(1)])).status).toBe(403);
      const result = await (await send([assignment(2), assignment(3)])).json();
      expect(result).toMatchObject({ state: "accepted", remaining: [
        { index: 0, title: "需澄清", questions: ["哪台机器"] }, { index: 1, title: "依赖项", dependsOn: [0] },
      ] });
      const orders = store.find("workOrders", {});
      expect(orders.map(w => w.title).sort()).toEqual(["独立审查", "独立项"].sort());
      expect(orders.find(w => w.title === "独立审查")!.managed!.dependsOn).toEqual([orders.find(w => w.title === "独立项")!.id]);
      expect(store.find("agents", {})).toHaveLength(0);
      const stale = await plan();
      projector.upsert("dots", { ...store.get("dots", chief.id)!, contextGeneration: (chief.contextGeneration ?? 1) + 1 });
      expect((await send([assignment(2)], stale)).status).toBe(403);
      expect(store.find("workOrders", {})).toHaveLength(2);
    } finally { close(); }
  });
  it.each(["complete", "disconnect"] as const)("T30/T31/T35 同名远端唯一执行，手机回执丢失，电脑接续 · %s", async end => {
    const env = await setup();
    const { post, access, action, store, projector, pair, close } = env;
    try {
      store.permitCurrent = (command, id) => access.permitCurrent(command, id);
      const specialist = store.find("dots", { name: "项目助手" })[0]!;
      projector.upsert("dots", { ...specialist, workflowPolicy: "off", projectIds: ["local", "remote"] });
      const facts = sampleFacts({ sandbox: { state: "ok" },
        programs: { ...sampleFacts().programs, git: { path: "/usr/bin/git", version: "2.43.0" } } });
      const machine = fx.machine({ name: "server-a", identity: { machineIdHash: facts.machineIdHash, uid: facts.uid }, facts,
        hostKeys: ["SHA256:" + "A".repeat(43)], link: { state: "ready", reason: null, since: env.deps.clock.now() } });
      const machineId = machine.id;
      const runtime = remoteRuntimeId("codex", machineId);
      projector.upsert("machines", machine);
      projector.upsert("agentRuntimes", fx.agentRuntime({ id: runtime, kind: "codex", source: "machine", machineId,
        accountId: "acc:codex@" + machineId, launch: null, remote: { executable: null, configDir: null, readUserSettings: null },
        status: { state: "ready", version: "fixture", capabilities: CODEX_CAPABILITIES } }));
      for (const id of ["local", "remote"]) {
        const mid = id === "local" ? null : machineId;
        projector.upsert("projects", fx.project({ id, machineId: mid, name: "同名" }));
        projector.upsert("workspaces", fx.workspace({ id: "ws_" + id, projectId: id, machineId: mid }));
      }
      const target = access.info(origin).targets.find(t => t.label.includes("ws_remote"))!.id;
      const phone = await pair(["create", "control", "request", "review"], target);
      const computer = await pair([], target);
      const snap = async (d: Paired) => (await post("/snapshot", {}, d.cookie)).json();
      const receipt = async (id: string, d = phone) => (await post("/receipt", { id }, d.cookie)).json();
      const id = randomUUID();
      const issue = () => post("/act", { id, action: { ...action, target } }, phone.cookie);
      await issue(); // Drop the first response before the phone sleeps.
      const w = store.find("workOrders", {})[0]!;
      expect(await receipt(id, computer)).toMatchObject({ state: "unknown" });
      expect(await receipt(id)).toEqual({ state: "accepted", order: w.id });
      expect(await (await issue()).json()).toEqual(await receipt(id));
      const address = { id: w.id, revision: 1 };
      const request = { id: randomUUID(), action: { op: "request", ...address, runtime } };
      expect(await (await post("/act", request, phone.cookie)).json()).toMatchObject({ state: "pending" });
      const approval = access.info(origin).approvals[0]!;
      expect(approval.summary).toMatch(/ws_remote.*server-a/);
      await access.verify(approval.id, "test", () => true);
      const execution = await startOnce(env);
      const { agentId, generation, turnId } = execution;
      expect(store.find("agents", {})).toMatchObject([{ machineId, workspaceId: "ws_remote", runtimeId: runtime }]);
      const source = "手机 · " + phone.id.slice(0, 8);
      expect(await snap(computer)).toMatchObject({ orders: [{ id: w.id, source, target, revision: 1 }],
        targets: [{ id: target, label: expect.stringMatching(/ws_remote.*server-a/) }] });
      if (end === "complete") {
        await execution.finish();
        expect(await snap(computer)).toMatchObject({ orders: [{ spent: 0.1, costPending: false }] });
        expect(await receipt(request.id)).toMatchObject({ state: "accepted" });
        expect(await (await post("/act", request, phone.cookie)).json()).toEqual(await receipt(request.id));
        const review = { ...address, op: "review", criterionId: "r1-c1", status: "passed", evidence: "核对服务器 A 的只读报告" };
        expect(await (await post("/act", { id: randomUUID(), action: review }, phone.cookie)).json()).toMatchObject({ state: "pending" });
        await access.verify(access.info(origin).approvals[0]!.id, "test", () => true);
        for (const device of [phone, computer]) expect(await snap(device)).toMatchObject({ orders: [{ source, target, revision: 1,
          status: "completed", criteria: [{ status: "passed", proofHead: "a".repeat(40), evidence: review.evidence }] }] });
      } else {
        const processId = "prc_console";
        await runCommand(env, "process", { type: "process.started", payload: { processId, ownerKind: "agent", ownerId: agentId,
          agentId, generation, pid: 200, startedAtOs: env.deps.clock.now(), commandLine: "simulated",
          container: remoteProcessContainer(machineId, facts.bootId, "scope-fixture"), machineId } });
        const stop = { id: randomUUID(), action: { op: "pause", ...address } };
        env.online(false);
        expect((await post("/act", stop, phone.cookie)).status).toBe(401);
        expect(store.get("workOrders", w.id)?.managed?.paused).toBe(false);
        await runCommand(env, "runtime", { type: "machine.link", payload: { machineId, state: "offline", lostProcessIds: [processId] } });
        env.online(true);
        expect(await receipt(stop.id)).toEqual({ state: "unknown" });
        expect(await snap(phone)).toMatchObject({ targets: [{ ready: false }], orders: [{ paused: false, needsCheck: true }] });
        await runCommand(env, "runtime", { type: "machine.link", payload: { machineId, state: "ready", observedIdentity: machine.identity } });
        await runCommand(env, "runtime", { type: "machine.cleaned", payload: { machineId, gone: [processId] } });
        await runCommand(env, "process", { type: "process.exited", payload: { processId, exitCode: null, terminateReason: "restart_cleanup" } });
        expect(await snap(computer)).toMatchObject({ orders: [{ costPending: true, paused: false }] });
        await runCommand(env, "user", { type: "work_order.reconcile_cost", payload: {
          workOrderId: w.id, revision: 1, turnId, expectedSeq: null, costUsd: 0.3, evidence: "已核对账单" } });
        expect(await snap(phone)).toMatchObject({ orders: [{ costPending: false, spent: 0.3, paused: false }] });
        expect(await receipt(stop.id)).toEqual({ state: "unknown" });
      }
      expect(store.find("workOrders", {})).toHaveLength(1);
      expect(store.find("agentTurns", {})).toHaveLength(1);
      // Store.effects defaults to pending and running. Include finished and
      // cancelled rows too, so a second claim or replay cannot hide at teardown.
      expect(env.db.all("SELECT effect_type, status, attempt_count FROM effects WHERE effect_type IN ('agent.start','agent.send')"))
        .toEqual([{ effect_type: "agent.start", status: "succeeded", attempt_count: 1 }]);
    } finally { close(); }
  });
  it.each(["telegram", "qq"] as const)("T39/T43/T44 · %s 恢复负责人、人工验收与主控并发只提交一次", async platform => {
    const env = await setup();
    const { access, store, post, action, close } = env;
    try {
      const owner = await trusted(env, ["create", "review", "dotControl"], action.target);
      const limited = await trusted(env, ["request", "control"], action.target);
      const snapshot = async (d: Paired) => (await post("/snapshot", {}, d.cookie)).json() as Promise<{
        dotControls: { id: string; ticket: string; choice: string }[];
        passkey: { approvals: { id: string; summary: string }[] };
      }>;
      const act = (d: Paired, value: object) => post("/act", { id: randomUUID(), action: value }, d.cookie);
      const settings = (await snapshot(owner)).dotControls[0]!;
      const pause = { op: "dot", id: settings.id, ticket: settings.ticket, choice: "pause" };
      expect((await snapshot(limited)).dotControls).toEqual([]);
      expect((await act(limited, pause)).status).toBe(403);
      expect(await (await act(owner, pause)).json()).toMatchObject({ state: "accepted" });
      expect((await act(owner, pause)).status).toBe(403);
      expect(store.get("dots", settings.id)?.status).toBe("paused");
      const { send, click, bot, cards } = privateChat(env, platform, settings.id);
      await send("/settings");
      await click("恢复 Dot");
      await click("发起恢复验证");
      const decision = async () => {
        const id = platform + "." + bot.pending()!.challenge;
        expect((await snapshot(limited)).passkey.approvals).toEqual([]);
        const list = (await snapshot(owner)).passkey.approvals;
        expect(list).toMatchObject([{ id }]);
        expect(JSON.stringify(list)).not.toMatch(/owner|private-topic/);
        return { action: id, proof: await owner.sign(id) };
      };
      const resume = await decision();
      expect((await post("/confirm", resume, limited.cookie)).status).toBe(403);
      expect(store.get("dots", settings.id)?.status).toBe("paused");
      expect(await (await post("/confirm", resume, owner.cookie)).json()).toMatchObject({ state: "accepted" });
      expect(cards.at(-1)?.title).toContain("已提交恢复");
      expect(store.get("dots", settings.id)?.status).not.toBe("paused");
      expect(await (await act(owner, action)).json()).toMatchObject({ state: "accepted" });
      const [w] = store.find("workOrders", {});
      const review = { op: "review", id: w!.id, revision: 1, criterionId: "r1-c1", status: "passed", evidence: "已核对" };
      expect((await act(limited, review)).status).toBe(403);
      expect(await (await act(owner, review)).json()).toEqual({ state: "pending" });
      const approval = access.info(origin).approvals[0]!;
      await expect(access.verify(approval.id, "wrong", () => true)).rejects.toThrow();
      await send("/review " + w!.id + " r1-c1 通过 已核对");
      await click("发起验证");
      const input = await decision();
      const challenge = bot.pending()!.challenge;
      const session = access.authenticate(owner.cookie.split("=")[1]!);
      const attempts = await Promise.allSettled([access.confirm(session, origin, input), bot.verify(challenge, "test", () => true)]);
      expect(attempts.filter(r => r.status === "fulfilled")).toHaveLength(1);
      expect((await post("/confirm", input, owner.cookie)).status).toBe(403);
      expect(store.get("workOrders", w!.id)).toMatchObject({ status: "completed",
        managed: { criteria: [{ status: "passed", evidence: "已核对", source: "owner" }] } });
      expect(access.recent().filter(r => r.operation === "review" && r.outcome === "accepted")).toHaveLength(1);
      expect(store.find("agents", {})).toHaveLength(0);
    } finally { close(); }
  });

  it.each(["telegram", "qq"] as const)("T47 %s 菜单、补全与任务卡只提供当前可用的派发和验收", async platform => {
    const env = await setup();
    const { projector, deps, close } = env;
    const mode = vi.spyOn(deps.vault, "mode").mockReturnValue("default");
    try {
      const { w, dot, run } = await localTask(env);
      projector.upsert("dots", { ...dot, permissionCeiling: "workspace_write" });
      const target = env.access.info(origin).targets.find(t => t.label.includes("ws_1"))!.id;
      const device = await env.pair(["request", "review", "write", "verify", "control"], target);
      const snapshot = async () => (await env.post("/snapshot", {}, device.cookie)).json();
      expect(await snapshot()).toMatchObject({ permissions: ["control"], targets: [{ runtimes: [], canWrite: false }] });
      const { bot, cards, send } = privateChat(env, platform, dot.id);
      const dispatch = "/dispatch " + w.id;
      await send(dispatch);
      expect(cards.at(-1)?.buttons.map(b => b.label)).toEqual(["只读 · codex"]);
      expect(bot.menu()).not.toHaveProperty("review");
      await send("/evidence " + w.id);
      expect(cards.at(-1)?.lines.join(" ")).not.toContain("/review");
      const unavailable = async () => {
        expect(bot.menu()).not.toHaveProperty("dispatch");
        await send("/dis");
        expect(cards.at(-1)?.lines).toEqual(["/help"]);
        await send("/status " + w.id);
        expect(cards.at(-1)?.buttons.some(b => b.label === "选择执行器")).toBe(false);
        await send(dispatch);
        expect(cards.at(-1)?.title).toContain("不可派发");
        expect(cards.at(-1)?.buttons).toHaveLength(0);
      };
      projector.upsert("workOrders", { ...w, budget: { ...w.budget, costUsd: null } });
      await unavailable();
      mode.mockReturnValue("passphrase");
      expect(await snapshot()).toMatchObject({ permissions: ["request", "review", "write", "verify", "control"],
        targets: [{ runtimes: [{ id: "rt:codex" }], canWrite: true }] });
      expect(bot.menu()).toHaveProperty("dispatch");
      await send(dispatch);
      expect(cards.at(-1)?.buttons.some(b => b.label.includes("工作区写入"))).toBe(true);
      const rt = builtinRuntime("rt:codex", deps.clock.now())!;
      projector.upsert("agentRuntimes", { ...rt, enabled: false });
      await unavailable();
      projector.upsert("agentRuntimes", { ...rt, status: { ...rt.status, state: "needs_auth" } });
      await unavailable();
      projector.upsert("agentRuntimes", rt);
      await run("user", { type: "settings.update", payload: { patch: { codex: { defaultModel: "reader" } } } });
      await unavailable();
      projector.upsert("agentRuntimes", { ...rt, status: { ...rt.status, state: "ready" } });
      expect(bot.menu()).toHaveProperty("dispatch");
      await run("user", { type: "settings.update", payload: { patch: { codex: { defaultModel: null } } } });

      // 另一项占满共享预留后，旧选择和新申请均不可进入独立验证。
      await run("user", { type: "goal.create", payload: { title: "共同限额", budgetUsd: 1,
        items: ["先派发", "后派发"].map(title => ({ title, dotId: dot.id, description: "列出结果",
          criteria: ["说明依据"], budgetUsd: 1, scope: { kind: "project", projectId: "prj_1", workspaceId: "ws_1" } })) } });
      const first = env.store.find("workOrders", { title: "先派发" })[0]!;
      const second = env.store.find("workOrders", { title: "后派发" })[0]!;
      const next = "/dispatch " + second.id + " 0.5";
      await send(next);
      const choice = cards.at(-1)!.buttons.find(b => b.label.includes("工作区写入"))!;
      expect(choice).toBeDefined();
      await run("user", { type: "work_order.dispatch", payload: { workOrderId: first.id, revision: 1,
        runtimeId: rt.id, preset: "read_only", reserveUsd: 1 } });
      await send("/do " + choice.ref);
      expect(cards.at(-1)?.buttons).toHaveLength(0);
      await send(next);
      expect(cards.at(-1)?.title).toContain("不可派发");
      expect(await snapshot()).toMatchObject({ orders: expect.arrayContaining([
        expect.objectContaining({ id: second.id, canDispatch: false })]) });
      for (const reserveUsd of [0.5, 1e-10]) {
        expect((await env.post("/act", { id: randomUUID(), action: { op: "request", id: second.id,
          revision: 1, runtime: rt.id, reserveUsd } }, device.cookie)).status).toBe(403);
      }
      expect(bot.pending()).toBeUndefined();
    } finally { mode.mockRestore(); close(); }
  });

  it.each(["telegram", "qq"] as const)("T43 %s 和浏览器不能提前验收，报告变化后旧核验失效", async platform => {
    const env = await setup();
    const { pair, post, access, store, projector, close } = env;
    try {
      const { w, dot, target, dispatch } = await localTask(env);
      const device = await pair(["review"], target);
      const { bot, cards, send, click } = privateChat(env, platform, dot.id);
      const action = { op: "review", id: w.id, revision: 1, criterionId: w.managed!.criteria[0]!.id, status: "passed", evidence: "已检查" };
      const review = "/review " + w.id + " " + action.criterionId + " 通过 已检查";
      const submit = () => post("/act", { id: randomUUID(), action }, device.cookie);
      await dispatch();
      const execution = await startOnce(env);
      expect(bot.menu()).not.toHaveProperty("review");
      await send(review);
      expect(cards.at(-1)?.title).toContain("当前不可验收");
      expect((await submit()).status).toBe(403);
      expect(await (await post("/snapshot", {}, device.cookie)).json()).toMatchObject({ orders: [{ reviewPending: true }] });
      await execution.finish();
      expect(bot.menu()).toHaveProperty("review");
      await send(review);
      await click("发起验证");
      const challenge = bot.pending()!.challenge;
      expect(await (await submit()).json()).toEqual({ state: "pending" });
      const approval = access.info(origin).approvals[0]!;
      const turn = store.get("agentTurns", execution.turnId)!;
      projector.upsert("agentTurns", { ...turn, report: { ...turn.report!, summary: "核对依据已变化" } });
      await expect(bot.verify(challenge, "test", () => true)).rejects.toThrow();
      await expect(access.verify(approval.id, "test", () => true)).rejects.toThrow();
      expect(store.get("workOrders", w.id)?.managed?.criteria[0]?.status).toBe("pending");
      await send(review);
      await click("发起验证");
      await bot.verify(bot.pending()!.challenge, "test", () => true);
      expect(store.get("workOrders", w.id)?.status).toBe("completed");
    } finally { close(); }
  });

  it.each(["telegram", "qq"] as const)("T39/T43 %s 普通步骤按序明确选择，私聊核验本次轮次，审查不能写，修订保留步骤", async platform => {
    const env = await setup();
    const { access, post, store, close } = env;
    try {
      const { w, target, dot } = await localTask(env, true);
      const owner = await trusted(env, ["request", "review", "steps", "revise", "control"], target);
      const limited = await trusted(env, ["review"], target);
      const send = (action: object) => post("/act", { id: randomUUID(), action: { id: w.id, revision: 1, ...action } }, owner.cookie);
      const request = { op: "request", runtime: "rt:codex" };
      for (const stepId of [undefined, "s2", "other"]) expect((await send({ ...request, stepId })).status).toBe(403);
      expect(await (await send({ ...request, stepId: "s1" })).json()).toMatchObject({ state: "pending" });
      const approval = access.info(origin).approvals[0]!;
      expect(approval.summary).toContain("仅派发步骤 s1");
      await access.verify(approval.id, "test", () => true);
      const execution = await startOnce(env);
      await execution.finish();
      const channel = privateChat(env, platform, dot.id);
      await channel.send("/step " + w.id + " s1 通过");
      await channel.click("发起验证");
      const action = platform + "." + channel.bot.pending()!.challenge;
      expect((await post("/challenge", { action }, limited.cookie)).status).toBe(403);
      const proof = await owner.sign(action);
      expect(await (await post("/confirm", { action, proof }, owner.cookie)).json()).toMatchObject({ state: "accepted" });
      expect(store.get("workOrders", w.id)?.plan[0]).toMatchObject({ status: "done", managed: { proof: { turnId: execution.turnId } } });
      expect((await send({ ...request, stepId: "s2", preset: "workspace_write" })).status).toBe(403);
      expect(await (await send({ ...request, stepId: "s2" })).json()).toMatchObject({ state: "pending" });
      const old = access.info(origin).approvals[0]!;
      expect(await (await send({ op: "pause" })).json()).toMatchObject({ state: "accepted" });
      await expect(access.verify(old.id, "test", () => true)).rejects.toThrow();
      expect(await (await send({ op: "revise", revision: 2, description: "重核", criteria: ["检查"] })).json()).toMatchObject({ state: "accepted" });
      expect(store.get("workOrders", w.id)?.plan).toMatchObject([
        { id: "s1", status: "pending", managed: { kind: "execute" } },
        { id: "s2", status: "pending", dependsOn: ["s1"], managed: { kind: "review" } },
      ]);
      expect(store.find("agents", {})).toHaveLength(1);
    } finally { close(); }
  });
  it("T39 新任务首选仅限本次设备授权，不能改派旧单、跨设备继承或回填失效目标", async () => {
    const { access, pair, post, store, projector, action, close } = await setup();
    try {
      const a = await pair(["create"]);
      const b = await pair(["create"]);
      const reader = await pair();
      const preference = (cookie: string, target: string | null) => post("/preference", { target }, cookie);
      const read = async (cookie: string) => (await post("/snapshot", {}, cookie)).json();
      const other = access.info(origin).targets.find(t => t.id !== action.target)!.id;
      expect((await preference(reader.cookie, action.target)).status).toBe(403);
      expect((await preference(a.cookie, other)).status).toBe(403);
      expect((await post("/preference", { target: action.target, directory: "/tmp" }, a.cookie)).status).toBe(400);
      expect((await preference(a.cookie, action.target)).status).toBe(200);
      expect(await read(a.cookie)).toMatchObject({ preferred: action.target, targets: [{ dotStatus: "idle", selectable: true }] });
      expect(await read(b.cookie)).toMatchObject({ preferred: null });
      expect((await preference(a.cookie, null)).status).toBe(200);
      expect(await read(a.cookie)).toMatchObject({ preferred: null });
      await preference(a.cookie, action.target);
      const dot = store.find("dots", { name: "项目助手" })[0]!;
      projector.upsert("dots", { ...dot, status: "paused", pauseReason: "user" });
      expect(await read(a.cookie)).toMatchObject({ preferred: null, preferenceLost: true, targets: [{ dotStatus: "paused", selectable: false }] });
      expect((await preference(a.cookie, action.target)).status).toBe(403);
      for (const change of [{ rotating: true }, { compacting: true }]) {
        projector.upsert("dots", { ...dot, ...change });
        expect((await preference(a.cookie, action.target)).status).toBe(403);
      }
      projector.upsert("dots", dot);
      expect(await read(a.cookie)).toMatchObject({ preferred: null });
      expect(store.find("workOrders", {})).toHaveLength(0);
      await preference(a.cookie, action.target);
      access.revoke(a.id);
      expect((await preference(a.cookie, action.target)).status).toBe(401);
      expect(await read((await pair(["create"])).cookie)).toMatchObject({ preferred: null });
    } finally { close(); }
  });
  it("可信通行密钥逐次验证授权项目写入，不能只凭配对、换动作或重放", async () => {
    const env = await setup();
    const { pair, access, store, projector, post, close } = env;
    try {
      const { w, dot } = await localTask(env);
      projector.upsert("dots", { ...dot, permissionCeiling: "workspace_write" });
      const target = access.info(origin).targets.find(t => t.label.includes("ws_1"))!.id;
      const regular = await pair(["request"], target);
      const device = await pair(["request", "write", "verify", "directory"], target);
      expect(JSON.stringify(await (await post("/snapshot", {}, regular.cookie)).json())).not.toContain("/repo/demo");
      expect(JSON.stringify(await (await post("/snapshot", {}, device.cookie)).json())).toContain("/repo/demo");
      const key = authenticator(device.id);
      const start = async (action: string) =>
        ((await (await post("/challenge", { action }, device.cookie)).json()) as { challenge: string }).challenge;
      const confirm = (action: string, proof: object, cookie = device.cookie) => post("/confirm", { action, proof }, cookie);
      const requestWrite = (cookie: string) => post("/act", { id: randomUUID(), action: {
        op: "request", id: w.id, revision: 1, runtime: "rt:codex", preset: "workspace_write",
      } }, cookie);
      expect((await post("/challenge", { action: "enroll" }, regular.cookie)).status).toBe(403);
      expect((await requestWrite(regular.cookie)).status).toBe(403);
      expect(await (await requestWrite(device.cookie)).json()).toEqual({ state: "pending" });
      const first = access.info(origin).approvals[0]!;
      expect(first.summary).toContain("工作区写入");
      const proof = key.proof(await start("enroll"));
      expect((await post("/enroll", { proof, spki: key.spki }, device.cookie)).status).toBe(200);
      expect((await post("/challenge", { action: first.id }, device.cookie)).status).toBe(403);
      const trust = { action: "trust" as const, id: device.id, fingerprint: key.fingerprint, passphrase: "test" };
      await expect(access.trust({ ...trust, fingerprint: "0".repeat(32) }, () => true)).rejects.toThrow();
      await expect(access.trust({ ...trust, passphrase: "wrong" }, () => true)).rejects.toThrow();
      await access.trust(trust, () => true);
      const signed = key.proof(await start(first.id));
      expect((await confirm(first.id, signed, regular.cookie)).status).toBe(403);
      await requestWrite(device.cookie);
      const second = access.info(origin).approvals[1]!;
      await start(second.id);
      expect((await confirm(second.id, signed)).status).toBe(403);
      expect(store.find("agents", {})).toHaveLength(0);
      const fresh = key.proof(await start(first.id));
      const results = await Promise.all([confirm(first.id, fresh), confirm(first.id, fresh)]);
      expect(results.map(r => r.status).sort()).toEqual([200, 403]);
      expect(await results.find(r => r.status === 200)!.json()).toMatchObject({ state: "accepted" });
      expect(store.find("agents", {})).toMatchObject([{ preset: "workspace_write", network: false, workspaceId: "ws_1" }]);
      const permit = store.get("workOrders", w.id)!.managed!.originPermits![0]!;
      expect(access.permitCurrent(permit, dot.id)).toBe(true);
      access.revoke(device.id);
      expect(access.permitCurrent(permit, dot.id)).toBe(false);
    } finally { close(); }
  });

  it.each(["telegram", "qq"] as const)("私聊 %s 发起派发，可信端按相同授权核验，解绑后出队许可失效", async platform => {
    const env = await setup();
    const { chats, pair, deps, access, store, projector, post, close } = env;
    try {
      const { w, dot } = await localTask(env);
      projector.upsert("dots", { ...dot, permissionCeiling: "workspace_write" });
      const target = access.info(origin).targets.find(t => t.label.includes("ws_1"))!.id;
      const device = await pair(["request", "write", "verify"], target);
      const key = authenticator(device.id);
      const start = async (action: string) =>
        ((await (await post("/challenge", { action }, device.cookie)).json()) as { challenge: string }).challenge;
      const proof = key.proof(await start("enroll"));
      expect((await post("/enroll", { proof, spki: key.spki }, device.cookie)).status).toBe(200);
      await access.trust({ action: "trust", id: device.id, fingerprint: key.fingerprint, passphrase: "test" }, () => true);
      createMessaging(deps).start();
      let bound = true;
      const account = "private-sender-735";
      const thread = "private-thread-692";
      const bot = new Conversation(deps, { platform, account, botId: "1", epoch: randomUUID(),
        features: { buttons: false, markdown: false, stream: false, template: "" },
        enabled: true, since: 0, secretName: "", defaultDot: dot.id, allow: [dot.id] }, () => bound, () => {});
      chats.push(bot);
      const cards: BotCard[] = [];
      bot.onSend = (_e, _key, output) => { if (output.visible()) { cards.push(output.card); output.register(["id"]); } };
      const send = (text: string) => bot.run({ kind: "message", eventId: randomUUID(), account,
        thread, at: Date.now(), text }, randomUUID());
      const click = (label: string) => {
        const button = cards.at(-1)?.buttons.find(b => b.label.includes(label));
        expect(button, JSON.stringify(cards.at(-1))).toBeDefined();
        return send("/do " + button!.ref);
      };
      await send("/dispatch " + w.id);
      await click("工作区写入");
      await click("发起验证");
      const v = bot.pending()!;
      const action = platform + "." + v.challenge;
      const snapshot = await (await post("/snapshot", {}, device.cookie)).json();
      expect(snapshot).toMatchObject({ passkey: { approvals: [{ id: action }] } });
      expect(JSON.stringify(snapshot)).not.toContain(account);
      expect(JSON.stringify(snapshot)).not.toContain(thread);
      const signed = key.proof(await start(action));
      const result = await post("/confirm", { action, proof: signed }, device.cookie);
      expect(await result.json()).toMatchObject({ state: "accepted" });
      expect(cards.at(-1)!.title).toContain("本人验证已生效");
      expect(bot.pending()).toBeUndefined();
      await expect(bot.verify(v.challenge, "test", () => true)).rejects.toThrow();
      const permit = store.get("workOrders", w.id)!.managed!.originPermits![0]!;
      expect(access.permitCurrent(permit, dot.id)).toBe(true);
      bound = false;
      expect(access.permitCurrent(permit, dot.id)).toBe(false);
    } finally { close(); }
  });

  it("拒绝错误来源、用途、RP、跨站、缺失 UV 或 UP 的签名和过期挑战", async () => {
    const { access, pair, post, close } = await setup();
    try {
      const device = await pair(["request", "verify"]);
      const key = authenticator(device.id);
      const bad = async (fields = {}, flags = 5, rp = "desk.test", expired = false) => {
        const { challenge } = await (await post("/challenge", { action: "enroll" }, device.cookie)).json() as { challenge: string };
        const proof = key.proof(challenge, fields, flags, rp);
        const time = expired ? vi.spyOn(Date, "now").mockReturnValue(Date.now() + 121_000) : null;
        try { expect((await post("/enroll", { proof, spki: key.spki }, device.cookie)).status).toBe(403); }
        finally { time?.mockRestore(); }
      };
      await bad({ origin: "https://wrong.test:9443" });
      await bad({ type: "webauthn.create" });
      await bad({ crossOrigin: true });
      await bad({}, 5, "wrong.test");
      await bad({}, 1);
      await bad({}, 4);
      await bad({}, 5, "desk.test", true);
      expect(access.info(origin).devices[0]!.passkey).toBeUndefined();
    } finally { close(); }
  });
  it("清除泄露会作废缓存和在途提案，原设备仍能查回执且同编号不会重复调用", async () => {
    const { access, post, action, pair, projector, inputs, faux, close } = await setup();
    const gate = new Gate();
    try {
      projector.upsert("dots", fx.dot({ role: "chief", projectIds: [], name: "规划助手" }));
      projector.upsert("dotSessions", fx.dotSession());
      const { cookie } = await pair(["plan"]);
      const marker = "ordinary-marker-only-in-draft";
      const proposal = (description: string) => fauxAssistantMessage(JSON.stringify({
        title: "提案", questions: [], items: [{ title: "清单", candidate: 0, description, criteria: ["说明"], dependsOn: [] }],
      }));
      faux.setResponses([proposal(marker), gated(gate, proposal(marker)), proposal("新提案")]);
      const plan = (id: string) => post("/act", { id, action: { op: "plan", prompt: "整理", target: action.target } }, cookie);
      const receipt = async (id: string) => (await post("/receipt", { id }, cookie)).json();
      const cached = randomUUID();
      expect(await (await plan(cached)).text()).toContain(marker);
      expect(JSON.stringify(await receipt(cached))).toContain(marker);
      const pending = randomUUID();
      const result = plan(pending);
      await gate.entered;
      access.invalidateContent();
      expect(gate.aborted).toBe(true);
      expect((await result).status).toBe(403);
      expect(await receipt(pending)).toEqual({ state: "rejected" });
      expect(await receipt(cached)).toEqual({ state: "accepted" });
      expect(await (await plan(cached)).json()).toEqual({ state: "accepted" });
      expect(inputs).toHaveLength(2);
      expect(await (await plan(randomUUID())).text()).toContain("新提案");
    } finally { gate.open(); close(); }
  });
  it("同名项目仅在获准远端登记，失联和待核账单独展示，不能恢复或换机续用旧授权", async () => {
    const { store, deps, access, post, action, pair, projector, close } = await setup();
    try {
      const dot = store.find("dots", { name: "项目助手" })[0]!;
      const machine = fx.machine({ name: "server-a", identity: { machineIdHash: "a".repeat(64), uid: 1000 },
        hostKeys: ["SHA256:" + "A".repeat(43)], link: { state: "ready", reason: null, since: new Date().toISOString() } });
      projector.upsert("machines", machine);
      projector.upsert("dots", { ...dot, projectIds: ["local", "remote"] });
      for (const id of ["local", "remote"]) {
        const machineId = id === "remote" ? machine.id : null;
        projector.upsert("projects", fx.project({ id, machineId, name: "同名" }));
        projector.upsert("workspaces", fx.workspace({ id: "ws_" + id, projectId: id, machineId }));
      }
      const targets = access.info(origin).targets;
      const target = targets.find(t => t.label.includes("ws_remote"))!.id;
      const local = targets.find(t => t.label.includes("ws_local"))!.id;
      const phone = await pair(["create", "control", "revise"], target);
      const send = (action: object) => post("/act", { id: randomUUID(), action }, phone.cookie);
      expect((await send({ ...action, target: local })).status).toBe(403);
      expect(await (await send({ ...action, target })).json()).toMatchObject({ state: "accepted" });
      const order = store.find("workOrders", {})[0]!;
      expect(order.managed?.scope).toEqual({ kind: "project", projectId: "remote", workspaceId: "ws_remote" });
      const snapshot = async () => (await post("/snapshot", {}, phone.cookie)).json();
      const initial = await snapshot();
      expect(initial).toMatchObject({
        targets: [{ id: target, ready: true, label: expect.stringContaining(machine.id) }],
        orders: [{ id: order.id, code: expect.stringMatching(/^[0-9A-F]{8}$/), target, source: "手机 · " + phone.id.slice(0, 8), costPending: false }],
      });
      // 用手机拿到的短号向私聊查询。两条入口仍分别检查其获准的资源。
      const code = (initial as { orders: { code: string }[] }).orders[0]!.code;
      const bot = new Conversation(deps, { platform: "telegram", account: "owner", botId: "1", epoch: randomUUID(),
        features: { buttons: false, markdown: false, stream: false, template: "" },
        enabled: true, since: 0, secretName: "", defaultDot: dot.id, allow: [dot.id] }, () => true, () => {});
      const qq = new Conversation(deps, { ...bot.binding, platform: "qq", epoch: randomUUID() }, () => true, () => {});
      const owner = store.get("dots", dot.id)!;
      for (const channel of [bot, qq]) {
        expect(channel.menu()).toHaveProperty("new");
        for (const change of [{ rotating: true }, { compacting: true }, { status: "paused" as const }]) {
          projector.upsert("dots", { ...owner, ...change });
          expect(channel.menu()).not.toHaveProperty("new");
          const replies: BotCard[] = [];
          channel.onSend = (_event, _key, output) => { if (output.visible()) replies.push(output.card); };
          await channel.run({ kind: "message", eventId: randomUUID(), account: "owner", thread: "", at: Date.now(),
            text: "/new 创建任务" }, randomUUID());
          expect(replies[0]?.title).toContain("负责人不可用");
          expect(replies[0]?.buttons).toHaveLength(0);
        }
        projector.upsert("dots", owner);
      }
      const read = async (command = "/status", suffix = "", channel = bot) => {
        const cards: BotCard[] = [];
        channel.onSend = (_event, _key, output) => { if (output.visible()) cards.push(output.card); };
        await channel.run({ kind: "message", eventId: randomUUID(), account: "owner", thread: "", at: Date.now(),
          text: command + " " + code + suffix }, randomUUID());
        expect(cards).toHaveLength(1);
        return cards[0]!;
      };
      const status = (await read()).lines.join(" ");
      expect(status).toMatch(/同名.*工作区.*server-a/);
      expect(status).toContain("发起端 · 私网浏览器");
      expect((await read("/status", "", qq)).lines.join(" ")).toBe(status);
      // T49：离线适配器与官方状态通知使用同一业务投影。伪造能力不能调用控制和审批。
      const event = { kind: "message" as const, eventId: "1", thread: "", account: "local", at: Date.now(),
        text: "/status " + code, trusted: true, canApprove: true, platform: "telegram" };
      const output: string[] = [];
      const readProgress = vi.fn(() => bot.progress(order.id)?.card);
      await replayStatus(plainSimulator(text => output.push(text), [event, event,
        { ...event, eventId: "2", text: "/pause " + code }, { ...event, eventId: "3", text: "/do fake" },
        { ...event, eventId: "4", text: "/status " + (code === "FFFFFFFF" ? "00000000" : "FFFFFFFF") },
        { ...event, eventId: "5", account: "other" }, { ...event, eventId: "6", thread: "other" },
      ]), new AbortController().signal, { account: "local", thread: "", code, read: readProgress });
      expect(readProgress).toHaveBeenCalledTimes(1);
      const expected = bot.progress(order.id)!.card;
      expect(qq.progress(order.id)?.card).toEqual(expected);
      expect(output).toEqual([[expected.title, ...expected.lines].join("\n")]);
      expect(store.get("workOrders", order.id)!.managed!.paused).toBe(false);
      expect(status).not.toMatch(/主控本机|ws_local|SHA256:|手机/);
      projector.upsert("machines", { ...machine, link: { ...machine.link, state: "offline" } });
      expect((await send({ ...action, target })).status).toBe(403);
      expect(await snapshot()).toMatchObject({ targets: [{ id: target, ready: false }] });
      expect((await read()).lines.join(" ")).toContain("不能据此认定已停止");
      const progress = bot.progress(order.id)!.card;
      expect(progress.lines).toContain("执行机或收尾状态待核实");
      expect(qq.progress(order.id)?.card).toEqual(progress);
      const replay = () => replayStatus(plainSimulator(text => output.push(text), [event]), new AbortController().signal,
        { account: "local", thread: "", code, read: () => qq.progress(order.id)?.card });
      await replay();
      expect(output[1]).toBe([progress.title, ...progress.lines].join("\n"));
      qq.binding.allow = [];
      await replay();
      expect(output).toHaveLength(2);
      expect(JSON.stringify(progress)).not.toMatch(/server-a|同名|ws_remote/);
      expect(await (await send({ op: "pause", id: order.id, revision: 1 })).json()).toMatchObject({ state: "accepted" });
      expect((await read()).buttons.some(b => b.label === "恢复")).toBe(false);
      const resume = { op: "resume", id: order.id, revision: 2 };
      expect((await send(resume)).status).toBe(403);
      projector.upsert("machines", machine);
      projector.upsert("agentTurns", fx.agentTurn({ status: "interrupted", workOrderId: order.id, dotId: dot.id, input: "不可见日志" }));
      const recovered = await snapshot();
      expect(recovered).toMatchObject({ targets: [{ id: target, ready: true }], orders: [{ costPending: true }] });
      expect(JSON.stringify(recovered)).not.toMatch(/不可见日志|ws_local/);
      const accounting = await read();
      expect(accounting.lines.join(" ")).toContain("费用待核对");
      expect(bot.progress(order.id)?.card.lines).toContain("费用待核对");
      expect(JSON.stringify(accounting)).not.toContain("不可见日志");
      expect((await read("/resume")).title).toContain("主控核对");
      expect((await send(resume)).status).toBe(403);
      const paused = store.get("workOrders", order.id)!;
      const managed = paused.managed!;
      const recovery = { turnId: "turn-1", effectId: "effect-1", detectedAt: new Date().toISOString() };
      projector.upsert("workOrders", { ...paused, managed: { ...managed, recovery } });
      expect(await snapshot()).toMatchObject({ orders: [{ recoveryPending: true, needsCheck: true }] });
      expect((await read("/evidence")).lines.join(" ")).not.toMatch(/\/review|\/revise/);
      expect((await read("/review", " " + managed.criteria[0]!.id + " 通过 已检查")).title).toContain("核实原轮次");
      expect((await read("/revise", " 新要求")).title).toContain("核实原轮次");
      expect(bot.menu()).not.toHaveProperty("revise");
      expect((await send({ op: "revise", id: order.id, revision: 2, description: "新要求", criteria: ["列出依据"] })).status).toBe(403);
      const proof = { ...managed.criteria[0]!, source: "check" as const, status: "passed" as const,
        evidence: "已核对 SECRET", checkRunId: "check-demo", checkpointCommit: "commit-demo", checkTree: "tree-demo" };
      projector.upsert("workOrders", { ...paused, managed: { ...managed, criteria: [proof] } });
      const evidence = (await read("/evidence")).lines.join(" ");
      expect(evidence).toMatch(/自动检查.*已核对 隐藏.*检查编号 check-demo.*提交 commit-demo.*检查树 tree-demo/);
      expect(evidence).not.toMatch(/SECRET|不可见日志/);
      const unchanged = { ...proof, checkpointCommit: undefined, proofHead: "head-demo" };
      projector.upsert("workOrders", { ...paused, managed: { ...managed, criteria: [unchanged] } });
      expect(await snapshot()).toMatchObject({ orders: [{ recoveryPending: false, criteria: [{ proofHead: "head-demo" }] }] });
      const checked = (await read("/evidence")).lines.join(" ");
      expect(checked).toContain("核验 HEAD head-demo");
      expect(checked).not.toContain("提交 head-demo");
      projector.upsert("workOrders", { ...paused, managed: { ...managed,
        criteria: [{ ...proof, proofHead: "head-demo", evidenceClearedAt: new Date().toISOString() }] } });
      for (const view of [await snapshot(), await read("/evidence")]) {
        expect(JSON.stringify(view)).toContain("证据已清除");
        expect(JSON.stringify(view)).not.toMatch(/SECRET|check-demo|commit-demo|head-demo|tree-demo/);
      }
      projector.upsert("machines", { ...machine, identity: { machineIdHash: "b".repeat(64), uid: 1000 } });
      expect(await snapshot()).toMatchObject({ targets: [], orders: [] });
      expect(JSON.stringify(await read())).not.toMatch(/同名|server-a/);
      expect(store.find("workOrders", {})).toHaveLength(1);
    } finally { close(); }
  });
  it("问答仅共享给同目标授权设备，重试不重发，撤权中断原端模型，旧修订和其他入口不可见", async () => {
    const { store, bus, access, post, action, pair, runtime, inputs, faux, close } = await setup();
    const gate = new Gate();
    try {
      const dot = store.find("dots", { name: "项目助手" })[0]!;
      const phone = await pair(["create", "ask"]);
      const laptop = await pair(["ask", "control"]);
      const reader = await pair();
      const elsewhere = await pair(["ask"], access.info(origin).targets.find(t => t.label.startsWith("不在许可中"))!.id);
      const send = (action: object, cookie = phone.cookie, id = randomUUID()) => post("/act", { id, action }, cookie);
      expect(await (await send(action)).json()).toMatchObject({ state: "accepted" });
      const w = store.find("workOrders", {})[0]!;
      const thread = { id: w.id, revision: 1, target: action.target };
      const question = { op: "ask", ...thread, text: "请解释 SECRET" };
      for (const cookie of [reader.cookie, elsewhere.cookie]) {
        expect((await post("/thread", thread, cookie)).status).toBe(403);
        expect((await send(question, cookie)).status).toBe(403);
      }
      expect((await send({ ...question, audience: "bot:" + "a".repeat(64) })).status).toBe(400);
      expect((await send({ ...question, target: "other" })).status).toBe(403);
      expect((await post("/thread", thread, laptop.cookie, { "x-od-device": phone.id })).status).toBe(401);
      const managed = { workOrderId: w.id, revision: 1 };
      const sendDirect = (commandId: string, audience?: string) => bus.submit({
        commandId, issuedAt: new Date().toISOString(), actor: "user",
        body: { type: "dot.message.send", payload: { dotId: dot.id, managed: { ...managed, audience }, text: "本机私有内容" } },
      });
      expect((await sendDirect("web")).status).toBe("accepted");
      expect((await sendDirect("forged", "console:" + "1".repeat(64))).status).toBe("rejected");
      expect((await sendDirect("cmd:console:invalid")).status).toBe("rejected");
      expect((await sendDirect("cmd:bot:invalid", "console:" + "1".repeat(64))).status).toBe("rejected");
      faux.setResponses([fauxAssistantMessage("本地回复"), fauxAssistantMessage("解释 SECRET"),
        fauxAssistantMessage("继续回答"), gated(gate, fauxAssistantMessage("撤权后不能出现"))]);
      runtime.start();
      await runtime.drain();
      expect(inputs).toHaveLength(1);
      expect(inputs[0]).toContain("本机私有内容");
      inputs.length = 0;
      const id = randomUUID();
      await Promise.all([send(question, phone.cookie, id), send(question, phone.cookie, id)]);
      await runtime.drain();
      expect(inputs).toHaveLength(1);
      expect(inputs[0]).not.toMatch(/SECRET|本机私有内容|列出结果|config_change/);
      expect(await (await post("/receipt", { id }, phone.cookie)).json()).toMatchObject({ state: "accepted", order: w.id });
      const read = async () => (await post("/thread", thread, laptop.cookie)).json() as Promise<{
        messages: { question: string; text: string; user: boolean }[];
      }>;
      expect(await read()).toMatchObject({ messages: [{ user: true, text: "请解释 隐藏" }, { user: false, text: "解释 隐藏" }] });
      const first = (await read()).messages;
      expect(first[0]!.question).toMatch(/^[0-9a-f]{64}$/);
      expect(first[1]!.question).toBe(first[0]!.question);
      expect(JSON.stringify(await (await post("/snapshot", {}, reader.cookie)).json())).not.toContain("解释");
      expect(await (await send({ ...question, text: "追问" }, laptop.cookie)).json()).toMatchObject({ state: "accepted" });
      await runtime.drain();
      expect(inputs[1]).toContain("解释 隐藏");
      const followup = (await read()).messages;
      expect(followup[2]!.question).not.toBe(first[0]!.question);
      expect(followup[3]!.question).toBe(followup[2]!.question);
      await send({ ...question, text: "处理中撤销" });
      await gate.entered;
      expect((await read()).messages.at(-1)).toMatchObject({ user: true, phase: "正在生成回复" });
      access.revoke(phone.id);
      await runtime.drain();
      expect(gate.aborted).toBe(true);
      expect((await post("/thread", thread, phone.cookie)).status).toBe(401);
      expect(JSON.stringify(await read())).not.toContain("撤权后不能出现");
      expect(store.get("dots", dot.id)?.status).toBe("idle");
      await send({ op: "pause", id: w.id, revision: 1 }, laptop.cookie);
      expect((await post("/thread", thread, laptop.cookie)).status).toBe(403);
      expect(await (await post("/thread", { ...thread, revision: 2 }, laptop.cookie)).json()).toEqual({ messages: [] });
    } finally { gate.open(); await runtime.stop(); close(); }
  });
  it("C38 独立问答逐设备授权，脱敏、计费和重复回执不读取历史或执行命令", async () => {
    const { store, post, pair, projector, inputs, faux, close } = await setup(0.027);
    try {
      projector.upsert("dots", fx.dot({ role: "chief", projectIds: [], name: "规划助手" }));
      projector.upsert("dotSessions", fx.dotSession());
      const phone = await pair(["talk", "plan"]);
      const other = await pair(["ask", "plan"]);
      const desktop = await pair(["talk"]);
      const list = async (cookie: string) => (await (await post("/snapshot", {}, cookie)).json() as { chatDots: { ticket: string }[] }).chatDots;
      expect(await list(other.cookie)).toEqual([]);
      expect(await list(desktop.cookie)).toHaveLength(1);
      const dots = await list(phone.cookie);
      expect(dots).toHaveLength(2);
      expect(JSON.stringify(dots)).not.toContain("不在许可中");
      for (const { ticket } of dots) {
        const action = { op: "chat", ticket, prompt: "说明工作流程", detailed: true, confirmed: true };
        const id = randomUUID();
        const request = (cookie: string) => post("/act", { id, action }, cookie);
        expect((await request(other.cookie)).status).toBe(403);
        expect((await request(desktop.cookie)).status).toBe(403);
        faux.setResponses([fauxAssistantMessage("回答 SECRET")]);
        expect(await (await request(phone.cookie)).json()).toEqual({ state: "accepted", reply: "回答 隐藏" });
        expect(await (await request(phone.cookie)).json()).toEqual({ state: "accepted" });
        expect(await (await post("/receipt", { id }, phone.cookie)).json()).toEqual({ state: "accepted" });
      }
      expect(inputs).toHaveLength(2);
      expect(inputs.join("")).not.toMatch(/SECRET|不在许可中|config_change|回答 隐藏/);
      const turns = store.find("dotTurns", {});
      expect(turns).toHaveLength(2);
      for (const t of turns) expect(t).toMatchObject({ purpose: "private_chat", modelRequests: 1, costUsd: 0.027 });
      expect(store.find("workOrders", {})).toHaveLength(0);
    } finally { close(); }
  });
  it("总 Dot 提案不暴露职责目录、不自动下单，只允许获准原端核对一次调用的结果", async () => {
    const { store, access, post, action, pair, projector, inputs, faux, close } = await setup(0.027);
    try {
      projector.upsert("dots", fx.dot({ role: "chief", projectIds: [], name: "规划助手" }));
      projector.upsert("dotSessions", fx.dotSession());
      const phone = await pair(["plan"]);
      const other = await pair(["create", "ask"]);
      const id = randomUUID();
      const plan = { op: "plan", prompt: "整理需求", target: action.target };
      const request = (cookie: string) => post("/act", { id, action: plan }, cookie);
      expect((await request(other.cookie)).status).toBe(403);
      expect((await post("/act", { id: randomUUID(), action }, phone.cookie)).status).toBe(403);
      const priced = fauxAssistantMessage(JSON.stringify({ title: "计划", questions: ["如何核对？"], items: [
        { title: "项目", description: "建议 SECRET", candidate: 0, criteria: ["说明"], dependsOn: [] },
      ] }));
      faux.setResponses([priced]);
      const result = await (await request(phone.cookie)).json();
      expect(result).toEqual({ state: "accepted", draft: { target: plan.target, title: "计划", questions: ["如何核对？"], globalQuestions: ["如何核对？"],
        items: [{ title: "项目", description: "建议 隐藏", criteria: ["说明"], dependsOn: [] }] } });
      expect(await (await request(phone.cookie)).json()).toEqual(result);
      expect(await (await post("/receipt", { id }, phone.cookie)).json()).toEqual(result);
      expect(inputs).toHaveLength(1);
      expect(inputs[0]).not.toMatch(/项目助手|不在许可中/);
      expect(store.find("workOrders", {})).toHaveLength(0);
      expect(store.find("dotTurns", {})).toMatchObject([{ purpose: "goal_preview", modelRequests: 1, costUsd: 0.027 }]);
      access.revoke(phone.id);
      expect((await post("/receipt", { id }, phone.cookie)).status).toBe(401);
    } finally { close(); }
  });
  it("负责人暂停阻止旧草稿、跨负责人登记和付费提案，排队后再核对一次", async () => {
    const { store, access, bus, pair, action, projector, post, inputs, faux, close } = await setup();
    const gate = new Gate();
    try {
      projector.upsert("dots", fx.dot({ role: "chief", projectIds: [], name: "规划助手" }));
      projector.upsert("dotSessions", fx.dotSession());
      const a = store.find("dots", { name: "项目助手" })[0]!;
      const b = store.find("dots", { name: "不在许可中" })[0]!;
      const pause = (dot: typeof a) => projector.upsert("dots", { ...dot, status: "paused", pauseReason: "user" });
      const target = action.target;
      const other = access.info(origin).targets.find(t => t.label.startsWith(b.name) && t.label.includes("资料整理"))!.id;
      const device = await pair(["create", "plan"], [target, other]);
      const send = (action: object, id = randomUUID()) => post("/act", { id, action }, device.cookie);
      const plan = { op: "plan", target, prompt: "两项" };
      const item = { title: "第一项", description: "核对资料", criteria: ["依据"], dependsOn: [], candidate: null };
      const answer = () => fauxAssistantMessage(JSON.stringify({ title: "提案", questions: [],
        items: [item, { ...item, title: "第二项" }] }));
      faux.setResponses([answer(), gated(gate, answer())]);
      const proposal = randomUUID();
      expect(await (await send(plan, proposal)).json()).toMatchObject({ state: "accepted" });
      const assigned = { target: other, budget: 1 };
      const register = { op: "register", target, proposal, assignments: [assigned, assigned] };
      pause(a);
      for (const request of [action, plan, register]) expect((await send(request)).status).toBe(403);
      expect(await (await post("/receipt", { id: proposal }, device.cookie)).json()).toEqual({ state: "accepted" });
      expect(inputs).toHaveLength(1);
      projector.upsert("dots", a);
      // 提案已排队，发起模型请求前负责人暂停，不能产生一次 API 请求。
      const submitPreview = bus.submit.bind(bus);
      const preview = vi.spyOn(bus, "submit").mockImplementationOnce(async cmd => {
        const result = await submitPreview(cmd);
        pause(a);
        return result;
      });
      expect((await send(plan)).status).toBe(403);
      preview.mockRestore();
      expect(inputs).toHaveLength(1);
      projector.upsert("dots", a);
      pause(b);
      expect((await send(register)).status).toBe(403);
      projector.upsert("dots", b);
      const submit = bus.submitGuarded.bind(bus);
      for (const [request, owner] of [[action, a], [register, b]] as const) {
        const spy = vi.spyOn(bus, "submitGuarded").mockImplementationOnce((cmd, guard) => {
          expect(guard?.()).toBe(true);
          const pending = submit(cmd, guard);
          pause(owner);
          expect(guard?.()).toBe(false);
          return pending;
        });
        expect(await (await send(request)).json()).toMatchObject({ state: "rejected" });
        expect(spy).toHaveBeenCalledTimes(1);
        spy.mockRestore();
        projector.upsert("dots", owner);
      }
      // 已开始计费的轮次仍需结算，但目标已停用时不能返回或缓存提案。
      const pending = send(plan);
      await gate.entered;
      pause(a);
      gate.open();
      expect((await pending).status).toBe(403);
      expect(inputs).toHaveLength(2);
      expect(store.find("workOrders", {})).toHaveLength(0);
    } finally { gate.open(); close(); }
  });

  it("多项登记只消费原端提案一次，保留依赖，逐项核验目标与预算", async () => {
    const { store, pair, action, projector, post, faux, close } = await setup();
    try {
      projector.upsert("dots", fx.dot({ role: "chief", projectIds: [], name: "规划助手" }));
      projector.upsert("dotSessions", fx.dotSession());
      const phone = await pair(["plan", "create"]);
      const other = await pair(["plan", "create"]);
      const proposal = randomUUID();
      const target = action.target;
      const item = { title: "第一项", description: "核对资料", criteria: ["依据"], dependsOn: [], candidate: null };
      faux.setResponses([fauxAssistantMessage(JSON.stringify({ title: "提案", questions: [],
        items: [item, { ...item, title: "第二项", dependsOn: [0] }] }))]);
      const result = await post("/act", { id: proposal, action: { op: "plan", prompt: "两项", target } }, phone.cookie);
      expect(await result.json()).toMatchObject({ state: "accepted", draft: { title: "提案" } });
      const assignment = { target, budget: 1 };
      const register = { op: "register", proposal, target, assignments: [assignment, assignment] };
      const send = (action: object, cookie = phone.cookie) => post("/act", { id: randomUUID(), action }, cookie);
      expect((await send(register, other.cookie)).status).toBe(403);
      expect((await send({ ...register, items: [] })).status).toBe(400);
      for (const invalid of [{ target: "foreign", budget: 1 }, { target, budget: 3 }])
        expect((await send({ ...register, assignments: [assignment, invalid] })).status).toBe(403);
      expect(store.find("workOrders", {})).toHaveLength(0);
      const results = await Promise.all([send(register), send(register)]);
      expect(results.map(r => r.status).sort()).toEqual([200, 403]);
      const orders = store.find("workOrders", {});
      expect(orders).toHaveLength(2);
      expect(orders.find(w => w.title === "第二项")?.managed?.dependsOn).toEqual([orders.find(w => w.title === "第一项")!.id]);
      expect(store.find("agents", {})).toHaveLength(0);
      expect(await (await post("/receipt", { id: proposal }, phone.cookie)).json()).toEqual({ state: "accepted" });
    } finally { close(); }
  });

  it("真实 Agent 多题事件只到获准设备，回答只投递一次并接收执行器回执", async () => {
    const env = await setup();
    const { db, store, bus, access, post, pair, close } = env;
    try {
      const { device: owner, target, w, dispatch, run } = await localTask(env);
      const reader = await pair(["ask", "request"], target);
      const other = await pair(["inbox"], target);
      const agent = await dispatch();
      const effects = new SqliteEffectStore(db.raw);
      const complete = async (effectType: "agent.start" | "agent.respond", result: object) => {
        const rows = store.effects({ type: [effectType] });
        expect(rows).toHaveLength(1);
        const { effectId } = rows[0]!;
        expect(effects.claim(effectId, new Date().toISOString())).not.toBeNull();
        await run("executor", { type: "effect.result", payload: { effectId, effectType, outcome: "succeeded", result } });
        effects.finish(effectId, "succeeded", null, new Date().toISOString());
      };
      await complete("agent.start", { nativeThreadId: "thread", processId: "simulated", headCommit: "c0ffee" });
      const { generation, currentTurnId: turnId } = store.get("agents", agent.id)!;
      expect(turnId).toBeTruthy();
      const ingest = (seq: number, event: object) => run("adapter", { type: "agent.event.ingest", payload: {
        agentId: agent.id, generation, seq, at: new Date().toISOString(), event,
      } });
      await ingest(1, { type: "turn.updated", turnId, status: "running", nativeTurnId: "t1" });
      const request = { id: "req:codex:" + agent.id + ":" + generation + ":1", status: "pending", title: "核对",
        body: "选择范围和格式", hasFullText: true, isBlocking: true, kind: "agent_question", options: [], itemNativeId: null,
        nativeMethod: "item/tool/requestUserInput", nativeParams: { private: "内部参数",
          questions: [{ question: "范围" }, { question: "格式" }] } };
      await ingest(2, { type: "request.updated", turnId, request });
      await ingest(3, { type: "request.updated", turnId, request: { ...request, id: "rq-sensitive", body: "SECRET" } });
      await run("user", { type: "dot.ask_user", payload: { dotId: w.dotId, question: "普通会话内容" } });
      for (const [i, details] of [{ isSecret: true }, { id: "mcp_tool_call_approval" }, { id: "mcp_tool_call_approval_1" }].entries()) {
        await ingest(4 + i, { type: "request.updated", turnId, request: { ...request, id: "private-" + i,
          nativeParams: { questions: [{ question: "范围" }, { question: "格式", ...details }] } } });
      }
      const snapshot = async (cookie: string) => (await post("/snapshot", {}, cookie)).json() as Promise<{ inbox: { ticket: string }[] }>;
      expect((await snapshot(reader.cookie)).inbox).toEqual([]);
      const { inbox } = await snapshot(owner.cookie);
      expect(inbox).toMatchObject([{ request: request.id, summary: request.body }]);
      expect(JSON.stringify(inbox)).not.toMatch(/内部参数|普通会话内容|SECRET/);
      const answer = { op: "respond", request: request.id, id: w.id, revision: 1, text: "q0: 离线\nq1: 简报", choice: "answer", ticket: inbox[0]!.ticket };
      const send = (action: object, cookie = owner.cookie) => post("/act", { id: randomUUID(), action }, cookie);
      expect((await send(answer, other.cookie)).status).toBe(403);
      expect((await send({ ...answer, choice: "approve", text: undefined })).status).toBe(403);
      for (const text of ["SECRET", "q0: 离线\nq1: 123456", "q0: 离线\nq1、123456", "q0: 离线\nQ1）123456"])
        expect((await send({ ...answer, text })).status).toBe(403);
      const time = vi.spyOn(Date, "now").mockReturnValue(Date.now() + 181_000);
      try { expect((await send(answer)).status).toBe(403); } finally { time.mockRestore(); }
      access.invalidateContent();
      expect((await send(answer)).status).toBe(403);
      const current = { ...answer, ticket: (await snapshot(owner.cookie)).inbox[0]!.ticket };
      const command = randomUUID();
      const submit = () => post("/act", { id: command, action: current }, owner.cookie);
      expect(await (await submit()).json()).toMatchObject({ state: "accepted" });
      expect(await (await submit()).json()).toMatchObject({ state: "accepted" });
      expect((await send(current)).status).toBe(403);
      const duplicate = await bus.submit({ actor: "user", commandId: "cmd:bot:other:" + randomUUID(), issuedAt: new Date().toISOString(),
        body: { type: "request.respond", payload: { requestId: request.id, by: "user", optionId: null, text: "第二次" } } });
      expect(duplicate.status).toBe("rejected");
      expect(store.effects({ type: ["agent.respond"] })).toMatchObject([{ body: { payload: { requestId: request.id,
        response: { kind: "answer", answers: { q0: "离线", q1: "简报" } } } } }]);
      await complete("agent.respond", {});
      expect(store.get("requests", request.id)?.status).toBe("resolved");
      expect((await snapshot(owner.cookie)).inbox).toEqual([]);
    } finally { close(); }
  });

  it("只允许核对受管本机断网只读派活，设备授权一直检查到出队", async () => {
    const env = await setup();
    const { store, access, projector, post, close } = env;
    try {
      const { device, w, dot, dispatch } = await localTask(env);
      const agent = await dispatch(true);
      expect(agent.status).toBe("queued");
      const request = agent.spawnApprovalRequestId!;
      expect(store.get("requests", request)).toMatchObject({ kind: "spawn_approval", status: "pending" });
      expect(store.effects({ type: ["agent.start"] })).toHaveLength(0);
      const send = (action: object) => post("/act", { id: randomUUID(), action }, device.cookie);
      const read = async () => (await post("/snapshot", {}, device.cookie)).json() as Promise<{ inbox: { ticket: string }[] }>;
      for (const patch of [{ network: true }, { preset: "workspace_write" as const }, { brief: "目标被替换" }]) {
        projector.upsert("agents", { ...agent, ...patch });
        expect((await read()).inbox).toEqual([]);
      }
      projector.upsert("agents", agent);
      const view = await read();
      expect(view.inbox).toHaveLength(1);
      expect(JSON.stringify(view)).not.toContain("/repo/demo");
      const approve = { op: "respond", request, id: w.id, revision: 1, choice: "approve", ticket: view.inbox[0]!.ticket };
      expect(await (await send(approve)).json()).toMatchObject({ state: "accepted" });
      expect(store.get("requests", request)).toMatchObject({ status: "resolved", response: { decision: "approve" } });
      expect(store.effects({ type: ["agent.start"] })).toHaveLength(1);
      const permit = store.get("workOrders", w.id)!.managed!.originPermits![0]!;
      expect(access.permitCurrent(permit, dot.id)).toBe(true);
      expect((await send(approve)).status).toBe(403);
      access.revoke(device.id);
      expect(access.permitCurrent(permit, dot.id)).toBe(false);
    } finally { close(); }
  });

  it("只改描述沿用验收规则和步骤，旧版本、无修订或步骤权限均拒绝", async () => {
    const env = await setup();
    const { store, post, pair, close, projector } = env;
    try {
      const { w, target } = await localTask(env, true);
      const phone = await pair(["control", "revise", "steps"], target);
      const send = (cookie: string, action: object) => post("/act", { id: randomUUID(), action: { id: w.id, ...action } }, cookie);
      const amend = { op: "amend", revision: 2, description: "只改本次核对范围" };
      expect((await send(phone.cookie, { ...amend, revision: 1 })).status).toBe(403);
      expect(await (await send(phone.cookie, { op: "pause", revision: 1 })).json()).toMatchObject({ state: "accepted" });
      const paused = store.get("workOrders", w.id)!;
      const rules = paused.managed!.criteria.map(item => ({ ...item, rule: { applicableWhen: "涉及测试" } }));
      projector.upsert("workOrders", { ...paused, managed: { ...paused.managed!, criteria: rules } });
      for (const permission of ["revise", "steps"] as const) {
        const limited = await pair([permission], target);
        expect((await send(limited.cookie, amend)).status).toBe(403);
      }
      expect((await send(phone.cookie, { ...amend, criteria: ["绕过"] })).status).toBe(400);
      expect(await (await send(phone.cookie, amend)).json()).toMatchObject({ state: "accepted" });
      expect((await send(phone.cookie, amend)).status).toBe(403);
      const after = store.get("workOrders", w.id)!;
      expect(after).toMatchObject({ description: amend.description, managed: { paused: true, revision: 3 },
        plan: [{ id: "s1" }, { id: "s2", dependsOn: ["s1"] }] });
      expect(after.managed!.criteria.map(c => c.rule)).toEqual(rules.map(c => c.rule));
    } finally { close(); }
  });

  it("多步骤任务不提供通用派发申请，修订不能清空步骤", async () => {
    const env = await setup();
    const { store, post, access, close } = env;
    try {
      const { device, w } = await localTask(env, true);
      expect(await (await post("/snapshot", {}, device.cookie)).json()).toMatchObject({ orders: [{ onController: true }] });
      const send = (action: object) => post("/act", { id: randomUUID(), action: { id: w.id, ...action } }, device.cookie);
      expect((await send({ op: "request", revision: 1, runtime: "rt:codex" })).status).toBe(403);
      expect(access.info(origin).approvals).toHaveLength(0);
      expect(await (await send({ op: "pause", revision: 1 })).json()).toMatchObject({ state: "accepted" });
      expect((await send({ op: "revise", revision: 2, description: "改要求", criteria: ["新条件"] })).status).toBe(403);
      expect(store.get("workOrders", w.id)?.plan).toHaveLength(2);
    } finally { close(); }
  });

  it("已核验依据按版本脱敏展示，设备无权自行写入验收结论", async () => {
    const { store, bus, post, action, pair, close } = await setup();
    try {
      const phone = await pair(["create", "ask", "accept", "revise", "control", "request"]);
      await post("/act", { id: randomUUID(), action }, phone.cookie);
      const w = store.find("workOrders", {})[0]!;
      const review = { workOrderId: w.id, revision: 1, criterionId: "r1-c1", status: "passed" as const, evidence: "已核对 SECRET" };
      expect((await post("/act", { id: randomUUID(), action: { op: "review", ...review } }, phone.cookie)).status).toBe(400);
      expect((await bus.submit({ actor: "user", commandId: randomUUID(), issuedAt: new Date().toISOString(),
        body: { type: "work_order.review", payload: review } })).status).toBe("accepted");
      const reader = await pair();
      const latest = await (await post("/snapshot", {}, reader.cookie)).json();
      expect(latest).toMatchObject({ orders: [{ revision: 1, source: "手机 · " + phone.id.slice(0, 8),
        criteria: [{ id: "r1-c1", evidence: "已核对 隐藏", source: "owner", status: "passed" }] }] });
      expect(JSON.stringify(latest)).not.toMatch(/SECRET|列出结果/);
    } finally { close(); }
  });
  it("拒绝公网、回环、通配、链路本地与非地址，移动端脚本可解析", () => {
    for (const ip of ["192.168.1.1", "172.31.1.2", "10.2.0.3", "100.64.0.1"]) expect(privateIp(ip)).toBe(true);
    for (const ip of ["0.0.0.0", "127.0.0.1", "169.254.1.1", "172.32.0.1", "100.128.0.1", "8.8.8.8", "localhost"]) expect(privateIp(ip)).toBe(false);
    expect(() => new Script(JS)).not.toThrow();
  });
  it("只读、未获准的目标和跨站请求不能调用控制或管理接口", async () => {
    const { access, post, action, pair, close } = await setup();
    try {
      const { cookie, id } = await pair();
      const snapshot = await post("/snapshot", {}, cookie);
      expect(snapshot.status).toBe(200);
      expect(snapshot.headers.get("cache-control")).toBe("no-store");
      expect(JSON.stringify(await snapshot.json())).not.toContain("不在许可中");
      for (const headers of [{ origin: "https://other.test" }, { "x-od-console": "" }, { host: "localhost" }, { authorization: "Bearer fake" }])
        expect((await post("/snapshot", {}, cookie, headers)).status).toBe(403);
      for (const path of ["/api/v1/private-bots/qq", "/api/v1/vault", "/mcp", "/pair", "/api/v1/events", "/api/v1/private-console"])
        expect((await post(path, {}, cookie)).status).toBe(404);
      expect((await post("/act", { id: randomUUID(), action }, cookie)).status).toBe(403);
      expect((await post("/act", { id: randomUUID(), action: { ...action, allowHostAgents: true } }, cookie)).status).toBe(400);
      access.revoke(id);
      expect((await post("/snapshot", {}, cookie)).status).toBe(401);
    } finally { close(); }
  });
  it("取消不能越过设备的可见名单，也不能连带停止其他任务", async () => {
    const { store, bus, post, pair, close } = await setup();
    try {
      const { cookie } = await pair(["control"]);
      const visible = store.find("dots", { name: "项目助手" })[0]!.id;
      const hidden = store.find("dots", { name: "不在许可中" })[0]!.id;
      const item = { title: "可见", dotId: visible, description: "整理", scope: { kind: "materials" as const }, criteria: ["来源"] };
      for (const sibling of [{ ...item, title: "其他项目", dotId: hidden }, { ...item, title: "下游", dependsOn: [0] }]) {
        const result = await bus.submit({ commandId: randomUUID(), actor: "user", issuedAt: new Date().toISOString(),
          body: { type: "goal.create", payload: { title: "设备取消", items: [item, sibling] } } });
        if (result.status !== "accepted") throw new Error("目标未创建");
        const { workOrderIds } = result.result as { workOrderIds: string[] };
        const response = await post("/act", { id: randomUUID(),
          action: { op: "cancel", id: workOrderIds[0], revision: 1 } }, cookie);
        expect(response.status).toBe(403);
        expect(await response.text()).not.toContain(sibling.title);
        expect(workOrderIds.map(id => store.get("workOrders", id)?.status)).toEqual(["working", "working"]);
      }
    } finally { close(); }
  });
  it("并发重试只建一单，跨端操作拒绝过期版本，撤销后其他设备独立", async () => {
    const { access, store, post, action, pair, close } = await setup();
    try {
      const d = await pair(["create", "control", "accept"]);
      const other = await pair(["control"]);
      const id = randomUUID();
      const submit = (body: object, token = d.cookie) => post("/act", body, token);
      for (const target of ["other", access.info(origin).targets.find(t => t.id !== action.target)!.id])
        expect((await submit({ id: randomUUID(), action: { ...action, target } })).status).toBe(403);
      expect((await submit({ id: randomUUID(), action: { ...action, budget: 5 } })).status).toBe(403);
      await Promise.all([submit({ id, action }), submit({ id, action })]);
      const orders = store.find("workOrders", {});
      expect(orders).toHaveLength(1);
      const work = orders[0]!.id;
      expect(await (await post("/receipt", { id }, d.cookie)).json()).toEqual({ state: "accepted", order: work });
      expect(await (await post("/receipt", { id }, other.cookie)).json()).toEqual({ state: "unknown" });
      expect((await submit({ id, action: { ...action, title: "changed" } })).status).toBe(403);
      const pause = { op: "pause", id: work, revision: 1 };
      const accept = { op: "accept", id: work, target: action.target, revision: 1 };
      expect((await submit({ id: randomUUID(), action: accept }, other.cookie)).status).toBe(403);
      expect((await submit({ id: randomUUID(), action: { ...accept, target: "other" } })).status).toBe(403);
      expect(await (await submit({ id: randomUUID(), action: accept })).json()).toMatchObject({ state: "accepted" });
      expect(store.get("workOrders", work)?.managed?.accepted?.via).toBe("confirm");
      expect(store.get("workOrders", work)?.managed?.agentId).toBeFalsy();
      expect(await (await submit({ id: randomUUID(), action: pause })).json()).toMatchObject({ state: "accepted" });
      expect((await submit({ id: randomUUID(), action: { ...pause, op: "cancel" } }, other.cookie)).status).toBe(403);
      expect(await (await submit({ id: randomUUID(), action: { ...pause, op: "cancel", revision: 2 } }, other.cookie)).json())
        .toMatchObject({ state: "accepted" });
      expect(store.get("workOrders", work)?.status).toBe("canceled");
      access.revoke(d.id);
      expect((await post("/snapshot", {}, d.cookie)).status).toBe(401);
      expect((await post("/snapshot", {}, other.cookie)).status).toBe(200);
      expect(access.recent().some(a => a.operation === "pause" && a.revision === 1)).toBe(true);
      access.close();
      expect((await post("/snapshot", {}, other.cookie)).status).toBe(401);
    } finally { close(); }
  });
  it("用仓内测试证书在回环地址验证 HTTPS 隔离页面、认证和拒绝管理路由", async () => {
    const { access, pair, close } = await setup();
    const restricted = restrictedApp("https://fetch.test:9443", access);
    // 测试只在回环随机端口启动同一受限路由。真实私网网卡/IP 筛选由独立用例检查。
    const server = createServer({ cert: TEST_CERT, key: TEST_KEY }, getRequestListener(restricted.fetch));
    try {
      await new Promise<void>((resolve, reject) => {
        server.once("error", reject);
        server.listen(0, "127.0.0.1", () => resolve());
      });
      const port = (server.address() as AddressInfo).port;
      const call = (path: string, cookie = "", host = "fetch.test:9443") => new Promise<{ status?: number; body: string }>((resolve, reject) => {
        const req = request({ host: "127.0.0.1", port, servername: "fetch.test", ca: TEST_CERT, agent: false,
          path, method: path === "/" ? "GET" : "POST",
          headers: { Host: host, Origin: "https://fetch.test:9443", cookie, "x-od-console": "1", "content-type": "application/json" },
        }, res => {
          let body = "";
          res.setEncoding("utf8");
          res.on("data", chunk => { body += chunk; });
          res.on("end", () => resolve({ status: res.statusCode, body }));
        });
        req.on("error", reject);
        req.end();
      });
      expect((await call("/")).body).toContain("配对此设备");
      expect((await call("/snapshot")).status).toBe(401);
      const d = await pair();
      expect((await call("/snapshot", d.cookie)).status).toBe(200);
      expect((await call("/snapshot", d.cookie, "other.test:9443")).status).toBe(403);
      expect((await call("/api/v1/vault", d.cookie)).status).toBe(404);
      access.revoke(d.id);
      expect((await call("/snapshot", d.cookie)).status).toBe(401);
    } finally {
      server.closeAllConnections();
      await new Promise<void>(resolve => server.close(() => resolve()));
      close();
    }
  });
  it("短效邀请和设备过期后均需重新配对", async () => {
    const { access, post, pair, close } = await setup();
    const now = Date.now();
    const time = vi.spyOn(Date, "now").mockReturnValue(now);
    try {
      const token = access.issue();
      time.mockReturnValue(now + 181000);
      expect((await post("/join", { token, label: "手机" })).status).toBe(403);
      const d = await pair();
      time.mockReturnValue(now + 4000000);
      expect((await post("/snapshot", {}, d.cookie)).status).toBe(401);
    } finally { time.mockRestore(); close(); }
  });
  it("只读申请须由主控独立核验，验证后只能派发一次，撤销作废旧验证", async () => {
    const { access, store, bus, post, pair, action, close, projector } = await setup();
    try {
      const target = access.info(origin).targets.find(t => t.label.startsWith("项目助手") && t.label.includes("电脑只读"))!.id;
      const d = await pair(["create", "request"], target);
      const dotIdForBudget = store.find("dots", { name: "项目助手" })[0]!.id;
      const created = await bus.submit({ actor: "user", issuedAt: new Date().toISOString(), commandId: randomUUID(),
        body: { type: "goal.create", payload: { title: "共享限额", budgetUsd: 2, items: [{
          title: "用量核查", description: "核对用量", criteria: ["有依据"], dotId: dotIdForBudget,
          scope: { kind: "host", machineId: null }, budgetUsd: 1,
        }] } } });
      expect(created.status).toBe("accepted");
      const limited = store.find("workOrders", { title: "用量核查" })[0]!;
      const requestBudget = (reserveUsd?: number) => post("/act", { id: randomUUID(),
        action: { op: "request", id: limited.id, revision: 1, runtime: "rt:codex", reserveUsd } }, d.cookie);
      expect((await requestBudget()).status).toBe(403);
      expect((await requestBudget(1.5)).status).toBe(403);
      expect(await (await requestBudget(0.5)).json()).toMatchObject({ state: "pending" });
      const budgetCard = access.info(origin).approvals[0]!;
      expect(budgetCard.summary).toContain("预留 USD 0.5");
      await expect(access.verify(budgetCard.id, "wrong", () => true)).rejects.toThrow();
      const send = async (action: unknown) => (await post("/act", { id: randomUUID(), action }, d.cookie)).json() as Promise<{ order: string; state: string }>;
      const first = await send({ ...action, target });
      const req = { op: "request", id: first.order, revision: 1, runtime: "rt:codex" };
      const changeDefault = (defaultModel: string) => bus.submit({ actor: "user", commandId: randomUUID(),
        issuedAt: new Date().toISOString(), body: { type: "settings.update", payload: { patch: { codex: { defaultModel } } } } });
      const codex = builtinRuntime("rt:codex", new Date().toISOString())!;
      projector.upsert("agentRuntimes", { ...codex, status: { ...codex.status, state: "ready" } });
      await changeDefault("reader-1");
      expect(await send(req)).toMatchObject({ state: "pending" });
      const stale = access.info(origin).approvals[0]!;
      expect(stale.summary).toContain("模型 · reader-1");
      await changeDefault("reader-2");
      await expect(access.verify(stale.id, "test", () => true)).rejects.toThrow();
      expect(store.find("agents", { workOrderId: first.order })).toEqual([]);
      expect(await send(req)).toMatchObject({ state: "pending" });
      const approval = () => access.info(origin).approvals[0]!.id;
      const id = approval();
      await expect(access.verify(id, "wrong", () => true)).rejects.toThrow();
      await expect(access.verify(id, "test", () => true)).rejects.toThrow();
      await send(req);
      const pass = approval();
      const dotId = store.get("workOrders", first.order)!.dotId;
      let issued = "";
      const guard = vi.spyOn(bus, "submitGuarded").mockImplementationOnce(async (cmd, valid) => {
        expect(valid?.()).toBe(true);
        issued = cmd.commandId;
        expect(cmd.body).toMatchObject({ type: "work_order.dispatch", payload: { workOrderId: first.order, preset: "read_only" } });
        return { status: "accepted", sequence: 1, commandId: cmd.commandId, duplicate: false, result: null };
      });
      await expect(access.verify(pass, "test", () => true)).resolves.toMatchObject({ state: "accepted" });
      await expect(access.verify(pass, "test", () => true)).rejects.toThrow();
      expect(guard).toHaveBeenCalledTimes(1);
      guard.mockRestore();
      expect(access.permitCurrent(issued, dotId)).toBe(true);
      expect(access.permitCurrent(issued, "another")).toBe(false);
      await send(req);
      const revoked = approval();
      access.revoke(d.id);
      expect(access.permitCurrent(issued, dotId)).toBe(false);
      await expect(access.verify(revoked, "test", () => true)).rejects.toThrow();
    } finally { close(); }
  });
  it("授权在提交事务出队时撤销，不创建任务", async () => {
    const { access, store, action, pair, close } = await setup();
    try {
      const d = await pair(["create"]);
      const device = access.authenticate(d.cookie.split("=")[1]!);
      const run = access.submit(device, randomUUID(), { ...action, op: "create" });
      access.revoke(d.id);
      await expect(run).rejects.toThrow();
      expect(store.find("workOrders", {})).toHaveLength(0);
    } finally { close(); }
  });
});

it("C38 页面等待慢问答和规划覆盖服务端 60 秒窗口，普通查询仍在 15 秒结束", async () => {
  const api = JS.slice(JS.indexOf("async function api("), JS.indexOf("function guard("));
  const send = new Script(api + "\napi").runInNewContext({
    deviceId: "offline", AbortSignal: { timeout: (ms: number) => ({ ms }) },
    fetch: async (_path: string, opts: { signal: { ms: number } }) => {
      if (opts.signal.ms <= 60_000) throw new Error("timeout");
      return { ok: true, json: async () => ({ reply: "慢回答" }) };
    },
  }) as (path: string, body: object) => Promise<unknown>;
  for (const op of ["chat", "plan"]) await expect(send("/act", { action: { op } })).resolves.toEqual({ reply: "慢回答" });
  await expect(send("/snapshot", {})).rejects.toThrow("timeout");
});


it("C44 工作区写入待办拒绝缺权设备，独立验证之前不启动也不附带自动返工", async () => {
  const env = await setup();
  try {
    const { w, dot, run } = await localTask(env);
    env.projector.upsert("dots", { ...dot, permissionCeiling: "workspace_write" });
    const target = env.access.info(origin).targets.find(t => t.label.includes("ws_1"))!.id;
    const limited = await env.pair(["inbox", "request"], target);
    const trusted = await env.pair(["inbox", "request", "write"], target);
    await run("user", { type: "work_order.dispatch", payload: { workOrderId: w.id, revision: 1,
      runtimeId: "rt:codex", preset: "workspace_write", requireApproval: true } });
    const cards = async (cookie: string) => ((await (await env.post("/snapshot", {}, cookie)).json()) as {
      inbox: { ticket: string; request: string; needsVerification: boolean }[] }).inbox;
    expect(await cards(limited.cookie)).toEqual([]);
    const card = (await cards(trusted.cookie))[0]!;
    expect(card.needsVerification).toBe(true);
    const request = env.store.find("requests", { kind: "spawn_approval", status: "pending" })[0]!;
    expect(request.title).toContain("工作区写入");
    const action = { op: "respond", request: request.id, id: w.id, revision: 1, choice: "approve", ticket: card.ticket };
    const send = (cookie: string) => env.post("/act", { id: randomUUID(), action }, cookie);
    expect((await send(limited.cookie)).status).toBe(403);
    expect(await (await send(trusted.cookie)).json()).toMatchObject({ state: "pending" });
    expect(env.store.effects({ type: ["agent.start"] })).toHaveLength(0);
    const approval = env.access.info(origin).approvals[0]!;
    expect(approval.summary).toContain("允许工作区写入");
    await env.access.verify(approval.id, "test", () => true);
    expect(env.store.effects({ type: ["agent.start"] })).toHaveLength(1);
    expect(env.store.get("workOrders", w.id)?.managed?.repair).toBeFalsy();
  } finally { env.close(); }
});

for (const platform of ["qq", "telegram"] as const) {
  it("C49 " + platform + " 断线取回临时回答、旧回执防重，跨端接收仅一次，清除来源同步失效", async () => {
    const env = await setup(0.05);
    const { pair, post, store, faux, inputs } = env;
    try {
      const owner = store.find("dots", {}).find(d => d.name === "项目助手")!;
      const bot = privateChat(env, platform, owner.id);
      const { cookie } = await pair(["talk"]);
      const other = await pair(["talk"]);
      const ticketFor = async (auth: string) => (await (await post("/snapshot", {}, auth)).json() as {
        chatDots: { ticket: string }[] }).chatDots[0]!.ticket;
      const ticket = await ticketFor(cookie), secondTicket = await ticketFor(other.cookie);
      const window = (action: object) => post("/dialogue", { ticket, ...action }, cookie);
      const id = randomUUID(), action = { op: "chat", ticket, prompt: "想一个简短标题", detailed: false, context: "new", confirmed: true };
      faux.setResponses([fauxAssistantMessage("第一条问答记录")]);
      // Simulate a lost HTTP response after the request was accepted.
      expect((await post("/act", { id, action }, cookie)).status).toBe(200);
      expect(await (await post("/act", { id, action }, cookie)).json()).toEqual({ state: "accepted" });
      expect(await (await post("/receipt", { id }, cookie)).json()).toEqual({ state: "accepted" });
      expect(await (await post("/dialogue", { ticket: secondTicket, action: "read" }, other.cookie)).json()).toEqual({ window: null });
      expect((await post("/dialogue", { ticket, action: "read" }, other.cookie)).status).toBe(403);
      const state = await (await window({ action: "read" })).json() as { window: { version: string; latest: { answer: string } } };
      expect(state.window.latest.answer).toBe("第一条问答记录");
      const { version } = state.window;
      await bot.send("/chat last");
      expect(JSON.stringify(bot.cards)).not.toContain("第一条问答记录");
      const { code } = await (await window({ action: "share", version, confirmed: true })).json() as { code: string };
      expect(code).toMatch(/^odchat-/);
      await bot.send("/plan 转发 " + code);
      expect(bot.cards.at(-1)?.title).toContain("交接码只能");
      expect((await post("/act", { id: randomUUID(), action: { ...action, prompt: code } }, cookie)).status).toBe(403);
      await bot.send("/chat take " + code);
      await bot.click("确认接收副本");
      await bot.send("/chat last");
      expect(bot.cards.at(-1)?.lines).toContain("第一条问答记录");
      expect((await post("/dialogue", { ticket: secondTicket, action: "take", code, confirmed: true }, other.cookie)).status).toBe(409);
      expect(inputs).toHaveLength(1);
      faux.setResponses([fauxAssistantMessage("第二条问答记录")]);
      await bot.send("/chat > 改短一点");
      await bot.click("确认临时问答");
      await vi.waitFor(() => expect(bot.cards.at(-1)?.lines).toContain("第二条问答记录"));
      expect(inputs[1]).toContain("第一条问答记录");
      expect(inputs[1]).not.toContain(code);
      const turns = store.find("dotTurns", {}).filter(t => t.purpose === "private_chat");
      expect(turns).toHaveLength(2);
      expect(JSON.stringify(turns)).not.toMatch(/问答记录|一个简短标题/);
      expect((await window({ action: "clear", version, confirmed: true })).status).toBe(200);
      await bot.send("/chat last");
      expect(bot.cards.at(-1)?.title).toContain("不可用");
      expect(await (await window({ action: "read" })).json()).toEqual({ window: null });
      expect(inputs).toHaveLength(2);
    } finally { env.close(); }
  });
}

async function remoteGroup(env: Env) {
  const { dot, target } = await localTask(env);
  const other = env.store.find("dots", { name: "不在许可中" })[0]!;
  const secondTarget = env.access.info(origin).targets.find(t => t.label.startsWith(other.name) && t.label.includes("资料整理"))!.id;
  const terminalTarget = env.access.info(origin).targets.find(t => t.label.startsWith(dot.name) && t.label.includes("资料整理"))!.id;
  await runCommand(env, "user", { type: "goal.create", payload: { title: "跨端整目标", items: [
    { dotId: dot.id, title: "原执行", description: "仅本机只读核对", criteria: ["有依据"], budgetUsd: 1,
      scope: { kind: "project", projectId: "prj_1", workspaceId: "ws_1" } },
    { dotId: other.id, title: "依赖交付", description: "等待原执行", criteria: ["保留前置"], budgetUsd: 1,
      dependsOn: [0], scope: { kind: "materials" } },
    { dotId: dot.id, title: "已经交付", description: "单独人工核对", criteria: ["本人确认"], budgetUsd: 1,
      scope: { kind: "materials" } },
  ] } });
  const first = env.store.find("workOrders", { title: "原执行" })[0]!;
  const orders = first.managed!.members!.map(id => env.store.get("workOrders", id)!);
  const terminal = orders[2]!;
  await runCommand(env, "user", { type: "work_order.review", payload: { workOrderId: terminal.id, revision: 1,
    criterionId: terminal.managed!.criteria[0]!.id, status: "passed", evidence: "本人核对结果" } });
  return { first, orders, dot, other, target, targets: [target, secondTarget, terminalTarget] };
}

type RemoteImpactTest = { ticket: string; revisions: { workOrderId: string; revision: number }[]; actions: string[] };

it.each(["console", "telegram", "qq"] as const)("P13-01 %s 完整版本确认后整目标恢复和取消，重放不重复变更", async platform => {
  const env = await setup();
  try {
    const { first, orders, dot, other, target, targets } = await remoteGroup(env);
    const browser = await env.pair(["control"], targets);
    const chat = platform === "console" ? null : privateChat(env, platform, dot.id);
    if (chat) chat.bot.binding.allow.push(other.id);
    for (const [i, action] of (["pause", "resume", "cancel"] as const).entries()) {
      const revision = i + 1;
      if (chat) {
        await chat.send("/goal " + first.id + " " + action);
        const label = { pause: "确认暂停整个目标", resume: "确认恢复整个目标", cancel: "确认取消整个目标" }[action]!;
        await chat.click(label);
      } else {
        const address = { id: first.id, revision, target };
        const response = await env.post("/impact", address, browser.cookie);
        expect(response.status).toBe(200);
        const impact = await response.json() as RemoteImpactTest;
        const command = { id: randomUUID(), action: { op: "goalControl", ...address, action,
          ticket: impact.ticket, revisions: impact.revisions, confirmed: true } };
        expect(await (await env.post("/act", command, browser.cookie)).json()).toMatchObject({ state: "accepted" });
        expect(await (await env.post("/act", command, browser.cookie)).json()).toMatchObject({ state: "accepted" });
      }
      expect(env.store.get("workOrders", orders[2]!.id)).toMatchObject({ status: "completed", managed: { revision: 1 } });
      for (const order of orders.slice(0, 2)) {
        const current = env.store.get("workOrders", order.id)!;
        if (action === "cancel") expect(current.status).toBe("canceled");
        else expect(current.managed).toMatchObject({ revision: revision + 1, paused: action === "pause" });
      }
    }
    expect(env.store.find("agents", {})).toHaveLength(0);
  } finally { env.close(); }
});

it("C42 QQ 整目标暂停由浏览器核对在途，终态保留、旧版本与只读设备均不能控制", async () => {
  const env = await setup();
  try {
    const { first, orders, dot, other, target, targets } = await remoteGroup(env);
    const phone = await env.pair(["control"], targets);
    const reader = await env.pair([], targets);
    const address = { id: first.id, revision: 1, target };
    const beforeResponse = await env.post("/impact", address, phone.cookie);
    expect(beforeResponse.status).toBe(200);
    const before = await beforeResponse.json() as RemoteImpactTest;
    await runCommand(env, "user", { type: "work_order.dispatch", payload: { workOrderId: first.id, revision: 1,
      runtimeId: "rt:codex", preset: "read_only" } });
    const started = await startOnce(env);
    const qq = privateChat(env, "qq", dot.id);
    qq.bot.binding.allow.push(other.id);
    await qq.send(first.id + " 暂停整个目标");
    const confirm = qq.cards.at(-1)!.buttons.find(b => b.label.includes("确认暂停整个目标"))!;
    expect(confirm).toBeDefined();
    const paused = qq.send("/do " + confirm.ref);
    await paused;
    for (const order of orders.slice(0, 2)) expect(env.store.get("workOrders", order.id)!.managed).toMatchObject({ paused: true, revision: 2 });
    expect(env.store.get("workOrders", orders[2]!.id)).toMatchObject({ status: "completed", managed: { revision: 1 } });
    expect(env.store.get("agents", started.agentId)!.status).toBe("stopping");
    const response = await env.post("/impact", { ...address, revision: 2 }, phone.cookie);
    expect(response.status).toBe(200);
    const impact = await response.json() as RemoteImpactTest;
    expect(impact).toMatchObject({ readonly: true, members: [{ inFlight: true, stopping: true }, { paused: true }, { status: "completed" }] });
    expect(JSON.stringify(impact)).not.toMatch(/nativeThreadId|验收要求|\/repo\/demo/);
    expect((await env.post("/impact", address, phone.cookie)).status).toBe(403);
    const stale = { op: "goalControl", ...address, ticket: before.ticket, revisions: before.revisions, action: "pause", confirmed: true };
    expect((await env.post("/act", { id: randomUUID(), action: stale }, phone.cookie)).status).toBe(403);
    await qq.send("/do " + confirm.ref);
    expect(env.store.get("workOrders", first.id)!.managed!.revision).toBe(2);
    const readonly = await (await env.post("/impact", { ...address, revision: 2 }, reader.cookie)).json() as { actions: string[] };
    expect(readonly.actions).toEqual([]);
    expect((await env.post("/act", { id: randomUUID(), action: { ...stale, revision: 2, ticket: impact.ticket,
      revisions: impact.revisions, action: "cancel" } }, reader.cookie)).status).toBe(403);
  } finally { env.close(); }
});

it("C43 Telegram 恢复整目标前部分撤权，旧确认与事务出队都拒绝且不局部恢复", async () => {
  const env = await setup();
  try {
    const { first, orders, dot, other, target, targets } = await remoteGroup(env);
    const tg = privateChat(env, "telegram", dot.id);
    tg.bot.binding.allow.push(other.id);
    await tg.send("/goal " + first.id + " pause");
    await tg.click("确认暂停整个目标");
    await tg.send("/goal " + first.id + " resume");
    const resume = tg.cards.at(-1)!.buttons.find(b => b.label.includes("确认恢复整个目标"))!;
    expect(resume).toBeDefined();
    tg.bot.binding.allow = [dot.id];
    await tg.send("/do " + resume.ref);
    expect(tg.cards.at(-1)!.title).toContain("失效");
    expect(orders.slice(0, 2).map(o => env.store.get("workOrders", o.id)!.managed!.paused)).toEqual([true, true]);
    await tg.send("/goal " + first.id);
    expect(tg.cards.at(-1)!.title).toContain("授权不完整");
    expect(JSON.stringify(tg.cards.at(-1))).not.toContain("依赖交付");

    const browser = await env.pair(["control"], targets);
    const partial = await env.pair(["control"], target);
    const address = { id: first.id, revision: 2, target };
    expect((await env.post("/impact", address, partial.cookie)).status).toBe(403);
    const response = await env.post("/impact", address, browser.cookie);
    expect(response.status).toBe(200);
    const impact = await response.json() as RemoteImpactTest;
    const device = env.access.authenticate(browser.cookie.split("=")[1]!);
    const pending = env.access.submit(device, randomUUID(), Intent.parse({ op: "goalControl", ...address,
      action: "resume", ticket: impact.ticket, revisions: impact.revisions, confirmed: true }));
    const owner = env.store.get("dots", other.id)!;
    env.projector.upsert("dots", { ...owner, contextGeneration: (owner.contextGeneration ?? 1) + 1 });
    expect(await pending).toMatchObject({ state: "rejected" });
    for (const order of orders.slice(0, 2)) expect(env.store.get("workOrders", order.id)!.managed).toMatchObject({ paused: true, revision: 2 });
  } finally { env.close(); }
});

it.each([false, true])("C44 浏览器、QQ、Telegram 同一原派发审批只生效一次，独立验证=%s", async high => {
  const env = await setup();
  try {
    const { w, dot, target, dispatch } = await localTask(env);
    if (high) env.projector.upsert("workOrders", { ...w, budget: { ...w.budget, costUsd: 2 } });
    const agent = await dispatch(true), request = agent.spawnApprovalRequestId!;
    const browser = await env.pair(["inbox"], target);
    const chats = [privateChat(env, "telegram", dot.id), privateChat(env, "qq", dot.id)];
    env.store.permitCurrent = (command, dotId) => command.startsWith("cmd:bot:") ?
      env.chats.some(chat => chat.isAudienceCurrent(dotId, /^cmd:bot:(bot:[a-f0-9]{64}):/.exec(command)?.[1] ?? "")) :
      env.access.permitCurrent(command, dotId);
    const choices: string[] = [];
    for (const chat of chats) {
      await chat.send("/inbox");
      await chat.click("本机检查");
      const choice = chat.cards.at(-1)!.buttons.find(b => b.label.includes(high ? "验证派出" : "允许派出"))!;
      expect(choice).toBeDefined();
      choices.push(choice.ref);
    }
    const snapshot = await (await env.post("/snapshot", {}, browser.cookie)).json() as { inbox: { ticket: string; needsVerification: boolean }[] };
    expect(snapshot.inbox[0]!.needsVerification).toBe(high);
    const action = { op: "respond", id: w.id, revision: 1, request, ticket: snapshot.inbox[0]!.ticket, choice: "approve" };
    if (high) {
      await Promise.all(chats.map((chat, i) => chat.send("/do " + choices[i])));
      expect(env.store.get("requests", request)!.status).toBe("pending");
      expect(await (await env.post("/act", { id: randomUUID(), action }, browser.cookie)).json()).toMatchObject({ state: "pending" });
      const approval = env.access.info(origin).approvals[0]!.id;
      await Promise.allSettled([...chats.map(chat => chat.bot.verify(chat.bot.pending()!.challenge, "test", () => true)),
        env.access.verify(approval, "test", () => true)]);
    } else {
      await Promise.all([...chats.map((chat, i) => chat.send("/do " + choices[i])),
        env.post("/act", { id: randomUUID(), action }, browser.cookie)]);
    }
    expect(env.store.get("requests", request)).toMatchObject({ status: "resolved", response: { decision: "approve" } });
    expect(env.store.effects({ type: ["agent.start"] })).toHaveLength(1);
    expect((await env.post("/act", { id: randomUUID(), action }, browser.cookie)).status).toBe(403);
    for (const chat of chats) await chat.send("/do " + choices[chats.indexOf(chat)]);
    expect(env.store.effects({ type: ["agent.start"] })).toHaveLength(1);
  } finally { env.close(); }
});

it("P13-02 原私聊审批可由获准可信设备验证；改参数、无收件权限与旧验证均拒绝", async () => {
  const env = await setup();
  try {
    const { w, dot, target, dispatch } = await localTask(env);
    const agent = await dispatch(true), request = agent.spawnApprovalRequestId!;
    await runCommand(env, "user", { type: "work_order.set_budget", payload: { workOrderId: w.id, costUsd: 2 } });
    const chat = privateChat(env, "telegram", dot.id);
    await chat.send("/inbox"); await chat.click("本机检查"); await chat.click("验证派出");
    const owner = await trusted(env, ["inbox"], target);
    const limited = await trusted(env, ["request"], target);
    const view = async (cookie: string) => (await env.post("/snapshot", {}, cookie)).json() as Promise<{
      passkey: { approvals: { id: string }[] };
    }>;
    expect(await view(limited.cookie)).toMatchObject({ passkey: { approvals: [] } });
    const current = await view(owner.cookie);
    const id = current.passkey.approvals[0]!.id;
    expect(id).toMatch(/^telegram\./);
    expect(JSON.stringify(current.passkey.approvals)).not.toMatch(/owner|private-topic|nativeParams/);
    const proof = await owner.sign(id);
    env.projector.upsert("agents", { ...agent, network: true });
    expect((await env.post("/confirm", { action: id, proof }, owner.cookie)).status).toBe(403);
    expect(env.store.get("requests", request)!.status).toBe("pending");
    env.projector.upsert("agents", agent);
    await chat.send("/inbox"); await chat.click("本机检查"); await chat.click("验证派出");
    const fresh = (await view(owner.cookie)).passkey.approvals[0]!.id;
    const confirm = { action: fresh, proof: await owner.sign(fresh) };
    expect(await (await env.post("/confirm", confirm, owner.cookie)).json()).toMatchObject({ state: "accepted" });
    expect((await env.post("/confirm", confirm, owner.cookie)).status).toBe(403);
    expect(env.store.effects({ type: ["agent.start"] })).toHaveLength(1);
  } finally { env.close(); }
});


it("C69 C70 private natural preview locates authorized task without a command or model call", async () => {
  const env = await setup();
  try {
    const { w, device, target } = await localTask(env);
    const preview = async (text: string, extra = {}) => {
      const response = await env.post("/intent", { preview: true, text, ...extra }, device.cookie);
      expect(response.status).toBe(200); return response.json() as Promise<any>;
    };
    const status = await preview("本机检查的进度怎么样了？");
    expect(status).toMatchObject({ kind: "operation", selected: w.id, operation: { action: "status" } });
    expect(status.view.orders).toHaveLength(1);
    const cancel = await preview("取消本机检查");
    expect(cancel).toMatchObject({ selected: w.id, operation: { action: "cancel" }, canCancel: true });
    expect(env.store.get("workOrders", w.id)!.managed!.revision).toBe(1);
    expect(env.inputs).toHaveLength(0);
    expect(env.store.effects({ type: ["agent.start"] })).toHaveLength(0);
    const missing = await preview("取消不存在的任务");
    expect(missing.selected).toBeNull();
    expect(missing.view.orders.map((row: { id: string }) => row.id)).toContain(w.id);
    expect((await env.post("/intent", { preview: true, text: "恢复本单", current: { id: w.id, revision: 99, target } }, device.cookie)).status).toBe(403);
    expect((await env.post("/intent", { preview: true, text: "取消不存在的任务", current: { id: w.id, revision: 1, target } }, device.cookie)).status).toBe(403);
    expect(await preview("取消不存在的任务", { chosen: true, current: { id: w.id, revision: 1, target } })).toMatchObject({ selected: w.id });
  } finally { env.close(); }
});

it("W04 private ordinary answers and help survive an unavailable task list without creating work", async () => {
  const env = await setup();
  try {
    const { device } = await localTask(env);
    const count = env.store.find("workOrders", {}).length;
    const snapshot = vi.spyOn(env.access, "snapshot").mockImplementation(() => { throw new Error("synthetic list unavailable"); });
    for (const text of ["帮我写一首诗", "现在帮我写一封邮件", "解释一下‘暂停’", "能不能介绍缓存", "先不改"] ) {
      const reply = await env.post("/intent", { preview: true, text }, device.cookie);
      expect(reply.status).toBe(200);
      expect(await reply.json(), text).toMatchObject({ kind: "answer" });
    }
    const help = await env.post("/intent", { preview: true, text: "如何配置轻量级agent？" }, device.cookie);
    expect(await help.json()).toMatchObject({ kind: "config", intent: "help" });
    expect(snapshot).not.toHaveBeenCalled();
    expect(env.inputs).toHaveLength(0);
    expect(env.store.find("workOrders", {})).toHaveLength(count);
    snapshot.mockRestore();
  } finally { env.close(); }
});

for (const platform of ["telegram", "qq"] as const) it("W04 " + platform + " ordinary drafts retain the existing explicit model fee confirmation", async () => {
  const env = await setup();
  try {
    const dot = env.store.find("dots", { name: "项目助手" })[0]!;
    const channel = privateChat(env, platform, dot.id);
    for (const text of ["帮我写一首诗", "现在帮我写一封邮件", "解释一下‘暂停’", "能不能介绍缓存", "history"]) {
      await channel.send(text);
      expect(channel.cards.at(-1)!.buttons.some(button => button.label === "确认独立问答"), text).toBe(true);
      expect(channel.cards.at(-1)!.lines.join(" "), text).toContain("调用一次模型，可能计费");
    }
    await channel.send("如何配置轻量级agent？");
    expect(channel.cards.at(-1)!.lines.join(" ")).toContain("轻量助手");
    expect(env.inputs).toHaveLength(0);
    expect(env.store.find("workOrders", {})).toHaveLength(0);
  } finally { env.close(); }
});

it("C71 private natural ambiguity and forged context cannot borrow another scope", async () => {
  const env = await setup();
  try {
    const { w, device, target, dot } = await localTask(env);
    await runCommand(env, "user", { type: "goal.create", payload: { title: "另一目标", items: [{
      dotId: dot.id, title: "本机复核", description: "只读复核", criteria: ["说明"], scope: { kind: "materials" },
    }] } });
    // The device is authorized for the project only; a materials task remains hidden.
    const hidden = env.store.find("workOrders", {}).find(order => order.id !== w.id)!;
    const response = await env.post("/intent", { preview: true, text: "任务进度" }, device.cookie);
    const result = await response.json() as any;
    expect(result.view.orders.map((row: { id: string }) => row.id)).not.toContain(hidden.id);
    expect((await env.post("/intent", { preview: true, text: "取消本单", chosen: true, current: { id: hidden.id, revision: 1, target } }, device.cookie)).status).toBe(403);
    for (const text of ["引用：取消本单", "不要取消本单", "如果恢复会怎样？", "恢复其他任务"]) {
      const reply = await env.post("/intent", { preview: true, text }, device.cookie);
      expect((await reply.json() as any).kind, text).not.toBe("operation");
    }
    expect(env.store.get("workOrders", w.id)!.managed!.paused).toBe(false);
    expect(env.inputs).toHaveLength(0);
  } finally { env.close(); }
});

for (const platform of ["telegram", "qq"] as const) {
  it("C69 C70 " + platform + " natural exact task pause, confirmed resume and correction retain original task", async () => {
    const env = await setup();
    try {
      const { w, dot } = await localTask(env);
      const chat = privateChat(env, platform, dot.id);
      await chat.send("暂停本机检查");
      expect(env.store.get("workOrders", w.id)!.managed).toMatchObject({ paused: true, revision: 2 });
      await chat.send("恢复本机检查");
      expect(chat.cards.at(-1)!.title).toContain("确认恢复");
      expect(env.store.get("workOrders", w.id)!.managed!.paused).toBe(true);
      await chat.click("确认恢复本项");
      expect(env.store.get("workOrders", w.id)!.managed!.paused).toBe(false);
      await chat.send("把本机检查任务改成只打包");
      // A missing exact name gives choices rather than applying to the latest task.
      expect(chat.cards.at(-1)!.title).toContain("选择要修改");
      expect(env.store.get("workOrders", w.id)!.managed!.paused).toBe(false);
      await chat.click("本机检查");
      expect(chat.cards.at(-1)!.title).toContain("修改现有任务");
      await chat.click("暂停并预览要求修订");
      const paused = env.store.get("workOrders", w.id)!;
      expect(paused.managed!.paused).toBe(true);
      expect(chat.cards.at(-1)!.lines.join(" ")).toContain("保留全部验收项");
      await chat.click("保存要求修订");
      const amended = env.store.get("workOrders", w.id)!;
      expect(amended.managed!.paused).toBe(true);
      expect(amended.id).toBe(w.id);
      expect(amended.managed!.criteria.map(c => c.title)).toEqual(w.managed!.criteria.map(c => c.title));
      await chat.send("取消本机检查");
      expect(chat.cards.at(-1)!.title).toContain("确认取消");
      expect(env.store.get("workOrders", w.id)!.status).not.toBe("canceled");
      await chat.click("取消任务");
      expect(env.store.get("workOrders", w.id)!.status).toBe("canceled");
      expect(env.store.find("workOrders", {})).toHaveLength(1);
      expect(env.inputs).toHaveLength(0);
    } finally { env.close(); }
  });

  it("C71 " + platform + " ambiguous cancellation and stale choices do not execute", async () => {
    const env = await setup();
    try {
      const { w, dot } = await localTask(env);
      await runCommand(env, "user", { type: "goal.create", payload: { title: "第二目标", items: [{
        dotId: dot.id, title: "另一检查", description: "只读", criteria: ["说明"], scope: { kind: "materials" },
      }] } });
      const chat = privateChat(env, platform, dot.id);
      await chat.send("取消本单");
      expect(chat.cards.at(-1)!.title).toContain("选择本次要取消");
      const stale = chat.cards.at(-1)!.buttons.find(button => button.label.includes("本机检查"))!.ref;
      await runCommand(env, "user", { type: "work_order.control", payload: { workOrderId: w.id, revision: 1, action: "pause" } });
      await chat.send("/do " + stale);
      expect(chat.cards.at(-1)!.title).toContain("失效");
      const revision = env.store.get("workOrders", w.id)!.managed!.revision;
      for (const text of ["引用：取消本单", "不要取消本单", "恢复其他任务", "如果恢复会怎样？"]) await chat.send(text);
      expect(env.store.get("workOrders", w.id)!.managed!.revision).toBe(revision);
      expect(env.inputs).toHaveLength(0);
    } finally { env.close(); }
  });
}

it.each(["telegram", "qq"] as const)("S4 %s 私聊建单、私网与主控抢答、另一端查同一版及撤权", async platform => {
  const env = await setup();
  const { store, db, deps, post, access } = env;
  try {
    const dot = store.find("dots", { name: "项目助手" })[0]!;
    const phone = await env.pair(["create", "control", "revise"]);
    const originChat = privateChat(env, platform, dot.id);
    const peer = privateChat(env, platform === "telegram" ? "qq" : "telegram", dot.id);
    await originChat.send("预算 1 检查 | 说明依据");
    await originChat.click("资料任务");
    await originChat.click("确认建单");
    const orders = store.find("workOrders", {});
    expect(orders).toHaveLength(1);
    const id = orders[0]!.id;
    const token = randomUUID(), sessions = new SqliteWebSessionStore(db);
    sessions.put({ sessionHash: sessionHashOf(token), createdAt: deps.clock.now(), lastSeenAt: deps.clock.now(),
      expiresAt: new Date(Date.now() + 3600000).toISOString() });
    const owner = new Hono();
    registerActivity(owner, { activityDb: db, store, clock: deps.clock, sessions } as unknown as HttpAppDeps);
    const read = async () => {
      const r = await owner.request("/api/v1/activity/query", { method: "POST",
        headers: { cookie: "od_session=" + token, "content-type": "application/json" }, body: JSON.stringify({ dotId: dot.id }) });
      expect(r.status).toBe(200);
      return await r.json() as ActivityPage;
    };
    const snapshot = async () => (await post("/snapshot", {}, phone.cookie)).json();
    expect((await read()).items).toMatchObject([{ id, revision: 1, bucket: "attention" }]);
    expect(await snapshot()).toMatchObject({ orders: [{ id, revision: 1, activity: "attention" }] });
    await peer.send("/activity");
    expect(peer.cards.at(-1)?.lines.join(" ")).toMatch(/需要你.*1/);
    const staleButton = peer.cards.at(-1)?.buttons.find(b => b.label.includes("需要你"));
    expect(staleButton).toBeDefined();
    const action = { id: randomUUID(), action: { op: "pause", id, revision: 1 } };
    const [a,b] = await Promise.all([
      post("/act", action, phone.cookie),
      env.bus.submit({ commandId: randomUUID(), actor: "user", issuedAt: deps.clock.now(),
        body: CommandBody.parse({ type: "work_order.control", payload: { workOrderId: id, action: "pause", revision: 1 } }) }),
    ]);
    const remote = await a.json() as { state?: string };
    expect(Number(remote.state === "accepted") + Number(b.status === "accepted")).toBe(1);
    const paused = store.get("workOrders", id)!;
    expect(paused.managed).toMatchObject({ paused: true, revision: 2 });
    await peer.send("/do " + staleButton!.ref);
    await originChat.send("/activity");
    await peer.send("/activity");
    for (const chat of [originChat, peer]) expect(chat.cards.at(-1)?.lines.join(" ")).toMatch(/持续关注.*1/);
    expect((await read()).items).toMatchObject([{ id, revision: 2, bucket: "watching" }]);
    expect(await snapshot()).toMatchObject({ orders: [{ id, revision: 2, activity: "watching" }] });
    await post("/act", action, phone.cookie);
    access.revoke(phone.id);
    expect((await post("/snapshot", {}, phone.cookie)).status).toBe(401);
    expect(store.find("workOrders", {})).toEqual([paused]);
    expect(store.find("agentTurns", {})).toHaveLength(0);
    expect(env.inputs).toHaveLength(0);
  } finally { env.close(); }
});

// W29 controlled combinations: production routes/bus, synthetic identities and model.
for (const platform of ["telegram", "qq"] as const) {
  it("S7 X05 " + platform + " 改口预览后主控改范围，旧设备版本与重绑旧按钮失效，最新版可继续", async () => {
    const env = await setup();
    try {
      const { dot, w, target } = await localTask(env);
      const device = await env.pair(["control", "revise"], target);
      const chat = privateChat(env, platform, dot.id);
      await chat.send("/revise " + w.id + " 只整理简报 | 简报可查");
      const old = chat.cards.at(-1)!.buttons.find(button => button.label.includes("保存修订"))!;
      expect(old).toBeDefined();
      // The owner changes scope through the same bus used by the main console.
      expect(env.store.get("workOrders", w.id)!.managed).toMatchObject({ revision: 2, paused: true });
      await runCommand(env, "user", { type: "work_order.control", payload: { workOrderId: w.id, revision: 2, action: "revise",
        description: "仅核对打包结果，不发布", criteria: ["离线清单"] } });
      expect((await env.post("/act", { id: randomUUID(), action: { op: "revise", id: w.id, revision: 1,
        description: "旧范围", criteria: ["不得覆盖"] } }, device.cookie)).status).toBe(403);
      await chat.send("/do " + old.ref);
      expect(env.store.get("workOrders", w.id)).toMatchObject({ description: "仅核对打包结果，不发布", managed: { revision: 3, paused: true } });
      await chat.send("/revise " + w.id + " 重绑前的未提交草稿 | 不得沿用旧授权");
      const beforeRebind = chat.cards.at(-1)!.buttons.find(button => button.label.includes("保存修订"))!;
      expect(beforeRebind).toBeDefined();
      // Rebinding creates a fresh epoch and fresh callback registry. Deliver the
      // unused old callback to that new entry, as the platform service does.
      const rebound = privateChat(env, platform, dot.id);
      await rebound.send("/do " + beforeRebind.ref);
      expect(env.store.get("workOrders", w.id)!.managed!.revision).toBe(3);
      await rebound.send("/status " + w.id);
      expect(rebound.cards.at(-1)!.lines.join(" ")).toContain("版本 3");
      await rebound.send("/revise " + w.id + " 仅核对打包结果并附清单，不发布 | 离线清单");
      await rebound.click("保存修订");
      expect(env.store.get("workOrders", w.id)).toMatchObject({ description: "仅核对打包结果并附清单，不发布", managed: { revision: 4, paused: true } });
      expect(env.store.find("workOrders", {})).toHaveLength(1);
      expect(env.store.effects({ type: ["agent.start"] })).toHaveLength(0);
      expect(env.inputs).toHaveLength(0);
    } finally { env.close(); }
  });

  it("S7 X06 " + platform + " 暂停卡核实、临时副本、双向接续与清除后原工作仍可查", async () => {
    const env = await setup();
    try {
      const { dot, w, target } = await localTask(env);
      const chat = privateChat(env, platform, dot.id);
      await runCommand(env, "user", { type: "work_order.control", payload: { workOrderId: w.id, revision: 1, action: "pause" } });
      await chat.send("/status " + w.id);
      expect(chat.cards.at(-1)!.lines.join(" ")).toContain("版本 2");
      const phone = await env.pair(["talk"], target);
      const snapshot = await (await env.post("/snapshot", {}, phone.cookie)).json() as { chatDots: { ticket: string }[] };
      const ticket = snapshot.chatDots[0]!.ticket;
      const window = (action: object) => env.post("/dialogue", { ticket, ...action }, phone.cookie);
      const ask = async (prompt: string, answer: string, context: string) => {
        env.faux.setResponses([fauxAssistantMessage(answer)]);
        expect((await env.post("/act", { id: randomUUID(), action: { op: "chat", ticket, prompt,
          detailed: false, context, confirmed: true } }, phone.cookie)).status).toBe(200);
      };
      await ask("仅解释暂停后的核对方法", "私网临时说明", "new");
      const initial = await (await window({ action: "read" })).json() as { window: { version: string; latest: { answer: string } } };
      await chat.send("/chat last");
      expect(JSON.stringify(chat.cards.at(-1))).not.toContain("私网临时说明");
      const copy = await (await window({ action: "share", version: initial.window.version, confirmed: true })).json() as { code: string };
      await chat.send("/chat take " + copy.code); await chat.click("确认接收副本");
      await chat.send("/chat last"); expect(chat.cards.at(-1)!.lines).toContain("私网临时说明");
      expect((await window({ action: "clear", version: initial.window.version, confirmed: true })).status).toBe(200);
      await chat.send("/chat last"); expect(chat.cards.at(-1)!.title).toContain("不可用");
      await ask("重新核对暂停原因", "双向接续前说明", "new");
      const current = await (await window({ action: "read" })).json() as typeof initial;
      const link = await (await window({ action: "link", version: current.window.version, confirmed: true })).json() as { code: string };
      await chat.send("/chat take " + link.code); await chat.click("确认双向接续");
      expect(env.inputs).toHaveLength(2);
      env.faux.setResponses([fauxAssistantMessage("私聊追加核对")]);
      await chat.send("/chat > 只核对现状"); await chat.click("确认临时问答");
      await vi.waitFor(() => expect(chat.cards.at(-1)!.lines).toContain("私聊追加核对"));
      const linked = await (await window({ action: "read" })).json() as typeof initial;
      expect(linked.window.latest.answer).toBe("私聊追加核对");
      await ask("再简化说明", "私网追加核对", linked.window.version);
      await chat.send("/chat last"); expect(chat.cards.at(-1)!.lines).toContain("私网追加核对");
      await chat.send("/chat clear"); await chat.click("确认删除问答");
      expect(await (await window({ action: "read" })).json()).toEqual({ window: null });
      await chat.send("/status " + w.id);
      expect(chat.cards.at(-1)!.lines.join(" ")).toContain("版本 2");
      expect(JSON.stringify(chat.cards.at(-1))).not.toMatch(/临时说明|追加核对/);
      expect(env.store.get("workOrders", w.id)!.managed).toMatchObject({ revision: 2, paused: true });
      expect(env.store.effects({ type: ["agent.start"] })).toHaveLength(0);
      expect(env.inputs).toHaveLength(4);
    } finally { env.close(); }
  });
}
