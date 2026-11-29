// SPDX-License-Identifier: GPL-3.0-or-later
// 里程碑 7 K3 块（m7-spec 12.2、3.4、8.1、12.5、1.2）：机器的命令、实例编号、只有你能发、项目按机器判重、
// request.ts 按机器找、条目换算、机器名撞条目名、Dot 大脑拒远端条目、工作流拒远端。
import { describe, expect, it } from "vitest";
import { GIT_OK_FACTS } from "./m7-git-facts.ts";
import {
  CODEX_CAPABILITIES,
  RemoteInstanceId,
  remoteRuntimeId,
  type AgentRuntime,
  type CommandBodyInput,
  type Machine,
} from "@opendots/contracts";
import { USER_ONLY_COMMANDS } from "../src/decide.ts";
import { MACHINE_PLATFORM_COMMANDS, MACHINE_USER_COMMANDS } from "../src/handlers/machine.ts";
import { builtinRuntime } from "../src/handlers/runtime-records.ts";
import { workflowAgentProblem } from "../src/handlers/workflow-state.ts";
import { CoreSim } from "../src/testing.ts";
import { MODEL, setup } from "./regress/helpers.ts";
import { fx } from "./workflow-fixtures.ts";

const KEY_A = `SHA256:${"A".repeat(43)}`;
const KEY_B = `SHA256:${"B".repeat(43)}`;

function createMachine(s: CoreSim, name = "gpu1", over: Record<string, unknown> = {}) {
  const r = s.run("user", { type: "machine.create", payload: { name, sshAlias: name, singleUserAck: true, ...over } } as CommandBodyInput);
  return r.result as { machineId: string; instanceId: string };
}

/** 连接管理还没接上（K4、C2）：测试里直接把连接状态写成 ready。 */
function markReady(s: CoreSim, machineId: string, over: Partial<Machine> = {}) {
  const m = s.get("machines", machineId);
  const facts = (m.facts ?? GIT_OK_FACTS) as Machine["facts"];
  s.state.applyEvent({ type: "machine.updated", payload: { ...m, hostKeys: [KEY_A], link: { state: "ready", reason: null, since: s.now }, facts, ...over } });
}

/** 机器连上、探测过后自动建的远端条目（A1 块）：测试里直接写进读模型。 */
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

function remoteProject(s: CoreSim, machineId: string, rootPath = "/home/u/repo") {
  return s.run("user", { type: "project.create", payload: { name: "远端", rootPath, isGitRepo: true, machineId } }).result as { projectId: string; workspaceId: string };
}

describe("machine.create：登记、实例编号、拿指纹（m7-spec 2.1、3.4）", () => {
  it("第一次登记生成实例编号，同一批事件里带 remote.instance_created；以后的不再生成", () => {
    const s = new CoreSim();
    const r = s.run("user", { type: "machine.create", payload: { name: "gpu1", sshAlias: "me@gpu1", singleUserAck: true } } as CommandBodyInput);
    const { machineId, instanceId } = r.result as { machineId: string; instanceId: string };
    expect(r.events.map((e) => e.type)).toEqual(expect.arrayContaining(["machine.updated", "remote.instance_created"]));
    expect(RemoteInstanceId.safeParse(instanceId).success).toBe(true);
    expect(s.state.platformState("remote_instance")).toEqual({ instanceId });
    const m = s.get("machines", machineId);
    expect(m).toMatchObject({ name: "gpu1", sshAlias: "me@gpu1", port: null, enabled: true, hostKeys: [], pendingHostKeys: null, identity: null, link: { state: "unknown" } });
    expect(m.settings).toEqual({ paths: {}, proxy: {}, inheritEnv: [], maxConcurrentHostAgents: 1 });
    const probe = s.one("machine.probe");
    expect(probe.body.payload).toEqual({ machineId, what: "host_key" });
    expect(probe.queueKey).toBe(`machine:${machineId}`);

    const second = s.run("user", { type: "machine.create", payload: { name: "gpu2", sshAlias: "gpu2", singleUserAck: true } } as CommandBodyInput);
    expect(second.events.map((e) => e.type)).not.toContain("remote.instance_created");
    expect((second.result as { instanceId: string }).instanceId).toBe(instanceId);
    expect(s.state.platformState("remote_instance")).toEqual({ instanceId });
  });

  it("名字重复拒绝；机器名会让 Codex@<名字>、Claude@<名字> 撞上已有条目名的拒绝（8.1）", () => {
    const s = new CoreSim();
    createMachine(s, "gpu1");
    expect(s.try("user", { type: "machine.create", payload: { name: "gpu1", sshAlias: "other", singleUserAck: true } } as CommandBodyInput)).toMatchObject({ ok: false, code: "conflict" });
    // 删掉的机器上还有 Agent 用的条目留着（m4-spec 2.3），同名再登记就会撞上。
    remoteRuntime(s, "claude", "mch_00000000-0000-7000-8000-00000000dead", "Claude@gpu2");
    const r = s.try("user", { type: "machine.create", payload: { name: "gpu2", sshAlias: "gpu2", singleUserAck: true } } as CommandBodyInput);
    expect(r).toMatchObject({ ok: false, code: "conflict" });
    expect((r as { message: string }).message).toContain("Claude@gpu2");
    expect(s.state.find("machines", {})).toHaveLength(1);
  });

  it("没勾\"只有我一个人用\"、别名不合格的，合同就拒绝", () => {
    const s = new CoreSim();
    expect(() => s.run("user", { type: "machine.create", payload: { name: "gpu1", sshAlias: "gpu1", singleUserAck: false } } as unknown as CommandBodyInput)).toThrow();
    expect(() => s.run("user", { type: "machine.create", payload: { name: "gpu1", sshAlias: "-oProxyCommand=x", singleUserAck: true } } as CommandBodyInput)).toThrow();
    expect(s.state.find("machines", {})).toHaveLength(0);
  });
});

