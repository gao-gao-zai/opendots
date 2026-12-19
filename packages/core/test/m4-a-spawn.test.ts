// SPDX-License-Identifier: GPL-3.0-or-later
// 里程碑 4 A 块的派活规则（m4-spec 3.4、3.5、5.4、6.1、6.2、8.1、第 10 节、13.1）：选条目、不可用的拒绝、模型校验、降档、
// 按实际效果要批准、派活时的快照、Claude 的会话编号（重放不变）、按条目分开的账号、能力降级、没有沙箱时的合并。
import { CLAUDE_RUNTIME_ID, CODEX_RUNTIME_ID, DEEPSEEK_HARNESS_RUNTIME_ID, type CommandBodyInput } from "@opendots/contracts";
import { describe, expect, it } from "vitest";
import { MemoryState, sha256Hex } from "../src/index.ts";
import { INIT_SKIPPED_TEXT, NO_SANDBOX_TAIL } from "../src/handlers/helpers.ts";
import { NO_MCP_FOLLOWUP_TEXT, REPORT_FORMAT_TEXT, parseReportBlock } from "../src/handlers/lifecycle.ts";
import type { CoreSim } from "../src/testing.ts";
import { addAcp, archiveAgent, caps, enableClaude, enableDsh, ensureBuiltin, probeResult, setupToolset } from "./m4-a-helpers.ts";
import { boot, deliveries, endTurn, report, setup, spawn } from "./regress/helpers.ts";

/** 状态目录名：Agent 编号 sha256 的前 12 位（sha256Hex 本身对着已知的摘要另测）。 */
const sha12 = (id: string) => sha256Hex(id).slice(0, 12);

/** 你直接建 Agent（不经批准，m2-spec 6.1）。 */
function create(s: CoreSim, workspaceId: string, extra: Record<string, unknown> = {}) {
  const r = s.run("user", { type: "agent.create", payload: { workspaceId, title: "我建的", brief: "把 README 改好", preset: "read_only", ...extra } } as CommandBodyInput);
  return r.result as { agentId: string; status: string; level?: string; note?: string; agent?: string };
}

function startOf(s: CoreSim, agentId: string) {
  return s.one("agent.start", (e) => (e.body.payload as { agentId?: string }).agentId === agentId).body.payload as { text: string; sessionId?: string };
}

function message(s: CoreSim, agentId: string, text: string) {
  const a = s.get("agents", agentId);
  s.ingest(agentId, {
    type: "item.updated",
    turnId: a.currentTurnId!,
    item: { id: `itm:x:${agentId}:${a.turnCount}`, nativeId: `m${a.turnCount}`, type: "assistant_message", status: "completed", text, command: null, cwd: null, exitCode: null, output: null, files: null, requestId: null },
  });
}

let procNo = 0;
function started(s: CoreSim, agentId: string): string {
  const a = s.get("agents", agentId);
  const processId = `prc_m4a${++procNo}`;
  s.run("process", {
    type: "process.started",
    payload: { processId, ownerKind: "agent", ownerId: agentId, agentId, generation: a.generation, pid: 100 + procNo, startedAtOs: "x", commandLine: "agent", container: "cg" },
  });
  return processId;
}

const REPORT = "做完了。\n【汇报】\n状态：完成\n做了什么：改好了 README\n补了安装说明\n改动在哪里：README.md\n遗留问题：无\n需要别人决定的事：无";

describe("选条目（8.1）", () => {
  it("新会话不给条目用设置里的默认条目；给名字按名字找；编号和名字只能给一个", () => {
    const { s, dotSpawn } = setupToolset();
    ensureBuiltin(s);
    enableDsh(s);
    enableClaude(s);
    const plain = (dotSpawn() as { ok: true; result: { agentId: string; agent?: string } }).result;
    expect(plain.agent).toBeUndefined();
    expect(s.get("agents", plain.agentId)).toMatchObject({ runtimeId: CODEX_RUNTIME_ID, driver: "codex" });
    s.run("user", { type: "settings.update", payload: { patch: { agents: { defaultRuntime: DEEPSEEK_HARNESS_RUNTIME_ID } } } });
    const dflt = dotSpawn({ dedupeKey: "d" });
    expect(dflt).toMatchObject({ ok: true, result: { agent: "deepseek-harness" } });
    const byName = dotSpawn({ runtimeName: "claude", preset: "read_only", dedupeKey: "c" });
    expect(s.get("agents", (byName as { result: { agentId: string } }).result.agentId)).toMatchObject({ runtimeId: CLAUDE_RUNTIME_ID, driver: "claude" });
    expect(dotSpawn({ runtimeName: "nope", dedupeKey: "n" })).toMatchObject({ ok: false, code: "not_found" });
    expect(dotSpawn({ runtimeName: "claude", runtimeId: CLAUDE_RUNTIME_ID, dedupeKey: "b" })).toMatchObject({ ok: false, code: "bad_request" });
  });

  it("旧会话（工具集第 3 版）一律派 Codex：不跟默认条目走，选别的条目、每步审批都拒绝", () => {
    const { s, dotSpawn } = setupToolset(3);
    ensureBuiltin(s);
    enableDsh(s);
    s.run("user", { type: "settings.update", payload: { patch: { agents: { defaultRuntime: DEEPSEEK_HARNESS_RUNTIME_ID } } } });
    const r = dotSpawn() as { ok: true; result: { agentId: string } };
    expect(s.get("agents", r.result.agentId)).toMatchObject({ runtimeId: CODEX_RUNTIME_ID });
    expect(dotSpawn({ runtimeName: "deepseek-harness", dedupeKey: "x" })).toMatchObject({ ok: false, code: "invalid_state" });
    expect(dotSpawn({ runtimeId: CLAUDE_RUNTIME_ID, dedupeKey: "y" })).toMatchObject({ ok: false, code: "invalid_state" });
    expect(dotSpawn({ preset: "ask", dedupeKey: "z" })).toMatchObject({ ok: false, code: "bad_request" });
    expect(dotSpawn({ runtimeName: "codex", dedupeKey: "w" }).ok).toBe(true);
  });

  it("你直接建的 Agent 也按设置里的默认条目", () => {
    const { s, rootWs } = setup();
    ensureBuiltin(s);
    enableDsh(s);
    s.run("user", { type: "settings.update", payload: { patch: { agents: { defaultRuntime: DEEPSEEK_HARNESS_RUNTIME_ID } } } });
    expect(create(s, rootWs)).toMatchObject({ agent: "deepseek-harness" });
  });
});

