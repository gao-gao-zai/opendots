// SPDX-License-Identifier: GPL-3.0-or-later
import { expect, it } from "vitest";
import { GoalCreate, previewGoalRouting, TOOLSET_VERSION, type Dot } from "@opendots/contracts";
import { builtinRuntime } from "../src/handlers/runtime-records.ts";
import { setup } from "./regress/helpers.ts";

const input = { enabled: true, intent: "read_only", source: "owner" } as const;

function fixture() {
  const { s, dotId, projectId, rootWs } = setup();
  const owner: Dot = {
    ...s.get("dots", dotId), charter: "只读检查", permissionCeiling: "read_only",
    responsibility: { version: 1, template: "development", defaultDuty: "开发", examples: "", exclusions: "",
      defaultProjects: [projectId], defaultMachines: [] },
  };
  s.state.applyEvent({ type: "dot.updated", payload: owner });
  const runtime = builtinRuntime("rt:codex", s.now)!;
  runtime.status = { ...runtime.status, state: "ready" };
  s.state.applyEvent({ type: "runtime.updated", payload: runtime });
  const d = { dots: [owner], projects: [s.get("projects", projectId)], workspaces: [s.get("workspaces", rootWs)], runtimes: [runtime] };
  const goal = GoalCreate.parse({ title: "盘点", items: [{ dotId, title: "核对依赖", description: "只读核对本机项目",
    scope: { kind: "project", projectId, workspaceId: rootWs }, criteria: ["列出版本"] }] });
  const decision = previewGoalRouting(d, goal, input);
  expect(decision.code).toBe("eligible");
  const payload = { ...goal, routing: decision.routing! };
  const create = { type: "goal.create" as const, payload };
  return { s, d, goal, owner, runtime, create };
}

it("T24 唯一授权默认人选仅能预演，必须另行建单，不能接单、启动或批准写入", () => {
  const { s, d, goal, create } = fixture();
  expect(s.state.find("workOrders", {})).toEqual([]);
  expect(previewGoalRouting(d, goal, input).routing).toEqual(create.payload.routing);
  expect(previewGoalRouting(d, goal, { ...input, enabled: false }).routing).toBeUndefined();
  const result = s.run("user", create);
  const id = (result.result as { workOrderIds: string[] }).workOrderIds[0]!;
  expect(s.get("workOrders", id).managed?.accepted).toBeUndefined();
  expect(s.state.find("agents", { workOrderId: id })).toEqual([]);
  expect(s.try("user", { type: "work_order.dispatch", payload: {
    workOrderId: id, revision: 1, runtimeId: "rt:codex", preset: "workspace_write",
  } })).toMatchObject({ ok: false });
  expect(s.pending("agent.start")).toEqual([]);
});

it("资源页只读预演绑定原负责人和代次，普通会话、转交、提案和远程入口不可借用", () => {
  const { s, d, goal, owner } = fixture();
  const origin = { dotId: owner.id, sessionId: owner.currentSessionId, resourceGeneration: owner.contextGeneration ?? 1 };
  const resource = { ...goal, origin };
  const decision = previewGoalRouting(d, resource, input);
  expect(decision.code).toBe("eligible");
  for (const changed of [{ ...origin, resourceGeneration: undefined }, { ...origin, resourceGeneration: 99 },
    { ...origin, transfer: { chiefId: "other", generation: 1, confirmed: true as const } }]) {
    expect(previewGoalRouting(d, { ...goal, origin: changed }, input).code).toBe("source");
  }
  expect(previewGoalRouting(d, resource, { ...input, source: "proposal" }).code).toBe("source");
  const create = { type: "goal.create" as const, payload: { ...resource, routing: decision.routing! } };
  expect(s.try("user", create, "cmd:console:test").ok).toBe(false);
  expect(s.try("user", create, "cmd:bot:test").ok).toBe(false);
  expect(s.try("user", create).ok).toBe(true);
  expect(s.pending("agent.start")).toEqual([]);
});

it("T24 语义建议、付费、非唯一、越权和无法强制只读都回到人工确认", () => {
  const { d, goal, owner, runtime } = fixture();
  const item = goal.items[0]!;
  const fallback = (code: string, decision: ReturnType<typeof previewGoalRouting>) => {
    expect(decision.code).toBe(code);
    expect(decision.routing).toBeUndefined();
  };
  fallback("disabled", previewGoalRouting(d, goal, { ...input, enabled: false }));
  fallback("intent", previewGoalRouting(d, goal, { ...input, intent: "manual" }));
  fallback("source", previewGoalRouting(d, goal, { ...input, source: "proposal" }));
  fallback("source", previewGoalRouting(d, goal, { ...input, source: "conversation" }));
  fallback("budget", previewGoalRouting(d, { ...goal, budgetUsd: 1 }, input));
  fallback("budget", previewGoalRouting(d, { ...goal, items: [{ ...item, budgetUsd: 0.01 }] }, input));
  fallback("complex", previewGoalRouting(d, { ...goal, items: [{ ...item, allowMerge: true }] }, input));
  fallback("complex", previewGoalRouting(d, { ...goal, items: [item, item] }, input));
  fallback("scope", previewGoalRouting(d, { ...goal, items: [{ ...item, scope: { kind: "host", machineId: "ssh" } }] }, input));
  fallback("scope", previewGoalRouting({ ...d, workspaces: [] }, goal, input));
  fallback("conflict", previewGoalRouting({ ...d, dots: [owner, { ...owner, id: "other", status: "paused" }] }, goal, input));
  fallback("missing", previewGoalRouting({ ...d, dots: [{ ...owner, responsibility: undefined }] }, goal, input));
  fallback("owner", previewGoalRouting(d, { ...goal, items: [{ ...item, dotId: "other" }] }, input));
  fallback("permission", previewGoalRouting({ ...d, dots: [{ ...owner, projectIds: [] }] }, goal, input));
  fallback("permission", previewGoalRouting({ ...d, dots: [{ ...owner, permissionCeiling: "workspace_write" }] }, goal, input));
  fallback("unavailable", previewGoalRouting({ ...d, dots: [{ ...owner, status: "paused" }] }, goal, input));
  fallback("runtime", previewGoalRouting({ ...d, runtimes: [{ ...runtime, kind: "claude" }] }, goal, input));
});

