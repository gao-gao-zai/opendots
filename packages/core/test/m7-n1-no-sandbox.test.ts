// SPDX-License-Identifier: GPL-3.0-or-later
// 里程碑 7 N1 块（m7-spec 8.3、11.2 第 2 条、4.11 末，D-349，第 20 节第 18 题）：没有沙箱的服务器。
// W1 已经在派活时拒绝非完全访问、给完全访问写明风险的批准卡；这里补：沙箱没探测完不派 Codex；排着队时探测成"用不了"的
// 不是完全访问转为 failed、完全访问要重新批写明风险的卡；Dot、外部程序都绕不过这张卡；电脑任务的降档和拦截；
// 主机写入租约只给 Codex 的工作区任务改成共享，电脑任务、Claude 照旧独占。
import { describe, expect, it } from "vitest";
import { GIT_OK_FACTS } from "./m7-git-facts.ts";
import {
  CODEX_CAPABILITIES,
  ids,
  remoteRuntimeId,
  TOOLSET_VERSION,
  type AgentRuntime,
  type CommandBodyInput,
  type Machine,
  type MachineFacts,
} from "@opendots/contracts";
import { builtinRuntime } from "../src/handlers/runtime-records.ts";
import { hostWriteBlockers } from "../src/host-write.ts";
import type { CoreSim } from "../src/testing.ts";
import { deliveries, setup, spawn } from "./regress/helpers.ts";

const KEY_A = `SHA256:${"A".repeat(43)}`;
const ID_A = { machineIdHash: "a".repeat(64), uid: 1000 };
const REASON = "bwrap: setting up uid map: Permission denied";
const WHERE = `服务器 gpu1 上 Codex 的沙箱用不了（${REASON}）`;

type Sandbox = MachineFacts["sandbox"];
const OK: Sandbox = { state: "ok" };
const NONE: Sandbox = { state: "unavailable", reason: REASON };

function patchMachine(s: CoreSim, machineId: string, over: Partial<Machine>) {
  s.state.applyEvent({ type: "machine.updated", payload: { ...s.get("machines", machineId), ...over } });
}

/** 改这台机器的沙箱探测结果，再跑一条无关的命令，让排队判断（decide.ts 里的 holdNoSandboxSpawns、schedule）跑一遍。 */
function probed(s: CoreSim, machineId: string, sandbox: Sandbox) {
  patchMachine(s, machineId, { facts: { ...s.get("machines", machineId).facts, sandbox } as MachineFacts });
  s.run("user", { type: "settings.update", payload: { patch: { maxConcurrentAgents: 10 } } });
}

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

