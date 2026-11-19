// SPDX-License-Identifier: GPL-3.0-or-later
// 场景 100（m4-spec 8.1、12.5，第 15 节第 13 条）：工具集第 3 版的老会话照旧能派活；新会话是第 4 版。
// - 设置里的默认条目换成了 DeepSeek Harness，但第 3 版会话的 agent_spawn 没有 agent 参数，一律派 rt:codex，
//   不跟设置走（8.1）；preset 照旧是三个老预设，档位不换算，结果里没有 level、note、agent，Codex 的只读、工作区可写照旧不用批准；
// - 第 3 版的请求里，agent_spawn 用的还是开会话时存下的 JSON Schema：没有 agent 参数，preset 里没有 ask；
//   capabilities 只写 Codex；硬要选别的条目、要"每步审批"的，pi 按存下的 Schema 先拒，决策函数自己也拒（绕过校验的命令照样不过），不起 Agent；
// - 你新开会话：新会话是第 4 版，agent_spawn 带 agent 参数和 ask，不写 agent 就用设置里的默认条目（这里是 dsh，要批准）。
import { TOOLSET_VERSION, dotToolJsonSchemasV1 } from "@opendots/contracts";
import { afterEach, expect, test } from "vitest";
import { requestTools } from "../src/compaction-f2b.ts";
import type { FakeAgentSession, FakeTurn, Scenario } from "../src/index.ts";
import { CODEX_RUNTIME_ID, DEEPSEEK_HARNESS_RUNTIME_ID, answerSpawn, createM4Scenario, dotSpawn, enableDsh, rootWs, waitUntil, type M4Scenario } from "./m4-rules-helpers.ts";

let m: M4Scenario | null = null;
afterEach(async () => {
  await m?.sc.close();
  m = null;
});

async function codexFinish(sess: FakeAgentSession): Promise<void> {
  sess.message("做完了。");
  await sess.submitReport({ status: "done", summary: "Codex 做完了" });
  sess.endTurn("completed");
}

interface JsonTool {
  name: string;
  description: string;
  parameters: { properties?: Record<string, { enum?: string[] }> };
}

function currentSession(sc: Scenario) {
  return sc.get("dotSessions", sc.get("dots", sc.dotId).currentSessionId!);
}

/** 最近一次发给模型的请求里 agent_spawn 的 JSON Schema。 */
function spawnSchemaInLastRequest(sc: Scenario): JsonTool {
  const req = sc.model.for(sc.dotId).payloadsOf("batch").at(-1)!;
  const t = (requestTools(req.context) as JsonTool[]).find((x) => x.name === "agent_spawn");
  expect(t).toBeDefined();
  return t!;
}

/**
 * 把 Dot 换成工具集第 3 版的会话（照 s85 的写法）：工具照现在的会话，只把 agent_spawn 换回里程碑 3 存下的那份
 * （参数是里程碑 1 的，说明多一句任务单的限制），系统提示词不变。
 */
async function makeV3Session(sc: Scenario): Promise<string> {
  const cur = currentSession(sc);
  // 当前版本（里程碑 5 起是第 5 版，m5-spec 13.3）
  expect(cur.toolsetVersion).toBe(TOOLSET_VERSION);
  const v1 = dotToolJsonSchemasV1().find((t) => t.name === "agent_spawn")!;
  const m3Spawn = { ...v1, description: `${v1.description}总 Dot 下发、你还没接受的任务单，不能为它派 Agent。` };
  const tools = cur.tools.map((t) => (t.name === "agent_spawn" ? m3Spawn : t));
  await sc.run("runtime", {
    type: "dot.session.rotated",
    payload: { dotId: sc.dotId, oldSessionId: cur.id, newSession: { nonce: cur.nonce, systemPrompt: cur.systemPrompt, tools, board: cur.board, toolsetVersion: 3 } },
  } as never);
  await sc.settle();
  const next = currentSession(sc);
  expect(next.toolsetVersion).toBe(3);
  return next.id;
}

