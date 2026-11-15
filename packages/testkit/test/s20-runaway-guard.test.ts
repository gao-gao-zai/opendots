// SPDX-License-Identifier: GPL-3.0-or-later
// 场景 20（9.4）：Dot 在一批里反复调用查询工具：第二次起返回"没有变化"，超过上限时 Dot 暂停；
// 暂停恢复后，没送达的投递照常送进去（3.5、3.7，D-140、D-157）。
import type { TranscriptContext } from "@earendil-works/pi-ai";
import { afterEach, expect, test } from "vitest";
import { Scenario, allText, fauxAssistantMessage, fauxToolCall, lastToolResult, textOf } from "../src/index.ts";

const NO_CHANGE = "没有变化，请结束这一轮，有新进展平台会唤醒你";

let s: Scenario | null = null;
afterEach(async () => {
  await s?.close();
  s = null;
});

/** 上下文里所有工具结果（按顺序）。 */
function toolResults(ctx: TranscriptContext): { name: string; text: string; isError: boolean }[] {
  return ctx.messages
    .filter((m) => (m as { role: string }).role === "toolResult")
    .map((m) => {
      const r = m as unknown as { toolName: string; isError: boolean };
      return { name: r.toolName, text: textOf(m), isError: r.isError };
    });
}

/** 当前会话里落库的工具结果（按顺序）。 */
function storedToolResults(sc: Scenario): { name: string; text: string; isError: boolean }[] {
  const sid = sc.get("dots", sc.dotId).currentSessionId;
  return sc
    .find("dotMessages", { sessionId: sid })
    .sort((a, b) => a.ordinal - b.ordinal)
    .filter((m) => m.role === "toolResult" && !m.excluded)
    .map((m) => {
      const r = m.message as { toolName: string; isError: boolean };
      return { name: r.toolName, text: textOf(m.message), isError: r.isError };
    });
}

function lastRequest(sc: Scenario): TranscriptContext {
  const ctx = sc.model.requests.at(-1);
  if (!ctx) throw new Error("模型还没收到过请求");
  return ctx;
}

/** 等总线上出现某个事件（不轮询）。 */
function nextEvent(sc: Scenario, pred: (e: { body: { type: string; payload: unknown } }) => boolean): Promise<void> {
  return new Promise((resolve) => {
    const off = sc.app.bus.subscribe((e) => {
      if (pred(e as never)) {
        off();
        resolve();
      }
    });
  });
}