describe("条目不可用的拒绝（2.3、7.1）", () => {
  it("停用、没装、要登录、出错的拒绝，说明原因；没检测过（unknown）的不挡", () => {
    const { s, dotSpawn } = setupToolset();
    ensureBuiltin(s);
    expect(dotSpawn({ runtimeName: "claude" })).toMatchObject({ ok: false, code: "invalid_state", message: expect.stringContaining("已停用") });
    enableClaude(s);
    for (const [state, word] of [
      ["not_installed", "没有安装"],
      ["needs_auth", "需要登录"],
      ["error", "现在不可用"],
    ] as const) {
      probeResult(s, CLAUDE_RUNTIME_ID, { state, message: "原因 X" });
      expect(dotSpawn({ runtimeName: "claude" }), state).toMatchObject({ ok: false, code: "invalid_state", message: expect.stringContaining(word) });
    }
    probeResult(s, CLAUDE_RUNTIME_ID, { state: "unknown" });
    expect(dotSpawn({ runtimeName: "claude", preset: "read_only" }).ok).toBe(true);
  });
});

describe("模型按条目的列表校验（8.1）", () => {
  it("不在列表里的拒绝并列出可选的；Claude 另认 claude- 开头的；列表为空不校验", () => {
    const { s, dotSpawn } = setupToolset();
    ensureBuiltin(s);
    enableDsh(s);
    enableClaude(s);
    const acp = addAcp(s, "agentm", { levels: { workspace_write: {} } });
    expect(dotSpawn({ runtimeName: "deepseek-harness", model: "deepseek-chat" })).toMatchObject({ ok: false, code: "bad_request", message: expect.stringContaining("DeepSeek V4") });
    expect(dotSpawn({ runtimeName: "deepseek-harness", model: "DeepSeek V4", dedupeKey: "1" }).ok).toBe(true);
    expect(dotSpawn({ runtimeName: "claude", preset: "read_only", model: "claude-haiku-4", dedupeKey: "2" }).ok).toBe(true);
    expect(dotSpawn({ runtimeName: "claude", preset: "read_only", model: "gpt-5", dedupeKey: "3" })).toMatchObject({ ok: false, code: "bad_request" });
    expect(dotSpawn({ runtimeId: acp, model: "whatever", dedupeKey: "4" }).ok).toBe(true);
  });
});

describe("降档（3.4）", () => {
  it("Codex 的每步审批降为只读：结果里写实际的档位，Agent 记下请求的档位；只读不联网不用批准", () => {
    const { s, dotSpawn } = setupToolset();
    const r = dotSpawn({ preset: "ask" }) as { ok: true; result: { agentId: string; level: string; note: string; approvalRequestId: string | null } };
    expect(r.result).toMatchObject({ level: "read_only", note: expect.stringContaining('实际用的是"只读"'), approvalRequestId: null });
    expect(s.get("agents", r.result.agentId)).toMatchObject({ preset: "read_only", levelRequested: "ask", effectiveNetwork: false, status: "starting" });
  });

  it("不降档的结果和以前一样，没有 level、note", () => {
    const { s, dotId, rootWs } = setup();
    const r = spawn(s, dotId, rootWs) as Record<string, unknown>;
    expect(r).not.toHaveProperty("level");
    expect(r).not.toHaveProperty("note");
    expect(s.get("agents", r.agentId as string).levelRequested).toBeNull();
  });

  it("其他 ACP：降到更严的、支持的最宽一档；没有更严的拒绝，从不往宽里降", () => {
    const { s, dotSpawn } = setupToolset();
    const ro = addAcp(s, "ro", { levels: { read_only: { modeId: "plan" } } });
    const r = dotSpawn({ runtimeId: ro }) as { ok: true; result: { agentId: string; level: string } };
    expect(r.result.level).toBe("read_only");
    expect(s.get("agents", r.result.agentId)).toMatchObject({ preset: "read_only", levelRequested: "workspace_write" });
    const only = addAcp(s, "only");
    expect(dotSpawn({ runtimeId: only, dedupeKey: "o" })).toMatchObject({ ok: false, code: "invalid_state", message: expect.stringContaining("没有更严的档位") });
    const ww = addAcp(s, "ww", { levels: { workspace_write: {} } });
    expect(dotSpawn({ runtimeId: ww, preset: "read_only", dedupeKey: "w" })).toMatchObject({ ok: false, code: "invalid_state" });
  });

  it("降档的结果记在 Agent 上：之后改条目的档位设置、按事件重放都不变", () => {
    const { s, dotSpawn } = setupToolset();
    const id = addAcp(s, "ro", { levels: { read_only: {} } });
    const r = dotSpawn({ runtimeId: id }) as { ok: true; result: { agentId: string } };
    const before = s.get("agents", r.result.agentId);
    s.run("user", { type: "runtime.update", payload: { runtimeId: id, launch: { command: "/usr/bin/agent", levels: { read_only: {}, workspace_write: {} } } } } as CommandBodyInput);
    expect(s.get("agents", r.result.agentId)).toEqual(before);
    const replay = new MemoryState();
    for (const e of s.state.log) replay.applyEvent(e.body, e.commandId);
    expect(replay.get("agents", r.result.agentId)).toEqual(before);
  });

  it("权限上限比较请求的档位（第 15 节第 5 条）", () => {
    const { s, dotId, dotSpawn } = setupToolset();
    s.run("user", { type: "dot.update", payload: { dotId, permissionCeiling: "read_only" } });
    expect(dotSpawn({ preset: "ask" })).toMatchObject({ ok: false, code: "forbidden" });
    expect(dotSpawn({ preset: "read_only" }).ok).toBe(true);
  });
});

