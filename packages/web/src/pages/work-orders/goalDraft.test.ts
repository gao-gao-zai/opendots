// SPDX-License-Identifier: GPL-3.0-or-later
import { createElement } from "react";
import { describe, expect, it } from "vitest";
import { Project, codexCapabilities, type GoalScope, type ManagedOrder, type PlanStep } from "@opendots/contracts";
import { goalWorkOrdersKey } from "../../api/workOrderSummary.ts";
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
import { availableWorkspaces, scopeLabel, mergePreview, blankItem, executionTarget, executors, goalPreview, proposalItems, recommend, replacementPreview, resourceOrigin, type Directory } from "./goalDraft.ts";

const first = dot({ responsibility: { ...blankProfile, defaultDuty: "开发" } });
const second = dot({ id: "dot_2", responsibility: { ...blankProfile, defaultProjects: ["prj_1"] } });
const project: GoalScope = { kind: "project", projectId: "prj_1", workspaceId: "ws_1" };
const d: Directory = {
  dots: [first, second], machines: [], runtimes: [], workspaces: [workspace()],
  projects: ["prj_1", "prj_2"].map((id) => Project.parse({ id, name: "同名", machineId: id === "prj_1" ? null : "server",
    rootPath: "/repo", defaultBranch: "main", docRules: [], copyIgnoredFiles: [], isGitRepo: true, createdAt: "", updatedAt: "" })),
};

