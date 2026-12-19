// SPDX-License-Identifier: GPL-3.0-or-later
import { expect, test } from "vitest";
import { DryBrain } from "../e2e/m5-acceptance/codex-dot-dry.ts";

const brief = "看 README.md 的第一行，原样写进汇报。";
const exec = { type: "custom", name: "exec", description: "deferred tools" };

async function reply(tools: unknown[], text = brief, after: unknown[] = []) {
  const brain = await DryBrain.start({
    tag: "dry", passphrase: "", steer1: "", steer2: "", woTitle: "", wo2Title: "",
    steerMemoTitle: "", restartMemoTitle: "", readmeLine: "# m5 验收仓库 dry",
  }, { chiefId: null, specialistId: null, workspaceId: null });
  try {
    const body = { tools, input: [{ type: "message", role: "user", content: text }, ...after] };
    const result = await brain.fake.script({
      n: 1, method: "POST", path: "/v1/responses", headers: {}, body, bytes: 100, at: 0,
    }, brain.fake);
    if (result.kind !== "ok") throw new Error(result.kind);
    return result.items[0];
  } finally {
    await brain.fake.stop();
  }
}

test("M5 干跑在代码模式下向延迟加载的汇报服务提交一次汇报", async () => {
  const call = await reply([{ type: "namespace", name: "functions", tools: [exec] }]);
  expect(call).toMatchObject({
    type: "function_call", namespace: "mcp__opendots_agent", name: "submit_report",
  });
  if (call?.type !== "function_call") throw new Error("没有汇报");
  expect(JSON.parse(call.arguments)).toMatchObject({ status: "done", summary: expect.stringContaining("# m5 验收仓库 dry") });
  expect(await reply([exec], brief, [call, { type: "function_call_output", output: "ok" }]))
    .toEqual({ type: "message", text: "汇报已交。" });
});

test("M5 干跑优先使用列出的工具，摘要请求不提交汇报", async () => {
  const listed = { type: "namespace", name: "mcp__opendots", tools: [{ type: "function", name: "submit_report" }] };
  expect(await reply([exec, listed])).toMatchObject({ type: "function_call", namespace: "mcp__opendots" });
  expect(await reply([{ ...exec, description: "### `mcp__opendots__submit_report`" }])).toMatchObject({
    type: "raw", item: { name: "exec", input: expect.stringContaining("tools.mcp__opendots__submit_report") },
  });
  expect(await reply([exec], "生成摘要")).toMatchObject({ type: "message", text: expect.stringContaining("## 摘要") });
  expect(await reply([])).toMatchObject({ type: "message", text: expect.stringContaining("## 摘要") });
});
