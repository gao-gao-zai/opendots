// SPDX-License-Identifier: GPL-3.0-or-later
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { CLAUDE_RUNTIME_ID } from "@opendots/contracts";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import type { FakeClaudeSession, Scenario } from "../src/index.ts";
import { ANTHROPIC_KEY, ANTHROPIC_SECRET, claudeScenario, untilAll, type SpawnResult } from "./m4-claude-helpers.ts";

vi.setConfig({ testTimeout: 120_000 });

let s: Scenario | null = null;
let upstream: Server;
let upstreamUrl = "";

beforeEach(async () => {
  upstream = createServer((req, res) => {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      const model = (JSON.parse(body) as { model: string }).model;
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ model, usage: { input_tokens: 100_000, output_tokens: 1000 } }));
    });
  });
  await new Promise<void>((r) => upstream.listen(0, "127.0.0.1", () => r()));
  upstreamUrl = `http://127.0.0.1:${(upstream.address() as AddressInfo).port}`;
});

afterEach(async () => {
  await s?.close();
  s = null;
  await new Promise<void>((r) => {
    upstream.close(() => r());
    upstream.closeAllConnections();
  });
});

async function callModel(sess: FakeClaudeSession, model: string): Promise<number> {
  const api = sess.params.modelApi!;
  const res = await fetch(`${api.baseUrl}/v1/messages`, {
    method: "POST",
    headers: { "x-api-key": api.token, "content-type": "application/json", "anthropic-version": "2023-06-01" },
    body: JSON.stringify({ model, max_tokens: 10, messages: [{ role: "user", content: "hi" }] }),
  });
  await res.arrayBuffer();
  return res.status;
}

async function runOne(order: string[]) {
  const made = await claudeScenario({
    script: async (sess, turn) => {
      if (turn.index !== 0) return;
      for (const m of order) await callModel(sess, m);
      await sess.submitReport({ summary: "done" });
      sess.endTurn("completed");
    },
  });
  s = made.sc;
  const sc = made.sc;
  const fake = made.fake;
  await sc.run("user", { type: "dot.update", payload: { dotId: sc.dotId, budget: { daily: { kind: "usd", usd: 100 } } } });
  await sc.putSecret(ANTHROPIC_SECRET, ANTHROPIC_KEY);
  await sc.run("user", { type: "runtime.update", payload: { runtimeId: CLAUDE_RUNTIME_ID, enabled: true, modelApi: { upstreamUrl, secretName: ANTHROPIC_SECRET, useProxy: true } } });
  await untilAll(sc, fake, "Claude ready", () => sc.get("agentRuntimes", CLAUDE_RUNTIME_ID).status.state === "ready");
  const workspaceId = sc.find("workspaces", { kind: "project_root" })[0]!.id;
  const spawn = await sc.dotTool<SpawnResult>("agent_spawn", { title: "look", brief: "look, then submit_report", workspaceId, preset: "read_only", agent: "claude" });
  await sc.run("user", { type: "request.respond", payload: { requestId: spawn.approvalRequestId!, by: "user", optionId: "approve", text: null } });
  await fake.waitSession(spawn.agentId);
  await sc.waitFor("turn exists", () => !!sc.get("agents", spawn.agentId).currentTurnId);
  const turnId = sc.get("agents", spawn.agentId).currentTurnId!;
  await untilAll(sc, fake, "turn completed and recorded", () => sc.get("agentTurns", turnId).status === "completed" && sc.get("agentTurns", turnId).spend?.complete === true);
  const spend = sc.get("agentTurns", turnId).spend!;
  return { sc, spend };
}

test("review-c control: unpriced model first -> price_unknown sent", async () => {
  const { sc, spend } = await runOne(["mystery-model-x", "claude-sonnet-4-5"]);
  expect(spend.requests).toBe(2);
  expect(sc.find("notifications", { kind: "price_unknown" }).length).toBeGreaterThan(0);
});

test("review-c: priced model first then unpriced -> no price_unknown", async () => {
  const { sc, spend } = await runOne(["claude-sonnet-4-5", "mystery-model-x"]);
  expect(spend.requests).toBe(2);
  expect(spend.model).toBe("mystery-model-x");
  expect(sc.find("notifications", { kind: "price_unknown" }).length).toBeGreaterThan(0);
});
