// SPDX-License-Identifier: GPL-3.0-or-later
// 验证 1：插话时机。模型一次返回一批 3 个工具调用（其中 slow_tool 要 3 秒），
// 在 slow_tool 执行期间调用 agent.steer()。看插话何时、在什么位置进入上下文。
// 另附 B 场景：模型正在流式输出（没有工具调用）时插话。
import { createHarness, delayTool, fauxAssistantMessage, fauxText, fauxToolCall, log, sleep, check, finish, user, textOf } from "./lib.ts";

console.log("=== A. 一批多个工具调用（parallel 默认），slow_tool 执行期间 steer ===");
{
  const h = createHarness({ tools: [delayTool("fast_a", 200), delayTool("slow_tool", 3000), delayTool("fast_b", 300)] });
  h.setSteps([
    { delayMs: 100, reply: fauxAssistantMessage([fauxToolCall("fast_a", {}), fauxToolCall("slow_tool", {}), fauxToolCall("fast_b", {})], { stopReason: "toolUse" }) },
    { delayMs: 100, reply: fauxAssistantMessage(fauxText("收到插话，处理中。")) },
  ]);
  const events: { t: number; type: string; name?: string; text?: string }[] = [];
  h.agent.subscribe((e: any) => {
    if (e.type === "tool_execution_end") events.push({ t: Date.now(), type: e.type, name: e.toolName });
    if (e.type === "message_end" && e.message.role === "user") events.push({ t: Date.now(), type: "user_msg", text: textOf(e.message) });
  });
  const run = h.agent.prompt("开始：并行跑三个工具");
  await sleep(1200); // fast_a 已结束、slow_tool 正在执行
  log(">>> steer()", `pendingToolCalls=${h.agent.state.pendingToolCalls.size}`);
  const steerAt = Date.now();
  h.agent.steer(user("【插话】用户：顺便把结果写进状态板"));
  await run;

  const slowEnd = events.find((e) => e.name === "slow_tool")!;
  const steerMsg = events.find((e) => e.type === "user_msg" && e.text!.includes("插话"))!;
  const lastToolEnd = Math.max(...events.filter((e) => e.type === "tool_execution_end").map((e) => e.t));
  const r2 = h.requests[1].messages;
  console.log("\n检查：");
  check(h.requests.length === 2, `共 2 次模型请求（实际 ${h.requests.length}）`);
  check(slowEnd.t > steerAt, "slow_tool 在 steer 之后才结束（steer 时它确实在执行）");
  const slowResult = r2.find((m: any) => m.role === "toolResult" && m.toolName === "slow_tool");
  check(textOf(slowResult).includes("finished after 3000ms") && !slowResult.isError, "slow_tool 正常完成，没有被打断/中止");
  check(steerMsg.t >= lastToolEnd, "插话消息在这一批全部工具结束之后才进入上下文");
  const roles = r2.slice(-5).map((m: any) => m.role + (m.toolName ? `(${m.toolName})` : ""));
  console.log("  第 2 次请求末尾 5 条:", roles.join(" -> "));
  check(
    JSON.stringify(roles) === JSON.stringify(["assistant", "toolResult(fast_a)", "toolResult(slow_tool)", "toolResult(fast_b)", "user"]),
    "插话位于全部 toolResult 之后、第 2 次模型请求之前（请求的最后一条）",
  );
  check(!h.requests[0].messages.some((m: any) => textOf(m).includes("插话")), "第 1 次请求里没有插话");
}

console.log("\n=== B. 模型正在流式输出纯文字（无工具调用）时 steer ===");
{
  const h = createHarness({});
  h.setSteps([
    { delayMs: 1500, reply: fauxAssistantMessage(fauxText("这是一段较慢的回答。")) },
    { delayMs: 100, reply: fauxAssistantMessage(fauxText("看到插话了。")) },
  ]);
  const run = h.agent.prompt("你好");
  await sleep(500);
  log(">>> steer()", "模型请求 #1 尚未返回");
  h.agent.steer(user("【插话】再补一句"));
  await run;
  console.log("\n检查：");
  check(h.requests.length === 2, `回答结束后自动多跑一轮（请求数 ${h.requests.length}）`);
  const r2 = h.requests[1].messages;
  check(r2.at(-2).role === "assistant" && textOf(r2.at(-1)).includes("插话"), "插话排在第 1 次回答之后，作为第 2 次请求的最后一条");
}

console.log("\n=== C. toolExecution: sequential，第 1 个工具执行时 steer ===");
{
  const h = createHarness({ tools: [delayTool("slow_tool", 1500), delayTool("fast_b", 200)] });
  h.agent.toolExecution = "sequential";
  h.setSteps([
    { reply: fauxAssistantMessage([fauxToolCall("slow_tool", {}), fauxToolCall("fast_b", {})], { stopReason: "toolUse" }) },
    { reply: fauxAssistantMessage(fauxText("ok")) },
  ]);
  const run = h.agent.prompt("顺序执行两个工具");
  await sleep(500);
  log(">>> steer()", "slow_tool 执行中");
  h.agent.steer(user("【插话】顺序模式"));
  await run;
  const r2 = h.requests[1].messages;
  console.log("\n检查：");
  const roles = r2.slice(-4).map((m: any) => m.role + (m.toolName ? `(${m.toolName})` : ""));
  console.log("  第 2 次请求末尾 4 条:", roles.join(" -> "));
  check(
    JSON.stringify(roles) === JSON.stringify(["assistant", "toolResult(slow_tool)", "toolResult(fast_b)", "user"]),
    "顺序模式下插话也不会插在两个工具之间，后面的 fast_b 照常执行",
  );
}
finish();
