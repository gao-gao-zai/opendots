// SPDX-License-Identifier: GPL-3.0-or-later
// 验证 2："派完就走"的 agent_spawn 工具 + 后台汇报送入。
// A：汇报到达时 Dot 正在运行 -> steer 排队，下一个空档进入上下文。
// B：汇报到达时 Dot 已空闲 -> 比较 steer / prompt / continue 的行为，找坑。
// C：竞态：汇报恰好在 agent_end 监听器执行期间到达（isStreaming 仍为 true，但循环已不再轮询队列）。
// D：推荐的投递包装 deliver()：总是 steer 入队，再按需 continue()，并在每次 run 结束后补查队列。
import { createHarness, fauxAssistantMessage, fauxText, fauxToolCall, log, sleep, check, finish, user, textOf } from "./lib.ts";
import type { Agent, AgentTool } from "@earendil-works/pi-agent-core";

function spawnTool(onReport: (taskId: string, text: string) => void, reportAfterMs: number): AgentTool<any> {
  let seq = 0;
  return {
    name: "agent_spawn",
    label: "agent_spawn",
    description: "派一个后台 Agent，立刻返回编号",
    parameters: { type: "object", properties: { task: { type: "string" } }, required: ["task"] } as any,
    execute: async (_id, params) => {
      const taskId = `A-${++seq}`;
      log("  agent_spawn", `派出 ${taskId}（${params.task}），${reportAfterMs}ms 后汇报`);
      setTimeout(() => onReport(taskId, `【汇报 ${taskId}】任务"${params.task}"完成：改了 3 个文件`), reportAfterMs);
      return { content: [{ type: "text", text: `已派出，编号 ${taskId}` }], details: { taskId } };
    },
  };
}

const anyReq = (h: any, s: string) => h.requests.findIndex((r: any) => r.messages.some((m: any) => textOf(m).includes(s)));

console.log("=== A. 汇报到达时 Dot 正在运行（模型第 2 次请求要 3 秒）===");
{
  let agent!: Agent;
  const h = createHarness({
    tools: [spawnTool((id, text) => { log(">>> report arrives", `${id} isStreaming=${agent.state.isStreaming} -> steer`); agent.steer(user(text)); }, 1000)],
  });
  agent = h.agent;
  h.setSteps([
    { reply: fauxAssistantMessage([fauxToolCall("agent_spawn", { task: "修 bug" })], { stopReason: "toolUse" }) },
    { delayMs: 3000, reply: fauxAssistantMessage(fauxText("已派出 A-1，等汇报。")) },
    { reply: fauxAssistantMessage(fauxText("A-1 完成，向用户汇报。")) },
  ]);
  const t = Date.now();
  await agent.prompt("派个 Agent 去修 bug");
  console.log("\n检查：");
  check(Date.now() - t < 5000, "agent_spawn 立刻返回，没有阻塞循环");
  check(h.requests.length === 3, `汇报引起额外一轮（请求数 ${h.requests.length}）`);
  check(anyReq(h, "【汇报 A-1】") === 2, "汇报在第 3 次请求里出现（第 2 次回答之后），作为最后一条");
  check(agent.state.messages.at(-1)!.role === "assistant" && !agent.hasQueuedMessages(), "结束后队列为空");
}

console.log("\n=== B1. Dot 空闲时调用 steer()：消息不会自动触发新一轮 ===");
{
  const h = createHarness({});
  h.setSteps([{ reply: fauxAssistantMessage(fauxText("好的。")) }, { reply: fauxAssistantMessage(fauxText("看到汇报。")) }]);
  await h.agent.prompt("你好");
  log(">>> steer() while idle", `isStreaming=${h.agent.state.isStreaming}`);
  h.agent.steer(user("【汇报 A-9】完成"));
  await sleep(1500);
  console.log("\n检查：");
  check(h.requests.length === 1, `1.5 秒内没有新的模型请求（请求数 ${h.requests.length}）`);
  check(h.agent.hasQueuedMessages(), "消息还在 steering 队列里，没丢，但也没人处理");
  log(">>> continue()", "尾部是 assistant，continue 会取出队列里的 steering 作为输入");
  await h.agent.continue();
  check(h.requests.length === 2 && textOf(h.requests[1].messages.at(-1)).includes("A-9"), "continue() 把排队的汇报送进了第 2 次请求");
}

