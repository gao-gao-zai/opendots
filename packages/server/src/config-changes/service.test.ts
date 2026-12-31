// SPDX-License-Identifier: GPL-3.0-or-later
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { type CommandBody, type DraftWindow, type ImportPreview, type ConfigField, ORIGINAL_CONFIG_FIELDS, type ConfigOperation } from "@opendots/contracts";
import { decide, managedBinding, patrolDueAt } from "@opendots/core";
import { afterEach, describe, expect, it } from "vitest";
import { CommandBus } from "../bus/command-bus.ts";
import { openDatabase, type Db } from "../db/database.ts";
import { createFaux, Gate, gated } from "../dot/testing/faux.ts";
import type { ApiTokenService, ClientAuth } from "../http/api-tokens.ts";
import { HttpError } from "../http/errors.ts";
import { FakeClock, FakeSessions, makeHarness, pair } from "../http/test-helpers.ts";
import { ManagedRuntime } from "../managed-context/runtime.ts";
import { ManagedContexts } from "../managed-context/store.ts";
import { fx } from "../store/fixtures.ts";
import { Projector } from "../store/projector.ts";
import { SqliteStore } from "../store/sqlite-store.ts";
import { ConfigChanges } from "./service.ts";

let db: Db;
let runtime: ManagedRuntime;
afterEach(async () => { await runtime?.stop(); db?.close(); });

const path = "/api/v1/config-changes";
const address = { workOrderId: "wo_1", revision: 1 };
const patrol = "patrolIntervalMin";
const global = "maxConcurrentAgents";
const passphrase = "private-vault-test-only";
const approve = ({ id, digest }: ConfigOperation) => ({ action: "approve", id, digest });
const call = (name: string, args: Parameters<typeof fauxToolCall>[1]) =>
  fauxAssistantMessage([fauxToolCall(name, args)], { stopReason: "toolUse" });

async function setup(file = ":memory:") {
  db = openDatabase(file);
  const store = new SqliteStore(db);
  const projector = new Projector(db);
  const dot = fx.dot();
  projector.upsert("dots", dot);
  projector.upsert("dots", fx.dot({ id: "other", name: dot.name, charter: "foreign-secret", currentSessionId: null }));
  projector.upsert("dotSessions", fx.dotSession({ systemPrompt: "legacy-secret" }));
  const order = fx.workOrder({ status: "working", managed: {
    goalId: "goal", goalTitle: "request", revision: 1, scope: { kind: "materials" },
    criteria: [], dependsOn: [], paused: false, history: [],
  } });
  projector.upsert("workOrders", order);
  const clock = new FakeClock();
  const sessions = new FakeSessions();
  let n = 0;
  const bus = new CommandBus({ db, store, clock, decide, ids: { newId: kind => kind + String(++n).padStart(6, "0") }, logger: { error() {} } });
  const opts = { compatible: true, verification: () => Promise.resolve() };
  const vault = { async verifyBotOwner(value: string) {
    if (value !== passphrase) throw new HttpError("wrong_passphrase", "核验失败");
    await opts.verification();
  } };
  const restart = () => new ConfigChanges({ db, store, bus, clock, sessions, vault, open: () => true,
    redactText: text => text.replaceAll("fake-vault-material", "[redacted]"), compatible: () => opts.compatible });
  const service = restart();
  const contexts = new ManagedContexts(db, store, text => text);
  const { faux, streamSimple } = createFaux();
  const inputs: string[] = [];
  const errors: string[] = [];
  runtime = new ManagedRuntime({
    configChanges: service, contexts, clock, sink: bus, feed: bus, store,
    resolveModel: async () => ({ model: faux.getModel() }),
    streamSimple: (model, context, options) => {
      inputs.push(JSON.stringify(context));
      return streamSimple(model, context, options);
    },
    enabled: () => true, onError: () => { errors.push("error"); },
  });
  runtime.start();
  const clients = new Map<string, ClientAuth>();
  for (const scope of ["read", "operate", "admin"] as const)
    clients.set(scope, { tokenId: scope, name: scope, scope, expiresAt: null });
  const lookup = (id: string) => clients.get(id) ?? null;
  const apiTokens = { byId: lookup, authenticate: lookup, touch() {},
    connect: () => ({ signal: new AbortController().signal, release() {} }) } as unknown as ApiTokenService;
  const h = await makeHarness({ store, apiTokens, configChanges: service, sessions, clock, sink: bus, gate: () => "open" });
  const post = async (body: unknown, cookie = h.cookie) => (await h.request("POST", path, { body, cookie })).status;
  const grant = (field: ConfigField) => post({ action: "grant", field, ...address });
  const send = async (cookie = h.cookie, managed = address, text = "只处理我选中的字段") => {
    clock.advance(10);
    const body = { managed, commandId: "web-" + ++n, text };
    expect((await h.request("POST", "/api/v1/dots/dot_1/messages", { body, cookie })).status).toBe(200);
  };
  const run = async (args: Parameters<typeof fauxToolCall>[1], name = "config_propose", cookie = h.cookie, managed = address) => {
    faux.setResponses([call(name, name === "config_receipt" ? { field: args?.field ?? null } : args)]);
    await send(cookie, managed, name === "config_propose"
      ? "把 " + String(args?.field) + " 设为 " + (args?.value === null ? "继承" : String(args?.value))
      : name === "config_receipt" ? "核对配置操作 " + String(args?.id) : "只查询本单状态");
    await runtime.drain();
    expect(errors).toEqual([]);
    return contexts.read(dot.id, managed).messages.at(-1)?.text;
  };
  const change = async (body: CommandBody) => {
    expect((await bus.submit({ actor: "user", commandId: "owner-" + ++n, issuedAt: clock.now(), body })).status).toBe("accepted");
  };
  const latest = () => service.view().operations[0]!;
  return { clients, dot, order, projector, opts, h, service, store, clock, run, grant, post, latest, change, restart, inputs, faux, send, sessions, contexts };
}

