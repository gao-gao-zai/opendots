// SPDX-License-Identifier: GPL-3.0-or-later
// 验证 4b：前缀不被改写（provider 线上请求层）。
// 用 pi-ai 真实的 Anthropic provider（anthropic-messages API），把 baseUrl 指向本机一个假的 Anthropic 服务器，
// 服务器按脚本回 SSE，同时记录每次 POST /v1/messages 的请求体。不连外网、不花钱。
// 对比两类模型：claude-sonnet-4-6（目录里没有 supportsMidConvoSystemMessages）和 claude-opus-4-8（有）。
// 场景：第 1 轮普通对话 -> 第 2 轮先追加一条 system "变更通知" -> 第 3 轮中途加一个工具。
import http from "node:http";
import { isDeepStrictEqual } from "node:util";
import { Agent } from "@earendil-works/pi-agent-core";
import { createModels } from "@earendil-works/pi-ai";
import { anthropicProvider } from "@earendil-works/pi-ai/providers/anthropic";
import { check, finish, user, clip } from "./lib.ts";

process.env.NO_PROXY = "127.0.0.1,localhost";
process.env.no_proxy = "127.0.0.1,localhost";
process.env.ANTHROPIC_API_KEY = "sk-ant-fake-local-only";

type Reply = { text?: string; tool?: string };
let script: Reply[] = [];
const bodies: any[] = [];