console.log("\n=== B2. Dot 空闲时直接 prompt(汇报)；以及运行中调用 prompt 的报错 ===");
{
  const h = createHarness({});
  h.setSteps([
    { delayMs: 500, reply: fauxAssistantMessage(fauxText("好的。")) },
    { reply: fauxAssistantMessage(fauxText("看到汇报。")) },
  ]);
  const run = h.agent.prompt("你好");
  await sleep(100);
  let err = "";
  try { await h.agent.prompt("运行中又 prompt"); } catch (e: any) { err = e.message; }
  log(">>> prompt() while running", `throws: ${err}`);
  await run;
  await h.agent.prompt(user("【汇报 A-2】完成"));
  console.log("\n检查：");
  check(err.includes("already processing"), "运行中调用 prompt() 会抛错，必须改用 steer/followUp");
  check(h.requests.length === 2 && textOf(h.requests[1].messages.at(-1)).includes("A-2"), "空闲时 prompt(汇报) 直接开始新一轮");
}

console.log("\n=== B3. 空闲时队列里已有 steer 的消息，再调用 prompt(新消息)：两条的顺序 ===");
{
  const h = createHarness({});
  h.setSteps([{ reply: fauxAssistantMessage(fauxText("好的。")) }, { reply: fauxAssistantMessage(fauxText("ok")) }]);
  await h.agent.prompt("你好");
  h.agent.steer(user("【早到的汇报 A-3】"));
  await h.agent.prompt("用户的新消息");
  const tail = h.requests[1].messages.slice(-2).map((m: any) => textOf(m));
  console.log("  第 2 次请求最后两条:", JSON.stringify(tail));
  check(tail[0] === "用户的新消息" && tail[1].includes("A-3"), "prompt 的消息在前，先前排队的 steering 紧跟其后，同一次请求里送入");
}

console.log("\n=== C. 竞态：汇报在 agent_end 监听器执行期间到达 ===");
{
  const h = createHarness({});
  h.setSteps([{ reply: fauxAssistantMessage(fauxText("好的。")) }, { reply: fauxAssistantMessage(fauxText("看到汇报。")) }]);
  h.agent.subscribe(async (e: any) => {
    if (e.type === "agent_end") {
      log("  agent_end listener", "开始做 500ms 的落盘工作");
      await sleep(500);
      log("  agent_end listener", "结束");
    }
  });
  const run = h.agent.prompt("你好");
  await sleep(200);
  log(">>> report arrives", `isStreaming=${h.agent.state.isStreaming} -> 按 '运行中就 steer' 规则 steer`);
  h.agent.steer(user("【汇报 A-4】完成"));
  await run;
  await sleep(1000);
  console.log("\n检查：");
  check(h.requests.length === 1, `isStreaming=true 但循环已结束，汇报没有被处理（请求数 ${h.requests.length}）`);
  check(h.agent.hasQueuedMessages(), "汇报滞留在 steering 队列（没丢，但 Dot 不会醒）");
}

console.log("\n=== D. 推荐的投递包装 deliver()，覆盖运行中/空闲/竞态三种情况 ===");
{
  const h = createHarness({ tools: [] });
  const agent = h.agent;
  let running: Promise<void> | undefined;
  // 规则：消息一律 steer 入队；如果没有活动 run，就 continue() 开一轮；每轮结束后若队列非空再 continue()。
  const pump = () => {
    if (running || !agent.hasQueuedMessages()) return;
    running = (async () => {
      try {
        await agent.waitForIdle();
        while (agent.hasQueuedMessages()) await agent.continue();
      } finally {
        running = undefined;
      }
    })();
  };
  const deliver = (text: string) => {
    log(">>> deliver", `${text} isStreaming=${agent.state.isStreaming}`);
    agent.steer(user(text));
    pump();
  };
  agent.subscribe(async (e: any) => { if (e.type === "agent_end") await sleep(300); });
  h.setSteps([
    { delayMs: 800, reply: fauxAssistantMessage(fauxText("r1")) },
    { reply: fauxAssistantMessage(fauxText("r2")) },
    { reply: fauxAssistantMessage(fauxText("r3")) },
    { reply: fauxAssistantMessage(fauxText("r4")) },
  ]);
  void agent.prompt("开始");
  await sleep(200);
  deliver("【汇报 D-1】运行中到达");
  await sleep(700); // 落在第 1 轮 agent_end 监听器（300ms）执行期间
  deliver("【汇报 D-2】收尾期间到达");
  await sleep(2000);
  deliver("【汇报 D-3】空闲时到达");
  await sleep(1000);
  await agent.waitForIdle();
  console.log("\n检查：");
  for (const id of ["D-1", "D-2", "D-3"]) check(anyReq(h, id) >= 0, `${id} 进入了某次模型请求（第 ${anyReq(h, id) + 1} 次）`);
  check(!agent.hasQueuedMessages(), "最终队列为空");
}
finish();
