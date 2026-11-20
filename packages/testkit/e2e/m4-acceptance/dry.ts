// SPDX-License-Identifier: GPL-3.0-or-later
// 里程碑 4 验收的干跑：照 run.ts 的流程走一遍，但不联网、不装 npm 包、不调用模型、不读真的密钥文件。
// - dsh 换成 stub-acp-agent.ts：真的子进程，经平台的进程管理器起，说真的 ACP（检测、会话、工具调用、权限请求、
//   经 MCP 交汇报、取消、换代后 session/resume），所以走的是真的 adapter-acp、代理、汇报服务、进程管理。
// - runtime.install 换成假的安装：把假 dsh 的入口放进数据目录里 dsh 该在的位置（<数据目录>/acp/deepseek-harness/<版本>/
//   node_modules/@deepseek-ai/dsh/lib/bin.js），装好的启动命令照样经 runtime.install_result 换进条目。
// - DeepSeek 换成本机的假上游（127.0.0.1 上的随机端口）：认密钥文件里的假密钥，回流式的用量；别的密钥回 401。
// 只有真 dsh 才有意义的检查（版本号以外的 dsh 行为）在报告里记为跳过。
import { randomBytes } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { mkdirSync, writeFileSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { DSH_BIN_RELATIVE, DSH_NPM_PACKAGE, DSH_TESTED_VERSION } from "@opendots/adapter-acp";
import type { OpenDotsOptions } from "@opendots/server";
import { noRealCodexBrain } from "../../src/index.ts";
import { DSH_ID, runM4Acceptance, type M4Result, type Scrubber } from "./run.ts";

export interface M4DryOptions {
  /** 临时根目录（调用方建、调用方删）。 */
  root: string;
  totalTimeoutMs?: number;
  print?: (line: string) => void;
  signal?: AbortSignal;
  scrubber?: Scrubber;
}

export interface M4DryResult extends M4Result {
  keyFile: string;
}

/** 假上游每次回的用量（像 DeepSeek 那样大部分输入走缓存）。 */
export const DRY_USAGE = { input_tokens: 1200, cache_read_input_tokens: 20_000, cache_creation_input_tokens: 0, output_tokens: 180 } as const;

const STUB_FILE = join(import.meta.dirname, "stub-acp-agent.ts");
type Bindings = NonNullable<OpenDotsOptions["runtimeBindings"]>;

interface UpstreamLog {
  /** 收到的请求：路径、密钥是哪一种（不记密钥本身）、回的状态码。 */
  requests: { at: string; method: string; path: string; key: "fake" | "invalid" | "other" | "none"; status: number }[];
}

/** 本机的假 DeepSeek（Anthropic 兼容接口）：只认假密钥。 */
async function startFakeUpstream(fakeKey: string): Promise<{ server: Server; url: string; log: UpstreamLog }> {
  const log: UpstreamLog = { requests: [] };
  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      const raw = req.headers["x-api-key"] ?? (req.headers.authorization ?? "").replace(/^Bearer\s+/i, "");
      const key = typeof raw === "string" ? raw : "";
      const kind = key === "" ? "none" : key === fakeKey ? "fake" : key.startsWith("sk-opendots-m4-invalid-") ? "invalid" : "other";
      const path = (req.url ?? "").split("?")[0]!;
      const done = (status: number) => log.requests.push({ at: new Date().toISOString(), method: req.method ?? "", path, key: kind, status });
      if (req.method !== "POST" || path !== "/anthropic/v1/messages") {
        res.writeHead(404, { "content-type": "application/json" }).end(JSON.stringify({ type: "error", error: { type: "not_found_error", message: "Not Found" } }));
        return done(404);
      }
      if (kind !== "fake") {
        res.writeHead(401, { "content-type": "application/json" }).end(JSON.stringify({ type: "error", error: { type: "authentication_error", message: "Authentication Fails, Your api key is invalid" } }));
        return done(401);
      }
      const id = `msg_${randomBytes(6).toString("hex")}`;
      const ev = (type: string, data: unknown) => `event: ${type}\ndata: ${JSON.stringify(data)}\n\n`;
      res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
      res.write(ev("message_start", { type: "message_start", message: { id, type: "message", role: "assistant", model: "deepseek-v4-flash", content: [], usage: { ...DRY_USAGE, output_tokens: 1 } } }));
      res.write(ev("content_block_start", { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } }));
      res.write(ev("content_block_delta", { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "好的。" } }));
      res.write(ev("content_block_stop", { type: "content_block_stop", index: 0 }));
      res.write(ev("message_delta", { type: "message_delta", delta: { stop_reason: "end_turn", stop_sequence: null }, usage: { output_tokens: DRY_USAGE.output_tokens } }));
      res.end(ev("message_stop", { type: "message_stop" }));
      done(200);
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const port = (server.address() as AddressInfo).port;
  return { server, url: `http://127.0.0.1:${port}/anthropic`, log };
}

