// SPDX-License-Identifier: GPL-3.0-or-later
// 决策函数的状态机测试：用内存读模型跑命令序列，核对状态、动作和投递。
import { describe, expect, it } from "vitest";
import type { Agent } from "@opendots/contracts";
import { projectionOf } from "../src/memory.ts";
import { CoreSim } from "../src/testing.ts";

const MODEL = { provider: "faux", modelId: "faux-1" };

function setup(opts: { git?: boolean; maxAgents?: number } = {}) {
  const s = new CoreSim();
  if (opts.maxAgents) s.run("user", { type: "settings.update", payload: { patch: { maxConcurrentAgents: opts.maxAgents } } });
  const prj = s.run("user", {
    type: "project.create",
    payload: { name: "demo", rootPath: "/tmp/demo", isGitRepo: opts.git ?? true, defaultBranch: "main" },
  }).result as { projectId: string; workspaceId: string };
  const dotId = (s.run("user", { type: "dot.create", payload: { workflowPolicy: "off", name: "小点", model: MODEL, projectIds: [prj.projectId] } }).result as { dotId: string }).dotId;
  const rot = s.one("dot.session.rotate");
  s.run("runtime", {
    type: "dot.session.rotated",
    payload: { dotId, oldSessionId: null, newSession: { nonce: "abcd1234", systemPrompt: "sys", tools: [] } },
  });
  s.succeed(rot);
  return { s, dotId, projectId: prj.projectId, rootWs: prj.workspaceId };
}

function spawn(s: CoreSim, dotId: string, workspaceId: string, extra: Record<string, unknown> = {}) {
  const r = s.run("user", {
    type: "agent.spawn",
    payload: { dotId, workspaceId, title: "写代码", brief: "把 README 改好", preset: "workspace_write", ...extra },
  });
  return r.result as { agentId: string; status: Agent["status"]; queuedReason: string | null; approvalRequestId: string | null };
}

/** 启动成功、这一轮开始。 */
function boot(s: CoreSim, agentId: string) {
  const eff = s.one("agent.start", (e) => (e.body.payload as { agentId?: string }).agentId === agentId);
  s.succeed(eff, { nativeThreadId: `thr-${agentId.slice(-4)}`, processId: `prc_${agentId.slice(-4)}`, headCommit: "c0ffee" });
  const a = s.get("agents", agentId);
  s.ingest(agentId, { type: "turn.updated", turnId: a.currentTurnId!, status: "running", nativeTurnId: "t1" });
  return s.get("agents", agentId);
}

function endTurn(s: CoreSim, agentId: string, status: "completed" | "interrupted" | "failed" = "completed", failure: { kind: "usage_limit" | "context" | "other"; message: string } | null = null) {
  const a = s.get("agents", agentId);
  return s.ingest(agentId, { type: "turn.terminal", turnId: a.currentTurnId!, nativeTurnId: "t1", status, failure });
}

function report(s: CoreSim, agentId: string) {
  const a = s.get("agents", agentId);
  s.run("mcp", {
    type: "agent.report.submit",
    payload: { agentId, generation: a.generation, report: { status: "done", summary: "改好了" } },
  });
}

function deliveries(s: CoreSim, dotId: string, kind?: string) {
  return s.state.find("deliveries", { dotId }).filter((x) => !kind || x.kind === kind);
}

