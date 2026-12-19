// SPDX-License-Identifier: GPL-3.0-or-later
// 生成回放转录（m1-spec 9.4）：Codex 发来的帧取自 spike 日志（spikes/codex-app-server/logs，真实的 0.169.0），
// 只把临时目录、客户端名换掉；spike 没有覆盖到的帧（审批、提问、额度受限、文件改动）按生成的类型补写。
// 我们发出的帧一律手写成字面量，不调用适配器的代码，这样转录才是真的断言。
// 用法（仓库根目录）：node packages/adapter-codex/test/fixtures/build.ts
import { readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

type Json = null | boolean | number | string | Json[] | { [k: string]: Json };
type Obj = { [k: string]: Json };
type Entry = { type: string; [k: string]: Json };

const here = dirname(fileURLToPath(import.meta.url));
const logsDir = join(here, "../../../../spikes/codex-app-server/logs");

export const CWD = "/work/ws1";
const THREAD = "00dc6acf-ac02-7000-8000-000000000002";
const SPIKE_CWD = /\/tmp\/opendots-codex-spike-[A-Za-z0-9]+/g;

function clean<T>(v: T): T {
  return JSON.parse(JSON.stringify(v).replace(SPIKE_CWD, CWD).replaceAll("opendots-spike", "opendots")) as T;
}

function load(name: string): Obj[] {
  return readFileSync(join(logsDir, name), "utf8")
    .split("\n")
    .filter((l) => l.trim() !== "")
    .map((l) => JSON.parse(l) as Obj)
    .filter((r) => r.dir === "in")
    .map((r) => clean(r.msg as Obj));
}

const steerLog = load("steer.jsonl");
const interruptLog = load("interrupt.jsonl");
const compactLog = load("compact-compact.jsonl");
const resumeLog = load("compact-resume.jsonl");

function method(m: Obj): string | null {
  return typeof m.method === "string" ? m.method : null;
}
function params(m: Obj): Obj {
  return m.params as Obj;
}
function itemType(m: Obj): string | null {
  const item = (params(m)?.item ?? null) as Obj | null;
  return item && typeof item.type === "string" ? item.type : null;
}
/** 日志里第 n 个（从 0 起）满足条件的帧。 */
function pick(log: Obj[], pred: (m: Obj) => boolean, n = 0): Obj {
  const all = log.filter(pred);
  const m = all[n];
  if (!m) throw new Error("日志里找不到需要的帧");
  return structuredClone(m);
}
const isM = (name: string, type?: string) => (m: Obj) => method(m) === name && (type === undefined || itemType(m) === type);

const out = (frame: Obj, note?: string): Entry => ({ type: "expect_outbound", frame, ...(note ? { note } : {}) });
const inn = (frame: Obj, note?: string): Entry => ({ type: "emit_inbound", frame, ...(note ? { note } : {}) });
const note = (text: string): Entry => ({ type: "note", text });
const exit = (code: number | null, signal: string | null = null): Entry => ({ type: "runtime_exit", code, signal });

// ---------- 打开会话 ----------

const DENY = { "/home/u/.local/share/opendots": "deny", "/home/u/.ssh": "deny", "/home/u/.codex/auth.json": "deny" };
const MCP = {
  opendots: {
    url: "http://127.0.0.1:4777/mcp",
    http_headers: { Authorization: "Bearer tok-gen3" },
    default_tools_approval_mode: "approve",
  },
};
const ENV_POLICY = (set: Obj) => ({
  inherit: "core",
  ignore_default_excludes: false,
  exclude: ["*_PROXY", "CODEX_*", "OPENDOTS_*"],
  set,
});

function initSeq(): Entry[] {
  return [
    out({
      id: "$id:init",
      method: "initialize",
      params: { clientInfo: { name: "opendots", title: "OpenDots", version: "0.1.0" }, capabilities: { experimentalApi: false, requestAttestation: false } },
    }),
    inn({ ...pick(steerLog, (m) => (m.result as Obj | undefined)?.userAgent !== undefined), id: "$id:init" }),
    out({ method: "initialized" }),
  ];
}

type Sandbox = Obj;
function threadResponse(id: string, base: Obj, over: { approvalPolicy: string; sandbox: Sandbox; profile: Obj | null }): Obj {
  const r = structuredClone(base.result as Obj);
  r.approvalPolicy = over.approvalPolicy;
  r.sandbox = over.sandbox;
  r.activePermissionProfile = over.profile;
  r.reasoningEffort = "low";
  return { id, result: r };
}

const startResponseBase = pick(steerLog, (m) => (m.result as Obj | undefined)?.thread !== undefined);
const WS_SANDBOX = { type: "workspaceWrite", writableRoots: [], networkAccess: false, excludeTmpdirEnvVar: false, excludeSlashTmp: false };
const WS_PROFILE = { id: "opendots", extends: ":workspace" };

/** workspace_write、不联网的新会话。 */
function openWorkspace(opts: { sandbox?: Sandbox; profile?: Obj | null } = {}): Entry[] {
  return [
    ...initSeq(),
    out(
      {
        id: "$id:start",
        method: "thread/start",
        params: {
          model: "gpt-6-luna",
          cwd: CWD,
          approvalPolicy: "on-request",
          approvalsReviewer: "user",
          developerInstructions: "完成后调用 submit_report 汇报。",
          config: {
            model_reasoning_effort: "low",
            shell_environment_policy: ENV_POLICY({ LANG: "C.UTF-8" }),
            mcp_servers: MCP,
            permissions: { opendots: { extends: ":workspace", filesystem: DENY, network: { enabled: false } } },
            default_permissions: "opendots",
          },
        },
      },
      "thread/start 带完整配置（D-162）",
    ),
    inn(pick(steerLog, isM("remoteControl/status/changed"))),
    inn(
      threadResponse("$id:start", startResponseBase, {
        approvalPolicy: "on-request",
        sandbox: opts.sandbox ?? WS_SANDBOX,
        profile: opts.profile === undefined ? WS_PROFILE : opts.profile,
      }),
    ),
    inn(pick(steerLog, isM("thread/started"))),
    inn({ method: "mcpServer/startupStatus/updated", params: { threadId: THREAD, name: "opendots", status: "starting", error: null, failureReason: null } }),
    inn({ method: "mcpServer/startupStatus/updated", params: { threadId: THREAD, name: "opendots", status: "ready", error: null, failureReason: null } }),
  ];
}

// ---------- 轮次 ----------

const STEER_TURN = "00dc6acf-ac03-7000-8000-000000000003";
const INT_TURN = "00dc6acf-ac09-7000-8000-000000000009";
const INT_THREAD = "00dc6acf-ac08-7000-8000-000000000008";

function turnStart(text: string, response: Obj, idName = "t1"): Entry[] {
  return [
    out({ id: `$id:${idName}`, method: "turn/start", params: { threadId: THREAD, input: [{ type: "text", text, text_elements: [] }] } }),
    inn({ ...response, id: `$id:${idName}` }),
  ];
}

/** 把 interrupt 日志里的帧挪到同一个线程编号上，好和打开会话的帧接起来。 */
function rethread<T>(v: T): T {
  return JSON.parse(JSON.stringify(v).replaceAll(INT_THREAD, THREAD)) as T;
}

function syntheticTurnCompleted(turnId: string, status: string, error: Json): Obj {
  return {
    method: "turn/completed",
    params: {
      threadId: THREAD,
      turn: { id: turnId, rootTurnId: turnId, items: [], itemsView: "notLoaded", status, error, startedAt: 1262304285, completedAt: 1794678300, durationMs: 15000 },
    },
  };
}

function syntheticTurnStarted(turnId: string): Obj {
  return {
    method: "turn/started",
    params: {
      threadId: THREAD,
      turn: { id: turnId, rootTurnId: turnId, items: [], itemsView: "notLoaded", status: "inProgress", error: null, startedAt: 1262304285, completedAt: null, durationMs: null },
    },
  };
}

function syntheticTurnResponse(turnId: string): Obj {
  return { result: { turn: { id: turnId, rootTurnId: turnId, items: [], itemsView: "notLoaded", status: "inProgress", error: null, startedAt: null, completedAt: null, durationMs: null } } };
}

const FILE_ITEM = "call_patch_1";
function fileChangeItem(status: string): Obj {
  return {
    type: "fileChange",
    id: FILE_ITEM,
    status,
    changes: [
      { path: `${CWD}/src/a.ts`, kind: { type: "update", move_path: null }, diff: "--- a/src/a.ts\n+++ b/src/a.ts\n@@ -1,2 +1,3 @@\n keep\n-old\n+new\n+added\n" },
      { path: `${CWD}/NOTES.md`, kind: { type: "add" }, diff: "# 记录\n第二行\n" },
      { path: `${CWD}/old.txt`, kind: { type: "delete" }, diff: "gone\n" },
    ],
    startedAtMs: 1794678300000,
    completedAtMs: status === "inProgress" ? null : 1794678300100,
  };
}

function itemNote(kind: "item/started" | "item/completed", turnId: string, item: Obj): Obj {
  const p: Obj = { item, threadId: THREAD, turnId };
  if (kind === "item/started") p.startedAtMs = 1794678300000;
  else p.completedAtMs = 1794678300100;
  return { method: kind, params: p };
}

function turnNormal(): Entry[] {
  return [
    ...openWorkspace(),
    note("一轮正常结束：命令、文件改动、回复、用量、额度"),
    ...turnStart("Run exactly `sleep 20 && echo done` in the shell, then reply with only its output.", pick(steerLog, (m) => (m.result as Obj | undefined)?.turn !== undefined)),
    inn(pick(steerLog, isM("thread/status/changed"))),
    inn(pick(steerLog, isM("turn/started"))),
    inn(pick(steerLog, isM("item/started", "userMessage"))),
    inn(pick(steerLog, isM("item/completed", "userMessage"))),
    inn(pick(steerLog, isM("item/started", "commandExecution"))),
    inn(pick(steerLog, isM("item/commandExecution/outputDelta"))),
    inn(pick(steerLog, isM("item/completed", "commandExecution"))),
    inn(itemNote("item/started", STEER_TURN, fileChangeItem("inProgress"))),
    inn(itemNote("item/completed", STEER_TURN, fileChangeItem("completed"))),
    inn(pick(steerLog, isM("item/started", "agentMessage"))),
    inn(pick(steerLog, isM("item/agentMessage/delta"))),
    inn(pick(steerLog, isM("item/completed", "agentMessage"))),
    inn(pick(steerLog, isM("thread/tokenUsage/updated"), 3)),
    inn(pick(steerLog, isM("account/rateLimits/updated"), 3)),
    inn(pick(steerLog, isM("thread/status/changed"), 1)),
    inn(pick(steerLog, isM("turn/completed"))),
    note("测试调用 close()"),
    out({ id: "$id:unsub", method: "thread/unsubscribe", params: { threadId: THREAD } }),
    inn({ id: "$id:unsub", result: { status: "unsubscribed" } }),
    exit(0),
  ];
}

function steer(): Entry[] {
  const steerOut = (name: string, text: string, expected = STEER_TURN) =>
    out({ id: `$id:${name}`, method: "turn/steer", params: { threadId: THREAD, input: [{ type: "text", text, text_elements: [] }], expectedTurnId: expected } });
  return [
    ...openWorkspace(),
    ...turnStart("Run exactly `sleep 20 && echo done` in the shell, then reply with only its output.", pick(steerLog, (m) => (m.result as Obj | undefined)?.turn !== undefined)),
    inn(pick(steerLog, isM("turn/started"))),
    inn(pick(steerLog, isM("item/started", "commandExecution"))),
    note("测试插话两次（执行器已经合并过，4.4）"),
    steerOut("s1", "Also end your reply with the word BANANA."),
    inn({ id: "$id:s1", result: { turnId: STEER_TURN } }),
    inn(pick(steerLog, isM("item/started", "userMessage"), 1)),
    inn(pick(steerLog, isM("item/completed", "userMessage"), 1)),
    steerOut("s2", "Also end your reply with the word CHERRY."),
    inn({ id: "$id:s2", result: { turnId: STEER_TURN } }),
    inn(pick(steerLog, isM("item/completed", "commandExecution"))),
    note("轮次刚结束的竞态：Codex 先拒绝插话，再发 turn/completed"),
    steerOut("s3", "late"),
    inn({ error: { code: -32600, message: "no active turn to steer" }, id: "$id:s3" }),
    inn(pick(steerLog, isM("turn/completed"))),
    note("之后的插话在本地就判定为没有进行中的轮次，不发帧"),
  ];
}

function steerMismatch(): Entry[] {
  const next = "00dc6acf-ac07-7000-8000-000000000007";
  return [
    ...openWorkspace(),
    ...turnStart("first", pick(steerLog, (m) => (m.result as Obj | undefined)?.turn !== undefined)),
    inn(pick(steerLog, isM("turn/started"))),
    out({ id: "$id:s1", method: "turn/steer", params: { threadId: THREAD, input: [{ type: "text", text: "more", text_elements: [] }], expectedTurnId: STEER_TURN } }),
    inn({ error: { code: -32600, message: `expected active turn id \`${STEER_TURN}\` but found \`${next}\`` }, id: "$id:s1" }),
  ];
}

function interrupt(): Entry[] {
  const L = interruptLog.map(rethread);
  return [
    ...openWorkspace(),
    ...turnStart("Run exactly `sleep 20 && echo done` in the shell, then reply with only its output.", pick(L, (m) => (m.result as Obj | undefined)?.turn !== undefined)),
    inn(pick(L, isM("thread/status/changed"))),
    inn(pick(L, isM("turn/started"))),
    inn(pick(L, isM("item/started", "userMessage"))),
    inn(pick(L, isM("item/completed", "userMessage"))),
    inn(pick(L, isM("item/started", "commandExecution"))),
    note("测试调用 interrupt()"),
    out({ id: "$id:int", method: "turn/interrupt", params: { threadId: THREAD, turnId: INT_TURN } }),
    inn(pick(L, isM("thread/tokenUsage/updated"))),
    inn(pick(L, isM("account/rateLimits/updated"))),
    inn({ id: "$id:int", result: {} }),
    inn(pick(L, isM("thread/status/changed"), 1)),
    inn(pick(L, isM("turn/completed"))),
    note("命令在 turn/completed 之后 16.7 秒才完成（D-122）"),
    inn(pick(L, isM("item/commandExecution/outputDelta"))),
    inn(pick(L, isM("item/completed", "commandExecution"))),
  ];
}

// ---------- 服务端请求 ----------

const T2 = "00dc6acf-ac0f-7000-8000-00000000000f";

function approvals(): Entry[] {
  const base = { threadId: THREAD, turnId: T2 };
  return [
    ...openWorkspace(),
    ...turnStart("装依赖并改文件", syntheticTurnResponse(T2)),
    inn(syntheticTurnStarted(T2)),
    note("命令审批 → 批准"),
    inn({
      id: 0,
      method: "item/commandExecution/requestApproval",
      params: {
        ...base,
        kind: "command",
        itemId: "call_cmd_1",
        startedAtMs: 1794678301000,
        approvalId: null,
        environmentId: "local",
        reason: "需要联网安装依赖",
        networkApprovalContext: null,
        command: "npm install",
        cwd: CWD,
        commandActions: [{ type: "unknown", command: "npm install" }],
        proposedExecpolicyAmendment: null,
        proposedNetworkPolicyAmendments: null,
      },
    }),
    out({ id: 0, result: { decision: "accept" } }),
    inn({ method: "serverRequest/resolved", params: { threadId: THREAD, requestId: 0 } }),
    note("文件改动审批 → 拒绝"),
    inn(itemNote("item/started", T2, fileChangeItem("inProgress"))),
    inn({ id: 1, method: "item/fileChange/requestApproval", params: { ...base, itemId: FILE_ITEM, startedAtMs: 1794678302000, reason: null, grantRoot: null } }),
    out({ id: 1, result: { decision: "decline" } }),
    inn(itemNote("item/completed", T2, fileChangeItem("declined"))),
    note("权限审批（能授予联网）→ 授予"),
    inn({
      id: 2,
      method: "item/permissions/requestApproval",
      params: {
        ...base,
        itemId: "call_perm_1",
        environmentId: "local",
        startedAtMs: 1794678303000,
        cwd: CWD,
        reason: "要下载测试数据",
        permissions: { network: { enabled: true }, fileSystem: null },
      },
    }),
    out({ id: 2, result: { permissions: { network: { enabled: true } }, scope: "turn" } }),
    note("提问 → 文字回答"),
    inn({
      id: 3,
      method: "item/tool/requestUserInput",
      params: {
        ...base,
        itemId: "call_q_1",
        questions: [{ id: "pm", header: "包管理器", question: "用 npm 还是 pnpm？", isOther: true, isSecret: false, options: [{ label: "npm", description: "" }, { label: "pnpm", description: "更快" }] }],
        isBlocking: true,
        autoResolutionMs: null,
      },
    }),
    out({ id: 3, result: { answers: { pm: { answers: ["pnpm"] } } } }),
    note("你自己配置的 MCP 服务要调用工具（D-159）→ 批准"),
    inn({
      id: 4,
      method: "mcpServer/elicitation/request",
      params: {
        ...base,
        serverName: "linear",
        mode: "form",
        _meta: { codex_approval_kind: "mcp_tool_call" },
        message: "Allow linear.create_issue?",
        requestedSchema: { type: "object", properties: {} },
      },
    }),
    out({ id: 4, result: { action: "accept", content: {}, _meta: null } }),
    note("旧版命令审批 → 拒绝"),
    inn({
      id: 5,
      method: "execCommandApproval",
      params: { conversationId: THREAD, callId: "call_legacy_1", approvalId: null, command: ["rm", "-rf", "build"], cwd: CWD, reason: null, parsedCmd: [] },
    }),
    out({ id: 5, result: { decision: { denied: { rejection: "用户拒绝了这个操作" } } } }),
    note("旧版补丁审批 → 批准"),
    inn({
      id: 6,
      method: "applyPatchApproval",
      params: { conversationId: THREAD, callId: "call_legacy_2", fileChanges: { [`${CWD}/b.ts`]: { type: "add", content: "x\n" } }, reason: null, grantRoot: null },
    }),
    out({ id: 6, result: { decision: "approved" } }),
    inn(syntheticTurnCompleted(T2, "completed", null)),
  ];
}

function unknownRequests(): Entry[] {
  const base = { threadId: THREAD, turnId: T2 };
  return [
    ...openWorkspace(),
    ...turnStart("随便做点什么", syntheticTurnResponse(T2)),
    inn(syntheticTurnStarted(T2)),
    inn({ id: 10, method: "item/tool/call", params: { ...base, callId: "dyn_1", namespace: null, tool: "lookup", arguments: {} } }),
    out({ id: 10, error: { code: -32601, message: "OpenDots 没有注册动态工具" } }),
    inn({ id: 11, method: "account/chatgptAuthTokens/refresh", params: { reason: "unauthorized", previousAccountId: null } }),
    out({ id: 11, error: { code: -32601, message: "OpenDots 不代管 Codex 的登录" } }),
    inn({ id: 12, method: "attestation/generate", params: {} }),
    out({ id: 12, error: { code: -32601, message: "OpenDots 不提供 attestation" } }),
    inn({
      id: 13,
      method: "mcpServer/elicitation/request",
      params: { ...base, serverName: "linear", mode: "form", _meta: null, message: "Pick a project", requestedSchema: { type: "object", properties: {} } },
    }),
    out({ id: 13, result: { action: "decline", content: null, _meta: null } }),
    inn({ id: 14, method: "item/brandNew/request", params: { threadId: THREAD } }),
    out({ id: 14, error: { code: -32601, message: "method not found: item/brandNew/request" } }),
    note("这一轮照常结束，不挂死（D-142）"),
    inn(syntheticTurnCompleted(T2, "completed", null)),
  ];
}

function usageLimit(): Entry[] {
  const limitErr = { message: "You've hit your usage limit. Try again later.", codexErrorInfo: "usageLimitExceeded", additionalDetails: null, misalignment: null };
  const rate = (used: number, reached: string | null) => ({
    method: "account/rateLimits/updated",
    params: {
      rateLimits: {
        limitId: "codex",
        limitName: null,
        normalModelSlug: null,
        primary: { usedPercent: used, windowDurationMins: 10080, resetsAt: 1800000000 },
        secondary: { usedPercent: 40, windowDurationMins: 300, resetsAt: 1794700000 },
        credits: null,
        individualLimit: null,
        spendControlReached: null,
        planType: "prolite",
        rateLimitReachedType: reached,
      },
    },
  });
  return [
    ...openWorkspace(),
    ...turnStart("继续", syntheticTurnResponse(T2)),
    inn(syntheticTurnStarted(T2)),
    inn(rate(42, null), "普通的额度通知只记录（D-156）"),
    inn({
      method: "error",
      params: {
        error: { message: "Reconnecting... 1/5", codexErrorInfo: { responseStreamDisconnected: { httpStatusCode: null } }, additionalDetails: null, misalignment: null },
        willRetry: true,
        threadId: THREAD,
        turnId: T2,
      },
    }),
    inn({ method: "error", params: { error: limitErr, willRetry: false, threadId: THREAD, turnId: T2 } }),
    inn(rate(100, "rate_limit_reached")),
    inn(rate(100, "rate_limit_reached"), "同样的受限只报一次"),
    inn(syntheticTurnCompleted(T2, "failed", limitErr)),
  ];
}

function exitPending(): Entry[] {
  const base = { threadId: THREAD, turnId: T2 };
  return [
    ...openWorkspace(),
    ...turnStart("跑测试", syntheticTurnResponse(T2)),
    inn(syntheticTurnStarted(T2)),
    inn({
      id: 0,
      method: "item/commandExecution/requestApproval",
      params: { ...base, kind: "command", itemId: "call_cmd_9", startedAtMs: 1794678301000, environmentId: "local", command: "make test", cwd: CWD },
    }),
    inn({
      id: 1,
      method: "item/tool/requestUserInput",
      params: { ...base, itemId: "call_q_9", questions: [{ id: "q", header: "", question: "要跑全部测试吗？", isOther: false, isSecret: false, options: null }], isBlocking: false, autoResolutionMs: null },
    }),
    note("进程意外退出，审批和提问都没人回复"),
    exit(1),
  ];
}

function resumeReadOnly(): Entry[] {
  const L = resumeLog;
  const resp = pick(L, (m) => (m.result as Obj | undefined)?.thread !== undefined);
  return [
    ...initSeq(),
    out(
      {
        id: "$id:resume",
        method: "thread/resume",
        params: {
          threadId: THREAD,
          model: "gpt-6-luna",
          cwd: CWD,
          approvalPolicy: "never",
          approvalsReviewer: "user",
          developerInstructions: "完成后调用 submit_report 汇报。",
          config: {
            shell_environment_policy: ENV_POLICY({ LANG: "C.UTF-8", HTTPS_PROXY: "http://127.0.0.1:10808", NO_PROXY: "127.0.0.1,localhost" }),
            mcp_servers: MCP,
            permissions: { opendots: { extends: ":read-only", filesystem: DENY, network: { enabled: true } } },
            default_permissions: "opendots",
          },
          excludeTurns: true,
        },
      },
      "恢复会话照样全部重发配置（D-162）",
    ),
    inn(pick(L, isM("remoteControl/status/changed"))),
    inn(pick(L, isM("thread/status/changed"))),
    inn(threadResponse("$id:resume", resp, { approvalPolicy: "never", sandbox: { type: "readOnly", networkAccess: true }, profile: { id: "opendots", extends: ":read-only" } })),
    inn(pick(L, isM("thread/tokenUsage/updated")), "恢复后 Codex 主动推送上一次的读数（D-123 第 3 点）"),
    inn(pick(L, isM("thread/goal/cleared"))),
  ];
}

function sandboxMismatch(): Entry[] {
  return [
    note("Windows 上沙箱没就绪时 workspace-write 会被悄悄降成 readOnly（D-165）"),
    ...openWorkspace({ sandbox: { type: "readOnly", networkAccess: false }, profile: null }),
  ];
}

function compaction(): Entry[] {
  const L = compactLog;
  const compactTurn = "00dc6acf-ac0b-7000-8000-00000000000b";
  return [
    ...openWorkspace(),
    note("测试调用 compact()"),
    out({ id: "$id:compact", method: "thread/compact/start", params: { threadId: THREAD } }),
    inn({ id: "$id:compact", result: {} }),
    inn(pick(L, isM("thread/status/changed"), 1)),
    inn(pick(L, isM("turn/started"))),
    note("压缩轮次里插话被拒绝（D-121）"),
    out({ id: "$id:s1", method: "turn/steer", params: { threadId: THREAD, input: [{ type: "text", text: "hi", text_elements: [] }], expectedTurnId: compactTurn } }),
    inn({
      error: {
        code: -32600,
        data: { message: "cannot steer a compact turn", codexErrorInfo: { activeTurnNotSteerable: { turnKind: "compact" } }, additionalDetails: null, misalignment: null },
        message: "cannot steer a compact turn",
      },
      id: "$id:s1",
    }),
    inn(pick(L, isM("item/started", "contextCompaction"))),
    inn(pick(L, isM("thread/tokenUsage/updated"), 1), "压缩后的估计值：只有 totalTokens"),
    inn(pick(L, isM("item/completed", "contextCompaction"))),
    inn(pick(L, isM("thread/status/changed"), 2)),
    inn(pick(L, isM("turn/completed"))),
  ];
}

export const fixtures: Record<string, Entry[]> = {
  "open-workspace": openWorkspace(),
  "open-sandbox-mismatch": sandboxMismatch(),
  "resume-read-only": resumeReadOnly(),
  "turn-normal": turnNormal(),
  steer: steer(),
  "steer-mismatch": steerMismatch(),
  interrupt: interrupt(),
  approvals: approvals(),
  "unknown-requests": unknownRequests(),
  "usage-limit": usageLimit(),
  "exit-pending-approval": exitPending(),
  compaction: compaction(),
};

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  for (const [name, entries] of Object.entries(fixtures)) {
    writeFileSync(join(here, `${name}.ndjson`), entries.map((e) => JSON.stringify(e)).join("\n") + "\n");
    console.log(`${name}.ndjson：${entries.length} 条`);
  }
}
