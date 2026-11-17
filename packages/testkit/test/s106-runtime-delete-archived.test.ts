// SPDX-License-Identifier: GPL-3.0-or-later
// 场景 106（m4-spec 2.3、12.5，11.1）：删外部智能体条目。
// - 有 Agent 用这个条目就不能删，已归档的也算（它们能重新打开，重新打开后要找得到条目）：决策函数回 invalid_state，
//   HTTP 的 DELETE /runtimes/:id 回 409，说明写"已归档的也算"、"只能停用，不能删"；条目原样留着，停用照样可以；
// - 归档的 Agent 重新打开后，条目重新启用，给它发消息照样用这个条目开新会话（附接续说明）；
// - 内置的条目不能删（forbidden），没人用也一样；设置里的默认条目不能删；
// - 对照：没有 Agent 用过的本地条目可以删，删了 GET 回 404，读模型里也没了。
import { afterEach, expect, test } from "vitest";
import type { FakeTurn } from "../src/index.ts";
import {
  CLAUDE_RUNTIME_ID,
  CODEX_RUNTIME_ID,
  DEEPSEEK_HARNESS_RUNTIME_ID,
  addLocalAcp,
  answerSpawn,
  createM4Scenario,
  dotSpawn,
  pairedFetch,
  waitUntil,
  type M4Scenario,
} from "./m4-rules-helpers.ts";

let m: M4Scenario | null = null;
afterEach(async () => {
  await m?.sc.close();
  m = null;
});

const IN_USE = "还有 1 个 Agent 用「my-agent」（已归档的也算，它们能重新打开）：只能停用，不能删";

