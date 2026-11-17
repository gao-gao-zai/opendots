// SPDX-License-Identifier: GPL-3.0-or-later
// 场景 91（m4-spec 12.5；4.4、6.1、6.2，D-121）：给 ACP Agent 发消息：不试插话，直接排到这一轮结束，Dot 收到"已排队"。
// ACP v1 同一会话同时只有一个 prompt（能力 steering: none）。决策函数读 Agent 上抄的能力，插话直接改成排队，
// 不发一次注定失败的 agent.steer；这一轮结束后，排着的消息作为新一轮的 prompt 发出。
import { afterEach, expect, test } from "vitest";
import { FakeAcp, allText, type Scenario } from "../src/index.ts";
import { acpScenario, deferred, effectTypes, enableDsh, reach, spawnApproved, worktree } from "./m4-acp-helpers.ts";

let s: Scenario | null = null;
afterEach(async () => {
  await s?.close();
  s = null;
});

test("场景 91：Dot 和你给 ACP Agent 插话：都不试插话、直接排队，Dot 收到\"已排队\"；这一轮结束后作为新一轮发出", async () => {
  // 第一轮一直跑到测试放行；之后每一轮回一句话、交汇报。
  const release = deferred();
  const fake = new FakeAcp({
    agent: (ctx) => ({
      prompt: async (t) => {
        if (t.index === 0) {
          await t.chunk("先跑一下测试", "m0");
          await t.toolCall("tc-test", "bash", { rawInput: { command: "pnpm test" } });
          await release.promise;
          await t.toolUpdate("tc-test", { status: "completed" });
        } else {
          await t.chunk(`收到第 ${t.index + 1} 轮`, `m${t.index}`);
        }
        await fake.submitReport(ctx.spec.agentId!, { status: "done", summary: `第 ${t.index + 1} 轮做完了` });
        return "end_turn";
      },
    }),
  });
  s = await acpScenario(fake);
  const sc = s;
  await enableDsh(sc);
  const wsId = await worktree(sc, "steer");
  const { agentId } = await spawnApproved(sc, {
    title: "跑测试",
    brief: "跑一遍测试，看看哪里失败。完成后用 submit_report 汇报。",
    workspaceId: wsId,
    preset: "workspace_write",
    agent: "deepseek-harness",
  });
  const first = await fake.waitTurn(agentId, 0);
  await reach(sc, "Agent 在跑第一轮", () => sc.get("agents", agentId).status === "running" && sc.find("items", { agentId, type: "command" }).length === 1);
  expect(sc.get("agents", agentId).capabilities.turns.steering).toBe("none");

  // Dot 插话：工具结果写明"已排队"，消息排进待发列表，模式改成 queue。
  const dotSent = await sc.dotTool<{ queued: boolean; note?: string; outboxId: string }>("agent_send", { agentId, text: "顺便看看 lint", mode: "steer" });
  expect(dotSent).toMatchObject({ queued: true, note: "已排队：这个智能体不能中途插话" });
  // Dot 看到的就是这个结果（工具结果进了它的上下文）。
  expect(sc.model.requests.map(allText).join("\n")).toContain("已排队：这个智能体不能中途插话");

  // 你也插话（网页的"插话"）：一样排队。
  const userSent = (await sc.run("user", { type: "agent.message.send", payload: { agentId, text: "别改 package.json", mode: "steer", from: "user" } })) as {
    queued: boolean;
    note?: string;
  };
  expect(userSent).toMatchObject({ queued: true, note: "已排队：这个智能体不能中途插话" });
  await sc.settle();

  const queued = sc.get("agents", agentId);
  expect(queued.status).toBe("running");
  expect(queued.outbox.map((m) => [m.text, m.mode, m.from])).toEqual([
    ["顺便看看 lint", "queue", "dot"],
    ["别改 package.json", "queue", "user"],
  ]);
  // 没有发过插话动作，假 dsh 这一轮里也没收到第二个 prompt、没被取消。
  expect(effectTypes(sc, agentId)).not.toContain("agent.steer");
  expect(fake.agent(agentId)!.prompts).toHaveLength(1);
  expect(fake.agent(agentId)!.cancels).toEqual([]);
  expect(first.signal.aborted).toBe(false);

  // 这一轮结束：收尾（检查点提交、汇报）之后，两条消息合成新一轮发出。
  release.resolve();
  await reach(sc, "第二轮跑完", () => sc.find("agentTurns", { agentId }).length === 2 && sc.get("agents", agentId).status === "completed");
  expect(fake.errors).toEqual([]);

  const turns = sc.find("agentTurns", { agentId }).sort((a, b) => a.ordinal - b.ordinal);
  expect(turns.map((t) => [t.kind, t.status, t.report?.summary])).toEqual([
    ["brief", "completed", "第 1 轮做完了"],
    ["message", "completed", "第 2 轮做完了"],
  ]);
  // 第二轮的输入：Dot 的消息原样、你的消息标【用户】（D-121），在同一个会话里用新的 prompt 发出。
  expect(turns[1]!.input).toBe("顺便看看 lint\n\n【用户】别改 package.json");
  const a = fake.agent(agentId)!;
  expect(a.prompts.map((p) => p.text)).toEqual([turns[0]!.input, "顺便看看 lint\n\n【用户】别改 package.json"]);
  expect(new Set(a.prompts.map((p) => p.sessionId)).size).toBe(1);
  expect(fake.processes.filter((p) => p.spec.agentId === agentId)).toHaveLength(1);
  // 第二轮是在第一轮结束之后才建的（事件顺序）。
  const turnEvents = sc.events("agent_turn.updated").map((e) => ({ seq: e.sequence, turn: e.payload as { id: string; status: string } }));
  const firstDone = turnEvents.find((e) => e.turn.id === turns[0]!.id && e.turn.status === "completed")!.seq;
  const secondBorn = turnEvents.find((e) => e.turn.id === turns[1]!.id)!.seq;
  expect(firstDone).toBeLessThan(secondBorn);
  expect(sc.get("agents", agentId).outbox).toEqual([]);
  expect(effectTypes(sc, agentId)).not.toContain("agent.steer");
});
