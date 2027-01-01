// SPDX-License-Identifier: GPL-3.0-or-later
// S2 / W10: real owner HTTP -> plan -> protected bus transaction -> isolated fake
// native executor -> real MCP report -> owner review/reconciliation. Only the
// executor boundary and passive quota observations are synthetic. This fixture
// does not establish OS sandbox safety, real model quality, or real quota health.
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, expect, test, vi } from "vitest";
import { CODEX_RUNTIME_ID, TurnPreflightError, evidenceControlFingerprint, goalSummary, supportsGoalExecution, type ConversationPlan, type PlanEdit, type PlanItem } from "@opendots/contracts";
import { coordinationProjection, goalCost } from "@opendots/core";
import { readLocalQuota } from "../../server/src/quotas/cli.ts";
import { QuotaService } from "../../server/src/quotas/service.ts";
import { FakeAgentSession, Scenario, fauxAssistantMessage, type ScenarioOptions } from "../src/index.ts";
import { API, browser, send, type Res } from "./m5-d-token-helpers.ts";

// Even the full refresh integration test must never start a local CLI.
vi.mock("../../server/src/quotas/cli.ts", async importOriginal => ({
  ...await importOriginal<typeof import("../../server/src/quotas/cli.ts")>(),
  readLocalQuota: vi.fn(async () => { throw new Error("Unexpected real quota call"); }),
}));

const REQUEST = "请只读检查项目 A 的导出错误";
const FILES = {
  "README.md": "# 项目 A\n检查导出关系，不修改源文件。\n",
  "src/index.ts": 'export { missingValue } from "./value.ts";\n',
  "src/value.ts": "export const actualValue = 42;\n",
};
const EVIDENCE = "src/index.ts 导出 missingValue，但 src/value.ts 仅声明 actualValue；只读检查未修改文件。";
const noExternalFetch = (async () => { throw new Error("S2 synthetic journey must not access an external upstream"); }) as typeof fetch;

let current: Scenario | null = null;
afterEach(async () => {
  try { await current?.close(); }
  finally { current = null; vi.restoreAllMocks(); }
});

interface Journey {
  sc: Scenario;
  cookie: string;
  fakeCodex: NonNullable<ScenarioOptions["fakeCodex"]>;
  loginGeneration: string;
  quota: "ok" | "unknown" | "stale" | "exhausted";
  call(method: string, path: string, body?: Record<string, unknown>): Promise<Res>;
  command(path: string, body: Record<string, unknown>): Promise<Res>;
}

function scope(j: Journey) {
  const dot = j.sc.get("dots", j.sc.dotId);
  return { sessionId: dot.currentSessionId, contextGeneration: dot.contextGeneration ?? 1 };
}
const path = (j: Journey) => "/dots/" + encodeURIComponent(j.sc.dotId) + "/plans";
const rootWs = (j: Journey) => j.sc.one("workspaces", { kind: "project_root", projectId: j.sc.projectId }).id;

async function setup(options: Pick<ScenarioOptions, "fakeCodex"> = {}, chief = false, useSyntheticSnapshot = true): Promise<Journey> {
  const loginGeneration = randomUUID();
  const fakeCodex: NonNullable<ScenarioOptions["fakeCodex"]> = {
    ...options.fakeCodex,
    probe: async () => ({ version: "0.169.0", loggedIn: true, models: ["gpt-fake"],
      windowsSandbox: null, message: null, loginGeneration }),
  };
  current = await Scenario.create({
    http: true,
    files: FILES,
    dots: [{ name: "项目 A 核查员", charter: "只读核对项目 A 的代码与导出关系，报告位置和依据，不修改文件。", permissionCeiling: "read_only" },
      ...(chief ? [{ name: "总管", role: "chief" as const, charter: "统筹" }] : [])],
    fakeCodex,
    app: { fetch: noExternalFetch },
  });
  const sc = current;
  await sc.run("user", { type: "project.update", payload: { projectId: sc.projectId, name: "项目 A" } });
  await sc.run("user", { type: "settings.update", payload: { patch: { codex: { defaultModel: "gpt-fake" } } } });
  await sc.run("user", { type: "runtime.probe", payload: { runtimeId: CODEX_RUNTIME_ID } });
  await sc.settle();
  const rt = sc.get("agentRuntimes", CODEX_RUNTIME_ID);
  // This is the production eligibility predicate, with the ordinary FakeCodex
  // probe committed through the real bus. No selector/grant/dispatch is mocked.
  expect(supportsGoalExecution(rt, false, "read_only")).toBe(true);
  expect(sc.get("dots", sc.dotId)).toMatchObject({ role: "specialist", permissionCeiling: "read_only", projectIds: [sc.projectId] });
  expect(rt.status.loginGeneration).toBe(loginGeneration);
  expect(sc.one("workspaces", { kind: "project_root", projectId: sc.projectId })).toMatchObject({ machineId: null, status: "ready", workOrderId: null });
  expect(sc.app.store.settings().quotaAutoRefresh).toBe(false);

  const cookie = (await browser(sc)).cookie;
  const j: Journey = {
    sc, cookie, fakeCodex, loginGeneration, quota: "ok",
    // Unlike webClient, send exact plan bodies without an injected commandId.
    // Keep the original owner cookie while resolving the current port after a
    // restart; re-pairing would create another owner-scoped plan namespace.
    call: (method, route, body) => send(j.sc, method, API + route, {
      headers: { Cookie: j.cookie, Origin: "http://127.0.0.1:" + j.sc.app.http!.port }, body,
    }),
    command: (route, body) => j.call("POST", route, { commandId: "web-s2-" + randomUUID(), ...body }),
  };
  if (useSyntheticSnapshot) vi.spyOn(QuotaService.prototype, "selectionOverview").mockImplementation(() => {
    if (j.quota === "unknown") return [];
    const runtime = j.sc.get("agentRuntimes", CODEX_RUNTIME_ID);
    const now = j.sc.clock!.peekMs();
    return [{
      runtimeId: runtime.id, accountId: runtime.accountId,
      loginGeneration: runtime.status.loginGeneration ?? null,
      sharedAccountKey: "s2-synthetic-account",
      quota: {
        id: "quota-s2-synthetic", name: "合成 Codex 额度", kind: "runtime", platform: "Codex",
        status: j.quota === "stale" ? "stale" : "ok", source: "official",
        at: new Date(j.quota === "stale" ? now - 21 * 60_000 : now).toISOString(),
        detail: "离线合成样本，不读取真实账户", limitedUntil: null, refreshable: false,
        windows: [{ label: "synthetic requests", unit: "requests", remaining: j.quota === "exhausted" ? 0 : 20,
          resetsAt: new Date(now + 60 * 60_000).toISOString() }],
      },
    }];
  });
  return j;
}

async function planCall(j: Journey, body: Record<string, unknown>): Promise<Res> {
  return j.call("POST", path(j), { ...scope(j), ...body });
}

async function preview(j: Journey, requestId = randomUUID()) {
  const res = await planCall(j, { action: "preview", requestId, text: REQUEST });
  expect(res.status, res.text).toBe(200);
  const plan = res.json as ConversationPlan;
  expect(plan).toMatchObject({ id: expect.any(String), version: expect.any(String), text: REQUEST, state: "preview" });
  expect(plan.items).toHaveLength(1);
  return plan;
}

async function list(j: Journey): Promise<ConversationPlan[]> {
  const res = await planCall(j, { action: "list" });
  expect(res.status, res.text).toBe(200);
  return (res.json as { plans: ConversationPlan[] }).plans;
}

function edits(item: PlanItem): PlanEdit {
  return { title: item.title, description: item.description, criterion: item.criterion,
    projectId: item.projectId, workspaceId: item.workspaceId, dotId: item.dotId,
    runtimeId: item.runtimeId, budgetUsd: item.budgetUsd };
}

async function approve(j: Journey, plan: ConversationPlan): Promise<ConversationPlan> {
  const res = await planCall(j, { action: "approve", id: plan.id, version: plan.version, selected: [0] });
  expect(res.status, res.text).toBe(200);
  const result = res.json as ConversationPlan;
  expect(result.state).toBe("approved");
  expect(result.items[0]?.attempt).toMatchObject({ orderId: expect.any(String), agentId: expect.any(String), revision: 1 });
  return result;
}