describe("机器的命令只有你能发，平台内部的只认 actor=runtime（m7-spec 12.2，D-352）", () => {
  it("用户的命令都在 USER_ONLY_COMMANDS 里；平台内部的四条不在", () => {
    for (const t of MACHINE_USER_COMMANDS) expect(USER_ONLY_COMMANDS.has(t), t).toBe(true);
    for (const t of MACHINE_PLATFORM_COMMANDS) expect(USER_ONLY_COMMANDS.has(t), t).toBe(false);
  });

  it("Dot、平台、外部程序发登记都是 forbidden", () => {
    const { s } = setup();
    for (const actor of ["dot", "runtime", "watchdog", "client"] as const) {
      const r = s.try(actor, { type: "machine.create", payload: { name: "gpu1", sshAlias: "gpu1", singleUserAck: true } } as CommandBodyInput, actor === "client" ? "cmd:client:tok_x:1" : undefined);
      expect(r, actor).toMatchObject({ ok: false });
      expect(["forbidden", "invalid_token"]).toContain((r as { code: string }).code);
    }
    expect(s.state.find("machines", {})).toHaveLength(0);
  });

  it("你不能冒充连接管理报指纹、事实", () => {
    const s = new CoreSim();
    const { machineId } = createMachine(s);
    expect(s.try("user", { type: "machine.host_key_result", payload: { machineId, ok: true, fingerprints: [KEY_A] } })).toMatchObject({ ok: false, code: "forbidden" });
    expect(s.try("user", { type: "machine.link", payload: { machineId, state: "ready" } })).toMatchObject({ ok: false, code: "forbidden" });
    expect(s.try("user", { type: "machine.cleaned", payload: { machineId } })).toMatchObject({ ok: false, code: "forbidden" });
    expect(s.get("machines", machineId).pendingHostKeys).toBeNull();
  });
});

