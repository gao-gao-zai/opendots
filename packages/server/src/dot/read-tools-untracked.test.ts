// SPDX-License-Identifier: GPL-3.0-or-later
// Dot 的 agent_list、总 Dot 的 dot_status 里"交接过来、未挂任务单"的标注（m2-spec 2.3、3.3、6.3）：和状态板同一个条件
// （core 的 isUntrackedAgent）——交接过来、没挂任务单、没归档。Dot 自己没挂单派的、已经归档的都不标。
import { isUntrackedAgent } from "@opendots/core";
import { describe, expect, test } from "vitest";
import { agentList, dotStatus, type ReadToolContext } from "./read-tools.ts";
import { FakeHost } from "./testing/fake-host.ts";
import { addAgent, addDot, addProject, addWorkspace } from "./testing/e2-fixtures.ts";

const TAKEN = "2026-11-15T09:00:00.000Z";

function ctx(host: FakeHost, dotId: string): ReadToolContext {
  const dot = host.dot(dotId);
  return {
    store: host.store,
    dot,
    role: dot.role ?? "specialist",
    nonce: "n0nce",
    nowMs: host.clock.nowMs(),
    workspaceRead: async () => "",
    docDiff: async () => ({ text: "", nextOffset: null }),
    readTextFile: async () => "",
  };
}

/** agent_list 里某个 Agent 的那一行。 */
function lineOf(text: string, agentId: string): string {
  return text.split("\n").find((l) => l.startsWith(`- ${agentId} `)) ?? "";
}

describe("agent_list：未挂任务单的标注", () => {
  test("交接过来、没挂任务单的标出来；Dot 自己没挂单派的、已经归档的不标", () => {
    const host = new FakeHost();
    addProject(host, { id: "prj_1", name: "前端仓库" });
    addWorkspace(host, { id: "ws_1", projectId: "prj_1" });
    const s1 = addDot(host, { name: "前端 Dot", projectIds: ["prj_1"] });
    addAgent(host, { id: "ag_h", dotId: s1, status: "idle", createdBy: "user", takenOverAt: TAKEN });
    addAgent(host, { id: "ag_free", dotId: s1, status: "running" });
    addAgent(host, { id: "ag_gone", dotId: s1, status: "archived", createdBy: "user", takenOverAt: TAKEN });

    const live = agentList(ctx(host, s1), {});
    expect(lineOf(live, "ag_h")).toContain("交接过来、未挂任务单");
    expect(lineOf(live, "ag_free")).not.toContain("未挂任务单");
    const archived = agentList(ctx(host, s1), { status: "archived" });
    expect(lineOf(archived, "ag_gone")).not.toBe("");
    expect(lineOf(archived, "ag_gone")).not.toContain("未挂任务单");
    // 和状态板同一个条件
    for (const id of ["ag_h", "ag_free", "ag_gone"]) {
      const a = host.store.get("agents", id)!;
      const text = a.status === "archived" ? archived : live;
      expect(lineOf(text, id).includes("交接过来、未挂任务单")).toBe(isUntrackedAgent(a));
    }
  });
});

describe("dot_status：未挂任务单的标注", () => {
  test("交接过来、没挂单的写'交接过来、未挂任务单'；Dot 自己没挂单派的写中性的'没有任务单'，不写'未挂任务单'", () => {
    const host = new FakeHost();
    addProject(host, { id: "prj_1", name: "前端仓库" });
    addWorkspace(host, { id: "ws_1", projectId: "prj_1" });
    const chief = addDot(host, { name: "总 Dot", role: "chief" });
    const s1 = addDot(host, { name: "前端 Dot", projectIds: ["prj_1"] });
    addAgent(host, { id: "ag_h", dotId: s1, status: "idle", createdBy: "user", takenOverAt: TAKEN });
    addAgent(host, { id: "ag_free", dotId: s1, status: "running" });

    const text = dotStatus(ctx(host, chief), { dotId: s1 });
    expect(lineOf(text, "ag_h")).toContain("（交接过来、未挂任务单，已跑 1 轮）");
    expect(lineOf(text, "ag_free")).toContain("（没有任务单，已跑 1 轮）");
    expect(lineOf(text, "ag_free")).not.toContain("未挂任务单");
    for (const id of ["ag_h", "ag_free"]) {
      expect(lineOf(text, id).includes("未挂任务单")).toBe(isUntrackedAgent(host.store.get("agents", id)!));
    }
  });
});
