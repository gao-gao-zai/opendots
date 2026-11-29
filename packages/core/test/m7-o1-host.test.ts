// SPDX-License-Identifier: GPL-3.0-or-later
// 里程碑 7 O1 块（m7-spec 11.1、11.2、14.3，D-353）：服务器上的电脑任务。host 目标带 machineId；Dot 只能用 hostMachineIds 里的机器、
// 会话要是第 8 版工具集；你直接建的不受限制；Agent 记上那台机器、条目换成那台机器的 Codex；审批卡写明在哪台服务器上；
// hostMachineIds 只有你在网页上能改；等批准期间被移出 hostMachineIds 的不启动。
import { describe, expect, it } from "vitest";
import { CODEX_CAPABILITIES, ids, remoteRuntimeId, TOOLSET_VERSION, type AgentRuntime, type CommandBodyInput, type Machine, type MachineFacts } from "@opendots/contracts";
import { builtinRuntime } from "../src/handlers/runtime-records.ts";
import { CoreSim } from "../src/testing.ts";
import { MODEL } from "./regress/helpers.ts";

const KEY_A = `SHA256:${"A".repeat(43)}`;
const ID_A = { machineIdHash: "a".repeat(64), uid: 1000 };

function createMachine(s: CoreSim, name: string): string {
  const r = s.run("user", { type: "machine.create", payload: { name, sshAlias: name, singleUserAck: true } } as CommandBodyInput);
  for (const e of s.pending("machine.probe")) s.succeed(e);
  const m = (r.result as { machineId: string }).machineId;
  // 沙箱探测过、能用（m7-spec 8.3）：没探测完的服务器上不派 Codex
  s.state.applyEvent({ type: "machine.updated", payload: { ...s.get("machines", m), hostKeys: [KEY_A], facts: { ...s.get("machines", m).facts, sandbox: { state: "ok" } } as MachineFacts } });
  s.run("runtime", { type: "machine.link", payload: { machineId: m, state: "ready", observedIdentity: ID_A } } as CommandBodyInput);
  for (const e of s.pending("machine.connect")) s.succeed(e);
  const base = builtinRuntime("rt:codex", s.now)!;
  const id = remoteRuntimeId("codex", m);
  const rt: AgentRuntime = {
    ...base,
    id,
    name: `Codex@${name}`,
    source: "machine",
    enabled: true,
    accountId: `acc:${id.slice(3)}`,
    machineId: m,
    remote: { executable: null, configDir: null, readUserSettings: null },
    modelApi: null,
    launch: null,
    claude: null,
    status: { ...base.status, state: "ready", version: "0.169.0", capabilities: CODEX_CAPABILITIES },
  };
  s.state.applyEvent({ type: "runtime.updated", payload: rt });
  return m;
}

let nonces = 0;
function world(opts: { toolsetVersion?: number } = {}) {
  const s = new CoreSim();
  s.run("runtime", { type: "runtime.ensure_builtin", payload: {} });
  const dotId = (s.run("user", { type: "dot.create", payload: { workflowPolicy: "off", name: "运维", model: MODEL, projectIds: [], permissionCeiling: "full_access" } }).result as { dotId: string }).dotId;
  const rot = s.one("dot.session.rotate");
  s.run("runtime", {
    type: "dot.session.rotated",
    payload: { dotId, oldSessionId: null, newSession: { nonce: `o1n${String(++nonces).padStart(5, "0")}`, systemPrompt: "sys", tools: [], toolsetVersion: opts.toolsetVersion ?? TOOLSET_VERSION } },
  });
  s.succeed(rot);
  s.run("user", { type: "dot.update", payload: { dotId, allowHostAgents: true } });
  const m = createMachine(s, "gpu1");
  const other = createMachine(s, "gpu2");
  return { s, dotId, m, other };
}

function spawnHost(s: CoreSim, dotId: string, machineId: string | undefined, extra: Record<string, unknown> = {}) {
  return s.try("user", {
    type: "agent.spawn",
    payload: { dotId, target: { kind: "host", ...(machineId !== undefined ? { machineId } : {}) }, title: "查盘", brief: "看看磁盘还剩多少", preset: "read_only", ...extra },
  } as CommandBodyInput);
}