function assertReady(j: Journey, plan: ConversationPlan) {
  expect(plan.items[0], JSON.stringify(plan.items[0]?.executors)).toMatchObject({ projectId: j.sc.projectId, workspaceId: rootWs(j), dotId: j.sc.dotId,
    runtimeId: CODEX_RUNTIME_ID, budgetUsd: null, issues: [] });
  expect(plan.items[0]!.projects.some(option => option.id === j.sc.projectId)).toBe(true);
  expect(plan.items[0]!.workspaces.some(option => option.id === rootWs(j))).toBe(true);
  expect(plan.items[0]!.owners.some(option => option.id === j.sc.dotId)).toBe(true);
  expect(plan.items[0]!.executors.some(option => option.id === CODEX_RUNTIME_ID)).toBe(true);
  expect(plan.items[0]!.executorNotes?.find(option => option.id === CODEX_RUNTIME_ID)?.note).toContain("排队");
}

function assertNoExecution(j: Journey) {
  expect(j.sc.find("workOrders")).toEqual([]);
  expect(j.sc.find("agents")).toEqual([]);
  expect(j.sc.find("agentTurns")).toEqual([]);
  expect(j.sc.find("requests", { kind: "spawn_approval" })).toEqual([]);
  expect(j.sc.codex.sessions).toEqual([]);
  expect(j.sc.model.requests).toEqual([]);
}

function assertSourceUnchanged(j: Journey) {
  for (const [file, text] of Object.entries(FILES)) expect(readFileSync(join(j.sc.repo, file), "utf8"), file).toBe(text);
}

function startsFor(j: Journey, agentId: string) {
  return j.sc.codex.sessions.filter(session => session.input.agentId === agentId).reduce((sum, session) => sum + session.turns.length, 0);
}

test("S2 owner previews, edits and approves project A once; real registration, native start, MCP evidence and owner review form one journey", async () => {
  const j = await setup();
  const initial = await preview(j);
  assertReady(j, initial);
  expect((await list(j)).map(plan => plan.id)).toEqual([initial.id]);
  assertNoExecution(j);

  const criterion = "列出错误导出的位置、实际存在的符号和文件依据；确认未修改文件";
  const changed = await planCall(j, { action: "edit", id: initial.id, version: initial.version,
    items: [{ ...edits(initial.items[0]!), description: "只读检查 src/index.ts 与 src/value.ts 的导出关系，报告错误位置和依据。", criterion }] });
  expect(changed.status, changed.text).toBe(200);
  const edited = changed.json as ConversationPlan;
  expect(edited.version).not.toBe(initial.version);
  expect(edited.items[0]?.criterion).toBe(criterion);
  assertReady(j, edited);
  assertNoExecution(j);

  const approved = await approve(j, edited);
  await j.sc.settle();
  const attempt = approved.items[0]!.attempt!;
  const order = j.sc.get("workOrders", attempt.orderId);
  expect(j.sc.find("workOrders")).toHaveLength(1);
  expect(j.sc.find("agents")).toHaveLength(1);
  expect(order.managed).toMatchObject({ revision: 1, accepted: { revision: 1, via: "dispatch" }, agentId: attempt.agentId,
    scope: { kind: "project", projectId: j.sc.projectId, workspaceId: rootWs(j) },
    planApproval: { planId: edited.id, version: edited.version, runtimeId: CODEX_RUNTIME_ID, index: 0 } });
  expect(order.managed?.originPermits).toBeUndefined();
  expect(order.acceptanceCriteria).toBe(criterion);
  expect(j.sc.find("requests", { kind: "spawn_approval" })).toEqual([]);
  expect(j.sc.get("agents", attempt.agentId)).toMatchObject({ runtimeId: CODEX_RUNTIME_ID, preset: "read_only",
    network: false, effectiveNetwork: false, executionKind: "workspace", workspaceId: rootWs(j), machineId: null });
  const native = j.sc.codex.session(attempt.agentId)!;
  expect(native.input).toMatchObject({ cwd: j.sc.repo, preset: "read_only", network: false, offlinePlan: true, requiredLoginGeneration: j.loginGeneration });
  expect(native.turns).toHaveLength(1);
  expect(native.turns[0]?.text).toContain(criterion);

  // Fake output reports only bytes already in the synthetic repository. The
  // report itself crosses the real authenticated loopback MCP boundary.
  native.command("cat src/index.ts src/value.ts", "completed", Object.values(FILES).slice(1).join(""));
  await native.submitReport({ status: "done", summary: EVIDENCE, changes: "未修改文件" });
  native.endTurn();
  await j.sc.settle();
  const turn = j.sc.one("agentTurns", { agentId: attempt.agentId });
  expect(turn).toMatchObject({ workOrderId: attempt.orderId, status: "completed", report: { status: "done", summary: EVIDENCE } });
  // A model report is not acceptance. The sole business approval already
  // started the check; reviewing its result cannot start another native turn.
  expect(j.sc.get("workOrders", order.id).managed!.criteria).toMatchObject([{ title: criterion, status: "pending" }]);
  const review = await j.command("/work-orders/" + encodeURIComponent(order.id) + "/review", {
    revision: 1, criterionId: j.sc.get("workOrders", order.id).managed!.criteria[0]!.id,
    status: "passed", evidence: EVIDENCE,
  });
  expect(review.status, review.text).toBe(200);
  await j.sc.settle();
  expect(j.sc.get("workOrders", order.id).status).toBe("completed");
  expect((await list(j))[0]?.items[0]?.attempt).toMatchObject({ orderId: order.id, agentId: attempt.agentId });
  expect(startsFor(j, attempt.agentId)).toBe(1);
  expect(j.sc.codex.errors).toEqual([]);
  assertSourceUnchanged(j);
});

test("S2 only saving or explicitly declining a card never registers, accepts, reserves or starts an action", async () => {
  const j = await setup();
  const initial = await preview(j);
  assertReady(j, initial);
  const saved = await planCall(j, { action: "save", id: initial.id, version: initial.version });
  expect(saved.status, saved.text).toBe(200);
  expect(saved.json.state).toBe("saved");
  expect((await list(j))[0]).toMatchObject({ id: initial.id, state: "saved" });
  assertNoExecution(j);
  const discarded = await planCall(j, { action: "discard", id: initial.id, version: saved.json.version });
  expect(discarded.status, discarded.text).toBe(200);
  expect(discarded.json.state).toBe("discarded");
  const late = await planCall(j, { action: "approve", id: initial.id, version: discarded.json.version, selected: [0] });
  expect(late.status).toBeGreaterThanOrEqual(400);
  await j.sc.settle();
  assertNoExecution(j);
  assertSourceUnchanged(j);
});

test.each(["unknown", "stale", "exhausted"] as const)("S2 rechecks passive quota evidence at approval; %s quota cannot use an earlier eligible preview", async quota => {
  const j = await setup();
  const initial = await preview(j);
  assertReady(j, initial);
  j.quota = quota;
  const rejected = await planCall(j, { action: "approve", id: initial.id, version: initial.version, selected: [0] });
  expect(rejected.status, rejected.text).toBeGreaterThanOrEqual(400);
  expect((await list(j))[0]!.items[0]!.issues.length).toBeGreaterThan(0);
  await j.sc.settle();
  assertNoExecution(j);
});