describe("按实际效果要批准（3.5，第 15 节第 6 条）", () => {
  it("Codex 的批准卡片和以前逐字相同", () => {
    const { s, dotSpawn } = setupToolset();
    const r = dotSpawn({ network: true }) as { ok: true; result: { approvalRequestId: string } };
    expect(s.get("requests", r.result.approvalRequestId).title).toBe("批准派出 Agent：写代码（联网）");
  });

  it("dsh 的工作区可写关不住网、挡不住读文件：要批准，卡片写出条目、档位和约束强度；Agent 的实际联网为 true", () => {
    const { s, dotSpawn } = setupToolset();
    ensureBuiltin(s);
    enableDsh(s);
    const r = dotSpawn({ runtimeName: "deepseek-harness" }) as { ok: true; result: { agentId: string; approvalRequestId: string } };
    const req = s.get("requests", r.result.approvalRequestId);
    expect(req.title).toBe('批准派出 Agent：写代码（deepseek-harness 关不住网，也挡不住读文件；档位"工作区可写"、联网：写的范围有系统沙箱，能联网，挡不住读文件）');
    expect(req.data).toMatchObject({
      runtimeId: DEEPSEEK_HARNESS_RUNTIME_ID,
      runtimeName: "deepseek-harness",
      runtimeKind: "acp",
      effectiveNetwork: true,
      enforcement: { writes: "os", network: "open", denyRead: "no" },
      preset: "workspace_write",
      network: false,
    });
    expect(s.get("agents", r.result.agentId)).toMatchObject({ status: "queued", queuedReason: "spawn_approval", network: false, effectiveNetwork: true });
  });

  it("Claude 的只读也要批准（命令联网挡不住、拒绝读取只拦得住一部分）；批准后照常启动", () => {
    const { s, dotSpawn } = setupToolset();
    ensureBuiltin(s);
    enableClaude(s);
    const r = dotSpawn({ runtimeName: "claude", preset: "read_only" }) as { ok: true; result: { agentId: string; approvalRequestId: string } };
    expect(s.get("requests", r.result.approvalRequestId).title).toContain("claude 命令联网挡不住，也拒绝读取只拦得住一部分");
    s.run("user", { type: "request.respond", payload: { requestId: r.result.approvalRequestId, by: "user", optionId: "approve" } });
    expect(startOf(s, r.result.agentId).sessionId).toBe(s.get("agents", r.result.agentId).nativeThreadId);
  });

  it("批准时重新核对：等批准期间条目停用了、Dot 的上限收紧了，批准也不启动，转为 failed 并告诉 Dot 原因", () => {
    const { s, dotId, dotSpawn } = setupToolset();
    ensureBuiltin(s);
    enableDsh(s);
    const approve = (requestId: string) => s.run("user", { type: "request.respond", payload: { requestId, by: "user", optionId: "approve" } });
    const r1 = (dotSpawn({ runtimeName: "deepseek-harness" }) as { ok: true; result: { agentId: string; approvalRequestId: string } }).result;
    s.run("user", { type: "runtime.update", payload: { runtimeId: DEEPSEEK_HARNESS_RUNTIME_ID, enabled: false } } as CommandBodyInput);
    approve(r1.approvalRequestId);
    expect(s.get("requests", r1.approvalRequestId).status).toBe("resolved");
    expect(s.get("agents", r1.agentId)).toMatchObject({ status: "failed", failReason: "外部智能体「deepseek-harness」已停用，没有启动", spawnApprovalRequestId: null });
    expect(s.pending("agent.start", (e) => (e.body.payload as { agentId?: string }).agentId === r1.agentId)).toHaveLength(0);
    expect(deliveries(s, dotId, "agent_error").at(-1)!.text).toContain("没有启动：外部智能体「deepseek-harness」已停用");
    // Dot 的上限收紧到只读：工作区可写的派活批准了也不启动。
    s.run("user", { type: "runtime.update", payload: { runtimeId: DEEPSEEK_HARNESS_RUNTIME_ID, enabled: true } } as CommandBodyInput);
    probeResult(s, DEEPSEEK_HARNESS_RUNTIME_ID, { state: "ready" });
    const r2 = (dotSpawn({ runtimeName: "deepseek-harness", dedupeKey: "2" }) as { ok: true; result: { agentId: string; approvalRequestId: string } }).result;
    s.run("user", { type: "dot.update", payload: { dotId, permissionCeiling: "read_only" } });
    approve(r2.approvalRequestId);
    expect(s.get("agents", r2.agentId).failReason).toContain('超过了「小点」现在的权限上限"只读"');
    // 什么都没变的照常启动。
    const r3 = (dotSpawn({ runtimeName: "deepseek-harness", preset: "read_only", dedupeKey: "3" }) as { ok: true; result: { agentId: string; approvalRequestId: string } }).result;
    approve(r3.approvalRequestId);
    expect(s.get("agents", r3.agentId).status).toBe("starting");
  });
});

describe("Claude 估算的花费（5.8）", () => {
  it("usage.updated 带的会话累计花费记在 Agent 上（取最新值，不累加）；没给的不动；重放后还在", () => {
    const { s, rootWs } = setup();
    ensureBuiltin(s);
    enableClaude(s);
    const agentId = create(s, rootWs, { runtimeId: CLAUDE_RUNTIME_ID }).agentId;
    boot(s, agentId);
    const usage = (costUsd: number | null) =>
      s.ingest(agentId, { type: "usage.updated", contextTokens: 10, isEstimate: false, totalTokens: 20, window: 200000, costUsd } as never);
    usage(0.12);
    usage(0.34);
    expect(s.get("agents", agentId).costUsd).toBe(0.34);
    usage(null);
    expect(s.get("agents", agentId)).toMatchObject({ costUsd: 0.34, usage: { totalTokens: 20 } });
    const replay = new MemoryState();
    for (const e of s.state.log) replay.applyEvent(e.body, e.commandId);
    expect(replay.get("agents", agentId)!.costUsd).toBe(0.34);
  });
});