test("场景 20：同一批里重复查询，第二次起返回\"没有变化\"；有新事件后重新返回结果", async () => {
  // Agent 开了这一轮就一直在跑（脚本不结束这一轮），中间消息由测试在合适的时候发。
  s = await Scenario.create({ script: () => {} });
  const sc = s;

  // 第一批：开工作区、派 Agent。
  sc.model.script(
    fauxAssistantMessage(fauxToolCall("workspace_request", { projectId: sc.projectId, kind: "worktree", shortName: "poll" })),
    (ctx) =>
      fauxAssistantMessage(
        fauxToolCall("agent_spawn", {
          title: "慢慢改",
          brief: "改点东西，完成后用 submit_report 汇报。",
          workspaceId: lastToolResult<{ workspaceId: string }>(ctx, "workspace_request").workspaceId,
          preset: "workspace_write",
        }),
      ),
    fauxAssistantMessage("派好了。"),
  );
  await sc.tell("派个 Agent 去改点东西");
  await sc.until("Agent 在跑", () => sc.find("agents")[0]?.status === "running");
  const agentId = sc.one("agents").id;

  // 第二批：反复查询。
  const before = sc.model.requests.length;
  sc.model.script(
    fauxAssistantMessage(fauxToolCall("agent_list", {})),
    fauxAssistantMessage(fauxToolCall("agent_list", {})),
    fauxAssistantMessage(fauxToolCall("agent_read", { agentId, what: "timeline" })),
    fauxAssistantMessage(fauxToolCall("agent_read", { agentId, what: "timeline" })),
    fauxAssistantMessage(fauxToolCall("work_order_read", {})),
    fauxAssistantMessage(fauxToolCall("work_order_read", {})),
    // 参数不同，不算重复。
    fauxAssistantMessage(fauxToolCall("agent_list", { status: "running" })),
    async () => {
      // Agent 有了新事件：再查就不是"没有变化"。
      const ingested = nextEvent(sc, (e) => e.body.type === "item.updated" && (e.body.payload as { agentId: string }).agentId === agentId);
      sc.codex.session(agentId)!.message("进展：改了一半");
      await ingested;
      return fauxAssistantMessage(fauxToolCall("agent_read", { agentId, what: "timeline" }));
    },
    fauxAssistantMessage(fauxToolCall("agent_read", { agentId, what: "timeline" })),
    fauxAssistantMessage("还在跑，等它汇报。"),
  );
  await sc.tell("看看进度");
  await sc.settle();

  expect(sc.model.requests.length - before).toBe(10);
  const results = toolResults(lastRequest(sc)).slice(-9);
  expect(results.map((r) => r.name)).toEqual([
    "agent_list",
    "agent_list",
    "agent_read",
    "agent_read",
    "work_order_read",
    "work_order_read",
    "agent_list",
    "agent_read",
    "agent_read",
  ]);
  // 第一次是真结果，第二次起"没有变化"。
  expect(results[0]!.text).toContain(agentId);
  expect(results[1]!.text).toBe(NO_CHANGE);
  expect(results[2]!.text).not.toBe(NO_CHANGE);
  expect(results[3]!.text).toBe(NO_CHANGE);
  expect(results[4]!.text).not.toBe(NO_CHANGE);
  expect(results[5]!.text).toBe(NO_CHANGE);
  expect(results[6]!.text).not.toBe(NO_CHANGE);
  expect(results[6]!.text).toContain(agentId);
  // 有新事件之后：重新返回结果，里面有新的中间消息；之后又没变化。
  expect(results[7]!.text).not.toBe(NO_CHANGE);
  expect(results[7]!.text).toContain("改了一半");
  expect(results[8]!.text).toBe(NO_CHANGE);
  expect(results.every((r) => !r.isError)).toBe(true);
  expect(sc.get("dots", sc.dotId).status).toBe("idle");
});

