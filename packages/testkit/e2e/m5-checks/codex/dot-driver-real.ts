// SPDX-License-Identifier: GPL-3.0-or-later
// 看不见的工具（m5-spec 2.16、3.3、V44；里程碑 5 A 块审查 A-LOCK-1）：真的 createCodexDotDriver 接真 codex 0.169.0 的
// app-server，看驱动的间接检测在几种轮次上推不推 builtin_tool（tool 为 unseen_tool）。
// - 下发 Dot 的模型目录（产品里的样子）：普通对话、带推理的、调 Dot 工具的、先说一句再调 Dot 工具的，不该推；
//   模型去调不存在的工具（function_call exec_command，Codex 回 unsupported call）也会推：通知和真的 exec 分不清。
// - 下发未改过的内置目录（模拟 ChatGPT 后端的模型信息盖过了 Dot 的目录，gpt-6-luna 有代码模式的 exec）：exec 真跑了
//   （下一次请求里有 "Script completed"），应当推；同一次采样里先说一句再调 exec 的，推不出来（已知的漏报）。
// 像运行时那样，一看到 builtin_tool 就 interrupt()：连着两次 exec 后第三次请求一直不回，这一轮应当以 interrupted 结束。
// 和别的核对一样只在 /tmp/m5chk-* 下、只听 127.0.0.1，调用方必须已经在没有外网的网络命名空间里；不调真模型，不碰 ~/.codex。
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createCodexDotDriver, writeDotCatalog, UNSEEN_TOOL } from "@opendots/adapter-codex";
import type { DotBrainEvent, DotBrainSession, ManagedChild, ProcessManager, SpawnSpec } from "@opendots/contracts";
import { FakeMcpServer } from "../../../src/fake-mcp.ts";
import { assertOffline, CODEX_BIN, codexEnv, FAKE_PROVIDER_KEY, makeCodexHome, TESTED_CODEX_VERSION } from "./app-server.ts";
import { DOT_CREDENTIAL, checksRoot } from "./env.ts";
import { FakeResponses, inputOf, itemText, type ReplyItem } from "./fake-responses.ts";

/** 只给驱动用的进程管理器：真的起子进程，结束时 SIGKILL。 */
function realProcesses(): { pm: ProcessManager; killAll(): Promise<void> } {
  const kids = new Map<string, ChildProcess>();
  let n = 0;
  const stop = async (cp: ChildProcess) => {
    if (cp.exitCode !== null || cp.signalCode !== null) return;
    const gone = new Promise((r) => cp.once("exit", r));
    cp.kill("SIGKILL");
    await gone;
  };
  const pm: ProcessManager = {
    async spawn(spec: SpawnSpec): Promise<ManagedChild> {
      const cp = spawn(spec.command, spec.args, { cwd: spec.cwd, env: spec.env, stdio: ["pipe", "pipe", "pipe"] });
      const id = `p${++n}`;
      kids.set(id, cp);
      const exited = new Promise<{ code: number | null; signal: string | null }>((r) => cp.once("exit", (code, signal) => r({ code, signal })));
      cp.stdout!.setEncoding("utf8");
      cp.stderr!.setEncoding("utf8");
      return {
        processId: id,
        pid: cp.pid ?? 0,
        write: (d: string) => void cp.stdin!.write(d),
        closeStdin: () => void cp.stdin!.end(),
        onStdout: (l: (c: string) => void) => void cp.stdout!.on("data", l),
        onStderr: (l: (c: string) => void) => void cp.stderr!.on("data", l),
        exited,
      };
    },
    async terminate(id: string): Promise<void> {
      const cp = kids.get(id);
      if (cp) await stop(cp);
    },
  };
  return { pm, killAll: async () => void (await Promise.all([...kids.values()].map(stop))) };
}

const EXEC = (id: string): ReplyItem => ({ type: "raw", item: { type: "custom_tool_call", status: "completed", call_id: id, name: "exec", input: "const t = await tools.clock__curr_time({}); text(JSON.stringify(t));" } });
const MCP: ReplyItem = { type: "function_call", namespace: "mcp__opendots_dot", name: "echo", arguments: JSON.stringify({ msg: "x" }) };
const say = (t: string): ReplyItem => ({ type: "message", text: t });
const think = (t: string): ReplyItem => ({ type: "reasoning", summary: t });

/** 每种轮次：每次模型请求回什么（"hang"：只发 response.created，然后不回）。 */
type Script = (ReplyItem[] | "hang")[];

const DOT_CATALOG_TURNS: Record<string, Script> = {
  plain: [[say("hi")]],
  reasoningPlain: [[think("t"), say("hi")]],
  mcp: [[MCP], [say("done")]],
  reasoningMcp: [[think("t"), MCP], [think("t2"), say("done")]],
  commentaryMcp: [[say("let me look"), MCP], [say("done")]],
  unsupportedCall: [[{ type: "function_call", name: "exec_command", arguments: JSON.stringify({ cmd: "ls" }) }], [say("done")]],
};
const RAW_CATALOG_TURNS: Record<string, Script> = {
  plain: [[say("hi")]],
  mcp: [[MCP], [say("done")]],
  exec: [[EXEC("c1")], [say("done")]],
  reasoningExec: [[think("t"), EXEC("c2")], [think("t2"), say("done")]],
  execThenMcp: [[EXEC("c3")], [MCP], [say("done")]],
  commentaryExec: [[say("checking"), EXEC("c4")], [say("done")]],
  execExecHang: [[EXEC("c5")], [EXEC("c6")], "hang"],
};

