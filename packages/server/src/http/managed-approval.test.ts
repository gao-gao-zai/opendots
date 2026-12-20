// SPDX-License-Identifier: GPL-3.0-or-later
import { randomUUID } from "node:crypto";
import { CODEX_RUNTIME_ID } from "@opendots/contracts";
import { expect, it } from "vitest";
import { fx } from "../store/fixtures.ts";
import { makeHarness } from "./test-helpers.ts";

it("专用批准要求实时核对同一登录代次，换号、探测失败和未提供标识不复用旧授权", async () => {
  const login = randomUUID();
  let generation: string | undefined = login;
  let ok = true;
  let count = 0;
  const h = await makeHarness({ probeForApproval: async () => {
    count++;
    const runtime = fx.agentRuntime();
    h.store.append({ type: "runtime.updated", payload: { ...runtime, id: CODEX_RUNTIME_ID, kind: "codex",
      status: { ...runtime.status, state: "ready", loginGeneration: generation } } });
    return ok;
  } });
  const w = fx.workflow({ managedRevision: 1, approvalRequestId: "rq",
    runtimeSnapshot: [{ accountId: "acc:codex:default", runtimeId: CODEX_RUNTIME_ID,
      loginGeneration: login, configHash: "a".repeat(64), kind: "codex" }] });
  h.store.append({ type: "workflow.updated", payload: w });
  h.store.append({ type: "request.updated", payload: fx.request({ id: "rq", kind: "workflow_approval",
    status: "pending", data: { workflowId: w.id } }) });
  const send = (optionId = "approve") => h.request("POST", "/api/v1/requests/rq/respond", {
    body: { commandId: randomUUID(), optionId },
  });
  ok = false;
  expect((await send()).status).toBe(409);
  ok = true;
  generation = randomUUID();
  expect((await send()).status).toBe(409);
  generation = undefined;
  expect((await send()).status).toBe(409);
  expect(h.sink.commands).toHaveLength(0);
  const base = fx.workOrder();
  h.store.append({ type: "work_order.updated", payload: { ...base, id: "wo_1", managed: {
    goalId: "goal", goalTitle: "test", scope: { kind: "materials" }, revision: 1, criteria: [],
    paused: false, history: [], dependsOn: [],
  }, executionPolicy: { ...base.executionPolicy, strategy: "workflow", workflowId: w.id } } });
  const verdict = (status: string) => h.request("POST", "/api/v1/work-orders/wo_1/review", {
    body: { commandId: randomUUID(), revision: 1, criterionId: "check", status, evidence: "proof" },
  });
  expect((await verdict("passed")).status).toBe(409);
  expect((await verdict("na")).status).toBe(409);
  expect((await h.request("POST", "/api/v1/work-orders/wo_1/control", { body: {
    commandId: randomUUID(), revision: 1, action: "revise", description: "test", criteria: ["proof"], reuseWorkflowId: w.id,
  } })).status).toBe(409);
  expect((await verdict("failed")).status).toBe(200);
  generation = login;
  expect((await send()).status).toBe(200);
  expect((await send("adjust")).status).toBe(200);
  expect(count).toBe(7);
});