describe("Agent 生命周期", () => {
  it("派活、启动、交回汇报、完成", () => {
    const { s, dotId, rootWs } = setup();
    const r = spawn(s, dotId, rootWs);
    expect(r.status).toBe("starting");
    const a = boot(s, r.agentId);
    expect(a.status).toBe("running");
    expect(a.sessionLoaded).toBe(true);
    expect(a.startCommit).toBe("c0ffee");
    s.ingest(r.agentId, {
      type: "item.updated",
      turnId: a.currentTurnId,
      item: { id: "itm:codex:x:1", nativeId: "1", type: "assistant_message", status: "completed", text: "进展一半", command: null, cwd: null, exitCode: null, output: null, files: null, requestId: null },
    });
    report(s, r.agentId);
    endTurn(s, r.agentId);
    const done = s.get("agents", r.agentId);
    expect(done.status).toBe("completed");
    expect(deliveries(s, dotId, "agent_report")).toHaveLength(1);
    expect(deliveries(s, dotId, "interim")[0]!.status).toBe("held");
  });

  it("没有汇报时追问一次，仍然没有就投「未汇报」", () => {
    const { s, dotId, rootWs } = setup();
    const { agentId } = spawn(s, dotId, rootWs);
    boot(s, agentId);
    endTurn(s, agentId);
    const a = s.get("agents", agentId);
    expect(a.status).toBe("running");
    const fu = s.one("agent.followup_report");
    s.succeed(fu);
    expect(s.get("agentTurns", a.currentTurnId!).kind).toBe("followup");
    endTurn(s, agentId);
    expect(s.get("agents", agentId).status).toBe("idle");
    expect(deliveries(s, dotId, "agent_no_report")).toHaveLength(1);
  });

  it("并发名额满了排队，名额空出来按先来先启动", () => {
    const { s, dotId, rootWs } = setup({ maxAgents: 1 });
    const a1 = spawn(s, dotId, rootWs);
    const a2 = spawn(s, dotId, rootWs, { preset: "read_only", title: "读代码" });
    expect(a1.status).toBe("starting");
    expect(a2.status).toBe("queued");
    expect(a2.queuedReason).toBe("concurrency");
    boot(s, a1.agentId);
    report(s, a1.agentId);
    endTurn(s, a1.agentId);
    expect(s.get("agents", a2.agentId).status).toBe("starting");
  });

  it("同一工作区只有一个可写的 Agent", () => {
    const { s, dotId, rootWs } = setup();
    const a1 = spawn(s, dotId, rootWs);
    const a2 = spawn(s, dotId, rootWs, { title: "另一个" });
    expect(a2.status).toBe("queued");
    expect(a2.queuedReason).toBe("write_lock");
    const a3 = spawn(s, dotId, rootWs, { title: "共享", allowSharedWrite: true });
    expect(a3.status).toBe("starting");
    void a1;
  });

  it("停止：结束进程、确认退出后转为 stopped，投递存着的消息", () => {
    const { s, dotId, rootWs } = setup();
    const { agentId } = spawn(s, dotId, rootWs);
    boot(s, agentId);
    s.run("process", {
      type: "process.started",
      payload: { processId: "prc_1", ownerKind: "agent", ownerId: agentId, agentId, generation: 1, pid: 42, startedAtOs: "x", commandLine: "codex", container: "cg" },
    });
    s.run("dot", { type: "agent.message.send", payload: { agentId, text: "顺便改下注释", from: "dot" } });
    s.run("user", { type: "agent.stop", payload: { agentId, by: "user" } });
    expect(s.get("agents", agentId).status).toBe("stopping");
    expect(s.pending("process.terminate")).toHaveLength(1);
    s.run("process", { type: "process.exited", payload: { processId: "prc_1", exitCode: null, terminateReason: "stop" } });
    const a = s.get("agents", agentId);
    expect(a.status).toBe("stopped");
    const stopped = deliveries(s, dotId, "agent_stopped");
    expect(stopped).toHaveLength(1);
    expect(stopped[0]!.text).toContain("顺便改下注释");
    expect(deliveries(s, dotId, "user_agent_action").length).toBeGreaterThan(0);
  });

  it("queue 消息在这一轮收尾后发；steer 立即插话", () => {
    const { s, dotId, rootWs } = setup();
    const { agentId } = spawn(s, dotId, rootWs);
    boot(s, agentId);
    s.run("dot", { type: "agent.message.send", payload: { agentId, text: "插一句", mode: "steer", from: "dot" } });
    const st = s.one("agent.steer");
    s.succeed(st, { steerResult: "steered", outboxIds: st.body.type === "agent.steer" ? st.body.payload.outboxIds : [] });
    expect(s.get("agents", agentId).outbox).toHaveLength(0);
    s.run("dot", { type: "agent.message.send", payload: { agentId, text: "做完再看这个", from: "dot" } });
    report(s, agentId);
    endTurn(s, agentId);
    // 交过汇报 → completed → schedule 发存着的消息。
    const a = s.get("agents", agentId);
    expect(a.status).toBe("running");
    const send = s.one("agent.send");
    expect(send.body.type === "agent.send" && send.body.payload.text).toContain("做完再看这个");
  });

  it("插话没赶上（no_active_turn）：消息转为收尾后发", () => {
    const { s, dotId, rootWs } = setup();
    const { agentId } = spawn(s, dotId, rootWs);
    boot(s, agentId);
    s.run("dot", { type: "agent.message.send", payload: { agentId, text: "插一句", mode: "steer", from: "dot" } });
    const st = s.one("agent.steer");
    s.succeed(st, { steerResult: "no_active_turn", outboxIds: [] });
    const a = s.get("agents", agentId);
    expect(a.outbox[0]!.mode).toBe("queue");
    expect(s.pending("agent.steer")).toHaveLength(0);
  });

  it("额度受限：进入 limited，到时间续跑", () => {
    const { s, dotId, rootWs } = setup();
    const { agentId } = spawn(s, dotId, rootWs);
    boot(s, agentId);
    s.ingest(agentId, { type: "limit.reached", resetsAt: "2026-01-01T05:00:00.000Z", message: "limit" });
    endTurn(s, agentId, "failed", { kind: "usage_limit", message: "usage limit" });
    const a = s.get("agents", agentId);
    expect(a.status).toBe("limited");
    expect(s.get("accounts", "acc:codex:default").limitObservation).toEqual({ at: s.now, loginGeneration: null });
    expect(a.limited?.resumeAt).toBe("2026-01-01T05:00:00.000Z");
    expect(deliveries(s, dotId, "agent_limited")).toHaveLength(1);
    // 新派的 Agent 因为账号受限排队。
    const b = spawn(s, dotId, rootWs, { preset: "read_only", title: "读" });
    expect(b.queuedReason).toBe("account_limited");
    s.advance(5 * 3600_000);
    s.run("timer", { type: "account.limit_expired", payload: { accountId: "acc:codex:default", limitedUntil: "2026-01-01T05:00:00.000Z" } });
    expect(s.get("agents", b.agentId).status).toBe("starting");
    s.run("timer", { type: "limit.resume_due", payload: { agentId, sinceSequence: a.limited!.sinceSequence } });
    const resumed = s.get("agents", agentId);
    expect(resumed.status).toBe("running");
    const send = s.one("agent.send", (e) => (e.body.payload as { agentId?: string }).agentId === agentId);
    expect(send.body.type === "agent.send" && send.body.payload.text).toContain("额度已恢复");
  });

  it("过期的定时器只写 timer.skipped", () => {
    const { s, dotId, rootWs } = setup();
    const { agentId } = spawn(s, dotId, rootWs);
    const r = s.run("timer", { type: "limit.resume_due", payload: { agentId, sinceSequence: 1 } });
    expect(r.events.map((e) => e.type)).toEqual(["timer.skipped"]);
  });
});

