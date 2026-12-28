// SPDX-License-Identifier: GPL-3.0-or-later
// 里程碑 7 K1 块的合同（m7-spec 12.1～12.3、11.1）：Machine 实体、命令、事件、枚举、SpawnSpec.machine、
// posixAbsPath() 和 ABS_PATH_KEEP、AgentTargetV8、工具集 V8（V7 冻结）。
import { describe, expect, it } from "vitest";
import {
  remoteGitProblem,
  ABS_PATH_KEEP,
  ABS_PATH_REWRITE,
  Agent,
  AgentRuntime,
  AgentTarget,
  AgentTargetV8,
  CLIENT_COMMAND_SCOPE,
  CommandBody,
  Dot,
  EventBody,
  ID_PREFIX,
  Machine,
  MachineFacts,
  MachineSettings,
  ManagedProcess,
  NOTIFY_TEXT,
  NotificationKind,
  Project,
  RuntimeSource,
  SpecialistDotTools,
  SpecialistDotToolsV7,
  TOOLSET_VERSION,
  TerminateReason,
  Workspace,
  dotToolJsonSchemas,
  dotToolJsonSchemasV7,
  eventStream,
  isAbsPathSchema,
  isClientForbiddenSettingPath,
  isRemoteProcessContainer,
  parseRemoteProcessContainer,
  posixAbsPath,
  posixAbsPathProblem,
  proxyUrlProblem,
  remoteProcessContainer,
  remoteRuntimeName,
  sshAliasProblem,
  type CommandType,
  type SpawnSpec,
} from "../src/index.ts";
// contracts 不带 node 的类型（tsconfig 的 types 为空），哈希用动态导入，类型自己写。
const NODE_CRYPTO: string = "node:crypto";
const { createHash } = (await import(NODE_CRYPTO)) as { createHash: (alg: string) => { update: (s: string) => { digest: (enc: "hex") => string } } };

const T = "2026-11-29T10:00:00.000Z";
const MID = "mch_00000000-0000-7000-8000-000000000001";
const BOOT = "0123456789abcdef0123456789abcdef";
const FP = `SHA256:${"A".repeat(42)}Q`;

function facts(over: Partial<MachineFacts> = {}): MachineFacts {
  return {
    probedAt: T,
    os: "linux",
    arch: "x64",
    libc: "glibc",
    distro: { id: "ubuntu", idLike: ["debian"], prettyName: "Ubuntu 24.04.3 LTS" },
    uid: 1000,
    home: "/home/u",
    shell: "/bin/bash",
    bootId: BOOT,
    machineIdHash: "f".repeat(64),
    programs: {
      node: { path: "/usr/bin/node", version: "26.13.1" },
      npm: { path: "/usr/bin/npm", version: "11.20.0" },
      git: { path: "/usr/bin/git", version: "2.43.0" },
      codex: { path: "/usr/bin/codex", version: "0.169.0" },
      claude: null,
      bwrap: { path: "/usr/bin/bwrap", version: "0.9.0" },
    },
    codexHome: null,
    claudeSdk: null,
    systemdUser: false,
    cgroupV2: true,
    isolation: "pgroup",
    sandbox: { state: "unavailable", reason: "没有 bubblewrap" },
    diskFreeBytes: 10_000_000_000,
    env: { PATH: "/usr/local/bin:/usr/bin:/bin", HOME: "/home/u", USER: "u", SHELL: "/bin/bash", LANG: "C.UTF-8", names: ["HTTPS_PROXY", "ANTHROPIC_API_KEY"] },
    proxy: { https: "proxy.example:3128", http: null, all: null, noProxySet: true },
    ...over,
  };
}