test("场景 106：已归档的 Agent 还在用的条目不能删，只能停用；重新打开后照样能用；内置、默认的不能删；没人用的能删", async () => {
  const prompts: { agentId: string; text: string }[] = [];
  m = await createM4Scenario({
    http: true,
    acp: {
      agent: (ctx) => ({
        prompt: async (t: FakeTurn) => {
          const agentId = ctx.spec.agentId!;
          prompts.push({ agentId, text: t.text });
          await t.chunk("做完了。", `m-${prompts.length}`);
          await m!.acp.submitReport(agentId, { summary: "本地智能体做完了" });
          return "end_turn";
        },
      }),
    },
  });
  const { sc, acp } = m;
  const http = await pairedFetch(sc);
  const rt = await addLocalAcp(m, "my-agent");
  expect(rt.status.state).toBe("ready");
  // 本地命令的条目没填档位设置，只支持完全访问：Dot 的权限上限要够高。
  await sc.run("user", { type: "dot.update", payload: { dotId: sc.dotId, permissionCeiling: "full_access" } });

  // ---- 派一个 Agent 用这个条目，做完 ----
  const r = await dotSpawn(sc, { title: "本地智能体干活", agent: "my-agent", preset: "full_access" });
  expect(r).toMatchObject({ agent: "my-agent", queuedReason: "spawn_approval" });
  await answerSpawn(sc, r.approvalRequestId!, "approve");
  const agentId = r.agentId!;
  await waitUntil(m, "Agent 做完", () => sc.get("agents", agentId).status === "completed");
  expect(sc.get("agents", agentId).runtimeId).toBe(rt.id);

  // 还没归档：不能删。
  const busy = await sc.try("user", { type: "runtime.delete", payload: { runtimeId: rt.id } });
  expect(busy).toMatchObject({ status: "rejected", code: "invalid_state" });

  // ---- 归档以后：照样不能删（已归档的也算） ----
  await sc.run("user", { type: "agent.archive", payload: { agentId } });
  await waitUntil(m, "Agent 归档", () => sc.get("agents", agentId).status === "archived");
  const refused = await sc.try("user", { type: "runtime.delete", payload: { runtimeId: rt.id } });
  expect(refused).toMatchObject({ status: "rejected", code: "invalid_state", message: IN_USE });
  // 网页上点删除：DELETE /runtimes/:id 回 409，带同一句说明。
  const res = await http("DELETE", `/runtimes/${encodeURIComponent(rt.id)}`);
  expect(res.status).toBe(409);
  expect(((await res.json()) as { error: { code: string; message: string } }).error).toEqual({ code: "invalid_state", message: IN_USE });
  // 条目原样留着，没有发 runtime.deleted。
  expect(sc.get("agentRuntimes", rt.id)).toMatchObject({ name: "my-agent", enabled: true });
  expect(sc.events("runtime.deleted")).toHaveLength(0);
  expect((await http("GET", `/runtimes/${encodeURIComponent(rt.id)}`)).status).toBe(200);

  // 只能停用：停用可以，停用了照样不能删。
  await sc.run("user", { type: "runtime.update", payload: { runtimeId: rt.id, enabled: false } });
  expect(sc.get("agentRuntimes", rt.id).enabled).toBe(false);
  expect(await sc.try("user", { type: "runtime.delete", payload: { runtimeId: rt.id } })).toMatchObject({ status: "rejected", message: IN_USE });

  // ---- 重新打开归档的 Agent：条目还在，重新启用后给它发消息，照样用这个条目（开新会话，附接续说明） ----
  await sc.run("user", { type: "agent.reopen", payload: { agentId } });
  expect(sc.get("agents", agentId)).toMatchObject({ status: "idle", runtimeId: rt.id, nativeThreadId: null });
  await sc.run("user", { type: "runtime.update", payload: { runtimeId: rt.id, enabled: true } });
  await sc.run("user", { type: "agent.message.send", payload: { agentId, text: "再检查一遍", mode: "queue", from: "user" } });
  await waitUntil(m, "重新打开的 Agent 做完", () => sc.get("agents", agentId).status === "completed" && prompts.length === 2);
  expect(acp.processes.filter((p) => p.spec.agentId === agentId)).toHaveLength(2);
  expect(prompts[1]!.text).toContain("【平台的接续说明】");
  expect(prompts[1]!.text).toContain("再检查一遍");

  // ---- 内置的不能删（没人用也一样），设置里的默认条目也不能删 ----
  for (const id of [DEEPSEEK_HARNESS_RUNTIME_ID, CLAUDE_RUNTIME_ID, CODEX_RUNTIME_ID]) {
    expect(await sc.try("user", { type: "runtime.delete", payload: { runtimeId: id } }), id).toMatchObject({
      status: "rejected",
      code: "forbidden",
      message: "内置的外部智能体不能删，只能停用",
    });
  }
  const dflt = await addLocalAcp(m, "default-agent");
  await sc.run("user", { type: "settings.update", payload: { patch: { agents: { defaultRuntime: dflt.id } } } } as never);
  expect(await sc.try("user", { type: "runtime.delete", payload: { runtimeId: dflt.id } })).toMatchObject({
    status: "rejected",
    code: "invalid_state",
    message: "「default-agent」是设置里的默认外部智能体：先在设置里换一个",
  });
  await sc.run("user", { type: "settings.update", payload: { patch: { agents: { defaultRuntime: CODEX_RUNTIME_ID } } } } as never);

  // ---- 对照：没有 Agent 用过的条目能删（走 HTTP） ----
  const del = await http("DELETE", `/runtimes/${encodeURIComponent(dflt.id)}`);
  expect(del.status).toBe(200);
  await sc.settle();
  expect(sc.app.store.get("agentRuntimes", dflt.id)).toBeNull();
  expect(sc.events("runtime.deleted").map((e) => (e.payload as { id: string }).id)).toEqual([dflt.id]);
  expect((await http("GET", `/runtimes/${encodeURIComponent(dflt.id)}`)).status).toBe(404);
  // my-agent 还在，归档过的那个 Agent 还指着它。
  expect(sc.get("agentRuntimes", rt.id).name).toBe("my-agent");
  expect(sc.find("agents", { runtimeId: rt.id }).map((a) => a.id)).toEqual([agentId]);
});
