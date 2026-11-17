// SPDX-License-Identifier: GPL-3.0-or-later
// 场景 97（m4-spec 3.2、3.5、12.5，第 15 节第 6 条）：派活什么时候要你批准，按实际效果算。
// - 派 DeepSeek Harness 的 Agent（任何档位）、派只读的 Claude Agent，都先进你的收件箱：卡片写出条目、档位、
//   实际的约束强度和要批准的理由（dsh 关不住网、挡不住读文件；Claude 命令联网挡不住、拒绝读取只拦得住一部分）；
// - 你拒绝后 Agent 停下，从头到尾没有起过任何进程（没有 dsh 进程、没有 Claude runner）；
// - Codex 的只读、工作区可写（联网开关关着）不用批准，直接开跑；
// - 对照：你批准了的 dsh、Claude Agent 才起进程、开会话。
import { afterEach, expect, test } from "vitest";
import type { FakeAgentSession, FakeTurn } from "../src/index.ts";
import {
  CLAUDE_RUNTIME_ID,
  CODEX_RUNTIME_ID,
  DEEPSEEK_HARNESS_RUNTIME_ID,
  answerSpawn,
  createM4Scenario,
  dotSpawn,
  enableClaude,
  enableDsh,
  processesOf,
  waitUntil,
  type M4Scenario,
} from "./m4-rules-helpers.ts";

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

