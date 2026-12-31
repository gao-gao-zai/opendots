// SPDX-License-Identifier: GPL-3.0-or-later
import { createElement } from "react";
import { expect, it, vi } from "vitest";
import { PREVIEW_ONLY, submitComposerText } from "../../components/Composer.tsx";
import { CancelWorkOrderDialog } from "../work-orders/CancelWorkOrder.tsx";
import { GoalControl, OrderControl } from "@opendots/contracts";
import { goalWorkOrdersKey, workOrderSummaryKey } from "../../api/workOrderSummary.ts";
import { qk } from "../../api/keys.ts";
import { workOrder } from "../../test/m2-f-fixtures.ts";
import { dot } from "../../test/fixtures.ts";
import { emptyPage, ssr } from "../../test/ssr.ts";
import { controlPreview, goalDraftKey, goalIntent, goalVersion } from "./goalIntent.ts";
import { GoalAction } from "./GoalAction.tsx";
import { LegacyGoalComposer } from "./LegacyGoalComposer.tsx";

it("R06 仅将明确指令解释为须核对的提案，查询、否定、引文和混合动作不成为操作", () => {
  for (const text of ["先别继续", "先别做", "请暂停一下", "先停下", "停止这个任务"]) {
    expect(goalIntent(text)).toEqual({ action: "pause", whole: false });
  }
  expect(goalIntent("恢复整个目标")).toEqual({ action: "resume", whole: true });
  expect(goalIntent("取消本单")).toEqual({ action: "cancel", whole: false });
  expect(goalIntent("改派给电脑助手")).toEqual({ action: "reassign", text: "电脑助手" });
  expect(goalIntent("把发布改成只打包")).toEqual({ action: "revise", text: "只打包" });
  expect(goalIntent("不要发布了，只打包")).toEqual({ action: "revise", text: "不要发布了，只打包" });
  expect(goalIntent("顺便让电脑助手看看磁盘为什么快满了，先不要删除文件")).toEqual({
    action: "extend", text: "让电脑助手看看磁盘为什么快满了，先不要删除文件",
  });
  expect(goalIntent("刚才那个版本发了吗？")).toEqual({ action: "chat" });
  for (const text of ["不要取消", "改派还是暂停？", "如果取消任务", "举例“先别做”"])
    expect(goalIntent(text), text).toEqual({ action: "chat" });
  for (const text of ["暂停 A 然后取消 B", "暂停 A", "取消全部项目"]) {
    expect(goalIntent(text)).toEqual({ action: "clarify" });
  }
});

it("W04 only explicit local facts use the task query preview", () => {
  for (const text of ["如何配置轻量级agent？", "帮我写一首诗", "解释一下‘暂停’", "能不能介绍缓存", "这轮先不改配置，为什么慢？"])
    expect(goalIntent(text, "new"), text).toEqual({ action: "chat" });
  expect(goalIntent("进展如何", "new")).toEqual({ action: "query" });
});

const members = ["first", "second", "last", "other"];
const group = members.map((id, i) => workOrder({ id, title: id, dotId: i === 0 ? "dot_1" : "dot_2", managed: {
  goalId: "goal:first", goalTitle: "交付清单", members, revision: i + 1, paused: false, history: [],
  scope: { kind: "materials" }, dependsOn: i === 1 || i === 2 ? [members[i - 1]!] : [],
  criteria: [{ id: "result", title: "来源", status: "pending" }],
  coordination: { origin: { dotId: "dot_1", sessionId: "session" }, coordinatorId: "chief", consents: [] },
} }));

it("T51 普通对话、继续原任务和任务详情均先澄清同名配置要求，不误入修单或新建", () => {
  for (const entry of ["new", "existing"] as const) {
    for (const text of ["把开发助手的巡检改成半小时，其他助手不变。", "把开发助手的巡检改为 30 分钟", "把开发助手的巡检改成一小时",
      "把开发助手的巡检改为每30分钟一次", "把开发助手的巡检间隔改成每小时一次"]) {
      expect(goalIntent(text, entry)).toEqual({ action: "clarify", message: expect.stringContaining("请先确认") });
    }
    expect(goalIntent("把本单巡检改为每30分钟一次", entry)).toEqual({
      action: "clarify", message: expect.stringContaining("分钟数"),
    });
    expect(goalIntent("把本单巡检间隔改为 30 分钟", entry)).toEqual({ action: "config" });
    expect(goalIntent("把全局并发设为 4", entry)).toEqual({ action: "config" });
  }
  expect(goalIntent("把开发助手的巡检按钮改为蓝色")).toEqual({ action: "revise", text: "蓝色" });
  expect(goalIntent("把开发助手的巡检提示改为每30分钟一次")).toEqual({ action: "revise", text: "每30分钟一次" });
  expect(goalIntent("修改巡检间隔输入框", "new").action).toBe("create");
});

it("T51 选定任务的配置请求只引导到负责人的隔离会话，不显示暂停或总管代办", () => {
  const text = "把本单巡检间隔改为 30 分钟";
  const render = ssr(qc => {
    qc.setQueryData(goalWorkOrdersKey(group[0]!.managed!.goalId), { ...emptyPage, items: group });
    qc.setQueryData(qk.dots(), { ...emptyPage, items: [dot(), dot({ id: "chief", role: "chief" })] });
    for (const key of [qk.projects(), qk.machines(), qk.runtimes(), qk.workspaces()]) qc.setQueryData(key, emptyPage);
  });
  const html = render(createElement(GoalAction, {
    request: { intent: goalIntent(text), text, version: goalVersion(group) },
    origin: { dotId: "chief", sessionId: "session" }, current: group[0]!, orders: group, close: vi.fn(), done: vi.fn(),
  }));
  expect(html).toContain("核对配置要求");
  expect(html).toContain("本版隔离会话与记忆");
  expect(html).not.toContain("确认暂停");
  expect(html).not.toContain("确认请求总 Dot");
});

