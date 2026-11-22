// SPDX-License-Identifier: GPL-3.0-or-later
// 场景 95（m4-spec 2.2、2.5、12.5，第 15 节第 10 条）：停用外部智能体条目。
// - 停用后 Dot 派不了这个条目的新 Agent（决策函数直接拒绝，说明"已停用"），capabilities 里也不再列它；
// - 停用前已经派出的 Agent 不受影响：正在跑的这一轮照常跑完、交回汇报；给它发消息照常开新一轮；
// - 它的进程意外退出后，再给它发消息，照样按记下的会话编号恢复会话（session/resume），不开新会话、不附接续说明；
// - 条目从头到尾都是停用的，驱动注册表照样给驱动（停用只挡新派的 Agent）。
// 用的是内置的 DeepSeek Harness（真的 adapter-acp，ACP 消息走 FakeAcp 里的假智能体；进程经真的进程管理器起）。
import { afterEach, expect, test } from "vitest";
import type { FakeTurn } from "../src/index.ts";
import { DEEPSEEK_HARNESS_RUNTIME_ID, answerSpawn, createM4Scenario, dotSpawn, enableDsh, processesOf, waitUntil, type M4Scenario } from "./m4-rules-helpers.ts";

let m: M4Scenario | null = null;
afterEach(async () => {
  await m?.sc.close();
  m = null;
});

/** 测试手动放行的闸门。 */
function gate(): { open: () => void; wait: Promise<void> } {
  let open!: () => void;
  const wait = new Promise<void>((r) => (open = r));
  return { open, wait };
}