describe("指纹、身份、连接（m7-spec 2.2、3.5、4.7）", () => {
  it("拿到的指纹进 pendingHostKeys；确认的和看到的对不上就拒绝；确认后自动连一次", () => {
    const s = new CoreSim();
    const { machineId } = createMachine(s);
    s.succeed(s.one("machine.probe"));
    s.run("runtime", { type: "machine.host_key_result", payload: { machineId, ok: true, fingerprints: [KEY_A, KEY_B] } });
    expect(s.get("machines", machineId).pendingHostKeys).toEqual([KEY_A, KEY_B]);
    // 指纹没确认之前不能连。
    expect(s.try("user", { type: "machine.connect", payload: { machineId } })).toMatchObject({ ok: false, code: "invalid_state" });
    expect(s.try("user", { type: "machine.confirm_host_key", payload: { machineId, fingerprints: [KEY_A] } })).toMatchObject({ ok: false, code: "conflict" });
    s.run("user", { type: "machine.confirm_host_key", payload: { machineId, fingerprints: [KEY_B, KEY_A] } });
    expect(s.get("machines", machineId)).toMatchObject({ hostKeys: [KEY_A, KEY_B], pendingHostKeys: null });
    expect(s.one("machine.connect").body.payload).toEqual({ machineId, action: "connect" });
    // 再拿一次、指纹没变：不用再确认。
    s.run("runtime", { type: "machine.host_key_result", payload: { machineId, ok: true, fingerprints: [KEY_B, KEY_A] } });
    expect(s.get("machines", machineId).pendingHostKeys).toBeNull();
  });

  it("没拿到指纹的写原因；点\"连接\"重新去拿", () => {
    const s = new CoreSim();
    const { machineId } = createMachine(s);
    s.succeed(s.one("machine.probe"));
    s.run("runtime", { type: "machine.host_key_result", payload: { machineId, ok: false, message: "连接超时" } });
    expect(s.get("machines", machineId).link).toMatchObject({ state: "offline", reason: expect.stringContaining("连接超时") });
    const r = s.run("user", { type: "machine.connect", payload: { machineId } });
    expect(r.result).toMatchObject({ fetchingHostKey: true });
    expect(s.one("machine.probe").body.payload).toEqual({ machineId, what: "host_key" });
    expect(s.pending("machine.connect")).toHaveLength(0);
  });

  it("动作本身失败（连接管理还没接上）：原因记在机器上，不在本机做", () => {
    const s = new CoreSim();
    const { machineId } = createMachine(s);
    s.fail(s.one("machine.probe"), "没有接上服务器的连接管理");
    expect(s.get("machines", machineId).link).toMatchObject({ state: "unknown", reason: expect.stringContaining("没有接上服务器的连接管理") });
  });

  it("身份变了：确认的和等确认的对不上拒绝；确认后换成新身份，重新连一次", () => {
    const s = new CoreSim();
    const { machineId } = createMachine(s);
    const old = { machineIdHash: "a".repeat(64), uid: 1000 };
    const fresh = { machineIdHash: "b".repeat(64), uid: 1000 };
    markReady(s, machineId, { identity: old, pendingIdentity: fresh, link: { state: "identity_changed", reason: "身份变了", since: s.now } });
    expect(s.try("user", { type: "machine.connect", payload: { machineId } })).toMatchObject({ ok: false, code: "invalid_state" });
    expect(s.try("user", { type: "machine.confirm_identity", payload: { machineId, identity: { ...fresh, uid: 0 } } })).toMatchObject({ ok: false, code: "conflict" });
    s.run("user", { type: "machine.confirm_identity", payload: { machineId, identity: fresh } });
    expect(s.get("machines", machineId)).toMatchObject({ identity: fresh, pendingIdentity: null, link: { state: "unknown" } });
    expect(s.one("machine.connect").body.payload).toEqual({ machineId, action: "reconnect" });
  });

  it("停用就断开、启用就连；断开、重新检测、装 SDK 排各自的动作", () => {
    const s = new CoreSim();
    const { machineId } = createMachine(s);
    s.succeed(s.one("machine.probe"));
    markReady(s, machineId);
    s.run("user", { type: "machine.update", payload: { machineId, enabled: false } });
    expect(s.one("machine.connect").body.payload).toEqual({ machineId, action: "disconnect" });
    s.succeed(s.one("machine.connect"));
    expect(s.try("user", { type: "machine.connect", payload: { machineId } })).toMatchObject({ ok: false, code: "invalid_state" });
    s.run("user", { type: "machine.update", payload: { machineId, enabled: true, settings: { inheritEnv: ["MY_KEY_NAME"] } } });
    expect(s.one("machine.connect").body.payload).toEqual({ machineId, action: "connect" });
    expect(s.get("machines", machineId).settings).toMatchObject({ inheritEnv: ["MY_KEY_NAME"], maxConcurrentHostAgents: 1 });
    s.succeed(s.one("machine.connect"));
    s.run("user", { type: "machine.disconnect", payload: { machineId } });
    expect(s.one("machine.connect").body.payload).toEqual({ machineId, action: "disconnect" });
    s.succeed(s.one("machine.connect"));
    s.run("user", { type: "machine.refresh", payload: { machineId } });
    s.run("user", { type: "machine.refresh", payload: { machineId } });
    expect(s.pending("machine.probe").map((e) => e.body.payload)).toEqual([{ machineId, what: "facts" }]);
    s.run("user", { type: "machine.install_claude_sdk", payload: { machineId } });
    expect(s.try("user", { type: "machine.install_claude_sdk", payload: { machineId } })).toMatchObject({ ok: false, code: "conflict" });
    expect(s.one("machine.install_sdk").queueKey).toBe(`machine:${machineId}`);
  });

  it("没连上时不能重新检测、装 SDK", () => {
    const s = new CoreSim();
    const { machineId } = createMachine(s);
    expect(s.try("user", { type: "machine.refresh", payload: { machineId } })).toMatchObject({ ok: false, code: "invalid_state" });
    expect(s.try("user", { type: "machine.install_claude_sdk", payload: { machineId } })).toMatchObject({ ok: false, code: "invalid_state" });
  });
});

