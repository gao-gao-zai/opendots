// SPDX-License-Identifier: MIT
import { describe, expect, it } from "vitest";
import { decideToolUse, USER_DENY_MESSAGE, USER_STOP_MESSAGE } from "../src/permissions.ts";
import { replay } from "./replay.ts";

describe("审批拒绝理由", () => {
  it("平台理由通过真实 RunnerSession 的 canUseTool 回调进入假 SDK，拒绝并停止仍带 interrupt", async () => {
    const reason = "独立审核拒绝：删除目录超出用户目标";
    const result = await replay("deny", {
      preset: "ask",
      respond: (request) => ({ kind: "decision", optionId: request.title.startsWith("Bash") ? "deny" : "deny_stop", reason: `  ${reason}  ` }),
    });
    expect(result.permissionResults.map((entry) => entry.result)).toEqual([
      { behavior: "deny", message: reason },
      { behavior: "deny", message: reason, interrupt: true },
    ]);
    await result.session.close();
  });

  it.each([undefined, "", "  \n\t"])("缺少或空白理由 %j 仍沿用默认拒绝文案", (reason) => {
    const decision = decideToolUse({
      agentId: "ag-reason", generation: 1, preset: "ask", cwd: "/work", denyRead: [], tmpDir: null, realpath: (path) => path,
    }, "tool-reason", "Bash", { command: "delete outside scope" }, { signal: new AbortController().signal });
    if (decision.action !== "ask") throw new Error("expected approval request");
    expect(decision.answer({ kind: "decision", optionId: "deny", reason })).toEqual({ behavior: "deny", message: USER_DENY_MESSAGE });
    expect(decision.answer({ kind: "decision", optionId: "deny_stop", reason })).toEqual({ behavior: "deny", message: USER_STOP_MESSAGE, interrupt: true });
  });
});