test("S2 simultaneous owner clicks and both old/latest-card retries create at most one action, including after restart", async () => {
  const j = await setup();
  const initial = await preview(j);
  assertReady(j, initial);
  const body = { action: "approve", id: initial.id, version: initial.version, selected: [0] };
  const results = await Promise.all([planCall(j, body), planCall(j, body)]);
  expect(results.some(result => result.status === 200)).toBe(true);
  for (const result of results) expect([200, 409], result.text).toContain(result.status);
  await j.sc.settle();
  const order = j.sc.one("workOrders");
  const agentId = order.managed!.agentId!;
  const card = (await list(j))[0]!;
  for (const version of [initial.version, card.version]) {
    const retry = await planCall(j, { ...body, version });
    expect([200, 409], retry.text).toContain(retry.status);
    if (retry.status === 200) expect(retry.json.items[0]?.attempt).toMatchObject({ orderId: order.id, agentId });
  }
  expect(j.sc.find("workOrders")).toHaveLength(1);
  expect(j.sc.find("agents")).toHaveLength(1);
  expect(j.sc.find("agentTurns")).toHaveLength(1);
  expect(startsFor(j, agentId)).toBe(1);
  const oldStarts = startsFor(j, agentId);

  j.sc = current = await j.sc.restart({ crash: true, fakeCodex: j.fakeCodex, app: { port: 0, fetch: noExternalFetch } });
  expect((await list(j))[0]).toMatchObject({ id: initial.id, state: "approved", items: [{ attempt: { orderId: order.id, agentId } }] });
  const replay = await planCall(j, body);
  expect([200, 409], replay.text).toContain(replay.status);
  await j.sc.settle();
  expect(j.sc.find("workOrders").map(row => row.id)).toEqual([order.id]);
  expect(j.sc.find("agents").map(row => row.id)).toEqual([agentId]);
  expect(j.sc.find("agentTurns")).toHaveLength(1);
  expect(oldStarts + startsFor(j, agentId)).toBe(1);
  assertSourceUnchanged(j);
});

test("S2 a queued approved action loses project authorization before start and never sends when capacity becomes free", async () => {
  const j = await setup();
  await j.sc.run("user", { type: "settings.update", payload: { patch: { maxConcurrentAgents: 1 } } });
  const blocker = await j.sc.run("user", { type: "agent.create", payload: { workspaceId: rootWs(j),
    title: "合成并发占位", brief: "只读等待，测试主动停止前不结束", preset: "read_only" } }) as { agentId: string };
  await j.sc.settle();
  expect(j.sc.get("agents", blocker.agentId).status).toBe("running");
  const initial = await preview(j);
  assertReady(j, initial);
  const approved = await approve(j, initial);
  await j.sc.settle();
  const attempt = approved.items[0]!.attempt!;
  expect(j.sc.get("agents", attempt.agentId)).toMatchObject({ status: "queued", queuedReason: "concurrency" });
  expect(startsFor(j, attempt.agentId)).toBe(0);
  await j.sc.run("user", { type: "dot.update", payload: { dotId: j.sc.dotId, projectIds: [] } });
  const stopped = await j.command("/agents/" + encodeURIComponent(blocker.agentId) + "/stop", { reason: "释放合成并发占位" });
  expect(stopped.status, stopped.text).toBe(200);
  await j.sc.settle();
  await j.sc.run("user", { type: "settings.update", payload: { patch: { maxConcurrentAgents: 2 } } });
  await j.sc.settle();
  expect(startsFor(j, attempt.agentId)).toBe(0);
  expect(j.sc.codex.session(attempt.agentId)).toBeNull();
  expect(["starting", "running", "waiting"]).not.toContain(j.sc.get("agents", attempt.agentId).status);
  expect(j.sc.find("agentTurns", { agentId: attempt.agentId })).toEqual([]);
  // Losing permission must still leave a direct owner stop available.
  const pause = await j.command("/work-orders/" + encodeURIComponent(attempt.orderId) + "/control", { revision: 1, action: "pause" });
  expect(pause.status, pause.text).toBe(200);
  expect(j.sc.get("workOrders", attempt.orderId).managed?.paused).toBe(true);
  expect(startsFor(j, attempt.agentId)).toBe(0);
  assertSourceUnchanged(j);
});

test.each(["pause", "cancel"] as const)("S2 a running owner-approved read-only check can %s; no old-card approval or permission reply starts more work", async action => {
  const j = await setup();
  const initial = await preview(j);
  const approved = await approve(j, initial);
  await j.sc.settle();
  const attempt = approved.items[0]!.attempt!;
  const native = j.sc.codex.session(attempt.agentId)!;
  expect(native.turns).toHaveLength(1);
  const permission = native.request({ kind: "agent_approval", body: "合成：请求修改 src/index.ts（不应获准）" });
  await j.sc.settle();
  expect(j.sc.get("requests", permission.id).status).toBe("pending");
  const stopped = await j.command("/work-orders/" + encodeURIComponent(attempt.orderId) + "/control", {
    revision: 1, action, ...(action === "cancel" ? { revisions: [{ workOrderId: attempt.orderId, revision: 1 }] } : {}),
  });
  expect(stopped.status, stopped.text).toBe(200);
  await j.sc.settle();
  if (action === "pause") expect(j.sc.get("workOrders", attempt.orderId).managed?.paused).toBe(true);
  else expect(j.sc.get("workOrders", attempt.orderId).status).toBe("canceled");
  expect(j.sc.get("requests", permission.id).status).toBe("expired");
  expect(j.sc.find("processes", { agentId: attempt.agentId, status: "running" })).toEqual([]);
  expect(j.sc.find("agentTurns", { agentId: attempt.agentId }).every(turn => turn.status !== "running")).toBe(true);
  const latePermission = await j.command("/requests/" + encodeURIComponent(permission.id) + "/respond", { optionId: "accept" });
  expect(latePermission.status).toBeGreaterThanOrEqual(400);
  const retry = await planCall(j, { action: "approve", id: initial.id, version: initial.version, selected: [0] });
  expect([200, 409], retry.text).toContain(retry.status);
  await j.sc.settle();
  expect(j.sc.find("agents", { workOrderId: attempt.orderId })).toHaveLength(1);
  expect(startsFor(j, attempt.agentId)).toBe(1);
  assertSourceUnchanged(j);
});

