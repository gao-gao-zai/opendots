// SPDX-License-Identifier: GPL-3.0-or-later
import { createElement } from "react";
import { describe, expect, it } from "vitest";
import { Project, codexCapabilities, type GoalScope, type ManagedOrder } from "@opendots/contracts";
import { qk } from "../../api/keys.ts";
import { dot, runtime, workspace } from "../../test/fixtures.ts";
import { workOrder } from "../../test/m2-f-fixtures.ts";
import { emptyPage, ssr } from "../../test/ssr.ts";
import { EMPTY_DOT_FORM, dotCreateBody, dotUpdateBody, formFromDot } from "../dots/dotForm.ts";
import { blankProfile, draftOf, readDraft, templateFields, templates } from "../dots/responsibilityForm.ts";
import { handoverWorkOrders } from "../agents/handover.ts";
import { matchesWorkOrderSearch } from "./workOrders.ts";
import { ManagedPanel } from "./ManagedPanel.tsx";
import { blankItem, executors, goalPreview, proposalItems, recommend, type Directory } from "./goalDraft.ts";

const first = dot({ responsibility: { ...blankProfile, defaultDuty: "开发" } });
const second = dot({ id: "dot_2", responsibility: { ...blankProfile, defaultProjects: ["prj_1"] } });
const project: GoalScope = { kind: "project", projectId: "prj_1", workspaceId: "ws_1" };
const d: Directory = {
  dots: [first, second], machines: [], runtimes: [], workspaces: [workspace()],
  projects: ["prj_1", "prj_2"].map((id) => Project.parse({ id, name: "同名", machineId: id === "prj_1" ? null : "server",
    rootPath: "/repo", defaultBranch: "main", docRules: [], copyIgnoredFiles: [], isGitRepo: true, createdAt: "", updatedAt: "" })),
};

describe("职责建档与范围推荐", () => {
  it("六个模板只更改文字，暂存和恢复不会带出授权、账号或密钥", () => {
    for (const t of templates) {
      const f = { ...EMPTY_DOT_FORM, ...templateFields(t.value, EMPTY_DOT_FORM) };
      expect(dotCreateBody(f)).not.toHaveProperty("allowHostAgents");
      const raw = draftOf({ ...f, apiKeySecret: "secret", projectIds: ["private"], allowHostAgents: true });
      expect(raw).not.toMatch(/secret|private|allowHost/);
      expect(readDraft(raw).responsibility.template).toBe(t.value);
    }
    const edit = { ...formFromDot(first), responsibility: { ...blankProfile, defaultDuty: "文稿" } };
    expect(Object.keys(dotUpdateBody(first, edit)!)).toEqual(["responsibility"]);
  });

  it("指定优先，续办不换人，其次资源、职责、合格提案，同级歧义必须选择", () => {
    expect(recommend(d, project, { explicit: first.id, previous: second.id }).dot).toBe(first);
    expect(recommend(d, project, { previous: "gone" }).dot).toBeUndefined();
    expect(recommend(d, project, { duty: "开发" }).dot).toBe(second);
    const materials: GoalScope = { kind: "materials" };
    expect(recommend(d, materials, { duty: "开发", proposed: [second.id] }).dot).toBe(first);
    expect(recommend(d, materials, { proposed: [second.id] }).dot).toBe(second);
    expect(recommend(d, materials, {}).dot).toBeUndefined();
    for (const invalid of [dot({ charter: "" }), dot({ archivedAt: "yesterday" }), dot({ status: "paused" }), dot({ role: "chief" })]) {
      expect(recommend({ ...d, dots: [invalid, second] }, project, { explicit: invalid.id }).dot).toBeUndefined();
    }
    expect(recommend(d, { kind: "host", machineId: null }, { explicit: first.id }).dot).toBeUndefined();
  });

  it("模型提案不能暗选资源或替代用户指定，明确后仍可调整", () => {
    const input = { title: "目标", questions: [], items: [{ title: "甲", description: "内容", criteria: ["结果"], dependsOn: [], scope: project, dotId: second.id }] };
    const drafts = proposalItems(input, first.id, null);
    expect(drafts[0]).toMatchObject({ scope: null, dotId: first.id, proposed: second.id });
    expect(goalPreview(d, "目标", drafts)).toBeNull();
    expect(goalPreview(d, "目标", proposalItems(input, first.id, project))?.items[0]?.dotId).toBe(first.id);
  });

  it("不跨机器，只有完全访问的执行器不能用于受管任务", () => {
    const rt = runtime();
    const directory = { ...d, runtimes: [{ ...rt, status: { ...rt.status, supportedLevels: ["full_access" as const] } }] };
    expect(executors(directory, project, "read_only")).toEqual([]);
    const local = { ...d, runtimes: [{ ...rt, status: { ...rt.status, supportedLevels: ["read_only" as const], capabilities: codexCapabilities() } }] };
    expect(executors(local, project, "read_only")).toHaveLength(1);
    expect(executors(local, { kind: "project", projectId: "prj_2" }, "read_only")).toEqual([]);
    expect(executors(local, { kind: "materials" }, "read_only")).toEqual([]);
  });

  it("无范围、错工作区和非法依赖无法确认，合法多项只生成草案", () => {
    const a = { ...blankItem(first.id, project), description: "检查", criteria: "有记录\n\n列出结果" };
    const b = { ...a, scope: { kind: "materials" as const }, dependsOn: [0] };
    expect(goalPreview(d, "目标", [{ ...a, scope: null }])).toBeNull();
    expect(goalPreview(d, "目标", [{ ...a, scope: { kind: "project", projectId: "prj_1", workspaceId: "ws_2" } }])).toBeNull();
    expect(goalPreview(d, "目标", [b])).toBeNull();
    expect(goalPreview(d, "目标", [a, b])?.items.map((x) => x.dependsOn)).toEqual([[], [0]]);
  });

  it("详情展示本次失败和历史通过，暂停时没有人工通过或派发入口", () => {
    const m: ManagedOrder = {
      goalId: "g", goalTitle: "目标", revision: 2, scope: project, dependsOn: [], paused: true,
      criteria: [{ id: "c", title: "当前检查", status: "failed", evidence: "运行失败", source: "check" }],
      history: [{ revision: 1, changedAt: first.createdAt, description: "旧要求", criteria: [{ id: "p", title: "旧检查", status: "passed" }] }],
    };
    const wo = { ...workOrder({ managed: m }), agents: [], infoTasks: [], dotMails: [] };
    const render = ssr((qc) => {
      qc.setQueryData(qk.projects(), { items: d.projects });
      qc.setQueryData(qk.workspaces(), { items: d.workspaces });
      qc.setQueryData(qk.machines(), emptyPage);
      qc.setQueryData(qk.runtimes(), emptyPage);
      qc.setQueryData(qk.workOrders(), { items: [wo] });
    });
    expect(matchesWorkOrderSearch(wo, 42, "目标")).toBe(true);
    expect(handoverWorkOrders(first.id, [wo])).toEqual([]);
    const html = render(createElement(ManagedPanel, { wo, m }));
    expect(html).toContain("未通过 · 当前检查");
    expect(html).toContain("历史 · 第 1 版");
    expect(html).toContain("恢复任务");
    expect(html).not.toMatch(/选择执行器并派发|人工核对/);
  });
});
