// SPDX-License-Identifier: GPL-3.0-or-later
// 里程碑 7 K1 块（m7-spec 12.2～12.4）：合同已经收服务器相关的字段，但处理逻辑（K3、K4、O1、L1 块）还没接上。
// 这之前 core 一律拒绝，绝不把服务器上的项目、电脑任务悄悄当成本机的。
import { describe, expect, it } from "vitest";
import type { CommandBodyInput } from "@opendots/contracts";
import { normalizeAgentTarget } from "../src/handlers/agent.ts";
import { MACHINE_COMMANDS } from "../src/handlers/machine.ts";
import { CoreSim } from "../src/testing.ts";
import { MODEL } from "./regress/helpers.ts";

const MID = "mch_00000000-0000-7000-8000-000000000001";

describe("服务器相关的命令在接上之前一律拒绝（m7-spec 12.4）", () => {
  it("project.create 带 machineId、机器不在的拒绝，不登记成本机项目（K3 块接上了按机器登记）", () => {
    const s = new CoreSim();
    const r = s.try("user", { type: "project.create", payload: { name: "远端", rootPath: "/home/u/repo", machineId: MID } });
    expect(r).toMatchObject({ ok: false, code: "not_found" });
    expect(s.state.find("projects", {})).toHaveLength(0);
    expect(s.state.find("workspaces", {})).toHaveLength(0);
  });

  it("本机项目照旧，项目和根工作区的 machineId 是 null", () => {
    const s = new CoreSim();
    const r = s.run("user", { type: "project.create", payload: { name: "本机", rootPath: "/tmp/repo-k1" } });
    const projectId = (r.result as { projectId: string }).projectId;
    expect(s.get("projects", projectId).machineId).toBeNull();
    expect(s.state.find("workspaces", { projectId }).map((w) => w.machineId)).toEqual([null]);
  });

  it("host 目标带 machineId 的电脑任务（O1 块接上了）：机器不在的拒绝，不当成本机的；不带的照旧是本机", () => {
    expect(normalizeAgentTarget({ target: { kind: "host", machineId: MID } })).toEqual({ kind: "host", machineId: MID });
    expect(normalizeAgentTarget({ target: { kind: "host" } })).toEqual({ kind: "host", machineId: null });
    expect(normalizeAgentTarget({ target: { kind: "workspace", workspaceId: "ws_1" } })).toEqual({ kind: "workspace", workspaceId: "ws_1" });
    const s = new CoreSim();
    const r = s.try("user", { type: "agent.create", payload: { target: { kind: "host", machineId: MID }, title: "查盘", brief: "查盘", preset: "read_only" } } as CommandBodyInput);
    expect(r).toMatchObject({ ok: false, code: "not_found" });
    expect(s.state.find("agents", {})).toHaveLength(0);
  });

  it("新建的 Dot、Agent 带上默认值：hostMachineIds 为空，machineId 为 null", () => {
    const s = new CoreSim();
    const dotId = (s.run("user", { type: "dot.create", payload: { name: "后端", model: MODEL } }).result as { dotId: string }).dotId;
    expect(s.get("dots", dotId).hostMachineIds).toEqual([]);
    const agentId = (s.run("user", { type: "agent.create", payload: { target: { kind: "host" }, title: "查盘", brief: "查盘", preset: "read_only" } } as CommandBodyInput).result as { agentId: string }).agentId;
    expect(s.get("agents", agentId).machineId).toBeNull();
  });

  it("还没接上的机器命令（L1 块）一律拒绝，不产生事件", () => {
    const s = new CoreSim();
    const payloads: Record<(typeof MACHINE_COMMANDS)[number], Record<string, unknown>> = {
      "machine.create": { name: "gpu1", sshAlias: "gpu1", singleUserAck: true },
      "machine.update": { machineId: MID, enabled: false },
      "machine.delete": { machineId: MID },
      "machine.confirm_host_key": { machineId: MID, fingerprints: [`SHA256:${"A".repeat(43)}`] },
      "machine.confirm_identity": { machineId: MID, identity: { machineIdHash: "a".repeat(64), uid: 1000 } },
      "machine.connect": { machineId: MID },
      "machine.disconnect": { machineId: MID },
      "machine.abandon_processes": { machineId: MID, processIds: ["prc_1"] },
      "machine.install_claude_sdk": { machineId: MID },
      "machine.refresh": { machineId: MID },
      "project.clone": { machineId: MID, url: "https://example.com/r.git", targetPath: "/home/u/r" },
      "machine.host_key_result": { machineId: MID, ok: false },
      "machine.link": { machineId: MID, state: "offline" },
      "machine.facts": { machineId: MID, facts: null },
      "machine.cleaned": { machineId: MID },
    };
    const notYet = ["project.clone"] as const;
    for (const type of MACHINE_COMMANDS) {
      if (!(notYet as readonly string[]).includes(type)) continue; // K3、K4 块接上的另见 m7-k3-machines.test.ts、m7-k4-link.test.ts
      const actor = ["machine.host_key_result", "machine.link", "machine.cleaned"].includes(type) ? "runtime" : "user";
      const r = s.try(actor, { type, payload: payloads[type] } as CommandBodyInput);
      expect(r, type).toMatchObject({ ok: false, code: "invalid_state" });
    }
    expect(s.state.find("projects", {})).toHaveLength(0);
  });
});