test("场景 20：一批里工具调用到了上限（默认 30 次）：Dot 暂停并通知你；恢复后没送达的投递送进去", async () => {
  s = await Scenario.create();
  const sc = s;
  // 模型一直轮询 agent_list，不肯结束这一轮。
  sc.model.fallback = () => fauxAssistantMessage(fauxToolCall("agent_list", {}));
  await sc.tell("盯着点");
  await sc.until("Dot 因失控保护暂停", () => sc.get("dots", sc.dotId).status === "paused");

  const dot = sc.get("dots", sc.dotId);
  expect(dot.pauseReason).toBe("runaway_tool_calls");
  const results = storedToolResults(sc);
  // 前 30 次照常执行：第一次是真结果，其余都是"没有变化"；第 31 次被拦下，没有执行。
  expect(results).toHaveLength(31);
  expect(results[0]!.text).toBe("没有符合条件的 Agent。");
  expect(results.slice(1, 30).every((r) => r.text === NO_CHANGE)).toBe(true);
  expect(results[30]!.isError).toBe(true);
  expect(results[30]!.text).toContain("失控保护");
  // 第 31 次调用之后不再发请求。
  expect(sc.model.requests).toHaveLength(31);
  const turn = sc.one("dotTurns", { dotId: sc.dotId });
  expect(turn.toolCalls).toBe(30);
  expect(turn.endedAt).not.toBeNull();
  const note = sc.find("notifications", { dotId: sc.dotId, kind: "dot_auto_paused" });
  expect(note).toHaveLength(1);
  expect(note[0]!.status).toBe("unread");

  // 暂停期间：投递照常写进数据库，只是不送进去。
  await sc.tell("先停一下");
  await sc.tell("现在有几个 Agent？");
  await sc.settle();
  expect(sc.model.requests).toHaveLength(31);
  const waiting = sc.deliveries({ kind: "user_message" }).slice(-2);
  expect(waiting.map((d) => d.status)).toEqual(["pending", "pending"]);

  // 你恢复：计数清零，两条投递拼成一批送进去。
  sc.model.fallback = () => fauxAssistantMessage("好的，我停下来了。");
  await sc.run("user", { type: "dot.resume", payload: { dotId: sc.dotId } });
  await sc.until("Dot 回到 idle", () => sc.get("dots", sc.dotId).status === "idle");
  expect(sc.model.requests).toHaveLength(32);
  const seen = allText(lastRequest(sc));
  expect(seen).toContain("先停一下");
  expect(seen).toContain("现在有几个 Agent？");
  const after = sc.deliveries({ kind: "user_message" }).slice(-2);
  expect(after.map((d) => d.status)).toEqual(["delivered", "delivered"]);
  // 两条投递拼成同一条消息（D-143）。
  const batchMsgs = sc.find("dotMessages", { dotId: sc.dotId }).filter((m) => m.role === "user" && textOf(m.message).includes("先停一下"));
  expect(batchMsgs).toHaveLength(1);
  expect(textOf(batchMsgs[0]!.message)).toContain("现在有几个 Agent？");
});

test("场景 20：计数按每批投递算，插话送进新的一批就清零，不会误判为失控（D-157）", async () => {
  s = await Scenario.create();
  const sc = s;
  await sc.run("user", { type: "settings.update", payload: { patch: { runaway: { toolCallsPerBatch: 5 } } } });
  const calls = (n: number) => Array.from({ length: n }, (_, i) => fauxAssistantMessage(fauxToolCall("capabilities", { query: `q${i}` })));
  sc.model.script(
    ...calls(3),
    async () => {
      // 第 4 次请求时你又发来一句：它作为新的一批送进上下文，计数清零。
      await sc.tell("顺便看看工作区");
      return fauxAssistantMessage(fauxToolCall("capabilities", { query: "q3" }));
    },
    ...calls(4),
    fauxAssistantMessage("看完了。"),
  );
  await sc.tell("看看能用的东西");
  await sc.settle();

  const dot = sc.get("dots", sc.dotId);
  expect(dot.status).toBe("idle");
  expect(dot.pauseReason).toBeNull();
  const results = toolResults(lastRequest(sc));
  expect(results).toHaveLength(8);
  expect(results.every((r) => !r.isError)).toBe(true);
  expect(sc.deliveries({ kind: "user_message" }).every((d) => d.status === "delivered")).toBe(true);
  expect(sc.find("notifications", { kind: "dot_auto_paused" })).toHaveLength(0);
});

test("场景 20：一批里模型请求到了上限时同样暂停（3.7）", async () => {
  s = await Scenario.create();
  const sc = s;
  await sc.run("user", { type: "settings.update", payload: { patch: { runaway: { modelRequestsPerBatch: 3 } } } });
  sc.model.fallback = (ctx) => fauxAssistantMessage(fauxToolCall("capabilities", { query: `第${ctx.messages.length}次` }));
  await sc.tell("看看");
  await sc.until("Dot 因失控保护暂停", () => sc.get("dots", sc.dotId).status === "paused");
  expect(sc.get("dots", sc.dotId).pauseReason).toBe("runaway_model_requests");
  // 第 4 次请求没有发出去。
  expect(sc.model.requests).toHaveLength(3);
  expect(sc.find("notifications", { dotId: sc.dotId, kind: "dot_auto_paused" })).toHaveLength(1);
});
