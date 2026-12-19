// SPDX-License-Identifier: GPL-3.0-or-later
// 服务器上的假 codex（m7-spec 15.1"假 codex"、15.2 的"一轮 Codex"）：一个可执行的 node 脚本，放进假远端或本机 sshd 的临时 home 的
// PATH 里，说 `codex app-server` 的 JSON-RPC 最少的几句，真的 Codex 驱动（adapter-codex）经进程管理器、助手、ssh 跟它对话。
// 不调真 codex、不调模型、不联网。
//
// - `codex --version`：打 `codex-cli 0.169.0`；
// - `codex sandbox ... -- <命令>`：没有沙箱，直接跑 `--` 后面的命令（W1 的探测照实报"用不了"）；
// - `codex app-server`：initialize、thread/start、thread/resume（沙箱照请求里的权限配置回报）、account/read、
//   turn/start（马上发 turn/started 和一条 agentMessage，等 `<控制目录>/go-<线程编号>` 出现才发 turn/completed）、thread/unsubscribe；
//   stdin 关了就退出。
// - 每个 app-server 进程把 argv、cwd、几个环境变量和收到的每个请求的方法名记进 `<控制目录>/record.jsonl`。
import { posix } from "node:path";

export interface RemoteFakeCodex {
  /** 脚本内容（装进服务器 PATH 里叫 codex）。 */
  script: string;
  /** 记录文件。 */
  record: string;
  /** 放行某个线程这一轮的文件。 */
  goFile(threadId: string): string;
}

export interface FakeCodexRecord {
  kind: "start" | "request";
  pid: number;
  argv?: string[];
  cwd?: string;
  env?: Record<string, string | null>;
  method?: string;
  threadId?: string;
  inputText?: string;
}

/** 解析记录文件的内容（读不到传 null）。 */
export function parseFakeCodexRecords(text: string | null): FakeCodexRecord[] {
  if (text === null) return [];
  return text
    .split("\n")
    .filter((l) => l !== "")
    .map((l) => JSON.parse(l) as FakeCodexRecord);
}

/**
 * 生成假 codex。controlDir 是服务器上的绝对路径（记录、放行文件都在这里；脚本自己建）。
 * reply 是这一轮的回复文字，默认"看完了"。
 */
