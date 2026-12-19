// SPDX-License-Identifier: GPL-3.0-or-later
// 里程碑 5 真实验收（花费、搬家、密钥库、外部程序令牌）的干跑：照 spend-run.ts 的流程走一遍，不联网、不调模型、
// 不读真的密钥文件、不碰你的 ~/.codex、~/.claude、~/.config 和主目录。
// - dsh 换成 m4 的假 dsh（m4-acceptance/stub-acp-agent.ts：真的子进程，说真的 ACP、经代理发模型请求、经 MCP 交汇报），
//   放进一个假的 npm --prefix 目录，和真跑用 OPENDOTS_E2E_DSH_PREFIX 一样走"改条目的启动命令"。
// - DeepSeek 换成本机的假上游：认假密钥，回流式的用量，message.model 照请求里的模型名回（假 dsh 请求的是 deepseek-flash，
//   目录里有这个模型，所以 spend 的 priceRef 应该是 catalog:deepseek/deepseek-flash）。
// - 密钥库切口令模式时用很小的 Argon2 参数（TEST_KDF），不吃 64 MiB；报告里写明。
// - Codex：在只有 lo 的网络命名空间里（入口用 unshare -rn 重新起自己）用真的 codex 命令，CODEX_HOME 是临时目录，
//   模型提供方指到本机的假 Responses 服务（testkit 的 FakeResponses，按脚本回 MCP 工具调用）；没有网络命名空间或没装 codex 时
//   这几项记为没跑。Claude Code：有 SDK 带的 claude 程序、又在网络命名空间里时，用临时的 HOME 和 CLAUDE_CONFIG_DIR 只做
//   mcp add / list / get（不调模型）。
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { DSH_BIN_RELATIVE, DSH_NPM_PACKAGE, DSH_TESTED_VERSION } from "@opendots/adapter-acp";
import { TEST_KDF, TEST_KDF_LIMITS } from "@opendots/server";
import { FakeResponses, noRealCodexBrain, responsesText, type FakeResponsesReply, type FakeResponsesRequest } from "../../src/index.ts";
import { FAKE_PROVIDER, OFFLINE_TOML, providerToml } from "../m5-checks/codex/app-server.ts";
import { runM5Spend, type CodexSetup, type ClaudeSetup, type M5SpendResult } from "./spend-run.ts";
import type { SecretScrubber } from "./spend-checks.ts";

export interface M5SpendDryOptions {
  root: string;
  totalTimeoutMs?: number;
  stepTimeoutMs?: number;
  /** 入口已经把自己放进了只有 lo 的网络命名空间（可以跑真的 codex、claude 程序）。 */
  offline: boolean;
  /** codex 程序；不给用 PATH 里的 codex。 */
  codexBin?: string | null;
  /** SDK 带的 claude 程序；不给或不存在就不跑 Claude 那几项。 */
  claudeBin?: string | null;
  print?: (line: string) => void;
  signal?: AbortSignal;
  scrubber?: SecretScrubber;
}

/** 假上游每次回的用量（像 DeepSeek 那样大部分输入走缓存）。 */
export const DRY_USAGE = { input_tokens: 1200, cache_read_input_tokens: 20_000, cache_creation_input_tokens: 0, output_tokens: 180 } as const;
/** 假 Responses 服务的"密钥"（假的，只在临时目录和子进程环境里）。 */
const FAKE_RESPONSES_KEY = "fake-responses-key-m5-spend";
const STUB_FILE = join(import.meta.dirname, "..", "m4-acceptance", "stub-acp-agent.ts");

interface UpstreamLog {
  requests: { at: string; path: string; key: "fake" | "other" | "none"; model: string | null; status: number }[];
}

