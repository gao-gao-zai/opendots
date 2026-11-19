// SPDX-License-Identifier: GPL-3.0-or-later
// 场景 132（m5-spec 12.4、5.6、5.7）：外部程序派 Agent，照 Dot 派活的批准规则（m4-spec 3.5）。
// - Codex 的只读（联网关着）不用批，直接开跑；Agent 记下是哪个令牌建的；
// - DeepSeek Harness 进你的收件箱（卡片写明是哪个外部程序建的），令牌自己批不了；你在网页上批了才起进程。
import { afterEach, expect, test } from "vitest";
import type { FakeAgentSession, FakeTurn } from "../src/index.ts";
import { CODEX_RUNTIME_ID, DEEPSEEK_HARNESS_RUNTIME_ID, createM4Scenario, enableDsh, processesOf, rootWs, waitUntil, type M4Scenario } from "./m4-rules-helpers.ts";
import { activeToken, bearer, browser, tool } from "./m5-d-token-helpers.ts";

let m: M4Scenario | null = null;
afterEach(async () => {
  await m?.sc.close();
  m = null;
});

async function codexFinish(sess: FakeAgentSession): Promise<void> {
  sess.message("看完了。");
  await sess.submitReport({ status: "done", summary: "Codex 看完了" });
  sess.endTurn("completed");
}

test("场景 132：外部程序派 Agent：Codex 只读不用批直接跑；dsh 进收件箱，令牌批不了，你在网页上批了才起", async () => {
  m = await createM4Scenario({
    http: true,
    script: codexFinish,
    acp: {
      agent: (ctx) => ({
        prompt: async (t: FakeTurn) => {
          await t.chunk("dsh 改完了。", "m-1");
          await m!.acp.submitReport(ctx.spec.agentId!, { summary: "dsh 改完了" });
          return "end_turn";
        },
      }),
    },
  });
  const { sc } = m;
  await enableDsh(m);
  const web = await browser(sc);
  const op = await activeToken(web, sc, "operate", "终端Claude");
  const ws = rootWs(sc);

  // ---- Codex 只读（REST）：不用批，直接开跑 ----
  const codex = await bearer(sc, op.token, "POST", "/agents", {
    commandId: "a-1",
    workspaceId: ws,
    title: "读一遍代码",
    brief: "读一遍代码，用 submit_report 汇报。",
    runtimeId: CODEX_RUNTIME_ID,
    preset: "read_only",
    network: false,
  });
  expect(codex.status).toBe(200);
  const codexId = codex.json.result.agentId as string;
  expect(codex.json.result).toMatchObject({ queuedReason: null, approvalRequestId: null });
  expect(sc.get("agents", codexId)).toMatchObject({ createdBy: "user", createdViaTokenId: op.tokenId, spawnApprovalRequestId: null });
  await waitUntil(m, "Codex 的 Agent 跑完", () => sc.find("agentTurns", { agentId: codexId }).some((t) => t.status === "completed"));
  expect(sc.find("requests", { kind: "spawn_approval" })).toHaveLength(0);

  // ---- dsh（MCP）：进收件箱等你批 ----
  const queued = await tool(sc, op.token, "opendots_agent_create", {
    workspaceId: ws,
    title: "改配置",
    brief: "改配置，用 submit_report 汇报。",
    runtimeId: DEEPSEEK_HARNESS_RUNTIME_ID,
    level: "workspace_write",
    clientRequestId: "dsh-1",
  });
  expect(queued.isError).toBe(false);
  expect(queued.text).toContain("已排队，等你在网页上批准");
  const dshAgent = sc.find("agents", { createdViaTokenId: op.tokenId }).find((a) => a.id !== codexId)!;
  expect(dshAgent).toMatchObject({ status: "queued", queuedReason: "spawn_approval", runtimeId: DEEPSEEK_HARNESS_RUNTIME_ID });
  const req = sc.get("requests", dshAgent.spawnApprovalRequestId!);
  expect(req).toMatchObject({ kind: "spawn_approval", status: "pending", responseCapability: "platform", agentId: dshAgent.id });
  expect(req.title).toContain("批准派出 Agent：改配置");
  expect(req.title).toContain("外部程序「终端Claude」新建");
  await sc.settle();
  expect(processesOf(sc, dshAgent.id)).toHaveLength(0);
  // 同一个 clientRequestId 再来：原来的结果，不多建
  const again = await tool(sc, op.token, "opendots_agent_create", {
    workspaceId: ws,
    title: "改配置",
    brief: "改配置，用 submit_report 汇报。",
    runtimeId: DEEPSEEK_HARNESS_RUNTIME_ID,
    level: "workspace_write",
    clientRequestId: "dsh-1",
  });
  expect(again.text).toContain("已经提交过了");
  expect(sc.find("agents", { createdViaTokenId: op.tokenId })).toHaveLength(2);

  // 令牌批不了（REST 和 MCP 都一样）
  const self = await bearer(sc, op.token, "POST", `/requests/${req.id}/respond`, { commandId: "ap-1", optionId: "approve", text: null });
  expect(self.status).toBe(403);
  expect(self.json.error.message).toBe("审批只能你在网页上处理");
  const viaMcp = await tool(sc, op.token, "opendots_answer", { requestId: req.id, optionId: "approve" });
  expect(viaMcp.isError).toBe(true);
  expect(sc.get("requests", req.id).status).toBe("pending");
  expect(sc.get("agents", dshAgent.id).status).toBe("queued");

  // 你在网页上批了才起
  expect((await web.command("POST", `/requests/${req.id}/respond`, { optionId: "approve", text: null })).status).toBe(200);
  await waitUntil(m, "dsh 的 Agent 跑完", () => sc.find("agentTurns", { agentId: dshAgent.id }).some((t) => t.status === "completed"));
  expect(processesOf(sc, dshAgent.id).length).toBeGreaterThan(0);
});
