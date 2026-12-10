// SPDX-License-Identifier: GPL-3.0-or-later
// 真 SDK + 自带 CLI + 仅回环假 Messages API；不访问真实模型。
// 默认核对基线 0.3.326 / 2.1.326；更新组合必须显式给出两个预期版本。
// OPENDOTS_CLAUDE_SDK_DIR 与其他 real-sdk 测试相同。不伪造 classifier 的放行响应：
// 自定义 API 下需要服务端 classifier 的操作应拒绝，不能据此声称测过真实分类器决定。
// 成功搜索必须走假 API tool_use -> CLI auto/PreToolUse -> SDK MCP -> RunnerSession 执行器，
// 只替换文件快照读取器；不直接调用 hook 或 MCP handler，不额外添加许可或伪造分类器结果。
// 平台三个只读搜索使用生产配置的精确原生许可，其他操作仍由 auto 决定。
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { describe, expect, it } from "vitest";
import { LOCAL_SEARCH_TOOLS, localSearchToolName } from "../src/local-search-mcp.ts";
import { nativeAutoVersionProblem } from "../src/native-auto-compat.ts";
import type { SearchSnapshot, SearchSnapshotReader } from "../src/local-search.ts";
import type { RunnerAgentEvent } from "../src/protocol.ts";
import type { SdkHookOutput, SdkModule, SdkOptions, SdkZod } from "../src/sdk-types.ts";
import { RunnerSession } from "../src/session.ts";
import { openParams } from "./replay.ts";
import { startFakeApi, startFakeMcp } from "./real-sdk/fake-api.ts";
import { realSdkEntry } from "./real-sdk/sdk-entry.ts";
import { bounded, spawnTestTree } from "./real-sdk/process-tree.ts";

const SDK_ENTRY = realSdkEntry();
const SDK_OPT_IN = process.env.OPENDOTS_CLAUDE_SDK_DIR !== undefined;
const TOKEN = "opendots-auto-local-fake-key";
const ISOLATED = process.env.OPENDOTS_CLAUDE_AUTO_ISOLATED === "1";
const EXPECTED_SDK = process.env.OPENDOTS_CLAUDE_EXPECTED_SDK_VERSION ?? "0.3.326";
const EXPECTED_CLI = process.env.OPENDOTS_CLAUDE_EXPECTED_CLI_VERSION ?? "2.1.326";

function isolatedEnv(home: string): Record<string, string> {
  const temporary = path.join(home, "tmp");
  fs.mkdirSync(temporary, { recursive: true });
  const env: Record<string, string> = { HOME: home, USERPROFILE: home, LANG: "C.UTF-8", TMP: temporary, TEMP: temporary, TMPDIR: temporary,
    XDG_CACHE_HOME: path.join(home, "cache"), APPDATA: path.join(home, "AppData", "Roaming"), LOCALAPPDATA: path.join(home, "AppData", "Local") };
  if (process.platform === "win32") {
    const systemRoot = process.env.SystemRoot ?? "C:\\Windows";
    env.SystemRoot = systemRoot;
    env.WINDIR = systemRoot;
    env.ComSpec = path.join(systemRoot, "System32", "cmd.exe");
    env.PATH = [path.dirname(process.execPath), path.join(systemRoot, "System32"), path.join(systemRoot, "System32", "WindowsPowerShell", "v1.0")].join(path.delimiter);
  } else env.PATH = `${path.dirname(process.execPath)}:/usr/local/bin:/usr/bin:/bin`;
  return env;
}

