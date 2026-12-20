// SPDX-License-Identifier: GPL-3.0-or-later
import { randomUUID } from "node:crypto";
import { createServer, request } from "node:https";
import type { AddressInfo } from "node:net";
import { getRequestListener } from "@hono/node-server";
import { TEST_CERT, TEST_KEY } from "../info/testing/tls-fixture.ts";
import { Script } from "node:vm";
import { describe, expect, it, vi } from "vitest";
import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import { CommandBody, type ConsolePermission } from "@opendots/contracts";
import { decide } from "@opendots/core";
import { openDatabase } from "../db/database.ts";
import { SqliteStore } from "../store/sqlite-store.ts";
import { CommandBus } from "../bus/command-bus.ts";
import { createFaux, Gate, gated } from "../dot/testing/faux.ts";
import { planGoal } from "../http/goal-preview.ts";
import { ManagedRuntime } from "../managed-context/runtime.ts";
import { ManagedContexts } from "../managed-context/store.ts";
import { Projector } from "../store/projector.ts";
import { fx } from "../store/fixtures.ts";
import type { VaultManager } from "../secrets/manager.ts";
import { Access } from "./access.ts";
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
  const access = new Access({ db, store, bus, clock, open: () => true, redact,
    plan: (prompt, commandId, scope, signal, authorized, chief) => planGoal(
      { store, clock, sink: bus, ids, goalPlanner: planner }, { prompt, commandId, scope }, signal, authorized, id => id === chief),
    vault: { mode: () => "passphrase", verifyBotOwner: async (v: string) => { if (v !== "test") throw new Error("rejected"); } } as VaultManager }, "测试主控");
  const app = restrictedApp(origin, access);
  const post = (path: string, body: unknown, cookie = "", headers = {}) => app.request(origin + path, {
    method: "POST", headers: { host: new URL(origin).host, origin, "x-od-console": "1", "content-type": "application/json", cookie, ...headers },
    body: JSON.stringify(body),
  });
  for (const name of ["项目助手", "不在许可中"]) {
    const result = await bus.submit({ commandId: randomUUID(), actor: "user", issuedAt: clock.now(),
      body: CommandBody.parse({ type: "dot.create", payload: { name, allowHostAgents: true, model: { provider: "fake", modelId: "fake" } } }) });
    expect(result.status).toBe("accepted");
  }
  const target = access.info(origin).targets.find(t => t.label.startsWith("项目助手") && t.label.includes("资料整理"))!.id;
  const action = { op: "create", target, title: "检查", description: "列出结果", budget: 1, criteria: ["说明依据"] };
  async function pair(permissions: ConsolePermission[] = [], t = target) {
    const label = "手机";
    const token = access.issue();
    const res = await post("/join", { label, token });
    const cookie = res.headers.get("set-cookie")!.split(";")[0]!;
    const pending = access.info(origin).candidates[0]!;
    expect(await res.json()).toEqual({ check: pending.check });
    expect((await post("/join", { label, token })).status).toBe(403);
    expect((await post("/snapshot", {}, cookie)).status).toBe(401);
    expect(await (await post("/claim", {}, cookie)).json()).toEqual({ pending: true });
    access.approve({ action: "approve", check: pending.check, id: pending.id, hours: 1, maxUsd: 2, targets: [t], permissions });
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
  return { db, store, bus, access, post, action, pair, projector, runtime, inputs, faux, close: () => { access.close(); db.close(); } };
}

describe("独立的私网控制台", () => {
  it("清除泄露会作废缓存和在途提案，原设备仍能查回执且同编号不会重复调用", async () => {
    const { access, post, action, pair, projector, inputs, faux, close } = await setup();
    const gate = new Gate();
    try {
      projector.upsert("dots", fx.dot({ role: "chief", projectIds: [], name: "规划助手" }));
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
    const { store, access, post, action, pair, projector, close } = await setup();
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
      const phone = await pair(["create", "control"], target);
      const send = (action: object) => post("/act", { id: randomUUID(), action }, phone.cookie);
      expect((await send({ ...action, target: local })).status).toBe(403);
      expect(await (await send({ ...action, target })).json()).toMatchObject({ state: "accepted" });
      const order = store.find("workOrders", {})[0]!;
      expect(order.managed?.scope).toEqual({ kind: "project", projectId: "remote", workspaceId: "ws_remote" });
      const snapshot = async () => (await post("/snapshot", {}, phone.cookie)).json();
      expect(await snapshot()).toMatchObject({
        targets: [{ id: target, ready: true, label: expect.stringContaining(machine.id) }],
        orders: [{ id: order.id, target, source: "手机 · " + phone.id.slice(0, 8), costPending: false }],
      });
      projector.upsert("machines", { ...machine, link: { ...machine.link, state: "offline" } });
      expect((await send({ ...action, target })).status).toBe(403);
      expect(await snapshot()).toMatchObject({ targets: [{ id: target, ready: false }] });
      expect(await (await send({ op: "pause", id: order.id, revision: 1 })).json()).toMatchObject({ state: "accepted" });
      const resume = { op: "resume", id: order.id, revision: 2 };
      expect((await send(resume)).status).toBe(403);
      projector.upsert("machines", machine);
      projector.upsert("agentTurns", fx.agentTurn({ status: "interrupted", workOrderId: order.id, dotId: dot.id, input: "不可见日志" }));
      const recovered = await snapshot();
      expect(recovered).toMatchObject({ targets: [{ id: target, ready: true }], orders: [{ costPending: true }] });
      expect(JSON.stringify(recovered)).not.toMatch(/不可见日志|ws_local/);
      expect((await send(resume)).status).toBe(403);
      projector.upsert("machines", { ...machine, identity: { machineIdHash: "b".repeat(64), uid: 1000 } });
      expect(await snapshot()).toMatchObject({ targets: [], orders: [] });
      expect(store.find("workOrders", {})).toHaveLength(1);
    } finally { close(); }
  });
  it("问答仅共享给同目标授权设备，重试不重发，撤权中断原端模型，旧修订和其他入口不可见", async () => {
    const { store, bus, access, post, action, pair, projector, runtime, inputs, faux, close } = await setup();
    const gate = new Gate();
    try {
      const dot = store.find("dots", { name: "项目助手" })[0]!;
      projector.upsert("dots", { ...dot, rotating: false });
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
      faux.setResponses([fauxAssistantMessage("解释 SECRET"), fauxAssistantMessage("继续回答"), gated(gate, fauxAssistantMessage("撤权后不能出现"))]);
      runtime.start();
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
  it("总 Dot 提案不暴露职责目录、不自动下单，只允许获准原端核对一次调用的结果", async () => {
    const { store, access, post, action, pair, projector, inputs, faux, close } = await setup(0.027);
    try {
      projector.upsert("dots", fx.dot({ role: "chief", projectIds: [], name: "规划助手" }));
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
      expect(result).toEqual({ state: "accepted", draft: { target: plan.target, title: "计划", questions: ["如何核对？"],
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
    const { access, store, bus, post, pair, action, close } = await setup();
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