function world(sandbox: Sandbox = null) {
  const env = setup({ maxAgents: 10 });
  const { s, dotId, projectId } = env;
  s.run("runtime", { type: "runtime.ensure_builtin", payload: {} });
  const r = s.run("user", { type: "machine.create", payload: { name: "gpu1", sshAlias: "gpu1", singleUserAck: true } } as CommandBodyInput);
  for (const e of s.pending("machine.probe")) s.succeed(e);
  const m = (r.result as { machineId: string }).machineId;
  patchMachine(s, m, { hostKeys: [KEY_A], facts: { ...GIT_OK_FACTS, sandbox } as unknown as MachineFacts });
  s.run("runtime", { type: "machine.link", payload: { machineId: m, state: "ready", observedIdentity: ID_A } } as CommandBodyInput);
  for (const e of s.pending("machine.connect")) s.succeed(e);
  remoteRuntime(s, "codex", m, "Codex@gpu1");
  const prj = s.run("user", { type: "project.create", payload: { name: "远端", rootPath: "/home/u/repo", isGitRepo: true, machineId: m } }).result as { projectId: string; workspaceId: string };
  s.run("user", { type: "dot.update", payload: { dotId, projectIds: [projectId, prj.projectId], permissionCeiling: "full_access", allowHostAgents: true, hostMachineIds: [m] } });
  // 在服务器上派电脑任务要第 8 版工具集（m7-spec 11.1）
  Object.assign(s.state.get("dotSessions", s.get("dots", dotId).currentSessionId!)!, { toolsetVersion: TOOLSET_VERSION });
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
const approve = (s: CoreSim, requestId: string) => s.run("user", { type: "request.respond", payload: { requestId, by: "user", optionId: "approve" } });
const riskOf = (s: CoreSim, requestId: string) => (s.get("requests", requestId).data as { noSandboxRisk?: string } | null)?.noSandboxRisk ?? null;

describe("沙箱还没探测完：服务器上的 Codex 不派（m7-spec 8.3）", () => {
  it("派了照样收下，排 machine_unavailable、不启动；探测过能用的启动", () => {
    const { s, dotId, m, remoteWs } = world(null);
    const a = spawn(s, dotId, remoteWs, { preset: "read_only" });
    expect(s.get("agents", a.agentId)).toMatchObject({ status: "queued", queuedReason: "machine_unavailable" });
    expect(startedOf(s, a.agentId)).toBe(false);
    probed(s, m, OK);
    expect(startedOf(s, a.agentId)).toBe(true);
  });

  it("本机的 Agent 不受影响", () => {
    const { s, dotId, rootWs } = world(null);
    const a = spawn(s, dotId, rootWs, { preset: "read_only" });
    expect(startedOf(s, a.agentId)).toBe(true);
  });
});

describe("排着队时探测成\"用不了\"（m7-spec 8.3，D-349）", () => {
  it("不是完全访问、还没开始的：转为 failed，写明哪台服务器、为什么，告诉 Dot", () => {
    const { s, dotId, m, remoteWs } = world(null);
    const a = spawn(s, dotId, remoteWs, { preset: "workspace_write" });
    probed(s, m, NONE);
    const after = s.get("agents", a.agentId);
    expect(after.status).toBe("failed");
    expect(after.failReason).toContain(WHERE);
    expect(after.failReason).toContain('只能用"完全访问"');
    expect(startedOf(s, a.agentId)).toBe(false);
    const msg = deliveries(s, dotId, "agent_error").at(-1) as { text: string } | undefined;
    expect(msg?.text).toContain(`（${a.agentId}）没有启动：${WHERE}`);
    // 再跑一遍排队判断，不再重复处理
    const before = deliveries(s, dotId, "agent_error").length;
    probed(s, m, NONE);
    expect(deliveries(s, dotId, "agent_error")).toHaveLength(before);
  });

  it("完全访问、等着批的卡片没写这条风险：撤掉，重建一张写明风险的；旧卡片批不了；批了新卡片才启动", () => {
    const { s, dotId, m, remoteWs } = world(null);
    const a = spawn(s, dotId, remoteWs, { preset: "full_access" });
    const oldId = a.approvalRequestId!;
    expect(riskOf(s, oldId)).toBeNull();
    probed(s, m, NONE);
    expect(s.get("requests", oldId).status).toBe("cancelled");
    const agent = s.get("agents", a.agentId);
    expect(agent).toMatchObject({ status: "queued", queuedReason: "spawn_approval" });
    const fresh = s.get("requests", agent.spawnApprovalRequestId!);
    expect(fresh.id).not.toBe(oldId);
    expect(fresh.kind).toBe("spawn_approval");
    expect(fresh.title).toBe(s.get("requests", oldId).title);
    expect(fresh.body.startsWith(`【风险】${WHERE}。这个 Agent 会用完全访问在服务器上跑`)).toBe(true);
    expect(fresh.body).toContain("它也能改到这台服务器上别的工作区");
    expect(fresh.body.endsWith("把 README 改好")).toBe(true);
    expect(fresh.data).toMatchObject({ machineId: m, preset: "full_access", noSandboxRisk: expect.stringContaining("汇报令牌") });
    expect(s.try("user", { type: "request.respond", payload: { requestId: oldId, by: "user", optionId: "approve" } })).toMatchObject({ ok: false, code: "invalid_state" });
    // 再跑一遍排队判断：已经有写明风险的卡片在等，不再重建
    probed(s, m, NONE);
    expect(s.get("agents", a.agentId).spawnApprovalRequestId).toBe(fresh.id);
    expect(startedOf(s, a.agentId)).toBe(false);
    approve(s, fresh.id);
    expect(startedOf(s, a.agentId)).toBe(true);
  });

  it("完全访问、沙箱能用时已经批过（没写这条风险），还排着队：要重新批写明风险的卡片", () => {
    const { s, dotId, m, remoteWs } = world(OK);
    s.run("runtime", { type: "machine.link", payload: { machineId: m, state: "offline", reason: "断了", lostProcessIds: [] } } as CommandBodyInput);
    const a = spawn(s, dotId, remoteWs, { preset: "full_access" });
    approve(s, a.approvalRequestId!);
    expect(s.get("agents", a.agentId)).toMatchObject({ status: "queued", queuedReason: "machine_unavailable", spawnApprovalRequestId: null });
    patchMachine(s, m, { facts: { ...s.get("machines", m).facts, sandbox: NONE } as MachineFacts });
    s.run("runtime", { type: "machine.link", payload: { machineId: m, state: "ready", observedIdentity: ID_A } } as CommandBodyInput);
    const agent = s.get("agents", a.agentId);
    expect(agent).toMatchObject({ status: "queued", queuedReason: "spawn_approval" });
    expect(riskOf(s, agent.spawnApprovalRequestId!)).toContain(WHERE);
    expect(startedOf(s, a.agentId)).toBe(false);
    approve(s, agent.spawnApprovalRequestId!);
    expect(startedOf(s, a.agentId)).toBe(true);
  });

  it("沙箱又能用了：照旧，不再要写明风险的卡片", () => {
    const { s, dotId, m, remoteWs } = world(NONE);
    const a = spawn(s, dotId, remoteWs, { preset: "full_access" });
    expect(riskOf(s, a.approvalRequestId!)).toContain(WHERE);
    probed(s, m, OK);
    expect(s.get("agents", a.agentId).spawnApprovalRequestId).toBe(a.approvalRequestId);
    approve(s, a.approvalRequestId!);
    expect(startedOf(s, a.agentId)).toBe(true);
  });

  it("你在网页上直接建的、建的时候还没探测完：不是完全访问的照样转为 failed；完全访问的要批写明风险的卡片（表单上写不出这条风险，N1 复核第 3 条）", () => {
    const { s, m, remoteWs } = world(null);
    const ww = s.run("user", { type: "agent.create", payload: { workspaceId: remoteWs, title: "改", brief: "改", preset: "workspace_write" } } as CommandBodyInput).result as { agentId: string };
    const full = s.run("user", { type: "agent.create", payload: { workspaceId: remoteWs, title: "改", brief: "改", preset: "full_access" } } as CommandBodyInput).result as { agentId: string };
    expect(s.get("agents", full.agentId).noSandboxRiskAccepted).toBeUndefined();
    expect(startedOf(s, full.agentId)).toBe(false);
    probed(s, m, NONE);
    expect(s.get("agents", ww.agentId)).toMatchObject({ status: "failed", failReason: expect.stringContaining(WHERE) });
    const agent = s.get("agents", full.agentId);
    expect(agent).toMatchObject({ status: "queued", queuedReason: "spawn_approval" });
    const card = s.get("requests", agent.spawnApprovalRequestId!);
    expect(card.dotId).toBeNull();
    expect(riskOf(s, card.id)).toContain(WHERE);
    expect(startedOf(s, full.agentId)).toBe(false);
    approve(s, card.id);
    expect(startedOf(s, full.agentId)).toBe(true);
  });

  it("你在网页上直接建的、建的时候沙箱已经探测成\"用不了\"：提交就是批准，照常启动；交给 Dot 以后也不另要批", () => {
    const { s, dotId, remoteWs } = world(NONE);
    const full = s.run("user", { type: "agent.create", payload: { workspaceId: remoteWs, title: "改", brief: "改", preset: "full_access" } } as CommandBodyInput).result as { agentId: string };
    expect(s.get("agents", full.agentId)).toMatchObject({ noSandboxRiskAccepted: true, spawnApprovalRequestId: null });
    expect(startedOf(s, full.agentId)).toBe(true);
    // 交给 Dot、停下、再发消息（简报发过了也好，没发也好，都不再要这张卡）
    const other = s.run("user", { type: "agent.create", payload: { workspaceId: remoteWs, title: "改2", brief: "改2", preset: "full_access" } } as CommandBodyInput).result as { agentId: string };
    s.run("user", { type: "agent.stop", payload: { agentId: other.agentId, by: "user" } } as CommandBodyInput);
    s.run("user", { type: "agent.handover", payload: { agentId: other.agentId, dotId } } as CommandBodyInput);
    s.run("dot", { type: "agent.message.send", payload: { agentId: other.agentId, text: "接着干", from: "dot" } });
    expect(s.get("agents", other.agentId).spawnApprovalRequestId).toBeNull();
  });

  it("外部程序建的完全访问：照样要重新批写明风险的卡片", () => {
    const { s, m, remoteWs } = world(null);
    const tok = clientToken(s);
    const r = s.run("client", { type: "agent.create", payload: { workspaceId: remoteWs, title: "改", brief: "改", preset: "full_access" } } as CommandBodyInput, ids.clientApiCommand(tok, "n1"));
    const res = r.result as { agentId: string; approvalRequestId: string };
    probed(s, m, NONE);
    const agent = s.get("agents", res.agentId);
    expect(agent.spawnApprovalRequestId).not.toBe(res.approvalRequestId);
    const fresh = s.get("requests", agent.spawnApprovalRequestId!);
    expect(fresh.title).toContain("外部程序「脚本」新建");
    expect(fresh.data).toMatchObject({ viaClient: "脚本", noSandboxRisk: expect.stringContaining(WHERE) });
  });
});

describe("Dot、令牌都绕不过这次批准（m7-spec 8.3）", () => {
  it("Dot 回复不了、外部程序回复不了；Dot 用去重键再派一次拿到的还是排着的那个", () => {
    const { s, dotId, remoteWs } = world(NONE);
    const a = spawn(s, dotId, remoteWs, { preset: "full_access", dedupeKey: "k" });
    const req = a.approvalRequestId!;
    expect(s.try("dot", { type: "request.respond", payload: { requestId: req, by: "dot", optionId: "approve" } })).toMatchObject({ ok: false, code: "forbidden" });
    const tok = clientToken(s);
    expect(s.try("client", { type: "request.respond", payload: { requestId: req, by: "user", optionId: "approve" } }, ids.clientApiCommand(tok, "r1"))).toMatchObject({ ok: false, code: "forbidden" });
    const again = s.run("dot", { type: "agent.spawn", payload: { dotId, workspaceId: remoteWs, title: "写代码", brief: "把 README 改好", preset: "full_access", dedupeKey: "k" } }).result as { agentId: string; deduplicated?: boolean };
    expect(again).toMatchObject({ agentId: a.agentId, deduplicated: true });
    expect(s.get("requests", req).status).toBe("pending");
    expect(startedOf(s, a.agentId)).toBe(false);
  });
});

describe("拒绝、停止以后再发消息也绕不过写明风险的卡片（N1 复核第 1 条）", () => {
  /** 沙箱能用时派完全访问、批了普通卡；机器断着排队；探测成"用不了"、连上后建了写明风险的卡片。 */
  function riskCardPending() {
    const w = world(OK);
    const { s, dotId, m, remoteWs } = w;
    s.run("runtime", { type: "machine.link", payload: { machineId: m, state: "offline", reason: "断了", lostProcessIds: [] } } as CommandBodyInput);
    const a = spawn(s, dotId, remoteWs, { preset: "full_access" });
    approve(s, a.approvalRequestId!);
    patchMachine(s, m, { facts: { ...s.get("machines", m).facts, sandbox: NONE } as MachineFacts });
    s.run("runtime", { type: "machine.link", payload: { machineId: m, state: "ready", observedIdentity: ID_A } } as CommandBodyInput);
    const risk = s.get("agents", a.agentId).spawnApprovalRequestId!;
    expect(riskOf(s, risk)).toContain(WHERE);
    return { ...w, agentId: a.agentId, risk };
  }

  function expectHeldForRiskCard(s: CoreSim, agentId: string, old: string) {
    const agent = s.get("agents", agentId);
    expect(agent).toMatchObject({ status: "queued", queuedReason: "spawn_approval", pendingIntent: "start" });
    expect(agent.spawnApprovalRequestId).not.toBe(old);
    expect(riskOf(s, agent.spawnApprovalRequestId!)).toContain(WHERE);
    expect(startedOf(s, agentId)).toBe(false);
    approve(s, agent.spawnApprovalRequestId!);
    expect(startedOf(s, agentId)).toBe(true);
  }

  it("你拒绝了写明风险的卡片，Dot 再发消息：不启动，重建写明风险的卡片排队", () => {
    const { s, agentId, risk } = riskCardPending();
    s.run("user", { type: "request.respond", payload: { requestId: risk, by: "user", optionId: "reject" } });
    expect(s.get("agents", agentId).status).toBe("stopped");
    s.run("dot", { type: "agent.message.send", payload: { agentId, text: "接着干", from: "dot" } });
    expectHeldForRiskCard(s, agentId, risk);
  });

  it("卡片还在等时 Dot 停了它，再发消息：不启动，重建写明风险的卡片排队", () => {
    const { s, agentId, risk } = riskCardPending();
    s.run("dot", { type: "agent.stop", payload: { agentId, by: "dot" } });
    expect(s.get("agents", agentId).status).toBe("stopped");
    s.run("dot", { type: "agent.message.send", payload: { agentId, text: "接着干", from: "dot" } });
    expectHeldForRiskCard(s, agentId, risk);
  });

  it("外部程序对停下的 Agent 发消息：一样要批写明风险的卡片", () => {
    const { s, agentId, risk } = riskCardPending();
    s.run("user", { type: "request.respond", payload: { requestId: risk, by: "user", optionId: "reject" } });
    const tok = clientToken(s);
    s.run("client", { type: "agent.message.send", payload: { agentId, text: "接着干", from: "user" } } as CommandBodyInput, ids.clientApiCommand(tok, "m1"));
    expectHeldForRiskCard(s, agentId, risk);
  });

  it("不是完全访问、停下了还没开始的，探测成\"用不了\"后再发消息：转为 failed，不启动，只告诉 Dot 一次", () => {
    const { s, dotId, m, remoteWs } = world(OK);
    s.run("runtime", { type: "machine.link", payload: { machineId: m, state: "offline", reason: "断了", lostProcessIds: [] } } as CommandBodyInput);
    const a = spawn(s, dotId, remoteWs, { preset: "workspace_write" });
    s.run("dot", { type: "agent.stop", payload: { agentId: a.agentId, by: "dot" } });
    expect(s.get("agents", a.agentId).status).toBe("stopped");
    patchMachine(s, m, { facts: { ...s.get("machines", m).facts, sandbox: NONE } as MachineFacts });
    s.run("runtime", { type: "machine.link", payload: { machineId: m, state: "ready", observedIdentity: ID_A } } as CommandBodyInput);
    s.run("dot", { type: "agent.message.send", payload: { agentId: a.agentId, text: "接着干", from: "dot" } });
    expect(s.get("agents", a.agentId)).toMatchObject({ status: "failed", failReason: expect.stringContaining(WHERE) });
    expect(startedOf(s, a.agentId)).toBe(false);
    const before = deliveries(s, dotId, "agent_error").length;
    probed(s, m, NONE);
    s.run("dot", { type: "agent.message.send", payload: { agentId: a.agentId, text: "再试", from: "dot" } });
    expect(s.get("agents", a.agentId).status).toBe("failed");
    expect(startedOf(s, a.agentId)).toBe(false);
    expect(deliveries(s, dotId, "agent_error")).toHaveLength(before);
  });
});

describe("重新连上、身份变了、开始以后探测结果变了（N1 复核第二轮）", () => {
  const ID_B = { machineIdHash: "b".repeat(64), uid: 1000 };
  const agentEffects = (s: CoreSim, agentId: string) => s.pending(undefined, (e) => (e.body.payload as { agentId?: string }).agentId === agentId && e.body.type.startsWith("agent."));
  const offline = (s: CoreSim, m: string) => s.run("runtime", { type: "machine.link", payload: { machineId: m, state: "offline", reason: "断了", lostProcessIds: [] } } as CommandBodyInput);
  const ready = (s: CoreSim, m: string, identity = ID_A) => s.run("runtime", { type: "machine.link", payload: { machineId: m, state: "ready", observedIdentity: identity } } as CommandBodyInput);

  it("重新连上时连接管理把沙箱清成\"还没探测完\"：批过普通卡、排着队的完全访问不启动，探测成\"用不了\"后要批写明风险的卡", () => {
    const { s, dotId, m, remoteWs } = world(OK);
    offline(s, m);
    const a = spawn(s, dotId, remoteWs, { preset: "full_access" });
    approve(s, a.approvalRequestId!);
    // 连接管理连上：先提交清掉沙箱的事实，再报 ready（connection.ts）
    patchMachine(s, m, { facts: { ...s.get("machines", m).facts, sandbox: null } as MachineFacts });
    ready(s, m);
    expect(s.get("agents", a.agentId)).toMatchObject({ status: "queued", queuedReason: "machine_unavailable" });
    expect(startedOf(s, a.agentId)).toBe(false);
    probed(s, m, NONE);
    const agent = s.get("agents", a.agentId);
    expect(agent).toMatchObject({ status: "queued", queuedReason: "spawn_approval" });
    expect(riskOf(s, agent.spawnApprovalRequestId!)).toContain(WHERE);
    expect(startedOf(s, a.agentId)).toBe(false);
  });

  it("身份变了、你确认：上一台的沙箱结果清掉，探测完之前不派 Codex；探测成\"用不了\"后要批写明风险的卡", () => {
    const { s, dotId, m, remoteWs } = world(OK);
    offline(s, m);
    const a = spawn(s, dotId, remoteWs, { preset: "full_access" });
    approve(s, a.approvalRequestId!);
    expect(ready(s, m, ID_B).result).toMatchObject({ state: "identity_changed" });
    s.run("user", { type: "machine.confirm_identity", payload: { machineId: m, identity: ID_B } });
    expect(s.get("machines", m).facts?.sandbox).toBeNull();
    ready(s, m, ID_B);
    expect(s.get("machines", m).link.state).toBe("ready");
    expect(s.get("agents", a.agentId)).toMatchObject({ status: "queued", queuedReason: "machine_unavailable" });
    expect(startedOf(s, a.agentId)).toBe(false);
    probed(s, m, NONE);
    expect(riskOf(s, s.get("agents", a.agentId).spawnApprovalRequestId!)).toContain(WHERE);
    expect(startedOf(s, a.agentId)).toBe(false);
  });

  it("派活时不用批（比如任务单的单模型授权已经覆盖）的完全访问，排着队时探测成\"用不了\"：建一张写明风险的卡", () => {
    const { s, dotId, m, remoteWs } = world(OK);
    offline(s, m);
    const tmpl = s.get("agents", spawn(s, dotId, remoteWs, { preset: "full_access" }).agentId);
    // 模拟派活时批准已被覆盖：名下没有任何派活卡片
    const a = { agentId: "agt_n1_covered" };
    s.state.applyEvent({ type: "agent.updated", payload: { ...tmpl, id: a.agentId, spawnApprovalRequestId: null, status: "queued", queuedReason: "machine_unavailable", queuedAt: s.now } });
    patchMachine(s, m, { facts: { ...s.get("machines", m).facts, sandbox: NONE } as MachineFacts });
    ready(s, m);
    const agent = s.get("agents", a.agentId);
    expect(agent).toMatchObject({ status: "queued", queuedReason: "spawn_approval" });
    const card = s.get("requests", agent.spawnApprovalRequestId!);
    expect(card.body.startsWith(`【风险】${WHERE}`)).toBe(true);
    expect(card.data).toMatchObject({ preset: "full_access", machineId: m, workspaceId: remoteWs, noSandboxRisk: expect.stringContaining(WHERE) });
    expect(startedOf(s, a.agentId)).toBe(false);
    approve(s, card.id);
    expect(startedOf(s, a.agentId)).toBe(true);
  });

  it("已经开始干活、会话没加载着、不是完全访问的，探测成\"用不了\"后再发消息：转为 failed、写明原因，只告诉 Dot 一次，不再去开会话", () => {
    const { s, dotId, m, remoteWs } = world(OK);
    const a = spawn(s, dotId, remoteWs, { preset: "workspace_write" });
    s.state.applyEvent({ type: "agent.updated", payload: { ...s.get("agents", a.agentId), status: "idle", briefSent: true, sessionLoaded: false, queuedReason: null } });
    probed(s, m, NONE);
    const before = agentEffects(s, a.agentId).length;
    s.run("dot", { type: "agent.message.send", payload: { agentId: a.agentId, text: "接着干", from: "dot" } });
    const after = s.get("agents", a.agentId);
    expect(after.status).toBe("failed");
    expect(after.failReason).toContain(WHERE);
    expect(after.failReason).toContain("不能接着干活");
    expect(agentEffects(s, a.agentId)).toHaveLength(before);
    const msgs = deliveries(s, dotId, "agent_error");
    expect((msgs.at(-1) as { text: string }).text).toContain(`（${a.agentId}）不能接着干活：${WHERE}`);
    s.run("dot", { type: "agent.message.send", payload: { agentId: a.agentId, text: "再试", from: "dot" } });
    expect(s.get("agents", a.agentId).status).toBe("failed");
    expect(agentEffects(s, a.agentId)).toHaveLength(before);
    expect(deliveries(s, dotId, "agent_error")).toHaveLength(msgs.length);
  });

  it("会话还加载着的（沙箱能用时开的）：探测成\"用不了\"后照旧用那个会话，不转 failed", () => {
    const { s, dotId, m, remoteWs } = world(OK);
    const a = spawn(s, dotId, remoteWs, { preset: "workspace_write" });
    s.state.applyEvent({ type: "agent.updated", payload: { ...s.get("agents", a.agentId), status: "idle", briefSent: true, sessionLoaded: true, queuedReason: null } });
    probed(s, m, NONE);
    s.run("dot", { type: "agent.message.send", payload: { agentId: a.agentId, text: "接着干", from: "dot" } });
    expect(s.get("agents", a.agentId).status).not.toBe("failed");
  });
});

describe("服务器上的电脑任务（m7-spec 11.2 第 2 条，O1 的遗留）", () => {
  const host = (s: CoreSim, dotId: string, m: string, preset: string) =>
    s.try("dot", { type: "agent.spawn", payload: { dotId, target: { kind: "host", machineId: m }, title: "查盘", brief: "看看磁盘还剩多少", preset } } as CommandBodyInput);

  it("没有沙箱：只读、仅工作目录可写都拒绝；完全访问要批写明风险、写明在哪台服务器上的卡片", () => {
    const { s, dotId, m } = world(NONE);
    for (const preset of ["read_only", "workspace_write"]) {
      const r = host(s, dotId, m, preset);
      expect(r).toMatchObject({ ok: false, code: "invalid_state" });
      expect(r.ok ? "" : r.message).toContain(WHERE);
    }
    const r = host(s, dotId, m, "full_access");
    const res = (r.ok ? r.result : null) as { agentId: string; approvalRequestId: string };
    const req = s.get("requests", res.approvalRequestId);
    expect(req.title).toContain("这个电脑任务会在服务器 gpu1 上以你的账号运行");
    expect(req.body.startsWith(`【风险】${WHERE}`)).toBe(true);
    expect(s.pending("agent.environment.prepare")).toHaveLength(0);
    approve(s, req.id);
    expect(s.pending("agent.environment.prepare").some((e) => (e.body.payload as { agentId: string }).agentId === res.agentId)).toBe(true);
  });

  it("沙箱没探测完时派的只读电脑任务：不准备环境；探测成\"用不了\"就转为 failed", () => {
    const { s, dotId, m } = world(null);
    const r = host(s, dotId, m, "read_only");
    const id = ((r.ok ? r.result : null) as { agentId: string }).agentId;
    expect(s.get("agents", id)).toMatchObject({ status: "queued", queuedReason: "machine_unavailable" });
    expect(s.pending("agent.environment.prepare")).toHaveLength(0);
    probed(s, m, NONE);
    expect(s.get("agents", id)).toMatchObject({ status: "failed", failReason: expect.stringContaining(WHERE) });
  });
});

describe("主机写入租约（m7-spec 4.11 末，第 20 节第 18 题）", () => {
  it("没有沙箱：Codex 的工作区任务完全访问彼此不挡；电脑任务、Claude 照旧独占", () => {
    const { s, dotId, m, remoteWs, rootWs } = world(NONE);
    const tmpl = s.get("agents", spawn(s, dotId, rootWs, { preset: "read_only" }).agentId);
    const running = { ...tmpl, id: "agt_n1_a", preset: "full_access" as const, driver: "codex" as const, runtimeId: remoteRuntimeId("codex", m), machineId: m, workspaceId: remoteWs, status: "running" as const, sessionLoaded: true };
    s.state.applyEvent({ type: "agent.updated", payload: running });
    const queued = { ...running, id: "agt_n1_b", status: "queued" as const, sessionLoaded: false, queuedAt: s.now };
    expect(hostWriteBlockers(s.state, queued)).toEqual([]);
    expect(hostWriteBlockers(s.state, { ...queued, id: "agt_n1_host", executionKind: "host", workspaceId: null })).toContain("agent:agt_n1_a");
    expect(hostWriteBlockers(s.state, { ...queued, id: "agt_n1_claude", driver: "claude", runtimeId: remoteRuntimeId("claude", m) })).toContain("agent:agt_n1_a");
    // 跑着的是 Claude 的完全访问：独占，挡住 Codex 的
    s.state.applyEvent({ type: "agent.updated", payload: { ...running, driver: "claude", runtimeId: remoteRuntimeId("claude", m) } });
    expect(hostWriteBlockers(s.state, queued)).toContain("agent:agt_n1_a");
  });
});
