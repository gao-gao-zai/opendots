// SPDX-License-Identifier: GPL-3.0-or-later
// 里程碑 7 W1 块（m7-spec 6.6、8.3）：服务器上没有沙箱时的派活限制和批准、检查和初始化的文字按机器写。
import { describe, expect, it } from "vitest";
import { GIT_OK_FACTS } from "./m7-git-facts.ts";
import {
  CODEX_CAPABILITIES,
  ids,
  remoteProcessContainer,
  remoteRuntimeId,
  type AgentRuntime,
  type CommandBodyInput,
  type Machine,
  type MachineFacts,
} from "@opendots/contracts";
import { Draft } from "../src/draft.ts";
import { builtinRuntime } from "../src/handlers/runtime-records.ts";
import { initSkippedText, isNoSandboxTail, NO_SANDBOX_TAIL, noSandboxResults, noSandboxTail, remoteNoSandboxWhere, skippedNoSandbox } from "../src/handlers/helpers.ts";
import type { CoreSim } from "../src/testing.ts";
import { boot, deliveries, endTurn, report, setup, spawn } from "./regress/helpers.ts";

const KEY_A = `SHA256:${"A".repeat(43)}`;
const BOOT = "b".repeat(32);
const ID_A = { machineIdHash: "a".repeat(64), uid: 1000 };
const REASON = "bwrap: setting up uid map: Permission denied";

function createMachine(s: CoreSim, name = "gpu1") {
  const r = s.run("user", { type: "machine.create", payload: { name, sshAlias: name, singleUserAck: true } } as CommandBodyInput);
  for (const e of s.pending("machine.probe")) s.succeed(e);
  return (r.result as { machineId: string }).machineId;
}

function patchMachine(s: CoreSim, machineId: string, over: Partial<Machine>) {
  s.state.applyEvent({ type: "machine.updated", payload: { ...s.get("machines", machineId), ...over } });
}

const sandboxFact = (sandbox: MachineFacts["sandbox"]) => ({ ...GIT_OK_FACTS, sandbox }) as unknown as MachineFacts;

function remoteRuntime(s: CoreSim, kind: "codex" | "claude", machineId: string, name: string): AgentRuntime {
  const base = builtinRuntime(kind === "codex" ? "rt:codex" : "rt:claude", s.now)!;
  const id = remoteRuntimeId(kind, machineId);
  const rt: AgentRuntime = {
    ...base,
    id,
    name,
    source: "machine",
    enabled: true,
    accountId: `acc:${id.slice(3)}`,
    machineId,
    remote: { executable: null, configDir: null, readUserSettings: kind === "claude" ? true : null },
    modelApi: null,
    launch: null,
    claude: null,
    status: { ...base.status, state: "ready", version: "fixture", capabilities: CODEX_CAPABILITIES },
  };
  s.state.applyEvent({ type: "runtime.updated", payload: rt });
  return rt;
}

function world() {
  const env = setup({ maxAgents: 10 });
  const { s, dotId, projectId } = env;
  s.run("runtime", { type: "runtime.ensure_builtin", payload: {} });
  const m = createMachine(s);
  patchMachine(s, m, { hostKeys: [KEY_A], facts: sandboxFact({ state: "ok" }) });
  s.run("runtime", { type: "machine.link", payload: { machineId: m, state: "ready", observedIdentity: ID_A } } as CommandBodyInput);
  remoteRuntime(s, "codex", m, "Codex@gpu1");
  const prj = s.run("user", { type: "project.create", payload: { name: "远端", rootPath: "/home/u/repo", isGitRepo: true, machineId: m } }).result as { projectId: string; workspaceId: string };
  // Dot 的最高权限放到完全访问：没有沙箱时也照样要你批（8.3）
  s.run("user", { type: "dot.update", payload: { dotId, projectIds: [projectId, prj.projectId], permissionCeiling: "full_access" } });
  return { ...env, m, remotePrj: prj.projectId, remoteWs: prj.workspaceId };
}

let n = 0;
function clientToken(s: CoreSim): string {
  const r = s.run("user", { type: "api_token.create", payload: { name: "脚本", scope: "operate", expiresAt: null } });
  const id = (r.result as { tokenId: string }).tokenId;
  s.run("client", { type: "api_token.claim", payload: { tokenId: id, tokenHash: (++n).toString(16).padStart(64, "0") } }, ids.apiTokenClaim(id));
  return id;
}

const startedOf = (s: CoreSim, agentId: string) => s.pending("agent.start").some((e) => (e.body.payload as { agentId: string }).agentId === agentId);
const WHERE = `服务器 gpu1 上 Codex 的沙箱用不了（${REASON}）`;