describe("machine.delete（m7-spec 4.5 末、8.1、4.8）", () => {
  it("有 running 的进程记录、没停下的 Agent 拒绝；能删时一起删没人用的条目、取消动作、断开，实例编号不变", () => {
    const s = new CoreSim();
    const { machineId, instanceId } = createMachine(s);
    remoteRuntime(s, "codex", machineId, "Codex@gpu1");
    remoteRuntime(s, "claude", machineId, "Claude@gpu1");
    s.state.applyEvent({
      type: "process.updated",
      payload: { id: "prc_r1", ownerKind: "check_run", ownerId: "chk_1", agentId: null, kind: "check", pid: 1, container: "remote:x", startedAt: s.now, exitedAt: null, status: "running", terminateReason: null, exitCode: null, updatedAt: s.now, machineId } as never,
    });
    expect(s.try("user", { type: "machine.delete", payload: { machineId } })).toMatchObject({ ok: false, code: "invalid_state" });
    s.state.applyEvent({ type: "process.updated", payload: { ...s.get("processes", "prc_r1"), status: "exited", exitedAt: s.now } as never });
    const r = s.run("user", { type: "machine.delete", payload: { machineId } });
    expect(r.events.map((e) => e.type)).toEqual(expect.arrayContaining(["machine.deleted", "runtime.deleted"]));
    expect(s.state.get("machines", machineId)).toBeNull();
    expect(s.state.get("agentRuntimes", remoteRuntimeId("codex", machineId))).toBeNull();
    // 删机器前排着的拿指纹动作取消；断开排上。
    expect(s.pending("machine.probe")).toHaveLength(0);
    expect(s.one("machine.connect").body.payload).toEqual({ machineId, action: "disconnect" });
    expect(s.state.platformState("remote_instance")).toEqual({ instanceId });
    // 删了的机器报来的结果跳过。
    s.run("runtime", { type: "machine.host_key_result", payload: { machineId, ok: true, fingerprints: [KEY_A] } });
    expect(s.state.get("machines", machineId)).toBeNull();
  });
});

describe("machine.delete：有 Agent 用过的条目停用留着，名字让出来", () => {
  it("留着的条目改名、停用；以后同名的服务器照常登记，它的条目用回原来的名字", () => {
    const s = new CoreSim();
    const { machineId } = createMachine(s);
    const codex = remoteRuntime(s, "codex", machineId, "Codex@gpu1");
    remoteRuntime(s, "claude", machineId, "Claude@gpu1");
    s.state.applyEvent({ type: "agent.updated", payload: { id: "ag_old", runtimeId: codex.id, machineId, status: "archived", sessionLoaded: false, title: "旧", executionKind: "host", workspaceId: null } as never });
    s.run("user", { type: "machine.delete", payload: { machineId } });
    expect(s.state.get("agentRuntimes", remoteRuntimeId("claude", machineId))).toBeNull();
    expect(s.get("agentRuntimes", codex.id)).toMatchObject({ enabled: false, name: "Codex@gpu1（服务器已删除）" });
    const again = createMachine(s).machineId;
    expect(s.get("machines", again).name).toBe("gpu1");
    // 再删一次同名的：留着的条目名字不撞
    remoteRuntime(s, "codex", again, "Codex@gpu1");
    s.state.applyEvent({ type: "agent.updated", payload: { id: "ag_old2", runtimeId: remoteRuntimeId("codex", again), machineId: again, status: "archived", sessionLoaded: false, title: "旧二", executionKind: "host", workspaceId: null } as never });
    s.run("user", { type: "machine.delete", payload: { machineId: again } });
    expect(s.get("agentRuntimes", remoteRuntimeId("codex", again)).name).toBe("Codex@gpu1（服务器已删除 2）");
    expect(s.get("agentRuntimes", codex.id).name).toBe("Codex@gpu1（服务器已删除）");
    expect(createMachine(s).machineId).toBeTruthy();
  });
});