describe("请求", () => {
  it("Agent 提问没人回答、这一轮结束：转为用新消息回答，答案在下一轮送出（D-155）", () => {
    const { s, dotId, rootWs } = setup();
    const { agentId } = spawn(s, dotId, rootWs);
    const a = boot(s, agentId);
    s.ingest(agentId, {
      type: "request.updated",
      turnId: a.currentTurnId,
      request: {
        id: "req:codex:a:1:9",
        kind: "agent_question",
        status: "pending",
        nativeMethod: "item/tool/requestUserInput",
        nativeParams: {},
        title: "提问",
        body: "用哪个数据库？",
        hasFullText: true,
        isBlocking: false,
        options: [],
        itemNativeId: null,
      },
    });
    expect(deliveries(s, dotId, "agent_question")).toHaveLength(1);
    report(s, agentId);
    endTurn(s, agentId);
    const req = s.get("requests", "req:codex:a:1:9");
    expect(req.responseCapability).toBe("message");
    expect(req.status).toBe("pending");
    // Dot 只能回答提问，不能批审批。
    s.run("dot", { type: "request.respond", payload: { requestId: req.id, by: "dot", text: "SQLite" } });
    const after = s.get("agents", agentId);
    expect(after.status).toBe("running");
    const send = s.one("agent.send");
    expect(send.body.type === "agent.send" && send.body.payload.text).toContain("SQLite");
    s.ingest(agentId, { type: "turn.updated", turnId: after.currentTurnId!, status: "running", nativeTurnId: "t2" });
    expect(s.get("requests", req.id).status).toBe("resolved");
  });

  it("审批：Dot 不能批，你批了就回复 Agent", () => {
    const { s, dotId, rootWs } = setup();
    const { agentId } = spawn(s, dotId, rootWs);
    const a = boot(s, agentId);
    s.ingest(agentId, {
      type: "request.updated",
      turnId: a.currentTurnId,
      request: {
        id: "req:codex:a:1:1",
        kind: "agent_approval",
        status: "pending",
        nativeMethod: "item/commandExecution/requestApproval",
        nativeParams: {},
        title: "运行 rm",
        body: "rm -rf build",
        hasFullText: true,
        isBlocking: true,
        options: [
          { id: "accept", label: "允许" },
          { id: "decline", label: "拒绝" },
        ],
        itemNativeId: null,
      },
    });
    expect(s.get("agents", agentId).status).toBe("waiting");
    const no = s.try("dot", { type: "request.respond", payload: { requestId: "req:codex:a:1:1", by: "dot", optionId: "accept" } });
    expect(no.ok).toBe(false);
    s.run("user", { type: "request.respond", payload: { requestId: "req:codex:a:1:1", by: "user", optionId: "accept" } });
    const resp = s.one("agent.respond");
    s.succeed(resp);
    expect(s.get("requests", "req:codex:a:1:1").status).toBe("resolved");
    expect(s.get("agents", agentId).status).toBe("running");
  });

  it("派完全访问的 Agent 要你批准；拒绝则停止并告诉 Dot", () => {
    const { s, dotId, rootWs } = setup();
    s.run("user", { type: "dot.update", payload: { dotId, permissionCeiling: "full_access" } });
    const r = spawn(s, dotId, rootWs, { preset: "full_access" });
    expect(r.status).toBe("queued");
    expect(r.queuedReason).toBe("spawn_approval");
    s.run("user", { type: "request.respond", payload: { requestId: r.approvalRequestId!, by: "user", optionId: "approve" } });
    expect(s.get("agents", r.agentId).status).toBe("starting");
    const r2 = spawn(s, dotId, rootWs, { preset: "full_access", title: "第二个" });
    s.run("user", { type: "request.respond", payload: { requestId: r2.approvalRequestId!, by: "user", optionId: "reject" } });
    expect(s.get("agents", r2.agentId).status).toBe("stopped");
    expect(deliveries(s, dotId, "user_reply")).toHaveLength(2);
    expect(deliveries(s, dotId, "agent_stopped")).toHaveLength(0);
  });

  it("权限超过 Dot 的上限直接拒绝", () => {
    const { s, dotId, rootWs } = setup();
    const r = s.try("dot", { type: "agent.spawn", payload: { dotId, workspaceId: rootWs, title: "x", brief: "y", preset: "full_access" } });
    expect(r.ok).toBe(false);
  });
});