describe("服务器上没有沙箱时派 Codex（m7-spec 8.3）", () => {
  it("只给完全访问：只读、工作区可写都拒绝，原因写明哪台服务器、为什么", () => {
    const { s, dotId, m, remoteWs } = world();
    patchMachine(s, m, { facts: sandboxFact({ state: "unavailable", reason: REASON }) });
    for (const preset of ["read_only", "workspace_write"]) {
      const r = s.try("user", { type: "agent.spawn", payload: { dotId, workspaceId: remoteWs, title: "写", brief: "写", preset } } as CommandBodyInput);
      expect(r).toMatchObject({ ok: false, code: "invalid_state" });
      expect(r.ok ? "" : r.message).toContain(WHERE);
      expect(r.ok ? "" : r.message).toContain("完全访问");
    }
  });

  it("完全访问每次都要你批准：批准卡写明风险（能读写服务器上你账号能碰的所有文件、汇报令牌、别的工作区）；批了才启动", () => {
    const { s, dotId, m, remoteWs } = world();
    patchMachine(s, m, { facts: sandboxFact({ state: "unavailable", reason: REASON }) });
    const a = spawn(s, dotId, remoteWs, { preset: "full_access" });
    expect(a).toMatchObject({ status: "queued", queuedReason: "spawn_approval" });
    const req = s.get("requests", a.approvalRequestId!);
    expect(req.kind).toBe("spawn_approval");
    expect(req.body.startsWith(`【风险】${WHERE}。这个 Agent 会用完全访问在服务器上跑`)).toBe(true);
    expect(req.body).toContain("汇报令牌");
    expect(req.body).toContain("别的工作区");
    expect(req.body.endsWith("把 README 改好")).toBe(true);
    expect(req.data).toMatchObject({ machineId: m, noSandboxRisk: expect.stringContaining(WHERE) });
    expect(startedOf(s, a.agentId)).toBe(false);
    s.run("user", { type: "request.respond", payload: { requestId: req.id, by: "user", optionId: "approve" } });
    expect(startedOf(s, a.agentId)).toBe(true);
  });

  it("沙箱能用、还没探测完、本机的工作区：照旧（工作区可写不拒绝，批准卡上没有这条风险）", () => {
    const { s, dotId, m, remoteWs, rootWs } = world();
    for (const sb of [{ state: "ok" as const }, null]) {
      patchMachine(s, m, { facts: sandboxFact(sb) });
      expect(s.try("user", { type: "agent.spawn", payload: { dotId, workspaceId: remoteWs, title: "写", brief: "写", preset: "workspace_write", dedupeKey: `k${++n}` } } as CommandBodyInput).ok).toBe(true);
    }
    patchMachine(s, m, { facts: sandboxFact({ state: "unavailable", reason: REASON }) });
    const local = spawn(s, dotId, rootWs, { preset: "full_access", dedupeKey: "local" });
    if (local.approvalRequestId) expect(s.get("requests", local.approvalRequestId).data).not.toHaveProperty("noSandboxRisk");
    expect(s.try("user", { type: "agent.spawn", payload: { dotId, workspaceId: rootWs, title: "写", brief: "写", preset: "workspace_write", dedupeKey: "local2" } } as CommandBodyInput).ok).toBe(true);
  });

  it("你在网页上新建：只给完全访问，不用另批；外部程序新建的照样要你批，卡上写明风险", () => {
    const { s, m, remoteWs } = world();
    patchMachine(s, m, { facts: sandboxFact({ state: "unavailable", reason: REASON }) });
    const bad = s.try("user", { type: "agent.create", payload: { workspaceId: remoteWs, title: "改", brief: "改", preset: "workspace_write" } } as CommandBodyInput);
    expect(bad).toMatchObject({ ok: false, code: "invalid_state" });
    const mine = s.run("user", { type: "agent.create", payload: { workspaceId: remoteWs, title: "改", brief: "改", preset: "full_access" } } as CommandBodyInput).result as { agentId: string; approvalRequestId: string | null };
    expect(mine.approvalRequestId ?? null).toBeNull();
    expect(s.get("agents", mine.agentId).spawnApprovalRequestId).toBeNull();
    const tok = clientToken(s);
    const r = s.try("client", { type: "agent.create", payload: { workspaceId: remoteWs, title: "改", brief: "改", preset: "full_access" } } as CommandBodyInput, ids.clientApiCommand(tok, "c1"));
    const res = (r.ok ? r.result : null) as { agentId: string; approvalRequestId: string };
    const req = s.get("requests", res.approvalRequestId);
    expect(req.title).toContain("外部程序「脚本」新建");
    expect(req.body.startsWith(`【风险】${WHERE}`)).toBe(true);
    expect(req.data).toMatchObject({ noSandboxRisk: expect.stringContaining("汇报令牌") });
    expect(s.try("client", { type: "agent.create", payload: { workspaceId: remoteWs, title: "看", brief: "看", preset: "read_only" } } as CommandBodyInput, ids.clientApiCommand(tok, "c2"))).toMatchObject({ ok: false, code: "invalid_state" });
  });
});

