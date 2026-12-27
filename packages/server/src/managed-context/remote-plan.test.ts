// SPDX-License-Identifier: GPL-3.0-or-later
import { expect, it } from "vitest";
import { selectRemotePlan, type RemotePlan } from "./remote-plan.ts";

const item = (title: string, dependsOn: number[] = [], questions: string[] = []) =>
  ({ title, description: title + "原要求", criteria: ["依据"], dependsOn, questions });
const plan: RemotePlan = { title: "两处工作", questions: ["哪台机器"], globalQuestions: [],
  items: [item("待澄清", [], ["哪台机器"]), item("依赖项", [0]), item("独立项"), item("独立审查", [2])] };

it("advances only the selected independent branch and retains every remaining item", () => {
  const selected = selectRemotePlan(plan, [{ index: 2 }, { index: 3 }])!;
  expect(selected.items.map(i => i.dependsOn)).toEqual([[], [0]]);
  expect(selected.remaining.map(i => [i.index, i.title, i.dependsOn])).toEqual([[0, "待澄清", []], [1, "依赖项", [0]]]);
  expect(selectRemotePlan(plan, [{ index: 1 }])).toBeNull();
  expect(selectRemotePlan(plan, [{ index: 0 }])).toBeNull();
  expect(plan.items[0]!.description).toBe("待澄清原要求");
});

it("requires explicit complete answers, preserves restrictions and fails closed for old aggregate questions", () => {
  const resolved = selectRemotePlan(plan, [{ index: 0, answers: ["服务器 A，只读，禁止发布"] }, { index: 1 }])!;
  expect(resolved.items[0]!.description).toContain("待澄清原要求\n\n本人补充（仅本项）：\n哪台机器：服务器 A，只读，禁止发布");
  expect(resolved.items[1]!.description).not.toContain("服务器 A");
  for (const selections of [[{ index: 2 }, { index: 2 }], [{ index: 3 }, { index: 2 }], [{ index: -1 }], [{ index: 7 }]])
    expect(selectRemotePlan(plan, selections)).toBeNull();
  expect(selectRemotePlan({ ...plan, globalQuestions: undefined }, [{ index: 2 }])).toBeNull();
  expect(selectRemotePlan({ ...plan, globalQuestions: ["预算"] }, [{ index: 2 }], [" "])).toBeNull();
  expect(selectRemotePlan({ ...plan, globalQuestions: ["预算"] }, [{ index: 2 }], ["每项一美元"])?.items).toHaveLength(1);
});