function machine(over: Record<string, unknown> = {}) {
  return {
    id: MID,
    name: "gpu1",
    sshAlias: "gpu1",
    port: null,
    singleUserAck: true,
    enabled: true,
    hostKeys: [],
    pendingHostKeys: null,
    link: { state: "unknown", reason: null, since: T },
    facts: null,
    identity: null,
    pendingIdentity: null,
    pendingCleanup: null,
    settings: {},
    createdAt: T,
    updatedAt: T,
    ...over,
  };
}

describe("posixAbsPath（m7-spec 12.1、3.5）", () => {
  it("只收规范化的 posix 绝对路径", () => {
    for (const ok of ["/", "/home/u", "/home/u/.opendots-remote/clients/abc", "/a b/c'd/$(x)", "/中文/目录"]) expect(posixAbsPathProblem(ok), ok).toBeNull();
    for (const bad of ["", "home/u", "C:\\Users\\u", "/home/u/", "//home", "/home//u", "/home/./u", "/home/../etc", "/home/u/..", "/a\nb", "/a\rb", "/a\0b", `/${"a".repeat(4096)}`]) {
      expect(posixAbsPathProblem(bad), JSON.stringify(bad)).not.toBeNull();
    }
  });

  it("打 abs_path 标记，zod 结构照样校验", () => {
    const s = posixAbsPath();
    expect(isAbsPathSchema(s)).toBe(true);
    expect(s.safeParse("/srv/repo").success).toBe(true);
    expect(s.safeParse("/srv/repo/../x").success).toBe(false);
  });

  it("服务器上的路径都在 ABS_PATH_KEEP 里，一条都不在 ABS_PATH_REWRITE 里", () => {
    const remote = [...ABS_PATH_KEEP, ...ABS_PATH_REWRITE].filter((p) => p.startsWith("Machine.") || p.startsWith("AgentRuntime.remote."));
    expect(remote.length).toBeGreaterThan(10);
    expect(remote.filter((p) => ABS_PATH_REWRITE.includes(p))).toEqual([]);
  });
});

