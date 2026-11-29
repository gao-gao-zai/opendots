// SPDX-License-Identifier: GPL-3.0-or-later
// 里程碑 7 D1 块（m7-spec 7.5，第 20 节第 3 题）：信息搜集的本地读取模式只读本机的文件，碰到服务器上的工作区或项目拒绝。
import { describe, expect, it } from "vitest";
import type { CommandBodyInput } from "@opendots/contracts";
import { REMOTE_LOCAL_READ_MESSAGE } from "../src/handlers/info.ts";
import { infoSetup, infoStart, mutate, task, tryStart } from "./m2-d-helpers.ts";

function remoteSetup() {
  const x = infoSetup();
  const { machineId } = x.s.run("user", { type: "machine.create", payload: { name: "gpu1", sshAlias: "gpu1", singleUserAck: true } } as CommandBodyInput).result as { machineId: string };
  return { ...x, machineId };
}

describe("info.start 本地读取：服务器上的项目拒绝（7.5）", () => {
  it("指定了服务器上的工作区：拒绝，提示改用 workspace_read", () => {
    const { s, dotId, rootWs, projectId, machineId } = remoteSetup();
    mutate(s, (d) => {
      d.update("projects", projectId, { machineId });
      d.update("workspaces", rootWs, { machineId });
    });
    const r = tryStart(s, dotId, { mode: "local", workspaceIds: [rootWs] });
    expect(r).toMatchObject({ ok: false, code: "bad_request" });
    expect((r as { message: string }).message).toContain(REMOTE_LOCAL_READ_MESSAGE);
  });

  it("省略 workspaceIds、绑定的项目里有服务器上的：拒绝，不悄悄跳过", () => {
    const { s, dotId, projectId, machineId } = remoteSetup();
    // 只有项目上记着机器（工作区上的 machineId 是冗余的一份，照项目推）
    mutate(s, (d) => d.update("projects", projectId, { machineId }));
    const r = tryStart(s, dotId, { mode: "local" });
    expect(r).toMatchObject({ ok: false, code: "bad_request" });
    expect((r as { message: string }).message).toContain("workspace_read");
  });

  it("项目所在的服务器记录不在了：也拒绝，不当成本机", () => {
    const { s, dotId, rootWs, projectId } = remoteSetup();
    mutate(s, (d) => d.update("projects", projectId, { machineId: "mch_gone" }));
    expect(tryStart(s, dotId, { mode: "local", workspaceIds: [rootWs] })).toMatchObject({ ok: false, code: "not_found" });
  });

  it("本机的项目照旧能读；联网模式不受影响", () => {
    const { s, dotId, rootWs, projectId, machineId } = remoteSetup();
    const r = infoStart(s, dotId, { mode: "local", workspaceIds: [rootWs] });
    expect(task(s, r.infoTaskId).scope.workspaceIds).toEqual([rootWs]);
    mutate(s, (d) => d.update("projects", projectId, { machineId }));
    expect(tryStart(s, dotId, { question: "查一下别的" }).ok).toBe(true);
  });
});
