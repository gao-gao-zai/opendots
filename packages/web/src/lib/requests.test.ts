// SPDX-License-Identifier: GPL-3.0-or-later
import { describe, expect, it } from "vitest";
import { optionTone, responseUi } from "./requests.ts";
import { request } from "../test/fixtures.ts";

describe("responseUi", () => {
  it("Agent 审批用服务端给的决定，没有就批准/拒绝", () => {
    const ui = responseUi(
      request({ options: [{ id: "accept", label: "批准" }, { id: "acceptForSession", label: "这次会话都批准" }, { id: "decline", label: "拒绝" }] }),
    );
    expect(ui.canRespond).toBe(true);
    expect(ui.allowText).toBe(false);
    expect(ui.options.map((o) => o.tone)).toEqual(["approve", "approve", "reject"]);
    expect(responseUi(request()).options.map((o) => o.id)).toEqual(["approve", "reject"]);
  });

  it("没有选项的提问只能用文字回答", () => {
    const ui = responseUi(request({ kind: "agent_question", responseCapability: "message" }));
    expect(ui).toMatchObject({ canRespond: true, allowText: true, textOnly: true, options: [] });
    const withOptions = responseUi(request({ kind: "dot_question", responseCapability: "platform", options: [{ id: "a", label: "A 方案" }] }));
    expect(withOptions.textOnly).toBe(false);
    expect(withOptions.options[0]!.tone).toBe("neutral");
  });

  it("平台请求默认批准/拒绝，可以附说明", () => {
    const ui = responseUi(request({ kind: "spawn_approval", responseCapability: "platform", agentId: null }));
    expect(ui.options.map((o) => o.id)).toEqual(["approve", "reject"]);
    expect(ui.allowText).toBe(true);
    expect(ui.textLabel).toBe("附一句说明（可选，会告诉 Dot）");
    // 命令批准没有 Dot：不说"会告诉 Dot"。
    expect(responseUi(request({ kind: "command_config_approval", responseCapability: "platform", agentId: null })).textLabel).toBe("附一句说明（可选）");
  });

  it("已经回答、过期或无法回复的不能再回复", () => {
    expect(responseUi(request({ status: "answered" })).canRespond).toBe(false);
    expect(responseUi(request({ responseCapability: "not_resumable" })).canRespond).toBe(false);
  });

  it("按编号猜按钮颜色", () => {
    expect(optionTone("Decline")).toBe("reject");
    expect(optionTone("approved_for_session")).toBe("approve");
    expect(optionTone("later")).toBe("neutral");
  });
});
