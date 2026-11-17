// SPDX-License-Identifier: GPL-3.0-or-later
// A 块整体审查找到的三处（H1 交接说明用实际联网、H2 批准时重新核对、H3 老的 Codex 完全访问 Agent 重放后实际联网为 true）。
import { CODEX_RUNTIME_ID, DEEPSEEK_HARNESS_RUNTIME_ID, type CommandBodyInput } from "@opendots/contracts";
import { describe, expect, it } from "vitest";
import { MemoryState } from "../src/index.ts";
import { enableDsh, ensureBuiltin, setupToolset } from "./m4-a-helpers.ts";
import { setup, spawn } from "./regress/helpers.ts";

describe("review A", () => {
  it("H1 handover text: dsh agent with effectiveNetwork=true shows 联网", () => {
    const { s, dotId, rootWs } = setupToolset();
    ensureBuiltin(s);
    enableDsh(s);
    const r = s.run("user", { type: "agent.create", payload: { workspaceId: rootWs, title: "我建的", brief: "b", preset: "read_only", runtimeId: DEEPSEEK_HARNESS_RUNTIME_ID } } as CommandBodyInput);
    const agentId = (r.result as { agentId: string }).agentId;
    expect(s.get("agents", agentId)).toMatchObject({ network: false, effectiveNetwork: true });
    s.run("user", { type: "agent.handover", payload: { agentId, dotId, note: null } } as CommandBodyInput);
    const dl = s.state.find("deliveries", { dotId }).find((x) => x.kind === "agent_handover")!;
    expect(dl.text).toContain("只读，联网");
  });

  it("H2 stale approval: runtime disabled while spawn approval pending, approve still starts it", () => {
    const { s, dotSpawn } = setupToolset();
    ensureBuiltin(s);
    enableDsh(s);
    const r = dotSpawn({ runtimeName: "deepseek-harness" }) as { ok: true; result: { agentId: string; approvalRequestId: string } };
    s.run("user", { type: "runtime.update", payload: { runtimeId: DEEPSEEK_HARNESS_RUNTIME_ID, enabled: false } } as CommandBodyInput);
    s.run("user", { type: "request.respond", payload: { requestId: r.result.approvalRequestId, by: "user", optionId: "approve" } });
    expect(s.get("agents", r.result.agentId).status).not.toBe("starting");
  });

  it("H3 old Codex full_access agent (no runtime fields) replays with effectiveNetwork=true", () => {
    const { s, dotId, rootWs } = setup();
    s.run("user", { type: "dot.update", payload: { dotId, permissionCeiling: "full_access" } });
    const { agentId } = spawn(s, dotId, rootWs, { preset: "full_access", network: false });
    expect(s.get("agents", agentId).effectiveNetwork).toBe(true);
    const replay = new MemoryState();
    for (const e of s.state.log) {
      if (e.body.type === "agent.updated") {
        const { runtimeId: _a, levelRequested: _b, effectiveNetwork: _c, capabilities: _d, stateDir: _e, costUsd: _f, ...old } = e.body.payload as Record<string, unknown>;
        replay.applyEvent({ ...e.body, payload: old } as typeof e.body, e.commandId);
      } else replay.applyEvent(e.body, e.commandId);
    }
    expect(replay.get("agents", agentId)!.runtimeId).toBe(CODEX_RUNTIME_ID);
    expect(replay.get("agents", agentId)!.effectiveNetwork).toBe(true);
  });
});