test("场景 95：停用条目后 Dot 派不了新的；已经派出的 Agent 跑完这一轮、收消息照常，进程退出后照样恢复会话", async () => {
  const firstTurn = gate();
  /** 每个 Agent 跑过的 prompt（跨进程累计）。 */
  const prompts: { agentId: string; process: number; text: string }[] = [];
  let crashNext = false;
  m = await createM4Scenario({
    acp: {
      agent: (ctx) => ({
        prompt: async (t: FakeTurn) => {
          const agentId = ctx.spec.agentId!;
          prompts.push({ agentId, process: ctx.index, text: t.text });
          const n = prompts.filter((p) => p.agentId === agentId).length;
          if (n === 1) {
            await t.chunk("开始整理。", "m-1");
            // 这一轮停在这里，等测试先停用条目再放行。
            await firstTurn.wait;
          }
          if (crashNext) {
            crashNext = false;
            await t.chunk("改到一半……", `m-${n}`);
            // 进程意外退出（退出码 1）：这一轮回不来了。
            m!.acp.crash(agentId);
            await t.cancelled;
            return "cancelled";
          }
          await t.chunk(`第 ${n} 轮做完了。`, `m-${n}-done`);
          await m!.acp.submitReport(agentId, { summary: `第 ${n} 轮做完了` });
          return "end_turn";
        },
      }),
    },
  });
  const { sc, acp } = m;
  const dsh = await enableDsh(m);
  expect(dsh).toMatchObject({ enabled: true, status: { state: "ready", version: "0.2.2-rc.1" } });

  // ---- 停用之前：派出一个 dsh 的 Agent（dsh 派活都要你批准），批准后开跑，停在第一轮里 ----
  const spawned = await dotSpawn(sc, { title: "整理文档", agent: "deepseek-harness" });
  expect(spawned).toMatchObject({ status: "queued", queuedReason: "spawn_approval", agent: "deepseek-harness" });
  const agentId = spawned.agentId!;
  await answerSpawn(sc, spawned.approvalRequestId!, "approve");
  await acp.waitTurn(agentId, 0);
  await waitUntil(m, "Agent 在跑第一轮", () => sc.get("agents", agentId).status === "running");
  const before = sc.get("agents", agentId);
  expect(before).toMatchObject({ runtimeId: DEEPSEEK_HARNESS_RUNTIME_ID, driver: "acp", generation: 1, sessionLoaded: true });
  const threadId = before.nativeThreadId!;
  expect(threadId).toBeTruthy();
  expect(acp.processes).toHaveLength(1);

  // ---- 你停用这个条目 ----
  await sc.run("user", { type: "runtime.update", payload: { runtimeId: DEEPSEEK_HARNESS_RUNTIME_ID, enabled: false } });
  await sc.settle();
  expect(sc.get("agentRuntimes", DEEPSEEK_HARNESS_RUNTIME_ID).enabled).toBe(false);

  // Dot 派不了新的：决策函数直接拒绝，说明已停用；没有多出 Agent，也没有多起进程。
  const agentsBefore = sc.find("agents", {}).length;
  const refused = await dotSpawn(sc, { title: "再派一个", agent: "deepseek-harness" });
  expect(refused.agentId).toBeUndefined();
  expect(refused.text).toContain("已停用");
  expect(sc.find("agents", {}).length).toBe(agentsBefore);
  // 你直接建也一样（选条目、拒绝的规则和 Dot 派的相同）。
  const byUser = await sc.try("user", {
    type: "agent.create",
    payload: { workspaceId: before.workspaceId!, title: "我建的", brief: "x", preset: "read_only", runtimeId: DEEPSEEK_HARNESS_RUNTIME_ID },
  });
  expect(byUser).toMatchObject({ status: "rejected", code: "invalid_state" });
  // capabilities 不再列它，只在末尾数一下。
  const caps = await sc.dotTool<{ text: string }>("capabilities", {});
  expect(caps.text).not.toMatch(/^- deepseek-harness/m);
  expect(caps.text).toMatch(/另有 \d+ 个条目不可用/);

  // ---- 已经派出的 Agent：这一轮照常跑完，交回汇报 ----
  firstTurn.open();
  await waitUntil(m, "第一轮交回汇报", () => sc.get("agents", agentId).status === "completed");
  const report1 = sc.deliveries({ kind: "agent_report", agentId });
  expect(report1).toHaveLength(1);
  expect(report1[0]!.text).toContain("第 1 轮做完了");

  // ---- 给它发消息照常：同一个进程里开新一轮 ----
  const sent = await sc.dotTool<{ status: string; note?: string }>("agent_send", { agentId, text: "顺便把目录也整理一下" });
  expect(sent.status).not.toBe("rejected");
  // ACP 不能中途插话；这里是排队发送，不是插话，结果里不带"已排队"的说明。
  await waitUntil(m, "第二轮交回汇报", () => sc.deliveries({ kind: "agent_report", agentId }).length === 2);
  expect(prompts.filter((p) => p.agentId === agentId).map((p) => p.process)).toEqual([0, 0]);
  expect(prompts.at(-1)!.text).toContain("顺便把目录也整理一下");
  expect(sc.get("agents", agentId)).toMatchObject({ status: "completed", generation: 1 });

  // ---- 进程意外退出：下一轮跑到一半进程没了，Agent 转为 failed ----
  crashNext = true;
  await sc.dotTool("agent_send", { agentId, text: "再补一节安装说明" });
  await waitUntil(m, "进程退出后 Agent 转为 failed", () => sc.get("agents", agentId).status === "failed");
  expect(sc.get("agents", agentId)).toMatchObject({ failReason: "Agent 进程意外退出", sessionLoaded: false });
  expect(processesOf(sc, agentId).map((p) => p.status)).toEqual(["exited"]);
  expect(sc.deliveries({ kind: "agent_error", agentId }).at(-1)!.text).toContain("会话以后可以恢复：给它发消息即可");

  // ---- 条目仍然停用；再发消息：起新一代进程，按原来的会话编号 session/resume，不开新会话 ----
  expect(sc.get("agentRuntimes", DEEPSEEK_HARNESS_RUNTIME_ID).enabled).toBe(false);
  await sc.dotTool("agent_send", { agentId, text: "接着把安装说明补完" });
  await waitUntil(m, "恢复会话后交回汇报", () => sc.get("agents", agentId).status === "completed");
  expect(acp.processes).toHaveLength(2);
  const second = acp.processes[1]!;
  expect(second.agent.resumes.map((r) => r.sessionId)).toEqual([threadId]);
  expect(second.agent.newSessions).toHaveLength(0);
  const last = prompts.at(-1)!;
  expect(last).toMatchObject({ agentId, process: 1 });
  expect(last.text).toContain("接着把安装说明补完");
  // 恢复得了的会话不附接续说明（那是给恢复不了的智能体的，m4-spec 6.2）。
  expect(last.text).not.toContain("平台的接续说明");
  expect(sc.get("agents", agentId)).toMatchObject({ nativeThreadId: threadId, generation: 2, sessionLoaded: true, runtimeId: DEEPSEEK_HARNESS_RUNTIME_ID });
  expect(sc.deliveries({ kind: "agent_report", agentId }).at(-1)!.text).toContain("做完了");

  // 只派出过一个 dsh 的 Agent，进程都是它的。
  expect(sc.find("agents", { runtimeId: DEEPSEEK_HARNESS_RUNTIME_ID })).toHaveLength(1);
  expect(new Set(acp.processes.map((p) => p.spec.agentId))).toEqual(new Set([agentId]));
});