it("T24 默认模型更换后旧预演和旧派发确认都失效，重选后按已核对的模型排队", () => {
  const { s, create, runtime, d, goal } = fixture();
  const setDefault = (defaultModel: string) => s.run("user", {
    type: "settings.update", payload: { patch: { codex: { defaultModel } } },
  });
  setDefault("reader-1");
  expect(s.try("user", create)).toMatchObject({ ok: false, code: "conflict" });
  const routing = previewGoalRouting({ ...d, codexDefaultModel: "reader-1" }, goal, input).routing!;
  const created = s.run("user", { type: "goal.create", payload: { ...goal, routing } });
  const id = (created.result as { workOrderIds: string[] }).workOrderIds[0]!;
  const dispatch = (defaultModel: string | null) => ({ type: "work_order.dispatch" as const, payload: {
    workOrderId: id, revision: 1, runtimeId: runtime.id, preset: "read_only" as const,
    runtimeVersion: { accountId: runtime.accountId, updatedAt: runtime.updatedAt, defaultModel },
  } });
  setDefault("reader-2");
  for (const stale of ["reader-1", null]) expect(s.try("user", dispatch(stale))).toMatchObject({ ok: false, code: "conflict" });
  expect(s.state.find("agents", { workOrderId: id })).toEqual([]);
  s.run("user", dispatch("reader-2"));
  expect(s.state.find("agents", { workOrderId: id })).toMatchObject([{ model: "reader-2" }]);
});

it.each(["bot", "console"])("T24 %s 派发电脑任务和不设分工的项目时也绑定当前默认模型", channel => {
  for (const host of [true, false]) {
    const { s, owner, goal, runtime } = fixture();
    const commandId = "cmd:" + channel + ":dispatch";
    Object.assign(s.state, { permitCurrent: (key: string, dotId: string) => key === commandId && dotId === owner.id });
    s.state.applyEvent({ type: "dot.updated", payload: { ...owner, allowHostAgents: true } });
    const item = goal.items[0]!;
    const scope = host ? { kind: "host" as const, machineId: null } : item.scope;
    if (host) s.run("runtime", { type: "dot.session.rotated", payload: {
      dotId: owner.id, oldSessionId: owner.currentSessionId,
      newSession: { nonce: "host-ops", systemPrompt: "sys", tools: [], toolsetVersion: TOOLSET_VERSION },
    } });
    const created = s.run("user", { type: "goal.create", payload: { ...goal, items: [{ ...item, scope }] } });
    const id = (created.result as { workOrderIds: string[] }).workOrderIds[0]!;
    s.run("user", { type: "settings.update", payload: { patch: { codex: { defaultModel: "reader-1" } } } });
    s.run("user", { type: "work_order.dispatch", payload: {
      workOrderId: id, revision: 1, runtimeId: runtime.id, preset: "read_only",
    } }, commandId);
    expect(s.state.find("agents", { workOrderId: id })).toMatchObject([{ model: "reader-1" }]);
  }
});

it("T24 主控事务复核预演指纹，不接受远程复用、替换内容或失效资格，不改变普通建单和待审批", () => {
  const { s, owner, goal, create, runtime } = fixture();
  for (const channel of ["bot", "console"])
    expect(s.try("user", create, "cmd:" + channel + ":fake:request")).toMatchObject({ ok: false, code: "forbidden" });
  for (const patch of [{ budgetUsd: 1 }, { title: "改写" }, { routing: { ...create.payload.routing, fingerprint: "0".repeat(64) } }])
    expect(s.try("user", { ...create, payload: { ...create.payload, ...patch } })).toMatchObject({ ok: false, code: "conflict" });
  s.state.applyEvent({ type: "runtime.updated", payload: { ...runtime, accountId: "replacement" } });
  expect(s.try("user", create)).toMatchObject({ ok: false, code: "conflict" });
  s.state.applyEvent({ type: "runtime.updated", payload: runtime });
  s.state.applyEvent({ type: "dot.updated", payload: { ...owner, contextGeneration: (owner.contextGeneration ?? 1) + 1 } });
  expect(s.try("user", create)).toMatchObject({ ok: false, code: "conflict" });
  expect(s.state.find("workOrders", {})).toEqual([]);
  const ordinary = s.run("user", { type: "goal.create", payload: { ...goal, items: [{ ...goal.items[0]!, budgetUsd: 1 }] } });
  const id = (ordinary.result as { workOrderIds: string[] }).workOrderIds[0]!;
  s.run("user", { type: "work_order.dispatch", payload: {
    workOrderId: id, revision: 1, runtimeId: runtime.id, preset: "read_only", requireApproval: true,
  } });
  expect(s.state.find("requests", { kind: "spawn_approval", status: "pending" })).toHaveLength(1);
  expect(s.pending("agent.start")).toEqual([]);
});