describe("worktree、检查点、检查", () => {
  function worktree(s: CoreSim, dotId: string, projectId: string) {
    const r = s.run("dot", { type: "workspace.request", payload: { dotId, projectId, kind: "worktree", shortName: "auth" } }).result as { workspaceId: string };
    const eff = s.one("workspace.create_worktree");
    s.succeed(eff, { path: `/data/worktrees/${r.workspaceId}`, branch: "opendots/auth", headCommit: "base1" });
    return r.workspaceId;
  }

  it("一轮结束后做检查点提交，再跑项目检查，最后投递结果", () => {
    const { s, dotId, projectId } = setup();
    s.run("user", { type: "command_config.propose", payload: { projectId, kind: "check", name: "test", commandLine: "pnpm test" } });
    const cfgReq = s.state.find("requests", { kind: "command_config_approval" })[0]!;
    s.run("user", { type: "request.respond", payload: { requestId: cfgReq.id, by: "user", optionId: "approve" } });
    const ws = worktree(s, dotId, projectId);
    expect(s.get("workspaces", ws).status).toBe("ready");
    const { agentId } = spawn(s, dotId, ws, { changeScope: ["src/**"] });
    boot(s, agentId);
    report(s, agentId);
    endTurn(s, agentId);
    expect(s.get("agents", agentId).finishing?.step).toBe(2);
    s.succeed(s.one("checkpoint.commit"), { commit: "abc123", skipped: null, head: "abc123", excludedLarge: [], excludedArtifacts: [] });
    expect(s.get("agents", agentId).finishing?.step).toBe(4);
    s.succeed(s.one("scope_check.execute"), { changed: ["src/a.ts", "README.md"], outOfScope: ["README.md"], declared: true });
    s.succeed(s.one("check_run.execute"), {
      status: "failed",
      results: [{ commandConfigId: null, name: "test", commandLine: "pnpm test", status: "failed", exitCode: 1, durationMs: 1200, outputTail: "1 failed", outputFile: null }],
      artifacts: ["coverage/"],
    });
    expect(s.get("agents", agentId).status).toBe("completed");
    expect(deliveries(s, dotId, "check_result")[0]!.text).toContain("1 failed");
    expect(deliveries(s, dotId, "scope_violation")[0]!.text).toContain("README.md");
    expect(deliveries(s, dotId, "check_artifacts")).toHaveLength(1);
  });

  it("初始化失败：在等的 Agent 转为 failed，Dot 收到「初始化失败」", () => {
    const { s, dotId, projectId } = setup();
    s.run("user", { type: "command_config.propose", payload: { projectId, kind: "init", name: "install", commandLine: "pnpm install" } });
    const cfgReq = s.state.find("requests", { kind: "command_config_approval" })[0]!;
    s.run("user", { type: "request.respond", payload: { requestId: cfgReq.id, by: "user", optionId: "approve" } });
    const r = s.run("dot", { type: "workspace.request", payload: { dotId, projectId, kind: "worktree" } }).result as { workspaceId: string };
    const { agentId, queuedReason } = spawn(s, dotId, r.workspaceId);
    expect(queuedReason).toBe("workspace_not_ready");
    s.succeed(s.one("workspace.create_worktree"), { path: "/data/wt/1", branch: "opendots/x", headCommit: "b" });
    expect(s.get("workspaces", r.workspaceId).status).toBe("initializing");
    s.succeed(s.one("workspace.init"), {
      status: "failed",
      results: [{ commandConfigId: null, name: "install", commandLine: "pnpm install", status: "failed", exitCode: 1, durationMs: 10, outputTail: "ERR!", outputFile: null }],
      message: null,
    });
    expect(s.get("workspaces", r.workspaceId).status).toBe("init_failed");
    expect(s.get("agents", agentId).status).toBe("failed");
    expect(deliveries(s, dotId, "init_failed")[0]!.text).toContain("ERR!");
    const again = s.try("dot", { type: "agent.spawn", payload: { dotId, workspaceId: r.workspaceId, title: "x", brief: "y", preset: "read_only" } });
    expect(again.ok).toBe(false);
    s.run("user", { type: "workspace.reinit", payload: { workspaceId: r.workspaceId } });
    expect(s.get("workspaces", r.workspaceId).status).toBe("initializing");
  });
});