describe("Machine 实体（m7-spec 12.1）", () => {
  it("新登记的机器补上默认的设置", () => {
    const m = Machine.parse(machine());
    expect(m.settings).toEqual({ paths: {}, proxy: {}, inheritEnv: [], maxConcurrentHostAgents: 1 });
    expect(m.lastReadyAt).toBeNull();
    expect(ID_PREFIX.machine).toBe("mch");
  });

  it("机器名、别名、端口、只有你一个人用", () => {
    expect(Machine.safeParse(machine({ name: "GPU1" })).success).toBe(false);
    expect(Machine.safeParse(machine({ name: "a".repeat(33) })).success).toBe(false);
    expect(Machine.safeParse(machine({ name: "gpu_1" })).success).toBe(false);
    expect(Machine.safeParse(machine({ name: "gpu-1" })).success).toBe(true);
    expect(Machine.safeParse(machine({ singleUserAck: false })).success).toBe(false);
    expect(Machine.safeParse(machine({ port: 0 })).success).toBe(false);
    expect(Machine.safeParse(machine({ port: 2222 })).success).toBe(true);
    expect(sshAliasProblem("user@host")).toBeNull();
    expect(sshAliasProblem("gpu1.example.com")).toBeNull();
    for (const bad of ["", "-oProxyCommand=x", "a b", "a\tb", "a\nb", "host%h", "\u0007x"]) expect(sshAliasProblem(bad), JSON.stringify(bad)).not.toBeNull();
    expect(remoteRuntimeName("codex", "gpu1")).toBe("Codex@gpu1");
    expect(remoteRuntimeName("claude", "gpu1")).toBe("Claude@gpu1");
  });

  it("主机指纹、身份、连接状态", () => {
    expect(Machine.safeParse(machine({ hostKeys: [FP], pendingHostKeys: [FP] })).success).toBe(true);
    expect(Machine.safeParse(machine({ hostKeys: ["SHA256:short"] })).success).toBe(false);
    expect(Machine.safeParse(machine({ hostKeys: [`MD5:${"A".repeat(43)}`] })).success).toBe(false);
    expect(Machine.safeParse(machine({ identity: { machineIdHash: "a".repeat(64), uid: 0 } })).success).toBe(true);
    expect(Machine.safeParse(machine({ identity: { machineIdHash: "A".repeat(64), uid: 0 } })).success).toBe(false);
    expect(Machine.safeParse(machine({ identity: { machineIdHash: "a".repeat(64), uid: -1 } })).success).toBe(false);
    for (const state of ["unknown", "connecting", "ready", "offline", "host_key_changed", "auth_failed", "identity_changed", "unsupported"]) {
      expect(Machine.safeParse(machine({ link: { state, reason: null, since: T } })).success, state).toBe(true);
    }
    expect(Machine.safeParse(machine({ link: { state: "gone", reason: null, since: T } })).success).toBe(false);
    expect(Machine.safeParse(machine({ pendingCleanup: { stuck: ["prc_1"], unknown: [], unmentioned: ["prc_2"] } })).success).toBe(true);
  });

  it("事实逐项核对（3.5）：路径规范、定长十六进制、环境变量名", () => {
    expect(Machine.safeParse(machine({ facts: facts() })).success).toBe(true);
    expect(MachineFacts.safeParse(facts({ home: "/home/u/" })).success).toBe(false);
    expect(MachineFacts.safeParse(facts({ home: "/home/../root" })).success).toBe(false);
    expect(MachineFacts.safeParse(facts({ bootId: "0123456789abcdef-0123456789abcdef" })).success).toBe(false);
    expect(MachineFacts.safeParse(facts({ machineIdHash: "f".repeat(63) })).success).toBe(false);
    expect(MachineFacts.safeParse(facts({ uid: 1.5 })).success).toBe(false);
    const f = facts();
    expect(MachineFacts.safeParse({ ...f, env: { ...f.env, names: ["1BAD"] } }).success).toBe(false);
    expect(MachineFacts.safeParse({ ...f, env: { ...f.env, names: Array.from({ length: 513 }, (_, i) => `V${i}`) } }).success).toBe(false);
    expect(MachineFacts.safeParse({ ...f, env: { ...f.env, LANG: "C.UTF-8\nX=1" } }).success).toBe(false);
    expect(MachineFacts.safeParse({ ...f, programs: { ...f.programs, node: { path: "node", version: null } } }).success).toBe(false);
    expect(MachineFacts.safeParse({ ...f, isolation: "systemd_system_scope" }).success).toBe(true);
    expect(MachineFacts.safeParse({ ...f, sandbox: { state: "ok" } }).success).toBe(true);
    // 登录状态（2.3、9.2）：只有状态和一句说明；之前存下的事实里没有这一项也收
    const logins = { codex: { state: "logged_in", detail: "已登录（ChatGPT）" }, claude: { state: "unknown", detail: "登录状态未知" } };
    expect(MachineFacts.parse({ ...f, logins }).logins).toEqual(logins);
    expect(MachineFacts.parse(f).logins).toBeUndefined();
    expect(MachineFacts.safeParse({ ...f, logins: { ...logins, codex: { state: "token", detail: "" } } }).success).toBe(false);
    expect(MachineFacts.safeParse({ ...f, logins: { ...logins, codex: { state: "logged_in", detail: "x".repeat(301) } } }).success).toBe(false);
  });

  it("服务器上的 git 够不够登记项目（第 20 节第 5 题）：按事实里的版本，没有版本的要先重新检测", () => {
    const with_ = (git: unknown) => ({ programs: { ...facts().programs, git } }) as Parameters<typeof remoteGitProblem>[1];
    expect(remoteGitProblem("gpu1", with_({ path: "/usr/bin/git", version: "2.43.0" }))).toBeNull();
    expect(remoteGitProblem("gpu1", with_({ path: "/usr/bin/git", version: "2.38.0" }))).toBeNull();
    expect(remoteGitProblem("gpu1", with_({ path: "/usr/bin/git", version: "10.0.0" }))).toBeNull();
    expect(remoteGitProblem("gpu1", with_({ path: "/usr/bin/git", version: "2.37.1" }))).toMatch(/git 是 2\.37\.1，要 2\.38\.0 以上/);
    expect(remoteGitProblem("gpu1", with_({ path: "/usr/bin/git", version: "1.99.9" }))).toMatch(/要 2\.38\.0 以上/);
    expect(remoteGitProblem("gpu1", with_({ path: "/usr/bin/git", version: null }))).toMatch(/不知道.*重新检测/);
    expect(remoteGitProblem("gpu1", with_(null))).toMatch(/没找到 git/);
    expect(remoteGitProblem("gpu1", null)).toMatch(/还没检测过.*重新检测/);
  });

  it("机器设置：程序路径是服务器上的绝对路径，代理不带用户名密码", () => {
    expect(MachineSettings.safeParse({ paths: { node: "/home/u/.nvm/versions/node/v22.1.0/bin/node" } }).success).toBe(true);
    expect(MachineSettings.safeParse({ paths: { node: "~/bin/node" } }).success).toBe(false);
    expect(MachineSettings.safeParse({ paths: { git: "C:\\git.exe" } }).success).toBe(false);
    expect(proxyUrlProblem("http://proxy.example:3128")).toBeNull();
    expect(proxyUrlProblem("socks5h://127.0.0.1:1080")).toBeNull();
    for (const bad of ["http://user:pass@proxy:3128", "http://user@proxy", "http://:@proxy", "ftp://proxy", "proxy:3128", "http://", "http://a b", "http://:3128"]) {
      expect(proxyUrlProblem(bad), bad).not.toBeNull();
    }
    expect(MachineSettings.safeParse({ proxy: { https: "http://u:p@h:1" } }).success).toBe(false);
    expect(MachineSettings.safeParse({ inheritEnv: ["OPENAI_BASE_URL", "MY_VAR"] }).success).toBe(true);
    expect(MachineSettings.safeParse({ inheritEnv: ["MY VAR"] }).success).toBe(false);
    expect(MachineSettings.safeParse({ maxConcurrentHostAgents: 0 }).success).toBe(false);
  });

  it("远端进程记录的容器前缀（4.2、12.4 第 2 条）", () => {
    const c = remoteProcessContainer(MID, BOOT, "pgid:4242");
    expect(c).toBe(`remote:${MID}:${BOOT}:pgid:4242`);
    expect(isRemoteProcessContainer(c)).toBe(true);
    expect(parseRemoteProcessContainer(c)).toEqual({ machineId: MID, bootId: BOOT, inner: "pgid:4242" });
    expect(isRemoteProcessContainer("/sys/fs/cgroup/opendots/x")).toBe(false);
    expect(parseRemoteProcessContainer("remote:x")).toBeNull();
    expect(parseRemoteProcessContainer(`remote:${MID}:nothex:x`)).toBeNull();
    expect(() => remoteProcessContainer("a:b", BOOT, "x")).toThrow();
    expect(() => remoteProcessContainer(MID, "xyz", "x")).toThrow();
  });
});

