// SPDX-License-Identifier: GPL-3.0-or-later
import { describe, expect, it } from "vitest";
import { EMPTY_DOT_FORM, dotCreateBody, dotFormProblems, dotUpdateBody, formFromDot } from "./dotForm.ts";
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
