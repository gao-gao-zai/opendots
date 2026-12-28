// SPDX-License-Identifier: GPL-3.0-or-later
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { BUILTIN_RUNTIME_ID, CommandBody, ObjectEdit, OBJECT_EDIT_VALUES, ScheduledTask, type ObjectField } from "@opendots/contracts";
import { decide } from "@opendots/core";
import { CommandBus } from "../bus/command-bus.ts";
import { openDatabase, type Db } from "../db/database.ts";
import { HttpError } from "../http/errors.ts";
import { FakeClock } from "../http/test-helpers.ts";
import { fx } from "../store/fixtures.ts";
import { Projector } from "../store/projector.ts";
import { SqliteStore } from "../store/sqlite-store.ts";
import { previewObjectEdit } from "./objects.ts";

let db: Db, store: SqliteStore, projector: Projector, bus: CommandBus, clock: FakeClock, serial: number;
const T = "2026-11-15T00:00:00.000Z";
const samples: Record<ObjectField, number | boolean | string | null> = {
  "provider.label": "新名称", "provider.price.inputPerM": 2, "provider.price.outputPerM": 4,
  "provider.price.cacheReadPerM": 0, "provider.price.cacheWritePerM": 3, "provider.price.cacheWrite1hPerM": null,
  "searchSource.label": "新来源名", "searchSource.enabled": true, "mcpServer.label": "新服务名", "mcpServer.enabled": false,
  "dot.name": "开发助手", "dot.charter": "处理经确认的开发任务", "dot.orchestrationGuide": "先核对项目状态",
  "dot.patrolIntervalMin": 10, "dot.workflowPolicy": "ask_before_design_build", "dot.model.modelId": "new-model",
  "dot.model.reasoning": "high", "dot.model.contextWindow": 120000, "dot.budget.daily": 10, "dot.budget.monthly": "none",
  "dot.responsibility.template": "research", "dot.responsibility.examples": "调查原因", "dot.responsibility.exclusions": "不处理财务",
  "dot.responsibility.defaultDuty": "开发", "project.name": "新项目", "project.description": "项目说明", "project.defaultBranch": "develop",
  "machine.maxConcurrentHostAgents": 2, "runtime.name": "local-new", "runtime.defaultModel": "new-model",
  "runtime.price.inputPerM": 3, "runtime.price.outputPerM": 4, "runtime.price.cacheReadPerM": 0.2,
  "runtime.price.cacheWritePerM": 0.3, "runtime.price.cacheWrite1hPerM": 0.5,
  "runtime.builtin.maxModelRequests": 80, "runtime.builtin.maxDurationMin": 45,
  "modelProfile.name": "模型新名字", "modelProfile.enabled": false, "modelProfile.requiresSupervision": true,
  "modelProfile.userNotes": "适合短任务", "modelProfile.price.inputPerM": 3, "modelProfile.price.outputPerM": 5,
  "modelProfile.price.cacheReadPerM": null, "modelProfile.price.cacheWritePerM": 0.4, "skill.enabled": false,
  "schedule.title": "每小时汇总", "schedule.catchUp": "skip",
};

function edit(field: ObjectField, value = samples[field]): ObjectEdit {
  const target = field.startsWith("provider.") ? "provider1" : field.startsWith("searchSource.") ? "search1" :
    field.startsWith("mcpServer.") ? "mcp1" : field.startsWith("dot.") ? "dot_1" : field.startsWith("project.") ? "prj_1" : field.startsWith("machine.") ? "mch_1"
    : field.startsWith("runtime.builtin.") ? BUILTIN_RUNTIME_ID : field.startsWith("runtime.") ? "rt:acp:local-1"
    : field.startsWith("modelProfile.") ? "model:test" : field.startsWith("skill.") ? "skill:test@1" : "sch_1";
  return ObjectEdit.parse({ field, value, target });
}
async function apply(input: ObjectEdit) {
  const preview = previewObjectEdit(db, store, input);
  const result = await bus.submit({ actor: "user", commandId: "object-" + ++serial, issuedAt: clock.now(), body: preview.body });
  expect(result.status).toBe("accepted");
  return preview;
}