describe("命令（m7-spec 12.2）", () => {
  const parse = (type: string, payload: unknown) => CommandBody.safeParse({ type, payload });

  it("machine.create：必须勾只有你一个人用", () => {
    expect(parse("machine.create", { name: "gpu1", sshAlias: "u@gpu1.example" }).success).toBe(false);
    expect(parse("machine.create", { name: "gpu1", sshAlias: "u@gpu1.example", singleUserAck: false }).success).toBe(false);
    const r = CommandBody.parse({ type: "machine.create", payload: { name: "gpu1", sshAlias: "u@gpu1.example", singleUserAck: true } });
    expect(r.payload).toEqual({ name: "gpu1", sshAlias: "u@gpu1.example", port: null, singleUserAck: true, settings: { paths: {}, proxy: {}, inheritEnv: [], maxConcurrentHostAgents: 1 } });
  });

  it("machine.update 不能改名字；设置按组给", () => {
    for (const settings of [{ inheritEnv: ["A"] }, { maxConcurrentHostAgents: 2 }, { paths: {} }, { proxy: {} }]) {
      const body = { type: "machine.update", payload: { machineId: MID, settings } };
      expect(CommandBody.parse(body)).toEqual(body);
    }
    const r = CommandBody.parse({ type: "machine.update", payload: { machineId: MID, name: "x" } } as never);
    expect("name" in (r.payload as object)).toBe(false);
    expect(parse("machine.update", { machineId: MID, sshAlias: "-x" }).success).toBe(false);
  });

  it("要继承的环境变量不能填会换掉配置目录的名字（CODEX_HOME、CLAUDE_CONFIG_DIR、XDG_CONFIG_HOME）", () => {
    const base = { name: "gpu1", sshAlias: "u@gpu1.example", singleUserAck: true };
    for (const n of ["CODEX_HOME", "CLAUDE_CONFIG_DIR", "XDG_CONFIG_HOME"]) {
      expect(parse("machine.update", { machineId: MID, settings: { inheritEnv: ["A", n] } }).success, n).toBe(false);
      expect(parse("machine.create", { ...base, settings: { inheritEnv: [n] } }).success, n).toBe(false);
    }
    expect(parse("machine.create", { ...base, settings: { inheritEnv: ["OPENAI_BASE_URL"] } }).success).toBe(true);
    // 存着的机器记录照样能读（服务器拼环境时滤掉）
    expect(MachineSettings.safeParse({ inheritEnv: ["CODEX_HOME"] }).success).toBe(true);
  });

  it("确认指纹、身份带你看到的那份；放弃进程带编号", () => {
    expect(parse("machine.confirm_host_key", { machineId: MID, fingerprints: [FP] }).success).toBe(true);
    expect(parse("machine.confirm_host_key", { machineId: MID, fingerprints: [] }).success).toBe(false);
    expect(parse("machine.confirm_identity", { machineId: MID, identity: { machineIdHash: "a".repeat(64), uid: 1000 } }).success).toBe(true);
    expect(parse("machine.confirm_identity", { machineId: MID }).success).toBe(false);
    expect(parse("machine.abandon_processes", { machineId: MID, processIds: [] }).success).toBe(false);
    expect(parse("machine.abandon_processes", { machineId: MID, processIds: ["prc_1"] }).success).toBe(true);
  });

  it("project.create 的 machineId 默认 null；project.clone 的目标是服务器上的绝对路径", () => {
    const r = CommandBody.parse({ type: "project.create", payload: { name: "p", rootPath: "/x" } });
    expect(r.type === "project.create" && r.payload.machineId).toBeNull();
    expect(parse("project.clone", { machineId: MID, url: "https://github.com/a/b.git", targetPath: "/home/u/b" }).success).toBe(true);
    expect(parse("project.clone", { machineId: MID, url: "https://github.com/a/b.git", targetPath: "b" }).success).toBe(false);
    expect(parse("project.clone", { machineId: MID, url: "https://github.com/a/b.git", targetPath: "/home/u/../b" }).success).toBe(false);
  });

  it("平台内部的四条", () => {
    const link = CommandBody.parse({ type: "machine.link", payload: { machineId: MID, state: "offline", reason: "ssh 退出" } });
    expect(link.payload).toEqual({ machineId: MID, state: "offline", reason: "ssh 退出", lostProcessIds: [], observedHostKeys: null, observedIdentity: null });
    expect(parse("machine.link", { machineId: MID, state: "broken" }).success).toBe(false);
    expect(parse("machine.facts", { machineId: MID, facts: facts() }).success).toBe(true);
    expect(parse("machine.facts", { machineId: MID, facts: facts({ home: "relative" }) }).success).toBe(false);
    const cleaned = CommandBody.parse({ type: "machine.cleaned", payload: { machineId: MID, gone: ["prc_1"] } });
    expect(cleaned.payload).toEqual({ machineId: MID, gone: ["prc_1"], stuck: [], unknown: [], unmentioned: [] });
    expect(parse("machine.host_key_result", { machineId: MID, ok: true, fingerprints: [FP] }).success).toBe(true);
  });

  it("机器的命令都不进外部程序的档位表（D-352）", () => {
    const types = (CommandBody as unknown as { options: { shape: { type: { value: string } } }[] }).options.map((o) => o.shape.type.value as CommandType);
    const m7 = types.filter((t) => t.startsWith("machine.") || t === "project.clone");
    expect(m7.sort()).toEqual(
      [
        "machine.abandon_processes",
        "machine.cleaned",
        "machine.confirm_host_key",
        "machine.confirm_identity",
        "machine.connect",
        "machine.create",
        "machine.delete",
        "machine.disconnect",
        "machine.facts",
        "machine.host_key_result",
        "machine.install_claude_sdk",
        "machine.link",
        "machine.refresh",
        "machine.update",
        "project.clone",
      ].sort(),
    );
    for (const t of m7) expect(CLIENT_COMMAND_SCOPE[t], t).toBeUndefined();
    expect(isClientForbiddenSettingPath("remote.sshBinary")).toBe(true);
    expect(isClientForbiddenSettingPath("remote")).toBe(true);
  });
});

