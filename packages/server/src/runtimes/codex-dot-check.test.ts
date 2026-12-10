// SPDX-License-Identifier: GPL-3.0-or-later
// Codex 的 dotToolCheck（m5-spec 3.3）：用进程内的假 app-server，不起真的 codex。假 app-server 照 0 核对看到的行为：
// config/read 吃 -c 覆盖；开线程时连上线程配置里的 MCP 地址（带 Bearer）列工具；一轮里把工具按命名空间放进请求体
// （input[0].additional_tools 或顶层 tools），真的 POST 到核对起的假 Responses 服务；回来 function_call 就真的调 MCP 工具，
// 带 function_call_output 再发一次。不联网、不调模型。
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { dotAppServerArgs, dotConfigFingerprint } from "@opendots/adapter-codex";
import { CODEX_RUNTIME_ID, dotToolJsonSchemas, type ManagedChild, type ProcessManager, type SpawnSpec, type TerminateReason } from "@opendots/contracts";
import { afterEach, describe, expect, it } from "vitest";
import {
  DOT_CHECK_PROVIDER,
  DOT_CHECK_RESOURCE_TOOLS,
  DOT_TOOL_NAMESPACE,
  checkProviderOverrides,
  dotCheckTools,
  evaluateRequestTools,
  requestTools,
  runCodexDotToolCheck,
  type CodexDotCheckOptions,
} from "./codex-dot-check.ts";

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function tmp(prefix: string): string {
  const d = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(d);
  return d;
}

interface FakeOpts {
  /** 工具放在哪：input[0].additional_tools（responses-lite）或顶层 tools。 */
  layout?: "additional_tools" | "top";
  /** 3 个资源工具放在 functions 命名空间下还是顶层。 */
  resourceLayout?: "functions" | "top";
  /** 同一层多放的工具。 */
  extraTools?: Record<string, unknown>[];
  /** 少放的 Dot 工具。 */
  dropDotTool?: string;
  /** config/read 不理 -c 覆盖（提供方还是 openai）。 */
  ignoreOverrides?: boolean;
  /** turn/start 之后一直不结束。 */
  hangTurn?: boolean;
  /** 回来 function_call 也不调。 */
  skipToolCall?: boolean;
  /** 你的 MCP 服务名。 */
  userMcp?: string[];
}

interface Record_ {
  spawns: { spec: SpawnSpec; homeFiles: string[]; configToml: string | null; homeMode: number; configMode: number | null }[];
  threadStarts: Record<string, unknown>[];
  turnStarts: number;
  responsesPosts: number;
  terminated: { processId: string; reason: TerminateReason }[];
}

const BASE_CONFIG = (userMcp: string[]) => ({
  model: "gpt-fake",
  model_provider: "openai",
  features: {},
  profile: null,
  mcp_servers: Object.fromEntries(userMcp.map((n) => [n, { command: "x", enabled: true }])),
});

function parseValue(v: string): unknown {
  try {
    return JSON.parse(v) as unknown;
  } catch {
    return v;
  }
}

function applyOverrides(config: Record<string, unknown>, args: string[]): void {
  for (let i = 0; i < args.length; i++) {
    if (args[i] !== "-c") continue;
    const kv = args[i + 1]!;
    const eq = kv.indexOf("=");
    const path = kv.slice(0, eq).split(".");
    let o = config;
    for (const k of path.slice(0, -1)) {
      if (typeof o[k] !== "object" || o[k] === null) o[k] = {};
      o = o[k] as Record<string, unknown>;
    }
    o[path[path.length - 1]!] = parseValue(kv.slice(eq + 1));
  }
}

function parseSse(text: string): Record<string, unknown>[] {
  const items: Record<string, unknown>[] = [];
  for (const block of text.split("\n\n")) {
    const line = block.split("\n").find((l) => l.startsWith("data: "));
    if (!line) continue;
    const ev = JSON.parse(line.slice(6)) as { type: string; item?: Record<string, unknown> };
    if (ev.type === "response.output_item.done" && ev.item) items.push(ev.item);
  }
  return items;
}

let seq = 0;