describe("服务器上的项目：按 (machineId, rootPath) 判重（m7-spec 2.4、12.5）", () => {
  it("机器要连着，路径是规范化的 posix 绝对路径，是 git 仓库", () => {
    const s = new CoreSim();
    const { machineId } = createMachine(s);
    const create = (over: Record<string, unknown>) => s.try("user", { type: "project.create", payload: { name: "远端", rootPath: "/home/u/repo", isGitRepo: true, machineId, ...over } });
    expect(create({})).toMatchObject({ ok: false, code: "invalid_state" });
    markReady(s, machineId);
    expect(create({ rootPath: "/home/u/repo/" })).toMatchObject({ ok: false, code: "bad_request" });
    expect(create({ rootPath: "/home/u/../repo" })).toMatchObject({ ok: false, code: "bad_request" });
    expect(create({ isGitRepo: false })).toMatchObject({ ok: false, code: "bad_request" });
    expect(create({ machineId: "mch_00000000-0000-7000-8000-00000000beef" })).toMatchObject({ ok: false, code: "not_found" });
    expect(s.state.find("projects", {})).toHaveLength(0);
  });

  it("绕开 HTTP 直接发的也按事实里的 git 版本挡：低于 2.38、没有 git、没有版本、还没检测过都拒绝（第 20 节第 5 题）", () => {
    const s = new CoreSim();
    const { machineId } = createMachine(s);
    const create = (rootPath = "/home/u/repo") => s.try("user", { type: "project.create", payload: { name: "远端", rootPath, isGitRepo: true, machineId } });
    const git = (g: unknown) => ({ programs: { ...GIT_OK_FACTS.programs, git: g } }) as unknown as Machine["facts"];
    markReady(s, machineId, { facts: null });
    expect(create()).toMatchObject({ ok: false, code: "invalid_state", message: expect.stringContaining("重新检测") });
    markReady(s, machineId, { facts: git(null) });
    expect(create()).toMatchObject({ ok: false, code: "invalid_state", message: expect.stringContaining("没找到 git") });
    markReady(s, machineId, { facts: git({ path: "/usr/bin/git", version: null }) });
    expect(create()).toMatchObject({ ok: false, code: "invalid_state", message: expect.stringMatching(/不知道.*git 的版本.*重新检测/) });
    for (const v of ["2.34.1", "2.37.9", "1.99.0"]) {
      markReady(s, machineId, { facts: git({ path: "/usr/bin/git", version: v }) });
      expect(create(), v).toMatchObject({ ok: false, code: "invalid_state", message: expect.stringContaining(`git 是 ${v}，要 2.38.0 以上`) });
    }
    expect(s.state.find("projects", {})).toHaveLength(0);
    // git 够新的照常登记
    ["2.38.0", "2.43.0-rc1", "3.0.0"].forEach((v, i) => {
      markReady(s, machineId, { facts: git({ path: "/usr/bin/git", version: v }) });
      expect(create(`/home/u/repo${i}`), v).toMatchObject({ ok: true });
    });
    expect(s.state.find("projects", {})).toHaveLength(3);
  });

  it("同一台机器上同一个路径拒绝；本机、别的机器上的同一个路径照常登记；项目和根工作区带 machineId", () => {
    const s = new CoreSim();
    const a = createMachine(s, "gpu1").machineId;
    const b = createMachine(s, "gpu2").machineId;
    markReady(s, a);
    markReady(s, b);
    const local = s.run("user", { type: "project.create", payload: { name: "本机", rootPath: "/home/u/repo", isGitRepo: true } }).result as { projectId: string };
    const onA = remoteProject(s, a);
    const onB = remoteProject(s, b);
    expect(s.try("user", { type: "project.create", payload: { name: "又一个", rootPath: "/home/u/repo", isGitRepo: true, machineId: a } })).toMatchObject({ ok: false, code: "conflict" });
    expect(s.try("user", { type: "project.create", payload: { name: "又一个", rootPath: "/home/u/repo", isGitRepo: true } })).toMatchObject({ ok: false, code: "conflict" });
    expect(s.get("projects", local.projectId).machineId).toBeNull();
    expect(s.get("projects", onA.projectId).machineId).toBe(a);
    expect(s.get("workspaces", onA.workspaceId)).toMatchObject({ machineId: a, path: "/home/u/repo", kind: "project_root" });
    expect(s.get("workspaces", onB.workspaceId).machineId).toBe(b);
  });

  it("批准使用目录：只认同一台机器上同一个路径的工作区（request.ts）", () => {
    const { s, dotId, rootWs } = setup();
    const m = createMachine(s).machineId;
    markReady(s, m);
    // 本机项目的根目录是 /tmp/demo；服务器上也有一个 /tmp/demo 的项目。
    const remote = remoteProject(s, m, "/tmp/demo");
    s.run("user", { type: "dot.update", payload: { dotId, projectIds: [s.get("workspaces", rootWs).projectId, remote.projectId] } });
    const ask = (projectId: string, path: string) => {
      const r = s.run("dot", { type: "workspace.request", payload: { dotId, projectId, kind: "existing_dir", path, reason: "看看" } }).result as { requestId: string };
      s.run("user", { type: "request.respond", payload: { requestId: r.requestId, by: "user", optionId: "approve" } });
      return (s.get("requests", r.requestId).data as { workspaceId: string }).workspaceId;
    };
    expect(ask(remote.projectId, "/tmp/demo")).toBe(remote.workspaceId);
    expect(ask(s.get("workspaces", rootWs).projectId, "/tmp/demo")).toBe(rootWs);
    const fresh = ask(remote.projectId, "/srv/data");
    expect(s.get("workspaces", fresh)).toMatchObject({ machineId: m, kind: "existing_dir" });
    // 服务器上的目录照 posixAbsPath 校验。
    expect(s.try("dot", { type: "workspace.request", payload: { dotId, projectId: remote.projectId, kind: "existing_dir", path: "srv/data", reason: "看看" } })).toMatchObject({ ok: false, code: "bad_request" });
  });
});

