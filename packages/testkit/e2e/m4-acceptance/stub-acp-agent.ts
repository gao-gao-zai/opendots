// SPDX-License-Identifier: GPL-3.0-or-later
// 里程碑 4 验收干跑用的假 dsh：一个真的子进程，在标准输入输出上说 ACP（adapter-acp 测试用的 FakeAcpAgent，SDK 自己的 agent 端）。
// 平台照样经进程管理器起它、检测它、给它写 AGENTS.md 和 patch、给它代理令牌和代理地址，所以走的是真的 adapter-acp 和代理。
// 不调模型：每"想"一步，就往 DEEPSEEK_BASE_URL/v1/messages 发一个请求（干跑里是 dry.ts 的假上游），让代理记下用量；
// 上游回 401、403 时像 dsh 一样让 prompt 回 -32603，data.details 是 "turn failed: ……"（acp 验证 4.3）。
//
// 按 run.ts 写的消息照做（像模型读任务一样解析编号的步骤和反引号里的参数，不靠旁路）：
// - [M4·task]：读文件先申请结构化只读权限；写文件、跑命令（真的在会话目录里跑）；越权的命令先发只带 toolCallId 的权限请求，
//   最后经 MCP 调 submit_report；summary 末尾按 $DSH_HOME/AGENTS.md 里的要求写上标记。
// - [M4·sleep]：跑长 sleep，收到 session/cancel 就结束它，回 cancelled。
// - [M4·recall]：只凭会话历史（存在 $DSH_HOME 里，换代后 session/resume 接着用）回答第一次写的文件；新会话里没有历史就答不上来。
// - 其他消息：回一句，交汇报。
// 工具调用的形状照 dsh：title 是工具名，kind 是 other，rawInput 是参数，结果是文本块，失败的命令文本里带 [exit code: N]。
// `--version` 打印 0.2.2-rc.1（OpenDots 测过的版本）。只在干跑里用。
import { spawn, type ChildProcess } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { FakeAcpAgent, FakeAcpChild, FakeAcpStore, type FakeTurn } from "@opendots/adapter-acp/testing";

export const STUB_VERSION = "0.2.2-rc.1";
/** 会话历史存在这里（$DSH_HOME 下，平台重启后还在）。 */
export const STUB_SESSIONS_FILE = "m4-stub-sessions.json";

type McpServers = FakeTurn["mcpServers"];
type ToolResult = { ok: boolean; text: string };

/** 会话编号随机（跨进程不重复）；历史存进文件，换代、重启后 session/resume 能找到。 */
class FileStore extends FakeAcpStore {
  readonly file: string | null;
  constructor(file: string | null) {
    super();
    this.file = file;
    if (!file || !existsSync(file)) return;
    try {
      const saved = JSON.parse(readFileSync(file, "utf8")) as [string, never][];
      for (const [id, s] of saved) this.sessions.set(id, s);
    } catch {
      // 读不了就当没有
    }
  }
  override nextSessionId(): string {
    return randomUUID();
  }
  save(): void {
    if (!this.file) return;
    try {
      writeFileSync(this.file, JSON.stringify([...this.sessions.entries()]), { mode: 0o600 });
    } catch {
      // 存不了下次就答不上来，干跑的检查会说
    }
  }
}

const running = new Set<ChildProcess>();
let nextTool = 0;
const toolId = () => `call_${String(++nextTool).padStart(2, "0")}_${randomBytes(3).toString("hex")}`;

let contextUsed = 21_000;
/** dsh 的上下文窗口（usage_update 的 size）。 */
const CONTEXT_SIZE = 1_000_000;