describe("检查命令的运行时机（6.4）", () => {
  type RunOn = { afterReport?: boolean; readOnlyAgents?: boolean; beforeMerge?: boolean };
  function approveCheck(s: CoreSim, projectId: string, name: string, runOn?: RunOn, replaces: string | null = null): string {
    const r = s.run("user", {
      type: "command_config.propose",
      payload: { projectId, kind: "check", name, commandLine: `run ${name}`, ...(runOn ? { runOn } : {}), replaces },
    }).result as { commandConfigId: string; requestId: string };
    s.run("user", { type: "request.respond", payload: { requestId: r.requestId, by: "user", optionId: "approve" } });
    return r.commandConfigId;
  }

  /** 派一个 Agent 交回汇报、结束这一轮；返回有没有发出项目检查。 */
  function reportAndCheck(s: CoreSim, dotId: string, ws: string, preset: "read_only" | "workspace_write") {
    const { agentId } = spawn(s, dotId, ws, { preset, title: preset });
    boot(s, agentId);
    report(s, agentId);
    endTurn(s, agentId);
    const effs = s.pending("check_run.execute", (e) => (e.body.payload as { agentId?: string }).agentId === agentId);
    return { agentId, checkRunId: s.get("agentTurns", s.get("agents", agentId).currentTurnId!).checkRunId, effs };
  }

  it("提议时记下运行时机：默认每次交回汇报后跑、只读 Agent 不跑、合并前跑；审批卡带着它", () => {
    const { s, projectId } = setup();
    const r = s.run("user", { type: "command_config.propose", payload: { projectId, kind: "check", name: "test", commandLine: "pnpm test" } }).result as {
      commandConfigId: string;
      requestId: string;
    };
    expect(s.get("commandConfigs", r.commandConfigId).runOn).toEqual({ afterReport: true, readOnlyAgents: false, beforeMerge: true });
    expect(s.get("requests", r.requestId).data).toMatchObject({ runOn: { afterReport: true, readOnlyAgents: false, beforeMerge: true } });
    // "只读 Agent 也跑"只在"交回汇报后跑"打开时有意义。
    const r2 = s.run("user", {
      type: "command_config.propose",
      payload: { projectId, kind: "check", name: "lint", commandLine: "pnpm lint", runOn: { afterReport: false, readOnlyAgents: true } },
    }).result as { commandConfigId: string };
    expect(s.get("commandConfigs", r2.commandConfigId).runOn).toEqual({ afterReport: false, readOnlyAgents: false, beforeMerge: true });
  });

  it("初始化命令没有运行时机：记为 null，给了就拒绝", () => {
    const { s, projectId } = setup();
    const r = s.run("user", { type: "command_config.propose", payload: { projectId, kind: "init", name: "install", commandLine: "pnpm i" } }).result as {
      commandConfigId: string;
      requestId: string;
    };
    expect(s.get("commandConfigs", r.commandConfigId).runOn).toBeNull();
    expect(s.get("requests", r.requestId).data).not.toHaveProperty("runOn");
    const bad = s.try("user", { type: "command_config.propose", payload: { projectId, kind: "init", name: "x", commandLine: "x", runOn: { afterReport: true } } });
    expect(bad.ok).toBe(false);
  });

  it("只读 Agent 交回汇报后只跑打开了「只读 Agent 也跑」的命令；没有这样的命令就不跑", () => {
    const { s, dotId, projectId, rootWs } = setup();
    approveCheck(s, projectId, "test");
    const none = reportAndCheck(s, dotId, rootWs, "read_only");
    expect(none.effs).toHaveLength(0);
    expect(none.checkRunId).toBeNull();
    expect(s.get("agents", none.agentId).status).toBe("completed");

    approveCheck(s, projectId, "audit", { readOnlyAgents: true });
    const ro = reportAndCheck(s, dotId, rootWs, "read_only");
    expect(ro.effs).toHaveLength(1);
    expect(ro.checkRunId).toBeTruthy();
    expect(s.get("agents", ro.agentId).status).toBe("finishing");
  });

  it("只读 Agent 的检查报回的新文件不算产物：不进工作区的产物清单，也不提醒加进 .gitignore", () => {
    const { s, dotId, projectId, rootWs } = setup();
    approveCheck(s, projectId, "audit", { readOnlyAgents: true });
    const ro = reportAndCheck(s, dotId, rootWs, "read_only");
    const before = s.get("workspaces", rootWs).artifacts;
    s.succeed(ro.effs[0]!, {
      status: "passed",
      results: [{ commandConfigId: null, name: "audit", commandLine: "run audit", status: "passed", exitCode: 0, durationMs: 10, outputTail: "", outputFile: null }],
      artifacts: ["src/new.ts"],
      tree: null,
    });
    expect(s.get("workspaces", rootWs).artifacts).toEqual(before);
    expect(s.get("checkRuns", ro.checkRunId!).artifacts).toEqual([]);
    expect(s.get("agents", ro.agentId).status).toBe("completed");
    expect(deliveries(s, dotId, "check_artifacts")).toHaveLength(0);
    expect(deliveries(s, dotId, "check_result")).toHaveLength(1);
  });

  it("可写的 Agent：只有关掉「交回汇报后跑」的命令时不跑检查", () => {
    const { s, dotId, projectId, rootWs } = setup();
    approveCheck(s, projectId, "slow", { afterReport: false });
    const w = reportAndCheck(s, dotId, rootWs, "workspace_write");
    expect(w.effs).toHaveLength(0);
    expect(s.get("agents", w.agentId).status).toBe("completed");
  });

  it("合并前只看打开了「合并前跑」的命令：一条都没有就直接应用", () => {
    const { s, dotId, projectId } = setup();
    approveCheck(s, projectId, "quick", { beforeMerge: false });
    const prep = { conflicted: false, conflictFiles: [], mergeCommit: "m1", tree: "t1", oldTarget: "o1", skipCheck: false, checkedOutAt: null };
    const m1 = s.run("dot", { type: "branch.merge", payload: { dotId, projectId, sourceBranch: "a" } }).result as { mergeId: string };
    s.succeed(s.one("merge.prepare"), prep);
    expect(s.pending("merge.check")).toHaveLength(0);
    expect(s.get("merges", m1.mergeId).status).toBe("applying");
    expect(s.get("merges", m1.mergeId).checkRunId).toBeNull();
    s.succeed(s.one("merge.apply"), { outcome: "merged", mergeCommit: "m1", message: null });

    approveCheck(s, projectId, "full");
    const m2 = s.run("dot", { type: "branch.merge", payload: { dotId, projectId, sourceBranch: "b" } }).result as { mergeId: string };
    s.succeed(s.one("merge.prepare"), { ...prep, mergeCommit: "m2", tree: "t2" });
    expect(s.pending("merge.check")).toHaveLength(1);
    expect(s.get("merges", m2.mergeId).status).toBe("checking");
  });

  it("改运行时机也要重新批准：批准前旧的照旧生效，批准后旧的被取代", () => {
    const { s, dotId, projectId, rootWs } = setup();
    const old = approveCheck(s, projectId, "test");
    const r = s.run("user", {
      type: "command_config.propose",
      payload: { projectId, kind: "check", name: "test", commandLine: "run test", runOn: { readOnlyAgents: true }, replaces: old },
    }).result as { commandConfigId: string; requestId: string };
    expect(s.get("requests", r.requestId).data).toMatchObject({ replaces: old, runOn: { readOnlyAgents: true } });
    expect(reportAndCheck(s, dotId, rootWs, "read_only").effs).toHaveLength(0);
    s.run("user", { type: "request.respond", payload: { requestId: r.requestId, by: "user", optionId: "approve" } });
    expect(s.get("commandConfigs", old).status).toBe("superseded");
    expect(s.get("commandConfigs", r.commandConfigId).status).toBe("approved");
    expect(reportAndCheck(s, dotId, rootWs, "read_only").effs).toHaveLength(1);
  });

  it("重放早期没有 runOn 的命令快照：检查命令补上默认值，初始化命令补 null", () => {
    const base = { projectId: "prj_1", name: "x", commandLine: "x", timeoutSec: 60, status: "approved", requestId: null, supersededBy: null, createdAt: "T", updatedAt: "T" };
    const chk = projectionOf({ type: "command_config.updated", payload: { ...base, id: "c1", kind: "check" } as never });
    const ini = projectionOf({ type: "command_config.updated", payload: { ...base, id: "c2", kind: "init" } as never });
    expect(chk.kind === "upsert" && (chk.entity as { runOn: unknown }).runOn).toEqual({ afterReport: true, readOnlyAgents: false, beforeMerge: true });
    expect(ini.kind === "upsert" && (ini.entity as { runOn: unknown }).runOn).toBeNull();
    const custom = { afterReport: false, readOnlyAgents: false, beforeMerge: false };
    const kept = projectionOf({ type: "command_config.updated", payload: { ...base, id: "c3", kind: "check", runOn: custom } as never });
    expect(kept.kind === "upsert" && (kept.entity as { runOn: unknown }).runOn).toEqual(custom);
  });
});