describe("派活时的快照（6.1、13.1）", () => {
  it("能力取检测结果，没检测过的用按种类的保守值；状态目录：ACP、API 密钥的 Claude 有，Codex、订阅登录的 Claude 没有", () => {
    const { s, rootWs } = setup();
    ensureBuiltin(s);
    enableDsh(s);
    enableClaude(s);
    const dsh = create(s, rootWs, { runtimeId: DEEPSEEK_HARNESS_RUNTIME_ID }).agentId;
    expect(s.get("agents", dsh)).toMatchObject({ driver: "acp", capabilities: caps({ steering: "none", resumable: true, supportsMcp: true }), stateDir: sha12(dsh) });
    const cl = create(s, rootWs, { runtimeId: CLAUDE_RUNTIME_ID }).agentId;
    expect(s.get("agents", cl)).toMatchObject({ driver: "claude", stateDir: sha12(cl) });
    expect(s.get("agents", create(s, rootWs).agentId).stateDir).toBeNull();
    const sub = (s.run("user", { type: "runtime.create", payload: { kind: "claude", source: "local", name: "claude-sub", claude: { auth: "subscription" } } }).result as { runtimeId: string })
      .runtimeId;
    s.run("user", { type: "runtime.update", payload: { runtimeId: sub, enabled: true } });
    expect(s.get("agents", create(s, rootWs, { runtimeId: sub }).agentId)).toMatchObject({ driver: "claude", stateDir: null, capabilities: { turns: { steering: "after_tools" } } });
    // 新建、启用但还没检测的 ACP：不能恢复、不支持 MCP、不能插话。
    const raw = (s.run("user", { type: "runtime.create", payload: { kind: "acp", source: "local", name: "raw", launch: { command: "x" } } }).result as { runtimeId: string }).runtimeId;
    s.run("user", { type: "runtime.update", payload: { runtimeId: raw, enabled: true } });
    const ra = create(s, rootWs, { runtimeId: raw, preset: "full_access" }).agentId;
    expect(s.get("agents", ra).capabilities).toMatchObject({ turns: { steering: "none" }, sessions: { resumable: false }, reports: { supportsMcp: false } });
    // 之后条目的能力变了，已派的 Agent 不变。
    probeResult(s, DEEPSEEK_HARNESS_RUNTIME_ID, { capabilities: caps({ steering: "immediate" }) });
    expect(s.get("agents", dsh).capabilities.turns.steering).toBe("none");
  });

  it("sha256Hex 和标准摘要一致（UTF-8，含中文和四字节字符；摘要用 node:crypto 算出）", () => {
    const known: [string, string][] = [
      ["", "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855"],
      ["abc", "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad"],
      ["派活 ✓ 𝄞", "52d2e16a7a852046faef5c4eceedf6cc46750a9d9d49d0f6362e6ade9305eefe"],
      ["agt_00000000-0000-7000-8000-000000000001", "77890b7b3d4b583824501b9aa93d32a59858a2e06d98a3cb140247ff81701b1f"],
    ];
    for (const [x, h] of known) expect(sha256Hex(x), x).toBe(h);
    expect(sha256Hex("x".repeat(1000))).toBe("44f8354494a5ba03ba1792a8d3e9c534c47a9181980fde7a3f44b06ef2ae7c7f");
  });
});

describe("Claude 的会话编号（5.4）", () => {
  function claudeAgent() {
    const { s, rootWs } = setup();
    ensureBuiltin(s);
    enableClaude(s);
    const agentId = create(s, rootWs, { runtimeId: CLAUDE_RUNTIME_ID }).agentId;
    return { s, rootWs, agentId };
  }

  it("决策函数生成，随 agent.start 下发，同时记成 nativeThreadId（进程起来之前就落库）", () => {
    const { s, agentId } = claudeAgent();
    const p = startOf(s, agentId);
    expect(p.sessionId).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[0-9a-f]{4}-[0-9a-f]{12}$/);
    expect(s.get("agents", agentId).nativeThreadId).toBe(p.sessionId);
    // 别的条目不带。
    const codex = create(s, s.state.find("workspaces", {})[0]!.id).agentId;
    expect(startOf(s, codex).sessionId).toBeUndefined();
  });

  it("同样的命令序列得到同样的编号；按事件重放读模型里的编号不变", () => {
    const a = claudeAgent();
    const b = claudeAgent();
    expect(startOf(a.s, a.agentId).sessionId).toBe(startOf(b.s, b.agentId).sessionId);
    const replay = new MemoryState();
    for (const e of a.s.state.log) replay.applyEvent(e.body, e.commandId);
    expect(replay.get("agents", a.agentId)).toEqual(a.s.get("agents", a.agentId));
  });

  it("简报没送到就失败了：重新开会话用新编号；归档后重新打开（API 密钥）也换新编号，状态目录不变", () => {
    const { s, agentId } = claudeAgent();
    const first = startOf(s, agentId).sessionId!;
    s.fail(s.one("agent.start"), "起不来");
    expect(s.get("agents", agentId).status).toBe("failed");
    s.run("user", { type: "agent.message.send", payload: { agentId, text: "再试一次", from: "user" } });
    const second = startOf(s, agentId);
    expect(second.sessionId).not.toBe(first);
    expect(second.text).toContain("把 README 改好");
    expect(s.get("agents", agentId).nativeThreadId).toBe(second.sessionId);

    archiveAgent(s, agentId);
    s.run("user", { type: "agent.reopen", payload: { agentId } });
    expect(s.get("agents", agentId)).toMatchObject({ status: "idle", nativeThreadId: null, stateDir: sha12(agentId) });
    s.run("user", { type: "agent.message.send", payload: { agentId, text: "接着做", from: "user" } });
    const third = startOf(s, agentId);
    expect(third.sessionId).not.toBe(second.sessionId);
    expect(third.text).toContain("【平台的接续说明】");
    expect(third.text).toContain("【用户】接着做");
  });

  it("订阅登录的 Claude 重新打开：会话还在条目的配置目录里，恢复原来的会话", () => {
    const { s, rootWs } = setup();
    const sub = (s.run("user", { type: "runtime.create", payload: { kind: "claude", source: "local", name: "claude-sub", claude: { auth: "subscription" } } }).result as { runtimeId: string })
      .runtimeId;
    s.run("user", { type: "runtime.update", payload: { runtimeId: sub, enabled: true } });
    const agentId = create(s, rootWs, { runtimeId: sub }).agentId;
    const sid = startOf(s, agentId).sessionId!;
    archiveAgent(s, agentId);
    s.run("user", { type: "agent.reopen", payload: { agentId } });
    expect(s.get("agents", agentId)).toMatchObject({ nativeThreadId: sid, stateDir: null });
    s.run("user", { type: "agent.message.send", payload: { agentId, text: "接着做", from: "user" } });
    expect(s.pending("agent.start", (e) => (e.body.payload as { agentId?: string }).agentId === agentId)).toHaveLength(0);
    expect(s.one("agent.ensure_session", (e) => (e.body.payload as { agentId?: string }).agentId === agentId)).toBeTruthy();
  });
});