test("S2 a native request accepted before connection loss becomes uncertain; late events, restart and explicit reconciliation never resend it", async () => {
  const j = await setup({ fakeCodex: { costSource: "token_estimate" } });
  const initial = await preview(j);
  assertReady(j, initial);
  const nativeStart = vi.spyOn(FakeAgentSession.prototype, "startTurn").mockImplementationOnce(async function(this: FakeAgentSession, input) {
    // Record acceptance at the external boundary but withhold the ACK and all
    // native observations. The real supervisor must quarantine this call and
    // the real effect/core recovery path must prohibit a retry.
    this.turns.push(input);
    this.activeTurnId = input.turnId;
    throw new Error("合成：原生端已接受，启动回执连接断开");
  });
  const approved = await approve(j, initial);
  await j.sc.settle();
  const attempt = approved.items[0]!.attempt!;
  const order = () => j.sc.get("workOrders", attempt.orderId);
  const recovery = order().managed!.recovery!;
  expect(recovery).toMatchObject({ effectId: expect.any(String), turnId: expect.any(String) });
  expect(recovery.confirmedAt).toBeUndefined();
  expect(j.sc.get("agentTurns", recovery.turnId).status).not.toBe("running");
  expect(nativeStart).toHaveBeenCalledTimes(1);
  expect(goalCost(j.sc.app.store, order()).unresolved).toBe(1);
  const oldSession = j.sc.codex.session(attempt.agentId)!;
  oldSession.emit({ type: "turn.updated", turnId: recovery.turnId, status: "running", nativeTurnId: "late-native-acceptance" });
  await j.sc.settle();
  expect(order().managed!.recovery).toEqual(recovery);
  expect(j.sc.get("agentTurns", recovery.turnId).status).not.toBe("running");

  j.sc = current = await j.sc.restart({ crash: true, fakeCodex: j.fakeCodex, app: { port: 0, fetch: noExternalFetch } });
  expect(order().managed!.recovery).toEqual(recovery);
  expect(nativeStart).toHaveBeenCalledTimes(1);
  const card = (await list(j))[0]!;
  expect(card.items[0]?.attempt).toMatchObject({ orderId: attempt.orderId, agentId: attempt.agentId });
  const replay = await planCall(j, { action: "approve", id: initial.id, version: initial.version, selected: [0] });
  expect([200, 409], replay.text).toContain(replay.status);
  const redispatch = await j.command("/work-orders/" + encodeURIComponent(attempt.orderId) + "/dispatch", {
    revision: order().managed!.revision, runtimeId: CODEX_RUNTIME_ID, preset: "read_only",
  });
  expect(redispatch.status).toBeGreaterThanOrEqual(400);

  const control = "/work-orders/" + encodeURIComponent(attempt.orderId) + "/control";
  const premature = await j.command(control, { revision: order().managed!.revision, action: "confirm_recovery",
    turnId: recovery.turnId, effectId: recovery.effectId, expectedSeq: 0, checked: true });
  expect(premature.status).toBeGreaterThanOrEqual(400);
  const turn = j.sc.get("agentTurns", recovery.turnId);
  const cost = await j.command("/work-orders/" + encodeURIComponent(attempt.orderId) + "/reconcile-cost", {
    revision: order().managed!.revision, turnId: turn.id, expectedSeq: turn.spend?.seq ?? null,
    costUsd: 0.01, evidence: "合成账单核对：原生端接受过这一轮，原结果未知，记账 USD 0.01，不重发",
  });
  expect(cost.status, cost.text).toBe(200);
  await j.sc.settle();
  const address = { revision: order().managed!.revision, action: "confirm_recovery",
    turnId: recovery.turnId, effectId: recovery.effectId,
    expectedSeq: j.sc.get("agentTurns", recovery.turnId).spend!.seq, checked: true };
  // The bill establishes cost, not a native terminal result. A legacy
  // blanket acknowledgment must not unlock a new ambiguous attempt.
  expect((await j.command(control, address)).status).toBeGreaterThanOrEqual(400);
  const conclusion = { outcome: "unknown", note: "原账已核实，尚未收到原生终态",
    nextCheckAt: new Date(j.sc.clock!.nowMs() + 60_000).toISOString() };
  const reviewed = await j.command(control, { ...address, conclusion });
  expect(reviewed.status, reviewed.text).toBe(200);
  await j.sc.settle();
  expect(order().managed!.recovery).toMatchObject({ conclusion });
  expect(order().managed!.recovery?.confirmedAt).toBeUndefined();
  expect(goalCost(j.sc.app.store, order())).toMatchObject({ totalUsd: 0.01, unresolved: 0 });
  expect(j.sc.find("workOrders")).toHaveLength(1);
  expect(j.sc.find("agents")).toHaveLength(1);
  expect(j.sc.find("agentTurns")).toHaveLength(1);
  expect(j.sc.codex.sessions).toEqual([]);
  expect(nativeStart).toHaveBeenCalledTimes(1);
  // Reconciliation records what the owner checked; it grants no new attempt.
  const afterConfirm = await planCall(j, { action: "approve", id: initial.id, version: card.version, selected: [0] });
  expect([200, 409], afterConfirm.text).toContain(afterConfirm.status);
  await j.sc.settle();
  expect(nativeStart).toHaveBeenCalledTimes(1);
  expect(j.sc.find("agentTurns")).toHaveLength(1);
  assertSourceUnchanged(j);
});

test("S2 chief approves only the chosen member, immutable already-accepted fields survive editing and discard", async () => {
  const j = await setup({}, true);
  const chief = j.sc.one("dots", { role: "chief" });
  const submit = (data: Record<string, unknown>) => j.call("POST", "/dots/" + chief.id + "/plans", {
    sessionId: chief.currentSessionId, contextGeneration: chief.contextGeneration ?? 1, ...data,
  });
  const preview = await submit({ action: "preview", requestId: randomUUID(), text: REQUEST + "；请只读检查项目 A 的文档；先别发布" });
  expect(preview.status, preview.text).toBe(200);
  const initial = preview.json as ConversationPlan;
  expect(initial.items).toHaveLength(2);
  for (const item of initial.items) expect(item).toMatchObject({ dotId: j.sc.dotId, issues: [] });
  const result = await submit({ action: "approve", id: initial.id, version: initial.version, selected: [1] });
  expect(result.status, result.text).toBe(200);
  await j.sc.settle();
  const partial = result.json as ConversationPlan;
  expect(partial.state).toBe("partial");
  expect(partial.items[0]?.attempt).toBeUndefined();
  expect(partial.items[1]?.attempt).toBeDefined();
  const member = j.sc.one("workOrders");
  expect(member.managed?.coordination?.coordinatorId).toBe(chief.id);
  expect(member.description).toContain("先别发布");
  const old = { action: "edit", id: partial.id, version: partial.version };
  const items = partial.items.map(edits);
  expect((await submit({ ...old, items: [items[0], { ...items[1], title: "不同的动作" }] })).status).toBe(409);
  const edited = await submit({ ...old, items: [{ ...items[0], title: "核查导出" }, items[1]] });
  expect(edited.status, edited.text).toBe(200);
  const discarded = await submit({ action: "discard", id: partial.id, version: edited.json.version });
  expect(discarded.status, discarded.text).toBe(200);
  expect(discarded.json.state).toBe("discarded");
  expect(discarded.json.items[1].attempt.orderId).toBe(member.id);
  expect(j.sc.find("agents")).toHaveLength(1);
  expect(startsFor(j, member.managed!.agentId!)).toBe(1);
});

test.each(["session", "quota"])("S2 queued plan fails closed when %s disappears before launch", async reason => {
  const j = await setup();
  await j.sc.run("user", { type: "settings.update", payload: { patch: { maxConcurrentAgents: 1 } } });
  const busy = await j.sc.run("user", { type: "agent.create", payload: { workspaceId: rootWs(j),
    title: "占位", brief: "等待", preset: "read_only" } }) as { agentId: string };
  await j.sc.settle();
  const item = (await approve(j, await preview(j))).items[0]!.attempt!;
  await j.sc.settle();
  expect(j.sc.get("agents", item.agentId).status).toBe("queued");
  if (reason === "quota") j.quota = "exhausted";
  else {
    const sessions = await j.call("GET", "/web-sessions");
    const owner = sessions.json.items.find((s: { current: boolean }) => s.current);
    const other = await browser(j.sc);
    expect((await other.call("DELETE", "/web-sessions/" + owner.id)).status).toBe(200);
  }
  await j.sc.run("user", { type: "agent.stop", payload: { agentId: busy.agentId, by: "user", reason: "释放占位" } });
  await j.sc.settle();
  expect(startsFor(j, item.agentId)).toBe(0);
  expect(j.sc.get("agents", item.agentId).status).toBe("failed");
  assertSourceUnchanged(j);
});

test("S2 an explicit hard limit survives rewriting the title, request and soft budget", async () => {
  const j = await setup();
  const response = await planCall(j, { action: "preview", requestId: randomUUID(), text: REQUEST + "，最多 1 美元" });
  const plan = response.json as ConversationPlan;
  expect(plan.items[0]?.issues.join()).toContain("硬上限");
  const edited = await planCall(j, { action: "edit", id: plan.id, version: plan.version, items: [{
    ...edits(plan.items[0]!), title: "普通检查", description: "核查一下", runtimeId: CODEX_RUNTIME_ID, budgetUsd: 1,
  }] });
  expect(edited.status).toBe(200);
  expect(edited.json.items[0].issues.join()).toContain("硬上限");
  expect((await planCall(j, { action: "approve", id: plan.id, version: edited.json.version, selected: [0] })).status).toBe(409);
  assertNoExecution(j);
});

test("S2 new runtime default after preview cannot inherit a single action approval", async () => {
  const j = await setup();
  const card = await preview(j);
  assertReady(j, card);
  await j.sc.run("user", { type: "settings.update", payload: { patch: { codex: { defaultModel: "another-model" } } } });
  expect((await planCall(j, { action: "approve", id: card.id, version: card.version, selected: [0] })).status).toBe(409);
  expect((await list(j))[0]!.items[0]!.issues.length).toBeGreaterThan(0);
  assertNoExecution(j);
});

