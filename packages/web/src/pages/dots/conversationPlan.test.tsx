// SPDX-License-Identifier: GPL-3.0-or-later
import { describe, expect, it } from "vitest";
import type { ConversationPlan, PlanItem } from "@opendots/contracts";
import { dot } from "../../test/fixtures.ts";
import { ssr } from "../../test/ssr.ts";
import { ReadOnlyContext } from "../../lib/readOnly.ts";
import { ConversationPlanCard, ConversationPlans } from "./ConversationPlanCard.tsx";
import { changePlanResource, conversationPlansKey, planCanApprove, planEdit, planEditChanged, planEdits, planPreviewKey } from "./conversationPlan.ts";

const owner = dot();
const now = Date.now();
function item(overrides: Partial<PlanItem> = {}): PlanItem {
  return { title: "检查 A 的导出错误", description: "检查导出模块和错误日志", criterion: "列出可复核原因",
    projectId: "project-a", workspaceId: "workspace-a", dotId: "developer", runtimeId: "runtime-a", budgetUsd: null,
    issues: [], projects: [{ id: "project-a", label: "同名项目 · 本机 · /a · project-a" }, { id: "project-b", label: "同名项目 · 机器 B · /b · project-b" }],
    workspaces: [{ id: "workspace-a", label: "固定工作区 · /a/worktree · workspace-a" }],
    owners: [{ id: "developer", label: "开发助手 · developer" }], executors: [{ id: "runtime-a", label: "只读 Codex · 账户 A · runtime-a" }],
    ...overrides };
}
function plan(overrides: Partial<ConversationPlan> = {}): ConversationPlan {
  return { id: "plan-a", version: "v1", state: "preview", text: "按刚才第二个方案检查 A，先别改文件、别发布", decisions: ["选用第二个方案"],
    restrictions: ["禁止写入文件", "禁止发布"], sourceLabel: "本会话第 2 条消息 · 第二个方案", items: [item()], expires: now + 86400000, approveUntil: now + 3600000, ...overrides };
}
const neverAct = () => { throw Error("render must never approve or dispatch"); };
const reload = async () => true;
const render = (value: ConversationPlan) => ssr()(<ConversationPlanCard plan={value} blocked={null} act={neverAct} reload={reload} />);

describe("S2 conversation plan cards", () => {
  it("renders an editable prepared single check with one direct business confirmation and immutable restrictions", () => {
    const html = render(plan());
    for (const text of ["允许这次只读检查", "只保存计划", "放弃未批准的计划", "禁止外部联网", "禁止写入文件", "禁止发布", "第二个方案", "账户 A", "不能保证硬性费用上限"])
      expect(html).toContain(text);
    expect(html.match(/允许这次只读检查/g)).toHaveLength(1);
    expect(html).not.toContain("调用总 Dot 的模型");
    expect(html).not.toMatch(/<textarea[^>]*>禁止发布/);
    expect(html).toContain("第 1 项目标");
    expect(html).toContain("第 1 项验收依据");
    expect(html).toContain("本次引用来源 · 本会话第 2 条消息 · 第二个方案");
  });
  it("exposes same-name resources with machine, path and stable ID without selecting a different project", () => {
    const html = render(plan({ items: [item({ projectId: null, workspaceId: null, dotId: null, runtimeId: null, issues: ["请澄清同名项目"] })] }));
    for (const text of ["project-a", "project-b", "/a", "/b", "机器 B", "请澄清同名项目"]) expect(html).toContain(text);
    expect(html).toMatch(/<option value="" selected="">/);
    expect(html).not.toContain("允许这次只读检查");
  });
  it("keeps unapproved members on a partial card and never offers an approved member again", () => {
    const html = render(plan({ state: "partial", items: [item({ attempt: { orderId: "order-a", agentId: "agent-a", state: "running", revision: 1 } }), item({ title: "保留的下一项" })] }));
    expect(html).toContain("部分已批准，其余仍是草案");
    expect(html).toContain("保留的下一项");
    expect(html).toContain("仅批准第 2 项只读检查");
    expect(html).not.toContain("仅批准第 1 项只读检查");
    expect(html).toContain("已有批准记录不会再次派发");
    expect(html).toContain("查看原任务与检查记录");
  });
  it("makes save, discard, expiry, blocked source and read-only state visible without running actions", () => {
    expect(render(plan({ state: "saved" }))).toContain("仅保存，未执行");
    const discarded = render(plan({ state: "discarded" }));
    expect(discarded).toContain("已放弃，未批准的项目不执行");
    expect(discarded).toMatch(/disabled=""[^>]*>允许这次只读检查/);
    expect(render(plan({ approveUntil: now - 1 }))).toContain("本卡批准条件已过期");
    expect(render(plan({ expires: now - 1 }))).toContain("计划已到期");
    const blocked = ssr()(<ConversationPlanCard plan={plan()} blocked="会话已变化" act={neverAct} reload={reload} />);
    expect(blocked).toContain("会话已变化");
    expect(blocked).toMatch(/disabled=""[^>]*>允许这次只读检查/);
    const readOnly = ssr()(<ReadOnlyContext.Provider value={true}><ConversationPlanCard plan={plan()} blocked={null} act={neverAct} reload={reload} /></ReadOnlyContext.Provider>);
    expect(readOnly).toMatch(/disabled=""[^>]*>允许这次只读检查/);
  });
  it("reloads cached cards without carrying any approval into the composer", () => {
    const value = plan({ state: "saved" });
    const html = ssr(qc => qc.setQueryData(conversationPlansKey(owner), { plans: [value] }))(
      <ConversationPlans dot={owner} proposal={null} disabledReason={null} created={neverAct} legacy={neverAct} />);
    expect(html).toContain("刷新状态");
    expect(html).toContain("查看计划");
    expect(html).not.toContain("<fieldset");
    expect(html).not.toContain("允许这次只读检查");
    expect(html).not.toContain("账户 A");
    expect(html).not.toMatch(/<dialog[^>]* open/);
    expect(html).toContain("仅保存，未执行");
  });
  it("redirects an old creation plan to the real form and keeps the discard path", () => {
    const text = "新建一个 Dot，命名为 OpenDots 开发，专门用于 OpenDots 项目的开发、调试、测试和维护。";
    const value = plan({ text, state: "saved", sourceLabel: "帮我建一个dot用于开发opendots", items: [item({ title: text, description: text })] });
    const html = ssr()(<ConversationPlanCard plan={value} blocked={null} act={neverAct} reload={reload} create={neverAct} />);
    expect(html).toContain("填写新建 Dot 表单");
    expect(html).toContain("放弃未批准的计划");
    expect(html).not.toContain("允许这次只读检查");
    expect(html).not.toContain("<fieldset");
    expect(render({ ...value, text: "检查现有项目" })).toContain("允许这次只读检查");
    expect(render({ ...value, items: [item({ attempt: { orderId: "old", agentId: "worker", state: "running", revision: 1 } })] })).toContain("查看原任务与检查记录");
  });
  it("retains the original sentence and explicit fallback while a preview has not resolved", () => {
    const html = ssr()(<ConversationPlans dot={owner} proposal={{ draftKey: "draft", requestId: "preview", text: "检查 A，先别发布", reference: { reference: { kind: "reply", id: "reply-a" }, title: "第二个方案", updatedAt: now }, complete: neverAct }} disabledReason={null} created={neverAct} legacy={neverAct} />);
    expect(html).toContain("检查 A，先别发布");
    expect(html).toContain("本次引用 · 第二个方案");
    expect(html).toContain("使用原任务表单");
    expect(html).not.toContain("允许这次只读检查");
  });
});