describe("条目按机器换算（m7-spec 2.5、8.1，D-347）", () => {
  function world() {
    const s = new CoreSim();
    s.run("runtime", { type: "runtime.ensure_builtin", payload: {} });
    const m = createMachine(s).machineId;
    markReady(s, m);
    const codex = remoteRuntime(s, "codex", m, "Codex@gpu1");
    const claude = remoteRuntime(s, "claude", m, "Claude@gpu1");
    const prj = remoteProject(s, m);
    const local = s.run("user", { type: "project.create", payload: { name: "本机", rootPath: "/tmp/local", isGitRepo: true } }).result as { workspaceId: string };
    return { s, m, codex, claude, ws: prj.workspaceId, localWs: local.workspaceId };
  }
  const create = (s: CoreSim, workspaceId: string, extra: Record<string, unknown> = {}) =>
    s.try("user", { type: "agent.create", payload: { workspaceId, title: "改代码", brief: "改", preset: "workspace_write", ...extra } } as CommandBodyInput);

  it("没指定条目、指定本机内置的 Codex、Claude：换成这台机器的同种条目；Agent 记在这台机器上", () => {
    const { s, m, codex, claude, ws } = world();
    for (const [extra, want] of [[{}, codex.id], [{ runtimeId: "rt:codex" }, codex.id], [{ runtimeId: "rt:claude" }, claude.id], [{ runtimeId: claude.id }, claude.id]] as const) {
      const r = create(s, ws, extra);
      expect(r, JSON.stringify(extra)).toMatchObject({ ok: true });
      const a = s.get("agents", (r as { result: { agentId: string } }).result.agentId);
      expect(a).toMatchObject({ runtimeId: want, machineId: m, accountId: `acc:${want.slice(3)}` });
    }
  });

  it("指定了别的本机条目、别的机器的条目拒绝，列出这台机器能用的；远端条目派到本机拒绝", () => {
    const { s, ws, localWs, codex } = world();
    s.run("user", { type: "runtime.create", payload: { kind: "acp", source: "local", name: "dsh", launch: { command: "/usr/bin/dsh", levels: {} } } } as CommandBodyInput);
    const acpId = s.state.find("agentRuntimes", { name: "dsh" })[0]!.id;
    const r = create(s, ws, { runtimeId: acpId });
    expect(r).toMatchObject({ ok: false, code: "bad_request" });
    expect((r as { message: string }).message).toContain("Codex@gpu1");
    const other = createMachine(s, "gpu2").machineId;
    const otherCodex = remoteRuntime(s, "codex", other, "Codex@gpu2");
    expect(create(s, ws, { runtimeId: otherCodex.id })).toMatchObject({ ok: false, code: "bad_request" });
    expect(create(s, localWs, { runtimeId: codex.id })).toMatchObject({ ok: false, code: "bad_request" });
    const local = create(s, localWs);
    expect(s.get("agents", (local as { result: { agentId: string } }).result.agentId)).toMatchObject({ runtimeId: "rt:codex", machineId: null });
  });

  it("这台机器还没有远端条目（没连上检测过）：拒绝并说明", () => {
    const s = new CoreSim();
    s.run("runtime", { type: "runtime.ensure_builtin", payload: {} });
    const m = createMachine(s).machineId;
    markReady(s, m);
    const { workspaceId } = remoteProject(s, m);
    const r = create(s, workspaceId);
    expect(r).toMatchObject({ ok: false, code: "invalid_state" });
    expect((r as { message: string }).message).toContain("Codex@gpu1");
  });

  it("Dot 按名字派、按默认派，也照样换算", () => {
    const { s, m, claude, ws } = world();
    const prjId = s.get("workspaces", ws).projectId;
    const dot = (name: string, toolsetVersion: number) => {
      const id = (s.run("user", { type: "dot.create", payload: { workflowPolicy: "off", name, model: MODEL, projectIds: [prjId] } }).result as { dotId: string }).dotId;
      const rot = s.one("dot.session.rotate");
      s.run("runtime", { type: "dot.session.rotated", payload: { dotId: id, oldSessionId: null, newSession: { nonce: "abcd1234", systemPrompt: "sys", tools: [], toolsetVersion } } });
      s.succeed(rot);
      return id;
    };
    const dotId = dot("小点", 8);
    const r = s.run("dot", { type: "agent.spawn", payload: { dotId, workspaceId: ws, title: "改", brief: "改", preset: "workspace_write", runtimeName: "claude" } } as CommandBodyInput);
    expect(s.get("agents", (r.result as { agentId: string }).agentId)).toMatchObject({ runtimeId: claude.id, machineId: m });
    const r2 = s.run("dot", { type: "agent.spawn", payload: { dotId, workspaceId: ws, title: "改二", brief: "改", preset: "workspace_write", runtimeName: "Claude@gpu1" } } as CommandBodyInput);
    expect(s.get("agents", (r2.result as { agentId: string }).agentId).runtimeId).toBe(claude.id);
    // 旧会话（工具集第 1～3 版）一律派 Codex：在服务器上就是这台机器的 Codex。
    const legacy = dot("老点", 3);
    const r3 = s.run("dot", { type: "agent.spawn", payload: { dotId: legacy, workspaceId: ws, title: "改三", brief: "改", preset: "workspace_write" } } as CommandBodyInput);
    expect(s.get("agents", (r3.result as { agentId: string }).agentId)).toMatchObject({ runtimeId: remoteRuntimeId("codex", m), machineId: m });
  });
});

