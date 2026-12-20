// SPDX-License-Identifier: GPL-3.0-or-later
import { createElement } from "react";
import { expect, it } from "vitest";
import { codexCapabilities, ModelRef, previewGoalRouting, type AgentRuntime, type GoalScope } from "@opendots/contracts";
import { qk } from "../../api/keys.ts";
import { dot, runtime } from "../../test/fixtures.ts";
import { emptyPage, ssr } from "../../test/ssr.ts";
import { blankProfile } from "../dots/responsibilityForm.ts";
import { GoalEditor } from "./GoalButton.tsx";
import { blankItem, executors, goalPreview, type Directory } from "./goalDraft.ts";

const scope: GoalScope = { kind: "host", machineId: null };
const owner = dot({ allowHostAgents: true, responsibility: { ...blankProfile, defaultMachines: [null] } });
function reader(id: string, price?: number): AgentRuntime {
  const rt = runtime({ id });
  return { ...rt, status: { ...rt.status, supportedLevels: ["read_only"], capabilities: codexCapabilities() },
    price: price === undefined ? null : { inputPerM: price, outputPerM: price, cacheReadPerM: 0, cacheWritePerM: 0 } };
}
const d: Directory = { dots: [owner], machines: [], projects: [], workspaces: [], runtimes: [reader("rt:codex")] };

it("T24 主控建单页默认只推荐，独立开关关闭，没有默认只读声明", () => {
  const html = ssr(qc => {
    qc.setQueryData(qk.dots(), { items: d.dots });
    qc.setQueryData(qk.projects(), emptyPage);
    qc.setQueryData(qk.workspaces(), emptyPage);
    qc.setQueryData(qk.machines(), emptyPage);
    qc.setQueryData(qk.runtimes(), { items: d.runtimes });
  })(createElement(GoalEditor, { owner: "", scope, close() {} }));
  expect(html).toContain("预演低风险自动分派");
  expect(html).toContain("核对目标");
  expect(html).not.toContain("本人只登记这一项只读任务");
  expect(html).not.toContain("预演通过");
});

it("T24 本机电脑仅按已授权的唯一资源绑定预演，关闭即返回普通草稿，无法由语义或仅剩候选获得许可", () => {
  const item = { ...blankItem("", scope), description: "统计文件", criteria: "给出总数" };
  const goal = goalPreview(d, "只读盘点", [item]);
  const opt = { enabled: true, intent: "read_only", source: "owner" } as const;
  expect(goal?.items[0]?.dotId).toBe(owner.id);
  expect(previewGoalRouting(d, goal, opt).code).toBe("eligible");
  expect(previewGoalRouting(d, goal, { ...opt, enabled: false }).routing).toBeUndefined();
  expect(goal).not.toHaveProperty("routing");
  const noBinding = { ...d, dots: [{ ...owner, responsibility: { ...blankProfile, defaultDuty: "盘点" } }] };
  for (const choice of [{}, { proposed: owner.id }, { duty: "盘点" }]) {
    const fallback = goalPreview(noBinding, "只读盘点", [{ ...item, ...choice }]);
    expect(fallback?.items[0]?.dotId).toBe(owner.id);
    expect(previewGoalRouting(noBinding, fallback, opt).code).toBe("missing");
  }
  expect(previewGoalRouting({ ...d, dots: [{ ...owner, allowHostAgents: false }] }, goal, opt).code).toBe("permission");
});

it("按全局 Codex 设置和内置助手的模型配置匹配默认模型，变更后重算预演", () => {
  const codex = { ...reader("rt:codex", 1), defaultModel: null };
  const other = reader("rt:builtin", 2);
  const builtin: AgentRuntime = { ...other, kind: "builtin", defaultModel: null,
    builtin: { model: ModelRef.parse({ provider: "faux", modelId: "tiny" }), maxModelRequests: 10, maxDurationMin: 10 },
    status: { ...other.status, models: ["tiny"], sandbox: { mode: "bwrap", available: true, reason: null } } };
  const directory = { ...d, runtimes: [codex, builtin], codexDefaultModel: "gpt-5.5-mini" };
  const changed = { ...directory, codexDefaultModel: "unlisted" };
  expect(executors(directory, scope, "read_only").map(r => r.id)).toEqual([codex.id, builtin.id]);
  expect(executors(changed, scope, "read_only").map(r => r.id)).toEqual([builtin.id, codex.id]);
  const goal = goalPreview(directory, "盘点", [{ ...blankItem("", scope), description: "统计文件", criteria: "总数" }]);
  const opt = { enabled: true, intent: "read_only", source: "owner" } as const;
  const before = previewGoalRouting(directory, goal, opt).routing;
  expect(before).toBeDefined();
  expect(previewGoalRouting(changed, goal, opt).routing).not.toEqual(before);
});

it("先按机器、强制隔离和就绪情况过滤，再按偏好、模型、单价、排队和固定编号排序", () => {
  const preferred = reader("preferred", 8);
  const unknown = reader("unknown");
  const unavailable = reader("unavailable", 0);
  const candidates = [
    unknown, reader("c", 1), reader("b", 1), reader("a", 1), preferred, reader("free", 0),
    { ...reader("missing-model", 0), defaultModel: "unlisted" },
    { ...unavailable, enabled: false }, { ...reader("remote"), machineId: "ssh" },
    { ...reader("open"), kind: "claude" as const },
    { ...reader("offline"), status: { ...unavailable.status, state: "needs_auth" as const } },
  ];
  const queue = new Map([["a", 2]]);
  for (const runtimes of [candidates, [...candidates].reverse()]) {
    const options = executors({ ...d, runtimes, preferredRuntime: preferred.id, queued: queue }, scope, "read_only");
    expect(options.map(x => x.id)).toEqual(["preferred", "free", "b", "c", "a", "unknown", "missing-model"]);
    expect(executors({ ...d, runtimes, preferredRuntime: unavailable.id }, scope, "read_only")[0]?.id).toBe("free");
  }
});
