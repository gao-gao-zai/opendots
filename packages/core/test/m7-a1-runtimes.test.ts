// SPDX-License-Identifier: GPL-3.0-or-later
// 里程碑 7 A1 块（m7-spec 8.1）：机器连上并探测过后自动建两个远端条目、排 Codex 的检测；远端条目的改、删、装有限制。
import { describe, expect, it } from "vitest";
import { accountIdFor, MachineFacts, remoteRuntimeId, type AgentRuntime, type CommandBodyInput } from "@opendots/contracts";
import { CoreSim } from "../src/testing.ts";

const FACTS = MachineFacts.parse({
  probedAt: "2026-11-29T00:00:00.000Z",
  os: "linux",
  arch: "x64",
  libc: "glibc",
  distro: { id: "ubuntu", idLike: [], prettyName: null },
  uid: 1000,
  home: "/home/alice",
  shell: "/bin/bash",
  bootId: "b".repeat(32),
  machineIdHash: "a".repeat(64),
  programs: { node: null, npm: null, git: null, codex: { path: "/usr/local/bin/codex", version: "0.169.0" }, claude: null, bwrap: null },
  codexHome: null,
  claudeSdk: null,
  systemdUser: true,
  cgroupV2: true,
  isolation: null,
  sandbox: null,
  diskFreeBytes: null,
  env: { HOME: "/home/alice", names: [] },
  proxy: { https: null, http: null, all: null, noProxySet: false },
});

function createMachine(s: CoreSim, name = "gpu1"): string {
  const r = s.run("user", { type: "machine.create", payload: { name, sshAlias: name, singleUserAck: true } } as CommandBodyInput);
  return (r.result as { machineId: string }).machineId;
}

const facts = (s: CoreSim, machineId: string) => s.run("runtime", { type: "machine.facts", payload: { machineId, facts: FACTS } } as CommandBodyInput);
const probes = (s: CoreSim, runtimeId: string) => s.pending("runtime.probe", (e) => (e.body.payload as { runtimeId: string }).runtimeId === runtimeId);

describe("A1：远端条目自动建（8.1）", () => {
  it("第一次报事实：建 rt:codex@、rt:claude@，source=machine、账号分开、没有启动命令和模型接口；两个都排检测（A2 起 Claude 也经助手测）", () => {
    const s = new CoreSim();
    const mid = createMachine(s);
    expect(s.state.get("agentRuntimes", remoteRuntimeId("codex", mid))).toBeNull();
    const r = facts(s, mid);
    expect((r.result as { createdRuntimes: string[] }).createdRuntimes).toEqual([remoteRuntimeId("codex", mid), remoteRuntimeId("claude", mid)]);
    const codex = s.get("agentRuntimes", remoteRuntimeId("codex", mid)) as AgentRuntime;
    expect(codex).toMatchObject({
      kind: "codex",
      name: "Codex@gpu1",
      source: "machine",
      enabled: true,
      machineId: mid,
      accountId: accountIdFor(remoteRuntimeId("codex", mid)),
      launch: null,
      modelApi: null,
      claude: null,
      remote: { executable: null, configDir: null, readUserSettings: null },
    });
    expect(codex.status.state).toBe("unknown");
    expect(codex.accountId).toBe(`acc:codex@${mid}`);
    const claude = s.get("agentRuntimes", remoteRuntimeId("claude", mid)) as AgentRuntime;
    expect(claude).toMatchObject({ kind: "claude", name: "Claude@gpu1", claude: null, modelApi: null, remote: { readUserSettings: false } });
    expect(probes(s, codex.id)).toHaveLength(1);
    expect(probes(s, claude.id)).toHaveLength(1);
  });

  it("再报事实：已有的条目不动（你改过的设置留着），检测不重复排；停用了的不检测", () => {
    const s = new CoreSim();
    const mid = createMachine(s);
    facts(s, mid);
    const id = remoteRuntimeId("codex", mid);
    s.run("user", { type: "runtime.update", payload: { runtimeId: id, remote: { executable: "/opt/codex", configDir: null, readUserSettings: null } } } as CommandBodyInput);
    const r = facts(s, mid);
    expect((r.result as { createdRuntimes: string[] }).createdRuntimes).toEqual([]);
    expect(s.get("agentRuntimes", id)!.remote).toMatchObject({ executable: "/opt/codex" });
    expect(probes(s, id)).toHaveLength(1);
    for (const e of probes(s, id)) s.succeed(e);
    s.run("user", { type: "runtime.update", payload: { runtimeId: id, enabled: false } } as CommandBodyInput);
    facts(s, mid);
    expect(probes(s, id)).toHaveLength(0);
  });
});