describe("事件（m7-spec 12.2）", () => {
  it("machine.updated 带完整快照；remote.instance_created 的实例编号是 32 位十六进制", () => {
    const m = Machine.parse(machine({ facts: facts() }));
    const up = EventBody.parse({ type: "machine.updated", payload: m });
    expect(eventStream(up)).toEqual({ kind: "system", id: "machines" });
    expect(eventStream(EventBody.parse({ type: "machine.deleted", payload: { id: MID } }))).toEqual({ kind: "system", id: "machines" });
    const inst = EventBody.parse({ type: "remote.instance_created", payload: { instanceId: "0123456789abcdef0123456789abcdef" } });
    expect(eventStream(inst)).toEqual({ kind: "system", id: "platform" });
    expect(EventBody.safeParse({ type: "remote.instance_created", payload: { instanceId: "not-hex" } }).success).toBe(false);
    expect(EventBody.safeParse({ type: "remote.instance_created", payload: { instanceId: "0123456789ABCDEF0123456789ABCDEF" } }).success).toBe(false);
  });
});

describe("别的实体加的字段、枚举（m7-spec 12.3）", () => {
  it("老数据补默认值：machineId 为 null，hostMachineIds 为空，remote 为 null", () => {
    expect(Project.shape.machineId.parse(undefined)).toBeNull();
    expect(Workspace.shape.machineId.parse(undefined)).toBeNull();
    expect(Agent.shape.machineId.parse(undefined)).toBeNull();
    expect(AgentRuntime.shape.machineId.parse(undefined)).toBeNull();
    expect(AgentRuntime.shape.remote.parse(undefined)).toBeNull();
    expect(ManagedProcess.shape.machineId.parse(undefined)).toBeNull();
    expect(Dot.shape.hostMachineIds.parse(undefined)).toEqual([]);
  });

  it("远端条目的设置：路径是服务器上的绝对路径", () => {
    const remote = AgentRuntime.shape.remote;
    expect(remote.parse({})).toEqual({ executable: null, configDir: null, readUserSettings: null });
    expect(remote.safeParse({ executable: "/home/u/.local/bin/claude", configDir: "/home/u/.claude-work", readUserSettings: true }).success).toBe(true);
    expect(remote.safeParse({ executable: "claude" }).success).toBe(false);
  });

  it("新的枚举值", () => {
    expect(TerminateReason.options).toContain("machine_lost");
    expect(Agent.shape.queuedReason.parse("machine_unavailable")).toBe("machine_unavailable");
    expect(NotificationKind.options).toEqual(expect.arrayContaining(["machine_link", "machine_cleaned"]));
    expect(NOTIFY_TEXT.notificationKind.machine_link).toBeTruthy();
    expect(RuntimeSource.options).toContain("machine");
  });

  it("SpawnSpec.machine 必填，没有默认值（12.4 第 1 条）", () => {
    const base = { owner: { kind: "agent" as const, id: "ag_1" }, agentId: "ag_1", generation: 1, command: "codex", args: [], cwd: "/", env: {} };
    // @ts-expect-error 少了 machine，类型检查就过不了
    const missing: SpawnSpec = base;
    const local: SpawnSpec = { ...base, machine: { kind: "local" } };
    const remote: SpawnSpec = { ...base, machine: { kind: "remote", machineId: MID } };
    expect([missing, local, remote].map((s) => s.machine?.kind)).toEqual([undefined, "local", "remote"]);
  });
});

