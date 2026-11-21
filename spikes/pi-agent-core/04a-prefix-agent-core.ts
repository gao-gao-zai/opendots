// SPDX-License-Identifier: GPL-3.0-or-later
// 验证 4a：前缀不被改写（agent-core 层）。用假模型记录每次模型请求实际收到的 messages
// （已经过 transformContext / convertToLlm / normalizeContext，即交给 provider 之前的样子），
// 检查第 k+1 次请求是否以第 k 次请求的全部消息原样开头。
// 场景覆盖：工具调用、steer、followUp、新一轮 prompt、中途追加 system 消息（变更通知）、中途改工具集、模型报错的一轮。
import { createHarness, delayTool, fauxAssistantMessage, fauxText, fauxToolCall, log, sleep, check, finish, user, summarize } from "./lib.ts";
import { isDeepStrictEqual } from "node:util";

const h = createHarness({ tools: [delayTool("read_board", 300)], steeringMode: "all", logRequestMessages: false });
const a = h.agent;
h.setSteps([
  { reply: fauxAssistantMessage([fauxToolCall("read_board", {})], { stopReason: "toolUse" }) }, // 1
  { reply: fauxAssistantMessage(fauxText("看过状态板了。")) }, // 2 (含 steer)
  { reply: fauxAssistantMessage(fauxText("处理 followUp。")) }, // 3
  { reply: fauxAssistantMessage(fauxText("第二轮回答。")) }, // 4 新 prompt
  { reply: fauxAssistantMessage(fauxText("知道配置变了。")) }, // 5 system 变更通知
  { reply: fauxAssistantMessage([fauxToolCall("memory_read", {})], { stopReason: "toolUse" }) }, // 6 改了工具集
  { reply: fauxAssistantMessage(fauxText("读完记忆。")) }, // 7
  { reply: fauxAssistantMessage([], { stopReason: "error", errorMessage: "模拟 529 overloaded" }) }, // 8 报错
  { reply: fauxAssistantMessage(fauxText("重试成功。")) }, // 9
]);

const run = a.prompt("第一轮：读状态板");
await sleep(100);
a.steer(user("【插话】用户消息"));
a.followUp(user("【followUp】巡检结果"));
await run;
await a.prompt("第二轮：用户新消息");
// 设计 4.3 的"变更通知"：中途追加一条 system 消息
await a.prompt([
  { role: "system", content: "【变更通知】用户档案已更新：偏好中文简报。", timestamp: Date.now() } as any,
  user("继续"),
]);
// 中途给 Dot 增加一个工具
a.state.tools = [...a.state.tools, delayTool("memory_read", 100)];
await a.prompt("第四轮：读记忆");
await a.prompt("第五轮：这一轮模型会报错");
log("state.errorMessage", String(a.state.errorMessage));
await a.prompt("第六轮：重试");

console.log(`\n共 ${h.requests.length} 次模型请求。逐对比较前缀：`);
let allPrefix = true;
for (let k = 1; k < h.requests.length; k++) {
  const prev = h.requests[k - 1].messages;
  const cur = h.requests[k].messages;
  const same = cur.length > prev.length && prev.every((m: any, i: number) => isDeepStrictEqual(m, cur[i]));
  allPrefix &&= same;
  const added = cur.slice(prev.length).map(summarize).join("  ||  ");
  console.log(`  #${k} -> #${k + 1}: 前 ${prev.length} 条${same ? "原样保留" : "被改动!"}；新增 ${cur.length - prev.length} 条：${added}`);
}
console.log("\n最后一次请求的完整 messages：");
h.requests.at(-1)!.messages.forEach((m: any, i: number) => console.log(`  [${i}] ${summarize(m)}${m.stopReason === "error" ? " (stopReason=error)" : ""}`));

console.log("\n检查：");
check(allPrefix, "agent-core 层：每次请求都以上一次请求的全部消息原样开头，只在末尾追加");
const sysMsgs = h.requests.at(-1)!.messages.filter((m: any) => m.role === "system");
check(sysMsgs.length === 3, `transcript 里有 3 条 system：初始 + 变更通知 + 自动生成的工具变更（+memory_read）（实际 ${sysMsgs.length}）`);
check(!!sysMsgs[2]?.toolsAdded?.some((t: any) => t.name === "memory_read"), "改 state.tools 后，循环自动在末尾追加一条 toolsAdded 的 system 消息，而不是改开头");
check(h.requests.at(-1)!.messages.some((m: any) => m.stopReason === "error"), "报错的 assistant 消息留在 transcript 里（provider 层发送时会被跳过，见 04b）");
check(a.transformContext === undefined, "Agent 默认没有 transformContext；默认 convertToLlm 只过滤掉非 system/user/assistant/toolResult 的自定义消息");
finish();