class FakeAppServerChild implements ManagedChild {
  readonly processId: string;
  readonly pid: number;
  readonly exited: Promise<{ code: number | null; signal: string | null }>;
  private resolveExit!: (v: { code: number | null; signal: string | null }) => void;
  private readonly outs: ((c: string) => void)[] = [];
  private buf = "";
  private dead = false;
  private config: Record<string, unknown>;
  private threadConfig: Record<string, unknown> = {};

  private readonly spec: SpawnSpec;
  private readonly opts: FakeOpts;
  private readonly rec: Record_;

  constructor(spec: SpawnSpec, opts: FakeOpts, rec: Record_) {
    this.spec = spec;
    this.opts = opts;
    this.rec = rec;
    this.processId = `proc_${++seq}`;
    this.pid = 100_000 + seq;
    this.exited = new Promise((r) => (this.resolveExit = r));
    this.config = BASE_CONFIG(opts.userMcp ?? []);
    if (!opts.ignoreOverrides) applyOverrides(this.config, spec.args);
  }

  write(data: string): void {
    if (this.dead) throw new Error("已退出");
    this.buf += data;
    let nl: number;
    while ((nl = this.buf.indexOf("\n")) >= 0) {
      const line = this.buf.slice(0, nl);
      this.buf = this.buf.slice(nl + 1);
      if (line.trim()) void this.handle(JSON.parse(line) as { id?: number; method?: string; params?: Record<string, unknown> });
    }
  }
  closeStdin(): void {
    this.exit(0);
  }
  onStdout(l: (c: string) => void): void {
    this.outs.push(l);
  }
  onStderr(): void {}

  exit(code: number | null, signal: string | null = null): void {
    if (this.dead) return;
    this.dead = true;
    this.resolveExit({ code, signal });
  }

  private send(frame: Record<string, unknown>): void {
    if (this.dead) return;
    queueMicrotask(() => {
      if (this.dead) return;
      for (const l of this.outs) l(JSON.stringify(frame) + "\n");
    });
  }

  private async handle(f: { id?: number; method?: string; params?: Record<string, unknown> }): Promise<void> {
    if (f.id === undefined || f.method === undefined) return; // 通知或我们发出的请求的响应
    switch (f.method) {
      case "initialize":
        return this.send({ id: f.id, result: { userAgent: "fake-codex/0.169.0" } });
      case "config/read":
        return this.send({ id: f.id, result: { config: structuredClone(this.config), origins: {}, layers: null } });
      case "thread/start":
        this.rec.threadStarts.push(f.params ?? {});
        this.threadConfig = (f.params?.config as Record<string, unknown>) ?? {};
        return this.send({
          id: f.id,
          result: {
            thread: { id: "thr_check", turns: [] },
            model: String(f.params?.model ?? this.config.model),
            modelProvider: String(this.config.model_provider),
            cwd: String(f.params?.cwd),
            sandbox: { type: "readOnly", access: { type: "restricted", includePlatformDefaults: false, readableRoots: [] }, networkAccess: false },
            activePermissionProfile: { id: "opendots_dot", extends: ":read-only" },
            approvalPolicy: "untrusted",
            approvalsReviewer: "user",
            reasoningEffort: null,
          },
        });
      case "turn/start":
        this.rec.turnStarts++;
        this.send({ id: f.id, result: { turn: { id: "turn_check", items: [], status: "inProgress", error: null } } });
        if (!this.opts.hangTurn) void this.runTurn().catch((e: unknown) => this.send({ method: "error", params: { message: String(e) } }));
        return;
      default:
        return this.send({ id: f.id, error: { code: -32601, message: `fake: ${f.method}` } });
    }
  }

