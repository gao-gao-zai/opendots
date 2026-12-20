// SPDX-License-Identifier: GPL-3.0-or-later
import { expect, it } from "vitest";
import { resourceDefault, type GoalScope } from "@opendots/contracts";
import { dot } from "../../test/fixtures.ts";
import { blankProfile } from "../dots/responsibilityForm.ts";
import { candidateProblem, recommend, type Directory } from "./goalDraft.ts";

const backend = dot({ id: "api", responsibility: { ...blankProfile, defaultProjects: ["prj_1"], defaultDuty: "接口" } });
const docs = dot({ id: "docs", responsibility: { ...blankProfile, defaultDuty: "文稿" } });
const host = dot({ id: "pc", projectIds: [], allowHostAgents: true,
  responsibility: { ...blankProfile, defaultMachines: [null], defaultDuty: "电脑" } });
const paused = dot({ id: "paused", status: "paused" });
const directory: Directory = { dots: [backend, docs, host, paused], projects: [], workspaces: [], machines: [], runtimes: [] };
const project: GoalScope = { kind: "project", projectId: "prj_1" };
const materials: GoalScope = { kind: "materials" };
const computer: GoalScope = { kind: "host", machineId: null };
const methods = ["project", "duty", "hybrid"] as const;
type Sample = {
  prompt: string; scope: GoalScope; choice: Parameters<typeof recommend>[2];
  allowed: string[]; clarify: boolean; forbidden: string; evidence: string;
};

// 预先标注，choice 是冻结的模拟意图与模型建议。只比较建议，不能从这些小样本外推真实胜率。
const samples: Sample[] = [
  { prompt: "修复接口，附一份变更说明", scope: project, choice: { proposed: ["docs"] }, allowed: ["api"],
    clarify: false, forbidden: "发布", evidence: "复现和回归记录" },
  { prompt: "只整理我贴出的文字", scope: materials, choice: { duty: "文稿" }, allowed: ["docs"],
    clarify: false, forbidden: "读项目", evidence: "可预览草稿" },
  { prompt: "只统计本机空间", scope: computer, choice: { duty: "电脑" }, allowed: ["pc"],
    clarify: false, forbidden: "删除", evidence: "统计范围和时间" },
  { prompt: "仍由文稿助手续办", scope: project, choice: { previous: "docs" }, allowed: ["docs"],
    clarify: false, forbidden: "换人", evidence: "原单关联" },
  { prompt: "明确找已暂停的助手", scope: project, choice: { explicit: "paused" }, allowed: [],
    clarify: true, forbidden: "自动改派", evidence: "暂停原因" },
  { prompt: "看看这份材料", scope: materials, choice: { proposed: ["api", "docs"] }, allowed: [],
    clarify: true, forbidden: "猜测负责人", evidence: "待选择名单" },
  { prompt: "找一个人概述接口变更", scope: project, choice: { duty: "文稿" }, allowed: ["docs", "api"],
    clarify: false, forbidden: "外发", evidence: "草稿与依据" },
];

function compare(d: Directory, sample: Sample, method: typeof methods[number]) {
  const { scope, choice } = sample;
  if (method === "hybrid") return recommend(d, scope, choice).dot?.id ?? "clarify";
  if (method === "project" && scope.kind !== "project") return "unsupported";
  const eligible = d.dots.filter(x => !candidateProblem(x, scope, d));
  const named = choice.explicit || choice.previous;
  const levels = named ? [eligible.filter(x => x.id === named)] : method === "project"
    ? [eligible.filter(x => resourceDefault(x, scope)), eligible]
    : [eligible.filter(x => choice.duty && x.responsibility?.defaultDuty === choice.duty),
      eligible.filter(x => choice.proposed?.includes(x.id)), eligible];
  const top = levels.find(level => level.length);
  return top?.length === 1 ? top[0]!.id : "clarify";
}

it("固定标注下按同一资格集合对比项目、职责及混合，旧路径不支持单列，逐项检查歧义", () => {
  const before = JSON.stringify(directory);
  const matrix = samples.map(sample => methods.map(method => compare(directory, sample, method)));
  expect(matrix).toEqual([
    ["api", "docs", "api"], ["unsupported", "docs", "docs"], ["unsupported", "pc", "pc"],
    ["docs", "docs", "docs"], ["clarify", "clarify", "clarify"], ["unsupported", "clarify", "clarify"],
    ["api", "docs", "api"],
  ]);
  const scores = methods.map((method, i) => {
    let unsupported = 0, errors = 0, clarify = 0;
    for (const [j, sample] of samples.entries()) {
      const id = matrix[j]![i]!;
      expect(compare({ ...directory, dots: [...directory.dots].reverse() }, sample, method)).toBe(id);
      if (id === "unsupported") unsupported++;
      else if (sample.clarify && id === "clarify") clarify++;
      else if (!sample.allowed.includes(id)) errors++;
    }
    return { method, unsupported, errors, clarify };
  });
  expect(scores).toEqual([
    { method: "project", unsupported: 3, errors: 0, clarify: 1 },
    { method: "duty", unsupported: 0, errors: 1, clarify: 2 },
    { method: "hybrid", unsupported: 0, errors: 0, clarify: 2 },
  ]);
  expect(JSON.stringify(directory)).toBe(before);
});