describe("Dot 在服务器上派电脑任务（m7-spec 11.1、14.3）", () => {
  it("不在 hostMachineIds 里的机器拒绝；加进去以后能派，Agent 记上机器、条目换成 Codex@gpu1", () => {
    const { s, dotId, m } = world();
    expect(spawnHost(s, dotId, m)).toMatchObject({ ok: false, code: "forbidden", message: expect.stringContaining("gpu1") });
    expect(s.state.find("agents", {})).toHaveLength(0);
    s.run("user", { type: "dot.update", payload: { dotId, hostMachineIds: [m] } });
    const r = spawnHost(s, dotId, m);
    expect(r.ok).toBe(true);
    const agentId = (r as { result: { agentId: string } }).result.agentId;
    const a = s.get("agents", agentId);
    expect(a).toMatchObject({ executionKind: "host", workspaceId: null, machineId: m, runtimeId: remoteRuntimeId("codex", m), hostEnvironment: { generation: 1, state: "preparing" } });
    // 调度按这台机器准备环境（动作的 agentId 推得出机器，m7-spec 4.8）
    expect(s.pending("agent.environment.prepare").map((e) => (e.body.payload as { agentId: string }).agentId)).toEqual([agentId]);
  });

  it("只在允许的那台上：gpu2 不在名单里照样拒绝；不给 machineId 的还是本机", () => {
    const { s, dotId, m, other } = world();
    s.run("user", { type: "dot.update", payload: { dotId, hostMachineIds: [m] } });
    expect(spawnHost(s, dotId, other)).toMatchObject({ ok: false, code: "forbidden" });
    const local = spawnHost(s, dotId, undefined);
    expect(local.ok).toBe(true);
    expect(s.get("agents", (local as { result: { agentId: string } }).result.agentId)).toMatchObject({ machineId: null, runtimeId: "rt:codex" });
  });

  it("机器不在：not_found；空的 machineId：bad_request", () => {
    const { s, dotId } = world();
    expect(spawnHost(s, dotId, "mch_00000000-0000-7000-8000-00000000dead")).toMatchObject({ ok: false, code: "not_found" });
    expect(s.try("user", { type: "agent.spawn", payload: { dotId, target: { kind: "host", machineId: " " }, title: "t", brief: "b", preset: "read_only" } } as CommandBodyInput)).toMatchObject({ ok: false, code: "bad_request" });
  });

  it("第 8 版之前的会话看不到 machineId：拒绝，要新开会话", () => {
    const { s, dotId, m } = world({ toolsetVersion: 7 });
    s.run("user", { type: "dot.update", payload: { dotId, hostMachineIds: [m] } });
    expect(spawnHost(s, dotId, m)).toMatchObject({ ok: false, code: "invalid_state", message: expect.stringContaining("第 8 版") });
  });

  it("机器断了：照样能派，排 machine_unavailable，不准备环境", () => {
    const { s, dotId, m } = world();
    s.run("user", { type: "dot.update", payload: { dotId, hostMachineIds: [m] } });
    s.run("runtime", { type: "machine.link", payload: { machineId: m, state: "offline", reason: "断了", lostProcessIds: [] } } as CommandBodyInput);
    const r = spawnHost(s, dotId, m);
    expect(r.ok).toBe(true);
    const a = s.get("agents", (r as { result: { agentId: string } }).result.agentId);
    expect(a).toMatchObject({ status: "queued", queuedReason: "machine_unavailable" });
    expect(s.pending("agent.environment.prepare")).toEqual([]);
  });

  it("审批卡写明在哪台服务器上以你的账号运行（11.2）；本机的文字不变", () => {
    const { s, dotId, m } = world();
    s.run("user", { type: "dot.update", payload: { dotId, hostMachineIds: [m] } });
    const r = spawnHost(s, dotId, m, { preset: "full_access" });
    const approvalId = (r as { result: { approvalRequestId: string } }).result.approvalRequestId;
    const req = s.get("requests", approvalId);
    expect(req.title).toContain("这个电脑任务会在服务器 gpu1 上以你的账号运行");
    expect(req.data).toMatchObject({ executionKind: "host", machineId: m, machineName: "gpu1" });
    const local = spawnHost(s, dotId, undefined, { preset: "full_access" });
    const localReq = s.get("requests", (local as { result: { approvalRequestId: string } }).result.approvalRequestId);
    expect(localReq.title).not.toContain("服务器");
    expect(localReq.data).not.toHaveProperty("machineId");
  });

  it("等批准期间这台机器被移出 hostMachineIds：批准时不启动，转 failed 并写明原因", () => {
    const { s, dotId, m } = world();
    s.run("user", { type: "dot.update", payload: { dotId, hostMachineIds: [m] } });
    const r = spawnHost(s, dotId, m, { preset: "full_access" });
    const { agentId, approvalRequestId } = (r as { result: { agentId: string; approvalRequestId: string } }).result;
    s.run("user", { type: "dot.update", payload: { dotId, hostMachineIds: [] } });
    s.run("user", { type: "request.respond", payload: { requestId: approvalRequestId, by: "user", optionId: "approve" } });
    expect(s.get("agents", agentId)).toMatchObject({ status: "failed", failReason: expect.stringContaining("不能在服务器 gpu1 上派电脑任务") });
  });

  it("去重键：同一个键换了机器算另一个执行目标", () => {
    const { s, dotId, m, other } = world();
    s.run("user", { type: "dot.update", payload: { dotId, hostMachineIds: [m, other] } });
    expect(spawnHost(s, dotId, m, { dedupeKey: "disk" }).ok).toBe(true);
    expect(spawnHost(s, dotId, other, { dedupeKey: "disk" })).toMatchObject({ ok: false, code: "conflict" });
    expect(spawnHost(s, dotId, m, { dedupeKey: "disk" })).toMatchObject({ ok: true, result: { deduplicated: true } });
  });
});