describe("按条目分开的账号（2.4）", () => {
  it("Claude 额度受限不挡 Codex；同一个条目的新 Agent 等额度恢复", () => {
    const { s, rootWs } = setup();
    ensureBuiltin(s);
    enableClaude(s);
    const cl = create(s, rootWs, { runtimeId: CLAUDE_RUNTIME_ID }).agentId;
    boot(s, cl);
    s.ingest(cl, { type: "limit.reached", resetsAt: new Date(Date.parse(s.now) + 3600_000).toISOString(), message: "limit" });
    expect(s.get("accounts", "acc:claude").limitedUntil).not.toBeNull();
    expect(create(s, rootWs).status).toBe("starting");
    expect(s.get("accounts", "acc:codex:default")?.limitedUntil ?? null).toBeNull();
    expect(create(s, rootWs, { runtimeId: CLAUDE_RUNTIME_ID })).toMatchObject({ status: "queued" });
    expect(s.state.find("agents", { runtimeId: CLAUDE_RUNTIME_ID, status: "queued" })[0]!.queuedReason).toBe("account_limited");
  });
});

describe("能力降级（6.2）", () => {
  it("插话：不能插话的排到这一轮结束；Claude 等当前工具结束；Codex 照旧", () => {
    const { s, rootWs } = setup();
    ensureBuiltin(s);
    enableDsh(s);
    enableClaude(s);
    const steer = (agentId: string) => s.run("user", { type: "agent.message.send", payload: { agentId, text: "顺便看看测试", mode: "steer", from: "user" } }).result;
    const dsh = create(s, rootWs, { runtimeId: DEEPSEEK_HARNESS_RUNTIME_ID }).agentId;
    boot(s, dsh);
    expect(steer(dsh)).toMatchObject({ note: "已排队：这个智能体不能中途插话", queued: true });
    expect(s.get("agents", dsh).outbox[0]!.mode).toBe("queue");
    expect(s.pending("agent.steer")).toHaveLength(0);
    const cl = create(s, rootWs, { runtimeId: CLAUDE_RUNTIME_ID }).agentId;
    boot(s, cl);
    expect(steer(cl)).toMatchObject({ note: "会在当前工具结束后送达" });
    expect(s.pending("agent.steer")).toHaveLength(1);
    const cx = create(s, rootWs).agentId;
    boot(s, cx);
    expect(steer(cx)).not.toHaveProperty("note");
  });

  it("不能恢复会话的：进程退出后开新会话，附上原来的简报、最近一次汇报和\"工作区里的改动都还在\"；能恢复的照旧恢复", () => {
    const { s, rootWs } = setup();
    ensureBuiltin(s);
    enableDsh(s);
    const acp = addAcp(s, "agentc", { levels: { read_only: {} } });
    const run = (runtimeId: string, mcp = false) => {
      const agentId = create(s, rootWs, { runtimeId }).agentId;
      boot(s, agentId);
      const proc = started(s, agentId);
      if (mcp) report(s, agentId);
      else message(s, agentId, REPORT);
      endTurn(s, agentId);
      s.run("process", { type: "process.exited", payload: { processId: proc, exitCode: 0, terminateReason: "idle_close" } });
      expect(s.get("agents", agentId).sessionLoaded).toBe(false);
      s.run("user", { type: "agent.message.send", payload: { agentId, text: "再加一节", from: "user" } });
      return agentId;
    };
    const a = run(acp);
    const p = startOf(s, a);
    expect(p.text).toContain("【平台的接续说明】");
    expect(p.text).toContain("工作区里的改动都还在");
    expect(p.text).toContain("【原来的任务简报】\n把 README 改好");
    expect(p.text).toContain("【你最近一次的汇报】");
    expect(p.text).toContain("改好了 README");
    expect(p.text).toContain("【用户】再加一节");
    expect(s.get("agents", a).nativeThreadId).toBeNull();
    const b = run(DEEPSEEK_HARNESS_RUNTIME_ID, true);
    expect(s.pending("agent.start", (e) => (e.body.payload as { agentId?: string }).agentId === b)).toHaveLength(0);
    expect(s.pending("agent.ensure_session", (e) => (e.body.payload as { agentId?: string }).agentId === b)).toHaveLength(1);
  });

  it("Claude 预先定下的会话编号开失败了：下一轮不恢复它，用新编号开新会话、附接续说明；开成功之后照常恢复（5.4）", () => {
    const { s, rootWs } = setup();
    ensureBuiltin(s);
    enableClaude(s);
    const a = create(s, rootWs, { runtimeId: CLAUDE_RUNTIME_ID }).agentId;
    const first = startOf(s, a).sessionId!;
    expect(s.get("agents", a)).toMatchObject({ nativeThreadId: first, nativeThreadPending: true });
    archiveAgent(s, a);
    expect(s.get("agents", a).nativeThreadPending).toBe(false);
    s.run("user", { type: "agent.reopen", payload: { agentId: a } });
    const mine = (e: { body: { payload: unknown } }) => (e.body.payload as { agentId?: string }).agentId === a;
    // 重新打开后开新会话（带接续说明）：编号进程起来之前就记下了，开失败了也还记着，但标着"没开起来过"。
    s.run("user", { type: "agent.message.send", payload: { agentId: a, text: "再检查一遍", from: "user" } });
    const second = startOf(s, a).sessionId!;
    s.fail(s.one("agent.start", mine), "Claude CLI 没有起来");
    expect(s.get("agents", a)).toMatchObject({ status: "failed", nativeThreadId: second, nativeThreadPending: true });
    // 再发一条：不去恢复 second，用新编号开新会话，接续说明照样附上。
    s.run("user", { type: "agent.message.send", payload: { agentId: a, text: "好了，再试一次", from: "user" } });
    expect(s.pending("agent.ensure_session", mine)).toHaveLength(0);
    const third = startOf(s, a);
    expect(third.sessionId).not.toBe(second);
    expect(third.text).toContain("【平台的接续说明】");
    expect(s.get("agents", a)).toMatchObject({ nativeThreadId: third.sessionId, nativeThreadPending: true });
    s.succeed(s.one("agent.start", mine), { nativeThreadId: third.sessionId!, processId: "prc_c3", headCommit: "c0ffee" });
    expect(s.get("agents", a)).toMatchObject({ nativeThreadId: third.sessionId, nativeThreadPending: false });
    // 开起来过的会话：进程空闲关掉以后，下一轮恢复它。
    const proc = started(s, a);
    s.ingest(a, { type: "turn.updated", turnId: s.get("agents", a).currentTurnId!, status: "running", nativeTurnId: "t1" });
    report(s, a);
    endTurn(s, a);
    s.run("process", { type: "process.exited", payload: { processId: proc, exitCode: 0, terminateReason: "idle_close" } });
    s.run("user", { type: "agent.message.send", payload: { agentId: a, text: "最后一件事", from: "user" } });
    expect(s.pending("agent.start", mine)).toHaveLength(0);
    expect(s.one("agent.ensure_session", mine)).toBeTruthy();
  });

  it("Claude 进了队列的插话：记在这一轮上；轮次正常结束就清空；进程意外退出、停止时轮次没结束的列为没送到；Codex 照旧", () => {
    const { s, dotId, rootWs } = setup();
    ensureBuiltin(s);
    enableClaude(s);
    const steerAndAccept = (agentId: string, text: string) => {
      s.run("dot", { type: "agent.message.send", payload: { agentId, text, mode: "steer", from: "dot" } });
      const eff = s.one("agent.steer", (e) => (e.body.payload as { agentId?: string }).agentId === agentId);
      s.succeed(eff, { steerResult: "steered", outboxIds: (eff.body.payload as { outboxIds: string[] }).outboxIds });
      return s.get("agentTurns", s.get("agents", agentId).currentTurnId!);
    };
    // 正常结束：清空，不报没送到。
    const a = spawn(s, dotId, rootWs, { runtimeId: CLAUDE_RUNTIME_ID, preset: "read_only" });
    s.run("user", { type: "request.respond", payload: { requestId: a.approvalRequestId!, by: "user", optionId: "approve" } });
    boot(s, a.agentId);
    started(s, a.agentId);
    const t1 = steerAndAccept(a.agentId, "顺便看看测试");
    expect(s.get("agents", a.agentId).outbox).toEqual([]);
    expect(t1.queuedSteers!.map((m) => m.text)).toEqual(["顺便看看测试"]);
    report(s, a.agentId);
    endTurn(s, a.agentId);
    expect(s.get("agentTurns", t1.id).queuedSteers).toEqual([]);
    // 进程意外退出：没送到的插话写进出错说明。
    const b = spawn(s, dotId, rootWs, { runtimeId: CLAUDE_RUNTIME_ID, preset: "read_only", dedupeKey: "b" });
    s.run("user", { type: "request.respond", payload: { requestId: b.approvalRequestId!, by: "user", optionId: "approve" } });
    boot(s, b.agentId);
    const pb = started(s, b.agentId);
    const t2 = steerAndAccept(b.agentId, "把 CHANGELOG 也改了");
    s.run("process", { type: "process.exited", payload: { processId: pb, exitCode: 1, terminateReason: null } });
    expect(deliveries(s, dotId, "agent_error").at(-1)!.text).toContain("这些插话进了 Agent 的队列、还没被处理，没有送到：\n- 把 CHANGELOG 也改了");
    expect(s.get("agentTurns", t2.id)).toMatchObject({ status: "failed", queuedSteers: [] });
    // 停止：轮次没等到结束进程就没了，插话列进"没有发出去"。
    const c = spawn(s, dotId, rootWs, { runtimeId: CLAUDE_RUNTIME_ID, preset: "read_only", dedupeKey: "c" });
    s.run("user", { type: "request.respond", payload: { requestId: c.approvalRequestId!, by: "user", optionId: "approve" } });
    boot(s, c.agentId);
    const pc = started(s, c.agentId);
    steerAndAccept(c.agentId, "再加一节");
    s.run("user", { type: "agent.stop", payload: { agentId: c.agentId, by: "user" } });
    s.run("process", { type: "process.exited", payload: { processId: pc, exitCode: null, terminateReason: "stop" } });
    expect(s.get("agents", c.agentId).status).toBe("stopped");
    expect(deliveries(s, dotId, "agent_stopped").at(-1)!.text).toContain("这些消息没有发出去：\n- 再加一节");
    // Codex：插话当场送达，不记。
    const x = spawn(s, dotId, rootWs, { preset: "read_only", dedupeKey: "x" });
    boot(s, x.agentId);
    expect(steerAndAccept(x.agentId, "顺便").queuedSteers).toBeUndefined();
  });

  it("重新打开的 ACP Agent：会话文件随状态目录删了，开新会话、附接续说明", () => {
    const { s, rootWs } = setup();
    ensureBuiltin(s);
    enableDsh(s);
    const a = create(s, rootWs, { runtimeId: DEEPSEEK_HARNESS_RUNTIME_ID }).agentId;
    archiveAgent(s, a);
    s.run("user", { type: "agent.reopen", payload: { agentId: a } });
    expect(s.get("agents", a)).toMatchObject({ nativeThreadId: null, stateDir: sha12(a) });
    s.run("user", { type: "agent.message.send", payload: { agentId: a, text: "接着做", from: "user" } });
    expect(startOf(s, a).text).toContain("【平台的接续说明】");
  });

  describe("不支持 MCP 的汇报", () => {
    function noMcp() {
      const x = setupToolset();
      const id = addAcp(x.s, "agentr", { levels: { read_only: {} } });
      const r = x.dotSpawn({ runtimeId: id, preset: "read_only" }) as { ok: true; result: { agentId: string; approvalRequestId: string } };
      x.s.run("user", { type: "request.respond", payload: { requestId: r.result.approvalRequestId, by: "user", optionId: "approve" } });
      return { ...x, agentId: r.result.agentId };
    }

    it("简报末尾附上汇报格式；按格式写的最后一条回复当作汇报交给 Dot", () => {
      const { s, dotId, agentId } = noMcp();
      expect(startOf(s, agentId).text).toBe(`把 README 改好\n\n${REPORT_FORMAT_TEXT}`);
      boot(s, agentId);
      message(s, agentId, REPORT);
      endTurn(s, agentId);
      const turn = s.state.find("agentTurns", { agentId })[0]!;
      expect(turn.report).toMatchObject({ status: "done", summary: "改好了 README\n补了安装说明", changes: "README.md" });
      expect(deliveries(s, dotId, "agent_report").at(-1)!.text).toContain("改好了 README");
      expect(s.pending("agent.followup_report")).toHaveLength(0);
    });

    it("没按格式交回的：照 D-137 追问一次，追问写的是按格式回复", () => {
      const { s, agentId } = noMcp();
      boot(s, agentId);
      message(s, agentId, "我改完了");
      endTurn(s, agentId);
      expect((s.one("agent.followup_report").body.payload as { text: string }).text).toBe(NO_MCP_FOLLOWUP_TEXT);
    });
  });

  it("parseReportBlock：取最后一段；冒号全角半角都认；状态认不出的算没汇报", () => {
    expect(parseReportBlock("没有汇报")).toBeNull();
    expect(parseReportBlock("【汇报】\n状态：还行\n做了什么：x")).toBeNull();
    expect(parseReportBlock("【汇报】\n状态:失败\n做了什么:x")).toMatchObject({ status: "failed", summary: "x" });
    expect(parseReportBlock("【汇报】\n状态：完成\n做了什么：旧的\n\n又改了点。\n【汇报】\n状态：部分完成。\n做了什么：新的")).toMatchObject({
      status: "partial",
      summary: "新的",
      changes: "",
    });
    expect(parseReportBlock("【汇报】\n状态：受阻\n需要别人决定的事：用哪个库")).toMatchObject({ status: "blocked", decisionsNeeded: "用哪个库" });
  });
});