const lists = {
  providers: [
    { provider: "provider1", label: "首选", apiKeySecret: "unit-ref", baseUrl: "https://unit.invalid",
      price: { inputPerM: 1, outputPerM: 2, cacheReadPerM: 0.1, cacheWritePerM: 0.2, cacheWrite1hPerM: 0.4 } },
    { provider: "provider2", label: "备用", apiKeySecret: null, baseUrl: null },
  ],
  info: {
    searchSources: [{ id: "search1", kind: "brave", label: "旧来源名", enabled: false, apiKeySecret: "unit-ref" }],
    mcpServers: [{ id: "mcp1", label: "旧服务名", url: "https://unit.invalid", enabled: true, tokenSecret: "unit-ref",
      allowedTools: [{ name: "lookup", description: "使用已有来源", inputSchema: { type: "object" }, hash: "fixture" }] }],
  },
};
async function setupLists(patch: Record<string, unknown> = lists) {
  const result = await bus.submit({ actor: "user", commandId: "setup-" + ++serial, issuedAt: clock.now(),
    body: { type: "settings.update", payload: { patch } } });
  expect(result.status).toBe("accepted");
}

beforeEach(() => {
  db = openDatabase(":memory:"); store = new SqliteStore(db); projector = new Projector(db); clock = new FakeClock(); serial = 0;
  bus = new CommandBus({ db, store, clock, decide, ids: { newId: kind => kind + ++serial }, logger: { error() {} } });
  projector.upsert("projects", fx.project());
  projector.upsert("dots", fx.dot({ responsibility: { version: 1, template: "development", examples: "", exclusions: "", defaultDuty: "", defaultProjects: [], defaultMachines: [] } }));
  projector.upsert("machines", fx.machine());
  projector.upsert("agentRuntimes", fx.agentRuntime({ price: { inputPerM: 1, outputPerM: 2, cacheReadPerM: 0.1, cacheWritePerM: 0.2 } }));
  projector.upsert("agentRuntimes", fx.agentRuntime({ id: BUILTIN_RUNTIME_ID, name: "helper", kind: "builtin", source: "builtin", launch: null,
    builtin: { model: fx.dot().model, maxModelRequests: 60, maxDurationMin: 30 } }));
  projector.upsert("modelProfiles", fx.modelProfile({ price: { currency: "USD", unit: "million_tokens", inputPerM: 1, outputPerM: 2,
    cacheReadPerM: 0.1, cacheWritePerM: 0.2, sourceKind: "user_preference", sourceUrl: null, checkedAt: T, expiresAt: null, conditions: [] } }));
  projector.upsert("skillPackages", fx.skillPackage());
  projector.upsert("scheduledTasks", ScheduledTask.parse({ id: "sch_1", dotId: "dot_1", title: "小时任务", instruction: "汇总已经提供的状态",
    author: "user", viaTokenId: null, schedule: { kind: "interval", everyMinutes: 60, anchor: T }, timezone: "UTC", catchUp: "once", status: "active",
    nextRunAt: "2026-11-15T01:00:00.000Z", seq: 0, lastFiredAt: null, lastDeliveryId: null, firedCount: 0, missedCount: 0,
    createdBy: "user", requestId: null, endsAt: null, createdAt: T, updatedAt: T }));
});
afterEach(() => db.close());

