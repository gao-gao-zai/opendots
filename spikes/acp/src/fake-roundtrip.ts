// SPDX-License-Identifier: GPL-3.0-or-later
// 用同一个 SDK 写一个假 ACP Agent，和客户端在进程内（以及经 ndjson 流）连起来跑一轮。
// 目的：确认 OpenDots 的测试套件能用 SDK 的 agent 端造假 Agent；顺带看几处 SDK 行为：
// 同一会话第二个 prompt、取消、未知 session/update 变体、通知处理是否并发。
// 不调用任何模型。
import * as acp from "@agentclientprotocol/sdk";
import { appendFileSync, mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const logFile = join(here, "..", "logs", "fake-roundtrip.jsonl");
mkdirSync(dirname(logFile), { recursive: true });
writeFileSync(logFile, "");
const t0 = performance.now();
const log = (dir: string, data: unknown) =>
  appendFileSync(logFile, JSON.stringify({ ms: Math.round(performance.now() - t0), dir, data }) + "\n");

// ---------- 假 Agent ----------
function fakeAgent() {
  const running = new Map<string, AbortController>();
  return acp
    .agent({ name: "fake-acp-agent" })
    .onRequest(acp.methods.agent.initialize, () => ({
      protocolVersion: acp.PROTOCOL_VERSION,
      agentInfo: { name: "fake", version: "0.0.0" },
      agentCapabilities: { loadSession: false, mcpCapabilities: { http: true, sse: false } },
      authMethods: [],
    }))
    .onRequest(acp.methods.agent.session.new, () => ({ sessionId: "s-1", configOptions: [] }))
    .onNotification(acp.methods.agent.session.cancel, ({ params }) => {
      running.get(params.sessionId)?.abort();
    })
    .onRequest(acp.methods.agent.session.prompt, async ({ params, client }) => {
      const sid = params.sessionId;
      if (running.has(sid)) throw acp.RequestError.invalidParams(undefined, "a prompt is already in flight");
      const ac = new AbortController();
      running.set(sid, ac);
      try {
        const text = params.prompt.map((b) => (b.type === "text" ? b.text : "")).join("");
        await client.notify(acp.methods.client.session.update, {
          sessionId: sid,
          update: { sessionUpdate: "agent_message_chunk", messageId: "m1", content: { type: "text", text: "hi " } },
        });
        await client.notify(acp.methods.client.session.update, {
          sessionId: sid,
          update: {
            sessionUpdate: "tool_call",
            toolCallId: "t1",
            title: "bash",
            kind: "execute",
            status: "pending",
            rawInput: { command: "ls" },
          },
        });
        // 未知变体：看稳定版客户端怎么处理
        await (client as unknown as { notify(m: string, p: unknown): Promise<void> })
          .notify("session/update", { sessionId: sid, update: { sessionUpdate: "_vendor_thing", x: 1 } })
          .catch((e: unknown) => log("agent-notify-unknown-error", String(e)));
        const perm = await client.request(acp.methods.client.session.requestPermission, {
          sessionId: sid,
          toolCall: { toolCallId: "t1" },
          options: [
            { optionId: "allow-once", name: "Allow once", kind: "allow_once" },
            { optionId: "reject-once", name: "Reject", kind: "reject_once" },
          ],
        });
        log("agent-got-permission", perm);
        if (text.includes("slow")) {
          await new Promise<void>((resolve) => {
            const timer = setTimeout(resolve, 2000);
            ac.signal.addEventListener("abort", () => (clearTimeout(timer), resolve()), { once: true });
          });
        }
        if (ac.signal.aborted) return { stopReason: "cancelled" as const };
        await client.notify(acp.methods.client.session.update, {
          sessionId: sid,
          update: { sessionUpdate: "tool_call_update", toolCallId: "t1", status: "completed" },
        });
        await client.notify(acp.methods.client.session.update, {
          sessionId: sid,
          update: { sessionUpdate: "usage_update", used: 1234, size: 128000 },
        });
        return { stopReason: "end_turn" as const };
      } finally {
        running.delete(sid);
      }
    });
}

// ---------- 客户端 ----------
function opendotsClient(label: string) {
  let pendingPermission: ((r: acp.RequestPermissionResponse) => void) | null = null;
  let inFlightNotifications = 0;
  let maxConcurrent = 0;
  const app = acp
    .client({ name: "opendots-spike" })
    .onNotification(acp.methods.client.session.update, async ({ params }) => {
      inFlightNotifications++;
      maxConcurrent = Math.max(maxConcurrent, inFlightNotifications);
      log(`${label}:update`, params.update);
      await new Promise((r) => setTimeout(r, 20)); // 模拟异步处理，看是否并发
      inFlightNotifications--;
    })
    .onNotification("*", ({ method, params }) => log(`${label}:unhandled-notification`, { method, params }))
    .onRequest(acp.methods.client.session.requestPermission, ({ params }) => {
      log(`${label}:permission`, params);
      return new Promise<acp.RequestPermissionResponse>((resolve) => {
        pendingPermission = resolve;
        // 自动选第一个 allow_once，模拟用户
        setTimeout(() => resolve({ outcome: { outcome: "selected", optionId: "allow-once" } }), 10);
      });
    });
  return { app, stats: () => ({ maxConcurrent }), cancelPermission: () => pendingPermission?.({ outcome: { outcome: "cancelled" } }) };
}

async function run(label: string, mode: "direct" | "ndjson") {
  const c = opendotsClient(label);
  let conn: acp.ClientConnection;
  if (mode === "direct") {
    conn = c.app.connect(fakeAgent());
  } else {
    const a2c = new TransformStream<Uint8Array, Uint8Array>();
    const c2a = new TransformStream<Uint8Array, Uint8Array>();
    fakeAgent().connect(acp.ndJsonStream(a2c.writable, c2a.readable));
    conn = c.app.connect(acp.ndJsonStream(c2a.writable, a2c.readable));
  }
  const agent = conn.agent;
  const init = await agent.request(acp.methods.agent.initialize, {
    protocolVersion: acp.PROTOCOL_VERSION,
    clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
    clientInfo: { name: "opendots-spike", version: "0" },
  });
  log(`${label}:initialize`, init);
  const s = await agent.request(acp.methods.agent.session.new, { cwd: "/tmp", mcpServers: [] });
  log(`${label}:session/new`, s);
  const r1 = await agent.request(acp.methods.agent.session.prompt, { sessionId: s.sessionId, prompt: [{ type: "text", text: "hello" }] });
  log(`${label}:prompt1`, r1);
  // 第二个 prompt 在第一个还没结束时送入
  const slow = agent.request(acp.methods.agent.session.prompt, { sessionId: s.sessionId, prompt: [{ type: "text", text: "slow" }] });
  await new Promise((r) => setTimeout(r, 100));
  const second = await agent
    .request(acp.methods.agent.session.prompt, { sessionId: s.sessionId, prompt: [{ type: "text", text: "second" }] })
    .then((v) => ({ ok: v }), (e: unknown) => ({ error: e instanceof acp.RequestError ? { code: e.code, message: e.message, data: e.data } : String(e) }));
  log(`${label}:prompt-while-running`, second);
  await agent.notify(acp.methods.agent.session.cancel, { sessionId: s.sessionId });
  log(`${label}:prompt-slow-after-cancel`, await slow);
  const loadErr = await agent
    .request(acp.methods.agent.session.load, { sessionId: s.sessionId, cwd: "/tmp", mcpServers: [] })
    .then((v) => ({ ok: v }), (e: unknown) => ({ error: e instanceof acp.RequestError ? { code: e.code, message: e.message } : String(e) }));
  log(`${label}:session/load-unsupported`, loadErr);
  log(`${label}:client-stats`, c.stats());
  conn.close();
}

await run("direct", "direct");
await run("ndjson", "ndjson");
console.log(`ok, log at ${logFile}`);
