// SPDX-License-Identifier: GPL-3.0-or-later
import { describe, expect, it } from "vitest";
import { EMPTY_DOT_FORM, dotCreateBody, dotFormProblems, dotPatrolCheck, dotUpdateBody, formFromDot } from "./dotForm.ts";
import { dot } from "../../test/fixtures.ts";

describe("dotForm", () => {
  it("新建：空字符串变成 null，上下文窗口取整", () => {
    const body = dotCreateBody({
      ...EMPTY_DOT_FORM,
      name: " 后端 ",
      modelId: "gpt-x",
      provider: "openai",
      baseUrl: "  ",
      apiKeySecret: "openai_key",
      contextWindow: 128000.4,
      projectIds: ["prj_1"],
    });
    expect(body).toEqual({
      name: "后端",
      charter: "",
      model: { provider: "openai", modelId: "gpt-x", reasoning: null, baseUrl: null, apiKeySecret: "openai_key", contextWindow: 128000 },
      projectIds: ["prj_1"],
      permissionCeiling: "workspace_write",
      orchestrationGuide: null,
      skillIds: ["model-routing", "claude-design-codex-build"],
      workflowPolicy: "ask_before_design_build",
    });
  });

  it("缺必填项时列出问题", () => {
    expect(dotFormProblems(EMPTY_DOT_FORM)).toEqual(["请填写名字", "请填写模型编号"]);
  });

  it("修改：没改就是 null，改了只带改过的字段", () => {
    const d = dot();
    expect(dotUpdateBody(d, formFromDot(d))).toBeNull();
    const f = { ...formFromDot(d), projectIds: ["prj_1"], charter: "新的职责", contextWindow: 100_000, orchestrationGuide: "先规划" };
    expect(dotUpdateBody(d, f)).toEqual({
      charter: "新的职责",
      model: { ...d.model, contextWindow: 100_000 },
      orchestrationGuide: "先规划",
    });
    expect(dotUpdateBody(d, { ...formFromDot(d), projectIds: ["prj_2", "prj_1"] })).toEqual({ projectIds: ["prj_2", "prj_1"] });
  });
});

describe("外部大脑的巡检间隔当场核对（审查 FORM-2，和 core 的 checkPatrolForBrain 一样）", () => {
  const base = { ...EMPTY_DOT_FORM, name: "小点", brainKind: "claude" as const, runtimeId: "rt:claude", provider: "", modelId: "" };
  it("Claude 按 1 小时缓存算：超过 55 分钟当场报；Codex 只核对下限，再提醒缓存时长不知道", () => {
    expect(dotPatrolCheck({ ...base, patrolIntervalMin: 90 }, 15)?.level).toBe("error");
    expect(dotFormProblems({ ...base, patrolIntervalMin: 90 }).join("")).toContain("巡检");
    expect(dotPatrolCheck({ ...base, patrolIntervalMin: 30 }, 15)).toBeNull();
    expect(dotFormProblems({ ...base, patrolIntervalMin: 30 })).toEqual([]);
    const codex = { ...base, brainKind: "codex" as const, runtimeId: "rt:codex" };
    expect(dotPatrolCheck({ ...codex, patrolIntervalMin: 3 }, 15)).toEqual({ level: "error", text: "巡检间隔不能小于 5 分钟" });
    expect(dotPatrolCheck({ ...codex, patrolIntervalMin: 90 }, 15)).toEqual({ level: "warn", text: "不知道 Codex 的缓存多久，间隔太长时每次巡检都要重写缓存" });
    expect(dotFormProblems({ ...codex, patrolIntervalMin: 90 })).toEqual([]);
  });
});