describe("合并", () => {
  it("没冲突、不用检查：直接应用并投递结果", () => {
    const { s, dotId, projectId } = setup();
    const m = s.run("dot", { type: "branch.merge", payload: { dotId, projectId, sourceBranch: "opendots/auth" } }).result as { mergeId: string; status: string };
    expect(m.status).toBe("preparing");
    s.succeed(s.one("merge.prepare"), { conflicted: false, conflictFiles: [], mergeCommit: "m1", tree: "t1", oldTarget: "o1", skipCheck: false, checkedOutAt: null });
    s.succeed(s.one("merge.apply"), { outcome: "merged", mergeCommit: "m1", message: null });
    expect(s.get("merges", m.mergeId).status).toBe("merged");
    expect(deliveries(s, dotId, "merge_result")).toHaveLength(1);
  });

  it("同一个目标分支一次只处理一个；目标分支变了就重来", () => {
    const { s, dotId, projectId } = setup();
    const m1 = s.run("dot", { type: "branch.merge", payload: { dotId, projectId, sourceBranch: "a" } }).result as { mergeId: string };
    const m2 = s.run("dot", { type: "branch.merge", payload: { dotId, projectId, sourceBranch: "b" } }).result as { mergeId: string; status: string };
    expect(m2.status).toBe("queued");
    s.succeed(s.one("merge.prepare"), { conflicted: false, conflictFiles: [], mergeCommit: "m1", tree: "t1", oldTarget: "o1", skipCheck: true, checkedOutAt: null });
    s.succeed(s.one("merge.apply"), { outcome: "stale", mergeCommit: null, message: "旧值对不上" });
    expect(s.get("merges", m1.mergeId).attempt).toBe(2);
    s.succeed(s.one("merge.prepare"), { conflicted: true, conflictFiles: ["x.ts"], mergeCommit: null, tree: null, oldTarget: null, skipCheck: false, checkedOutAt: null });
    expect(s.get("merges", m1.mergeId).status).toBe("conflicted");
    expect(s.get("merges", m2.mergeId).status).toBe("preparing");
  });

  it("目标分支签出的工作区有可写的 Agent：不合并", () => {
    const { s, dotId, projectId, rootWs } = setup();
    spawn(s, dotId, rootWs);
    s.run("dot", { type: "branch.merge", payload: { dotId, projectId, sourceBranch: "a" } });
    s.succeed(s.one("merge.prepare"), { conflicted: false, conflictFiles: [], mergeCommit: "m1", tree: "t1", oldTarget: "o1", skipCheck: true, checkedOutAt: "/tmp/demo" });
    expect(deliveries(s, dotId, "target_branch_busy")).toHaveLength(1);
  });

  it("应用时才发现写锁被占（target_busy）：按目标分支忙处理，不当成工作目录脏", () => {
    const { s, dotId, projectId } = setup();
    const m = s.run("dot", { type: "branch.merge", payload: { dotId, projectId, sourceBranch: "a" } }).result as { mergeId: string };
    s.succeed(s.one("merge.prepare"), { conflicted: false, conflictFiles: [], mergeCommit: "m1", tree: "t1", oldTarget: "o1", skipCheck: true, checkedOutAt: null });
    s.succeed(s.one("merge.apply"), { outcome: "dirty", mergeCommit: null, message: "target_busy: 目标分支正在被 Agent 使用（/tmp/demo）" });
    expect(s.get("merges", m.mergeId).status).toBe("blocked");
    expect(deliveries(s, dotId, "target_branch_busy")).toHaveLength(1);
    expect(s.state.find("notifications", { kind: "merge_needs_clean_worktree" })).toHaveLength(0);
  });

  it("平台上次在项目目录里快进时中断（platform_lock）：不合并，通知你附上差异，投递给 Dot", () => {
    const { s, dotId, projectId } = setup();
    const m = s.run("dot", { type: "branch.merge", payload: { dotId, projectId, sourceBranch: "a" } }).result as { mergeId: string };
    s.succeed(s.one("merge.prepare"), { conflicted: false, conflictFiles: [], mergeCommit: "m1", tree: "t1", oldTarget: "o1", skipCheck: true, checkedOutAt: "/tmp/demo" });
    const msg = "platform_lock: /tmp/demo 里有平台上次快进时留下的锁文件（/tmp/demo/.git/index.lock）。平台不会自动处理。\ngit status --short：\n M a.txt";
    s.succeed(s.one("merge.apply"), { outcome: "dirty", mergeCommit: null, message: msg });
    expect(s.get("merges", m.mergeId).status).toBe("blocked");
    const n = s.state.find("notifications", { kind: "platform_lock_file" });
    expect(n).toHaveLength(1);
    expect(n[0]!.dotId).toBe(dotId);
    expect(n[0]!.body).toContain("index.lock");
    expect(n[0]!.body).toContain(" M a.txt");
    expect(n[0]!.body).not.toContain("platform_lock:");
    expect(s.state.find("notifications", { kind: "merge_needs_clean_worktree" })).toHaveLength(0);
    const dl = deliveries(s, dotId, "merge_result");
    expect(dl).toHaveLength(1);
    expect(dl[0]!.text).toContain("没有合并");
    expect(dl[0]!.text).toContain("index.lock");
  });
});