export function remoteFakeCodex(o: { node: string; controlDir: string; reply?: string }): RemoteFakeCodex {
  const record = posix.join(o.controlDir, "record.jsonl");
  const script = `#!${o.node}
"use strict";
const fs = require("node:fs");
const path = require("node:path");
const cp = require("node:child_process");
const DIR = ${JSON.stringify(o.controlDir)};
const REC = ${JSON.stringify(record)};
const REPLY = ${JSON.stringify(o.reply ?? "看完了")};
const args = process.argv.slice(2);
if (args[0] === "--version") { process.stdout.write("codex-cli 0.169.0\\n"); process.exit(0); }
if (args[0] === "sandbox") {
  const i = args.indexOf("--");
  if (i < 0 || i + 1 >= args.length) process.exit(2);
  const r = cp.spawnSync(args[i + 1], args.slice(i + 2), { stdio: "inherit" });
  process.exit(r.status === null ? 1 : r.status);
}
if (args[0] !== "app-server") { process.stderr.write("fake codex: 不认识的命令\\n"); process.exit(2); }
fs.mkdirSync(DIR, { recursive: true });
const rec = (o) => fs.appendFileSync(REC, JSON.stringify({ pid: process.pid, ...o }) + "\\n");
const pick = (k) => (process.env[k] === undefined ? null : process.env[k]);
rec({ kind: "start", argv: args, cwd: process.cwd(), env: { HOME: pick("HOME"), CODEX_HOME: pick("CODEX_HOME"), TMPDIR: pick("TMPDIR"), PATH: pick("PATH") } });
const send = (m) => process.stdout.write(JSON.stringify(m) + "\\n");
const now = () => Math.floor(Date.now() / 1000);
let seq = 0;
let threadId = "thr-fake-" + process.pid;
function sandboxOf(p) {
  if (p.sandbox === "danger-full-access") return { sandbox: { type: "dangerFullAccess" }, profile: null };
  const name = p.config && p.config.default_permissions;
  const prof = name && p.config.permissions && p.config.permissions[name];
  if (!prof) return { sandbox: { type: "readOnly", networkAccess: false }, profile: null };
  const net = !!(prof.network && prof.network.enabled);
  const fsCfg = prof.filesystem || {};
  const sandbox = prof.extends === ":workspace"
    ? { type: "workspaceWrite", writableRoots: [], networkAccess: net, excludeTmpdirEnvVar: false, excludeSlashTmp: fsCfg[":slash_tmp"] === "read" }
    : { type: "readOnly", networkAccess: net };
  return { sandbox, profile: { id: name, extends: prof.extends } };
}
function threadStart(p) {
  const { sandbox, profile } = sandboxOf(p);
  const t = now();
  return {
    thread: { id: threadId, environments: [{ environmentId: "local", cwd: p.cwd, runtimeWorkspaceRoots: [p.cwd] }], extra: null, sessionId: threadId, forkedFromId: null, attachedToThreadId: null, parentThreadId: null, preview: "", ephemeral: false, section: null, sectionEnteredAt: null, projectId: null, historyMode: "paginated", modelProvider: "openai", model: p.model || "gpt-fake", reasoningEffort: null, createdAt: t, updatedAt: t, recencyAt: t, status: { type: "idle" }, path: null, cwd: p.cwd, cliVersion: "0.169.0", originator: "opendots", source: "vscode", canAcceptDirectInput: true, threadSource: null, agentNickname: null, agentRole: null, gitInfo: null, name: null, daybreakEnabled: null, turns: [] },
    model: p.model || "gpt-fake", modelProvider: "openai", serviceTier: null, disabledPluginIds: [], cwd: p.cwd, runtimeWorkspaceRoots: [p.cwd], instructionSources: [],
    approvalPolicy: p.approvalPolicy, approvalsReviewer: p.approvalsReviewer, sandbox, activePermissionProfile: profile, reasoningEffort: null, multiAgentMode: "explicitRequestOnly",
  };
}
function turnObj(id, status, items) {
  return { id, rootTurnId: id, items, itemsView: items.length ? "summary" : "notLoaded", status, error: null, startedAt: now(), completedAt: status === "completed" ? now() : null, durationMs: null };
}
function runTurn(turnId) {
  send({ method: "turn/started", params: { threadId, turn: turnObj(turnId, "inProgress", []) } });
  const msg = { type: "agentMessage", moderation: null, id: "msg-" + turnId, text: REPLY, phase: "final_answer", memoryCitation: null, delivery: null, questions: null, startedAtMs: Date.now(), completedAtMs: Date.now() };
  send({ method: "item/completed", params: { item: msg, threadId, turnId } });
  const go = path.join(DIR, "go-" + threadId);
  const tick = setInterval(() => {
    if (!fs.existsSync(go)) return;
    clearInterval(tick);
    fs.rmSync(go, { force: true });
    send({ method: "turn/completed", params: { threadId, turn: turnObj(turnId, "completed", [msg]) } });
  }, 25);
}
let buf = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (c) => {
  buf += c;
  let i;
  while ((i = buf.indexOf("\\n")) >= 0) {
    const line = buf.slice(0, i);
    buf = buf.slice(i + 1);
    let m;
    try { m = JSON.parse(line); } catch { continue; }
    if (m.id === undefined || m.method === undefined) continue;
    const p = m.params || {};
    rec({ kind: "request", method: m.method, threadId: p.threadId ?? threadId, ...(m.method === "turn/start" ? { inputText: p.input?.filter((i) => i.type === "text").map((i) => i.text).join("\\n") } : {}) });
    switch (m.method) {
      case "initialize":
        send({ id: m.id, result: { userAgent: "opendots/0.169.0 (Linux; x86_64) unknown (opendots; 0.0.0)", codexHome: process.env.CODEX_HOME || path.join(process.env.HOME || "/", ".codex"), platformFamily: "unix", platformOs: "linux" } });
        break;
      case "thread/start":
        send({ id: m.id, result: threadStart(p) });
        break;
      case "thread/resume":
        if (!/^thr-fake-\\d+$/.test(p.threadId)) {
          send({ id: m.id, error: { code: -32602, message: "找不到测试线程" } });
          break;
        }
        threadId = p.threadId;
        send({ id: m.id, result: threadStart(p) });
        break;
      case "account/read":
        send({ id: m.id, result: { account: null, requiresOpenaiAuth: true } });
        break;
      case "turn/start": {
        const turnId = "turn-" + process.pid + "-" + (++seq);
        send({ id: m.id, result: { turn: turnObj(turnId, "inProgress", []) } });
        runTurn(turnId);
        break;
      }
      case "thread/unsubscribe":
        send({ id: m.id, result: { status: "unsubscribed" } });
        break;
      default:
        send({ id: m.id, error: { code: -32601, message: "fake codex: 不支持 " + m.method } });
    }
  }
});
process.stdin.on("end", () => process.exit(0));
`;
  return { script, record, goFile: (threadId) => posix.join(o.controlDir, `go-${threadId}`) };
}
