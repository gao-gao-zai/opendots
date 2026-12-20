// SPDX-License-Identifier: GPL-3.0-or-later
import { expect, it } from "vitest";
import { goalReport } from "@opendots/contracts";
import { switchDraft } from "./GoalButton.tsx";
import { blankItem } from "./goalDraft.ts";
import { workOrder } from "../../test/m2-f-fixtures.ts";
import { managedGroup, managedRows, noticeGroup } from "../inbox/InboxPage.tsx";

it("编辑器草稿只在原范围恢复，清空选择不会带出任务资料或合并许可", () => {
  const drafts = new Map();
  const project = { kind: "project", projectId: "A", workspaceId: "one" } as const;
  const first = { ...blankItem("dev", project), description: "仅 A", allowMerge: true, dependsOn: [0] };
  const second = switchDraft(drafts, first, "dev", { ...project, workspaceId: "two" });
  expect(second.description).toBe("");
  expect(second.allowMerge).toBeUndefined();
  const empty = switchDraft(drafts, { ...second, description: "仅 B" }, "dev", null);
  const third = switchDraft(drafts, empty, "dev", { kind: "materials" });
  expect(third.description).toBe("");
  expect(switchDraft(drafts, third, "dev", project)).toEqual(first);
  expect(switchDraft(drafts, first, "dev", second.scope).description).toBe("仅 B");
  expect(switchDraft(new Map(), { ...empty, description: "草案" }, "dev", project).description).toBe("草案");
});

it("同项目首次固定保留原提议、禁止事项和依赖，清空后不能将资料或合并许可带到另一区", () => {
  const drafts = new Map();
  const project = { kind: "project", projectId: "A" } as const;
  const one = { ...project, workspaceId: "1" };
  const two = { ...project, workspaceId: "2" };
  const proposal = { ...blankItem(), title: "文稿", description: "引用核实结果，不要发布", proposed: "dev",
    criteria: "可预览", dependsOn: [0], waitFor: ["previous"], allowMerge: true };
  const selected = switchDraft(drafts, proposal, "", project);
  const fixed = switchDraft(drafts, { ...selected, allowMerge: true }, "", one);
  expect(fixed).toMatchObject({ description: proposal.description, criteria: "可预览", title: "文稿",
    proposed: "dev", dependsOn: [0], waitFor: ["previous"], scope: one });
  expect(fixed.allowMerge).toBeUndefined();
  const unpinned = switchDraft(drafts, { ...fixed, allowMerge: true }, "", project);
  expect(unpinned).toEqual(blankItem("", project));
  expect(switchDraft(drafts, unpinned, "", two)).toEqual(blankItem("", two));
  expect(switchDraft(new Map(), selected, "", { ...two, projectId: "B" }).description).toBe("");
  expect(switchDraft(drafts, unpinned, "", one)).toEqual({ ...fixed, allowMerge: true });
});

it("T25 已接单的受管步骤受阻，收件箱按目标及负责人筛选，重复事件与汇总只算一次", () => {
  const blocked = workOrder({ id: "work", dotId: "dev", status: "working", plan: [
    { id: "s1", title: "核查", status: "blocked", notes: null, dependsOn: [], agentIds: [], managed: { kind: "execute" } },
  ], managed: {
    goalId: "g", goalTitle: "目标", members: ["work"], scope: { kind: "host", machineId: null },
    revision: 1, paused: false, dependsOn: [], criteria: [{ id: "c", title: "清单", status: "pending" }], history: [],
    accepted: { dotId: "dev", revision: 1, generation: 1, scopeId: "s", via: "confirm", at: "now", dependencies: [] },
  } });
  expect(goalReport([blocked])?.rows[0]?.status).toBe("步骤受阻");
  expect(managedGroup(blocked)).toBe("受阻任务");
  expect(managedRows([blocked, blocked], "dev", "g")).toEqual([blocked]);
  expect(managedRows([blocked], "other", "g")).toEqual([]);
  expect(managedGroup({ ...blocked, plan: [] })).toBeNull();
  expect(managedGroup({ ...blocked, status: "canceled" })).toBe("最近交付结果");
  const resolved = { ...blocked, plan: [], managed: { ...blocked.managed!, revision: 2 } };
  expect(managedRows([resolved, blocked, blocked])).toEqual([]);
});

it("待排查、任务结果与一般通知分别归类", () => {
  expect(noticeGroup("work_order_stalled")).toBe("需要排查");
  expect(noticeGroup("work_order_closed")).toBe("任务结果");
  expect(noticeGroup("budget_resumed")).toBe("其他通知");
  const done = workOrder({ status: "completed", managed: { goalId: "g", goalTitle: "任务", scope: { kind: "materials" },
    revision: 1, paused: false, dependsOn: [], criteria: [{ id: "c", title: "清单", status: "passed" }], history: [] } });
  expect(managedGroup(done)).toBe("最近交付结果");
  const open = { ...done, status: "working" as const };
  const newer = { ...done, managed: { ...done.managed!, revision: 2 } };
  const list = [open, newer, newer, open, { ...open, id: "different", dotId: "other" }];
  expect(managedRows(list, open.dotId, "g")).toEqual([newer]);
  expect(managedRows(list, open.dotId, "elsewhere")).toEqual([]);
  expect(managedGroup(open)).toBe("待接单");
  const recovery = { turnId: "turn", effectId: "effect", detectedAt: "now" };
  expect(managedGroup({ ...open, managed: { ...done.managed!, recovery, paused: true } })).toBe("执行结果待核实");
  expect(managedGroup({ ...open, managed: { ...done.managed!, recovery: { ...recovery, confirmedAt: "later" }, paused: true } })).toBeNull();
  expect(managedGroup({ ...done, managed: { ...done.managed!, changedHead: "new" } })).toBe("受阻任务");
  expect(managedGroup({ ...done, managed: { ...done.managed!, supersededBy: "next" } })).toBeNull();
});
