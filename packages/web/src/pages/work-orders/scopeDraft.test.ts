// SPDX-License-Identifier: GPL-3.0-or-later
import { expect, it } from "vitest";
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
