// SPDX-License-Identifier: GPL-3.0-or-later
import { describe, expect, it, vi } from "vitest";
import type { AgentEvent, ManagedChild, ManagedExit, ProcessManager } from "@opendots/contracts";
import { createFaux } from "../dot/testing/faux.ts";
import { ApprovalBinder } from "./approvals.ts";
import type { ToolHostClient } from "./client.ts";
import { ManagedToolHost } from "./host-manager.ts";
import { BuiltinSession } from "./session.ts";

describe("内置会话的清理失败传播（不调用模型）", () => {
  it("消费 treeGone 拒绝、关闭逻辑会话并让 close 持续返回清理错误", async () => {
    let exit!: (value: ManagedExit) => void;
    const exited = new Promise<ManagedExit>(resolve => { exit = resolve; });
    const failure = new Error("synthetic recovery failure");
    const host = new ManagedToolHost({
      agentId: "fixture", generation: 1, preset: "read_only", network: false, sandboxed: true, effectiveNetwork: false,
      sandboxStatus: { mode: "windows_mxc", available: true, reason: null }, fallbackReason: null,
      dirs: { root: "fixture", tmpDir: "fixture", outputDir: "fixture" },
      child: { processId: "fixture", pid: 1, exited } as ManagedChild,
      client: { state: "closed", cleanupFailed: false, confirmTransportExit: () => {} } as unknown as ToolHostClient,
      processes: {} as ProcessManager, approvals: new ApprovalBinder(), shutdownTimeoutMs: 10, exitGraceMs: 10,
      hooks: { policyDigest: "fixture", afterTool: async () => {}, cleanup: async () => { throw failure; } },
    });
    const { faux, streamSimple } = createFaux([{ id: "faux-1", contextWindow: 128_000 }]);
    const session = await BuiltinSession.create({
      agentId: "fixture", generation: 1, nativeThreadId: "fixture", preset: "read_only", root: "fixture",
      executionKind: "workspace", developerInstructions: "", stateDir: null, resume: false,
      host, model: faux.getModel("faux-1")!, maxModelRequests: 1, maxDurationMin: 1,
      sink: { submit: async () => { throw new Error("must not submit or call a model"); } },
      clock: { now: () => "2026-12-12T00:00:00.000Z", nowMs: () => 0 },
      paths: { reportsDir: "fixture" }, streamSimple,
    });
    const events: AgentEvent[] = [], observedExit = vi.fn();
    session.onEvent(event => { events.push(event); }); session.onExit(observedExit);
    exit({ code: 0, signal: null });
    await expect(host.treeGone).rejects.toBe(failure);
    await vi.waitFor(() => expect(observedExit).toHaveBeenCalledOnce());
    expect(events).toContainEqual(expect.objectContaining({ type: "session.updated", status: "exited", message: expect.stringContaining("synthetic recovery failure") }));
    await expect(session.startTurn({ turnId: "must-not-run", text: "fixture" })).rejects.toThrow("已关闭");
    await expect(session.close()).rejects.toBe(failure);
    await expect(session.close()).rejects.toBe(failure);
  });
});
