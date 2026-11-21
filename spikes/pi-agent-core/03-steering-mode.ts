// SPDX-License-Identifier: GPL-3.0-or-later
// 验证 3：steeringMode "all" vs 默认 "one-at-a-time"；followUp 队列及 followUpMode。
import { createHarness, delayTool, fauxAssistantMessage, fauxText, fauxToolCall, log, sleep, check, finish, user, textOf } from "./lib.ts";

const reqHas = (r: any, s: string) => r.messages.some((m: any) => textOf(m).includes(s));
const reqContaining = (h: any, s: string) => h.requests.findIndex((r: any) => reqHas(r, s)) + 1;

async function steerScenario(mode: "all" | "one-at-a-time") {
  console.log(`\n=== steeringMode: "${mode}"：slow_tool 执行期间先后 steer 3 条 ===`);
  const h = createHarness({ tools: [delayTool("slow_tool", 2000)], steeringMode: mode });
  h.setSteps([
    { reply: fauxAssistantMessage([fauxToolCall("slow_tool", {})], { stopReason: "toolUse" }) },
    ...Array.from({ length: 5 }, (_, i) => ({ reply: fauxAssistantMessage(fauxText(`回答 ${i + 2}`)) })),
  ]);
  const run = h.agent.prompt("开始");
  for (const [i, ms] of [[1, 300], [2, 300], [3, 300]] as const) {
    await sleep(ms);
    log(">>> steer()", `S${i}`);
    h.agent.steer(user(`【S${i}】消息 ${i}`));
  }
  await run;
  return h;
}

{
  const h = await steerScenario("all");
  console.log("\n检查：");
  check(h.requests.length === 2, `共 2 次请求（实际 ${h.requests.length}）`);
  const tail = h.requests[1].messages.slice(-3).map((m: any) => textOf(m));
  check(tail.every((t: string, i: number) => t.includes(`S${i + 1}`)), `第 2 次请求末尾一次性带上 S1、S2、S3（按到达顺序）：${JSON.stringify(tail)}`);
}
{
  const h = await steerScenario("one-at-a-time");
  console.log("\n检查：");
  check(h.requests.length === 4, `共 4 次请求（实际 ${h.requests.length}），每条插话单独唤醒一轮`);
  check(reqContaining(h, "S1") === 2 && reqContaining(h, "S2") === 3 && reqContaining(h, "S3") === 4, "S1/S2/S3 分别首次出现在第 2/3/4 次请求");
}

async function followUpScenario(mode: "all" | "one-at-a-time") {
  console.log(`\n=== followUpMode: "${mode}"：运行期间 followUp 3 条，另 steer 1 条 ===`);
  const h = createHarness({ tools: [delayTool("slow_tool", 1500)], followUpMode: mode, steeringMode: "all" });
  h.setSteps([
    { reply: fauxAssistantMessage([fauxToolCall("slow_tool", {})], { stopReason: "toolUse" }) },
    ...Array.from({ length: 5 }, (_, i) => ({ reply: fauxAssistantMessage(fauxText(`回答 ${i + 2}`)) })),
  ]);
  const run = h.agent.prompt("开始");
  await sleep(300);
  for (const i of [1, 2, 3]) { log(">>> followUp()", `F${i}`); h.agent.followUp(user(`【F${i}】后续 ${i}`)); }
  log(">>> steer()", "S1");
  h.agent.steer(user("【S1】插话"));
  await run;
  return h;
}
{
  const h = await followUpScenario("one-at-a-time");
  console.log("\n检查：");
  check(reqContaining(h, "S1") === 2 && !reqHas(h.requests[1], "F1"), "steering 先于 followUp：第 2 次请求只有 S1，没有 F");
  check(reqContaining(h, "F1") === 3 && reqContaining(h, "F2") === 4 && reqContaining(h, "F3") === 5, "followUp 等 Agent 本来要停下时才送入，一次一条（第 3/4/5 次请求）");
}
{
  const h = await followUpScenario("all");
  console.log("\n检查：");
  check(h.requests.length === 3, `共 3 次请求（实际 ${h.requests.length}）`);
  check(reqContaining(h, "F1") === 3 && reqContaining(h, "F3") === 3, "followUpMode all：F1-F3 在第 3 次请求一次性送入");
}
finish();