// SDK 自身也在这个新进程里加载；仅给 CLI options.env 不能隔离 SDK 宿主。
describe.skipIf(!SDK_OPT_IN || ISOLATED)("真 SDK auto 隔离宿主", () => {
  it("在无凭据、无代理的临时 HOME 子进程中执行全部兼容用例", async () => {
    expect(SDK_ENTRY, "已显式设置 OPENDOTS_CLAUDE_SDK_DIR，但目录中未找到 Claude SDK sdk.mjs；不能以跳过冒充兼容成功").not.toBeNull();
    expect(process.env.OPENDOTS_CLAUDE_EXPECTED_SDK_VERSION === undefined, "覆盖版本时必须同时指定预期 SDK 与 CLI 版本").toBe(process.env.OPENDOTS_CLAUDE_EXPECTED_CLI_VERSION === undefined);
    expect(nativeAutoVersionProblem({ sdkVersion: EXPECTED_SDK, cliVersion: EXPECTED_CLI }), "预期组合必须处于生产兼容范围内").toBeNull();
    const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "od-auto-host-")));
    const repo = fileURLToPath(new URL("../../../", import.meta.url));
    const test = fileURLToPath(import.meta.url);
    const env = { ...isolatedEnv(home), OPENDOTS_CLAUDE_AUTO_ISOLATED: "1", OPENDOTS_CLAUDE_AUTO_ROOT: home, OPENDOTS_CLAUDE_SDK_DIR: path.dirname(SDK_ENTRY!),
      OPENDOTS_CLAUDE_EXPECTED_SDK_VERSION: EXPECTED_SDK, OPENDOTS_CLAUDE_EXPECTED_CLI_VERSION: EXPECTED_CLI, NO_COLOR: "1", FORCE_COLOR: "0" };
    let tree: Awaited<ReturnType<typeof spawnTestTree>> | undefined;
    let output = "";
    try {
      // Windows 首次可编译既有 odjob；编译和启动失败也走本函数 finally 清理 HOME。
      tree = await spawnTestTree({ argv: [process.execPath, path.join(repo, "node_modules", "vitest", "vitest.mjs"), "run", test, "--maxWorkers=1"], cwd: repo, env, dataDir: home });
      tree.child.stdout.on("data", (chunk: Buffer) => { output = (output + chunk.toString("utf8")).slice(-40_000); });
      tree.child.stderr.on("data", (chunk: Buffer) => { output = (output + chunk.toString("utf8")).slice(-40_000); });
      // 明确的 watchdog 早于 vitest 的用例上限；超时会进入本函数 finally 收掉整个进程树。
      const code = await bounded(tree.exited, 600_000, "真 SDK auto 兼容子进程");
      process.stdout.write(output);
      expect(code, output).toBe(0);
      expect(output, "不能以整组跳过冒充真实兼容成功\n" + output).toMatch(/Tests\s+16 passed/);
    } finally {
      try { await tree?.terminate(); }
      finally {
        tree?.child.stdout.destroy(); tree?.child.stderr.destroy();
        fs.rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
      }
    }
  }, 900_000); // 包括 Windows 首次最多 180 秒的 odjob 编译；watchdog 仍是 600 秒。
});

async function until<T>(read: () => T | undefined, label: string, diagnostics: () => string = () => ""): Promise<T> {
  const end = Date.now() + 60_000;
  for (;;) {
    const value = read();
    if (value !== undefined) return value;
    if (Date.now() >= end) throw new Error(`等待 ${label} 超时：${diagnostics()}`);
    await new Promise<void>((resolve) => setTimeout(resolve, 20));
  }
}

interface HeldCall { release(): void }