describe("重启对账", () => {
  it("running 的 Agent 中断，消息列给 Dot，live 审批过期", () => {
    const { s, dotId, rootWs } = setup();
    const { agentId } = spawn(s, dotId, rootWs);
    const a = boot(s, agentId);
    s.ingest(agentId, {
      type: "request.updated",
      turnId: a.currentTurnId,
      request: {
        id: "req:codex:a:1:2",
        kind: "agent_approval",
        status: "pending",
        nativeMethod: "m",
        nativeParams: {},
        title: "t",
        body: "b",
        hasFullText: true,
        isBlocking: true,
        options: [{ id: "accept", label: "ok" }],
        itemNativeId: null,
      },
    });
    s.run("dot", { type: "agent.message.send", payload: { agentId, text: "收尾后看看测试", from: "dot" } });
    s.run("startup", { type: "runtime.reconcile", payload: { startedAt: s.now } });
    const after = s.get("agents", agentId);
    expect(after.status).toBe("interrupted");
    expect(after.sessionLoaded).toBe(false);
    expect(after.outbox).toHaveLength(0);
    expect(s.get("requests", "req:codex:a:1:2").status).toBe("expired");
    const notice = deliveries(s, dotId, "platform_notice");
    expect(notice[0]!.text).toContain("收尾后看看测试");
    expect(s.state.find("notifications", { kind: "restart_summary" })).toHaveLength(1);
  });

  it("starting 且简报没发出去的退回 queued，重新启动", () => {
    const { s, dotId, rootWs } = setup();
    const { agentId } = spawn(s, dotId, rootWs);
    s.run("startup", { type: "runtime.reconcile", payload: { startedAt: s.now } });
    // 对账之后 schedule 立即按名额重新启动。
    const a = s.get("agents", agentId);
    expect(a.status).toBe("starting");
    expect(s.pending("agent.start")).toHaveLength(1);
  });
});

