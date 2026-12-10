// SPDX-License-Identifier: GPL-3.0-or-later
// 场景 128、156（m5-spec 12.4，G2：跨块场景）共用的小工具。
// - 本机的假模型接口（上游）：Claude Dot 经平台的模型接口代理调它，回 Anthropic 格式的用量；不联网、不调模型。
// - Claude 大脑的 Dot，条目的上游指向假上游、填了单价（花费是确定的数）。
// - 假 runner 里的"一次模型请求"：发给平台代理（带 Dot 的代理令牌）。被挡住时照 CLI 的样子拼出这一段的 result
//   （V29："API Error: 402 opendots_budget_cap: …"、is_error、terminal_reason api_error、api_error_status 402），
//   交给真的 runner 的 resultOutcome 认，认出来的失败原样交给假 runner 结束这一轮。这样"驱动报 budget"走的是真的认法。
// - 搬家（场景 156）：数据目录服务的 DataDirContext，配置目录放在场景根目录下（不碰真的 ~/.config，也不另开系统临时目录）；
//   网页搬家走完以后，照 main.ts 的循环在新数据目录上接着起服务。
// - 假 Claude runner 的会话记录按工作目录存（像真的 CLI：`<配置目录>/projects/<工作目录>/<会话>.jsonl`），换了工作目录就恢复不了。
// 不改 testkit/src 下的共享外壳（另一个执行者在改），需要的都在这里。
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CLAUDE_RUNTIME_ID, type ModelPrice } from "@opendots/contracts";
import type { OpenDotsOptions } from "@opendots/server";
import { expect } from "vitest";
import { resultOutcome, type TurnOutcome } from "../../claude-runner/src/map.ts";
import type { SdkResultMessage } from "../../claude-runner/src/sdk-types.ts";
import type { RestartRequest } from "../../server/src/app.ts";
import type { DataDirContext } from "../../server/src/runtime/data-dir/service.ts";
import { FakeClaudeRunner, ManualClock, Scenario, type FakeClaudeDotSession, type FakeClaudeRunnerOptions, type ScenarioOptions } from "../src/index.ts";
import { ANTHROPIC_KEY, ANTHROPIC_SECRET, claudeApp, createClaudeDot, settleAll, type ClaudeDotScenario } from "./m5-b-claude-dot-helpers.ts";
import { startAt } from "./m5-e2-move-helpers.ts";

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

// ---------- 搬家（场景 156） ----------

export interface RelocationContext {
  /** 交给 OpenDotsOptions.dataDirContext（同一个对象，服务每次用都现读 configDir）。 */
  ctx: DataDirContext;
  /** requestExit 收到的原因。 */
  exits: string[];
  /** 场景建好以后调：配置目录（指针、搬家记录）放到场景根目录下。 */
  bind(sc: Scenario): void;
}

/**
 * 数据目录服务的上下文。场景根目录要等场景建好才知道，所以先给一个不存在的配置目录（启动时只读搬家记录，
 * 目录不在就是没有），建好后 bind 改到 `<场景根目录>/config`；bind 时核对那个临时的位置没被写过。
 * 主密钥不跟数据目录走（像设了 OPENDOTS_MASTER_KEY_FILE）：新服务用场景的同一把（场景根目录不变，位置就不变）。
 */
export function relocationContext(): RelocationContext {
  const unbound = join(tmpdir(), `od-g2-unbound-${randomUUID()}`);
  const exits: string[] = [];
  const ctx: DataDirContext = {
    configDir: unbound,
    source: "default",
    masterKeyFileFor: () => join(ctx.configDir, "unused", "master.key"),
    masterKeyFromEnv: true,
    requestExit: (r) => void exits.push(r),
  };
  return {
    ctx,
    exits,
    bind: (sc) => {
      if (existsSync(unbound)) throw new Error(`场景建好之前有东西写进了临时的配置目录 ${unbound}`);
      ctx.configDir = join(sc.root, "config");
    },
  };
}

export interface Relocated {
  /** 新数据目录上的服务（旧的已经停了，临时目录交给它管）。 */
  sc: Scenario;
  from: string;
  to: string;
  moveId: string;
  request: RestartRequest;
}

/**
 * 网页搬家（第 10.3 节）：搬到 `<场景根目录>/moved`，等搬完；旧服务停下（main.ts 的循环收到 restartRequested 后做的），
 * 在新数据目录上起新服务（app 是给新服务的替换，加上同一个上下文、交过来的主密钥）。
 */
export async function relocate(sc: Scenario, rc: RelocationContext, app: Partial<OpenDotsOptions>): Promise<Relocated> {
  const from = sc.dataDir;
  const to = join(sc.root, "moved");
  // 目标是临时 HOME 的兄弟目录；只接受这个夹具确定产生的用户目录外 ACL 警告。
  const expectedWarnings = process.platform === "win32" ? ["outside_profile"] : [];
  expect(sc.app.dataDirService.check(to).warnings.map((w) => w.code)).toEqual(expectedWarnings);
  const { moveId } = sc.app.dataDirService.startRelocation({ target: to, acceptWarnings: expectedWarnings });
  await sc.app.dataDirService.relocationSettled();
  const request = await sc.app.restartRequested;
  await sc.app.stop();
  const next = await startAt(sc, request.dataDir, { ...app, dataDirContext: rc.ctx, unlockedKey: request.unlockedKey });
  return { sc: next, from, to, moveId, request };
}

// ---------- 假 Claude runner：会话记录按工作目录存 ----------

/**
 * 让假 runner 的会话记录像真的 CLI 一样按工作目录存：恢复时工作目录和开这个会话时的不一样，就找不到（sessionNotFound）。
 * 不改 fake-claude-runner.ts：开会话时先调 dotOpenError（记下这次的工作目录），紧接着同步查 transcripts.has；
 * 会话开好时 dotOpened 记下它的工作目录。
 */
export function claudeTranscriptsByCwd(fake: FakeClaudeRunner): void {
  const where = new Map<string, string>();
  let opening: string | null = null;
  const prev = fake.options.dotOpenError;
  fake.options.dotOpenError = (p) => {
    opening = p.cwd;
    return prev?.(p) ?? null;
  };
  const set = fake.transcripts;
  const has = set.has.bind(set);
  set.has = (id) => has(id) && (opening === null || where.get(id) === opening);
  const opened = fake.dotOpened.bind(fake);
  fake.dotOpened = (s) => {
    if (!where.has(s.nativeThreadId)) where.set(s.nativeThreadId, s.params.cwd);
    opened(s);
  };
}