describe("没有沙箱时的合并（第 10 节）", () => {
  function approveCheck(s: CoreSim, projectId: string) {
    const r = s.run("user", { type: "command_config.propose", payload: { projectId, kind: "check", name: "test", commandLine: "pnpm test" } }).result as { requestId: string };
    s.run("user", { type: "request.respond", payload: { requestId: r.requestId, by: "user", optionId: "approve" } });
  }
  const prep = { conflicted: false, conflictFiles: [], mergeCommit: "m1", tree: "t1", oldTarget: "o1", skipCheck: false, checkedOutAt: null };

  it("归档只撤销待批的跳过检查申请，不合并分支，过期的批准不能重新入队", () => {
    const { s, dotId, projectId } = setup();
    approveCheck(s, projectId);
    const archive = { type: "dot.archive", payload: { dotId, confirm: true } } as const;
    const { mergeId } = s.run("dot", { type: "branch.merge", payload: { dotId, projectId, sourceBranch: "a" } }).result as { mergeId: string };
    expect(s.try("user", archive)).toMatchObject({ ok: false, code: "conflict" });
    s.succeed(s.one("merge.prepare"), prep);
    expect(s.try("user", archive)).toMatchObject({ ok: false, code: "conflict" });
    s.succeed(s.one("merge.check"), { status: "passed", results: [], phase: "check", noSandbox: true });
    expect(s.get("merges", mergeId)).toMatchObject({ status: "blocked", checkSkip: "awaiting_user" });
    s.run("user", archive);
    expect(s.get("merges", mergeId)).toMatchObject({
      status: "blocked", checkSkip: null, sourceBranch: "a", targetBranch: "main", message: expect.stringContaining("申请已撤销"),
    });
    expect(s.try("user", { type: "branch.merge.skip_checks", payload: { mergeId } })).toMatchObject({ ok: false, code: "invalid_state" });
    expect(s.pending("merge.prepare")).toHaveLength(0);
    expect(s.pending("merge.apply")).toHaveLength(0);
  });

  it("检查因为没有沙箱没跑：合并停在 blocked 等你确认；Dot 不能代点；你点了之后从准备重来、不跑检查直接合并", () => {
    const { s, dotId, projectId } = setup();
    approveCheck(s, projectId);
    const { mergeId } = s.run("dot", { type: "branch.merge", payload: { dotId, projectId, sourceBranch: "a" } }).result as { mergeId: string };
    expect(s.try("user", { type: "branch.merge.skip_checks", payload: { mergeId } })).toMatchObject({ ok: false, code: "invalid_state" });
    s.succeed(s.one("merge.prepare"), prep);
    s.succeed(s.one("merge.check"), { status: "passed", results: [], phase: "check", noSandbox: true });
    const m = s.get("merges", mergeId);
    expect(m).toMatchObject({ status: "blocked", checkSkip: "awaiting_user" });
    expect(s.get("checkRuns", m.checkRunId!)).toMatchObject({ status: "cancelled", results: [{ name: "合并检查", status: "skipped", outputTail: NO_SANDBOX_TAIL }] });
    expect(deliveries(s, dotId, "merge_result").at(-1)!.text).toContain("不跑检查直接合并");
    expect(s.try("dot", { type: "branch.merge.skip_checks", payload: { mergeId } })).toMatchObject({ ok: false, code: "forbidden" });
    s.run("user", { type: "branch.merge.skip_checks", payload: { mergeId } });
    expect(s.get("merges", mergeId).checkSkip).toBe("user_approved");
    expect(s.try("user", { type: "dot.archive", payload: { dotId, confirm: true } })).toMatchObject({ ok: false, code: "conflict" });
    s.succeed(s.one("merge.prepare"), prep);
    expect(s.pending("merge.check")).toHaveLength(0);
    expect(s.try("user", { type: "dot.archive", payload: { dotId, confirm: true } })).toMatchObject({ ok: false, code: "conflict" });
    s.succeed(s.one("merge.apply"), { outcome: "merged", mergeCommit: "m1", message: null });
    expect(s.get("merges", mergeId).status).toBe("merged");
    expect(deliveries(s, dotId, "merge_result").at(-1)!.text).toContain("用户确认了不跑检查直接合并");
  });

  it("汇报后的检查因为没有沙箱没跑：记为取消、每条写\"跳过：没有沙箱\"，交给 Dot 的检查结果写明；Agent 照常结束这一轮", () => {
    const { s, dotId, projectId, rootWs } = setup();
    approveCheck(s, projectId);
    const { agentId } = spawn(s, dotId, rootWs);
    boot(s, agentId);
    started(s, agentId);
    report(s, agentId);
    endTurn(s, agentId);
    const cr = s.one("check_run.execute", (e) => (e.body.payload as { agentId?: string }).agentId === agentId);
    s.succeed(cr, {
      status: "passed",
      results: [{ commandConfigId: null, name: "test", commandLine: "pnpm test", status: "passed", exitCode: 0, durationMs: 5, outputTail: "", outputFile: null }],
      artifacts: ["dist/x.js"],
      noSandbox: true,
    });
    const run = s.get("checkRuns", (cr.body.payload as { checkRunId: string }).checkRunId);
    expect(run).toMatchObject({ status: "cancelled", artifacts: [], tree: null, results: [{ name: "test", status: "skipped", exitCode: null, outputTail: NO_SANDBOX_TAIL }] });
    expect(s.get("workspaces", rootWs).artifacts).toEqual([]);
    const text = deliveries(s, dotId, "check_result").at(-1)!.text;
    expect(text).toContain("项目检查：跳过：没有沙箱");
    expect(text).toContain("（test）");
    expect(deliveries(s, dotId, "check_artifacts")).toHaveLength(0);
    expect(s.get("agents", agentId).status).toBe("completed");
    expect(s.get("agents", agentId).errorStreak).toBeNull();
  });

  it("初始化因为没有沙箱没跑：工作区照常建好；派活结果和 Agent 的任务简报写明\"需要的依赖自己装\"", () => {
    const { s, dotId, projectId } = setup();
    const cfg = s.run("user", { type: "command_config.propose", payload: { projectId, kind: "init", name: "install", commandLine: "pnpm install" } }).result as { requestId: string };
    s.run("user", { type: "request.respond", payload: { requestId: cfg.requestId, by: "user", optionId: "approve" } });
    const { workspaceId } = s.run("dot", { type: "workspace.request", payload: { dotId, projectId, kind: "worktree" } }).result as { workspaceId: string };
    const first = spawn(s, dotId, workspaceId);
    s.succeed(s.one("workspace.create_worktree"), { path: "/data/wt/1", branch: "opendots/x", headCommit: "b" });
    s.succeed(s.one("workspace.init"), { status: "failed", results: [], message: null, noSandbox: true });
    const ws = s.get("workspaces", workspaceId);
    expect(ws).toMatchObject({ status: "ready", initFailReason: null });
    expect(s.get("checkRuns", ws.initCheckRunId!)).toMatchObject({ status: "cancelled", results: [{ name: "初始化", status: "skipped", outputTail: NO_SANDBOX_TAIL }] });
    // 派的时候初始化还没做完：结果里没有说明，简报里有。
    expect(first).not.toHaveProperty("workspaceNote");
    expect(startOf(s, first.agentId).text).toBe(`把 README 改好\n\n【平台说明】${INIT_SKIPPED_TEXT}`);
    // 之后再往这个工作区派活：结果里也写明。
    const second = spawn(s, dotId, workspaceId, { preset: "read_only", dedupeKey: "second" });
    expect(second).toMatchObject({ workspaceNote: INIT_SKIPPED_TEXT });
    // 初始化照常跑完的工作区不受影响。
    const { rootWs } = { rootWs: s.state.find("workspaces", { kind: "project_root" })[0]!.id };
    const third = spawn(s, dotId, rootWs, { preset: "read_only", dedupeKey: "third" });
    expect(third).not.toHaveProperty("workspaceNote");
    expect(startOf(s, third.agentId).text).toBe("把 README 改好");
  });

  it("老的合并事件（没有 checkSkip）重放时补 null", () => {
    const { s, dotId, projectId } = setup();
    const { mergeId } = s.run("dot", { type: "branch.merge", payload: { dotId, projectId, sourceBranch: "a" } }).result as { mergeId: string };
    const replay = new MemoryState();
    for (const e of s.state.log) {
      if (e.body.type === "merge.updated") {
        const { checkSkip: _drop, ...old } = e.body.payload;
        replay.applyEvent({ ...e.body, payload: old } as typeof e.body, e.commandId);
      } else replay.applyEvent(e.body, e.commandId);
    }
    expect(replay.get("merges", mergeId)!.checkSkip).toBeNull();
  });
});