describe("任务单要先定方案的 Dot 在服务器上的项目上派 Agent（m7-spec 1.2、8.1）", () => {
  function world() {
    const s = new CoreSim();
    s.run("runtime", { type: "runtime.ensure_builtin", payload: {} });
    const m = createMachine(s).machineId;
    markReady(s, m);
    const codex = remoteRuntime(s, "codex", m, "Codex@gpu1");
    remoteRuntime(s, "claude", m, "Claude@gpu1");
    const remote = remoteProject(s, m);
    const local = s.run("user", { type: "project.create", payload: { name: "本机", rootPath: "/tmp/local", isGitRepo: true } }).result as { projectId: string; workspaceId: string };
    s.state.applyEvent({ type: "dot.created", payload: fx.dot({ currentSessionId: null, workflowPolicy: "ask_before_design_build", skillIds: [], projectIds: [remote.projectId, local.projectId] }) });
    const undecided = { mode: "ask_before_design_build", strategy: "undecided", workflowId: null, singleRuntimeId: null, singleModel: null, singleConfigHash: null } as const;
    for (const id of ["wo_1", "wo_2"]) s.state.applyEvent({ type: "work_order.updated", payload: fx.workOrder({ id, status: "working", executionPolicy: undecided }) });
    return { s, m, codex, ws: remote.workspaceId, localWs: local.workspaceId };
  }
  const spawn = (s: CoreSim, workOrderId: string, workspaceId: string, extra: Record<string, unknown> = {}) =>
    s.try("user", { type: "agent.spawn", payload: { dotId: "dot_1", workOrderId, workspaceId, title: "看", brief: "看", preset: "read_only", ...extra } } as CommandBodyInput);
  const agentOf = (s: CoreSim, r: ReturnType<typeof spawn>) => s.get("agents", (r as { result: { agentId: string } }).result.agentId);

  it("没定方案：用默认的派到服务器上，绑成本机内置的同种执行者；之后本机、服务器上都对得上，调度不挡", () => {
    const { s, m, codex, ws, localWs } = world();
    const r = spawn(s, "wo_1", ws);
    expect(r).toMatchObject({ ok: true });
    expect(agentOf(s, r)).toMatchObject({ runtimeId: codex.id, machineId: m });
    expect(s.get("workOrders", "wo_1").executionPolicy).toMatchObject({ strategy: "single", singleRuntimeId: "rt:codex" });
    expect(workflowAgentProblem(s.state, agentOf(s, r), s.now)).toBeNull();
    const r2 = spawn(s, "wo_1", ws);
    expect(r2).toMatchObject({ ok: true });
    const r3 = spawn(s, "wo_1", localWs);
    expect(r3).toMatchObject({ ok: true });
    expect(agentOf(s, r3)).toMatchObject({ runtimeId: "rt:codex", machineId: null });
    expect(workflowAgentProblem(s.state, agentOf(s, r3), s.now)).toBeNull();
  });

  it("本机先定成单模型 Codex：服务器上派 Codex@<机器> 照样认；换成 Claude 拒绝，提示不叫你去申请方案", () => {
    const { s, ws, localWs } = world();
    expect(spawn(s, "wo_2", localWs)).toMatchObject({ ok: true });
    const r = spawn(s, "wo_2", ws);
    expect(r).toMatchObject({ ok: true });
    expect(workflowAgentProblem(s.state, agentOf(s, r), s.now)).toBeNull();
    const bad = spawn(s, "wo_2", ws, { runtimeName: "Claude@gpu1" });
    expect(bad).toMatchObject({ ok: false, code: "forbidden" });
    expect((bad as { message: string }).message).toContain("服务器上的项目用不了协作方案");
    const bad2 = spawn(s, "wo_1", ws, { runtimeName: "Claude@gpu1" });
    expect(bad2).toMatchObject({ ok: false, code: "forbidden" });
    expect((bad2 as { message: string }).message).not.toContain("申请方案");
  });
});