/** 假的 runtime.install：dsh 的入口放进数据目录（和真的安装一样的位置），别的条目装不了。 */
function fakeInstall(): Bindings["installAcpRuntime"] {
  return async (rt, deps) => {
    if (rt.id !== DSH_ID) return { ok: false, message: "干跑只会装内置的 dsh" };
    const pkgDir = join(deps.dataDir, "acp", "deepseek-harness", DSH_TESTED_VERSION, "node_modules", ...DSH_NPM_PACKAGE.split("/"));
    const entry = join(pkgDir, DSH_BIN_RELATIVE);
    mkdirSync(dirname(entry), { recursive: true });
    writeFileSync(join(pkgDir, "package.json"), `${JSON.stringify({ name: DSH_NPM_PACKAGE, version: DSH_TESTED_VERSION, type: "module", bin: { dsh: DSH_BIN_RELATIVE } }, null, 2)}\n`);
    writeFileSync(entry, `#!/usr/bin/env node\n// 干跑的假 dsh（m4 验收）\nimport { main } from ${JSON.stringify(pathToFileURL(STUB_FILE).href)};\nawait main(process.argv.slice(2));\n`, { mode: 0o755 });
    deps.log(`干跑：假 dsh 放在 ${entry}`);
    return { ok: true, message: `干跑：装好了假的 ${DSH_NPM_PACKAGE}@${DSH_TESTED_VERSION}`, launch: { command: entry } };
  };
}

export async function runDryM4Acceptance(opts: M4DryOptions): Promise<M4DryResult> {
  const fakeKey = `sk-dry-${randomBytes(16).toString("hex")}`;
  const keyFile = join(opts.root, "fake-secrets", "deepseek.key");
  mkdirSync(dirname(keyFile), { recursive: true, mode: 0o700 });
  writeFileSync(keyFile, `${fakeKey}\n`, { mode: 0o600 });
  const home = join(opts.root, "home");
  mkdirSync(home, { recursive: true });
  const up = await startFakeUpstream(fakeKey);
  try {
    const result = await runM4Acceptance({
      mode: "dry",
      root: opts.root,
      keyFile,
      // 不给代理变量：干跑不联网
      hostEnv: { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: home, LANG: "C.UTF-8" },
      totalTimeoutMs: opts.totalTimeoutMs ?? 240_000,
      stepTimeoutMs: 60_000,
      installTimeoutMs: 30_000,
      maxCostUsd: 0.8,
      upstreamUrl: up.url,
      sleepRunMs: 5000,
      app: {
        runtimeBindings: { installAcpRuntime: fakeInstall() },
        // 干跑不联网：注册表之类的请求一律失败；npm 不该被调用
        fetch: async () => {
          throw new Error("干跑不联网");
        },
        npm: { command: "/bin/false", args: [] },
        executor: { backoff: () => 0 },
        // 干跑不起真的 codex：后台的 dotToolCheck 不跑
        dotBrains: { codex: noRealCodexBrain() },
      },
      extraChecks: (_ctx, check) => {
        const r = up.log.requests;
        check("干跑：假上游收到了带假密钥的模型请求（代理换上了密钥库里的密钥）", r.some((x) => x.key === "fake" && x.status === 200), { observed: r.length });
        check("干跑：假上游没收到代理令牌或别的密钥（只有密钥库里的两个密钥）", r.every((x) => x.key === "fake" || x.key === "invalid"), { observed: r.filter((x) => x.key !== "fake" && x.key !== "invalid") });
        check("干跑：无效密钥的请求被上游回了 401", r.some((x) => x.key === "invalid" && x.status === 401), { observed: r.filter((x) => x.key === "invalid") });
        check("干跑：代理转发的路径是上游地址加 /v1/messages", r.every((x) => x.path === "/anthropic/v1/messages"), { observed: [...new Set(r.map((x) => x.path))] });
      },
      extraReport: () => ({ upstream: { requests: up.log.requests.length, byKey: countBy(up.log.requests.map((x) => `${x.key}:${x.status}`)) } }),
      ...(opts.print ? { print: opts.print } : {}),
      ...(opts.signal ? { signal: opts.signal } : {}),
      ...(opts.scrubber ? { scrubber: opts.scrubber } : {}),
    });
    return { ...result, keyFile };
  } finally {
    up.server.closeAllConnections();
    await new Promise<void>((r) => up.server.close(() => r()));
  }
}

function countBy(xs: string[]): Record<string, number> {
  const out: Record<string, number> = {};
  for (const x of xs) out[x] = (out[x] ?? 0) + 1;
  return out;
}
