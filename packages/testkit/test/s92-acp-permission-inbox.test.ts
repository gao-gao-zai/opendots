// SPDX-License-Identifier: GPL-3.0-or-later
// 场景 92（m4-spec 12.5；4.4、4.6，design 5.5，D-142、D-45，第 15 节第 7 条）：ACP 的权限请求进你的收件箱，你批准；
// 另一个请求挂着时 Agent 被中断，请求过期。
// 假 dsh 发 session/request_permission（像 dsh 那样只带 toolCallId），适配器从已经收到的工具调用补全标题；
// 适配器从不替你批准，Dot 也不能代批。中断时适配器先用 cancelled 回答挂着的请求，再发 session/cancel。
import { afterEach, expect, test } from "vitest";
import { FakeAcp, webClient, type Scenario } from "../src/index.ts";
import { acpScenario, deferred, enableDsh, reach, spawnApproved, worktree } from "./m4-acp-helpers.ts";

let s: Scenario | null = null;
afterEach(async () => {
  await s?.close();
  s = null;
});

type Outcome = { outcome: "selected"; optionId: string } | { outcome: "cancelled" };

test("场景 92：ACP 权限请求进收件箱，Dot 不能代批、你在网页上批准；第二个请求挂着时你中断，请求过期、智能体收到 cancelled", async () => {
  const outcomes: Outcome[] = [];
  const firstAnswered = deferred();
  const fake = new FakeAcp({
    agent: {
      prompt: async (t) => {
        // 第一个请求：先报工具调用（dsh 的 bash），权限请求里只带 toolCallId。
        await t.toolCall("tc-install", "bash", { rawInput: { command: "npm install left-pad" } });
        const r1 = await t.permission({ toolCallId: "tc-install" });
        outcomes.push(r1.outcome as Outcome);
        await t.toolUpdate("tc-install", { status: "completed", content: [{ type: "content", content: { type: "text", text: "added 1 package" } }] });
        firstAnswered.resolve();
        // 第二个请求：写工作区外的文件，一直挂着，直到你中断。
        await t.toolCall("tc-write", "write", { rawInput: { path: "/etc/hosts" } });
        const r2 = await t.permission({ toolCallId: "tc-write" });
        outcomes.push(r2.outcome as Outcome);
        await t.cancelled;
        await t.chunk("被取消了，停下", "m-end");
        return "cancelled";
      },
    },
  });
  s = await acpScenario(fake, { http: true });
  const sc = s;
  const web = await webClient(sc);
  await enableDsh(sc);
  const wsId = await worktree(sc, "perm");
  const { agentId } = await spawnApproved(sc, {
    title: "装依赖",
    brief: "装好依赖，改一下 hosts。完成后用 submit_report 汇报。",
    workspaceId: wsId,
    preset: "workspace_write",
    agent: "deepseek-harness",
  });

  // 第一个请求进了收件箱：Agent 在等（waiting），标题从工具调用补全成要运行的命令。
  await reach(sc, "第一个审批进了收件箱", () => sc.find("requests", { agentId, kind: "agent_approval", status: "pending" }).length === 1);
  const req1 = sc.one("requests", { agentId, kind: "agent_approval" });
  expect(req1).toMatchObject({ status: "pending", responseCapability: "live", isBlocking: true, dotId: sc.dotId, nativeMethod: "session/request_permission" });
  expect(req1.id).toMatch(new RegExp(`^req:acp:${agentId}:1:`));
  expect(req1.title).toBe("智能体请求权限：运行命令：npm install left-pad");
  expect(req1.body).toContain('"command": "npm install left-pad"');
  expect(req1.options).toEqual([
    { id: "allow-once", label: "Allow once" },
    { id: "reject-once", label: "Reject" },
  ]);
  expect(sc.get("agents", agentId).status).toBe("waiting");
  // 网页的收件箱里有它。
  const pending = await web.get<{ items: { id: string; kind: string; agentId: string | null }[] }>("/requests?status=pending");
  expect(pending.status).toBe(200);
  expect(pending.body.items.filter((r) => r.kind === "agent_approval").map((r) => [r.id, r.agentId])).toEqual([[req1.id, agentId]]);
  // 适配器没有替你回答（第 15 节第 7 条）。
  expect(outcomes).toEqual([]);

  // Dot 想用 agent_answer 代批：被拒绝（D-45），请求仍然在等你，智能体没收到回答。
  const dotTried = await sc.dotTool<{ text?: string }>("agent_answer", { requestId: req1.id, answer: "allow-once" });
  expect(JSON.stringify(dotTried)).toContain("只有你本人能回复审批和平台请求");
  expect(sc.get("requests", req1.id).status).toBe("pending");
  expect(outcomes).toEqual([]);

  // 你在网页上批准：回答送到智能体（selected + 选项编号），请求结束，Agent 接着跑。
  const res = await web.post(`/requests/${encodeURIComponent(req1.id)}/respond`, { optionId: "allow-once" });
  expect(res.status).toBe(200);
  await firstAnswered.promise;
  expect(outcomes).toEqual([{ outcome: "selected", optionId: "allow-once" }]);

  // 第二个请求挂着。
  await reach(sc, "第二个审批进了收件箱", () => sc.find("requests", { agentId, kind: "agent_approval", status: "pending" }).length === 1);
  expect(sc.get("requests", req1.id)).toMatchObject({ status: "resolved", answeredBy: "user", response: { optionId: "allow-once" } });
  const req2 = sc.find("requests", { agentId, kind: "agent_approval", status: "pending" })[0]!;
  expect(req2.title).toBe("智能体请求权限：修改文件：/etc/hosts");
  expect(sc.get("agents", agentId).status).toBe("waiting");
  const cmdItem = sc.find("items", { agentId, type: "command" })[0]!;
  expect(cmdItem).toMatchObject({ command: "npm install left-pad", status: "completed", outputTail: "added 1 package" });

  // 你中断这一轮：适配器先用 cancelled 回答挂着的请求，再发 session/cancel；请求照 D-142 转为过期。
  const intr = await web.post(`/agents/${encodeURIComponent(agentId)}/interrupt`, {});
  expect(intr.status).toBe(200);
  await reach(sc, "这一轮被中断、收完尾", () => {
    const a = sc.get("agents", agentId);
    return sc.get("requests", req2.id).status === "expired" && a.status !== "running" && a.status !== "waiting" && a.status !== "finishing";
  });
  expect(fake.errors).toEqual([]);
  expect(outcomes).toEqual([{ outcome: "selected", optionId: "allow-once" }, { outcome: "cancelled" }]);
  const a = fake.agent(agentId)!;
  expect(a.cancels).toEqual([sc.get("agents", agentId).nativeThreadId]);
  expect(a.permissionOutcomes.map((p) => [p.toolCallId, p.outcome.outcome])).toEqual([
    ["tc-install", "selected"],
    ["tc-write", "cancelled"],
  ]);

  const expired = sc.get("requests", req2.id);
  expect(expired).toMatchObject({ status: "expired", responseCapability: "not_resumable", notResumableReason: "Agent 已不再等待" });
  // 过期的请求不能再回复。
  const late = await web.post(`/requests/${encodeURIComponent(req2.id)}/respond`, { optionId: "allow-once" });
  expect(late.status).toBeGreaterThanOrEqual(400);
  expect(sc.get("requests", req2.id).status).toBe("expired");
  const left = await web.get<{ items: { id: string }[] }>("/requests?status=pending");
  expect(left.body.items.map((r) => r.id)).not.toContain(req2.id);

  // 这一轮按"中断"结束：智能体以 cancelled 回答 prompt；没开始的工具调用条目收尾成失败。
  const turn = sc.one("agentTurns", { agentId });
  expect(turn).toMatchObject({ status: "interrupted", endKind: "interrupt" });
  expect(sc.find("items", { agentId, type: "file_change" })[0]).toMatchObject({ status: "failed" });
  // 进程没退（中断只结束这一轮），只开过一个会话。
  expect(fake.processes.filter((p) => p.spec.agentId === agentId)).toHaveLength(1);
  expect(fake.process(agentId)!.child.isExited).toBe(false);
});