describe("检查、初始化没跑的文字按机器写（m7-spec 6.6）", () => {
  it("本机的逐字不变；服务器的写那台机器；两种都认得出是没有沙箱", () => {
    expect(NO_SANDBOX_TAIL).toBe("跳过：没有沙箱（本机没有装 Codex），没有在沙箱外跑");
    const remote = noSandboxTail(remoteNoSandboxWhere("gpu1"));
    expect(remote).toBe("跳过：没有沙箱（服务器 gpu1 上 Codex 的沙箱用不了），没有在沙箱外跑");
    expect(isNoSandboxTail(NO_SANDBOX_TAIL)).toBe(true);
    expect(isNoSandboxTail(remote)).toBe(true);
    expect(isNoSandboxTail("跳过：没有沙箱（随便写的），没有在沙箱外跑")).toBe(false);
    const results = noSandboxResults([], "项目检查", remoteNoSandboxWhere("gpu1"));
    expect(skippedNoSandbox({ status: "cancelled", results })).toBe(true);
    expect(skippedNoSandbox({ status: "failed", results })).toBe(false);
  });

  it("服务器上的检查因为没有沙箱没跑：每条写那台服务器；交给 Dot 的检查结果也写那台服务器", () => {
    const { s, dotId, m, remotePrj, remoteWs } = world();
    const cfg = s.run("user", { type: "command_config.propose", payload: { projectId: remotePrj, kind: "check", name: "test", commandLine: "make test" } }).result as { requestId: string };
    s.run("user", { type: "request.respond", payload: { requestId: cfg.requestId, by: "user", optionId: "approve" } });
    const { agentId } = spawn(s, dotId, remoteWs);
    boot(s, agentId);
    const a = s.get("agents", agentId);
    s.run("process", {
      type: "process.started",
      payload: { processId: "prc_w1", ownerKind: "agent", ownerId: agentId, agentId, generation: a.generation, pid: 101, startedAtOs: s.now, commandLine: "codex", container: remoteProcessContainer(m, BOOT, "scope-1"), machineId: m },
    } as CommandBodyInput);
    report(s, agentId);
    endTurn(s, agentId);
    const cr = s.one("check_run.execute", (e) => (e.body.payload as { agentId?: string }).agentId === agentId);
    s.succeed(cr, { status: "failed", results: [{ commandConfigId: null, name: "test", commandLine: "make test", status: "skipped", exitCode: null, durationMs: 0, outputTail: "x", outputFile: null }], artifacts: [], tree: null, noSandbox: true });
    const run = s.get("checkRuns", (cr.body.payload as { checkRunId: string }).checkRunId);
    expect(run).toMatchObject({ status: "cancelled", results: [{ name: "test", status: "skipped", outputTail: "跳过：没有沙箱（服务器 gpu1 上 Codex 的沙箱用不了），没有在沙箱外跑" }] });
    const text = deliveries(s, dotId, "check_result").at(-1)!.text;
    expect(text).toContain("项目检查：跳过：没有沙箱。服务器 gpu1 上 Codex 的沙箱用不了，检查命令没有跑（test）");
  });

  it("服务器上的工作区初始化没跑：任务简报、派活结果写那台服务器", () => {
    const { s, dotId, remotePrj } = world();
    const cfg = s.run("user", { type: "command_config.propose", payload: { projectId: remotePrj, kind: "init", name: "install", commandLine: "npm ci" } }).result as { requestId: string };
    s.run("user", { type: "request.respond", payload: { requestId: cfg.requestId, by: "user", optionId: "approve" } });
    const { workspaceId } = s.run("dot", { type: "workspace.request", payload: { dotId, projectId: remotePrj, kind: "worktree" } }).result as { workspaceId: string };
    const first = spawn(s, dotId, workspaceId);
    s.succeed(s.one("workspace.create_worktree"), { path: "/home/u/.opendots-remote/clients/x/worktrees/1", branch: "opendots/x", headCommit: "b" });
    s.succeed(s.one("workspace.init"), { status: "failed", results: [], message: null, noSandbox: true });
    const ws = s.get("workspaces", workspaceId);
    expect(ws.status).toBe("ready");
    expect(s.get("checkRuns", ws.initCheckRunId!)).toMatchObject({ status: "cancelled", results: [{ name: "初始化", status: "skipped", outputTail: "跳过：没有沙箱（服务器 gpu1 上 Codex 的沙箱用不了），没有在沙箱外跑" }] });
    const d = new Draft(s.state, { now: s.now, newId: (k) => s.newId(k) });
    const want = "服务器 gpu1 上 Codex 的沙箱用不了，这个工作区没有跑初始化命令，需要的依赖自己装。";
    expect(initSkippedText(d, workspaceId)).toBe(want);
    const start = s.one("agent.start", (e) => (e.body.payload as { agentId?: string }).agentId === first.agentId).body.payload as { text: string };
    expect(start.text).toBe(`把 README 改好\n\n【平台说明】${want}`);
    const second = spawn(s, dotId, workspaceId, { preset: "read_only", dedupeKey: "second" });
    expect(second).toMatchObject({ workspaceNote: want });
  });
});
