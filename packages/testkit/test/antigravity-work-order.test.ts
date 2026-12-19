// SPDX-License-Identifier: GPL-3.0-or-later
// Server, Antigravity adapter, report MCP and billing are real. The CLI and Gemini upstream are offline fixtures.
import { writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { ANTIGRAVITY_RUNTIME_ID, antigravityCapabilities, supportedLevels } from "@opendots/contracts";
import { afterEach, expect, test } from "vitest";
import { defaultRuntimeBindings } from "../../server/src/runtimes/bindings.ts";
import { FakeAcp, Scenario, git, type ScenarioOptions } from "../src/index.ts";
import { reach, spawnApproved } from "./m4-acp-helpers.ts";

const MODEL = "gemini-4-neon";
const KEY = "fake-gemini-upstream-secret";
const MODEL_PATH = `/v1beta/models/${MODEL}:generateContent`;
const RUNTIME_ID = ANTIGRAVITY_RUNTIME_ID;
let scenario: Scenario | null = null;
let upstream: Server | null = null;

afterEach(async () => {
  try {
    await scenario?.close();
  } finally {
    scenario = null;
    const server = upstream;
    upstream = null;
    if (server?.listening) {
      await new Promise<void>((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections();
      });
    }
  }
});

test("Antigravity 接单、批准工作区改动、MCP 汇报、重启恢复并按轮次入账", async () => {
  const calls: { path: string | undefined; key: string | string[] | undefined }[] = [];
  const server = createServer((req, res) => {
    calls.push({ path: req.url, key: req.headers["x-goog-api-key"] });
    req.resume();
    req.once("end", () => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ usageMetadata: { promptTokenCount: 100_000, candidatesTokenCount: 5000 } }));
    });
  });
  upstream = server;
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const upstreamUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  let previousReportAuth: string | undefined;

  const fake = new FakeAcp({
    agent: ({ index, spec }) => ({
      agentInfo: { name: "antigravity-offline", version: "1.5.25" },
      configOptions: [{ id: "model", category: "model", name: "Model", type: "select", currentValue: MODEL, options: [{ value: MODEL, name: MODEL }] }],
      modes: { currentModeId: "accept-edits", availableModes: [{ id: "default", name: "Default" }, { id: "accept-edits", name: "Accept edits" }] },
      prompt: async (turn) => {
        if (index === 0) {
          const toolCallId = "write-note";
          const rawInput = { TargetFile: join(spec.cwd, "NOTES.md"), CodeContent: "# Test note\n" };
          turn.raw({ sessionUpdate: "tool_call", toolCallId, name: "write_to_file", title: "Write note", kind: "edit", status: "in_progress", rawInput });
          const permission = await turn.permission({ toolCallId, kind: "edit" });
          expect(permission.outcome).toEqual({ outcome: "selected", optionId: "allow-once" });
          writeFileSync(rawInput.TargetFile, rawInput.CodeContent);
          await turn.toolUpdate(toolCallId, { status: "completed" });
        }
        const baseUrl = spec.env.GOOGLE_GEMINI_BASE_URL!;
        const token = spec.env.GEMINI_API_KEY!;
        expect(baseUrl).toBe(scenario!.app.modelProxy.baseUrl(RUNTIME_ID));
        expect(token).not.toBe(KEY);
        const response = await fetch(`${baseUrl}${MODEL_PATH}`, {
          method: "POST",
          headers: { "x-goog-api-key": token, "content-type": "application/json" },
          body: JSON.stringify({ contents: [{ parts: [{ text: "offline fixture" }] }] }),
        });
        expect(response.status).toBe(200);
        await response.arrayBuffer();
        if (index !== 0) {
          const activeReport = fake.reportServer(spec.agentId!);
          expect(activeReport).not.toBeNull();
          expect(previousReportAuth).toBeDefined();
          expect(activeReport!.headers.Authorization).not.toBe(previousReportAuth);
          const stale = await fetch(activeReport!.url, {
            method: "POST",
            headers: { Authorization: previousReportAuth!, "content-type": "application/json" },
            body: "{}",
            signal: AbortSignal.timeout(5_000),
          });
          expect(stale.status).toBe(401);
          await stale.arrayBuffer();
        }
        await turn.chunk(index === 0 ? "说明已写好。" : "说明已复核。", `message-${index}`);
        await fake.submitReport(spec.agentId!, { status: "done", summary: index === 0 ? "添加 NOTES.md" : "复核 NOTES.md" });
        return "end_turn";
      },
    }),
  });

  const app: ScenarioOptions["app"] = {
    runtimeBindings: {
      createAntigravityDriver: (deps) => defaultRuntimeBindings.createAntigravityDriver({ ...deps, processes: fake.wrap(deps.processes, deps.runtime) }),
      probeAntigravityRuntime: async ({ runtime }) => ({
        state: "ready", version: "1.5.25", versionMessage: null, models: [MODEL], efforts: [], supportedLevels: supportedLevels(runtime),
        capabilities: antigravityCapabilities(), message: null,
      }),
    },
  };
  scenario = await Scenario.create({ chief: true, dots: [{ name: "项目助手", charter: "处理项目工单" }], app });
  const sc = scenario;
  expect(sc.get("agentRuntimes", RUNTIME_ID)).toMatchObject({ source: "builtin", enabled: false });
  await sc.putSecret("agy-gemini", KEY);
  await sc.run("user", {
    type: "runtime.update",
    payload: { runtimeId: RUNTIME_ID, enabled: true, defaultModel: MODEL,
      antigravity: { auth: "api_key", executable: process.execPath },
      modelApi: { upstreamUrl, secretName: "agy-gemini", useProxy: true },
      price: { inputPerM: 1, outputPerM: 2, cacheReadPerM: 0, cacheWritePerM: 0 },
    },
  });
  await sc.until("Antigravity 已就绪", () => sc.get("agentRuntimes", RUNTIME_ID).status.state === "ready");

  const { workOrderId } = await sc.issueWorkOrder({ title: "补充项目说明", budgetUsd: 1 });
  await sc.dotTool("work_order_update", { workOrderId, status: "working" });
  const { workspaceId } = await sc.dotTool<{ workspaceId: string }>("workspace_request", {
    projectId: sc.projectId, kind: "worktree", shortName: "agy-notes", workOrderId,
  });
  await sc.until("工单工作区已就绪", () => sc.get("workspaces", workspaceId).status === "ready");
  const ws = sc.get("workspaces", workspaceId);
  const { agentId, approvalRequestId } = await spawnApproved(sc, {
    agent: "antigravity", title: "写说明", brief: "添加 NOTES.md，完成后汇报。", workspaceId, workOrderId, preset: "ask", model: MODEL, changeScope: ["NOTES.md"],
  });
  expect(sc.get("requests", approvalRequestId!)).toMatchObject({ kind: "spawn_approval", data: { runtimeId: RUNTIME_ID, runtimeKind: "antigravity", effectiveNetwork: true } });
  await reach(sc, "Agent 等待单次写入批准", () => sc.find("requests", { agentId, kind: "agent_approval", status: "pending" }).length === 1);
  const request = sc.one("requests", { agentId, kind: "agent_approval" });
  expect(request).toMatchObject({ nativeMethod: "antigravity/tool_approval", nativeParams: { opendotsWorkspaceWrite: true } });
  expect(git(ws.path, "status", "--porcelain")).toBe("");
  await sc.run("user", { type: "request.respond", payload: { requestId: request.id, by: "user", optionId: "allow-once", text: null } });
  await reach(sc, "第一轮汇报和计量完成", () => sc.get("agents", agentId).status === "completed" && sc.one("agentTurns", { agentId }).spend?.complete === true);

  const agent = sc.get("agents", agentId);
  expect(agent).toMatchObject({ driver: "antigravity", runtimeId: RUNTIME_ID, preset: "ask", workOrderId, workspaceId });
  const first = fake.process(agentId)!;
  expect(first.agent.setModes).toEqual([{ sessionId: agent.nativeThreadId, modeId: "default" }]);
  expect(first.agent.newSessions[0]).toMatchObject({ cwd: ws.path });
  expect(sc.app.proxyTokens.lookup(first.spec.env.GEMINI_API_KEY!)).toMatchObject({ agentId, runtimeId: RUNTIME_ID, generation: agent.generation });
  const turn = sc.one("agentTurns", { agentId });
  expect(turn.report).toMatchObject({ status: "done", summary: "添加 NOTES.md" });
  expect(turn.spend).toMatchObject({ source: "proxy_estimate", requests: 1, model: MODEL, inputTokens: 100_000, outputTokens: 5000, priceRef: RUNTIME_ID });
  expect(turn.spend?.costUsd).toBeCloseTo(0.11, 10);
  expect(git(ws.path, "rev-parse", "HEAD")).toBe(turn.checkpointCommit);

  previousReportAuth = fake.reportServer(agentId)?.headers.Authorization;
  scenario = await sc.restart({ app });
  const restarted = scenario;
  expect(restarted.get("agents", agentId)).toMatchObject({ nativeThreadId: agent.nativeThreadId, sessionLoaded: false });
  expect(restarted.app.proxyTokens.lookup(first.spec.env.GEMINI_API_KEY!)).toBeNull();
  await restarted.run("user", { type: "agent.message.send", payload: { agentId, text: "复核项目说明", mode: "queue", from: "user" } });
  await reach(restarted, "恢复会话后第二轮汇报和计量完成", () => {
    const turns = restarted.find("agentTurns", { agentId });
    return turns.length === 2 && turns.every((t) => t.status === "completed" && t.spend?.complete === true);
  });
  const resumed = fake.process(agentId)!;
  expect(resumed.agent.newSessions).toEqual([]);
  expect(resumed.agent.resumes).toMatchObject([{ sessionId: agent.nativeThreadId, cwd: ws.path }]);
  expect(resumed.spec.env.GEMINI_API_KEY).not.toBe(first.spec.env.GEMINI_API_KEY);
  expect(restarted.get("agentTurns", turn.id).spend).toEqual(turn.spend);
  expect(restarted.find("agentTurns", { agentId }).find((t) => t.id !== turn.id)).toMatchObject({ report: { summary: "复核 NOTES.md" }, spend: { source: "proxy_estimate", requests: 1 } });
  expect(calls).toEqual([{ path: MODEL_PATH, key: KEY }, { path: MODEL_PATH, key: KEY }]);
  expect(fake.errors).toEqual([]);
}, 120_000);
