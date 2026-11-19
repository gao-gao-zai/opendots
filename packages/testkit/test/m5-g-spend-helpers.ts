// SPDX-License-Identifier: GPL-3.0-or-later
// 场景 138（Agent 那一半）、141（m5 G 块）共用：本机的假模型上游（每次请求回固定的用量，不联网、不调模型）、
// Claude Agent 经平台的代理调它、启用内置 Claude 条目（API 密钥、经代理、条目填了单价，钱好算）、闸门。
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { CLAUDE_RUNTIME_ID, type ModelPrice } from "@opendots/contracts";
import type { FakeClaudeRunner, FakeClaudeSession, Scenario } from "../src/index.ts";
import { ANTHROPIC_KEY, ANTHROPIC_SECRET, untilAll, type SpawnResult } from "./m4-claude-helpers.ts";

/** Claude 条目的单价：每百万输入 token 3 美元，别的不要钱。 */
export const AGENT_PRICE: ModelPrice = { inputPerM: 3, outputPerM: 0, cacheReadPerM: 0, cacheWritePerM: 0 };
/** 假上游每次回 10 万输入 token：按条目单价一次 0.3 美元。 */
export const CALL_USD = 0.3;
export const MODEL = "claude-sonnet-4-5";

/** 本机的假 Anthropic 上游：每个请求回同样的用量，记下收到的请求数。 */
export class FakeUpstream {
  readonly server: Server;
  url = "";
  requests = 0;

  private constructor(server: Server) {
    this.server = server;
  }

  static async start(): Promise<FakeUpstream> {
    const up = new FakeUpstream(
      createServer((req, res) => {
        up.requests += 1;
        req.resume();
        req.on("end", () => {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({ model: MODEL, usage: { input_tokens: 100_000, output_tokens: 0 } }));
        });
      }),
    );
    await new Promise<void>((r) => up.server.listen(0, "127.0.0.1", () => r()));
    up.url = `http://127.0.0.1:${(up.server.address() as AddressInfo).port}`;
    return up;
  }

  close(): Promise<void> {
    return new Promise<void>((r) => {
      this.server.close(() => r());
      this.server.closeAllConnections();
    });
  }
}

/** Agent 进程里的一次模型请求：发给平台代理，带代理令牌。返回 HTTP 状态码。 */
export async function callModel(sess: FakeClaudeSession): Promise<number> {
  const api = sess.params.modelApi!;
  const res = await fetch(`${api.baseUrl}/v1/messages`, {
    method: "POST",
    headers: { "x-api-key": api.token, "content-type": "application/json", "anthropic-version": "2023-06-01" },
    body: JSON.stringify({ model: MODEL, max_tokens: 10, messages: [{ role: "user", content: "hi" }] }),
  });
  await res.arrayBuffer();
  return res.status;
}

/** 启用内置 Claude 条目（API 密钥、经代理），上游指向本机的假服务，条目填好单价。 */
export async function enableClaudeViaProxy(sc: Scenario, fake: FakeClaudeRunner, upstreamUrl: string): Promise<void> {
  await sc.putSecret(ANTHROPIC_SECRET, ANTHROPIC_KEY);
  await sc.run("user", {
    type: "runtime.update",
    payload: { runtimeId: CLAUDE_RUNTIME_ID, enabled: true, modelApi: { upstreamUrl, secretName: ANTHROPIC_SECRET, useProxy: true }, price: AGENT_PRICE },
  });
  await untilAll(sc, fake, "Claude 条目可用", () => sc.get("agentRuntimes", CLAUDE_RUNTIME_ID).status.state === "ready");
}

/**
 * Dot 派一个 Claude Agent、你批准，等它开出会话、第一轮跑起来。不用 spawnClaude：它要等假 runner 的脚本都跑完，
 * 这里的脚本停在闸门上等测试推进（脚本停着时只能 settle / waitFor，不能 settleAll）。
 */
export async function spawnHeld(
  sc: Scenario,
  fake: FakeClaudeRunner,
  o: { title: string; workspaceId: string; preset: "read_only" | "workspace_write"; workOrderId?: string },
): Promise<{ agentId: string; turnId: string; sess: FakeClaudeSession }> {
  const spawn = await sc.dotTool<SpawnResult>("agent_spawn", {
    title: o.title,
    brief: `${o.title}。完成后用 submit_report 汇报。`,
    workspaceId: o.workspaceId,
    preset: o.preset,
    agent: "claude",
    ...(o.workOrderId ? { workOrderId: o.workOrderId } : {}),
  });
  if (!spawn.approvalRequestId) throw new Error(`派 Claude Agent 没有要你批准：${JSON.stringify(spawn)}`);
  await sc.run("user", { type: "request.respond", payload: { requestId: spawn.approvalRequestId, by: "user", optionId: "approve", text: null } });
  const sess = await fake.waitSession(spawn.agentId);
  await sc.waitFor(`「${o.title}」第一轮跑起来`, () => sess.turns.length >= 1 && !!sc.get("agents", spawn.agentId).currentTurnId);
  return { agentId: spawn.agentId, turnId: sc.get("agents", spawn.agentId).currentTurnId!, sess };
}

/** 闸门：脚本走到 wait() 停下（reached 兑现），测试 open() 后接着走。 */
export interface Gate {
  reached: Promise<void>;
  open: () => void;
  wait: () => Promise<void>;
}

export function gate(): Gate {
  let hit!: () => void;
  let go!: () => void;
  const reached = new Promise<void>((r) => (hit = r));
  const released = new Promise<void>((r) => (go = r));
  return {
    reached,
    open: () => go(),
    wait: () => {
      hit();
      return released;
    },
  };
}

/** 按真实时间等（代理转发不产生事件，waitFor 等不到）：每 10 毫秒看一次。 */
export async function poll(what: string, cond: () => boolean, timeoutMs = 20_000): Promise<void> {
  const until = Date.now() + timeoutMs;
  while (!cond()) {
    if (Date.now() > until) throw new Error(`等不到：${what}`);
    await new Promise((r) => setTimeout(r, 10));
  }
}