describe("S2 plan authority and source boundaries", () => {
  it("strips returned execution, issues and authority fields from an edited item", () => {
    const original = item({ attempt: { orderId: "o", agentId: "a", state: "running", revision: 1 } });
    const edited = planEdit({ ...original, confirmed: true, restrictions: [], selected: [0], action: "approve" } as PlanItem);
    expect(Object.keys(edited).sort()).toEqual(["title", "description", "criterion", "projectId", "workspaceId", "dotId", "runtimeId", "budgetUsd"].sort());
    expect(edited).not.toHaveProperty("attempt");
    expect(edited).not.toHaveProperty("confirmed");
    expect(planEditChanged(plan(), planEdits(plan()))).toBe(false);
    expect(planEditChanged(plan(), [{ ...planEdit(item()), criterion: "改过的验收依据" }])).toBe(true);
  });
  it("clears downstream account and owner choices when scope changes", () => {
    const original = planEdit(item());
    expect(changePlanResource(original, "projectId", "project-b")).toMatchObject({ projectId: "project-b", workspaceId: null, dotId: null, runtimeId: null });
    expect(changePlanResource(original, "workspaceId", "workspace-b")).toMatchObject({ projectId: "project-a", workspaceId: "workspace-b", dotId: null, runtimeId: null });
    expect(changePlanResource(original, "dotId", "new-owner").runtimeId).toBeNull();
  });
  it("requires a current eligible unattempted item and all fixed identities before showing an enabled approval", () => {
    expect(planCanApprove(plan(), item(), now)).toBe(true);
    for (const blocked of [item({ projectId: null }), item({ workspaceId: null }), item({ dotId: null }), item({ runtimeId: null }), item({ issues: ["无合格隔离"] }), item({ attempt: { orderId: "o", agentId: "a", state: "unknown", revision: 1 } })])
      expect(planCanApprove(plan(), blocked, now)).toBe(false);
    for (const value of [plan({ state: "discarded" }), plan({ state: "approved" }), plan({ approveUntil: now }), plan({ expires: now })])
      expect(planCanApprove(value, item(), now)).toBe(false);
  });
  it("isolates preview replay keys by dot, session, generation, reference and original text", () => {
    const text = "检查 A";
    const base = planPreviewKey(owner, text);
    for (const other of [{ ...owner, id: "other" }, { ...owner, currentSessionId: "other" }, { ...owner, contextGeneration: (owner.contextGeneration ?? 1) + 1 }])
      expect(planPreviewKey(other, text)).not.toBe(base);
    expect(planPreviewKey(owner, text, { kind: "reply", id: "reply-a" })).not.toBe(base);
    expect(planPreviewKey(owner, text + "，禁止发布")).not.toBe(base);
    expect(planPreviewKey(owner, text)).toBe(base);
  });
});