/** 本机的假 DeepSeek（Anthropic 兼容接口）：只认假密钥；message.model 照请求回。 */
async function startFakeDeepSeek(fakeKey: string): Promise<{ server: Server; url: string; log: UpstreamLog }> {
  const log: UpstreamLog = { requests: [] };
  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      const raw = req.headers["x-api-key"] ?? (req.headers.authorization ?? "").replace(/^Bearer\s+/i, "");
      const key = typeof raw === "string" ? raw : "";
      const kind = key === "" ? "none" : key === fakeKey ? "fake" : "other";
      const path = (req.url ?? "").split("?")[0]!;
      let model: string | null = null;
      try {
        const b = JSON.parse(Buffer.concat(chunks).toString("utf8")) as { model?: unknown };
        model = typeof b.model === "string" ? b.model : null;
      } catch {
        model = null;
      }
      const done = (status: number) => log.requests.push({ at: new Date().toISOString(), path, key: kind, model, status });
      if (req.method !== "POST" || path !== "/anthropic/v1/messages") {
        res.writeHead(404, { "content-type": "application/json" }).end(JSON.stringify({ type: "error", error: { type: "not_found_error", message: "Not Found" } }));
        return done(404);
      }
      if (kind !== "fake") {
        res.writeHead(401, { "content-type": "application/json" }).end(JSON.stringify({ type: "error", error: { type: "authentication_error", message: "Authentication Fails" } }));
        return done(401);
      }
      const id = `msg_${randomBytes(6).toString("hex")}`;
      const ev = (type: string, data: unknown) => `event: ${type}\ndata: ${JSON.stringify(data)}\n\n`;
      res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
      res.write(ev("message_start", { type: "message_start", message: { id, type: "message", role: "assistant", model: model ?? "deepseek-flash", content: [], usage: { ...DRY_USAGE, output_tokens: 1 } } }));
      res.write(ev("content_block_start", { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } }));
      res.write(ev("content_block_delta", { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "好的。" } }));
      res.write(ev("content_block_stop", { type: "content_block_stop", index: 0 }));
      res.write(ev("message_delta", { type: "message_delta", delta: { stop_reason: "end_turn", stop_sequence: null }, usage: { output_tokens: DRY_USAGE.output_tokens } }));
      res.end(ev("message_stop", { type: "message_stop" }));
      done(200);
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  return { server, url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/anthropic`, log };
}

/** 假的 npm --prefix 目录：node_modules/@deepseek-ai/dsh 里放 m4 的假 dsh（版本号和 OpenDots 测过的一样）。 */
function writeFakeDshPrefix(prefix: string): string {
  const pkgDir = join(prefix, "node_modules", ...DSH_NPM_PACKAGE.split("/"));
  const entry = join(pkgDir, DSH_BIN_RELATIVE);
  mkdirSync(dirname(entry), { recursive: true });
  writeFileSync(join(pkgDir, "package.json"), `${JSON.stringify({ name: DSH_NPM_PACKAGE, version: DSH_TESTED_VERSION, type: "module", bin: { dsh: DSH_BIN_RELATIVE } }, null, 2)}\n`);
  writeFileSync(entry, `#!/usr/bin/env node\n// 干跑的假 dsh（m5 验收，借 m4 的）\nimport { main } from ${JSON.stringify(pathToFileURL(STUB_FILE).href)};\nawait main(process.argv.slice(2));\n`, { mode: 0o755 });
  return prefix;
}

// ---------------- 假 Responses：照提示词调 OpenDots 的工具 ----------------

const inputOf = (body: unknown): Record<string, unknown>[] => {
  const v = (body as { input?: unknown } | null)?.input;
  return Array.isArray(v) ? (v as Record<string, unknown>[]) : [];
};
const textOf = (item: Record<string, unknown>): string =>
  Array.isArray(item.content) ? (item.content as { text?: unknown }[]).map((c) => String(c.text ?? "")).join("") : typeof item.content === "string" ? item.content : "";

/**
 * codex exec 的假模型：提示词里写了 dotId 和要发的那句话（「」里的）。还没调过 OpenDots 的工具就调 opendots_overview，
 * 调过一次就调 opendots_dot_send，调过两次就回一句话收尾。工具按命名空间写法调（mcp__<服务名>）：code mode 的模型上
 * MCP 工具不出现在请求的工具清单里，按命名空间直接调照样调得通（m5-checks V13）。
 */
