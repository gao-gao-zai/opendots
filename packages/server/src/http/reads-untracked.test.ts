// SPDX-License-Identifier: GPL-3.0-or-later
// "未挂任务单"（m2-spec 2.3、3.3、6.3）在 `/agents?untracked=1` 和层级图里的定义：交给 Dot 接管（takenOverAt 有值）、
// 没挂任务单、没归档，和状态板（core 的 isUntrackedAgent）、Dot 的 agent_list 一致。Dot 自己没挂单派的不算。
import type { Agent, Dot, DotHierarchy, DotSession, EventBody } from "@opendots/contracts";
import { isUntrackedAgent } from "@opendots/core";
import { describe, expect, it } from "vitest";
import { makeHarness, type Harness } from "./test-helpers.ts";

const AT = "2026-11-15T00:00:00.000Z";
const at = (min: number) => new Date(Date.parse(AT) + min * 60_000).toISOString();
const ent = <T>(o: Record<string, unknown>): T => ({ createdAt: AT, updatedAt: AT, ...o }) as T;

const AGENTS: Record<string, unknown>[] = [
  // 交接过来、没挂任务单：算
  { id: "ag_h", dotId: "dot_s", workOrderId: null, status: "idle", createdBy: "user", takenOverAt: at(1), createdAt: at(1) },
  // Dot 自己没挂任务单就派的：不算
  { id: "ag_free", dotId: "dot_s", workOrderId: null, status: "running", createdAt: at(2) },
  // 交接过来、已经登记进任务单：不算
  { id: "ag_adopted", dotId: "dot_s", workOrderId: "wo_1", status: "running", createdBy: "user", takenOverAt: at(3), createdAt: at(3) },
];

async function setup(): Promise<Harness> {
  const h = await makeHarness();
  const ev = (type: string, payload: unknown) => h.store.append({ type, payload } as EventBody);
  ev("dot.created", ent<Dot>({ id: "dot_s", name: "前端", role: "specialist", status: "idle", currentSessionId: "dss_s", createdAt: at(0) }));
  ev("dot_session.started", ent<DotSession>({ id: "dss_s", dotId: "dot_s", status: "active", toolsetVersion: 2 }));
  for (const a of AGENTS) ev("agent.updated", ent<Agent>({ workspaceId: "ws_test", title: String(a.id), ...a }));
  return h;
}

async function json<T>(h: Harness, path: string): Promise<T> {
  const res = await h.request("GET", path);
  expect(res.status, path).toBe(200);
  return (await res.json()) as T;
}

describe("未挂任务单：/agents?untracked=1 和层级图", () => {
  it("只列交接过来、没挂任务单的；Dot 自己没挂单派的不算，和 core 的 isUntrackedAgent 一致", async () => {
    const h = await setup();
    const listed = await json<{ items: Agent[] }>(h, "/api/v1/agents?untracked=1");
    expect(listed.items.map((a) => a.id)).toEqual(["ag_h"]);
    const tree = await json<DotHierarchy>(h, "/api/v1/dots/hierarchy");
    const nodes = tree.specialists[0]!.agents;
    expect(nodes.map((a) => [a.id, a.untracked])).toEqual([
      ["ag_h", true],
      ["ag_free", false],
      ["ag_adopted", false],
    ]);
    // 三处同一个条件
    for (const a of AGENTS) {
      const row = h.store.get("agents", String(a.id))!;
      expect(nodes.find((n) => n.id === row.id)!.untracked).toBe(isUntrackedAgent(row));
    }
  });
});