test("X02 selected quotation, duplicate approval, and unrelated cache question stay separate", async () => {
  const j = await setup();
  const base = "/dots/" + encodeURIComponent(j.sc.dotId) + "/dialogue";
  const read = async () => {
    const origin = scope(j);
    const res = await j.call("GET", base + "?sessionId=" + encodeURIComponent(origin.sessionId ?? "") +
      "&contextGeneration=" + origin.contextGeneration);
    expect(res.status, res.text).toBe(200);
    return res.json;
  };
  async function discuss(text: string, answer: string) {
    const model = (await read()).model;
    const requestId = randomUUID();
    j.sc.model.script(fauxAssistantMessage(answer));
    const sent = await j.call("POST", base, { ...scope(j), requestId, text, confirmModel: true, modelRevision: model.revision });
    expect(sent.status, sent.text).toBe(200);
    await expect.poll(async () => (await read()).items.find((i: { id: string }) => i.id === requestId)?.answer,
      { timeout: 12000 }).toBe(answer);
    return requestId;
  }
  const ref = await discuss("项目 A 有哪些检查办法？给我两种方案，不要改文件",
    "方案一：检查项目 A 的测试目录\n方案二：只读检查项目 A 的导出模块");
  const prepared = await planCall(j, { action: "preview", requestId: randomUUID(),
    text: "按刚才第二个方案办，先别发布", reference: { kind: "reply", id: ref } });
  expect(prepared.status, prepared.text).toBe(200);
  const plan = prepared.json as ConversationPlan;
  assertReady(j, plan);
  expect(j.sc.find("workOrders")).toEqual([]);
  expect(plan.restrictions).toEqual(expect.arrayContaining(["不要改文件", "先别发布"]));
  const sent = { action: "approve", id: plan.id, version: plan.version, selected: [0] };
  const pair = await Promise.all([planCall(j, sent), planCall(j, sent)]);
  expect(pair.some(r => r.status === 200), pair.map(r => r.text).join(" / ")).toBe(true);
  expect(pair.every(r => r.status === 200 || r.status === 409)).toBe(true);
  await j.sc.settle();
  const order = j.sc.one("workOrders");
  expect(order.description).toContain("导出模块");
  expect(order.description).not.toContain("测试目录");
  const agent = j.sc.one("agents");
  expect(agent).toMatchObject({ preset: "read_only", network: false, effectiveNetwork: false });
  const native = j.sc.codex.session(agent.id)!;
  expect(native.turns).toHaveLength(1);
  expect(native.turns[0]?.text).toContain("先别发布");
  await discuss("顺便解释一下缓存是什么？", "缓存暂存数据，以便之后更快地读取。");
  expect(j.sc.find("workOrders")).toHaveLength(1);
  expect(j.sc.get("workOrders", order.id).description).toBe(order.description);
  expect(j.sc.find("agentTurns")).toHaveLength(1);
  expect(native.turns).toHaveLength(1);
  expect(native.turns[0]?.text).not.toContain("缓存");
  assertSourceUnchanged(j);
});

test("S2 selecting a project once prepares unique downstream choices without dispatch", async () => {
  const j = await setup();
  const reply = await planCall(j, { action: "preview", requestId: randomUUID(), text: "请只读检查项目 未指定 的导出错误" });
  expect(reply.status).toBe(200);
  const card = reply.json as ConversationPlan;
  expect(card.items[0]).toMatchObject({ projectId: null, workspaceId: null, dotId: null, runtimeId: null });
  const response = await planCall(j, { action: "edit", id: card.id, version: card.version,
    items: [{ ...edits(card.items[0]!), projectId: j.sc.projectId }] });
  expect(response.status).toBe(200);
  expect(response.json.version).not.toBe(card.version);
  assertReady(j, response.json as ConversationPlan);
  assertNoExecution(j);
});

test("S2 hard limits added in acceptance criteria cannot be treated as an unrestricted check", async () => {
  const j = await setup();
  const initial = await preview(j);
  assertReady(j, initial);
  const edited = await planCall(j, { action: "edit", id: initial.id, version: initial.version,
    items: [{ ...edits(initial.items[0]!), criterion: "核对所有导出，本次费用不得超过 1 美元" }] });
  expect(edited.status).toBe(200);
  expect(edited.json.items[0].issues.join()).toContain("硬上限");
  expect((await planCall(j, { action: "approve", id: initial.id, version: edited.json.version, selected: [0] })).status).toBe(409);
  assertNoExecution(j);
});

test("S7 A43 pause during a proven preflight wait reaches the real executor, retains no-send evidence and never relaunches", async () => {
  const j = await setup({ fakeCodex: { costSource: "token_estimate" } });
  const plan = await preview(j);
  const start = vi.spyOn(FakeAgentSession.prototype, "startTurn").mockRejectedValueOnce(
    new TurnPreflightError("临时忙，明确未发", { retryAfterMs: 15000 }));
  const { orderId, agentId } = (await approve(j, plan)).items[0]!.attempt!;
  const managed = () => j.sc.get("workOrders", orderId).managed!;
  await expect.poll(() => managed().retryWait?.attempt, { timeout: 7000 }).toBe(1);
  const waiting = managed().retryWait!;
  const path = "/work-orders/" + encodeURIComponent(orderId) + "/control";
  const stopped = await j.command(path, { revision: managed().revision, action: "pause" });
  expect(stopped.status, stopped.text).toBe(200);
  await j.sc.settle();
  expect(managed().retryWait).toBeUndefined();
  expect(managed().recovery).toMatchObject({ turnId: waiting.turnId, effectId: waiting.effectId, notSent: true });
  expect(managed().recovery?.confirmedAt).toBeUndefined();
  expect(j.sc.get("agentTurns", waiting.turnId).spend).toMatchObject({ requests: 0, costUsd: 0, complete: true });
  expect(start).toHaveBeenCalledTimes(1);
  expect(startsFor(j, agentId)).toBe(0);
  assertSourceUnchanged(j);
});

test("S7 A43 pause with login still pending preserves a zero-request receipt for the original plan", async () => {
  const j = await setup({ fakeCodex: { costSource: "token_estimate" } });
  const plan = await preview(j);
  let checking = false;
  const start = vi.spyOn(FakeAgentSession.prototype, "startTurn").mockImplementationOnce(async input => {
    const { signal } = input as typeof input & { signal: AbortSignal };
    checking = true;
    if (!signal.aborted) await new Promise<void>(resolve => signal.addEventListener("abort", () => resolve(), { once: true }));
    throw new TurnPreflightError("原受管尝试已停止，未发送 turn/start");
  });
  const { orderId, agentId } = (await approve(j, plan)).items[0]!.attempt!;
  const managed = () => j.sc.get("workOrders", orderId).managed!;
  await expect.poll(() => checking, { timeout: 7000 }).toBe(true);
  const turnId = j.sc.get("agents", agentId).currentTurnId!;
  const path = "/work-orders/" + encodeURIComponent(orderId) + "/control";
  const stopped = await j.command(path, { revision: managed().revision, action: "pause" });
  expect(stopped.status, stopped.text).toBe(200);
  await j.sc.settle();
  expect(start).toHaveBeenCalledTimes(1);
  expect(startsFor(j, agentId)).toBe(0);
  expect(managed().recovery).toMatchObject({ turnId, notSent: true });
  expect(j.sc.get("agentTurns", turnId).spend).toMatchObject({ requests: 0, costUsd: 0, complete: true, priceRef: "managed-not-sent" });
  const result = await j.command(path, { revision: managed().revision, action: "confirm_recovery", turnId,
    effectId: managed().recovery!.effectId, checked: true, expectedSeq: 0,
    conclusion: { outcome: "not_sent", note: "原请求未发且费用为零" } });
  expect(result.status, result.text).toBe(200);
  expect(managed().recovery?.confirmedAt).toBeTruthy();
  expect(start).toHaveBeenCalledTimes(1);
  assertSourceUnchanged(j);
});