describe("Dot 的大脑只能用本机条目（m7-spec 1.2、8.1）", () => {
  it("远端条目当外部大脑拒绝", () => {
    const s = new CoreSim();
    const m = createMachine(s).machineId;
    const codex = remoteRuntime(s, "codex", m, "Codex@gpu1");
    const r = s.try("user", { type: "dot.create", payload: { workflowPolicy: "off", name: "外脑", model: null, brain: { kind: "codex", runtimeId: codex.id, model: null, effort: null } } } as CommandBodyInput);
    expect(r).toMatchObject({ ok: false, code: "bad_request" });
    expect((r as { message: string }).message).toContain("服务器上的条目");
  });
});

describe("工作流不用在服务器上的项目上（m7-spec 1.2，第 20 节第 4 题）", () => {
  function world(remote: boolean) {
    const s = new CoreSim();
    for (const id of ["rt:claude", "rt:codex"]) {
      const runtime = builtinRuntime(id, s.now)!;
      runtime.enabled = true;
      runtime.status = { ...runtime.status, state: "ready", version: "fixture", models: [id === "rt:claude" ? "claude-test" : "codex-test"], capabilities: CODEX_CAPABILITIES };
      s.state.applyEvent({ type: "runtime.updated", payload: runtime });
    }
    const m = createMachine(s).machineId;
    s.state.applyEvent({ type: "project.created", payload: fx.project(remote ? { machineId: m, rootPath: "/home/u/demo" } : {}) });
    s.state.applyEvent({ type: "workspace.updated", payload: fx.workspace({ kind: "worktree", ...(remote ? { machineId: m, path: "/home/u/wt" } : {}) }) });
    s.state.applyEvent({ type: "dot.created", payload: fx.dot({ currentSessionId: null, workflowPolicy: "ask_before_design_build", skillIds: [] }) });
    const w = fx.workflow({ state: "awaiting_approval" });
    s.state.applyEvent({ type: "work_order.updated", payload: fx.workOrder({ status: "working" }) });
    return { s, w };
  }
  const propose = (s: CoreSim, w: ReturnType<typeof world>["w"]) =>
    s.try("user", { type: "workflow.propose", payload: { dotId: w.dotId, workOrderId: w.workOrderId, workspaceId: w.workspaceId, plan: w.plan, dedupeKey: "k" } });

  it("远端项目的工作区拒绝 workflow.propose；本机的照常", () => {
    const remote = world(true);
    const r = propose(remote.s, remote.w);
    expect(r).toMatchObject({ ok: false, code: "invalid_state" });
    expect((r as { message: string }).message).toContain("服务器上的项目");
    expect(propose(world(false).s, world(false).w)).toMatchObject({ ok: true });
  });

  it("远端项目上的工作流（老数据、绕过提案的）拒绝 workflow.advance", () => {
    const { s, w } = world(true);
    s.state.applyEvent({ type: "workflow.updated", payload: { ...w, state: "proposed", authorizedBy: "user", authorizedAt: s.now } });
    const r = s.try("user", { type: "workflow.advance", payload: { dotId: w.dotId, workflowId: w.id, action: "start_design", operationKey: "d1" } });
    expect(r).toMatchObject({ ok: false, code: "invalid_state" });
    expect(s.pending("agent.start")).toHaveLength(0);
  });
});