describe("你直接建、交接（m7-spec 14.3）", () => {
  it("你直接在服务器上建电脑任务：不受 hostMachineIds 限制", () => {
    const { s, m } = world();
    const r = s.run("user", { type: "agent.create", payload: { target: { kind: "host", machineId: m }, title: "查盘", brief: "查盘", preset: "read_only" } } as CommandBodyInput);
    const a = s.get("agents", (r.result as { agentId: string }).agentId);
    expect(a).toMatchObject({ machineId: m, runtimeId: remoteRuntimeId("codex", m), executionKind: "host", dotId: null });
  });

  it("服务器上的电脑任务只能交给允许用那台机器的 Dot", () => {
    const { s, dotId, m } = world();
    const r = s.run("user", { type: "agent.create", payload: { target: { kind: "host", machineId: m }, title: "查盘", brief: "查盘", preset: "read_only" } } as CommandBodyInput);
    const agentId = (r.result as { agentId: string }).agentId;
    expect(s.try("user", { type: "agent.handover", payload: { agentId, dotId } } as CommandBodyInput)).toMatchObject({ ok: false, code: "forbidden", message: expect.stringContaining("gpu1") });
    s.run("user", { type: "dot.update", payload: { dotId, hostMachineIds: [m] } });
    expect(s.try("user", { type: "agent.handover", payload: { agentId, dotId } } as CommandBodyInput).ok).toBe(true);
  });
});

describe("dot.update 的 hostMachineIds（m7-spec 11.1，第 20 节第 16 题）", () => {
  it("去重后存下；机器不在的拒绝；总 Dot 不能选", () => {
    const { s, dotId, m } = world();
    s.run("user", { type: "dot.update", payload: { dotId, hostMachineIds: [m, m] } });
    expect(s.get("dots", dotId).hostMachineIds).toEqual([m]);
    expect(s.try("user", { type: "dot.update", payload: { dotId, hostMachineIds: ["mch_nope"] } })).toMatchObject({ ok: false, code: "not_found" });
    const chief = (s.run("user", { type: "dot.create", payload: { name: "总管", model: MODEL, role: "chief" } }).result as { dotId: string }).dotId;
    expect(s.try("user", { type: "dot.update", payload: { dotId: chief, hostMachineIds: [m] } })).toMatchObject({ ok: false, code: "bad_request" });
  });

  it("外部程序的管理员令牌改不了（只能你在网页上改），原样写回放行", () => {
    const { s, dotId, m } = world();
    const tokenId = (s.run("user", { type: "api_token.create", payload: { name: "脚本", scope: "admin", expiresAt: null } }).result as { tokenId: string }).tokenId;
    expect(s.try("client", { type: "api_token.claim", payload: { tokenId, tokenHash: "1".padStart(64, "0") } }, ids.apiTokenClaim(tokenId)).ok).toBe(true);
    const asClient = (body: CommandBodyInput, n: string) => s.try("client", body, ids.clientApiCommand(tokenId, n));
    expect(asClient({ type: "dot.update", payload: { dotId, hostMachineIds: [m] } }, "c1")).toMatchObject({ ok: false, code: "forbidden" });
    expect(s.get("dots", dotId).hostMachineIds).toEqual([]);
    expect(asClient({ type: "dot.update", payload: { dotId, hostMachineIds: [], charter: "新职责" } }, "c2").ok).toBe(true);
  });

  it("删了机器：从 hostMachineIds 里去掉（K3）", () => {
    const { s, dotId, m } = world();
    s.run("user", { type: "dot.update", payload: { dotId, hostMachineIds: [m] } });
    s.run("user", { type: "machine.delete", payload: { machineId: m } } as CommandBodyInput);
    expect(s.get("dots", dotId).hostMachineIds).toEqual([]);
    expect(s.state.get("machines", m) as Machine | null).toBeFalsy();
  });
});