test("S2 final async login preflight rejects before the native call and does not require outcome recovery", async () => {
  const j = await setup({ fakeCodex: { costSource: "token_estimate" } });
  const plan = await preview(j);
  const edit = await planCall(j, { action: "edit", id: plan.id, version: plan.version,
    items: [{ ...edits(plan.items[0]!), budgetUsd: 1 }] });
  expect(edit.status, edit.text).toBe(200);
  const start = vi.spyOn(FakeAgentSession.prototype, "startTurn").mockImplementationOnce(async function(this: FakeAgentSession) {
    j.quota = "exhausted";
    await Promise.resolve();
    try { this.input.confirmManagedLaunch!(); }
    catch { throw new TurnPreflightError("额度已用尽，未发送"); }
    throw new Error("expected a revoked check");
  });
  const item = (await approve(j, edit.json as ConversationPlan)).items[0]!.attempt!;
  await j.sc.settle();
  expect(start).toHaveBeenCalledTimes(1);
  expect(startsFor(j, item.agentId)).toBe(0);
  expect(j.sc.get("agents", item.agentId)).toMatchObject({ status: "failed", briefSent: false });
  const order = j.sc.get("workOrders", item.orderId);
  expect(order.managed?.recovery).toBeUndefined();
  expect(j.sc.get("agents", item.agentId).managedReserveUsd).toBe(1);
  expect(j.sc.one("agentTurns", { agentId: item.agentId }).spend).toMatchObject({
    seq: 0, requests: 0, costUsd: 0, priceRef: "plan-not-sent", complete: true,
  });
  expect(goalCost(j.sc.app.store, order)).toMatchObject({ unresolved: 0, reservedUsd: 0, totalUsd: 0, pending: [] });
  expect((await list(j))[0]!.items[0]!.attempt!.state).toBe("failed");
});

test("S2 editing away a qualified read restriction cannot authorize a wider workspace", async () => {
  const j = await setup();
  const result = await planCall(j, { action: "preview", requestId: randomUUID(), text: REQUEST + "，检查时不要读取 secrets 目录" });
  const card = result.json as ConversationPlan;
  expect(card.restrictions).toContain("检查时不要读取 secrets 目录");
  const edited = await planCall(j, { action: "edit", id: card.id, version: card.version, items: [{
    ...edits(card.items[0]!), title: "只读检查", description: "核查日志",
  }] });
  expect(edited.status).toBe(200);
  expect(edited.json.items[0].issues.join()).toContain("额外的读取范围限制");
  expect((await planCall(j, { action: "approve", id: card.id, version: edited.json.version, selected: [0] })).status).toBe(409);
  assertNoExecution(j);
});

test("S2 uses the real quota service and one explicit, identity-bound refresh, with no probe during planning or approval", async () => {
  const j = await setup({}, false, false);
  const cli = vi.mocked(readLocalQuota);
  cli.mockClear();
  const initial = await preview(j);
  expect(initial.items[0]!.runtimeId).toBeNull();
  expect(cli).not.toHaveBeenCalled();
  const snapshot = await j.call("GET", "/quotas");
  const entries = snapshot.json.items as { refreshable: boolean; id: string }[];
  const codex = entries.find(i => i.refreshable)!;
  cli.mockImplementationOnce(async () => [{ label: "5h", remaining: 42, unit: "percent", resetsAt: null }]);
  const refreshed = await j.call("POST", "/quotas/refresh", { id: codex.id });
  expect(refreshed.status, refreshed.text).toBe(200);
  expect(cli.mock.calls[0]?.[1].verification?.expected).toBe(j.loginGeneration);
  const proposal = await preview(j);
  assertReady(j, proposal);
  const result = await approve(j, proposal);
  await j.sc.settle();
  const id = result.items[0]!.attempt!.agentId;
  expect(j.sc.get("agents", id).status).toBe("running");
  expect(startsFor(j, id)).toBe(1);
  expect(cli).toHaveBeenCalledTimes(1);
});

async function group(j: Journey, text: string) {
  const routed = j.sc.find("dots", { role: "chief" })[0] ?? j.sc.get("dots", j.sc.dotId);
  const post = (body: Record<string, unknown>) => j.call("POST", "/dots/" + routed.id + "/plans", {
    sessionId: routed.currentSessionId, contextGeneration: routed.contextGeneration ?? 1, ...body,
  });
  const p = await post({ action: "preview", requestId: randomUUID(), text });
  expect(p.status, p.text).toBe(200);
  const plan = p.json as ConversationPlan;
  expect(plan.items.map(i => i.issues)).toEqual(plan.items.map(() => []));
  const send = (selected: number[]) => post({ action: "approve_group", id: plan.id, version: plan.version, selected });
  return { post, send, plan };
}

async function acceptCheck(j: Journey, item: PlanItem, waitingId?: string) {
  const { agentId, orderId } = item.attempt!;
  const session = j.sc.codex.session(agentId)!;
  await session.submitReport({ status: "done", summary: EVIDENCE, changes: "只读" });
  session.endTurn();
  await j.sc.settle();
  const order = j.sc.get("workOrders", orderId);
  expect(order.status).toBe("working");
  if (waitingId) expect(startsFor(j, waitingId)).toBe(0);
  const r = await j.command("/work-orders/" + encodeURIComponent(orderId) + "/review", {
    revision: 1, criterionId: order.managed!.criteria[0]!.id, status: "passed", evidence: EVIDENCE,
  });
  expect(r.status, r.text).toBe(200);
  await j.sc.settle();
}

test("S3 an atomic group advances only the approved successor on current acceptance, not on report or retry", async () => {
  const j = await setup({ fakeCodex: { costSource: "unmetered" } });
  const { plan, send, post } = await group(j, REQUEST + "；第一项通过后检查项目 A 的文档；核对项目 A 的缓存");
  expect(plan.items[1]?.dependsOn).toEqual([0]);
  expect((await send([1, 2])).status).toBe(400);
  expect((await send([0, 0])).status).toBe(400);
  expect((await post({ action: "approve", id: plan.id, version: plan.version, selected: [1] })).status).toBe(400);
  assertNoExecution(j);
  const approved = await send([0, 1]);
  expect(approved.status, approved.text).toBe(200);
  await j.sc.settle();
  const card = approved.json as ConversationPlan;
  const a = card.items[0]!.attempt!, b = card.items[1]!.attempt!;
  expect(card.state).toBe("partial");
  expect(card.items[2]!.attempt).toBeUndefined();
  expect(a.goalId).toBeTruthy();
  expect(b.goalId).toBe(a.goalId);
  expect(j.sc.get("workOrders", b.orderId).managed?.dependsOn).toEqual([a.orderId]);
  expect(startsFor(j, a.agentId)).toBe(1);
  expect(startsFor(j, b.agentId)).toBe(0);
  const projection = () => coordinationProjection(j.sc.app.store, j.sc.get("workOrders", b.orderId))!;
  expect(projection().result.duties.find(d => d.workOrderId === b.orderId)?.kind).toBe("wait");
  expect((await send([0, 1])).status).toBe(200);
  expect((await send([0, 1, 2])).status).toBe(409);
  await acceptCheck(j, card.items[0]!, b.agentId);
  expect(startsFor(j, b.agentId)).toBe(1);
  expect(j.sc.find("agents")).toHaveLength(2);
  const fresh = (await list(j))[0]!;
  expect(fresh.items[0]!.attempt!.outcome).toBe("verified");
  expect(fresh.items[1]!.attempt!.outcome).toBe("active");
  expect(fresh.items[2]!.attempt).toBeUndefined();
});