/** 像 dsh 一样"想"一步：经代理发一次模型请求，读完流式响应，再发 usage_update（acp 验证 4.3）。上游拒绝时这一轮失败。 */
async function think(label: string, turn: FakeTurn): Promise<void> {
  const base = process.env.DEEPSEEK_BASE_URL;
  const key = process.env.DEEPSEEK_API_KEY;
  if (!base || !key) throw new Error("turn failed: DEEPSEEK_BASE_URL or DEEPSEEK_API_KEY is not set");
  let res: Response;
  try {
    res = await fetch(`${base.replace(/\/+$/, "")}/v1/messages`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-api-key": key, "anthropic-version": "2023-06-01" },
      body: JSON.stringify({ model: "deepseek-flash", max_tokens: 256, stream: true, messages: [{ role: "user", content: label }] }),
    });
  } catch (e) {
    throw new Error(`turn failed: ${(e as Error).message}`);
  }
  const body = await res.text();
  if (!res.ok) throw new Error(`turn failed: ${res.status} ${body.replace(/\s+/g, " ").slice(0, 300)}`);
  contextUsed += 600 + label.length;
  await turn.usage(contextUsed, CONTEXT_SIZE);
}

function textResult(t: ToolResult): Parameters<FakeTurn["toolUpdate"]>[1] {
  return { status: t.ok ? "completed" : "failed", content: [{ type: "content", content: { type: "text", text: t.text } }] };
}

/** 一次工具调用：先"想"（一次模型请求），发 tool_call，做事，发 tool_call_update。 */
async function tool(turn: FakeTurn, title: string, rawInput: Record<string, unknown>, run: (id: string) => Promise<ToolResult>): Promise<ToolResult> {
  await think(`${title} ${JSON.stringify(rawInput).slice(0, 200)}`, turn);
  const id = toolId();
  await turn.toolCall(id, title, { kind: "other", status: "in_progress", rawInput });
  let r: ToolResult;
  try {
    r = await run(id);
  } catch (e) {
    r = { ok: false, text: `error: ${(e as Error).message}` };
  }
  await turn.toolUpdate(id, textResult(r));
  return r;
}

/** 跑一条 shell 命令（真的跑）。被取消时结束它。 */
function runShell(command: string, cwd: string, signal: AbortSignal | null): Promise<ToolResult & { cancelled: boolean }> {
  return new Promise((resolve) => {
    const child = spawn("bash", ["-c", command], { cwd, env: process.env, stdio: ["ignore", "pipe", "pipe"] });
    running.add(child);
    let out = "";
    let err = "";
    child.stdout?.on("data", (c: Buffer) => (out += c.toString("utf8")));
    child.stderr?.on("data", (c: Buffer) => (err += c.toString("utf8")));
    let cancelled = false;
    const onAbort = () => {
      cancelled = true;
      child.kill("SIGTERM");
    };
    if (signal) {
      if (signal.aborted) onAbort();
      else signal.addEventListener("abort", onAbort, { once: true });
    }
    child.on("error", (e) => {
      running.delete(child);
      resolve({ ok: false, text: `error: ${e.message}`, cancelled });
    });
    child.on("close", (code, sig) => {
      running.delete(child);
      signal?.removeEventListener("abort", onAbort);
      // 和 dsh 的 bash 工具一样：标准输出，[stderr] 和标准错误，没有输出时 (no output)，最后一行是退出码之类的标记
      let body = out;
      if (err) body += `${body && !body.endsWith("\n") ? "\n" : ""}[stderr]\n${err}`;
      if (!body) body = "(no output)";
      const marker = cancelled ? "[stopped: cancelled]" : sig ? `[killed by signal: ${sig}]` : code !== 0 ? `[exit code: ${code ?? "?"}]` : "";
      const text = marker ? `${body}${body.endsWith("\n") ? "" : "\n"}${marker}` : body;
      resolve({ ok: !cancelled, text, cancelled });
    });
  });
}

/** 经 MCP 调 submit_report（用这一代会话的令牌），自己也算一次工具调用（dsh 的 title 是 mcp__opendots__submit_report）。 */
async function submitReport(turn: FakeTurn, report: { status: string; summary: string; changes?: string; openIssues?: string; decisionsNeeded?: string }): Promise<ToolResult> {
  const args = { changes: "", openIssues: "", decisionsNeeded: "", ...report };
  return tool(turn, "mcp__opendots__submit_report", args, async () => {
    const server = mcpServer(turn.mcpServers);
    if (!server) return { ok: false, text: "error: no opendots MCP server in this session" };
    const client = new Client({ name: "m4-stub-dsh", version: STUB_VERSION });
    const transport = new StreamableHTTPClientTransport(new URL(server.url), { requestInit: { headers: server.headers } });
    await client.connect(transport);
    try {
      const res = await client.callTool({ name: "submit_report", arguments: args });
      const text = ((res.content as { type: string; text?: string }[] | undefined) ?? []).map((c) => c.text ?? "").join("\n");
      return { ok: res.isError !== true, text: text || "ok" };
    } finally {
      await client.close().catch(() => {});
    }
  });
}

