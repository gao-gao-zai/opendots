// SPDX-License-Identifier: GPL-3.0-or-later
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import type { AgentEvent, CommandOutcome } from "@opendots/contracts";
import { afterEach, expect, it } from "vitest";
import { createFaux } from "../dot/testing/faux.ts";
import type { ManagedToolHost } from "./host-manager.ts";
import { BuiltinSession } from "./session.ts";

const cleanup: string[] = [];
afterEach(async () => { await Promise.all(cleanup.splice(0).map((d) => rm(d, { recursive: true, force: true }))); });

async function harness(opts: { brokenState?: boolean; failSpend?: boolean } = {}) {
  const dir = await mkdtemp(path.join(tmpdir(), "od-builtin-review-"));
  cleanup.push(dir);
  const stateDir = path.join(dir, "state");
  if (opts.brokenState) await writeFile(stateDir, "blocks mkdir");
  const { faux, streamSimple } = createFaux([{ id: "faux-1", contextWindow: 128_000 }]);
  let calls = 0;
  let persistedBeforeExecution = false;
  const host = {
    sandboxed: false, network: false, effectiveNetwork: true,
    sandboxStatus: { mode: "none", available: false, reason: "test" },
    treeGone: new Promise(() => {}),
    needsApproval: () => false,
    async checkTool() {},
    async callTool() {
      calls++;
      const saved = JSON.parse(await readFile(path.join(stateDir, "transcript.json"), "utf8"));
      persistedBeforeExecution = saved.messages.some((m: { content?: { type: string }[] }) =>
        Array.isArray(m.content) && m.content.some((c) => c.type === "toolCall"));
      return { path: "result.txt", bytes: 1 };
    },
    async stop() {}, async cancelActive() { return { cancelled: false }; },
  } as unknown as ManagedToolHost;
  const session = new BuiltinSession({
    agentId: "ag_review", generation: 1, nativeThreadId: "bt_review", preset: "workspace_write",
    root: dir, executionKind: "workspace", developerInstructions: "", stateDir, resume: false,
    host, model: faux.getModel("faux-1")!, maxModelRequests: 5, maxDurationMin: 1,
    sink: { async submit(cmd) {
      if (opts.failSpend && cmd.body.type === "agent.spend.record") throw new Error("synthetic spend failure");
      return { status: "accepted", commandId: cmd.commandId, sequence: 1, result: {}, duplicate: false } as CommandOutcome;
    } },
    clock: { now: () => new Date().toISOString(), nowMs: () => Date.now() }, paths: { reportsDir: dir },
  }, streamSimple, []);
  const terminal = (turnId: string) => new Promise<AgentEvent>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("terminal timed out")), 3000);
    session.onEvent((event) => {
      if (event.type === "turn.terminal" && event.turnId === turnId) { clearTimeout(timer); resolve(event); }
    });
  });
  return { session, faux, terminal, calls: () => calls, persisted: () => persistedBeforeExecution };
}

it("结算异常仍发送failed终态并清理activeTurn，下一轮可启动", async () => {
  const h = await harness({ failSpend: true });
  h.faux.setResponses([fauxAssistantMessage("done"), fauxAssistantMessage("again")]);
  const first = h.terminal("t1");
  await h.session.startTurn({ turnId: "t1", text: "test" });
  expect(await first).toMatchObject({ status: "failed", failure: { message: "synthetic spend failure" } });
  await new Promise((resolve) => setImmediate(resolve));
  const second = h.terminal("t2");
  await h.session.startTurn({ turnId: "t2", text: "again" });
  expect(await second).toMatchObject({ status: "failed" });
  await h.session.close();
});

it("执行写工具前先持久化toolCall，崩溃恢复可识别未知结果", async () => {
  const h = await harness();
  h.faux.setResponses([
    fauxAssistantMessage([fauxToolCall("write", { path: "result.txt", content: "x" })], { stopReason: "toolUse" }),
    fauxAssistantMessage("done"),
  ]);
  const done = h.terminal("t");
  await h.session.startTurn({ turnId: "t", text: "write" });
  await done;
  expect(h.calls()).toBe(1);
  expect(h.persisted()).toBe(true);
  await h.session.close();
});

it("会话记录不可写时拒绝执行写工具，终态失败且不产生未登记副作用", async () => {
  const h = await harness({ brokenState: true });
  h.faux.setResponses([
    fauxAssistantMessage([fauxToolCall("write", { path: "result.txt", content: "x" })], { stopReason: "toolUse" }),
    fauxAssistantMessage("done"),
  ]);
  const done = h.terminal("t");
  await h.session.startTurn({ turnId: "t", text: "write" });
  expect(await done).toMatchObject({ status: "failed" });
  expect(h.calls()).toBe(0);
  await h.session.close();
});