describe("配置差异与本人授权", () => {
  it("C65 分项提议逐项批准与拒绝，全局版本冲突后不能重放，恢复另批", async () => {
    const { grant, inputs, post, send, service, store, latest } = await setup();
    for (const f of [patrol, global, "info.maxPages"] as const) expect(await grant(f)).toBe(200);
    const original = store.settings().maxConcurrentAgents;
    const target = original === 4 ? 3 : 4;
    await send(undefined, address, "分项提议：本单巡检改为30分钟；全局并发改为" + target + "；info.maxPages设为777");
    await runtime.drain();
    expect(inputs).toHaveLength(0);
    const operations = service.view().operations;
    expect(operations).toHaveLength(3);
    expect(operations.every(op => op.status === "pending")).toBe(true);
    const [page, concurrency, interval] = operations as [ConfigOperation, ConfigOperation, ConfigOperation];
    expect(store.settings().maxConcurrentAgents).toBe(original);
    expect(await post({ action: "reject", id: interval.id })).toBe(200);
    expect(await post(approve(interval))).toBe(409);
    expect(await post(approve(concurrency))).toBe(403);
    expect(await post({ ...approve(concurrency), passphrase })).toBe(200);
    expect(store.settings().maxConcurrentAgents).toBe(target);
    expect(service.operation(page.id).status).toBe("conflict");
    expect(await post({ ...approve(page), passphrase })).toBe(409);
    expect(await post({ action: "restore", id: concurrency.id })).toBe(200);
    const restore = latest();
    expect(restore.restoreOf).toBe(concurrency.id);
    expect(store.settings().maxConcurrentAgents).toBe(target);
    expect(await post({ ...approve(restore), passphrase })).toBe(200);
    expect(store.settings().maxConcurrentAgents).toBe(original);
    expect(store.get("dots", "dot_1")!.patrolIntervalMin).toBeNull();
  });

  it("C79 仅为仍有原授权的未决分项重新预览，不继承批准、重放已办项或修改原目标", async () => {
    const { grant, inputs, post, send, service, store, latest, h } = await setup();
    for (const f of [patrol, global, "info.maxPages"] as const) expect(await grant(f)).toBe(200);
    const target = store.settings().maxConcurrentAgents === 4 ? 3 : 4;
    await send(undefined, address, "分项提议：本单巡检改为30分钟；全局并发改为" + target + "；info.maxPages设为777");
    await runtime.drain();
    const [page, concurrency, interval] = service.view().operations as [ConfigOperation, ConfigOperation, ConfigOperation];
    const preview = ({ id, digest }: ConfigOperation) => ({ action: "repreview", id, digest });
    expect(await post(preview(page))).toBe(409);
    expect(await post({ action: "reject", id: interval.id })).toBe(200);
    expect(await post({ ...approve(concurrency), passphrase })).toBe(200);
    const baseline = store.settings();
    const view = await (await h.request("GET", path + "/" + page.id)).json();
    expect(view).toMatchObject({ status: "conflict", canRepreview: true });
    for (const forbidden of [concurrency, interval]) expect(await post(preview(forbidden))).toBe(409);
    expect(await post({ ...preview(page), after: 42 })).toBe(400);
    expect(await post({ ...preview(page), digest: "c".repeat(64) })).toBe(409);
    expect(await post(preview(page))).toBe(200);
    const replacement = latest();
    expect(replacement.id).not.toBe(page.id);
    expect(replacement).toMatchObject({ field: page.field, after: page.after, status: "pending" });
    expect(service.view().operations).toHaveLength(4);
    expect(await post(preview(page))).toBe(409);
    expect(await post({ ...approve(page), passphrase })).toBe(409);
    expect(await post(approve(replacement))).toBe(403);
    expect(store.settings()).toEqual(baseline);
    expect(await post({ ...approve(replacement), passphrase })).toBe(200);
    expect(service.operation(replacement.id).status).toBe("saved");
    expect(service.operation(interval.id).status).toBe("rejected");
    expect(inputs).toHaveLength(0);
  });

  it.each(["revoke", "expire", "regrant"])("C79 原字段授权失效不能沿用旧批次 %s", async mode => {
    const { grant, post, send, service, store, clock } = await setup();
    for (const f of [global, "info.maxPages"] as const) await grant(f);
    const target = store.settings().maxConcurrentAgents === 4 ? 3 : 4;
    await send(undefined, address, "分项提议：全局并发改为" + target + "；info.maxPages设为777");
    await runtime.drain();
    const [page, concurrency] = service.view().operations as [ConfigOperation, ConfigOperation];
    expect(await post({ ...approve(concurrency), passphrase })).toBe(200);
    if (mode === "expire") clock.advance(181000);
    else if (mode === "regrant") await grant("info.maxPages");
    else await post({ action: "revoke", id: service.view().grants.find(x => x.field === page.field)!.id });
    expect(await post({ action: "repreview", id: page.id, digest: page.digest })).toBe(409);
    expect(service.view().operations).toHaveLength(2);
  });

  it("C65 缺授权或末项非法，整批预览回滚，原回执不被替换且不调用模型", async () => {
    const { grant, inputs, send, service, run, latest, contexts, dot } = await setup();
    await grant(patrol);
    await run({ field: patrol, value: 37 });
    const before = latest();
    const local = async (text: string) => {
      await send(undefined, address, text);
      await runtime.drain();
      return contexts.read(dot.id, address).messages.at(-1)?.text;
    };
    const text = "分项提议：本单巡检改为31分钟；workspace.initTimeoutMin设为1441分钟";
    expect(await local(text)).toContain("逐项授权");
    await grant("workspace.initTimeoutMin");
    expect(await local(text)).toContain("未生成任何提议");
    expect(service.view().operations.map(o => o.id)).toEqual([before.id]);
    expect(await local("查看负责本单的 Dot 巡检间隔的最近回执")).toContain(before.id);
    expect(inputs).toHaveLength(1);
  });

  it("C41 多项授权只按明确字段核对本轮，恢复需另批，含混查询不猜选或送给模型", async () => {
    const { grant, inputs, run, post, send, latest, contexts, dot, store } = await setup();
    await grant(patrol);
    await grant("info.maxPages");
    const read = async (text: string) => {
      await send(undefined, address, text);
      await runtime.drain();
      return contexts.read(dot.id, address).messages.at(-1)?.text;
    };
    await run({ field: patrol, value: 37 });
    const op = latest();
    await run({ field: "info.maxPages", value: 4 });
    expect(await read("查看最近的配置回执")).toContain("无法唯一");
    expect(await read("查看负责本单的 Dot 巡检间隔的最近回执")).toContain(op.id);
    expect(await read("查看info.maxPages的最近回执")).not.toContain(op.id);
    expect(await read("核对maxConcurrentAgents的最近回执")).toContain("无法唯一");
    expect(await post(approve(op))).toBe(200);
    expect(await post({ action: "restore", id: op.id })).toBe(200);
    const restore = latest();
    expect(await read("核对patrolIntervalMin的最近回执")).toContain("尚未批准");
    expect(store.get("dots", dot.id)?.patrolIntervalMin).toBe(37);
    expect(await post(approve(restore))).toBe(200);
    expect(await read("核对patrolIntervalMin的最近回执")).toContain("继承全局值");
    expect(inputs).toHaveLength(2);
  });

  it("S10 本轮自动核对内嵌指南，最近回执在本地依次核对待批、保存与恢复，不回送模型", async () => {
    const { run, post, inputs, grant, send, latest, contexts, dot, store } = await setup();
    const query = async () => {
      await send(undefined, address, "查看刚才的配置回执");
      await runtime.drain();
      return contexts.read(dot.id, address).messages.at(-1)?.text;
    };
    await grant(patrol);
    await run({ field: patrol, value: 37 });
    const proposal = latest();
    expect(inputs.at(-1)).toContain("只改负责本单的专业 Dot");
    expect(await query()).toContain("尚未批准");
    expect(await post(approve(proposal))).toBe(200);
    expect(await query()).toContain("当前读回 37");
    expect(await post({ action: "restore", id: proposal.id })).toBe(200);
    const restoration = latest();
    expect(await query()).toContain(restoration.id);
    expect(store.get("dots", dot.id)?.patrolIntervalMin).toBe(37);
    expect(await post(approve(restoration))).toBe(200);
    expect(await query()).toContain("当前读回 继承全局值");
    expect(inputs).toHaveLength(1);
    await run({ field: patrol }, "config_read");
    expect(inputs.at(-1)).not.toContain(proposal.id);
    expect(inputs.at(-1)).not.toContain(restoration.id);
    expect(inputs.at(-1)).not.toMatch(/当前读回 (37|继承全局值)|需要恢复时在主控生成恢复提议/);
  });

  it("S10 只接受本人本条消息里唯一的回执编号，不能取自历史或工具猜测", async () => {
    const { grant, run, latest, send, faux, dot, contexts } = await setup();
    await grant(patrol);
    await run({ field: patrol, value: 37 });
    const op = latest();
    for (const text of ["查回执", "核对 " + op.id + " 和 " + crypto.randomUUID(), "查看 " + crypto.randomUUID()]) {
      faux.setResponses([call("config_receipt", { field: patrol, id: op.id })]);
      await send(undefined, address, text);
      await runtime.drain();
      expect(contexts.read(dot.id, address).messages.at(-1)?.text).toContain("无法执行");
    }
    expect(await run({ field: patrol, id: op.id }, "config_receipt")).toContain("尚未批准");
  });

  it("S10 多字段、其他浏览器和重新授权都不能隐式复用原操作", async () => {
    const { run, grant, send, inputs, h, contexts, dot, latest, post, service } = await setup();
    await grant(patrol);
    await run({ field: patrol, value: 37 });
    const op = latest();
    const ambiguous = async (cookie?: string) => {
      await send(cookie, address, "刚才的配置修改生效了吗？");
      await runtime.drain();
      const text = contexts.read(dot.id, address).messages.at(-1)?.text;
      expect(text).toContain("无法唯一确定");
      expect(text).not.toContain(op.id);
    };
    await ambiguous(await pair(h));
    await grant(global);
    await ambiguous();
    await post({ action: "revoke", id: service.view().grants.find(g => g.field === global)!.id });
    await grant(patrol);
    await ambiguous();
    expect(inputs).toHaveLength(1);
    expect(service.view().operations).toHaveLength(1);
  });

  it("T51 排队诊断后要求改同名助手，先核对目标，模型、消息和审计没有其他项目或密钥", async () => {
    const { projector, order, grant, service, inputs, faux, send, dot, store, contexts, h } = await setup();
    const ws = fx.workspace();
    const selected = { ...dot, name: "开发助手" };
    projector.upsert("projects", fx.project());
    projector.upsert("projects", fx.project({ id: "other-project", name: "foreign-project", rootPath: "/foreign-root" }));
    projector.upsert("workspaces", ws);
    projector.upsert("dots", selected);
    projector.upsert("dots", fx.dot({ id: "other", name: selected.name, projectIds: ["other-project"], currentSessionId: null,
      model: { ...dot.model!, apiKeySecret: "foreign-key-ref" }, charter: "foreign-charter", patrolIntervalMin: 47 }));
    const managed = { ...order.managed!, agentId: "ag_1",
      scope: { kind: "project" as const, projectId: ws.projectId, workspaceId: ws.id } };
    projector.upsert("workOrders", { ...order, managed });
    const executionSessionId = managedBinding(store, selected, address)!.sessionId;
    projector.upsert("workOrders", { ...order, managed: { ...managed, executionSessionId } });
    projector.upsert("agents", fx.agent({ id: "writer", title: "foreign-writer", status: "running", preset: "workspace_write" }));
    projector.upsert("agents", fx.agent({ workOrderId: order.id, preset: "workspace_write", pendingIntent: "start" }));
    const baseline = store.settings();
    const ask = async (text: string) => {
      await send(undefined, address, text);
      await runtime.drain();
      return contexts.read(dot.id, address).messages.at(-1)?.text;
    };
    faux.setResponses([call("queue_diagnose", {}), call("config_read", { field: patrol })]);
    expect(await ask("为什么这么慢？")).toContain("等待工作区写锁");
    expect(store.get("agents", "ag_1")?.queuedReason).toBe("write_lock");
    expect(inputs[0]).not.toContain("config_read");
    expect(await grant(patrol)).toBe(200);
    expect(await ask("只查本单巡检间隔的来源")).toContain("继承全局");
    expect(await ask("把开发助手的巡检改为 30 分钟")).toContain("请先确认");
    expect(inputs).toHaveLength(2);
    expect(JSON.stringify(inputs)).not.toContain("config_propose");
    const view = await h.request("GET", path);
    expect(view.status).toBe(200);
    expect(service.view().operations).toEqual([]);
    expect(db.all("SELECT * FROM config_changes")).toEqual([]);
    expect(db.all("SELECT * FROM command_receipts WHERE command_type IN ('dot.update','settings.update')")).toEqual([]);
    expect(store.get("dots", dot.id)?.patrolIntervalMin).toBeNull();
    expect(store.get("dots", "other")?.patrolIntervalMin).toBe(47);
    expect(store.settings()).toEqual(baseline);
    expect(JSON.stringify([inputs, await view.json(), contexts.read(dot.id, address), store.eventsAfter(0, 100),
      db.all("SELECT * FROM command_receipts")])).not.toMatch(/foreign-|private-vault-test-only|legacy-secret/);
  });

  it("诊断只采用本单调度记录，不需要字段授权，也不能借已授字段创建提议", async () => {
    const { projector, order, run, grant, service, inputs, faux, send, dot, store } = await setup();
    const ws = fx.workspace();
    projector.upsert("projects", fx.project());
    projector.upsert("workspaces", ws);
    const managed = { ...order.managed!, agentId: "ag_1",
      scope: { kind: "project" as const, projectId: ws.projectId, workspaceId: ws.id } };
    projector.upsert("workOrders", { ...order, managed });
    const executionSessionId = managedBinding(store, dot, address)!.sessionId;
    projector.upsert("workOrders", { ...order, managed: { ...managed, executionSessionId } });
    // Each accepted command reschedules the queue. Let the scheduler derive the reason
    // from a real competing writer rather than pre-populating queuedReason.
    projector.upsert("agents", fx.agent({ id: "lock-holder", status: "running", preset: "workspace_write" }));
    const agent = fx.agent({ workOrderId: order.id, title: "private-agent", preset: "workspace_write", pendingIntent: "start" });
    projector.upsert("agents", agent);
    expect(await run({}, "queue_diagnose")).toContain("等待工作区写锁");
    expect(store.get("agents", agent.id)).toMatchObject({ status: "queued", queuedReason: "write_lock" });
    expect(inputs.at(-1)).not.toMatch(/private-agent|config_propose|foreign-secret/);
    expect(await run({ agentId: agent.id }, "queue_diagnose")).toContain("无法执行");
    projector.upsert("agents", { ...agent, workOrderId: "other", status: "idle", pendingIntent: null });
    expect(await run({}, "queue_diagnose")).toContain("没有可核对");
    expect(await grant(patrol)).toBe(200);
    faux.setResponses([call("config_propose", { field: patrol, value: 30 })]);
    await send(undefined, address, "为什么这么慢？");
    await runtime.drain();
    expect(inputs.at(-1)).toContain("queue_diagnose");
    expect(inputs.at(-1)).not.toContain("config_propose");
    expect(service.view().operations).toEqual([]);
  });

  it("只查和诊断仍可读授权字段，只有本人明确指定的字段和值才允许提议", async () => {
    const { send, inputs, faux, grant, service, latest } = await setup();
    await grant(patrol);
    faux.setResponses([call("config_read", { field: patrol })]);
    await send(undefined, address, "只查巡检间隔");
    await runtime.drain();
    expect(inputs.at(-1)).toContain("config_read");
    expect(inputs.at(-1)).not.toContain("config_propose");
    for (const text of ["任务一直卡住，是什么原因", "不要把巡检间隔改为 30 分钟", "把巡检间隔改为 30 分钟会如何？", "同名助手改为 30 分钟"]) {
      faux.setResponses([call("config_propose", { field: patrol, value: 30 })]);
      await send(undefined, address, text);
      await runtime.drain();
      expect(inputs.at(-1)).not.toContain("config_propose");
    }
    expect(service.view().operations).toEqual([]);
    for (const value of [29, 30]) {
      faux.setResponses([call("config_propose", { field: patrol, value })]);
      await send(undefined, address, "请把巡检间隔改为 30 分钟");
      await runtime.drain();
      expect(inputs.at(-1)).toContain("config_propose");
      if (value === 29) expect(service.view().operations).toEqual([]);
    }
    expect(latest()).toMatchObject({ field: patrol, after: 30, status: "pending" });
  });

  it("沿用默认巡检已满足目标时不创建对象覆盖", async () => {
    const { run, grant, service, store } = await setup();
    await grant(patrol);
    expect(await run({ field: patrol, value: 15 })).toContain("没有差异");
    expect(service.view().operations).toEqual([]);
    expect(store.get("dots", "dot_1")?.patrolIntervalMin).toBeNull();
  });

  it("仅向选中会话开放指定字段，模型夹带字段或普通批准不能写配置", async () => {
    const { h, grant, post, inputs, service, store, run, opts } = await setup();
    expect((await h.request("GET", path, { cookie: null })).status).toBe(401);
    const args = { field: patrol, value: 30 };
    await run(args);
    expect(inputs[0]).not.toContain("config_propose");
    expect(service.view().grants).toEqual([]);
    opts.compatible = false;
    expect(await grant(patrol)).toBe(403);
    opts.compatible = true;
    expect(await grant(patrol)).toBe(200);
    expect(await run({ field: patrol }, "config_read")).toContain("继承全局");
    expect(inputs.at(-1)).not.toContain(global);
    await run({ ...args, approval: false });
    await run({ field: global, value: 9 });
    await run({ ...args, dotId: "other" });
    await run({ field: "secrets", value: 1 });
    await run(args, "config_propose", await pair(h));
    expect(inputs.at(-1)).not.toContain("config_propose");
    expect(await post({ action: "approve", approved: true })).toBe(400);
    expect(service.view().operations).toEqual([]);
    expect(store.get("dots", "dot_1")?.patrolIntervalMin).toBeNull();
    expect(JSON.stringify([inputs, service.view()])).not.toMatch(/foreign-secret|legacy-secret|private-vault-test-only/);
  });

  it("回执限原任务、版本、会话和字段，重新授权后能核实旧操作与现值的差异", async () => {
    const { grant, post, run, latest, change, service, order, projector, h } = await setup();
    await grant(patrol);
    await run({ field: patrol, value: 27 });
    const op = latest();
    const query = { id: op.id, field: patrol };
    expect(await run(query, "config_receipt")).toContain("尚未批准");
    expect(await post(approve(op))).toBe(200);
    expect(await run(query, "config_receipt")).toContain("当前配置与写后版本一致");
    await post({ action: "revoke", id: service.view().grants[0]!.id });
    expect(await run(query, "config_receipt")).toContain("无法执行");
    await grant(global);
    expect(await run({ ...query, field: global }, "config_receipt")).toContain("无法执行");
    const other = { workOrderId: "wo_2", revision: 1 };
    projector.upsert("workOrders", { ...order, id: other.workOrderId });
    expect(await post({ action: "grant", ...other, field: patrol })).toBe(200);
    expect(await run(query, "config_receipt", h.cookie, other)).toContain("无法执行");
    await grant(patrol);
    await change({ type: "dot.update", payload: { dotId: "dot_1", patrolIntervalMin: 35 } });
    expect(await run(query, "config_receipt")).toMatch(/已保存.*提议值 27.*当前读回 35.*不一致/);
    projector.upsert("workOrders", { ...order, managed: { ...order.managed!, revision: 2 } });
    const next = { ...address, revision: 2 };
    expect(await post({ action: "grant", ...next, field: patrol })).toBe(200);
    expect(await run(query, "config_receipt", h.cookie, next)).toContain("无法执行");
  });

  it("读取、提议和回执不进入后续模型历史，撤销前后都保留用户可见的结果", async () => {
    const { grant, run, latest, inputs, post, service, faux, send } = await setup();
    await grant(patrol);
    expect(await run({ field: patrol }, "config_read")).toContain("生效值 15");
    await run({ field: patrol, value: 26 });
    const op = latest();
    expect(await run({ field: patrol, id: op.id }, "config_receipt")).toContain("提议值 26");
    await post({ action: "revoke", id: service.view().grants[0]!.id });
    faux.setResponses([fauxAssistantMessage("正常回复"), fauxAssistantMessage("继续")]);
    await send();
    await runtime.drain();
    await send();
    await runtime.drain();
    expect(inputs.at(-1)).toContain("正常回复");
    expect(JSON.stringify(inputs)).not.toContain(op.id);
    expect(JSON.stringify(inputs)).not.toMatch(/生效值 15|提议值 26|已生成提议/);
    expect(inputs.at(-1)).not.toMatch(/config_receipt|config_read|config_propose/);
  });

  it("外部执行器、远程来源任务、旧授权代次和跨会话审批均无效", async () => {
    const { h, grant, run, projector, dot, order, post, latest, store } = await setup();
    projector.upsert("dots", { ...dot, brain: { kind: "codex", runtimeId: "external", model: null,
      effort: null, contextWindow: null, readOnlyCommandsAck: true } });
    expect(await grant(patrol)).toBe(403);
    projector.upsert("dots", dot);
    projector.upsert("workOrders", { ...order, managed: { ...order.managed!, originPermits: ["cmd:console:remote"] } });
    expect(await grant(patrol)).toBe(403);
    projector.upsert("workOrders", order);
    expect(await grant(patrol)).toBe(200);
    await run({ field: patrol, value: 30 });
    const op = approve(latest());
    expect(await post(op, await pair(h))).toBe(409);
    projector.upsert("dots", { ...dot, contextGeneration: 2 });
    expect(await post(op)).toBe(409);
    expect(store.get("dots", dot.id)?.patrolIntervalMin).toBeNull();
  });

  it("模拟时钟核对巡检，重复批准只消费一次，重启后读回并重新批准恢复继承", async () => {
    const { run, grant, post, latest, store, clock, projector, restart, service, change } = await setup();
    expect(await grant(patrol)).toBe(200);
    await run({ field: patrol, value: 30 });
    const op = latest();
    expect(op).toMatchObject({ before: null, after: 30, effectiveBefore: 15, status: "pending" });
    expect(restart().view().operations[0]?.status).toBe("conflict");
    expect((await Promise.all([post(approve(op)), post(approve(op))])).sort()).toEqual([200, 409]);
    expect(restart().view().operations[0]).toMatchObject({ status: "saved", verified: true, runtime: "waiting" });
    const due = (min: number) => {
      const dot = store.get("dots", "dot_1")!;
      return patrolDueAt(store, dot, clock.nowMs() + min * 60_000, 15,
        ms => service.observePatrol(dot.id, ms / 60_000, dot.patrolIntervalMin == null));
    };
    expect(due(29)).toBe("没有运行中的 Agent");
    expect(latest().runtime).toBe("waiting");
    expect(store.get("dots", "other")?.patrolIntervalMin).toBeNull();
    expect(store.settings().patrol.intervalMin).toBe(15);
    await run({ field: patrol, value: 30 });
    expect(service.view().operations).toHaveLength(1);
    projector.upsert("agents", fx.agent({ status: "running", runningSince: clock.now() }));

    expect(due(29)).toBe("还没到巡检时间");
    expect(due(30)).toHaveProperty("agents");
    expect(latest().runtime).toBe("matched");
    expect(await post({ action: "restore", id: op.id })).toBe(200);
    expect(store.get("dots", "dot_1")?.patrolIntervalMin).toBe(30);
    expect(latest()).toMatchObject({ after: null, restoreOf: op.id });
    expect(await post(approve(latest()))).toBe(200);
    expect(store.get("dots", "dot_1")?.patrolIntervalMin).toBeNull();
    expect(latest().runtime).toBe("waiting");
    service.observePatrol("dot_1", 90, true);
    expect(latest()).toMatchObject({ status: "saved", verified: true, runtime: "mismatch" });
    due(15);
    expect(latest().runtime).toBe("matched");
    await change({ type: "settings.update", payload: { patch: { patrol: { intervalMin: 20 } } } });
    expect(store.settings().patrol.intervalMin).toBe(20);
    expect(await post({ action: "restore", id: op.id })).toBe(409);
  });

  it("全局并发需要独立验证，拒绝篡改、过期、重放，保留运行中 Agent", async () => {
    const { run, grant, post, latest, store, projector, opts, clock, inputs } = await setup();
    await grant(global);
    await run({ field: global, value: 1 });
    const op = approve(latest());
    expect(await post(op)).toBe(403);
    expect(await post({ ...op, passphrase: "wrong" })).toBe(403);
    expect(await post({ ...op, passphrase, value: 4 })).toBe(400);
    expect(await post({ ...op, passphrase, digest: "a".repeat(64) })).toBe(409);
    opts.verification = async () => { clock.advance(180_001); };
    expect(await post({ ...op, passphrase })).toBe(409);
    expect(latest().status).toBe("expired");
    expect(store.settings().maxConcurrentAgents).toBe(6);
    opts.verification = async () => {};
    await run({ field: global, value: 1 });
    const next = { ...approve(latest()), passphrase };
    for (const id of ["active-1", "active-2"]) projector.upsert("agents", fx.agent({ id, status: "running" }));
    expect(await post(next)).toBe(200);
    expect(await post(next)).toBe(409);
    expect(latest()).toMatchObject({ status: "saved", verified: true });
    expect(latest().runtime).toBe("waiting");
    expect(store.settings().maxConcurrentAgents).toBe(1);
    expect(store.count("agents", { status: "running" })).toBe(2);
    projector.upsert("projects", fx.project());
    projector.upsert("workspaces", fx.workspace());
    projector.upsert("agents", fx.agent({ id: "waiting-3", pendingIntent: "start" }));
    await run({ field: global }, "config_read");
    expect(store.get("agents", "waiting-3")?.queuedReason).toBe("concurrency");
    expect(latest().runtime).toBe("matched");
    expect(JSON.stringify([inputs, db.all("SELECT * FROM config_changes")])).not.toContain(passphrase);
  });

  for (const [field, before, after] of [
    ["workspace.initTimeoutMin", 15, 20], ["workspace.checkTimeoutMin", 10, 12],
    ["maxConcurrentHostAgents", 1, 2], ["info.maxConcurrent", 3, 2],
    ["info.maxQueuedPerDot", 5, 7], ["patrol.intervalMin", 15, 20],
  ] as const) {
    it(field + " 只改获准字段，保存与恢复分别核验本人，回读后拒绝重放", async () => {
      const { run, grant, change, post, latest, service, store, inputs } = await setup();
      await change({ type: "settings.update", payload: { patch: {
        info: { webRequiresApproval: true, model: { provider: "faux", modelId: "m", apiKeySecret: "private-model" } },
        patrol: { stallPatrols: 8 },
      } } });
      const original = store.settings();
      expect(await grant(field)).toBe(200);
      expect(await run({ field }, "config_read")).toContain("生效值 " + before + "，来源为全局设置");
      expect(inputs.at(-1)).toContain(field);
      expect(inputs.at(-1)).not.toContain(global);
      expect(await run({ field, value: before })).toContain("没有差异");
      expect(await run({ field, value: null })).toContain("无法执行");
      expect(service.view().operations).toHaveLength(0);
      expect(await run({ field, value: after })).toContain("已生成提议");
      const op = latest();
      expect(op).toMatchObject({ field, before, after, status: "pending" });
      expect(await post(approve(op))).toBe(403);
      expect(await post({ ...approve(op), passphrase: "wrong" })).toBe(403);
      expect(store.settings()).toEqual(original);
      expect(await post({ ...approve(op), passphrase })).toBe(200);
      expect(await post({ ...approve(op), passphrase })).toBe(409);
      const expected = structuredClone(original);
      switch (field) {
        case "workspace.initTimeoutMin": expected.workspace.initTimeoutMin = after; break;
        case "workspace.checkTimeoutMin": expected.workspace.checkTimeoutMin = after; break;
        case "maxConcurrentHostAgents": expected.maxConcurrentHostAgents = after; break;
        case "info.maxConcurrent": expected.info.maxConcurrent = after; break;
        case "info.maxQueuedPerDot": expected.info.maxQueuedPerDot = after; break;
        case "patrol.intervalMin": expected.patrol.intervalMin = after; break;
      }
      expect(store.settings()).toEqual(expected);
      expect(latest()).toMatchObject({ status: "saved", verified: true });
      expect(await run({ field, id: op.id }, "config_receipt")).toContain("当前读回 " + after);
      expect(await post({ action: "restore", id: op.id })).toBe(200);
      const restore = latest();
      expect(restore).toMatchObject({ field, before: after, after: before, restoreOf: op.id, status: "pending" });
      expect(await post(approve(restore))).toBe(403);
      expect(await post({ ...approve(restore), digest: op.digest, passphrase })).toBe(409);
      expect(store.settings()).toEqual(expected);
      expect(await post({ ...approve(restore), passphrase })).toBe(200);
      expect(store.settings()).toEqual(original);
      expect(JSON.stringify([inputs, service.view(), db.all("SELECT * FROM config_changes")]))
        .not.toMatch(/private-model|foreign-secret|private-vault-test-only/);
    });
  }

  for (const kind of ["init", "check"] as const) {
    it("S11 " + kind + " 默认超时只在新提议采用时核销，非整数原值或超限不得代改", async () => {
      const { run, grant, post, latest, change, projector, service } = await setup();
      const field = kind === "init" ? "workspace.initTimeoutMin" : "workspace.checkTimeoutMin";
      const project = fx.project();
      projector.upsert("projects", project);
      const propose = (timeoutSec?: number) => change({ type: "command_config.propose", payload: {
        projectId: project.id, kind, name: "noop", commandLine: "echo ok", timeoutSec, replaces: null,
      } });
      await change({ type: "settings.update", payload: { patch: { workspace: { [kind + "TimeoutMin"]: 1.5 } } } });
      expect(await grant(field)).toBe(200);
      await run({ field, value: 20 });
      expect(service.view().operations).toHaveLength(0);
      await change({ type: "settings.update", payload: { patch: { workspace: { [kind + "TimeoutMin"]: 11 } } } });
      expect(await grant(field)).toBe(200);
      await run({ field, value: 1441 });
      expect(service.view().operations).toHaveLength(0);
      await propose();
      await run({ field, value: 1440 });
      expect(await post({ ...approve(latest()), passphrase })).toBe(200);
      await propose(240);
      expect(latest().runtime).toBe("waiting");
      await propose();
      expect(latest().runtime).toBe("matched");
    });
  }

  for (const [key, before, after] of [
    ["maxModelRequests", 25, 1], ["maxToolCalls", 50, 1], ["maxPages", 20, 0],
    ["maxCharsRead", 500_000, 1], ["maxInputTokens", 1_500_000, 1], ["resultMaxChars", 8000, 1],
  ] as const) {
    const field = `info.${key}` as const;
    it(field + " 单字段调至下限再恢复，只核验新登记任务的限额，保留联网审批", async () => {
      const { run, grant, change, post, latest, service, store, projector, inputs } = await setup();
      await change({ type: "settings.update", payload: { patch: { info: {
        webRequiresApproval: true, model: { provider: "faux", modelId: "m", apiKeySecret: "private-model" },
      } } } });
      const original = store.settings();
      const start = async (dedupeKey: string, mode: "web" | "local" = "web") => {
        await change({ type: "info.start", payload: {
          dotId: "dot_1", mode, question: "核对资料", workspaceIds: [], paths: [], workOrderId: null, dedupeKey,
        } });
        return store.find("infoTasks", { dedupeKey })[0]!;
      };
      const old = await start("old");
      expect(old.limits[key]).toBe(before);
      expect(await grant(field)).toBe(200);
      expect(await run({ field }, "config_read")).toContain("最小值 " + after);
      expect(inputs.at(-1)).not.toContain("info.webRequiresApproval");
      for (const value of [after - 1, 1.5, null]) expect(await run({ field, value })).toContain("无法执行");
      expect(await run({ field, value: after, webRequiresApproval: false })).toContain("无法执行");
      expect(service.view().operations).toHaveLength(0);
      expect(await run({ field, value: after })).toContain("已生成提议");
      const op = latest();
      expect(op).toMatchObject({ field, before, after, status: "pending" });
      expect(await post(approve(op))).toBe(403);
      expect(await post({ ...approve(op), passphrase: "wrong" })).toBe(403);
      expect(store.settings()).toEqual(original);
      expect(await post({ ...approve(op), passphrase })).toBe(200);
      expect(await post({ ...approve(op), passphrase })).toBe(409);
      expect(store.settings()).toEqual({ ...original, info: { ...original.info, [key]: after } });
      expect(latest()).toMatchObject({ status: "saved", verified: true, runtime: "waiting" });
      expect(await start("old")).toMatchObject({ id: old.id, limits: old.limits });
      if (key === "maxPages") {
        projector.upsert("projects", fx.project());
        projector.upsert("workspaces", fx.workspace());
        await start("local", "local");
      }
      expect(latest().runtime).toBe("waiting");
      expect(await run({ field, id: op.id }, "config_receipt")).toContain("等待新建");
      const next = await start("next");
      expect(next).toMatchObject({ status: "awaiting_approval", limits: { ...old.limits, [key]: after } });
      expect(latest().runtime).toBe("matched");
      expect(await run({ field, id: op.id }, "config_receipt")).toContain("已采用新限额");
      expect(await post({ action: "restore", id: op.id })).toBe(200);
      const restore = latest();
      expect(restore).toMatchObject({ field, before: after, after: before, restoreOf: op.id });
      expect(await post(approve(restore))).toBe(403);
      expect(await post({ ...approve(restore), passphrase })).toBe(200);
      expect(store.settings()).toEqual(original);
      expect(latest().runtime).toBe("waiting");
      expect(store.get("infoTasks", next.id)?.limits[key]).toBe(after);
      expect((await start("restored")).limits).toEqual(old.limits);
      expect(latest().runtime).toBe("matched");
      expect(JSON.stringify([inputs, service.view(), db.all("SELECT * FROM config_changes")]))
        .not.toMatch(/private-model|foreign-secret|private-vault-test-only/);
    });
  }

  it("原有数值字段同时授权时只有网页抓取允许 0，恢复能写回原有零值", async () => {
    const { change, grant, run, latest, service, post, store } = await setup();
    await change({ type: "settings.update", payload: { patch: { info: { maxPages: 0 } } } });
    for (const field of ORIGINAL_CONFIG_FIELDS) expect(await grant(field)).toBe(200);
    for (const field of ORIGINAL_CONFIG_FIELDS) {
      if (field !== "info.maxPages") expect(await run({ field, value: 0 })).toContain("无法执行");
    }
    expect(service.view().operations).toHaveLength(0);
    await run({ field: "info.maxPages", value: 4 });
    const op = latest();
    expect(await post({ ...approve(op), passphrase })).toBe(200);
    expect(await post({ action: "restore", id: op.id })).toBe(200);
    expect(latest()).toMatchObject({ before: 4, after: 0, effectiveAfter: 0 });
    expect(await post({ ...approve(latest()), passphrase })).toBe(200);
    expect(store.settings().info.maxPages).toBe(0);
  });

  it("信息搜集下调并发后按新名额调度，恢复时重新调度队列", async () => {
    const { run, grant, latest, post, store, projector } = await setup();
    const field = "info.maxConcurrent";
    await grant(field);
    await run({ field, value: 1 });
    const op = latest();
    for (const id of ["a", "b", "c", "d"]) projector.upsert("infoTasks", fx.infoTask({ id }));
    expect(await post({ ...approve(op), passphrase })).toBe(200);
    expect(store.count("infoTasks", { status: "running" })).toBe(1);
    expect(store.count("infoTasks", { status: "queued" })).toBe(3);
    expect(await post({ action: "restore", id: op.id })).toBe(200);
    expect(await post({ ...approve(latest()), passphrase })).toBe(200);
    expect(store.count("infoTasks", { status: "running" })).toBe(3);
    expect(store.count("infoTasks", { status: "queued" })).toBe(1);
  });

  it("全局巡检只影响继承者，跨项目缓存冲突不回显对象，口令验证期间变化也需拦截", async () => {
    const { run, grant, latest, post, store, projector, service, opts, dot } = await setup();
    const field = "patrol.intervalMin";
    const other = fx.dot({ id: "other", name: "other-secret", currentSessionId: null,
      model: { ...dot.model!, provider: "openai", apiKeySecret: "private-model" } });
    projector.upsert("dots", other);
    await grant(field);
    expect(await run({ field, value: 4 })).toContain("无法执行");
    const denied = await run({ field, value: 30 });
    expect(denied).toContain("缓存约束");
    expect(denied).not.toMatch(/other-secret|private-model|openai/);
    expect(service.view().operations).toHaveLength(0);
    projector.upsert("dots", { ...other, patrolIntervalMin: 10 });
    await run({ field, value: 30 });
    opts.verification = async () => { projector.upsert("dots", other); };
    expect(await post({ ...approve(latest()), passphrase })).toBe(409);
    expect(store.settings().patrol.intervalMin).toBe(15);
    opts.verification = async () => {};
    projector.upsert("dots", { ...other, patrolIntervalMin: 10 });
    await run({ field, value: 25 });
    expect(await post({ ...approve(latest()), passphrase })).toBe(200);
    expect(store.settings().patrol.intervalMin).toBe(25);
    expect(store.get("dots", dot.id)?.patrolIntervalMin).toBeNull();
    expect(store.get("dots", other.id)?.patrolIntervalMin).toBe(10);
  });

  it("全局巡检预览防止继承范围改后改回，Claude 外部大脑仍受缓存约束", async () => {
    const { run, grant, latest, post, store, projector, change } = await setup();
    const field = "patrol.intervalMin";
    await grant(field);
    await run({ field, value: 25 });
    const old = latest();
    for (const patrolIntervalMin of [10, null]) {
      await change({ type: "dot.update", payload: { dotId: "other", patrolIntervalMin } });
    }
    expect(await post({ ...approve(old), passphrase })).toBe(409);
    projector.upsert("dots", fx.dot({ id: "other", model: null, currentSessionId: null,
      brain: { kind: "claude", runtimeId: "external", model: null, effort: null, contextWindow: null, readOnlyCommandsAck: false } }));
    expect(await run({ field, value: 56 })).toContain("缓存约束");
    expect(store.settings().patrol.intervalMin).toBe(15);
  });

  it("字段授权不能当作对象补丁，验证期间配置改后改回也不提交，写后版本变化拒绝恢复", async () => {
    const { grant, run, post, latest, change, store, service, opts } = await setup();
    const field = "info.maxQueuedPerDot";
    await grant(field);
    const invalid: Parameters<typeof fauxToolCall>[1][] = [
      { field, value: 0 }, { field, value: 1.5 }, { field, value: { maxQueuedPerDot: 6 } },
      { field, value: 7, webRequiresApproval: false }, { field: "info.maxConcurrent", value: 1 },
      { field: "info.webRequiresApproval", value: false }, { field: "info.model.apiKeySecret", value: 1 },
    ];
    for (const args of invalid) expect(await run(args)).toContain("无法执行");
    expect(service.view().operations).toHaveLength(0);
    await run({ field, value: 7 });
    const update = (n: number) => change({ type: "settings.update", payload: { patch: { info: { maxQueuedPerDot: n } } } });
    opts.verification = async () => { await update(4); await update(5); };
    expect(await post({ ...approve(latest()), passphrase })).toBe(409);
    expect(store.settings().info.maxQueuedPerDot).toBe(5);
    opts.verification = async () => {};
    await run({ field, value: 7 });
    const op = latest();
    expect(await post({ ...approve(op), passphrase })).toBe(200);
    await update(6);
    await update(7);
    expect(latest()).toMatchObject({ status: "saved", verified: false });
    expect(await post({ action: "restore", id: op.id })).toBe(409);
  });

  it("配置改后改回、拒绝、授权代次或任务版本变化均要求重新预览", async () => {
    const { run, grant, post, latest, store, change, projector, order, service } = await setup();
    await grant(patrol);
    const propose = async () => { await run({ field: patrol, value: 28 }); return approve(latest()); };
    const aba = await propose();
    for (const patrolIntervalMin of [25, null]) await change({ type: "dot.update", payload: { dotId: "dot_1", patrolIntervalMin } });
    expect(await post(aba)).toBe(409);
    const rejected = await propose();
    expect(await post({ action: "reject", id: rejected.id })).toBe(200);
    expect(await post(rejected)).toBe(409);
    const revoked = await propose();
    await post({ action: "revoke", id: service.view().grants[0]!.id });
    await grant(patrol);
    expect(await post(revoked)).toBe(409);
    const stale = await propose();
    projector.upsert("workOrders", { ...order, managed: { ...order.managed!, revision: 2 } });
    expect(await post(stale)).toBe(409);
    expect(store.get("dots", "dot_1")?.patrolIntervalMin).toBeNull();
  });

  it("排队期间授权不回溯，后续撤销配对也使验证失效", async () => {
    const { grant, send, faux, service, run, latest, post, opts, sessions, store } = await setup();
    const gate = new Gate();
    faux.setResponses([gated(gate, fauxAssistantMessage("ok")), call("config_propose", { field: global, value: 3 })]);
    await send();
    await gate.entered;
    await send(undefined, address, "把全局并发设为 3");
    await grant(global);
    gate.open();
    await runtime.drain();
    expect(service.view().operations).toEqual([]);
    await run({ field: global, value: 3 });
    opts.verification = async () => { sessions.rows.clear(); };
    expect(await post({ ...approve(latest()), passphrase })).toBe(409);
    expect(store.settings().maxConcurrentAgents).toBe(6);
  });

  it("关闭数据库后从原操作编号对账，旧会话的提议不能继续批准", async () => {
    const dir = mkdtempSync(join(tmpdir(), "config-owner-"));
    try {
      const file = join(dir, "state.sqlite");
      const first = await setup(file);
      await first.grant(global);
      await first.run({ field: global, value: 2 });
      const op = approve(first.latest());
      expect(await first.post({ ...op, passphrase })).toBe(200);
      await first.run({ field: global, value: 4 });
      const pending = approve(first.latest());
      await runtime.stop();
      db.close();
      const second = await setup(file);
      const response = await second.h.request("GET", path + "/" + op.id);
      expect(await response.json()).toMatchObject({ status: "saved", verified: true, after: 2 });
      expect(await second.post({ ...pending, passphrase })).toBe(409);
      expect(second.service.view().grants).toEqual([]);
      expect(second.store.settings().maxConcurrentAgents).toBe(2);
    } finally {
      await runtime.stop();
      db.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("事务中断回滚，写后值不一致不能报告生效或覆盖后续配置", async () => {
    const { grant, run, latest, post, store, change } = await setup();
    await grant(patrol);
    await run({ field: patrol, value: 25 });
    const op = approve(latest());
    db.exec("CREATE TEMP TRIGGER reject_save BEFORE INSERT ON command_receipts BEGIN SELECT RAISE(ABORT,'offline'); END");
    expect(await post(op)).toBe(409);
    expect(latest().status).toBe("pending");
    expect(store.get("dots", "dot_1")?.patrolIntervalMin).toBeNull();
    db.exec("DROP TRIGGER reject_save");
    expect(await post(op)).toBe(200);
    await change({ type: "dot.update", payload: { dotId: "dot_1", patrolIntervalMin: 35 } });
    expect(latest()).toMatchObject({ status: "saved", verified: false });
    expect(await post({ action: "restore", id: op.id })).toBe(409);
    expect(store.get("dots", "dot_1")?.patrolIntervalMin).toBe(35);
  });
});

describe("分项授权与外部 Agent 方案", () => {
  it("数字、布尔、可空预算与枚举均核对原文，批准后逐项读回和恢复", async () => {
    const { grant, run, post, latest, store, inputs, service } = await setup();
    for (const [field, value] of [
      ["notify.scheduleFired", true], ["usage.warnFraction", 0.75], ["budget.totalDailyUsd", 2.5],
      ["dotBrain.claudeCacheTtl", "5m"], ["executor.steerMergeWindowMs", 0], ["info.webRequiresApproval", true],
    ] as const) {
      const before = store.settings();
      expect(await grant(field)).toBe(200);
      expect(await run({ field, value })).toContain("已生成提议");
      expect(latest()).toMatchObject({ field, after: value, status: "pending" });
      expect(await post(approve(latest()))).toBe(403);
      expect(await post({ ...approve(latest()), passphrase })).toBe(200);
      expect(latest()).toMatchObject({ status: "saved", verified: true });
      expect(latest().runtime).toBeUndefined();
      expect(await post({ action: "restore", id: latest().id })).toBe(200);
      expect(await post({ ...approve(latest()), passphrase })).toBe(200);
      expect(store.settings()).toEqual(before);
    }
    expect(JSON.stringify([inputs, service.view()])).not.toContain(passphrase);
  });

  it("只有同一配对会话可领回，受众、客户端、时效、撤销和单次消费都受限", async () => {
    const { h, clock, clients } = await setup();
    const other = await pair(h);
    const receive = (body: unknown, cookie = h.cookie) => h.request("POST", path + "/receive", { cookie, body });
    const draft = { platform: "qq", botId: "1234567" };
    const deliver = (token: string, body: unknown, route = "/api/v1/config-drafts") =>
      h.request("POST", route, { cookie: null, origin: null, headers: { Authorization: "Bearer " + token }, body });
    const listen = { action: "open", tokenId: "operate", destination: "qq" };
    expect((await deliver("operate", draft)).status).toBe(403);
    expect((await receive({ ...listen, tokenId: "read" })).status).toBe(403);
    const open = await receive(listen);
    expect(open.status).toBe(200);
    const { id, expires } = await open.json() as DraftWindow;
    expect((await receive({ ...listen, destination: "settings" })).status).toBe(409);
    expect((await receive(listen, other)).status).toBe(409);
    expect((await deliver("read", draft)).status).toBe(403);
    expect((await deliver("admin", draft)).status).toBe(403);
    expect((await deliver("operate", { field: global, value: 8 })).status).toBe(403);
    expect((await deliver("operate", { ...draft, credential: "should-not-appear" })).status).toBe(400);
    expect((await deliver("admin", listen, path + "/receive")).status).toBe(403);
    expect((await deliver("admin", { action: "preview", edit: { field: global, value: 4 } }, path + "/import")).status).toBe(403);
    expect(await (await deliver("operate", draft)).json()).toEqual({ received: true });
    expect((await deliver("operate", draft)).status).toBe(403);
    clock.advance(1000);
    expect(await (await receive(listen)).json()).toEqual({ id, expires });
    expect((await receive({ action: "take", id }, other)).status).toBe(403);
    expect(await (await receive({ action: "take", id })).json()).toMatchObject({ id, draft });
    expect((await receive({ action: "take", id })).status).toBe(403);
    const general = await (await receive({ ...listen, destination: "settings" })).json() as DraftWindow;
    const edit = { field: "notify.budget", value: false };
    expect((await deliver("operate", draft)).status).toBe(403);
    expect(await (await deliver("operate", edit)).json()).toEqual({ received: true });
    expect(await (await receive({ action: "take", id: general.id })).json()).toMatchObject({ draft: edit });
    const second = await (await receive(listen)).json() as DraftWindow;
    clock.advance(180_001);
    expect((await deliver("operate", draft)).status).toBe(403);
    expect((await receive({ action: "take", id: second.id })).status).toBe(403);
    const third = await (await receive(listen)).json() as DraftWindow;
    expect((await deliver("operate", draft)).status).toBe(200);
    clients.delete("operate");
    expect((await receive({ action: "take", id: third.id })).status).toBe(403);
  });

  it("外部方案不能携带口令或审批，差异只在本会话生效，不能替换或重放", async () => {
    const { h, store, opts, change, clock } = await setup();
    const other = await pair(h);
    const submit = (body: unknown, cookie = h.cookie) => h.request("POST", path + "/import", { body, cookie });
    const preview = (edit: unknown) => submit({ action: "preview", edit });
    const edit = { field: "notify.budget", value: false };
    for (const invalid of [{ ...edit, passphrase }, { ...edit, target: "dot_1" }, { ...edit, value: 0 },
      { field: "patrol.intervalMin", value: 1 }, { field: "remote.sshProgram", value: "/x" }, { field: "approvalReview.model.baseUrl", value: "bad" },
      { field: "defaultOrchestrationGuide", value: "fake-vault-material" }, { field: "approvalReview.model", value: {} }])
      expect((await preview(invalid)).status).toBe(400);
    const { id, digest } = await (await preview(edit)).json() as ImportPreview;
    const confirm = { action: "apply", id, digest, passphrase };
    expect(store.settings().notify.budget).toBe(true);
    expect((await submit(confirm, other)).status).toBe(409);
    expect((await submit({ ...confirm, value: true })).status).toBe(400);
    expect((await submit({ ...confirm, passphrase: "bad" })).status).toBe(403);
    expect((await submit({ ...confirm, digest: "a".repeat(64) })).status).toBe(409);
    opts.verification = async () => {
      for (const n of [8, 6]) await change({ type: "settings.update", payload: { patch: { maxConcurrentAgents: n } } });
    };
    expect((await submit(confirm)).status).toBe(409);
    expect(store.settings().notify.budget).toBe(true);
    opts.verification = async () => {};
    const apply = async () => {
      const { id, digest } = await (await preview(edit)).json() as ImportPreview;
      return { action: "apply", id, digest, passphrase };
    };
    const expired = await apply();
    clock.advance(180_001);
    expect((await submit(expired)).status).toBe(409);
    const valid = await apply();
    const results = await Promise.all([submit(valid), submit(valid)]);
    expect(results.map(x => x.status).sort()).toEqual([200, 409]);
    expect(store.settings().notify.budget).toBe(false);
    expect((await submit(valid)).status).toBe(409);
    expect(JSON.stringify(db.all("SELECT * FROM command_receipts"))).not.toContain(passphrase);
  });

  it("模型参数仅更改已有项，不回传密钥引用。对象方案只改变目标并按真实领域命令保存", async () => {
    const { h, store, change } = await setup();
    const submit = (body: unknown) => h.request("POST", path + "/import", { body });
    const model = { provider: "faux", modelId: "original", apiKeySecret: "private-ref", baseUrl: "https://unit.invalid" };
    await change({ type: "settings.update", payload: { patch: { info: { model } } } });
    for (const edit of [{ field: "info.model.modelId", value: "new-model" }, { field: "dot.name", target: "dot_1", value: "新显示名" }]) {
      const res = await submit({ action: "preview", edit });
      expect(res.status).toBe(200);
      const item = await res.json() as ImportPreview;
      expect(JSON.stringify(item)).not.toMatch(/private-ref|unit.invalid|legacy-secret|foreign-secret/);
      const saved = await submit({ action: "apply", id: item.id, digest: item.digest, passphrase });
      expect(saved.status).toBe(200);
      expect(await saved.json()).toMatchObject({ id: item.id, saved: true });
    }
    expect(store.settings().info.model).toMatchObject({ ...model, modelId: "new-model" });
    expect(store.get("dots", "dot_1")?.name).toBe("新显示名");
    expect(store.get("dots", "other")?.name).not.toBe("新显示名");
  });
});

describe("普通主控配置草案读回与恢复", () => {
  it("原表单允许的超长指引可读回，不能用单项导入恢复时不承诺恢复", async () => {
    const { h, change } = await setup();
    await change({type:"settings.update",payload:{patch:{defaultOrchestrationGuide:"测".repeat(8001)}}});
    const submit = (body: unknown) => h.request("POST", path + "/import", { body });
    const item = await (await submit({action:"preview",edit:{field:"defaultOrchestrationGuide",value:"禁止联网"}})).json() as ImportPreview;
    expect(item.before).toHaveLength(8001);
    const saved = await submit({action:"apply",id:item.id,digest:item.digest,passphrase});
    expect(await saved.json()).toMatchObject({verified:true,canRestore:false});
    expect((await submit({action:"restore",id:item.id,digest:item.digest})).status).toBe(409);
  });
  it("无业务授权也可预览；恢复另出新差异，要求新批准并拒绝旧摘要和跨会话", async () => {
    const { h, store, inputs } = await setup();
    const other = await pair(h);
    const submit = (body: unknown, cookie = h.cookie) => h.request("POST", path + "/import", { body, cookie });
    const item = await (await submit({ action: "preview", edit: { field: "notify.budget", value: false } })).json() as ImportPreview;
    expect(store.settings().notify.budget).toBe(true);
    const saved = await (await submit({ action: "apply", id: item.id, digest: item.digest, passphrase })).json() as {verified:boolean;canRestore:boolean};
    expect(saved).toMatchObject({verified:true,canRestore:true});
    expect(store.settings().notify.budget).toBe(false);
    const restore = { action: "restore", id: item.id, digest: item.digest };
    expect((await submit(restore, other)).status).toBe(409);
    const reverse = await (await submit(restore)).json() as ImportPreview;
    expect(reverse).toMatchObject({field:"notify.budget",before:false,after:true});
    expect(reverse.id).not.toBe(item.id);
    expect(store.settings().notify.budget).toBe(false);
    expect((await submit({action:"apply",id:reverse.id,digest:reverse.digest})).status).toBe(400);
    expect((await submit({action:"apply",id:reverse.id,digest:item.digest,passphrase})).status).toBe(409);
    expect((await submit({action:"apply",id:reverse.id,digest:reverse.digest,passphrase})).status).toBe(200);
    expect(store.settings().notify.budget).toBe(true);
    expect(inputs).toEqual([]);
  });
  it("保存后发生写入，即使回到相同值也不恢复旧版本", async () => {
    const { h, change } = await setup();
    const submit = (body: unknown) => h.request("POST", path + "/import", { body });
    const item = await (await submit({action:"preview",edit:{field:"notify.budget",value:false}})).json() as ImportPreview;
    expect((await submit({action:"apply",id:item.id,digest:item.digest,passphrase})).status).toBe(200);
    await change({type:"settings.update",payload:{patch:{notify:{budget:true}}}});
    await change({type:"settings.update",payload:{patch:{notify:{budget:false}}}});
    expect((await submit({action:"restore",id:item.id,digest:item.digest})).status).toBe(409);
  });
  it("恢复回执三分钟过期，不持有长期授权", async () => {
    const { h, clock } = await setup();
    const submit = (body: unknown) => h.request("POST", path + "/import", { body });
    const item = await (await submit({action:"preview",edit:{field:"notify.budget",value:false}})).json() as ImportPreview;
    expect((await submit({action:"apply",id:item.id,digest:item.digest,passphrase})).status).toBe(200);
    clock.advance(180001);
    expect((await submit({action:"restore",id:item.id,digest:item.digest})).status).toBe(409);
  });
});