  private async runTurn(): Promise<void> {
    const servers = this.threadConfig.mcp_servers as Record<string, { url?: string; http_headers?: Record<string, string> }>;
    const dot = servers.opendots_dot!;
    const client = new Client({ name: "fake-codex", version: "0.169.0" });
    await client.connect(new StreamableHTTPClientTransport(new URL(dot.url!), { requestInit: { headers: dot.http_headers } }));
    const listed = (await client.listTools()).tools.filter((t) => t.name !== this.opts.dropDotTool);
    const dotNs = { type: "namespace", name: DOT_TOOL_NAMESPACE, description: "", tools: listed.map((t) => ({ type: "function", name: t.name, parameters: t.inputSchema })) };
    const res = DOT_CHECK_RESOURCE_TOOLS.map((n) => ({ type: "function", name: n, parameters: { type: "object" } }));
    const tools: Record<string, unknown>[] = [dotNs, ...(this.opts.resourceLayout === "top" ? res : [{ type: "namespace", name: "functions", tools: res }]), ...(this.opts.extraTools ?? [])];
    const provider = (this.config.model_providers as Record<string, { base_url: string }>)[String(this.config.model_provider)]!;
    const msgs: Record<string, unknown>[] = [{ type: "message", role: "user", content: [{ type: "input_text", text: "OpenDots dotToolCheck" }] }];
    for (let round = 0; round < 4; round++) {
      const body = this.opts.layout === "top" ? { model: "gpt-fake", tools, input: msgs } : { model: "gpt-fake", input: [{ type: "additional_tools", tools }, ...msgs] };
      this.rec.responsesPosts++;
      const r = await fetch(`${provider.base_url}/responses`, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${this.spec.env.OPENDOTS_DOT_CHECK_KEY ?? ""}` },
        body: JSON.stringify(body),
      });
      const items = parseSse(await r.text());
      const calls = items.filter((i) => i.type === "function_call");
      if (calls.length === 0 || this.opts.skipToolCall) break;
      for (const c of calls) {
        await client.callTool({ name: String(c.name), arguments: JSON.parse(String(c.arguments)) as Record<string, unknown> });
        msgs.push(c, { type: "function_call_output", call_id: c.call_id, output: "ok" });
      }
    }
    await client.close();
    this.send({ method: "turn/completed", params: { threadId: "thr_check", turn: { id: "turn_check", items: [], status: "completed", error: null } } });
  }
}

function fakeProcesses(opts: FakeOpts = {}): { pm: ProcessManager; rec: Record_ } {
  const rec: Record_ = { spawns: [], threadStarts: [], turnStarts: 0, responsesPosts: 0, terminated: [] };
  const children = new Map<string, FakeAppServerChild>();
  const pm: ProcessManager = {
    async spawn(spec) {
      const home = spec.env.CODEX_HOME!;
      let configToml: string | null = null;
      let configMode: number | null = null;
      try {
        configToml = readFileSync(join(home, "config.toml"), "utf8");
        configMode = statSync(join(home, "config.toml")).mode & 0o777;
      } catch {
        configToml = null;
      }
      rec.spawns.push({ spec, homeFiles: readdirSync(home).sort(), configToml, homeMode: statSync(home).mode & 0o777, configMode });
      const c = new FakeAppServerChild(spec, opts, rec);
      children.set(c.processId, c);
      return c;
    },
    async terminate(processId, reason) {
      rec.terminated.push({ processId, reason });
      children.get(processId)?.exit(null, "SIGTERM");
    },
  };
  return { pm, rec };
}

function userHome(): string {
  const h = tmp("odchk-userhome-");
  writeFileSync(join(h, "config.toml"), 'model = "gpt-fake"\n[mcp_servers.github]\ncommand = "x"\n');
  writeFileSync(join(h, "auth.json"), '{"OPENAI_API_KEY":"sk-不该被复制"}');
  writeFileSync(join(h, "history.jsonl"), "{}\n");
  mkdirSync(join(h, "sessions"));
  writeFileSync(join(h, "sessions", "rollout.jsonl"), "{}\n");
  return h;
}

function options(pm: ProcessManager, over: Partial<CodexDotCheckOptions> = {}): CodexDotCheckOptions & { tmpRoot: string } {
  return {
    processes: pm,
    codexBinary: "codex",
    codexHome: userHome(),
    baseEnv: { PATH: "/usr/bin", HOME: "/home/someone" },
    platform: "linux",
    windowsSandbox: null,
    tmpRoot: tmp("odchk-tmproot-"),
    version: "0.169.0",
    model: "gpt-fake",
    modelCatalogJson: "/data/dots/codex-catalog/0.169.0.json",
    toolTimeoutSec: 120,
    now: () => "2026-11-19T00:00:00.000Z",
    ...over,
  } as CodexDotCheckOptions & { tmpRoot: string };
}

describe("dotToolCheck 的工具名单", () => {
  it("是 chief、specialist 两套工具的并集，名字不重复", () => {
    const names = dotCheckTools().map((t) => t.name);
    expect(new Set(names).size).toBe(names.length);
    for (const role of ["chief", "specialist"] as const) for (const t of dotToolJsonSchemas(role)) expect(names).toContain(t.name);
  });

  it("从顶层 tools 和 input[0].additional_tools 两处读，命名空间展开", () => {
    const body = {
      tools: [{ type: "function", name: "top_one" }, { type: "web_search" }],
      input: [{ type: "additional_tools", tools: [{ type: "namespace", name: "ns", tools: [{ type: "function", name: "a" }, { type: "custom", name: "b" }] }] }],
    };
    expect(requestTools(body)).toEqual({ names: ["top_one", "web_search", "ns/a", "ns/b"], nonFunction: ["web_search", "ns/b"] });
  });

  it("多了工具、少了工具、Dot 命名空间里不是 function 的都不过；3 个资源工具顶层或 functions 下都放行", () => {
    const want = ["x", "y"];
    const dotNs = (names: string[], type = "function") => ({ type: "namespace", name: DOT_TOOL_NAMESPACE, tools: names.map((n) => ({ type, name: n })) });
    const res = DOT_CHECK_RESOURCE_TOOLS.map((n) => ({ type: "function", name: n }));
    expect(evaluateRequestTools([{ tools: [dotNs(want), ...res] }], want).ok).toBe(true);
    expect(evaluateRequestTools([{ input: [{ type: "additional_tools", tools: [dotNs(want), { type: "namespace", name: "functions", tools: res }] }] }], want).ok).toBe(true);
    const extra = evaluateRequestTools([{ tools: [dotNs(want), { type: "function", name: "exec_command" }] }], want);
    expect(extra).toMatchObject({ ok: false, extra: ["exec_command"] });
    expect(evaluateRequestTools([{ tools: [dotNs(["x"])] }], want)).toMatchObject({ ok: false, missing: [`${DOT_TOOL_NAMESPACE}/y`] });
    expect(evaluateRequestTools([{ tools: [dotNs(want, "custom")] }], want).ok).toBe(false);
    expect(evaluateRequestTools([], want).ok).toBe(false);
  });

  it("提供方覆盖带断网的键，profile 里的提供方也覆盖", () => {
    const args = checkProviderOverrides("http://127.0.0.1:1/v1", "work");
    const kv = args.filter((_, i) => i % 2 === 1);
    expect(args.filter((_, i) => i % 2 === 0).every((a) => a === "-c")).toBe(true);
    expect(kv).toContain(`model_provider="${DOT_CHECK_PROVIDER}"`);
    expect(kv).toContain(`model_providers.${DOT_CHECK_PROVIDER}.base_url="http://127.0.0.1:1/v1"`);
    expect(kv).toContain("check_for_update_on_startup=false");
    expect(kv).toContain("analytics.enabled=false");
    expect(kv).toContain('otel.exporter="none"');
    expect(kv).toContain(`profiles.work.model_provider="${DOT_CHECK_PROVIDER}"`);
    expect(checkProviderOverrides("http://x", null).some((a) => a.startsWith("profiles."))).toBe(false);
  });
});

describe("runCodexDotToolCheck（假 app-server）", () => {
  it("工具在 input[0].additional_tools 里、正好是 Dot 的工具加 3 个资源工具：通过，调通了只读的 capabilities", async () => {
    const { pm, rec } = fakeProcesses({ userMcp: ["github"] });
    const o = options(pm);
    const r = await runCodexDotToolCheck(o);
    expect(r.message).toBeNull();
    expect(r.ok).toBe(true);
    expect(r.version).toBe("0.169.0");
    expect(r.model).toBe("gpt-fake");
    expect(r.checkedAt).toBe("2026-11-19T00:00:00.000Z");
    expect(r.visibleTools).toContain(`${DOT_TOOL_NAMESPACE}/capabilities`);
    expect(r.visibleTools).toContain("functions/read_mcp_resource");
    // 指纹是第一次（不带提供方覆盖）读到的配置的指纹。
    expect(r.configFingerprint).toBe(dotConfigFingerprint(BASE_CONFIG(["github"])));
    // 两次起进程：第一次只带 Dot 的参数，第二次加提供方覆盖；都是 owner=runtime。
    expect(rec.spawns).toHaveLength(2);
    const baseArgs = dotAppServerArgs("linux", null);
    expect(rec.spawns[0]!.spec.args).toEqual(baseArgs);
    expect(rec.spawns[1]!.spec.args.slice(0, baseArgs.length)).toEqual(baseArgs);
    expect(rec.spawns[1]!.spec.args).toContain(`model_provider="${DOT_CHECK_PROVIDER}"`);
    for (const s of rec.spawns) {
      expect(s.spec.owner).toEqual({ kind: "runtime", id: CODEX_RUNTIME_ID });
      expect(s.spec.agentId).toBeNull();
      expect(s.spec.env.HOME).toBe("/home/someone");
      expect(s.spec.env.CODEX_HOME).not.toBe(o.codexHome);
      expect(s.spec.env.TMPDIR?.startsWith(o.tmpRoot)).toBe(true);
    }
    // 线程参数：Dot 的那套，你的 MCP 服务关掉，带模型目录。
    const cfg = rec.threadStarts[0]!.config as Record<string, unknown>;
    expect((cfg.features as Record<string, unknown>).apps).toBe(false);
    expect(cfg.model_catalog_json).toBe(o.modelCatalogJson);
    expect((cfg.mcp_servers as Record<string, unknown>).github).toEqual({ enabled: false });
    expect(rec.threadStarts[0]!.approvalPolicy).toBe("untrusted");
    // 第一次请求有工具、回 function_call，第二次带 function_call_output。
    expect(rec.responsesPosts).toBe(2);
  });

  it("临时 CODEX_HOME 只复制 config.toml 一个文件（0600，目录 0700），用完整个删掉", async () => {
    const { pm, rec } = fakeProcesses();
    const o = options(pm);
    const r = await runCodexDotToolCheck(o);
    expect(r.ok).toBe(true);
    for (const s of rec.spawns) {
      expect(s.homeFiles).toEqual(["config.toml"]);
      expect(s.configToml).toBe(readFileSync(join(o.codexHome, "config.toml"), "utf8"));
      if (process.platform !== "win32") expect(s.configMode).toBe(0o600);
      if (process.platform !== "win32") expect(s.homeMode).toBe(0o700);
    }
    expect(readdirSync(o.tmpRoot)).toEqual([]);
    // 你的 CODEX_HOME 原样。
    expect(readdirSync(o.codexHome).sort()).toEqual(["auth.json", "config.toml", "history.jsonl", "sessions"]);
  });

  it("你没有 config.toml 时临时 CODEX_HOME 是空的，照样能核对", async () => {
    const { pm, rec } = fakeProcesses();
    const r = await runCodexDotToolCheck(options(pm, { codexHome: tmp("odchk-empty-") }));
    expect(r.ok).toBe(true);
    expect(rec.spawns[0]!.homeFiles).toEqual([]);
  });

  it("工具在顶层 tools 里、资源工具也在顶层：通过", async () => {
    const { pm } = fakeProcesses({ layout: "top", resourceLayout: "top" });
    const r = await runCodexDotToolCheck(options(pm));
    expect(r.message).toBeNull();
    expect(r.ok).toBe(true);
    expect(r.failure).toBeUndefined();
    expect(r.visibleTools).toContain("list_mcp_resources");
  });

  it("多出一个自带工具：不通过，原因里写出多的工具名", async () => {
    const { pm } = fakeProcesses({ extraTools: [{ type: "function", name: "exec_command", parameters: {} }] });
    const r = await runCodexDotToolCheck(options(pm));
    expect(r.ok).toBe(false);
    expect(r.message).toContain("exec_command");
    expect(r.visibleTools).toContain("exec_command");
    // 种类和多出来的工具单独记，网页写"自带工具关不干净：exec_command"（网页审查 F-04）
    expect(r.failure).toBe("extra_tools");
    expect(r.extraTools).toEqual(["exec_command"]);
  });

  it("多出一个不是 function 的工具（web_search）：不通过", async () => {
    const { pm } = fakeProcesses({ layout: "top", extraTools: [{ type: "web_search" }] });
    const r = await runCodexDotToolCheck(options(pm));
    expect(r.ok).toBe(false);
    expect(r.message).toContain("web_search");
    expect(r.failure).toBe("extra_tools");
  });

  it("少了一个 Dot 工具：不通过", async () => {
    const { pm } = fakeProcesses({ dropDotTool: "dot_list" });
    const r = await runCodexDotToolCheck(options(pm));
    expect(r.ok).toBe(false);
    expect(r.message).toContain(`${DOT_TOOL_NAMESPACE}/dot_list`);
    expect(r.failure).toBe("dot_tools");
    expect(r.extraTools).toBeUndefined();
  });

  it("MCP 工具调不通（假 app-server 不调）：不通过", async () => {
    const { pm } = fakeProcesses({ skipToolCall: true });
    const r = await runCodexDotToolCheck(options(pm));
    expect(r.ok).toBe(false);
    expect(r.message).toContain("capabilities");
    expect(r.failure).toBe("dot_tools");
  });

  it("提供方覆盖没生效：不开线程、不跑这一轮，记不过", async () => {
    const { pm, rec } = fakeProcesses({ ignoreOverrides: true });
    const o = options(pm);
    const r = await runCodexDotToolCheck(o);
    expect(r.ok).toBe(false);
    expect(r.message).toContain("没有跑核对");
    expect(r.failure).toBe("provider");
    expect(rec.threadStarts).toHaveLength(0);
    expect(rec.turnStarts).toBe(0);
    expect(rec.responsesPosts).toBe(0);
    expect(readdirSync(o.tmpRoot)).toEqual([]);
  });

  it("超时：结束所有进程（check_timeout），记不过，临时目录删掉", async () => {
    const { pm, rec } = fakeProcesses({ hangTurn: true });
    const o = options(pm, { timeoutMs: 300 });
    const r = await runCodexDotToolCheck(o);
    expect(r.ok).toBe(false);
    expect(r.message).toContain("超时");
    expect(r.failure).toBe("not_run");
    expect(rec.terminated.some((t) => t.processId === "proc_" + String(seq) && t.reason === "check_timeout")).toBe(true);
    expect(readdirSync(o.tmpRoot)).toEqual([]);
  });

  it("中止信号：立刻结束，记不过", async () => {
    const { pm, rec } = fakeProcesses({ hangTurn: true });
    const ac = new AbortController();
    const o = options(pm, { signal: ac.signal, timeoutMs: 60_000 });
    const p = runCodexDotToolCheck(o);
    // 等第二个进程开了这一轮再中止。
    await new Promise<void>((resolve) => {
      const t = setInterval(() => {
        if (rec.turnStarts > 0) {
          clearInterval(t);
          resolve();
        }
      }, 5);
    });
    ac.abort();
    const r = await p;
    expect(r.ok).toBe(false);
    expect(r.message).toContain("中止");
    expect(r.failure).toBe("not_run");
    expect(rec.terminated.some((t) => t.reason === "check_timeout")).toBe(true);
    expect(readdirSync(o.tmpRoot)).toEqual([]);
  });

  it("已经中止的信号：一个进程也不起", async () => {
    const { pm, rec } = fakeProcesses();
    const ac = new AbortController();
    ac.abort();
    const r = await runCodexDotToolCheck(options(pm, { signal: ac.signal }));
    expect(r.ok).toBe(false);
    expect(rec.spawns).toHaveLength(0);
  });

  it("中止时进程还在起（进程管理器还没回来）：起好以后照样结束，不留没人管的 app-server", async () => {
    const { pm, rec } = fakeProcesses();
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    let calledSpawn!: () => void;
    const spawnCalled = new Promise<void>((r) => (calledSpawn = r));
    let late: Promise<ManagedChild> | null = null;
    // 第一个 app-server 等放行才交回来（像 systemd 建 scope 那样慢）；假进程当场建好（那时临时 CODEX_HOME 还在）
    const slow: ProcessManager = {
      spawn: (spec) => {
        const started = pm.spawn(spec);
        late = gate.then(() => started);
        calledSpawn();
        return late;
      },
      terminate: (id, reason) => pm.terminate(id, reason),
    };
    const ac = new AbortController();
    const p = runCodexDotToolCheck(options(slow, { signal: ac.signal, timeoutMs: 60_000 }));
    await spawnCalled;
    ac.abort();
    const r = await p;
    expect(r).toMatchObject({ ok: false, failure: "not_run" });
    expect(r.message).toContain("中止");
    // 核对已经结束了，进程这时才起好
    release();
    const child = await late!;
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(rec.terminated).toContainEqual({ processId: child.processId, reason: "check_timeout" });
  });
});