test("场景 97：dsh、只读的 Claude 派活都要批准，卡片写明原因；拒绝后没有进程起来；Codex 的只读、工作区可写不用批准", async () => {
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
    claude: {
      script: async (s) => {
        s.message("Claude 看完了。");
        await s.submitReport({ summary: "Claude 看完了" });
        s.endTurn("completed");
      },
    },
  });
  const { sc, acp, claude } = m;
  await enableDsh(m);
  await enableClaude(m);

  // ---- dsh：工作区可写也要批准 ----
  const dsh = await dotSpawn(sc, { title: "改配置", agent: "deepseek-harness", preset: "workspace_write" });
  expect(dsh).toMatchObject({ status: "queued", queuedReason: "spawn_approval", agent: "deepseek-harness" });
  const dshReq = sc.get("requests", dsh.approvalRequestId!);
  expect(dshReq).toMatchObject({ kind: "spawn_approval", status: "pending", responseCapability: "platform", agentId: dsh.agentId });
  // 卡片：条目、档位、实际的约束强度、为什么要批准。
  expect(dshReq.title).toContain("批准派出 Agent：改配置");
  expect(dshReq.title).toContain("deepseek-harness 关不住网，也挡不住读文件");
  expect(dshReq.title).toContain('档位"工作区可写"、联网');
  expect(dshReq.title).toContain("写的范围有系统沙箱，能联网，挡不住读文件");
  expect(dshReq.data).toMatchObject({
    runtimeId: DEEPSEEK_HARNESS_RUNTIME_ID,
    runtimeName: "deepseek-harness",
    runtimeKind: "acp",
    preset: "workspace_write",
    network: false,
    effectiveNetwork: true,
    enforcement: { writes: "os", network: "open", denyRead: "no" },
    reason: "deepseek-harness 关不住网，也挡不住读文件",
  });
  // 联网开关没开，但 dsh 关不住网：Agent 上的 effectiveNetwork 是 true（第 15 节第 5 条）。
  expect(sc.get("agents", dsh.agentId!)).toMatchObject({ runtimeId: DEEPSEEK_HARNESS_RUNTIME_ID, network: false, effectiveNetwork: true, status: "queued" });

  // ---- Claude：只读也要批准 ----
  const cl = await dotSpawn(sc, { title: "读代码", agent: "claude", preset: "read_only" });
  expect(cl).toMatchObject({ status: "queued", queuedReason: "spawn_approval", agent: "claude" });
  const clReq = sc.get("requests", cl.approvalRequestId!);
  expect(clReq.kind).toBe("spawn_approval");
  expect(clReq.title).toContain("claude 命令联网挡不住，也拒绝读取只拦得住一部分");
  expect(clReq.title).toContain('档位"只读"');
  expect(clReq.title).toContain("写的范围靠 Claude 自己的权限规则，没有系统隔离");
  expect(clReq.data).toMatchObject({
    runtimeId: CLAUDE_RUNTIME_ID,
    runtimeKind: "claude",
    preset: "read_only",
    effectiveNetwork: true,
    enforcement: { writes: "rules", network: "web_tools_only", denyRead: "partial" },
    reason: "claude 命令联网挡不住，也拒绝读取只拦得住一部分",
  });

  // 等批准期间什么进程都没起。
  await sc.settle();
  expect(acp.processes).toHaveLength(0);
  expect(claude.spawns).toHaveLength(0);

  // ---- 你拒绝：两个都停下，没有起过进程 ----
  await answerSpawn(sc, dshReq.id, "reject", "先别派 dsh");
  await answerSpawn(sc, clReq.id, "reject", "先别派 Claude");
  await waitUntil(m, "两个都停下", () => [dsh.agentId!, cl.agentId!].every((id) => sc.get("agents", id).status === "stopped"));
  for (const id of [dsh.agentId!, cl.agentId!]) {
    const a = sc.get("agents", id);
    expect(a.stopReason).toContain("派活未获批准");
    expect(a.generation).toBe(0);
    expect(sc.find("agentTurns", { agentId: id })).toHaveLength(0);
    expect(processesOf(sc, id)).toHaveLength(0);
  }
  expect(acp.processes).toHaveLength(0);
  expect(claude.spawns).toHaveLength(0);
  expect(claude.sessions).toHaveLength(0);
  const replies = sc.deliveries({ kind: "user_reply" });
  expect(replies.find((x) => x.attrs.request === dshReq.id)?.text).toContain("你没有批准派出 Agent「改配置」");
  expect(replies.find((x) => x.attrs.request === clReq.id)?.text).toContain("先别派 Claude");

  // ---- Codex 的只读、工作区可写，联网开关关着：不用批准，直接开跑 ----
  for (const preset of ["read_only", "workspace_write"] as const) {
    const r = await dotSpawn(sc, { title: `Codex ${preset}`, preset });
    expect(r.approvalRequestId, preset).toBeNull();
    expect(r.queuedReason, preset).toBeNull();
    expect(sc.get("agents", r.agentId!)).toMatchObject({ runtimeId: CODEX_RUNTIME_ID, preset, effectiveNetwork: false });
    await waitUntil(m, `Codex ${preset} 跑完`, () => sc.get("agents", r.agentId!).status === "completed");
    expect(sc.codex.session(r.agentId!)!.input.preset).toBe(preset);
  }
  // 卡片只有前面那两张：Codex 的没有。
  expect(sc.find("requests", { kind: "spawn_approval" }).map((r) => r.id).sort()).toEqual([dshReq.id, clReq.id].sort());

  // ---- 对照：你批准了才起进程 ----
  const dsh2 = await dotSpawn(sc, { title: "再改配置", agent: "deepseek-harness", preset: "read_only" });
  expect(sc.get("requests", dsh2.approvalRequestId!).title).toContain("deepseek-harness 关不住网，也挡不住读文件");
  await answerSpawn(sc, dsh2.approvalRequestId!, "approve");
  await waitUntil(m, "批准的 dsh Agent 跑完", () => sc.get("agents", dsh2.agentId!).status === "completed");
  expect(acp.processes.map((p) => p.spec.agentId)).toEqual([dsh2.agentId]);
  // 只读档位的 dsh：DSH_PERMISSION_MODE=read-only（m4-spec 3.2）。
  expect(acp.processes[0]!.spec.env.DSH_PERMISSION_MODE).toBe("read-only");

  const cl2 = await dotSpawn(sc, { title: "再读代码", agent: "claude", preset: "read_only" });
  await answerSpawn(sc, cl2.approvalRequestId!, "approve");
  await waitUntil(m, "批准的 Claude Agent 跑完", () => sc.get("agents", cl2.agentId!).status === "completed");
  expect(claude.sessions.map((s) => s.agentId)).toEqual([cl2.agentId]);
  expect(claude.sessions[0]!.params).toMatchObject({ preset: "read_only", network: false });
  // 被拒的那两个，一直没有起过进程。
  expect(processesOf(sc, dsh.agentId!)).toHaveLength(0);
  expect(processesOf(sc, cl.agentId!)).toHaveLength(0);
  expect(acp.errors).toEqual([]);
  expect(claude.errors).toEqual([]);
});
