// SPDX-License-Identifier: GPL-3.0-or-later
// V6（线程配置里的 mcp_servers 和 config.toml 里的怎么合并，enabled=false 能不能按线程关掉）、
// V13（http 服务的 http_headers、default_tools_approval_mode、omit_tools_from 生效没有）、
// V15（stdio 服务的子进程拿不拿得到 TMPDIR）、V16（codex mcp add 的写法、默认的 MCP 工具超时）、
// V49（凭据会不会被写进 CODEX_HOME 下的文件）。
import { spawnSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { FakeMcpServer } from "../../../src/fake-mcp.ts";
import { CODEX_BIN, codexEnv, makeCodexHome, type AppServer } from "./app-server.ts";
import { DOT_MCP_NAME } from "./dot-params.ts";
import { checksRoot, DOT_CREDENTIAL, openEnv, type CheckEnv } from "./env.ts";
import { codeModeNested, flatToolNames, itemText, lastInput } from "./fake-responses.ts";
import { dotParams } from "./v03-v10-turns.ts";
import { completedItemsOf, filesContaining, sleep } from "./util.ts";

const STUB = fileURLToPath(new URL("./stdio-mcp-stub.ts", import.meta.url));

function tomlStr(s: string): string {
  return JSON.stringify(s);
}

/** config.toml 里的一个 stdio 替身。 */
function stubToml(name: string, outDir: string, extra = ""): string {
  return `[mcp_servers.${name}]\ncommand = ${tomlStr(process.execPath)}\nargs = [${tomlStr(STUB)}, ${tomlStr(name)}, ${tomlStr(outDir)}]\nstartup_timeout_sec = 20\n${extra}\n`;
}

/** 替身被拉起过几次（每次留一个 env 文件）。 */
function spawnCount(outDir: string, name: string): number {
  if (!existsSync(outDir)) return 0;
  return readdirSync(outDir).filter((f) => f.startsWith(`${name}-`) && f.endsWith(".env.json")).length;
}

function stubEnvs(outDir: string, name: string): Record<string, string>[] {
  if (!existsSync(outDir)) return [];
  return readdirSync(outDir)
    .filter((f) => f.startsWith(`${name}-`) && f.endsWith(".env.json"))
    .map((f) => (JSON.parse(readFileSync(join(outDir, f), "utf8")) as { env: Record<string, string> }).env);
}

async function statusList(s: AppServer, threadId?: string): Promise<unknown> {
  const r = await s.tryRequest("mcpServerStatus/list", threadId ? { threadId } : {});
  if (!r.ok) return { error: r.error.message };
  const data = (r.result.data ?? []) as Record<string, unknown>[];
  return Object.fromEntries(
    data.map((d) => [
      String(d.name),
      { runtimeStatus: d.runtimeStatus ?? null, authStatus: d.authStatus, tools: Object.keys((d.tools ?? {}) as Record<string, unknown>), toolsError: d.toolsError ?? null },
    ]),
  );
}

function mcpNamespaces(tools: string[]): string[] {
  return [...new Set(tools.filter((t) => t.includes("/")).map((t) => t.split("/")[0]!))].filter((n) => n !== "functions" && n !== "collaboration" && n !== "clock").sort();
}

/** 开线程、跑一轮（可以让假模型调一个工具），收集工具、MCP 状态、调用结果。 */
async function probeThread(env: CheckEnv, params: Record<string, unknown>, call?: { ns: string; tool: string; args?: Record<string, unknown> }, s: AppServer = env.s): Promise<Record<string, unknown>> {
  const st = await s.tryRequest("thread/start", params);
  if (!st.ok) return { threadStart: "error", error: st.error.message };
  const threadId = String((st.result.thread as { id: string }).id);
  const n0 = env.fake.requests.length;
  const sr0 = s.serverRequests.length;
  const prompt = call ? `[[CALL ${call.ns}/${call.tool} ${JSON.stringify(call.args ?? { msg: "probe" })}]]` : "hello";
  const t = await s.runTurn(threadId, prompt, {}, 120_000);
  const reqs = env.fake.requests.slice(n0).filter((r) => r.method === "POST" && r.path.endsWith("/responses"));
  const first = reqs[0];
  const tools = first ? flatToolNames(first.body) : [];
  const items = completedItemsOf(t.notes);
  const mcpItem = items.find((i) => i.type === "mcpToolCall");
  const out: Record<string, unknown> = {
    threadStart: "ok",
    turn: t.status,
    mcpNamespaces: mcpNamespaces(tools),
    nestedInExec: first ? codeModeNested(first.body).filter((n) => n.includes("__") && !n.startsWith("clock__")) : [],
    hasToolSearch: tools.some((x) => x.includes("tool_search")),
    status: await statusList(s, threadId),
    serverRequests: s.serverRequests.slice(sr0).map((r) => r.method),
  };
  if (call) {
    const lastReq = reqs.at(-1);
    out.call = {
      mcpItem: mcpItem ? { status: mcpItem.status, server: mcpItem.server, tool: mcpItem.tool, error: mcpItem.error ?? null } : null,
      modelSaw: lastReq ? itemText(lastInput(lastReq.body) ?? {}).slice(0, 300) : null,
    };
  }
  await s.tryRequest("thread/unsubscribe", { threadId });
  return out;
}

// ---------- V6 ----------

export async function checkV6(): Promise<unknown> {
  const stubOut = join(checksRoot(), "v06-mcp-merge-stub");
  const http2 = await FakeMcpServer.start({ token: null, tools: [{ name: "cfg_http_echo", description: "Echo from cfg_http.", reply: (a) => `cfg_http:${String(a.msg ?? "")}` }] });
  const extraToml = `${stubToml("cfg_stdio", stubOut)}\n[mcp_servers.cfg_http]\nurl = ${tomlStr(http2.url)}\n`;
  const env = await openEnv("v06-mcp-merge", { extraToml });
  try {
    const out: Record<string, unknown> = { spawnsAfterAppServerStart: spawnCount(stubOut, "cfg_stdio") };
    out.globalStatusBeforeThreads = await statusList(env.s);
    const base = (mcp: Record<string, unknown> | null | "none") => {
      const p = dotParams(env, { model: "gpt-5.5", mcpUrl: mcp === "none" ? null : env.mcp.url }) as { config: Record<string, unknown> };
      if (mcp === null) p.config.mcp_servers = {};
      else if (mcp !== "none") p.config.mcp_servers = { ...(p.config.mcp_servers as Record<string, unknown>), ...mcp };
      return p as unknown as Record<string, unknown>;
    };
    const cases: [string, Record<string, unknown> | null | "none"][] = [
      ["no mcp_servers key in thread config", "none"],
      ["thread mcp_servers = {} (empty table)", null],
      ["thread mcp_servers = {opendots_dot}", {}],
      ["+ cfg_stdio/cfg_http = {enabled=false} only", { cfg_stdio: { enabled: false }, cfg_http: { enabled: false } }],
      [
        "+ cfg_stdio/cfg_http full entries with enabled=false",
        { cfg_stdio: { command: process.execPath, args: [STUB, "cfg_stdio", stubOut], enabled: false }, cfg_http: { url: http2.url, enabled: false } },
      ],
      ["+ cfg_stdio = {command=...} without enabled (override fields)", { cfg_stdio: { command: process.execPath, args: [STUB, "cfg_stdio_thread", stubOut] } }],
    ];
    for (const [label, mcp] of cases) {
      const before = spawnCount(stubOut, "cfg_stdio");
      const row = await probeThread(env, base(mcp), { ns: "mcp__cfg_stdio", tool: "cfg_stdio_echo" });
      const http2Calls = http2.calls.length;
      row.cfgStdioSpawns = spawnCount(stubOut, "cfg_stdio") - before;
      row.cfgStdioThreadSpawns = spawnCount(stubOut, "cfg_stdio_thread");
      row.cfgHttpCallsSoFar = http2Calls;
      out[label] = row;
    }
    out.globalStatusAfter = await statusList(env.s);
    return out;
  } finally {
    await env.close();
    await http2.stop().catch(() => {});
  }
}

// ---------- V15 ----------

export async function checkV15(): Promise<unknown> {
  const stubOut = join(checksRoot(), "v15-tmpdir-stub");
  const extraToml = [
    stubToml("env_default", stubOut),
    stubToml("env_vars_tmpdir", stubOut, 'env_vars = ["TMPDIR"]'),
    stubToml("env_set_tmpdir", stubOut, `env = { TMPDIR = ${tomlStr(join(checksRoot(), "v15-tmpdir-custom"))} }`),
  ].join("\n");
  const env = await openEnv("v15-tmpdir", { extraToml });
  try {
    const p = dotParams(env, { model: "gpt-5.5" }) as { config: Record<string, unknown> };
    p.config.mcp_servers = {
      ...(p.config.mcp_servers as Record<string, unknown>),
      thread_stdio: { command: process.execPath, args: [STUB, "thread_stdio", stubOut] },
      thread_stdio_env: { command: process.execPath, args: [STUB, "thread_stdio_env", stubOut], env: { TMPDIR: join(checksRoot(), "v15-tmpdir-custom2") } },
    };
    const row = await probeThread(env, p as unknown as Record<string, unknown>);
    const out: Record<string, unknown> = { appServerTMPDIR: env.h.tmp, probe: { mcpNamespaces: row.mcpNamespaces, turn: row.turn } };
    for (const name of ["env_default", "env_vars_tmpdir", "env_set_tmpdir", "thread_stdio", "thread_stdio_env"]) {
      const envs = stubEnvs(stubOut, name);
      const e = envs[0];
      out[name] = e ? { spawns: envs.length, TMPDIR: e.TMPDIR ?? null, envKeys: Object.keys(e).sort(), secretLeak: Object.keys(e).filter((k) => /KEY|TOKEN|SECRET/i.test(k)) } : { spawns: 0 };
    }
    return out;
  } finally {
    await env.close();
  }
}

// ---------- V13 ----------

export async function checkV13(): Promise<unknown> {
  const env = await openEnv("v13-http-keys");
  try {
    const out: Record<string, unknown> = {};
    const server = (drop: string[]) => {
      const full: Record<string, unknown> = {
        url: env.mcp.url,
        http_headers: { Authorization: `Bearer ${DOT_CREDENTIAL}` },
        default_tools_approval_mode: "approve",
        omit_tools_from: ["code_mode", "deferred"],
        tool_timeout_sec: 120,
        startup_timeout_sec: 20,
      };
      for (const k of drop) delete full[k];
      return full;
    };
    const variants: [string, string[]][] = [
      ["full Dot entry", []],
      ["no omit_tools_from", ["omit_tools_from"]],
      ["no default_tools_approval_mode", ["default_tools_approval_mode"]],
      ["neither", ["omit_tools_from", "default_tools_approval_mode"]],
      ["no http_headers", ["http_headers"]],
    ];
    // 1) 工具露出的位置：模型默认的特性（不关 code mode、tool_search）和推荐写法。
    const exposure: Record<string, unknown> = {};
    for (const model of ["gpt-6-luna", "gpt-5.5"]) {
      for (const featureSet of ["codex defaults", "recommended"] as const) {
        for (const [label, drop] of variants) {
          const p = dotParams(env, { model }) as { config: Record<string, unknown> };
          if (featureSet === "codex defaults") {
            delete p.config.features;
            delete p.config.tools;
            delete p.config.web_search;
          }
          p.config.mcp_servers = { [DOT_MCP_NAME]: server(drop) };
          const row = await probeThread(env, p as unknown as Record<string, unknown>);
          exposure[`${model} / ${featureSet} / ${label}`] = { mcpNamespaces: row.mcpNamespaces, nestedInExec: row.nestedInExec, hasToolSearch: row.hasToolSearch, status: (row.status as Record<string, unknown>)?.[DOT_MCP_NAME] ?? null, turn: row.turn };
        }
      }
    }
    out.exposure = exposure;
    // 2) 调工具时发不发审批请求：推荐写法、gpt-5.5，换审批设置。
    const calls: Record<string, unknown> = {};
    const policies: [string, unknown][] = [
      ["never", "never"],
      ["on-request", "on-request"],
      ["untrusted", "untrusted"],
      ["granular all true", { granular: { sandbox_approval: true, rules: true, mcp_elicitations: true, request_permissions: true, skill_approval: true } }],
    ];
    for (const [label, drop] of variants.slice(0, 3)) {
      for (const [pl, policy] of policies) {
        const p = dotParams(env, { model: "gpt-5.5", approvalPolicy: policy }) as { config: Record<string, unknown> };
        p.config.mcp_servers = { [DOT_MCP_NAME]: server(drop) };
        const calls0 = env.mcp.calls.length;
        const row = await probeThread(env, p as unknown as Record<string, unknown>, { ns: `mcp__${DOT_MCP_NAME}`, tool: "echo", args: { msg: "v13" } });
        calls[`${label} / approvalPolicy=${pl}`] = { reached: env.mcp.calls.length > calls0, serverRequests: row.serverRequests, call: row.call, turn: row.turn ?? row.error };
      }
    }
    out.calls = calls;
    out.authHeadersSeen = [...new Set(env.mcp.authHeaders.map((h) => (h ? h.replace(DOT_CREDENTIAL, "<DOT_CREDENTIAL>") : "(none)")))];
    return out;
  } finally {
    await env.close();
  }
}

// ---------- V16 ----------

function runCodex(home: { home: string; codexHome: string; tmp: string; root: string }, args: string[], input?: string): { status: number | null; stdout: string; stderr: string } {
  const r = spawnSync(CODEX_BIN, args, { env: codexEnv(home), cwd: home.home, encoding: "utf8", timeout: 30_000, ...(input !== undefined ? { input } : {}) });
  return { status: r.status, stdout: r.stdout, stderr: r.stderr.slice(-2000) };
}

/** defaultTimeoutProbe=false 时不做"工具一直不回"那一项（它要等 200 秒）。 */
export async function checkV16(opts: { defaultTimeoutProbe?: boolean } = {}): Promise<unknown> {
  const out: Record<string, unknown> = {};
  const h = makeCodexHome(join(checksRoot(), "v16-mcp-add"), { baseUrl: "http://127.0.0.1:9/v1" });
  out.help = {
    mcp: runCodex(h, ["mcp", "--help"]).stdout,
    add: runCodex(h, ["mcp", "add", "--help"]).stdout,
    list: runCodex(h, ["mcp", "list", "--help"]).stdout,
  };
  const before = readFileSync(join(h.codexHome, "config.toml"), "utf8");
  out.addStdio = runCodex(h, ["mcp", "add", "opendots", "--", "node", "/opt/opendots/mcp.js", "--flag", "value with space", "--port=3"]);
  out.addStdioEnv = runCodex(h, ["mcp", "add", "opendots_env", "--env", "OPENDOTS_TOKEN_FILE=/x/y", "--", "node", "x.js"]);
  out.addHttp = runCodex(h, ["mcp", "add", "opendots_http", "--url", "http://127.0.0.1:7/mcp", "--bearer-token-env-var", "OPENDOTS_MCP_TOKEN"]);
  out.addScopeUser = runCodex(h, ["mcp", "add", "--scope", "user", "x", "--", "node", "x.js"]);
  const after = readFileSync(join(h.codexHome, "config.toml"), "utf8");
  out.configTomlAdded = after.slice(before.length);
  out.list = runCodex(h, ["mcp", "list", "--json"]).stdout.slice(0, 4000);
  out.get = runCodex(h, ["mcp", "get", "opendots", "--json"]);
  // 默认的工具超时：不写 tool_timeout_sec，工具一直不回，看多久失败。
  let started = 0;
  let ended = 0;
  const env = await openEnv("v16-tool-timeout", {
    mcpTools: [
      {
        name: "hang",
        description: "Never returns in time.",
        reply: async () => {
          started = Date.now();
          // 不让这个定时器拖住进程退出。
          await new Promise<void>((r) => setTimeout(r, 200_000).unref());
          ended = Date.now();
          return "late";
        },
      },
      {
        name: "slow5",
        description: "Takes 5 seconds.",
        reply: async () => {
          await sleep(5000);
          return "slow5-done";
        },
      },
    ],
  });
  try {
    const timing: Record<string, unknown> = {};
    const cases: [string, number | null][] = [["tool_timeout_sec=3, tool takes 5 s", 3]];
    if (opts.defaultTimeoutProbe !== false) cases.push(["no tool_timeout_sec, tool never returns", null]);
    for (const [label, sec] of cases) {
      const p = dotParams(env, { model: "gpt-5.5" }) as { config: { mcp_servers: Record<string, Record<string, unknown>> } };
      const srv = p.config.mcp_servers[DOT_MCP_NAME]!;
      if (sec === null) delete srv.tool_timeout_sec;
      else srv.tool_timeout_sec = sec;
      const st = await env.s.request<{ thread: { id: string } }>("thread/start", p);
      const t0 = Date.now();
      const tool = sec === null ? "hang" : "slow5";
      const t = await env.s.runTurn(st.thread.id, `[[CALL mcp__${DOT_MCP_NAME}/${tool} {}]]`, {}, 240_000);
      const item = completedItemsOf(t.notes).find((i) => i.type === "mcpToolCall");
      timing[label] = {
        turn: t.status,
        msUntilTurnDone: Date.now() - t0,
        msToolStartToItemDone: item ? Number(item.completedAtMs ?? 0) - Number(item.startedAtMs ?? 0) : null,
        item: item ? { status: item.status, error: item.error ?? null, durationMs: item.durationMs ?? null } : null,
        mcpRpc: env.mcp.rpcMethods.filter((m) => m.startsWith("notifications/")),
      };
    }
    out.toolTimeout = timing;
    out.hangStartedEnded = { started: started > 0, endedBeforeCheck: ended > 0 };
  } finally {
    await env.close();
  }
  return out;
}

// ---------- V49 ----------

export async function checkV49(): Promise<unknown> {
  const out: Record<string, unknown> = {};
  for (const mode of ["header", "env"] as const) {
    const env = await openEnv(`v49-secret-${mode}`, mode === "env" ? { env: { OPENDOTS_DOT_MCP_TOKEN: DOT_CREDENTIAL } } : {});
    try {
      const p = dotParams(env, { model: "gpt-5.5", mcpAuth: mode });
      const st = await env.s.request<{ thread: { id: string } }>("thread/start", p);
      const startEcho = JSON.stringify(st).includes(DOT_CREDENTIAL);
      const t = await env.s.runTurn(st.thread.id, `[[CALL mcp__${DOT_MCP_NAME}/echo {"msg":"v49"}]]`);
      await env.s.runTurn(st.thread.id, "second turn");
      const cfg = await env.s.tryRequest("config/read", { cwd: env.h.home });
      const read = await env.s.tryRequest("thread/read", { threadId: st.thread.id, includeTurns: true });
      await env.s.stop();
      // 再起一次、恢复，让它有机会再写一遍。
      const s2 = await env.restart(mode === "env" ? { env: { OPENDOTS_DOT_MCP_TOKEN: DOT_CREDENTIAL } } : {});
      const res = await s2.tryRequest("thread/resume", { ...dotParams(env, { model: "gpt-5.5", mcpAuth: mode }), threadId: st.thread.id, excludeTurns: true });
      await s2.runTurn(st.thread.id, "after resume");
      await s2.stop();
      out[mode] = {
        mcpReached: env.mcp.calls.some((c) => c.args.msg === "v49"),
        turn: t.status,
        resume: res.ok ? "ok" : res.error.message,
        credentialInThreadStartResponse: startEcho,
        credentialInConfigRead: JSON.stringify(cfg).includes(DOT_CREDENTIAL),
        credentialInThreadRead: JSON.stringify(read).includes(DOT_CREDENTIAL),
        credentialSentToModel: env.fake.requests.some((r) => JSON.stringify(r.body).includes(DOT_CREDENTIAL) || JSON.stringify(r.headers).includes(DOT_CREDENTIAL)),
        filesWithCredential: filesContaining(env.root, DOT_CREDENTIAL).map((f) => f.replace(env.root, "<root>")),
        // 对照：工具结果（同一轮里的普通文字）能在哪些文件里搜到，说明这种搜法搜得到 rollout 和 SQLite。
        controlFilesWithToolResult: filesContaining(env.root, "echo:v49").map((f) => f.replace(env.root, "<root>")),
        filesScanned: env.root,
      };
    } finally {
      await env.close();
    }
  }
  return out;
}