describe("独立对象提议与命令", () => {
  it.each(Object.entries(samples) as [ObjectField, number | boolean | string | null][])("%s 预览无副作用，批准后领域命令只更新目标值", async (field, value) => {
    if (/^(provider|searchSource|mcpServer)\./.test(field)) await setupLists();
    const receipts = () => db.get<{ n: number }>("SELECT count(*) n FROM command_receipts")!.n;
    const effects = () => db.get<{ n: number }>("SELECT count(*) n FROM effects")!.n;
    const seq = store.lastSequence(), count = receipts(), enqueued = effects();
    const preview = previewObjectEdit(db, store, edit(field, value));
    expect(CommandBody.safeParse(preview.body).success).toBe(true);
    expect(preview.version).toMatch(/^[a-f0-9]{64}$/);
    expect(preview.label).toBeTruthy(); expect(preview.targetLabel).toBeTruthy(); expect(preview.impact).toBeTruthy();
    expect(store.lastSequence()).toBe(seq);
    expect(receipts()).toBe(count);
    expect(effects()).toBe(enqueued);
    await apply(edit(field, value));
    expect(previewObjectEdit(db, store, edit(field, value)).before).toEqual(value);
  });

  it.each(["dot.name", "project.description", "machine.maxConcurrentHostAgents", "runtime.defaultModel", "modelProfile.userNotes", "skill.enabled", "schedule.title"] as ObjectField[])(
    "%s 配置改回旧值仍使旧版本失效，包括共享系统流和 Dot 调度流", async field => {
      const input = edit(field), original = previewObjectEdit(db, store, input);
      await apply(input); await apply(edit(field, original.before));
      const current = previewObjectEdit(db, store, input);
      expect(current.before).toEqual(original.before);
      expect(current.version).not.toBe(original.version);
    });

  it("实际提交仍保留未改字段、来源与职责版本规则", async () => {
    const machine = store.get("machines", "mch_1")!;
    const settings = { paths: { node: "/opt/demo/node" }, proxy: { noProxy: "example.invalid" },
      inheritEnv: ["LANG"], maxConcurrentHostAgents: 1 };
    projector.upsert("machines", { ...machine, settings });
    await apply(edit("machine.maxConcurrentHostAgents"));
    expect(store.get("machines", machine.id)!.settings).toEqual({ ...settings, maxConcurrentHostAgents: 2 });
    const runtime = store.get("agentRuntimes", BUILTIN_RUNTIME_ID)!;
    await apply(edit("runtime.builtin.maxDurationMin"));
    expect(store.get("agentRuntimes", runtime.id)!.builtin).toEqual({ ...runtime.builtin, maxDurationMin: 45 });
    await apply(edit("dot.responsibility.examples"));
    expect(store.get("dots", "dot_1")!.responsibility).toMatchObject({ version: 2, examples: samples["dot.responsibility.examples"], defaultProjects: [] });
    const schedule = store.get("scheduledTasks", "sch_1")!;
    await apply(edit("schedule.catchUp"));
    expect(store.get("scheduledTasks", "sch_1")).toMatchObject({ instruction: schedule.instruction, author: schedule.author, nextRunAt: schedule.nextRunAt, catchUp: "skip" });
  });

  it("按唯一编号修改列表，不改凭据引用、地址、相邻条目或已有工具；重复编号拒绝", async () => {
    await setupLists();
    const expected = structuredClone(store.settings());
    await apply(edit("provider.price.inputPerM"));
    await apply(edit("searchSource.label"));
    await apply(edit("mcpServer.enabled"));
    expected.providers[0]!.price!.inputPerM = 2;
    expected.info.searchSources[0]!.label = "新来源名";
    expected.info.mcpServers[0]!.enabled = false;
    expect(store.settings()).toEqual(expected);
    await setupLists({ providers: [...lists.providers, lists.providers[0]] });
    expect(() => previewObjectEdit(db, store, edit("provider.label"))).toThrow(HttpError);
    expect(() => previewObjectEdit(db, store, { ...edit("provider.price.outputPerM"), target: "provider2" })).toThrow(HttpError);
  });

  it("后台探测和仅触发计数变化不制造配置冲突", async () => {
    const input = edit("runtime.name"), first = previewObjectEdit(db, store, input);
    const runtime = store.get("agentRuntimes", input.target)!;
    expect((await bus.submit({ actor: "runtime", commandId: "probe", issuedAt: clock.now(), body: { type: "runtime.probe_result", payload: {
      runtimeId: runtime.id, reason: "probe", status: { ...runtime.status, state: "ready", probedAt: "2026-11-15T00:05:00.000Z" },
    } } })).status).toBe("accepted");
    expect(previewObjectEdit(db, store, input).version).toBe(first.version);
    const schEdit = edit("schedule.title"), previous = previewObjectEdit(db, store, schEdit);
    const schedule = store.get("scheduledTasks", "sch_1")!;
    projector.upsert("scheduledTasks", { ...schedule, seq: 1, firedCount: 1, lastFiredAt: T, nextRunAt: "2026-11-15T02:00:00.000Z" });
    expect(previewObjectEdit(db, store, schEdit).version).toBe(previous.version);
  });

  it("拒绝不适用、敏感、不可唯一编辑的对象，不把原值放进错误", () => {
    for (const input of [ { ...edit("dot.name"), target: "missing" }, { ...edit("runtime.name"), value: "codex" },
      { ...edit("runtime.price.inputPerM"), target: BUILTIN_RUNTIME_ID },
      { field: "runtime.launch.command", target: "rt:acp:local-1", value: "/bin/sh" } ])
      expect(() => previewObjectEdit(db, store, input as ObjectEdit), input.field).toThrow(HttpError);
    projector.upsert("dots", fx.dot({ charter: "password=stored-private" }));
    try { previewObjectEdit(db, store, edit("dot.charter")); throw new Error("must reject"); }
    catch (error) { expect(error).toBeInstanceOf(HttpError); expect(String(error)).not.toContain("stored-private"); }
    const profile = store.get("modelProfiles", "model:test")!;
    projector.upsert("modelProfiles", { ...profile, price: { ...profile.price!, sourceKind: "official_claim" } });
    expect(() => previewObjectEdit(db, store, edit("modelProfile.price.inputPerM"))).toThrow(HttpError);
    expect(Object.keys(samples).sort()).toEqual(Object.keys(OBJECT_EDIT_VALUES).sort());
  });
});