test.each([false, true])("S3 chief answers beside two checks, pauses one and delivers only current evidence (revise second: %s)", async revise => {
  const j = await setup({ fakeCodex: { costSource: "unmetered" } }, true);
  const { post, send } = await group(j, REQUEST + "；请核对项目 A 的说明文档；先别发布");
  const answers = await Promise.all([send([0, 1]), send([0, 1])]);
  const response = answers.find(x => x.status === 200);
  expect(response, answers.map(r => r.text).join("\n")).toBeDefined();
  const card = response!.json as ConversationPlan;
  await j.sc.settle();
  const a = card.items[0]!.attempt!, b = card.items[1]!.attempt!;
  expect(startsFor(j, a.agentId)).toBe(1);
  expect(startsFor(j, b.agentId)).toBe(1);
  expect(j.sc.find("workOrders")).toHaveLength(2);
  const chief = j.sc.one("dots", { role: "chief" });
  const origin = { sessionId: chief.currentSessionId, contextGeneration: chief.contextGeneration ?? 1 };
  const base = "/dots/" + chief.id + "/dialogue";
  const read = async () => (await j.call("GET", base + "?sessionId=" + encodeURIComponent(origin.sessionId!) +
    "&contextGeneration=" + origin.contextGeneration)).json;
  const model = (await read()).model;
  const requestId = randomUUID();
  j.sc.model.script(fauxAssistantMessage("缓存用于复用先前的结果。"));
  const sent = await j.call("POST", base, { ...origin, requestId, text: "什么是缓存？", confirmModel: true, modelRevision: model.revision });
  expect(sent.status, sent.text).toBe(200);
  await expect.poll(async () => (await read()).items.find((i: { id: string }) => i.id === requestId)?.answer,
    { timeout: 12000 }).toBe("缓存用于复用先前的结果。");
  const stop = await j.command("/work-orders/" + encodeURIComponent(a.orderId) + "/control", { revision: 1, action: "pause" });
  expect(stop.status, stop.text).toBe(200);
  await j.sc.settle();
  if (revise) {
    // A completed execution without an acceptance decision is still editable.
    const original = j.sc.codex.session(b.agentId)!;
    await original.submitReport({ status: "done", summary: "已核对初稿", changes: "只读" });
    original.endTurn();
    await j.sc.settle();
    const endpoint = "/work-orders/" + encodeURIComponent(b.orderId);
    const change = await j.command(endpoint + "/control", { revision: 1, action: "revise",
      description: "仅检查项目 A 中文文档，保持离线，不发布", criteria: ["列出中文文档中的缺失示例"] });
    expect(change.status, change.text).toBe(200);
    await j.sc.settle();
    const old = await j.command(endpoint + "/review", { revision: 1, criterionId: "r1-c1", status: "passed", evidence: "上一版依据" });
    expect(old.status).toBeGreaterThanOrEqual(400);
    expect((await send([0, 1])).status).toBe(200);
    await j.sc.settle();
    expect(j.sc.find("agentTurns")).toHaveLength(2);
    expect(j.sc.get("workOrders", b.orderId).managed?.planApproval).toBeUndefined();
    const fresh = await j.command(endpoint + "/dispatch", { revision: 2, runtimeId: CODEX_RUNTIME_ID, preset: "read_only" });
    expect(fresh.status, fresh.text).toBe(200);
    await j.sc.settle();
    const updated = j.sc.get("workOrders", b.orderId).managed!;
    expect(updated.agentId).not.toBe(b.agentId);
    const review = j.sc.codex.session(updated.agentId!)!;
    await review.submitReport({ status: "done", summary: "中文文档缺少导出示例", changes: "只读" });
    review.endTurn();
    await j.sc.settle();
    expect(goalSummary(j.sc.find("workOrders")).completed).toBe(0);
    const accepted = await j.command(endpoint + "/review", { revision: 2, criterionId: updated.criteria[0]!.id,
      status: "passed", evidence: "核对 README.md，当前中文版未列出导出示例。" });
    expect(accepted.status, accepted.text).toBe(200);
    await j.sc.settle();
  } else await acceptCheck(j, card.items[1]!);
  expect(goalSummary(j.sc.find("workOrders"))).toMatchObject({ status: "partial", completed: 1, total: 2 });
  const result = (await post({ action: "list" })).json.plans[0] as ConversationPlan;
  expect(result.items[0]!.attempt!.outcome).toBe("stopped");
  expect(result.items[1]!.attempt).toMatchObject({ goalId: b.goalId, groupSize: 2 });
  expect(result.items[1]!.attempt!.outcome).toBe(revise ? "changed" : "verified");
  expect(j.sc.find("agents")).toHaveLength(revise ? 3 : 2);
  expect(j.sc.find("agentTurns")).toHaveLength(revise ? 3 : 2);
});

test("S3 an unavailable named specialist cannot be silently replaced by the only eligible default", async () => {
  const j = await setup({}, true);
  const { dotId } = await j.sc.run("user", { type: "dot.create", payload: { name: "回归助手", charter: "复核回归结果",
    projectIds: [j.sc.projectId], permissionCeiling: "read_only", model: { provider: "faux", modelId: "faux-1" } } }) as { dotId: string };
  await j.sc.settle();
  await j.sc.run("user", { type: "dot.archive", payload: { dotId, confirm: true } });
  const chief = j.sc.one("dots", { role: "chief" });
  for (const name of ["回归助手", "外部助手", "小王"]) {
    const p = await j.call("POST", "/dots/" + chief.id + "/plans", { sessionId: chief.currentSessionId,
      contextGeneration: chief.contextGeneration ?? 1, action: "preview", requestId: randomUUID(), text: REQUEST + "，交给" + name });
    expect(p.status, p.text).toBe(200);
    const item = (p.json as ConversationPlan).items[0]!;
    expect(item.dotId).toBeNull();
    expect(item.issues.join("")).toContain("指定的负责人");
    expect(item.owners.map(o => o.id)).toEqual([j.sc.dotId]);
  }
  assertNoExecution(j);
});

test("S3 competing group decisions with different first items cannot both create a shared member", async () => {
  const j = await setup({ fakeCodex: { costSource: "unmetered" } });
  const { send, post } = await group(j, REQUEST + "；检查项目 A 的文档；核对项目 A 的缓存");
  const attempts = await Promise.all([send([0, 1]), send([1, 2])]);
  expect(attempts.map(a => a.status).sort(), attempts.map(a => a.text).join(" ")).toEqual([200, 409]);
  await j.sc.settle();
  const result = (await post({ action: "list" })).json.plans[0] as ConversationPlan;
  expect(result.items[1]?.attempt).toBeDefined();
  expect(result.items.filter(x => x.attempt)).toHaveLength(2);
  expect(j.sc.find("workOrders")).toHaveLength(2);
  expect(j.sc.find("agents")).toHaveLength(2);
  expect(j.sc.find("agentTurns")).toHaveLength(2);
});

test("S3 changing the draft or losing capacity invalidates a whole approval without a partial start", async () => {
  const j = await setup();
  const { send, post, plan } = await group(j, REQUEST + "；检查项目 A 的文档");
  const edit = await post({ action: "edit", id: plan.id, version: plan.version,
    items: plan.items.map((item,i) => ({...edits(item), ...(i === 1 && { description: "只检查项目 A 的中文文档" }) })) });
  expect(edit.status, edit.text).toBe(200);
  expect((await send([0, 1])).status).toBe(409);
  j.quota = "exhausted";
  expect((await post({ action: "approve_group", id: plan.id, version: edit.json.version, selected: [0, 1] })).status).toBe(409);
  assertNoExecution(j);
});

test("S3 no successor is sent until the accepted result's outstanding cost is reconciled", async () => {
  const j = await setup({ fakeCodex: { costSource: "token_estimate" } });
  const { send } = await group(j, REQUEST + "，然后核对项目 A 的文档");
  const approved = await send([0, 1]);
  expect(approved.status, approved.text).toBe(200);
  const card = approved.json as ConversationPlan;
  await j.sc.settle();
  const a = card.items[0]!.attempt!, b = card.items[1]!.attempt!;
  await acceptCheck(j, card.items[0]!, b.agentId);
  expect(goalCost(j.sc.app.store, j.sc.get("workOrders", a.orderId)).unresolved).toBe(1);
  expect(startsFor(j, b.agentId)).toBe(0);
  const turn = j.sc.one("agentTurns", { agentId: a.agentId });
  const paid = await j.command("/work-orders/" + encodeURIComponent(a.orderId) + "/reconcile-cost", {
    revision: 1, turnId: turn.id, expectedSeq: turn.spend?.seq ?? null, costUsd: 0.01, evidence: "合成测试账单已核实费用 USD 0.01",
  });
  expect(paid.status, paid.text).toBe(200);
  await j.sc.settle();
  expect(startsFor(j, b.agentId)).toBe(1);
});

test("S3 group pause cancels the queued successor and the old decision remains read-only", async () => {
  const j = await setup({ fakeCodex: { costSource: "unmetered" } });
  const { send } = await group(j, REQUEST + "；第一项通过后核对项目 A 的文档");
  const card = (await send([0, 1])).json as ConversationPlan;
  await j.sc.settle();
  const [a,b] = card.items.map(x => x.attempt!);
  const pause = await j.command("/goals/" + a!.goalId + "/control", { action: "pause",
    revisions: card.items.map(x => ({ workOrderId: x.attempt!.orderId, revision: 1 })) });
  expect(pause.status, pause.text).toBe(200);
  await j.sc.settle();
  expect((await send([0, 1])).status).toBe(200);
  await j.sc.settle();
  expect(j.sc.get("workOrders", b!.orderId).managed?.paused).toBe(true);
  expect(startsFor(j, b!.agentId)).toBe(0);
  expect(j.sc.find("agentTurns")).toHaveLength(1);
});

