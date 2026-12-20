// SPDX-License-Identifier: GPL-3.0-or-later
import { randomUUID } from "node:crypto";
import { createServer, request } from "node:https";
import type { AddressInfo } from "node:net";
import { getRequestListener } from "@hono/node-server";
import { TEST_CERT, TEST_KEY } from "../info/testing/tls-fixture.ts";
import { Script } from "node:vm";
import { describe, expect, it, vi } from "vitest";
import { CommandBody, type ConsolePermission } from "@opendots/contracts";
import { decide } from "@opendots/core";
import { openDatabase } from "../db/database.ts";
import { SqliteStore } from "../store/sqlite-store.ts";
import { CommandBus } from "../bus/command-bus.ts";
import type { VaultManager } from "../secrets/manager.ts";
import { Access } from "./access.ts";
import { privateIp, restrictedApp } from "./gateway.ts";
import { JS } from "./page.ts";

const origin = "https://desk.test:9443";
async function setup() {
  const db = openDatabase(":memory:");
  const store = new SqliteStore(db);
  const clock = { now: () => new Date().toISOString(), nowMs: Date.now };
  const bus = new CommandBus({ store, db, clock, decide, ids: { newId: kind => kind + "_" + randomUUID() } });
  const access = new Access({ db, store, bus, clock, open: () => true, redact: s => s.replaceAll("SECRET", "隐藏"),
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
  return { db, store, bus, access, post, action, pair, close: () => { access.close(); db.close(); } };
}

describe("独立的私网控制台", () => {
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