async function harness(options: { network?: boolean; externalMcp?: boolean; holdMcp?: boolean; reader?: SearchSnapshotReader; hookFailure?: "throw" | "invalid";
  initializationFault?: { field: "hooks_applied" | "hook_on_failure_supported" | "mcp_servers_applied"; value: false | undefined } } = {}) {
  const entry = SDK_ENTRY!;
  const metadata = JSON.parse(fs.readFileSync(path.join(path.dirname(entry), "package.json"), "utf8")) as { version?: string };
  expect(metadata.version, "实际 SDK 必须精确匹配显式预期版本，不能以其他安装冒充").toBe(EXPECTED_SDK);
  const actual = await import(pathToFileURL(entry).href) as SdkModule;
  const zodEntry = createRequire(pathToFileURL(entry)).resolve("zod/v4");
  const { z } = await import(pathToFileURL(zodEntry).href) as { z: SdkZod };
  // 外层宿主收尾也能清理 session.close 卡住或子进程被 watchdog 结束后的残留目录。
  const root = fs.realpathSync(fs.mkdtempSync(path.join(process.env.OPENDOTS_CLAUDE_AUTO_ROOT ?? os.tmpdir(), "od-auto-sdk-")));
  const home = path.join(root, "home"), work = path.join(root, "work"), tmpDir = path.join(root, "tmp"), stateDir = path.join(root, "state");
  for (const dir of [home, work, tmpDir, stateDir]) fs.mkdirSync(dir);
  const env: Record<string, string> = { ...isolatedEnv(home), TMPDIR: tmpDir, TMP: tmpDir, TEMP: tmpDir };
  // 白名单从零拼，不继承模型凭据、代理、NODE_OPTIONS、用户配置或外部 MCP。
  const api = await startFakeApi({ apiKey: TOKEN });
  const mcp = options.externalMcp ? await startFakeMcp(TOKEN) : undefined;
  const events: RunnerAgentEvent[] = [];
  const hooks: { tool: string; result: SdkHookOutput }[] = [];
  const mcpInputs: Record<string, unknown>[] = [];
  const held: HeldCall[] = [];
  const reads: unknown[] = [];
  let stderr = "";
  let queryOptions: SdkOptions | undefined;
  const sdk: SdkModule = {
    ...actual,
    loadZod: async () => z,
    tool: (name, description, schema, handler, extras) => actual.tool!(name, description, schema, async (input, extra) => {
      mcpInputs.push(input);
      if (options.holdMcp) await new Promise<void>((release) => { held.push({ release }); });
      return handler(input, extra);
    }, extras),
    query: (args) => {
      queryOptions = args.options;
      // 仅旁观返回值；原始 hook 的判断与返回值完整交还 CLI。
      const pre = args.options.hooks!.PreToolUse![0]!.hooks[0]!;
      args.options.hooks!.PreToolUse![0]!.hooks[0] = async (raw, id, opts) => {
        if (options.hookFailure === "throw") throw new Error("opendots-test-hook-failure");
        if (options.hookFailure === "invalid") return { hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "invalid-test-decision" } } as unknown as SdkHookOutput;
        const result = await pre(raw, id, opts);
        hooks.push({ tool: String(raw.tool_name), result });
        return result;
      };
      const query = actual.query(args);
      const init = query.initializationResult.bind(query);
      query.initializationResult = async () => {
        const response = await init();
        expect(response.claude_code_version, "实际 CLI 必须精确匹配显式预期版本").toBe(EXPECTED_CLI);
        expect(nativeAutoVersionProblem({ sdkVersion: metadata.version ?? null, cliVersion: typeof response.claude_code_version === "string" ? response.claude_code_version : null }), "实际组合必须通过生产兼容准入").toBeNull();
        const receipt = `实际初始化能力回执 ${JSON.stringify({ hooks_applied: response.hooks_applied, hook_on_failure_supported: response.hook_on_failure_supported, mcp_servers_applied: response.mcp_servers_applied })}`;
        expect(response.hooks_applied, receipt).toBe(true);
        expect(response.hook_on_failure_supported, receipt).toBe(true);
        if (options.externalMcp) expect(response.mcp_servers_applied, receipt).toBe(true);
        else expect(response.mcp_servers_applied, "只有 SDK 进程内服务时没有外部 MCP 回执").toBeUndefined();
        // 故障注入只删减真实握手回执，不伪造升级版本或可用能力。
        return options.initializationFault ? { ...response, [options.initializationFault.field]: options.initializationFault.value } : response;
      };
      return query;
    },
  };
  const reader: SearchSnapshotReader = async (request, signal) => {
    reads.push(request);
    if (options.reader) return options.reader(request, signal);
    return { entries: [{ path: path.join(work, "SDK-MCP-PERMIT-ARRIVED.txt"), directory: false, text: "needle" }], skipped: 0, truncated: false };
  };
  const session = new RunnerSession({ sdk, executablePath: null, isRoot: typeof process.getuid === "function" && process.getuid() === 0,
    sink: { event: (event) => events.push(event), output: () => {}, log: () => {} },
    exit: (code) => { stderr += `runner exit ${code}\n`; }, stderr: (data) => { stderr = (stderr + data).slice(-12_000); }, searchSnapshot: reader });
  const diagnostics = () => JSON.stringify({ events: events.slice(-8), hooks, mcpInputs, reads, stderr });
  const requests = () => events.flatMap((event) => event.type === "request.updated" ? [event.request] : []);
  const stop = async () => {
    for (const pending of held) pending.release();
    try { await bounded(session.close(), 10_000, "关闭真 SDK 会话"); }
    finally {
      try { await Promise.all([bounded(api.close(), 5_000, "关闭本地假 API"), bounded(mcp?.close() ?? Promise.resolve(), 5_000, "关闭本地假 MCP")]); }
      finally { fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); }
    }
  };
  try {
    await session.open(openParams({ nativeAutoReview: true, preset: options.network ? "full_access" : "workspace_write", network: options.network ?? false,
      cwd: work, env, denyRead: [], tmpDir, stateDir, mcpServers: mcp ? [{ name: "opendots", url: mcp.url, bearerToken: TOKEN }] : [], model: null, sessionId: randomUUID(), configDir: path.join(stateDir, "claude"),
      modelApi: { baseUrl: `${api.url}/p/rt:claude`, token: TOKEN } }));
    expect(api.requests, "启动核对不能发送模型请求").toEqual([]);
    expect(queryOptions!.permissionMode).toBe("auto");
    expect(queryOptions!.allowDangerouslySkipPermissions).toBeUndefined();
    expect(queryOptions!.allowedTools).toEqual([...(mcp ? ["mcp__opendots__submit_report"] : []), ...(options.network ? [] : LOCAL_SEARCH_TOOLS.map(localSearchToolName))]);
    expect(queryOptions!.hooks!.PreToolUse![0]!.onFailure).toBe("block");
    expect(queryOptions!.hooks!.PermissionDenied![0]!.onFailure).toBe("block");
  } catch (error) {
    await stop();
    if (options.initializationFault) {
      expect(api.requests, "能力未确认前不能发送静默探针或模型请求").toEqual([]);
      expect(reads).toEqual([]); expect(mcpInputs).toEqual([]);
      expect(events.some((event) => event.type === "session.updated" && event.status === "ready")).toBe(false);
    }
    throw new Error(`真 SDK 原生 auto 初始化失败：${String(error)}\n${diagnostics()}`);
  }
  const start = (tool: string, input: Record<string, unknown>, turnId = "turn-1") => {
    session.turnStart({ turnId, uuid: randomUUID(), text: `[[tool:${tool} ${JSON.stringify(input)}]]` });
  };
  const terminal = (turnId = "turn-1") => until(() => events.find((event) => event.type === "turn.terminal" && event.turnId === turnId), "轮次终结", diagnostics);
  return { api, mcp, session, work, home, events, hooks, mcpInputs, held, reads, start, terminal, requests, stop, diagnostics };
}

