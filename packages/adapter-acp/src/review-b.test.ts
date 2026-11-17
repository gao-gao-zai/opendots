// SPDX-License-Identifier: GPL-3.0-or-later
// 审查发现的问题（B 块），审查人写的测试原样保留。
import { afterEach, beforeEach, expect, it } from "vitest";
import * as acp from "@agentclientprotocol/sdk";
import { Recorder, dshRuntime, harness, sessionInput, tempDir } from "./testing/harness.ts";
import type { FakeAcpAgentOptions } from "./testing/fake-agent.ts";

let dir: string;
let cleanup: () => Promise<void>;
beforeEach(async () => {
  ({ dir, cleanup } = await tempDir());
});
afterEach(async () => {
  await cleanup();
});

const agent: FakeAcpAgentOptions = {
  prompt: async (t) => {
    await t.toolCall("t1", "bash", { rawInput: { command: "rm -rf build" } });
    const r = await t.permission({ toolCallId: "t1" });
    if (r.outcome.outcome === "cancelled") {
      await t.cancelled;
      return "cancelled";
    }
    return "end_turn";
  },
};

it("a prompt user answer (allow-once) right after request.updated must reach the agent as selected, not cancelled", async () => {
  const h = harness(dshRuntime(), agent);
  const s = await h.driver.openSession(sessionInput(dir));
  const rec = new Recorder().attach(s);
  await s.startTurn({ turnId: "trn_1", text: "x" });
  const req = (await rec.waitFor("request.updated")).request;
  // the user clicks "allow" quickly; respond() resolves without error and the request is shown as resolved
  await s.respond({ requestId: req.id, response: { kind: "decision", optionId: "allow-once" } });
  expect(rec.of("request.updated").map((e) => e.request.status)).toEqual(["pending", "resolved"]);
  await Promise.race([rec.waitFor("turn.terminal"), new Promise((r) => setTimeout(r, 1000))]);
  expect(h.pm.lastAgent().permissionOutcomes).toEqual([{ toolCallId: "t1", outcome: { outcome: "selected", optionId: "allow-once" } }]);
});

it("same, answered from a listener in the same tick", async () => {
  const h = harness(dshRuntime(), agent);
  const s = await h.driver.openSession(sessionInput(dir));
  const rec = new Recorder().attach(s);
  s.onEvent((e) => {
    if (e.type === "request.updated" && e.request.status === "pending") void s.respond({ requestId: e.request.id, response: { kind: "decision", optionId: "allow-once" } });
  });
  await s.startTurn({ turnId: "trn_1", text: "x" });
  await Promise.race([rec.waitFor("turn.terminal"), new Promise((r) => setTimeout(r, 1000))]);
  expect(h.pm.lastAgent().permissionOutcomes).toEqual([{ toolCallId: "t1", outcome: { outcome: "selected", optionId: "allow-once" } }]);
});
void acp;

it.each([0, 1, 5, 20])("answered after setTimeout %i ms", async (ms) => {
  const h = harness(dshRuntime(), agent);
  const s = await h.driver.openSession(sessionInput(dir));
  const rec = new Recorder().attach(s);
  await s.startTurn({ turnId: "trn_1", text: "x" });
  const req = (await rec.waitFor("request.updated")).request;
  await new Promise((r) => setTimeout(r, ms));
  await s.respond({ requestId: req.id, response: { kind: "decision", optionId: "allow-once" } });
  const end = await Promise.race([rec.waitFor("turn.terminal"), new Promise((r) => setTimeout(() => r("no turn.terminal within 1s"), 1000))]);
  expect(h.pm.lastAgent().permissionOutcomes[0]?.outcome).toEqual({ outcome: "selected", optionId: "allow-once" });
  expect(end).toMatchObject({ status: "completed" });
});