test("场景 100：第 3 版的老会话不跟默认条目走，一律派 Codex、preset 照旧；新开的会话是第 4 版，不写 agent 用默认条目", async () => {
  m = await createM4Scenario({
    script: codexFinish,
    acp: {
      agent: (ctx) => ({
        prompt: async (t: FakeTurn) => {
          await t.chunk("dsh 做完了。", "m-1");
          await m!.acp.submitReport(ctx.spec.agentId!, { summary: "dsh 做完了" });
          return "end_turn";
        },
      }),
    },
  });
  const { sc, acp } = m;
  await enableDsh(m);
  // 设置里的默认条目换成 DeepSeek Harness。
  await sc.run("user", { type: "settings.update", payload: { patch: { agents: { defaultRuntime: DEEPSEEK_HARNESS_RUNTIME_ID } } } } as never);
  expect(sc.app.store.settings().agents.defaultRuntime).toBe(DEEPSEEK_HARNESS_RUNTIME_ID);

  const v3 = await makeV3Session(sc);

  // ---- 第 3 版：不写 agent，派的是 Codex，preset 照旧 ----
  const ww = await dotSpawn(sc, { title: "老会话派活", preset: "workspace_write" });
  expect(currentSession(sc).id).toBe(v3);
  expect(ww.agentId).toBeDefined();
  // 结果和以前一样：没有降档说明，也没有 agent 字段；Codex 的工作区可写不用批准。
  expect(ww).not.toHaveProperty("level");
  expect(ww).not.toHaveProperty("note");
  expect(ww).not.toHaveProperty("agent");
  expect(ww).toMatchObject({ approvalRequestId: null, queuedReason: null });
  expect(sc.get("agents", ww.agentId!)).toMatchObject({ runtimeId: CODEX_RUNTIME_ID, driver: "codex", preset: "workspace_write", levelRequested: null });
  await waitUntil(m, "老会话派的 Agent 跑完", () => sc.get("agents", ww.agentId!).status === "completed");
  expect(sc.codex.session(ww.agentId!)!.input.preset).toBe("workspace_write");

  // 这次请求里 agent_spawn 用的是开会话时存下的第 3 版 JSON Schema：没有 agent，preset 只有三个老预设。
  const oldSchema = spawnSchemaInLastRequest(sc);
  expect(oldSchema.parameters.properties).not.toHaveProperty("agent");
  expect(oldSchema.parameters.properties?.preset?.enum).toEqual(["read_only", "workspace_write", "full_access"]);
  expect(oldSchema.description).not.toContain("agent 参数");

  // 只读的也照旧：Codex、不用批准。
  const ro = await dotSpawn(sc, { title: "老会话只读", preset: "read_only" });
  expect(sc.get("agents", ro.agentId!)).toMatchObject({ runtimeId: CODEX_RUNTIME_ID, preset: "read_only" });
  expect(ro.approvalRequestId).toBeNull();
  await waitUntil(m, "老会话只读的 Agent 跑完", () => sc.get("agents", ro.agentId!).status === "completed");

  // capabilities 只写 Codex（第 3 版的 agent_spawn 只能派 Codex），不列 dsh。
  const oldCaps = await sc.dotTool<{ text: string }>("capabilities", {});
  expect(oldCaps.text).toContain("外部智能体：codex");
  expect(oldCaps.text).not.toContain("deepseek-harness");

  // 硬要选别的条目、要"每步审批"：按存下的第 3 版 JSON Schema 校验就不过（没有 agent 参数、preset 没有 ask），不起 Agent。
  const before = sc.find("agents", {}).length;
  const picked = await dotSpawn(sc, { title: "老会话选 dsh", agent: "deepseek-harness" });
  expect(picked.agentId).toBeUndefined();
  expect(picked.text).toContain("agent: unknown field");
  const asked = await dotSpawn(sc, { title: "老会话每步审批", preset: "ask" });
  expect(asked.agentId).toBeUndefined();
  expect(asked.text).toContain('preset: expected one of ["read_only","workspace_write","full_access"]');
  // 决策函数自己也守着这道闸（模型以外的路径把参数塞进来也一样）：第 3 版会话的派活选别的条目、要每步审批都拒绝。
  const base = { dotId: sc.dotId, workOrderId: null, workspaceId: rootWs(sc), title: "绕过校验", brief: "绕过校验", network: false, model: null, reasoningEffort: null, changeScope: null, allowSharedWrite: false, dedupeKey: null };
  const byName = await sc.try("dot", { type: "agent.spawn", payload: { ...base, preset: "workspace_write", runtimeName: "deepseek-harness" } } as never);
  expect(byName).toMatchObject({ status: "rejected", code: "invalid_state" });
  expect((byName as { message: string }).message).toContain("这个会话的工具集是旧版，只能派 Codex");
  const byId = await sc.try("dot", { type: "agent.spawn", payload: { ...base, preset: "workspace_write", runtimeId: DEEPSEEK_HARNESS_RUNTIME_ID } } as never);
  expect(byId).toMatchObject({ status: "rejected", code: "invalid_state" });
  const askCmd = await sc.try("dot", { type: "agent.spawn", payload: { ...base, preset: "ask" } } as never);
  expect(askCmd).toMatchObject({ status: "rejected", code: "bad_request" });
  expect((askCmd as { message: string }).message).toContain('没有"每步审批"');
  // 写明 codex 的照样能派（第 3 版只能派 Codex，写了也一样）。
  const named = (await sc.run("dot", { type: "agent.spawn", payload: { ...base, title: "写明 codex", preset: "read_only", runtimeName: "codex" } } as never)) as { agentId: string };
  expect(sc.get("agents", named.agentId)).toMatchObject({ runtimeId: CODEX_RUNTIME_ID, preset: "read_only" });
  await waitUntil(m, "写明 codex 的 Agent 跑完", () => sc.get("agents", named.agentId).status === "completed");
  expect(sc.find("agents", {})).toHaveLength(before + 1);
  expect(acp.processes).toHaveLength(0);
  expect(sc.find("requests", { kind: "spawn_approval" })).toHaveLength(0);
  // 老会话派出的全是 Codex。
  expect(sc.find("agents", {}).every((a) => a.runtimeId === CODEX_RUNTIME_ID)).toBe(true);

  // ---- 你新开会话：第 4 版 ----
  await sc.run("user", { type: "dot.session.start_new", payload: { dotId: sc.dotId } });
  await sc.settle();
  const v4 = currentSession(sc);
  expect(v4.id).not.toBe(v3);
  expect(v4.toolsetVersion).toBe(TOOLSET_VERSION);
  expect(sc.get("dotSessions", v3).status).toBe("ended");

  // 不写 agent：用设置里的默认条目 dsh，要你批准。
  const fresh = await dotSpawn(sc, { title: "新会话派活", preset: "workspace_write" });
  expect(fresh).toMatchObject({ agent: "deepseek-harness", status: "queued", queuedReason: "spawn_approval" });
  expect(sc.get("agents", fresh.agentId!)).toMatchObject({ runtimeId: DEEPSEEK_HARNESS_RUNTIME_ID, driver: "acp" });
  // 新会话的请求里，agent_spawn 是第 4 版的：有 agent 参数，preset 有 ask。
  const newSchema = spawnSchemaInLastRequest(sc);
  expect(newSchema.parameters.properties).toHaveProperty("agent");
  expect(newSchema.parameters.properties?.preset?.enum).toContain("ask");
  // capabilities 列出 dsh。
  const newCaps = await sc.dotTool<{ text: string }>("capabilities", {});
  expect(newCaps.text).toContain("deepseek-harness");

  await answerSpawn(sc, fresh.approvalRequestId!, "approve");
  await waitUntil(m, "新会话派的 dsh Agent 跑完", () => sc.get("agents", fresh.agentId!).status === "completed");
  expect(acp.processes.map((p) => p.spec.agentId)).toEqual([fresh.agentId]);
  // 新会话写明 agent 选 Codex 的照样能派 Codex。
  const codex = await dotSpawn(sc, { title: "新会话选 Codex", agent: "codex", preset: "read_only" });
  expect(sc.get("agents", codex.agentId!)).toMatchObject({ runtimeId: CODEX_RUNTIME_ID });
  await waitUntil(m, "新会话的 Codex Agent 跑完", () => sc.get("agents", codex.agentId!).status === "completed");
});