describe("AgentTargetV8 和工具集 V8（m7-spec 11.1，D-353）", () => {
  const sha = (x: unknown) => createHash("sha256").update(JSON.stringify(x)).digest("hex");

  it("host 目标可以带 machineId；V7 的 AgentTarget 不收", () => {
    expect(AgentTargetV8.parse({ kind: "host", machineId: MID })).toEqual({ kind: "host", machineId: MID });
    expect(AgentTargetV8.parse({ kind: "host" })).toEqual({ kind: "host" });
    expect(AgentTargetV8.safeParse({ kind: "host", machineId: "" }).success).toBe(false);
    expect(AgentTargetV8.safeParse({ kind: "workspace", workspaceId: "ws_1", machineId: MID }).success).toBe(false);
    expect(AgentTarget.safeParse({ kind: "host", machineId: MID }).success).toBe(false);
  });

  it("工具集升到 8，只有 agent_spawn 的 target 变了", () => {
    expect(TOOLSET_VERSION).toBe(8);
    expect(Object.keys(SpecialistDotTools)).toEqual(Object.keys(SpecialistDotToolsV7));
    const v8 = dotToolJsonSchemas("specialist");
    const v7 = dotToolJsonSchemasV7("specialist");
    for (const t of v8) {
      const old = v7.find((x) => x.name === t.name)!;
      if (t.name === "agent_spawn") expect(sha(t)).not.toBe(sha(old));
      else expect(t, t.name).toEqual(old);
    }
    expect(dotToolJsonSchemas("chief")).toEqual(dotToolJsonSchemasV7("chief"));
    const p = SpecialistDotTools.agent_spawn.parameters;
    expect(p.safeParse({ target: { kind: "host", machineId: MID }, title: "t", brief: "b", preset: "read_only" }).success).toBe(true);
    expect(SpecialistDotToolsV7.agent_spawn.parameters.safeParse({ target: { kind: "host", machineId: MID }, title: "t", brief: "b", preset: "read_only" }).success).toBe(false);
    expect(JSON.stringify(v8.find((t) => t.name === "agent_spawn"))).toContain("machineId");
    expect(JSON.stringify(v7.find((t) => t.name === "agent_spawn"))).not.toContain("machineId");
  });

  it("V7 冻结：交给模型的 JSON Schema 和里程碑 6 末（main 01c8a31）的一个字节都不差", () => {
    expect(sha(dotToolJsonSchemasV7("specialist"))).toBe("37706fcda9d311e44b78d7d0dccf5e5d69e802ed8e81829f6ac479fd4a5191be");
    expect(sha(dotToolJsonSchemasV7("chief"))).toBe("e51cdc212966de76f04f900da44b1e8cad7c9b400fc20542bef8816a0b216ef4");
  });
});