describe("A1：远端条目的改、删、装（8.1、8.2）", () => {
  function withRemote() {
    const s = new CoreSim();
    const mid = createMachine(s);
    facts(s, mid);
    for (const e of s.pending("runtime.probe")) s.succeed(e);
    return { s, mid, codex: remoteRuntimeId("codex", mid), claude: remoteRuntimeId("claude", mid) };
  }
  const upd = (s: CoreSim, payload: Record<string, unknown>) => s.try("user", { type: "runtime.update", payload } as CommandBodyInput);

  it("能改启用开关、单价、remote（改了重新检测）；改名字、启动命令、模型接口、Claude 设置一律拒绝", () => {
    const { s, codex, claude } = withRemote();
    const r = upd(s, { runtimeId: codex, remote: { executable: "/opt/codex", configDir: "/data/ch", readUserSettings: null } });
    expect(r.ok && (r.result as { probing: boolean }).probing).toBe(true);
    expect(upd(s, { runtimeId: codex, name: "Codex@gpu1" }).ok).toBe(true);
    expect(upd(s, { runtimeId: codex, name: "别的名字" })).toMatchObject({ ok: false, code: "bad_request" });
    expect(upd(s, { runtimeId: codex, defaultModel: "gpt-x" })).toMatchObject({ ok: false, code: "bad_request" });
    expect(upd(s, { runtimeId: claude, claude: { auth: "subscription", configDir: null, executable: null } })).toMatchObject({ ok: false, code: "bad_request" });
    expect(upd(s, { runtimeId: claude, modelApi: { upstreamUrl: "https://api.anthropic.com", secretName: null, useProxy: true } })).toMatchObject({ ok: false, code: "bad_request" });
    // "读服务器上的用户设置"只有 Claude 有
    expect(upd(s, { runtimeId: codex, remote: { executable: null, configDir: null, readUserSettings: true } })).toMatchObject({ ok: false, code: "bad_request" });
    expect(upd(s, { runtimeId: claude, remote: { executable: null, configDir: null, readUserSettings: null } })).toMatchObject({ ok: false, code: "bad_request" });
    expect(upd(s, { runtimeId: claude, remote: { executable: null, configDir: "/data/claude", readUserSettings: false } }).ok).toBe(true);
    expect(upd(s, { runtimeId: codex, enabled: false }).ok).toBe(true);
  });

  it("本机条目不能设 remote", () => {
    const { s } = withRemote();
    s.run("runtime", { type: "runtime.ensure_builtin", payload: {} } as CommandBodyInput);
    expect(upd(s, { runtimeId: "rt:codex", remote: { executable: null, configDir: null, readUserSettings: null } })).toMatchObject({ ok: false, code: "bad_request" });
  });

  it("不能删（删服务器时一起删）；不能在本机装 SDK", () => {
    const { s, codex, claude } = withRemote();
    expect(s.try("user", { type: "runtime.delete", payload: { runtimeId: codex } } as CommandBodyInput)).toMatchObject({ ok: false, code: "forbidden" });
    expect(s.try("user", { type: "runtime.delete", payload: { runtimeId: claude } } as CommandBodyInput)).toMatchObject({ ok: false, code: "forbidden" });
    expect(s.try("user", { type: "runtime.install", payload: { runtimeId: claude } } as CommandBodyInput)).toMatchObject({ ok: false, code: "bad_request" });
    expect(s.get("agentRuntimes", codex)).toBeDefined();
  });
});