it("取消预览包括传递依赖，绑定完整版本，与整体控制严格分开", () => {
  const target = group[0]!;
  const preview = controlPreview(group, target, { action: "cancel", whole: false });
  expect(preview.affected.map(o => o.id)).toEqual(["first", "second", "last"]);
  expect(preview.spec.path).toBe("/work-orders/first/control");
  expect(OrderControl.parse({ workOrderId: target.id, ...preview.spec.body })).toMatchObject({ revision: 1, action: "cancel" });
  const whole = controlPreview(group, target, { action: "pause", whole: true });
  expect(whole.spec.path).toBe("/goals/goal%3Afirst/control");
  expect(GoalControl.parse({ goalId: "goal:first", ...whole.spec.body }).revisions).toHaveLength(4);
  expect(goalVersion(group)).not.toBe(goalVersion(group.slice(1)));
  expect(goalVersion(group)).not.toBe(goalVersion([{ ...target, managed: { ...target.managed!, revision: 2 } }, ...group.slice(1)]));
});

it("草稿键按会话、授权代次、工单和版本隔离，切回同一上下文才复用", () => {
  const key = goalDraftKey("dot_1", "session", 1, "first", group[0]);
  expect(key).toBe(goalDraftKey("dot_1", "session", 1, "first", group[0]));
  expect(new Set([
    key,
    goalDraftKey("dot_1", "session", 1, ""),
    goalDraftKey("dot_1", "session", 1, "second", group[1]),
    goalDraftKey("dot_1", "next", 1, "first", group[0]),
    goalDraftKey("dot_1", "session", 2, "first", group[0]),
    goalDraftKey("dot_1", "session", 1, "first", { ...group[0]!, managed: { ...group[0]!.managed!, revision: 2 } }),
  ]).size).toBe(6);
});

it("打开预览、拒绝转交和失败都不清空输入，确认成功只清一次原草稿", async () => {
  const original = vi.fn();
  const other = vi.fn();
  let accept!: () => void;
  await submitComposerText("顺便核对电脑", async () => PREVIEW_ONLY, original);
  await expect(submitComposerText("暂停", async () => { throw new Error("版本过期"); }, original)).rejects.toThrow("版本过期");
  await submitComposerText("顺便核对电脑", async (_text, complete) => {
    accept = complete;
    return PREVIEW_ONLY;
  }, original);
  await submitComposerText("另一个范围", async () => PREVIEW_ONLY, other);
  expect(original).not.toHaveBeenCalled();
  accept();
  accept();
  expect(original).toHaveBeenCalledTimes(1);
  expect(other).not.toHaveBeenCalled();
  await submitComposerText("普通对话", async () => ({ status: "accepted" }), other);
  expect(other).toHaveBeenCalledTimes(1);
});

it("详情与抽屉共用受管取消确认，列出受影响的版本，缺成员时阻止提交，普通单仍可写理由", () => {
  const dialog = (items = group, wo = group[0]!) => ssr(qc =>
    qc.setQueryData(goalWorkOrdersKey(group[0]!.managed!.goalId), { ...emptyPage, items }))(createElement(CancelWorkOrderDialog, {
      wo, open: true, onClose: () => {},
    }));
  const html = dialog();
  expect(html).toContain("取消任务及其后续依赖");
  expect(html).toContain("last · last · 第 3 版");
  expect(html).not.toContain("other · other");
  expect(html).toContain("取消理由（可选，仅记录在所选任务）");
  expect(html).not.toContain("会告诉办理的 Dot");
  expect(dialog(group.slice(0, 2))).toContain("计划或状态已变化");
  expect(dialog(group, workOrder())).toContain("理由（可选");
});

it("专业助手只列出自己的单，总 Dot 协调后可看到整个计划，不向输入栏注入原始材料", () => {
  const render = ssr(qc => {
    for (const owner of ["dot_1", "chief"]) {
      const items = group.filter(w => w.dotId === owner || w.managed?.coordination?.coordinatorId === owner).map(w => ({
        id: w.id, title: w.title, dotId: w.dotId, status: w.status, updatedAt: w.updatedAt,
        managed: { goalId: w.managed!.goalId, goalTitle: w.managed!.goalTitle, revision: w.managed!.revision }, inboxGroup: null,
      }));
      qc.setQueryData(workOrderSummaryKey({ purpose: "composer", owner, q: "", limit: 40 }), { items, total: items.length, nextCursor: null });
    }
  });
  const page = (id: string) => render(createElement(LegacyGoalComposer, {
    dot: dot({ id, role: id === "chief" ? "chief" : "specialist" }), pending: false, error: null, disabledReason: null, send: async () => {},
  }));
  for (const id of ["chief", "dot_1"]) {
    const html = page(id);
    expect(html).toContain('aria-expanded="false"');
    expect(html).toMatch(/<div[^>]*hidden[^>]*aria-label="任务操作"/);
    expect(html).toContain('placeholder="搜索已有任务"');
    expect(html).not.toContain("新任务或新匹配项请回第一页查看");
  }
  expect(page("dot_1")).toContain("交付清单 · first");
  expect(page("dot_1")).not.toContain("交付清单 · second");
  expect(page("chief")).toContain("交付清单 · second");
  expect(page("chief")).not.toContain("登录按钮点了没反应");
});
