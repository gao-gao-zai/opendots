// SPDX-License-Identifier: GPL-3.0-or-later
// 设置页和新建表单重做后加的纯函数：数字框的千分位读写、按字段的表单问题、工作区按主人起的名字。
import { describe, expect, it } from "vitest";
import { formatNumberText, numberTextAllowed, numberValidity, parseNumberText, stepNumber } from "../../components/numberText.ts";
import { EMPTY_AGENT_FORM, agentFormIssues, agentFormProblems } from "../agents/agentForm.ts";
import { EMPTY_DOT_FORM, dotFormIssues } from "../dots/dotForm.ts";
import { agent, workspace } from "../../test/fixtures.ts";
import { agentsText, branchSuffix, workspaceOptionLabel, workspaceOwner } from "./workspaceNames.ts";

describe("数字框的文字", () => {
  it("没在编辑时带千分位，花费补两位小数", () => {
    expect(formatNumberText(150000)).toBe("150,000");
    expect(formatNumberText(5242880)).toBe("5,242,880");
    expect(formatNumberText(0.5, 2)).toBe("0.50");
    expect(formatNumberText(null)).toBe("");
  });

  it("带逗号、全角数字都读得成数；空的是没填，乱写的是 NaN", () => {
    expect(parseNumberText("150,000")).toBe(150000);
    expect(parseNumberText("１２，０００")).toBe(12000);
    expect(parseNumberText(" 0.5 ")).toBe(0.5);
    expect(parseNumberText("")).toBeNull();
    expect(parseNumberText("1.2.3")).toBeNaN();
    expect(numberTextAllowed("12,000")).toBe(true);
    expect(numberTextAllowed("12k")).toBe(false);
  });

  it("上下键按步长加减、不越过上下限；超范围和非整数给出提示", () => {
    expect(stepNumber(10, 1, { step: 1, max: 10 })).toBe(10);
    expect(stepNumber(null, 1, { min: 1 })).toBe(1);
    expect(stepNumber(0.1, 1, { step: 0.2 })).toBe(0.3);
    expect(numberValidity(0, { min: 1 })).toBe("不能小于 1");
    expect(numberValidity(70000, { max: 65536 })).toBe("不能大于 65,536");
    expect(numberValidity(1.5, { step: 1 })).toBe("请填整数");
    expect(numberValidity(null, { min: 1 })).toBe("");
  });
});

describe("按字段的表单问题", () => {
  it("新建 Agent：选了新开 worktree 还没建好时，问题标在工作区上", () => {
    const f = { ...EMPTY_AGENT_FORM, projectId: "prj_1", workspaceMode: "new" as const, title: "t", brief: "b" };
    expect(agentFormIssues(f, [])).toEqual([{ field: "workspaceId", text: "先新开 worktree，建好之后再提交" }]);
    expect(agentFormProblems({ ...f, projectId: "" }, [])).toEqual(["请选一个项目"]);
  });

  it("新建 Dot：上下文窗口不是正数时标在这一格", () => {
    const f = { ...EMPTY_DOT_FORM, name: "后端", modelId: "m", contextWindow: 0 };
    expect(dotFormIssues(f).map((x) => x.field)).toEqual(["contextWindow"]);
    expect(dotFormIssues({ ...f, contextWindow: null })).toEqual([]);
  });
});

describe("工作区的名字", () => {
  it("分支只留平台起的短名", () => {
    expect(branchSuffix({ branch: "opendots/wo_1-remember-me", workOrderId: "wo_1" })).toBe("remember-me");
    expect(branchSuffix({ branch: "opendots/adhoc-smoke-2", workOrderId: null })).toBe("smoke-2");
    expect(branchSuffix({ branch: "feature/x", workOrderId: null })).toBe("feature/x");
    expect(branchSuffix({ branch: null, workOrderId: null })).toBeNull();
  });

  it("按任务单和 Agent 叫，不出现内部 id", () => {
    const w = workspace({ id: "ws_9", workOrderId: "wo_1", branch: "opendots/wo_1-remember-me" });
    const owner = workspaceOwner(
      w,
      new Map([["wo_1", { id: "wo_1", title: "登录页加记住我" }]]),
      new Map([["wo_1", 12]]),
      [agent({ id: "ag_1", title: "实现记住我", workspaceId: "ws_9", updatedAt: "2026-11-15T10:00:00.000Z" })],
    );
    expect(owner.workOrder?.label).toBe("#12 登录页加记住我");
    expect(agentsText(owner.agents)).toBe("Agent「实现记住我」");
    expect(workspaceOptionLabel(w, owner)).toBe("#12 登录页加记住我 · remember-me");
    expect(workspaceOptionLabel(w, { workOrder: null, agents: [] })).not.toContain("ws_9");
  });
});