test("S3 a 17-step chain can be approved in parts, with prior acceptance pinned before each new decision", async () => {
  const j = await setup({ fakeCodex: { costSource: "unmetered" } }, true);
  const { post, plan } = await group(j, REQUEST + Array.from({ length: 16 }, (_, i) =>
    "；然后核对项目 A 的文档" + (i + 1)).join(""));
  expect(plan.items).toHaveLength(17);
  const submit = (version: string, index: number) =>
    post({ action: "approve", id: plan.id, version, selected: [index] });
  const first = await submit(plan.version, 0);
  expect(first.status, first.text).toBe(200);
  const card = first.json as ConversationPlan;
  await j.sc.settle();
  const a = card.items[0]!.attempt!;
  expect(card.items[1]!.attempt).toBeUndefined();
  expect((await submit(card.version, 1)).status).toBe(409);
  expect(j.sc.find("agents")).toHaveLength(1);
  await acceptCheck(j, card.items[0]!);
  const current = (await post({ action: "list" })).json.plans[0] as ConversationPlan;
  const second = await submit(current.version, 1);
  expect(second.status, second.text).toBe(200);
  await j.sc.settle();
  const b = (second.json as ConversationPlan).items[1]!.attempt!;
  expect(b.goalId).not.toBe(a.goalId);
  expect(j.sc.get("workOrders", b.orderId).managed!.planApproval?.priorChecks).toEqual([{
    index: 0, version: plan.version, revision: 1, workOrderId: a.orderId, agentId: a.agentId,
  }]);
  expect(startsFor(j, a.agentId)).toBe(1);
  expect(startsFor(j, b.agentId)).toBe(1);
  expect(j.sc.find("agents")).toHaveLength(2);
});

test("S3 reassigning the first item revokes all unsent descendants and preserves unrelated work", async () => {
  const j = await setup({ fakeCodex: { costSource: "unmetered" } }, true);
  const { post, send } = await group(j, REQUEST + "；然后检查项目 A 文档；然后核对项目 A 示例；检查项目 A 缓存");
  const approved = await send([0, 1, 2, 3]);
  expect(approved.status, approved.text).toBe(200);
  await j.sc.settle();
  const [a, b, c, d] = (approved.json as ConversationPlan).items.map(x => x.attempt!);
  expect([a, b, c, d].map(item => startsFor(j, item!.agentId))).toEqual([1, 0, 0, 1]);
  const endpoint = "/work-orders/" + encodeURIComponent(a!.orderId);
  const pause = await j.command(endpoint + "/control", { revision: 1, action: "pause" });
  expect(pause.status, pause.text).toBe(200);
  await j.sc.settle();
  const { dotId } = await j.sc.run("user", { type: "dot.create", payload: { name: "新接手人", charter: "检查接口",
    projectIds: [j.sc.projectId], permissionCeiling: "read_only", model: { provider: "faux", modelId: "faux-1" } } }) as { dotId: string };
  await j.sc.settle();
  const transfer = await j.command(endpoint + "/reassign", { revision: 2, item: {
    dotId, title: "改交新接手人", description: "只检查项目 A 接口", criteria: ["列出接口清单"],
    scope: { kind: "project", projectId: j.sc.projectId, workspaceId: rootWs(j) },
  } });
  expect(transfer.status, transfer.text).toBe(200);
  await j.sc.settle();
  expect((await send([0, 1, 2, 3])).status).toBe(200);
  await j.sc.settle();
  for (const child of [b!, c!]) {
    const order = j.sc.get("workOrders", child.orderId);
    expect(order.managed?.revision).toBe(2);
    expect(order.managed?.planApproval).toBeUndefined();
    expect(order.managed?.agentId).toBeUndefined();
    expect(j.sc.get("agents", child.agentId).status).toBe("archived");
    expect(startsFor(j, child.agentId)).toBe(0);
  }
  expect(j.sc.one("workOrders", { dotId }).managed?.planApproval).toBeUndefined();
  expect(j.sc.get("agents", d!.agentId).status).toBe("running");
  expect(j.sc.find("agentTurns")).toHaveLength(2);
  const latest = (await post({ action: "list" })).json.plans[0] as ConversationPlan;
  expect(latest.items[0]!.attempt?.goalId).toBeUndefined();
  expect(latest.items[3]!.attempt).toMatchObject({ goalId: d!.goalId, groupSize: 4 });
});

test("S3 switching off automatic coordination rejects new groups but still permits newly previewed single checks", async () => {
  const j = await setup({ fakeCodex: { costSource: "unmetered" } }, true);
  const { send } = await group(j, REQUEST + "；然后检查项目 A 文档");
  j.sc = current = await j.sc.restart({ fakeCodex: j.fakeCodex, app: {
    port: 0, fetch: noExternalFetch, hostEnv: { ...j.sc.hostEnv, OPENDOTS_DISABLE_COORDINATION: "1" },
  } });
  await j.sc.settle();
  const blocked = await send([0, 1]);
  expect(blocked.status, blocked.text).toBe(503);
  assertNoExecution(j);
  // Re-probe the restarted executor and approve only a freshly reviewed binding.
  await j.sc.run("user", { type: "runtime.probe", payload: { runtimeId: CODEX_RUNTIME_ID } });
  await j.sc.settle();
  const { post, plan } = await group(j, REQUEST + "；然后检查项目 A 文档");
  const first = await post({ action: "approve", id: plan.id, version: plan.version, selected: [0] });
  expect(first.status, first.text).toBe(200);
  const card = first.json as ConversationPlan;
  await j.sc.settle();
  await acceptCheck(j, card.items[0]!);
  const second = await post({ action: "approve", id: plan.id, version: card.version, selected: [1] });
  expect(second.status, second.text).toBe(503);
  expect(j.sc.find("agentTurns")).toHaveLength(1);
});

test("S3 a later batch cannot start on expired evidence even after it was approved and queued", async () => {
  const j = await setup({ fakeCodex: { costSource: "unmetered" } }, true);
  await j.sc.run("user", { type: "settings.update", payload: { patch: { maxConcurrentAgents: 1 } } });
  const { post, plan } = await group(j, REQUEST + "；然后检查项目 A 文档");
  const first = await post({ action: "approve", id: plan.id, version: plan.version, selected: [0] });
  expect(first.status, first.text).toBe(200);
  await j.sc.settle();
  const card = first.json as ConversationPlan;
  await acceptCheck(j, card.items[0]!);
  const busy = await j.sc.run("user", { type: "agent.create", payload: { workspaceId: rootWs(j),
    title: "占位", brief: "等待", preset: "read_only" } }) as { agentId: string };
  await j.sc.settle();
  const second = await post({ action: "approve", id: plan.id, version: card.version, selected: [1] });
  expect(second.status, second.text).toBe(200);
  await j.sc.settle();
  const next = (second.json as ConversationPlan).items[1]!.attempt!;
  expect(j.sc.get("agents", next.agentId).status).toBe("queued");
  const source = j.sc.get("workOrders", card.items[0]!.attempt!.orderId);
  const criterionId = source.managed!.criteria[0]!.id;
  const expire = await j.command("/work-orders/" + encodeURIComponent(source.id) + "/control", {
    action: "expire_evidence", revision: 1, criterionId, confirmed: true,
    expectedFingerprint: evidenceControlFingerprint(source, criterionId),
  });
  expect(expire.status, expire.text).toBe(200);
  await j.sc.run("user", { type: "agent.stop", payload: { agentId: busy.agentId, by: "user", reason: "释放占位" } });
  await j.sc.settle();
  expect(startsFor(j, next.agentId)).toBe(0);
  expect((await post({ action: "list" })).json.plans[0].items[0].attempt.outcome).toBe("changed");
});