interface TurnResult {
  requests: number;
  status: string | null;
  kinds: string[];
  unseen: number;
  /** 这一轮发出去的请求里有没有 exec 跑完的输出、unsupported call 的输出。 */
  execRan: boolean;
  unsupported: boolean;
}

async function runSession(root: string, label: string, catalog: "dot" | "raw", turns: Record<string, Script>): Promise<{ selfCheck: unknown; turns: Record<string, TurnResult> }> {
  const dir = join(root, label);
  let replies: Script = [];
  let next = 0;
  const fake = await FakeResponses.start(() => {
    const r = replies[next++] ?? [say("extra")];
    return r === "hang" ? { kind: "hang" } : { kind: "ok", items: r };
  });
  const mcp = await FakeMcpServer.start({
    token: DOT_CREDENTIAL,
    tools: [{ name: "echo", description: "Echo back msg.", inputSchema: { type: "object", properties: { msg: { type: "string" } } }, reply: (a) => `echo:${String(a.msg ?? "")}` }],
  });
  const h = makeCodexHome(dir, { baseUrl: fake.baseUrl, model: "gpt-6-luna" });
  const procs = realProcesses();
  let session: DotBrainSession | null = null;
  try {
    const dm = spawnSync(CODEX_BIN, ["debug", "models", "--bundled"], { env: codexEnv(h), encoding: "utf8", timeout: 60_000 });
    if (dm.status !== 0) throw new Error(`codex debug models --bundled 失败：${dm.stderr.slice(-500)}`);
    const data = join(dir, "data");
    const work = join(data, "work");
    const tmp = join(data, "tmp");
    for (const d of [data, work, tmp]) mkdirSync(d, { recursive: true, mode: 0o700 });
    let catalogPath: string;
    if (catalog === "dot") catalogPath = await writeDotCatalog(data, TESTED_CODEX_VERSION, dm.stdout);
    else writeFileSync((catalogPath = join(data, "bundled-catalog.json")), dm.stdout, { mode: 0o600 });
    const driver = createCodexDotDriver({
      processManager: procs.pm,
      codexBinary: CODEX_BIN,
      codexHome: h.codexHome,
      platform: "linux",
      windowsSandbox: null,
      baseEnv: { PATH: "/usr/local/bin:/usr/bin:/bin", HOME: h.home, LANG: "C.UTF-8", OPENDOTS_FAKE_RESPONSES_KEY: FAKE_PROVIDER_KEY },
      version: TESTED_CODEX_VERSION,
      defaultModel: null,
      autoCompactFraction: 0.9,
      toolTimeoutSec: 30,
      modelCatalog: async () => catalogPath,
      // dotToolCheck 由别的核对管（V1、V1C），这里直接放行。
      ensureToolCheck: async (req) => ({ version: req.version, model: req.model, configFingerprint: req.fingerprint, ok: true, visibleTools: [], message: null, checkedAt: "m5chk" }),
    });
    const opened = await driver.open({
      dotId: "dot_m5chk",
      sessionId: "dses_m5chk",
      nativeThreadId: null,
      systemPrompt: "You are an OpenDots Dot. Only use the opendots_dot tools.",
      tools: [{ name: "echo", description: "Echo back msg.", parameters: { type: "object", properties: { msg: { type: "string" } } } }],
      mcp: { url: mcp.url, token: DOT_CREDENTIAL },
      model: "gpt-6-luna",
      effort: null,
      contextWindow: null,
      dirs: { cwd: work, stateDir: data, tmpDir: tmp },
      auth: {},
      denyRead: [],
    });
    session = opened.session;
    const s = session;
    let events: DotBrainEvent[] = [];
    let ended: ((status: string) => void) | null = null;
    s.onEvent((e) => {
      events.push(e);
      // 运行时的做法（server/src/dot/external/runtime.ts）：自带工具一出来就打断。
      if (e.type === "item" && e.item.kind === "builtin_tool") void s.interrupt().catch(() => {});
      if (e.type === "turn.ended") ended?.(e.status);
    });
    const out: Record<string, TurnResult> = {};
    for (const [name, script] of Object.entries(turns)) {
      replies = script;
      next = 0;
      events = [];
      const from = fake.modelRequests.length;
      const done = new Promise<string>((resolve) => (ended = resolve));
      let timer: ReturnType<typeof setTimeout> | undefined;
      const timeout = new Promise<null>((resolve) => (timer = setTimeout(() => resolve(null), 90_000)));
      await s.deliver(`turn ${name}`, "turn");
      const status = await Promise.race([done, timeout]);
      clearTimeout(timer);
      ended = null;
      const sent = fake.modelRequests.slice(from).map((r) => inputOf(r.body).map(itemText).join("\n")).join("\n");
      const kinds = events.map((e) => (e.type === "item" ? `item:${e.item.kind}${e.item.kind === "builtin_tool" ? `:${String(e.item.tool)}` : ""}` : e.type));
      out[name] = {
        requests: next,
        status,
        kinds,
        unseen: kinds.filter((k) => k === `item:builtin_tool:${UNSEEN_TOOL}`).length,
        execRan: sent.includes("Script completed"),
        unsupported: sent.includes("unsupported call"),
      };
    }
    return { selfCheck: opened.result.selfCheck, turns: out };
  } finally {
    await session?.close().catch(() => {});
    await procs.killAll();
    await mcp.stop().catch(() => {});
    await fake.stop().catch(() => {});
  }
}

export async function checkUnseenTool(): Promise<unknown> {
  assertOffline();
  const root = join(checksRoot(), "unseen-tool");
  return {
    dotCatalog: await runSession(root, "dot-catalog", "dot", DOT_CATALOG_TURNS),
    rawCatalog: await runSession(root, "raw-catalog", "raw", RAW_CATALOG_TURNS),
  };
}
