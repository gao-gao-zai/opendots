// SPDX-License-Identifier: GPL-3.0-or-later
import { describe, expect, it } from "vitest";
import type { EffectBody } from "@opendots/contracts";
import type { StateView } from "@opendots/core";
import { effectMachineId } from "./effect-machine.ts";

/** 只实现 get 的假读模型。 */
function view(rows: Record<string, Record<string, Record<string, unknown>>>): StateView {
  return { get: (c: string, id: string) => rows[c]?.[id] ?? null } as unknown as StateView;
}

const v = view({
  workspaces: {
    ws_r: { id: "ws_r", projectId: "prj_r", machineId: "mch_1" },
    ws_old: { id: "ws_old", projectId: "prj_r", machineId: null },
    ws_l: { id: "ws_l", projectId: "prj_l", machineId: null },
  },
  projects: { prj_r: { id: "prj_r", machineId: "mch_1" }, prj_l: { id: "prj_l", machineId: null } },
  agentRuntimes: { "rt:codex@mch_2": { id: "rt:codex@mch_2", machineId: "mch_2" }, "rt:codex": { id: "rt:codex", machineId: null } },
  agents: { ag_h: { id: "ag_h", machineId: "mch_3" }, ag_l: { id: "ag_l", machineId: null } },
});
const of = (body: unknown) => effectMachineId(v, { body: body as EffectBody });

describe("effectMachineId（m7-spec 4.8）", () => {
  it("按 payload 推机器：machineId、工作区、项目、条目、Agent", () => {
    expect(of({ type: "machine.probe", payload: { machineId: "mch_9" } })).toBe("mch_9");
    expect(of({ type: "checkpoint.commit", payload: { agentId: "ag_l", workspaceId: "ws_r" } })).toBe("mch_1");
    // 工作区上的冗余字段缺了就按项目推。
    expect(of({ type: "workspace.remove", payload: { workspaceId: "ws_old" } })).toBe("mch_1");
    expect(of({ type: "merge.apply", payload: { projectId: "prj_r" } })).toBe("mch_1");
    expect(of({ type: "runtime.probe", payload: { runtimeId: "rt:codex@mch_2" } })).toBe("mch_2");
    expect(of({ type: "agent.send", payload: { agentId: "ag_h" } })).toBe("mch_3");
  });

  it("本机的、找不到的、没有编号的返回 null", () => {
    expect(of({ type: "workspace.remove", payload: { workspaceId: "ws_l" } })).toBeNull();
    expect(of({ type: "runtime.probe", payload: { runtimeId: "rt:codex" } })).toBeNull();
    expect(of({ type: "agent.send", payload: { agentId: "ag_l" } })).toBeNull();
    expect(of({ type: "agent.send", payload: { agentId: "ag_gone" } })).toBeNull();
    expect(of({ type: "system.probe", payload: {} })).toBeNull();
    expect(of({ type: "machine.probe", payload: { machineId: "" } })).toBeNull();
  });
});
