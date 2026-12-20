// SPDX-License-Identifier: GPL-3.0-or-later
import { createElement } from "react";
import { describe, expect, it } from "vitest";
import { Project, codexCapabilities, type GoalScope, type ManagedOrder } from "@opendots/contracts";
import { qk } from "../../api/keys.ts";
import { agentTurn, dot, runtime, workspace } from "../../test/fixtures.ts";
import { workOrder } from "../../test/m2-f-fixtures.ts";
import { emptyPage, ssr } from "../../test/ssr.ts";
import { EMPTY_DOT_FORM, dotCreateBody, dotUpdateBody, formFromDot } from "../dots/dotForm.ts";
import { blankProfile, draftOf, readDraft, templateFields, templates } from "../dots/responsibilityForm.ts";
import { handoverWorkOrders } from "../agents/handover.ts";
import { filterWorkOrders, matchesWorkOrderSearch } from "./workOrders.ts";
import { ManagedPanel } from "./ManagedPanel.tsx";
import { ManagedSettlement } from "./ManagedSettlement.tsx";
import { availableWorkspaces, scopeLabel, mergePreview, blankItem, executionTarget, executors, goalPreview, proposalItems, recommend, replacementPreview, type Directory } from "./goalDraft.ts";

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

  it("同名远端项目在身份变化后须重审，断线或清理未完成时没有替代执行器", () => {
    const remote = { kind: "project" as const, projectId: "prj_2" };
    const directory = (change = {}) => ({ ...d, machines: [{ id: "server", name: "开发机", enabled: true,
      identity: { machineIdHash: "a", uid: 1 }, hostKeys: ["key"], link: { state: "ready" }, ...change,
    } as unknown as Directory["machines"][number]] });
    const before = executionTarget(directory(), remote);
    expect(before.expectedRemoteTarget).toMatch(/^[a-f0-9]{64}$/);
    expect(executionTarget(directory({ hostKeys: ["another"] }), remote).expectedRemoteTarget).not.toBe(before.expectedRemoteTarget);
    expect(before.blocked).toBeNull();
    expect(executionTarget(directory({ hostKeys: ["another"] }), remote).version).not.toBe(before.version);
    expect(executionTarget(directory({ pendingIdentity: {} }), remote).invalid).toContain("核对");
    expect(executionTarget(directory({ link: { state: "offline" } }), remote).blocked).toContain("不能在本机代跑");
    expect(executionTarget(directory({ pendingCleanup: {} }), remote).blocked).toContain("未确认清理");
    expect(executionTarget(directory({ pendingCleanup: {} }), project).blocked).toBeNull();
  });

  it("无范围、错工作区和非法依赖无法确认，合法多项只生成草案", () => {
    const a = { ...blankItem(first.id, project), description: "检查", criteria: "有记录\n\n列出结果" };
    const b = { ...a, scope: { kind: "materials" as const }, dependsOn: [0] };
    expect(goalPreview(d, "目标", [{ ...a, scope: null }])).toBeNull();
    expect(goalPreview(d, "目标", [{ ...a, scope: { kind: "project", projectId: "prj_1", workspaceId: "ws_2" } }])).toBeNull();
    expect(goalPreview(d, "目标", [b])).toBeNull();
    expect(goalPreview(d, "目标", [a, b])?.items.map((x) => x.dependsOn)).toEqual([[], [0]]);
  });

  it("同名项目显示机器与编号，排除已绑定、跨机器或临时合并工作区", () => {
    expect(scopeLabel(d, project)).toContain("prj_1");
    expect(scopeLabel(d, { kind: "project", projectId: "prj_2" })).toContain("server");
    const directory = { ...d, workspaces: [...d.workspaces, workspace({ id: "occupied", workOrderId: "wo_other" }),
      workspace({ id: "cross", machineId: "server" }), workspace({ id: "merge", kind: "merge_temp" })] };
    expect(availableWorkspaces(directory, "prj_1").map(w => w.id)).toEqual(["ws_1"]);
    for (const workspaceId of ["occupied", "cross", "merge"]) {
      const item = { ...blankItem(first.id, { kind: "project", projectId: "prj_1", workspaceId }),
        description: "检查", criteria: "有记录" };
      expect(goalPreview(directory, "目标", [item])).toBeNull();
    }
  });

  it("合并确认绑定批准版本，撤销后相同提交也须重审，进行中的合并只允许撤销", () => {
    const m: ManagedOrder = { revision: 1, goalId: "g", goalTitle: "目标", allowMerge: true, scope: project,
      criteria: [{ id: "r1-c1", title: "结果", status: "passed", checkpointCommit: "a".repeat(40) }],
      dependsOn: [], paused: false, history: [] };
    const preview = (order: ManagedOrder) => mergePreview("wo_1", order, "od/x", "main", "b".repeat(40));
    const old = preview(m);
    const current = preview({ ...m, mergeVersion: 2 });
    expect(old.merge?.mergeVersion).toBe(0);
    expect(current.merge?.mergeVersion).toBe(2);
    expect(current.fingerprint).not.toBe(old.fingerprint);
    const render = (status: string) => {
      const wo = { ...workOrder({ status: "completed", managed: m }), agents: [], infoTasks: [], dotMails: [],
        managedMerges: [{ id: "merge", status, targetBranch: "main", message: null }] };
      return ssr()(createElement(ManagedSettlement, { wo, m, d }));
    };
    expect(render("checking")).toContain("撤销合并批准");
    expect(render("checking")).not.toContain("单独批准合并");
    expect(render("merged")).not.toContain("单独批准合并");
    expect(render("blocked")).toContain("单独批准合并");
  });

  it("接单前提供摘要预览，撤销后显示阻塞并隐藏派发与验收", () => {
    const m: ManagedOrder = { revision: 1, goalId: "g", goalTitle: "目标", members: ["wo_1", "wo_2"],
      scope: project, criteria: [{ id: "r1-c1", title: "结果", status: "pending" }], dependsOn: ["wo_2"], paused: false, history: [] };
    const prior = workOrder({ id: "wo_2", status: "completed", managed: { ...m, dependsOn: [],
      criteria: [{ id: "r1-c1", title: "摘要依据", status: "passed", evidence: "原始证据不可默认带入" }] } });
    const render = (order: ManagedOrder) => {
      const wo = { ...workOrder({ managed: order }), agents: [], infoTasks: [], dotMails: [] };
      return ssr(qc => {
        qc.setQueryData(qk.projects(), { items: d.projects });
        qc.setQueryData(qk.dots(), { items: d.dots });
        qc.setQueryData(qk.workspaces(), { items: d.workspaces });
        qc.setQueryData(qk.machines(), emptyPage);
        qc.setQueryData(qk.runtimes(), emptyPage);
        qc.setQueryData(qk.workOrders(), { items: [wo, prior] });
      })(createElement(ManagedPanel, { wo, m: order }));
    };
    const pending = render(m);
    expect(pending).toContain("核对负责人并接单");
    expect(pending).toContain("从已验收的前置项分享摘要");
    expect(pending).not.toMatch(/原始证据不可默认带入|选择执行器并派发|人工核对<\/summary>/);
    const blocked = render({ ...m, paused: true, blockedBy: "共享已撤销，需重新核对" });
    expect(blocked).toContain("共享已撤销，需重新核对");
    expect(blocked).not.toMatch(/核对负责人并接单|选择执行器并派发|恢复任务/);
  });

  it("T28：原判定和历史清除记录可查，清除后不显示依据和旧摘要，不再提供共享或验收", () => {
    const m: ManagedOrder = { revision: 2, goalId: "g", goalTitle: "资料", members: ["wo_1", "wo_2"],
      scope: { kind: "materials" }, dependsOn: [], paused: false, history: [], criteria: [
        { id: "r2-c1", title: "资料来源", status: "passed", evidenceClearedAt: first.createdAt, evidence: "过期缓存正文" },
      ] };
    const prior = workOrder({ id: "wo_1", status: "completed", managed: { ...m, history: [{
      revision: 1, description: "上一版", changedAt: first.createdAt,
      criteria: [{ ...m.criteria[0]!, status: "failed", title: "旧版来源" }],
    }] } });
    const downstream = workOrder({ id: "wo_2", status: "working", managed: { ...m, dependsOn: ["wo_1"],
      criteria: [{ id: "r2-c1", title: "新材料", status: "pending" }], inputs: [{
        workOrderId: "wo_1", revision: 2, criterionId: "r2-c1", summary: "不能再显示的摘要",
        scopeId: "scope", generation: 1, sourceSessionId: "session", sharedAt: first.createdAt,
      }] } });
    const render = (item: typeof prior) => ssr(qc => qc.setQueryData(qk.workOrders(), { items: [prior, downstream] }))(
      createElement(ManagedPanel, { wo: { ...item, agents: [], infoTasks: [], dotMails: [] }, m: item.managed! }));
    const source = render(prior);
    expect(source).toContain("已通过 · 资料来源");
    expect(source).toContain("未通过 · 旧版来源");
    expect(source).toContain("证据已清除，当前无法复核");
    expect(source).not.toContain("过期缓存正文");
    const child = render(downstream);
    expect(child).toContain("摘要不可用");
    expect(child).not.toMatch(/不能再显示的摘要|核对负责人并接单|从已验收的前置项分享摘要|人工核对<\/summary>/);
  });

  it("改派必须重新指定不同的负责人、范围、标题和验收，只提交本次填入的字段", () => {
    const item = { ...blankItem(second.id, project), title: "新任务", description: "允许分享的文字", criteria: "有结果" };
    expect(replacementPreview(d, first.id, blankItem(), "")).toBeNull();
    expect(replacementPreview(d, second.id, item, "")).toBeNull();
    expect(replacementPreview(d, first.id, { ...item, title: "" }, "")).toBeNull();
    expect(replacementPreview(d, first.id, item, "-1")).toBeNull();
    expect(replacementPreview(d, first.id, item, "2.5")).toEqual({
      dotId: second.id, scope: project, title: "新任务", description: "允许分享的文字", criteria: ["有结果"], budgetUsd: 2.5,
    });
  });

  it("本轮报告完成但平台子项失败时禁止记录通过，隐藏错轮证据，已验收保留核对人和指纹", () => {
    const m: ManagedOrder = {
      goalId: "goal", goalTitle: "项目", scope: project, dependsOn: [], revision: 1, agentId: "ag_1", paused: false, history: [],
      criteria: [{ id: "c", title: "回归", status: "pending" }],
    };
    const turn = agentTurn({ checkRunId: "check-now", checkpointCommit: "commit-now",
      report: { status: "done", summary: "执行成功", changes: "", openIssues: "", decisionsNeeded: "" } });
    const render = (turnId: string, order: ManagedOrder) => {
      const wo = { ...workOrder({ managed: order }), agents: [], infoTasks: [], dotMails: [] };
      return ssr((qc) => {
        qc.setQueryData(qk.agentTurns("ag_1"), { items: [turn] });
        qc.setQueryData(qk.workOrders(), { items: [wo] });
        qc.setQueryData(qk.checkRun("check-now"), {
          id: "check-now", turnId, agentId: "ag_1", workspaceId: "ws_1", status: "passed", completedAt: first.createdAt,
          tree: "tree-now", results: [{ name: "集成测试", status: "failed", exitCode: 17, outputTail: "断言失败" }],
        });
      })(createElement(ManagedPanel, { wo, m: order }));
    };
    const failure = render(turn.id, m);
    expect(failure).toContain("平台检查不完整或有子项未通过");
    expect(failure).toContain("断言失败");
    expect(failure).toContain("退出码 17");
    expect(failure).toContain("tree-now");
    expect(failure).toContain("commit-now");
    const stale = render(turn.id, { ...m, changedHead: "commit-later" });
    expect(stale).toContain("请暂停并修订任务");
    expect(stale).toContain("工作区提交已变化，请修订任务后重新核对。");
    expect(stale).not.toContain("重新建单核对");
    expect(render("another-turn", m)).not.toContain("断言失败");
    const accepted = render("another-turn", { ...m, criteria: [{ id: "c", title: "回归", status: "passed", source: "owner",
      evidence: "人工已确认", turnId: "accepted-turn", checkpointCommit: "accepted-commit", checkRunId: "accepted-run", checkTree: "accepted-tree" }] });
    for (const ref of ["用户核对", "accepted-turn", "accepted-commit", "accepted-run", "accepted-tree"]) expect(accepted).toContain(ref);
  });

  it("详情展示本次失败和历史通过，暂停时没有人工通过或派发入口", () => {
    const m: ManagedOrder = {
      goalId: "g", goalTitle: "目标", revision: 2, scope: project, dependsOn: [], paused: true,
      criteria: [{ id: "c", title: "当前检查", status: "failed", evidence: "运行失败", source: "check" }],
      history: [{ revision: 1, changedAt: first.createdAt, description: "旧要求", criteria: [{ id: "p", title: "旧检查", status: "passed" }] }],
    };
    m.members = ["wo_1"];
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
    expect(html).toContain("改派给其他专业 Dot");
    const previous = { ...m, supersededBy: "wo_2" };
    const old = { ...wo, managed: previous, status: "canceled" as const };
    expect(filterWorkOrders([old, wo], {})).toEqual([wo]);
    const oldHtml = render(createElement(ManagedPanel, { wo: old, m: previous }));
    expect(oldHtml).toContain("查看接替单");
    expect(oldHtml).not.toContain("改派给其他专业 Dot");
    expect(html).not.toMatch(/选择执行器并派发|人工核对/);
  });
});