export function codexExecScript(server: string): (req: FakeResponsesRequest) => FakeResponsesReply {
  return (req) => {
    const inp = inputOf(req.body);
    const users = inp.filter((i) => i.type === "message" && i.role === "user").map(textOf);
    const prompt = users.find((t) => t.includes("[M5·codex]")) ?? "";
    const dotId = /dotId 是 (\S+?)[，,。\s]/.exec(prompt)?.[1] ?? null;
    const line = /「([^」]+)」/.exec(prompt)?.[1] ?? null;
    const calls = inp.filter((i) => i.type === "function_call" && typeof i.name === "string" && i.name.startsWith("opendots_")).length;
    const usage = { input_tokens: 9000, cached_tokens: 8000, output_tokens: 40, reasoning_tokens: 0 };
    // 搬家前的线程那一轮（[M5·thread]）：回一个字
    if (!prompt) return responsesText("好", usage);
    if (!dotId || !line) return responsesText("提示词里没有 dotId 或要发的话", usage);
    const ns = `mcp__${server}`;
    if (calls === 0) return { kind: "ok", items: [{ type: "function_call", namespace: ns, name: "opendots_overview", arguments: "{}" }], usage };
    if (calls === 1) return { kind: "ok", items: [{ type: "function_call", namespace: ns, name: "opendots_dot_send", arguments: JSON.stringify({ dotId, text: line, clientRequestId: `m5-dry-${randomBytes(4).toString("hex")}` }) }], usage };
    return responsesText("已读概况、已发送。能看到的工具：opendots_overview、opendots_dot_send。", usage);
  };
}

/** 干跑的 codex exec 参数：不读 config.toml，模型提供方和断网的开关都用 -c 给。 */
function dryExecOverrides(baseUrl: string, server: string): string[] {
  const p = `model_providers.${FAKE_PROVIDER}`;
  return [
    `model_provider="${FAKE_PROVIDER}"`,
    `model="gpt-6-luna"`,
    `${p}.name="OpenDots fake Responses"`,
    `${p}.base_url="${baseUrl}"`,
    `${p}.wire_api="responses"`,
    `${p}.env_key="OPENDOTS_FAKE_RESPONSES_KEY"`,
    `${p}.request_max_retries=0`,
    `${p}.stream_max_retries=0`,
    `${p}.supports_websockets=false`,
    "check_for_update_on_startup=false",
    "analytics.enabled=false",
    "feedback.enabled=false",
    `otel.exporter="none"`,
    `otel.trace_exporter="none"`,
    `otel.metrics_exporter="none"`,
    "features.plugins=false",
    // 假模型在首个响应中立即调用工具，必须先完成 MCP 握手。
    `mcp_servers.${server}.required=true`,
    `mcp_servers.${server}.startup_timeout_sec=60`,
  ];
}

