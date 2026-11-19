// SPDX-License-Identifier: GPL-3.0-or-later
// 场景 128、156（m5-spec 12.4，G2：跨块场景）共用的小工具。
// - 本机的假模型接口（上游）：Claude Dot 经平台的模型接口代理调它，回 Anthropic 格式的用量；不联网、不调模型。
// - Claude 大脑的 Dot，条目的上游指向假上游、填了单价（花费是确定的数）。
// - 假 runner 里的"一次模型请求"：发给平台代理（带 Dot 的代理令牌）。被挡住时照 CLI 的样子拼出这一段的 result
//   （V29："API Error: 402 opendots_budget_cap: …"、is_error、terminal_reason api_error、api_error_status 402），
//   交给真的 runner 的 resultOutcome 认，认出来的失败原样交给假 runner 结束这一轮。这样"驱动报 budget"走的是真的认法。
// 不改 testkit/src 下的共享外壳（另一个执行者在改），需要的都在这里。
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { CLAUDE_RUNTIME_ID, type ModelPrice } from "@opendots/contracts";
import { resultOutcome, type TurnOutcome } from "../../claude-runner/src/map.ts";
import type { SdkResultMessage } from "../../claude-runner/src/sdk-types.ts";
import { FakeClaudeRunner, ManualClock, Scenario, type FakeClaudeDotSession, type FakeClaudeRunnerOptions, type ScenarioOptions } from "../src/index.ts";
import { ANTHROPIC_KEY, ANTHROPIC_SECRET, claudeApp, createClaudeDot, settleAll, type ClaudeDotScenario } from "./m5-b-claude-dot-helpers.ts";

// ---------- 假上游 ----------

export interface FakeUpstream {
  url: string;
  /** 上游收到的请求（路径、带的密钥）。 */
  seen: { url: string; key: string | undefined }[];
  /** 每次请求回的用量（可以改）。 */
  usage: { input_tokens: number; output_tokens: number };
  close(): Promise<void>;
}

/** 本机的假 Anthropic 接口：非流式 JSON，回模型名和用量。 */
export async function fakeUpstream(model = "claude-sonnet-4-5"): Promise<FakeUpstream> {
  const seen: FakeUpstream["seen"] = [];
  const up: FakeUpstream = {
    url: "",
    seen,
    usage: { input_tokens: 100_000, output_tokens: 0 },
    close: async () => {},
  };
  const server: Server = createServer((req, res) => {
    seen.push({ url: req.url ?? "", key: req.headers["x-api-key"] as string | undefined });
    req.resume();
    req.on("end", () => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ id: `msg_${seen.length}`, type: "message", role: "assistant", model, content: [{ type: "text", text: "好的。" }], usage: up.usage }));
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
  up.url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  up.close = () =>
    new Promise<void>((r) => {
      server.close(() => r());
      server.closeAllConnections();
    });
  return up;
}

// ---------- 经代理的 Claude Dot ----------

/** 条目里填的单价：每百万输入 token 2 美元，别的不要钱。假上游默认一次 10 万输入 token：一次请求 0.2 美元。 */
export const PROXY_PRICE: ModelPrice = { inputPerM: 2, outputPerM: 0, cacheReadPerM: 0, cacheWritePerM: 0 };
export const REQUEST_USD = 0.2;

/** 你启用内置的 Claude 条目：API 密钥经代理，上游是本机的假接口，填了单价。 */
export async function enableClaudeViaProxy(sc: Scenario, fake: FakeClaudeRunner, upstreamUrl: string): Promise<void> {
  await sc.putSecret(ANTHROPIC_SECRET, ANTHROPIC_KEY);
  await sc.run("user", {
    type: "runtime.update",
    payload: { runtimeId: CLAUDE_RUNTIME_ID, enabled: true, modelApi: { upstreamUrl, secretName: ANTHROPIC_SECRET, useProxy: true }, price: PROXY_PRICE },
  });
  await sc.waitFor("Claude 条目检测完、可用", () => sc.get("agentRuntimes", CLAUDE_RUNTIME_ID).status.state === "ready");
  await settleAll(sc, fake);
}