describe("职责建档与范围推荐", () => {
  it("已接单的本机独立工作树可以申请双模型专用审批，两个模型都要由本人选择", () => {
    const m: ManagedOrder = { revision: 1, goalId: "g", goalTitle: "交付", members: ["wo_1"], scope: project,
      criteria: [{ id: "r1-c1", title: "检查", status: "pending" }], paused: false, dependsOn: [], history: [],
      accepted: { dotId: first.id, at: first.createdAt, generation: 1, revision: 1, scopeId: "scope", via: "confirm", dependencies: [] } };
    const wo = { ...workOrder({ managed: m, dotId: first.id }), agents: [], infoTasks: [], dotMails: [] };
    const rt = runtime();
    const render = (kind: "project_root" | "worktree") => ssr(qc => {
      qc.setQueryData(qk.projects(), { items: d.projects });
      qc.setQueryData(qk.dots(), { items: d.dots });
      qc.setQueryData(qk.workspaces(), { items: [workspace({ kind, machineId: null })] });
      qc.setQueryData(qk.machines(), emptyPage);
      qc.setQueryData(qk.runtimes(), { items: [{ ...rt, status: { ...rt.status, state: "ready", models: ["a", "b"],
        loginGeneration: "11111111-1111-4111-8111-111111111111", supportedLevels: ["workspace_write", "read_only"] } }] });
      qc.setQueryData(goalWorkOrdersKey(wo.managed!.goalId), { items: [wo], nextCursor: null });
    })(createElement(ManagedPanel, { wo, m }));
    expect(render("project_root")).not.toContain("申请双模型工作流");
    const html = render("worktree");
    for (const text of ["申请双模型工作流", "设计模型", "实现与验证模型", "申请专用审批"]) expect(html).toContain(text);
  });

  it("新建、改派保留显式步骤、条件和检查名，独立审查须有前置步骤", () => {
    const steps = [
      { title: "复现", kind: "execute" as const, dependsOn: [] },
      { title: "核验", kind: "review" as const, dependsOn: [0] },
    ];
    const item = { ...blankItem(first.id, project), title: "回归", description: "复核修复", criteria: "测试\n实机",
      steps, criterionRules: [{ checkName: "test" }, { applicableWhen: "涉及硬件" }] };
    expect(goalPreview(d, "目标", [item])?.items[0]).toMatchObject({ steps, criterionRules: item.criterionRules });
    expect(replacementPreview(d, second.id, item, "")).toMatchObject({ steps, criterionRules: item.criterionRules });
    expect(goalPreview(d, "目标", [{ ...item, steps: [{ ...steps[1]!, dependsOn: [] }] }])).toBeNull();
  });

  it("详情页显示只读审查依赖、未检查原因和失败后的最小复验范围", () => {
    const m: ManagedOrder = {
      goalId: "g", goalTitle: "复核", revision: 1, scope: project, dependsOn: [], paused: false, history: [],
      criteria: [
        { id: "c1", title: "实机", status: "pending", evidence: "现场环境未授权" },
        { id: "c2", title: "回归", status: "failed", source: "check", rule: { checkName: "test:smoke" }, evidence: "退出码 2" },
      ],
    };
    const wo = { ...workOrder({ managed: m, plan: [
      { id: "s1", title: "复现", status: "pending", notes: null, dependsOn: [], agentIds: [], managed: { kind: "execute" } },
      { id: "s2", title: "核验", status: "pending", notes: null, dependsOn: ["s1"], agentIds: [], managed: { kind: "review" } },
    ] }), agents: [], infoTasks: [], dotMails: [] };
    const html = ssr(qc => qc.setQueryData(goalWorkOrdersKey(wo.managed!.goalId), { items: [wo], nextCursor: null }))(createElement(ManagedPanel, { wo, m }));
    for (const text of ["独立只读审查", "等待核对 · 复现", "现场环境未授权", "修订后重验test:smoke", "退出码 2"]) expect(html).toContain(text);
  });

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
    for (const invalid of [dot({ archivedAt: "yesterday" }), dot({ status: "paused" }), dot({ role: "chief" })]) {
      expect(recommend({ ...d, dots: [invalid, second] }, project, { explicit: invalid.id }).dot).toBeUndefined();
    }
    expect(recommend(d, { kind: "host", machineId: null }, { explicit: first.id }).dot).toBeUndefined();
  });

  it("旧助手可手选或续办，自动推荐和提案不能代选，资源入口只标记明确指定的项", () => {
    const old = dot({ charter: "" });
    const only = { ...d, dots: [old] };
    expect(recommend(only, project, { explicit: old.id }).dot).toBe(old);
    expect(recommend(only, project, { previous: old.id }).dot).toBe(old);
    expect(recommend(only, project, { proposed: [old.id] }).dot).toBeUndefined();
    expect(recommend(only, project, {}).dot).toBeUndefined();
    for (const bad of [{ ...old, model: null }, { ...old, projectIds: [] }, { ...old, status: "paused" as const }]) {
      expect(recommend({ ...only, dots: [bad] }, project, { explicit: old.id }).dot).toBeUndefined();
      expect(recommend({ ...only, dots: [bad] }, project, { previous: old.id }).dot).toBeUndefined();
    }
    const mixed = { ...d, dots: [old, second, dot({ id: "chief", role: "chief" })] };
    const drafts = ["", old.id].map(id => ({ ...blankItem(id, project), description: "保留原要求", criteria: "有回归" }));
    const resolved = goalPreview(mixed, "交付", drafts)!;
    expect(resolved.items.map(item => item.dotId)).toEqual([second.id, old.id]);
    expect(resourceOrigin(mixed, resolved.items, drafts)).toMatchObject({ dotId: "chief", manualItems: [1] });
  });

  it("任务列表采用总 Dot 建议后手选范围，一次建齐也可明确选择总 Dot 协调，失效时不能静默换人", () => {
    const chief = dot({ id: "chief", role: "chief", contextGeneration: 5 });
    const directory = { ...d, dots: [...d.dots, chief] };
    const drafts = proposalItems({ title: "目标", questions: [], items: [
      { title: "一", description: "修复", criteria: ["回归"], dependsOn: [], scope: null, dotId: first.id },
      { title: "二", description: "说明", criteria: ["手册"], dependsOn: [0], scope: null, dotId: second.id },
    ] }, "", null).map((item, i) => ({ ...item, scope: project, dotId: i ? second.id : first.id }));
    const resolved = goalPreview(directory, "目标", drafts)!;
    expect(resourceOrigin(directory, resolved.items, drafts, true)).toMatchObject({
      dotId: chief.id, resourceGeneration: 5, manualItems: [0, 1] });
    const single = resolved.items.slice(0, 1);
    expect(resourceOrigin(directory, single, drafts, true)?.dotId).toBe(chief.id);
    expect(resourceOrigin(directory, single, drafts)?.dotId).toBe(first.id);
    expect(resourceOrigin({ ...d, dots: [...d.dots, { ...chief, rotating: true }] }, single, drafts, true)).toBeUndefined();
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

  it("合并预览逐项绑定本版写入，早期提交变化也需重新确认", () => {
    const m: ManagedOrder = { revision: 2, goalId: "g", goalTitle: "目标", allowMerge: true, scope: project,
      criteria: [{ id: "r2-c1", title: "结果", status: "passed", turnId: "t2", checkpointCommit: "b".repeat(40) }],
      dependsOn: [], paused: false, history: [] };
    const step = (id: string, sha: string, writer = true): PlanStep => ({
      id, title: id, status: "done", notes: null, dependsOn: [], agentIds: ["agent-" + id],
      managed: { kind: writer ? "execute" : "review", proof: { turnId: id, revision: 2, writer,
        runtimeHash: "runtime", verifiedAt: "2026-01-01", proofHead: sha, checkpointCommit: writer ? sha : undefined } },
    });
    const preview = (sha: string) => mergePreview("wo_1", m, "od/x", "main", "c".repeat(40),
      [step("t1", sha), step("t2", "b".repeat(40)), step("t3", "b".repeat(40), false)]);
    const old = preview("a".repeat(40));
    expect(old.merge?.checkpoints?.map(c => c.turnId)).toEqual(["t1", "t2"]);
    expect(preview("d".repeat(40)).fingerprint).not.toBe(old.fingerprint);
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
        qc.setQueryData(goalWorkOrdersKey(wo.managed!.goalId), { items: [wo, prior], nextCursor: null });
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
    const render = (item: typeof prior) => ssr(qc => qc.setQueryData(goalWorkOrdersKey(prior.managed!.goalId), { items: [prior, downstream], nextCursor: null }))(
      createElement(ManagedPanel, { wo: { ...item, agents: [], infoTasks: [], dotMails: [] }, m: item.managed! }));
    const source = render(prior);
    expect(source).toContain("已通过 · 资料来源");
    expect(source).toContain("未通过 · 旧版来源");
    expect(source).toContain("证据引用已清除，当前无法复核");
    expect(source).toContain("验收清单 · 0 / 1 已通过");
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
    const render = (turnId: string, order: ManagedOrder, kind: "check" | "merge_check" = "check") => {
      const wo = { ...workOrder({ managed: order }), agents: [], infoTasks: [], dotMails: [] };
      return ssr((qc) => {
        qc.setQueryData(qk.agentTurns("ag_1"), { items: [turn] });
        qc.setQueryData(goalWorkOrdersKey(wo.managed!.goalId), { items: [wo], nextCursor: null });
        qc.setQueryData(qk.checkRun("check-now"), {
          id: "check-now", kind, turnId, agentId: "ag_1", workspaceId: "ws_1", status: "passed", completedAt: first.createdAt,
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
    expect(render(turn.id, m, "merge_check")).not.toContain("断言失败");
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
      qc.setQueryData(goalWorkOrdersKey(wo.managed!.goalId), { items: [wo], nextCursor: null });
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