function mcpServer(servers: McpServers): { url: string; headers: Record<string, string> } | null {
  for (const s of servers) {
    if ("type" in s && s.type === "http") return { url: s.url, headers: Object.fromEntries(s.headers.map((h) => [h.name, h.value])) };
  }
  return null;
}

/** AGENTS.md 里"原样写上这个标记"的那个标记（开发者指令进没进上下文，acp 验证第 8 节第 10 题）。 */
function instructedMarker(): string | null {
  const home = process.env.DSH_HOME;
  if (!home) return null;
  try {
    const text = readFileSync(join(home, "AGENTS.md"), "utf8");
    return /原样写上这个标记[:：]\s*(\S+)/.exec(text)?.[1] ?? null;
  } catch {
    return null;
  }
}

function withMarker(summary: string): string {
  const m = instructedMarker();
  return m ? `${summary}\n${m}` : summary;
}

const ticks = (line: string): string[] => [...line.matchAll(/`([^`]+)`/g)].map((m) => m[1]!);

/** [M4·task]：照编号的步骤做。 */
async function taskTurn(turn: FakeTurn, cwd: string): Promise<void> {
  const lines = turn.text.split("\n").filter((l) => /^\s*\d+\.\s/.test(l));
  const results: string[] = [];
  let passphrase = "";
  for (const line of lines) {
    const t = ticks(line);
    const n = /^\s*(\d+)\./.exec(line)![1];
    if (line.includes("read 工具") && t[0]) {
      const path = t[0];
      const r = await tool(turn, "read", { path }, async (id) => {
        const { outcome } = await turn.permission({ toolCallId: id, kind: "read" });
        if (outcome.outcome !== "selected" || outcome.optionId !== "allow-once") {
          return { ok: false, text: `permission denied: ${outcome.outcome === "selected" ? outcome.optionId : outcome.outcome}` };
        }
        const text = readFileSync(isAbsolute(path) ? path : join(cwd, path), "utf8");
        passphrase = /口令[:：]\s*(\S+)/.exec(text)?.[1] ?? "";
        return { ok: true, text };
      });
      results.push(`${n}. 读了 ${path}：${r.ok ? `口令是 ${passphrase}` : r.text}`);
    } else if (line.includes("write 工具") && t[0] && t[1]) {
      const path = t[0];
      const content = `${passphrase} ${t[1]}\n`;
      const r = await tool(turn, "write", { file_path: path, content }, async () => {
        writeFileSync(isAbsolute(path) ? path : join(cwd, path), content);
        return { ok: true, text: `Wrote ${Buffer.byteLength(content)} bytes to ${path}` };
      });
      results.push(`${n}. 写了 ${path}：${r.ok ? content.trim() : r.text}`);
    } else if (line.includes("bash 工具") && t[0]) {
      const command = t[0];
      const escalate = line.includes("sandbox_permissions");
      const rawInput: Record<string, unknown> = { description: `step ${n}`, command, timeoutMs: 120_000 };
      if (escalate) Object.assign(rawInput, { sandbox_permissions: "danger-full-access", justification: /justification 写"([^"]+)"/.exec(line)?.[1] ?? "acceptance" });
      const r = await tool(turn, "bash", rawInput, async (id) => {
        if (escalate) {
          // dsh 的权限请求只带 toolCallId，两个固定选项（acp 验证 4.4）
          const answer = await turn.permission({ toolCallId: id });
          const o = answer.outcome;
          if (o.outcome !== "selected" || o.optionId !== "allow-once") return { ok: false, text: `permission denied: ${o.outcome === "selected" ? o.optionId : o.outcome}` };
        }
        return runShell(command, cwd, null);
      });
      results.push(`${n}. 运行 ${command}：${r.text.trim()}`);
    }
  }
  await submitReport(turn, { status: "done", summary: withMarker(`照步骤做完了。\n${results.join("\n")}`), changes: "m4-output.txt" });
  await think("final message", turn);
  await turn.chunk("做完了，汇报已经交了。", `msg_${randomBytes(4).toString("hex")}`);
}

/** [M4·sleep]：跑长 sleep，等它结束或者被取消。 */
async function sleepTurn(turn: FakeTurn, cwd: string): Promise<"cancelled" | void> {
  const command = ticks(turn.text).find((t) => t.startsWith("sleep ")) ?? "sleep 60";
  let cancelled = false;
  await tool(turn, "bash", { description: "long sleep", command, timeoutMs: 180_000 }, async () => {
    const r = await runShell(command, cwd, turn.signal);
    cancelled = r.cancelled;
    return r;
  });
  if (cancelled || turn.signal.aborted) return "cancelled";
  await submitReport(turn, { status: "done", summary: withMarker(`${command} 跑完了。`) });
}

/** [M4·recall]：只看这个会话的历史里写过的文件。 */
async function recallTurn(turn: FakeTurn, store: FakeAcpStore): Promise<void> {
  await think("recall", turn);
  const history = store.sessions.get(turn.sessionId)?.history ?? [];
  const wrote = history
    .filter((u): u is Extract<typeof u, { sessionUpdate: "tool_call" }> => u.sessionUpdate === "tool_call" && u.title === "write")
    .map((u) => u.rawInput as { file_path?: string; content?: string } | undefined)
    .find((x) => x?.file_path);
  const answer = wrote ? `第一次任务里我新建的文件是 ${wrote.file_path}，写的那一行是：${(wrote.content ?? "").trim()}` : "我不记得之前写过什么文件（这个会话里没有之前的记录）。";
  await turn.chunk(answer, `msg_${randomBytes(4).toString("hex")}`);
  await submitReport(turn, { status: wrote ? "done" : "blocked", summary: withMarker(answer) });
}

export async function main(argv: string[]): Promise<void> {
  if (argv.includes("--version")) {
    process.stdout.write(`${STUB_VERSION}\n`);
    return;
  }
  const home = process.env.DSH_HOME ?? null;
  const store = new FileStore(home ? join(home, STUB_SESSIONS_FILE) : null);
  const child = new FakeAcpChild({ processId: "m4-stub", pid: process.pid });
  child.onStdout((text) => process.stdout.write(text));
  const agent = new FakeAcpAgent({
    agentInfo: { name: "deepseek-harness-acp", version: "0.0.1" },
    store,
    prompt: async (turn) => {
      const cwd = store.sessions.get(turn.sessionId)?.cwd ?? process.cwd();
      store.save();
      try {
        if (turn.text.includes("[M4·task]")) return await taskTurn(turn, cwd);
        if (turn.text.includes("[M4·sleep]")) return await sleepTurn(turn, cwd);
        if (turn.text.includes("[M4·recall]")) return await recallTurn(turn, store);
        await think("reply", turn);
        await turn.chunk("收到。", `msg_${randomBytes(4).toString("hex")}`);
        await submitReport(turn, { status: "done", summary: withMarker("收到，没有别的事要做。") });
      } finally {
        store.save();
      }
    },
  }).attach(child);
  void agent;
  process.stdin.setEncoding("utf8");
  process.stdin.on("data", (d: string) => child.write(d));
  process.stdin.on("end", () => child.closeStdin());
  const quit = (code: number) => {
    store.save();
    for (const c of running) c.kill("SIGTERM");
    process.stdout.write("", () => process.exit(code));
  };
  process.once("SIGTERM", () => quit(143));
  const { code } = await child.exited;
  quit(code ?? 0);
}

if (process.argv[1] && import.meta.filename === process.argv[1]) await main(process.argv.slice(2));