/** 一个场景加一个假 Claude runner：条目经代理连本机的假上游，再建一个 Claude 大脑的专业 Dot。 */
export async function claudeDotViaProxy(o: { runner: FakeClaudeRunnerOptions | FakeClaudeRunner; upstreamUrl: string; scenario?: ScenarioOptions; name?: string }): Promise<ClaudeDotScenario> {
  const fake = o.runner instanceof FakeClaudeRunner ? o.runner : new FakeClaudeRunner(o.runner);
  const clock = new ManualClock();
  const base = o.scenario ?? {};
  const app = claudeApp(fake, clock);
  const sc = await Scenario.create({ ...base, dots: [], clock, app: { ...base.app, ...app, runtimeBindings: { ...base.app?.runtimeBindings, ...app.runtimeBindings } } });
  try {
    await enableClaudeViaProxy(sc, fake, o.upstreamUrl);
    const m: ClaudeDotScenario = { sc, fake, clock, dotId: "" };
    m.dotId = await createClaudeDot(m, o.name ?? "克点");
    return m;
  } catch (e) {
    await sc.close().catch(() => {});
    throw e;
  }
}

// ---------- 假 runner 里的一次模型请求 ----------

export interface ProxyReply {
  status: number;
  headers: Headers;
  body: { type?: string; error?: { type?: string; message?: string } } | null;
}

/** Dot 的 Claude 进程里的一次模型请求：发给平台代理，带这一代进程的代理令牌。 */
export async function callModel(s: FakeClaudeDotSession): Promise<ProxyReply> {
  const api = s.params.modelApi;
  if (!api) throw new Error("这个 Dot 会话没有走代理（modelApi 为空）");
  const res = await fetch(`${api.baseUrl}/v1/messages`, {
    method: "POST",
    headers: { "x-api-key": api.token, "content-type": "application/json", "anthropic-version": "2023-06-01" },
    body: JSON.stringify({ model: "claude-sonnet-4-5", max_tokens: 10, messages: [{ role: "user", content: "hi" }] }),
  });
  const text = await res.text();
  let body: ProxyReply["body"] = null;
  try {
    body = JSON.parse(text) as ProxyReply["body"];
  } catch {
    body = null;
  }
  return { status: res.status, headers: res.headers, body };
}

/**
 * CLI 收到这个出错的回应后，这一段的 result 什么样（V29：402 加 x-should-retry: false 只发一次，subtype 仍是 success，
 * is_error、terminal_reason api_error、api_error_status，result 文字 "API Error: <状态码> <消息>"），交给真的 runner 的 resultOutcome 认。
 */
export function cliOutcome(reply: ProxyReply): TurnOutcome {
  const message = reply.body?.error?.message ?? "";
  const r: SdkResultMessage = {
    type: "result",
    subtype: "success",
    is_error: true,
    num_turns: 1,
    result: `API Error: ${reply.status} ${message}`,
    terminal_reason: "api_error",
    api_error_status: reply.status,
    api_error_type: null,
  };
  return resultOutcome(r, null, { auth: "api_key", rateLimitResetsAt: null });
}

/**
 * 一轮里发几次模型请求；被代理挡住时照 CLI 的样子结束这一轮（失败原因用真的 runner 认出来的），返回 "blocked"。
 * 都成功返回 "ok"（这一轮没结束，由调用方接着做）。
 */
export async function requests(s: FakeClaudeDotSession, n: number, log: ProxyReply[]): Promise<"ok" | "blocked"> {
  for (let i = 0; i < n; i++) {
    const r = await callModel(s);
    log.push(r);
    if (r.status !== 200) {
      const out = cliOutcome(r);
      s.endTurn(out.status, out.failure);
      return "blocked";
    }
  }
  return "ok";
}

// ---------- 日期 ----------

/** 平台本地时区的日期（第 6.3 节：日周期按本地时区算）。 */
export function localDate(ms: number): string {
  const d = new Date(ms);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}

/** 本地的明天零点。 */
export function nextLocalMidnight(ms: number): number {
  const d = new Date(ms);
  return new Date(d.getFullYear(), d.getMonth(), d.getDate() + 1).getTime();
}