describe.skipIf(!SDK_ENTRY || !ISOLATED)("真 SDK 原生 auto 到本地 MCP（无真实模型）", () => {
  it.each((["hooks_applied", "hook_on_failure_supported", "mcp_servers_applied"] as const).flatMap((field) =>
    ([false, undefined] as const).map((value) => ({ field, value })),
  ))("真实 SDK 握手后 $field=$value 时拒绝启动，不发业务请求", async (initializationFault) => {
    await expect(harness({ externalMcp: true, initializationFault })).rejects.toThrow(initializationFault.field);
  }, 120_000);

  it("外部 HTTP MCP 提供真实应用回执，且可与进程内搜索共同完成零模型核对", async () => {
    const h = await harness({ externalMcp: true });
    try {
      expect(h.mcp!.methods).toContain("initialize");
      expect(h.mcp!.methods).toContain("tools/list");
      expect(h.mcp!.unauthorized).toBe(0);
      expect(h.api.requests).toEqual([]);
    } finally { await h.stop(); }
  }, 120_000);

  it.each(LOCAL_SEARCH_TOOLS)("%s 原生别名在 auto 下经 PreToolUse 把一次性 permit 传至真实 SDK MCP", async (tool) => {
    const h = await harness();
    try {
      const input = { ...(tool === "Grep" ? { pattern: "needle" } : tool === "Glob" ? { pattern: "*.txt" } : {}), path: h.work };
      h.start(tool, input);
      await h.terminal();
      expect(h.reads, h.diagnostics()).toHaveLength(1);
      expect(h.mcpInputs, h.diagnostics()).toHaveLength(1);
      expect(h.mcpInputs[0]).toMatchObject({ ...input, __opendots_search_permit: expect.any(String) });
      expect(h.hooks.find((hook) => hook.tool === localSearchToolName(tool))?.result.hookSpecificOutput).toMatchObject({ updatedInput: h.mcpInputs[0] });
      expect(h.hooks.every((hook) => !hook.result.hookSpecificOutput || !("permissionDecision" in hook.result.hookSpecificOutput))).toBe(true);
      expect(JSON.stringify(h.api.requests)).toContain("SDK-MCP-PERMIT-ARRIVED.txt");
      expect(h.api.requests.every((request) => request.keyOk)).toBe(true);
      expect(h.requests().some((request) => request.status === "pending")).toBe(false);
    } finally { await h.stop(); }
  }, 120_000);

  it.each(["throw", "invalid"] as const)("权限 hook %s 时原生许可也不能继续进入 MCP", async (hookFailure) => {
    const h = await harness({ hookFailure });
    try {
      h.start("Grep", { pattern: "needle", path: h.work });
      await h.terminal();
      expect(h.mcpInputs, h.diagnostics()).toEqual([]);
      expect(h.reads, h.diagnostics()).toEqual([]);
      expect(JSON.stringify(h.api.requests), h.diagnostics()).toMatch(/hook|blocked|failure|validation/i);
      expect(h.requests().some((request) => request.status === "pending")).toBe(false);
    } finally { await h.stop(); }
  }, 120_000);

  it("平台越界根的 PreToolUse 拒绝带理由，不进入 MCP", async () => {
    const h = await harness();
    try {
      h.start("Grep", { pattern: "needle", path: h.home });
      await h.terminal();
      expect(h.reads).toEqual([]); expect(h.mcpInputs).toEqual([]);
      expect(h.requests()).toContainEqual(expect.objectContaining({ status: "resolved", nativeReview: { source: "platform", decision: "deny", reason: expect.stringContaining("只允许工作目录") } }));
      expect(h.requests().some((request) => request.status === "pending")).toBe(false);
    } finally { await h.stop(); }
  }, 120_000);

  it("平台允许的工作区外 Write 仍由原生 auto 拒绝并保留分类器不可用的理由", async () => {
    const h = await harness({ network: true });
    try {
      const target = path.join(h.home, "must-not-exist.txt");
      h.start("Write", { file_path: target, content: "must not be written" });
      await h.terminal();
      expect(fs.existsSync(target), h.diagnostics()).toBe(false);
      expect(h.hooks.find((hook) => hook.tool === "Write")?.result).toEqual({});
      expect(h.requests(), h.diagnostics()).toContainEqual(expect.objectContaining({ status: "resolved", nativeReview: { source: "native_claude", decision: "deny", reason: expect.stringMatching(/classifier|safety check|unavailable|auto mode/i) } }));
      expect(h.requests().some((request) => request.status === "pending")).toBe(false);
    } finally { await h.stop(); }
  }, 120_000);

  it("CLI 已传入 MCP 但尚未执行时中断，permit 失效且不读取快照", async () => {
    const h = await harness({ holdMcp: true });
    try {
      h.start("Grep", { pattern: "needle", path: h.work });
      await until(() => h.held[0], "真实 SDK MCP 调用", h.diagnostics);
      const stopping = h.session.interrupt({ turnId: "turn-1" });
      h.held[0]!.release();
      await stopping; await h.terminal();
      expect(h.reads, h.diagnostics()).toEqual([]);
      expect(JSON.stringify(h.api.requests)).not.toContain("SDK-MCP-PERMIT-ARRIVED.txt");
    } finally { await h.stop(); }
  }, 120_000);

  it("MCP 执行中的中断取消真实调用，不返回扫描内容", async () => {
    let started = false, cancelled = false;
    const reader: SearchSnapshotReader = async (_request, signal): Promise<SearchSnapshot> => new Promise((_resolve, reject) => {
      started = true;
      const cancel = () => { cancelled = true; reject(new Error("真实 MCP 搜索已取消")); };
      if (signal!.aborted) cancel(); else signal!.addEventListener("abort", cancel, { once: true });
    });
    const h = await harness({ reader });
    try {
      h.start("Grep", { pattern: "needle", path: h.work });
      await until(() => started ? true : undefined, "扫描开始", h.diagnostics);
      await h.session.interrupt({ turnId: "turn-1" });
      await h.terminal();
      expect(cancelled, h.diagnostics()).toBe(true);
      expect(JSON.stringify(h.api.requests)).not.toContain("SDK-MCP-PERMIT-ARRIVED.txt");
    } finally { await h.stop(); }
  }, 120_000);
});