function sse(res: http.ServerResponse, r: Reply) {
  const ev = (type: string, data: any) => res.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`);
  res.writeHead(200, { "content-type": "text/event-stream" });
  ev("message_start", { message: { id: "msg_" + bodies.length, type: "message", role: "assistant", model: "fake", content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 10, output_tokens: 1 } } });
  if (r.tool) {
    ev("content_block_start", { index: 0, content_block: { type: "tool_use", id: "toolu_" + bodies.length, name: r.tool, input: {} } });
    ev("content_block_delta", { index: 0, delta: { type: "input_json_delta", partial_json: "{}" } });
  } else {
    ev("content_block_start", { index: 0, content_block: { type: "text", text: "" } });
    ev("content_block_delta", { index: 0, delta: { type: "text_delta", text: r.text ?? "ok" } });
  }
  ev("content_block_stop", { index: 0 });
  ev("message_delta", { delta: { stop_reason: r.tool ? "tool_use" : "end_turn", stop_sequence: null }, usage: { output_tokens: 5 } });
  ev("message_stop", {});
  res.end();
}

const server = http.createServer((req, res) => {
  let buf = "";
  req.on("data", (c) => (buf += c));
  req.on("end", () => {
    bodies.push(JSON.parse(buf));
    sse(res, script.shift() ?? { text: "（脚本用完）" });
  });
});
await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
const port = (server.address() as any).port;

const tool = (name: string) => ({
  name,
  label: name,
  description: `tool ${name}`,
  parameters: { type: "object", properties: {} } as any,
  execute: async () => ({ content: [{ type: "text" as const, text: `${name} ok` }], details: {} }),
});

const stripCache = (o: any): any => JSON.parse(JSON.stringify(o, (k, v) => (k === "cache_control" ? undefined : v)));

async function runFor(modelId: string) {
  console.log(`\n=== 模型 ${modelId} ===`);
  bodies.length = 0;
  script = [{ text: "第一轮回答" }, { text: "收到变更" }, { tool: "memory_read" }, { text: "读完" }];
  const models = createModels();
  models.setProvider(anthropicProvider());
  const base = models.getModel("anthropic", modelId)!;
  console.log("  compat.supportsMidConvoSystemMessages =", (base as any).compat?.supportsMidConvoSystemMessages ?? "(未设置，默认 false)");
  const model = { ...base, baseUrl: `http://127.0.0.1:${port}` };
  const agent = new Agent({
    initialState: { systemPrompt: "你是 Dot。", model, tools: [tool("read_board")] },
    streamFn: models.streamSimple.bind(models),
    sessionId: "spike",
  });
  agent.subscribe((e: any) => {
    if (e.type === "message_end" && e.message.role === "assistant" && e.message.stopReason === "error") console.log("  !! 错误:", e.message.errorMessage);
  });
  await agent.prompt("第一轮");
  await agent.prompt([{ role: "system", content: "【变更通知】用户档案已更新。", timestamp: Date.now() } as any, user("继续")]);
  agent.state.tools = [...agent.state.tools, tool("memory_read")];
  await agent.prompt("第三轮：读记忆");

  console.log(`  服务器收到 ${bodies.length} 次请求`);
  bodies.forEach((b, i) => {
    const sys = (b.system ?? []).map((s: any) => s.text).join(" / ");
    console.log(`  #${i + 1} system="${clip(sys, 60)}" tools=[${(b.tools ?? []).map((t: any) => t.name ?? t.type).join(",")}] messages=${b.messages.length}`);
    b.messages.forEach((m: any, j: number) =>
      console.log(`       [${j}] ${m.role}: ${clip(JSON.stringify(m.content), 110)}`),
    );
  });
  const res: Record<string, boolean> = {};
  let msgsPrefix = true, sysSame = true, toolsSame = true;
  for (let k = 1; k < bodies.length; k++) {
    const p = stripCache(bodies[k - 1]), c = stripCache(bodies[k]);
    // 上一次请求的最后一条消息可能在下一次被合并（同一 user 轮追加 tool_result 等），所以只比较除最后一条外的部分，最后一条比前缀块
    const pm = p.messages, cm = c.messages;
    const ok = pm.slice(0, -1).every((m: any, i: number) => isDeepStrictEqual(m, cm[i]));
    msgsPrefix &&= ok;
    sysSame &&= isDeepStrictEqual(p.system, c.system);
    toolsSame &&= isDeepStrictEqual(p.tools, c.tools);
    console.log(`  #${k} -> #${k + 1}: system ${isDeepStrictEqual(p.system, c.system) ? "相同" : "变了"}；tools ${isDeepStrictEqual(p.tools, c.tools) ? "相同" : "变了"}；messages 前缀 ${ok ? "保留" : "被改"}`);
  }
  res.msgsPrefix = msgsPrefix; res.sysSame = sysSame; res.toolsSame = toolsSame;
  // cache_control 落点
  const marks = bodies.map((b) => {
    const out: string[] = [];
    (b.system ?? []).forEach((s: any, i: number) => s.cache_control && out.push(`system[${i}]`));
    (b.tools ?? []).forEach((t: any, i: number) => t.cache_control && out.push(`tools[${i}]`));
    b.messages.forEach((m: any, i: number) => Array.isArray(m.content) && m.content.forEach((c: any) => c.cache_control && out.push(`messages[${i}]`)));
    return out.join(",");
  });
  console.log("  cache_control 位置:", marks.map((m, i) => `#${i + 1}{${m}}`).join(" "));
  return res;
}

const old = await runFor("claude-sonnet-4-6");
const nu = await runFor("claude-opus-4-8");
server.close();

console.log("\n检查：");
check(old.msgsPrefix && nu.msgsPrefix, "两种模型的 messages 数组都只在末尾追加（去掉 cache_control 后逐条比较）");
check(!old.sysSame, "sonnet-4-6（不支持中途 system）：中途 system 消息被合并进顶部 system 字段 -> system 被改写，前缀缓存失效");
check(!old.toolsSame, "sonnet-4-6：中途加工具 -> 顶部 tools 列表变化，前缀缓存失效");
check(nu.sysSame, "opus-4-8（支持中途 system）：顶部 system 不变，变更通知以中途 system 消息发送");
check(nu.toolsSame, "opus-4-8：顶部 tools 不变（新工具以 tool_addition 块追加）");
finish();