export async function runDryM5Spend(opts: M5SpendDryOptions): Promise<M5SpendResult> {
  const root = opts.root;
  const fakeKey = `sk-dry-${randomBytes(16).toString("hex")}`;
  const keyFile = join(root, "fake-secrets", "deepseek.key");
  mkdirSync(dirname(keyFile), { recursive: true, mode: 0o700 });
  writeFileSync(keyFile, `${fakeKey}\n`, { mode: 0o600 });
  const home = join(root, "home");
  const tmp = join(root, "tmp");
  for (const d of [home, tmp]) mkdirSync(d, { recursive: true, mode: 0o700 });
  const dshPrefix = writeFakeDshPrefix(join(root, "fake-dsh"));
  const up = await startFakeDeepSeek(fakeKey);
  const serverName = "opendots";
  const responses = await FakeResponses.start(codexExecScript(serverName));

  const codexBin = opts.codexBin ?? "codex";
  let codex: CodexSetup | { skip: string };
  if (!opts.offline) codex = { skip: "不在只有 lo 的网络命名空间里（unshare -rn 用不了，或者设了 OPENDOTS_E2E_M5_NO_NETNS=1）：不跑真的 codex 程序" };
  else {
    // 临时的 CODEX_HOME：app-server（thread/start、thread/resume）读 config.toml，codex exec 用 --ignore-user-config 加 -c
    const chHome = join(root, "codex-home", "home");
    const codexHome = join(chHome, ".codex");
    mkdirSync(codexHome, { recursive: true, mode: 0o700 });
    writeFileSync(join(codexHome, "config.toml"), [`model = "gpt-6-luna"`, `model_provider = "${FAKE_PROVIDER}"`, OFFLINE_TOML, providerToml(responses.baseUrl), "[features]", "plugins = false", ""].join("\n"), { mode: 0o600 });
    const env = { PATH: process.env.PATH ?? "/usr/local/bin:/usr/bin:/bin", HOME: chHome, CODEX_HOME: codexHome, TMPDIR: tmp, LANG: "C.UTF-8", OPENDOTS_FAKE_RESPONSES_KEY: FAKE_RESPONSES_KEY };
    codex = {
      bin: codexBin,
      codexHome,
      cliEnv: env,
      threadBaseEnv: { PATH: env.PATH, HOME: chHome, LANG: "C.UTF-8", OPENDOTS_FAKE_RESPONSES_KEY: FAKE_RESPONSES_KEY },
      execArgs: ["--ignore-user-config", ...dryExecOverrides(responses.baseUrl, serverName).flatMap((c) => ["-c", c])],
      threadTurn: true,
      execTimeoutMs: 120_000,
      real: false,
    };
  }
  const claudeBin = opts.claudeBin ?? null;
  let claude: ClaudeSetup | { skip: string };
  if (!claudeBin || !existsSync(claudeBin)) claude = { skip: `没有 claude 程序（OPENDOTS_E2E_CLAUDE_BIN 没设，默认的 ${claudeBin ?? "（无）"} 也不存在）` };
  else if (!opts.offline) claude = { skip: "不在只有 lo 的网络命名空间里：干跑不跑真的 claude 程序" };
  else claude = { bin: claudeBin, timeoutMs: 60_000 };

  try {
    return await runM5Spend({
      mode: "dry",
      root,
      keyFile,
      hostEnv: { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: home, LANG: "C.UTF-8" },
      totalTimeoutMs: opts.totalTimeoutMs ?? 300_000,
      stepTimeoutMs: opts.stepTimeoutMs ?? 60_000,
      maxCostUsd: 0.5,
      dshPrefix,
      model: null,
      reasoning: null,
      upstreamUrl: up.url,
      kdf: { params: TEST_KDF, limits: TEST_KDF_LIMITS },
      codex,
      claude,
      keepData: false,
      app: {
        // 干跑不联网：注册表之类的请求一律失败；npm 不该被调用
        fetch: async () => {
          throw new Error("干跑不联网");
        },
        npm: { command: "/bin/false", args: [] },
        executor: { backoff: () => 0 },
        // 干跑不起真的 codex 当 Dot 大脑：后台的 dotToolCheck 不跑（Codex 线程的核对另外直接开，见 spend-codex.ts）
        dotBrains: { codex: noRealCodexBrain() },
      },
      extraChecks: (check) => {
        const r = up.log.requests;
        check("干跑：假上游收到了带假密钥的模型请求（代理换上了密钥库里的密钥）", r.some((x) => x.key === "fake" && x.status === 200), { observed: r.length });
        check("干跑：假上游没收到代理令牌或别的密钥", r.every((x) => x.key === "fake"), { observed: r.filter((x) => x.key !== "fake") });
        check("干跑：假上游收到的模型名都是 deepseek-flash（假 dsh 请求的）", r.length > 0 && r.every((x) => x.model === "deepseek-flash"), { observed: [...new Set(r.map((x) => x.model))] });
        if (!("skip" in codex)) {
          const reqs = responses.requests.filter((q) => q.path.endsWith("/responses"));
          check("干跑：假 Responses 服务收到了 codex exec 的模型请求", reqs.length > 0, { observed: reqs.length });
        }
      },
      extraReport: () => ({
        dry: {
          argon2: "干跑用很小的 Argon2 参数（TEST_KDF），解锁耗时不代表真实参数",
          upstream: { requests: up.log.requests.length, models: [...new Set(up.log.requests.map((x) => x.model))] },
          fakeResponses: { requests: responses.requests.length },
        },
      }),
      ...(opts.print ? { print: opts.print } : {}),
      ...(opts.signal ? { signal: opts.signal } : {}),
      ...(opts.scrubber ? { scrubber: opts.scrubber } : {}),
    });
  } finally {
    up.server.closeAllConnections();
    await new Promise<void>((r) => up.server.close(() => r()));
    await responses.stop().catch(() => {});
    // 假密钥只是假的，也不留
    rmSync(dirname(keyFile), { recursive: true, force: true });
  }
}