describe("Dot", () => {
  it("旧会话的工具调用一律拒绝", () => {
    const { s, dotId, rootWs } = setup();
    const r = s.try("dot", { type: "agent.spawn", payload: { dotId, workspaceId: rootWs, title: "x", brief: "y", preset: "read_only" } }, "cmd:dot:dss_old:3:0");
    expect(r.ok).toBe(false);
  });

  it("出错后重试回到 idle；上下文超长不再改状态（里程碑 3 改走紧急压缩，m3-spec 8.2）", () => {
    const { s, dotId } = setup();
    const dot = s.get("dots", dotId);
    s.run("runtime", { type: "dot.turn.record", payload: { dotId, sessionId: dot.currentSessionId!, dotTurnId: "dtn_1", phase: "start" } });
    expect(s.get("dots", dotId).status).toBe("running");
    s.run("runtime", { type: "dot.turn.record", payload: { dotId, sessionId: dot.currentSessionId!, dotTurnId: "dtn_1", phase: "end", errorKind: "retry_exhausted", errorMessage: "503" } });
    expect(s.get("dots", dotId).status).toBe("error");
    s.run("user", { type: "dot.retry", payload: { dotId } });
    expect(s.get("dots", dotId).status).toBe("idle");
    s.run("runtime", { type: "dot.turn.record", payload: { dotId, sessionId: dot.currentSessionId!, dotTurnId: "dtn_2", phase: "start" } });
    s.run("runtime", { type: "dot.turn.record", payload: { dotId, sessionId: dot.currentSessionId!, dotTurnId: "dtn_2", phase: "end", errorKind: "context_overflow" } });
    expect(s.get("dots", dotId).status).toBe("idle");
    expect(s.state.find("notifications", {}).filter((n) => n.kind === "context_full" || n.kind === "usage_warning")).toEqual([]);
  });

  it("中间消息每个 Agent 只保留最近 3 条", () => {
    const { s, dotId, rootWs } = setup();
    const { agentId } = spawn(s, dotId, rootWs);
    const a = boot(s, agentId);
    for (let i = 0; i < 5; i++) {
      s.ingest(agentId, {
        type: "item.updated",
        turnId: a.currentTurnId,
        item: { id: `itm:codex:x:${i}`, nativeId: String(i), type: "assistant_message", status: "completed", text: `第 ${i} 条`, command: null, cwd: null, exitCode: null, output: null, files: null, requestId: null },
      });
    }
    const held = deliveries(s, dotId, "interim").filter((x) => x.status === "held");
    expect(held).toHaveLength(3);
    expect(held[0]!.attrs.folded_before).toBe("2");
  });
});
