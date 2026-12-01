// SPDX-License-Identifier: GPL-3.0-or-later
// W1：服务器上的检查和沙箱探测（m7-spec 6.6、8.3、8.4）。Host、助手的请求都是假的，不连任何机器，不调 codex。
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import posix from "node:path/posix";
import type { Machine, MachineFacts, ManagedChild, ProcessManager, SpawnSpec } from "@opendots/contracts";
import { afterEach, describe, expect, it } from "vitest";
import type { Host, HostDirent } from "../host/api.ts";
import { runSandboxed, REMOTE_DEADLINE_GRACE_MS } from "../workspace/sandbox.ts";
import { remoteDenyReadEntries } from "./deny-read.ts";
import { isMachineUnavailableError } from "./errors.ts";
import { probeRemoteSandbox, remoteCodexEnv, remoteNoSandboxText, remoteProxyEnv, remoteSandboxOptions } from "./sandbox.ts";

const MID = "mch_00000000-0000-7000-8000-000000000001";
const INSTANCE = "0123456789abcdef0123456789abcdef";
const OTHER = "fedcba9876543210fedcba9876543210";
const HOME = "/home/u";
const T = "2026-11-29T00:00:00.000Z";
const INST_DIR = `${HOME}/.opendots-remote/clients/${INSTANCE}`;

const prog = (p: string) => ({ path: p, version: "1.0.0" });

function facts(over: Partial<MachineFacts> = {}): MachineFacts {
  return {
    probedAt: T,
    os: "linux",
    arch: "x64",
    libc: "glibc",
    distro: { id: "ubuntu", idLike: [], prettyName: null },
    uid: 1000,
    home: HOME,
    shell: "/bin/bash",
    bootId: "00000000-0000-4000-8000-000000000000",
    machineIdHash: "a".repeat(64),
    programs: { node: prog("/usr/bin/node"), npm: null, git: prog("/usr/bin/git"), codex: prog("/opt/codex/bin/codex"), claude: null, bwrap: null },
    codexHome: null,
    claudeSdk: null,
    systemdUser: true,
    cgroupV2: true,
    isolation: null,
    sandbox: { state: "ok" },
    diskFreeBytes: null,
    env: { PATH: "/usr/bin:/bin", HOME, LANG: "en_US.UTF-8", names: ["PATH", "HOME", "LANG", "AWS_SECRET_ACCESS_KEY"] },
    proxy: { https: null, http: null, all: null, noProxySet: false },
    ...over,
  } as MachineFacts;
}

function machine(over: Partial<Machine> = {}): Machine {
  return {
    id: MID,
    name: "gpu-1",
    sshAlias: "gpu-1",
    port: null,
    singleUserAck: true,
    enabled: true,
    hostKeys: [],
    pendingHostKeys: null,
    link: { state: "ready", reason: null, since: T },
    lastReadyAt: T,
    facts: facts(),
    identity: null,
    pendingIdentity: null,
    pendingCleanup: null,
    settings: { paths: {}, proxy: {}, inheritEnv: [], maxConcurrentHostAgents: 1 },
    createdAt: T,
    updatedAt: T,
    ...over,
  } as Machine;
}

/** 假的服务器 Host：fs.list、fs.listChecked 按表回（表里没有的当目录不在），mkdirp、removeManaged 记下来。`/broken` 列不了；truncated 里的只列了一部分。 */
function fakeHost(listing: Record<string, HostDirent[]> = {}, truncated: readonly string[] = []) {
  const calls: string[] = [];
  const host = {
    kind: "remote",
    machineId: MID,
    platform: "linux",
    pathApi: posix,
    exec: () => {
      throw new Error("不该跑 git");
    },
    fs: {
      list: async (dir: string) => {
        calls.push(`list ${dir}`);
        if (dir === "/broken") throw new Error("EACCES");
        return listing[dir] ?? [];
      },
      listChecked: async (dir: string) => {
        calls.push(`list ${dir}`);
        if (dir === "/broken") throw new Error("EACCES");
        const entries = listing[dir];
        return entries === undefined ? null : { entries, truncated: truncated.includes(dir) };
      },
      // 服务器上什么都解析不了（都当不存在）：清单照列，控制套接字一个不加
      realpathBatch: async (paths: readonly string[]) => paths.map(() => null),
      mkdirp: async (dir: string) => void calls.push(`mkdirp ${dir}`),
      removeManaged: async (p: string) => void calls.push(`rm ${p}`),
    },
    env: { PATH: "/usr/bin:/bin", HOME, LANG: "en_US.UTF-8" },
    dirs: { tmp: `${INST_DIR}/tmp`, worktrees: `${INST_DIR}/worktrees`, emptyHooks: `${INST_DIR}/empty-hooks`, neutralCwd: () => INST_DIR },
    worktree: null,
  } as unknown as Host;
  return { host, calls };
}

const file = (name: string): HostDirent => ({ name, type: "file" }) as HostDirent;
const dir = (name: string): HostDirent => ({ name, type: "dir" }) as HostDirent;

describe("服务器上的拒绝读取清单（8.4）", () => {
  it("凭据按服务器的 home 列；Claude 配置目录、CODEX_HOME 的凭据和现有的 sqlite、助手自己的文件、别的实例都列上；不列本机的东西", async () => {
    const { host } = fakeHost({
      [`${HOME}/.codex`]: [file("state_5.sqlite"), file("logs_1.sqlite-wal"), file("config.toml"), dir("sessions")],
      [INST_DIR]: [file("helper.lock"), file("helper.sock"), dir("tmp"), file("instance.json")],
      [`${HOME}/.opendots-remote/clients`]: [dir(INSTANCE), dir(OTHER), file("stray.txt")],
    });
    const list = await remoteDenyReadEntries({ facts: facts(), host, instanceId: INSTANCE });
    for (const p of [
      `${HOME}/.ssh`,
      `${HOME}/.aws`,
      `${HOME}/.config/gh`,
      `${HOME}/.git-credentials`,
      `${HOME}/.claude`,
      `${HOME}/.codex/auth.json`,
      `${HOME}/.codex/sessions`,
      `${HOME}/.codex/archived_sessions`,
      `${HOME}/.codex/state_5.sqlite`,
      `${HOME}/.codex/logs_1.sqlite-wal`,
      `${INST_DIR}/runs`,
      `${INST_DIR}/instance.json`,
      `${INST_DIR}/helper.lock`,
      `${INST_DIR}/helper.pid`,
      `${INST_DIR}/helper.sock`,
      `${HOME}/.opendots-remote/clients/${OTHER}`,
    ]) {
      expect(list).toContain(p);
    }
    expect(list).not.toContain(`${HOME}/.codex/config.toml`);
    expect(list).not.toContain(`${HOME}/.opendots-remote/clients/${INSTANCE}`);
    expect(list).not.toContain(`${HOME}/.opendots-remote/clients/stray.txt`);
    // 都是服务器上的绝对路径，没有重复；没有本机的数据目录、Windows 的条目
    expect(list.every((p) => p.startsWith(`${HOME}/`))).toBe(true);
    expect(new Set(list).size).toBe(list.length);
  });

  it("CODEX_HOME、Claude 配置目录按设置的来；不在的目录当没有，CODEX_HOME 列不出来时整个拒绝", async () => {
    const { host } = fakeHost();
    const list = await remoteDenyReadEntries({ facts: facts({ codexHome: "/broken" }), host, instanceId: INSTANCE, claudeConfigDir: "/data/claude-cfg" });
    expect(list).toContain("/broken/auth.json");
    expect(list).toContain("/broken");
    expect(list).toContain("/data/claude-cfg");
    expect(list).not.toContain(`${HOME}/.claude`);
  });

  it("Codex 条目填了配置目录：按条目的 CODEX_HOME 拒绝（和 Codex Agent 一样），默认位置和探测到的 CODEX_HOME 的 auth.json 照样拒绝", async () => {
    const { host } = fakeHost({ "/data/ch": [file("state_5.sqlite"), file("config.toml")] });
    const list = await remoteDenyReadEntries({ facts: facts({ codexHome: "/env/ch" }), host, instanceId: INSTANCE, codexHome: "/data/ch" });
    for (const p of ["/data/ch/auth.json", "/data/ch/sessions", "/data/ch/archived_sessions", "/data/ch/state_5.sqlite", `${HOME}/.codex/auth.json`, "/env/ch/auth.json"]) {
      expect(list).toContain(p);
    }
    expect(list).not.toContain("/data/ch");
    expect(list).not.toContain("/data/ch/config.toml");
  });

  it("CODEX_HOME 列不全（超过 1000 个只给了一部分）：整个拒绝；目录不在的不加", async () => {
    const { host } = fakeHost({ "/data/ch": [file("a.sqlite")] }, ["/data/ch"]);
    const list = await remoteDenyReadEntries({ facts: facts(), host, instanceId: INSTANCE, codexHome: "/data/ch" });
    expect(list).toContain("/data/ch");
    const gone = await remoteDenyReadEntries({ facts: facts(), host: fakeHost().host, instanceId: INSTANCE, codexHome: "/data/ch" });
    expect(gone).not.toContain("/data/ch");
    expect(gone).toContain("/data/ch/auth.json");
  });

  it("clients/ 列不出来、列不全：抛出去（失败时关上），不悄悄漏掉别的实例的目录", async () => {
    const clients = `${HOME}/.opendots-remote/clients`;
    const broken = fakeHost();
    (broken.host.fs as { listChecked: (d: string) => Promise<unknown> }).listChecked = async (d: string) => {
      if (d === clients) throw new Error("EACCES");
      return null;
    };
    await expect(remoteDenyReadEntries({ facts: facts(), host: broken.host, instanceId: INSTANCE })).rejects.toThrow("EACCES");
    const many = fakeHost({ [clients]: [dir(INSTANCE)] }, [clients]);
    await expect(remoteDenyReadEntries({ facts: facts(), host: many.host, instanceId: INSTANCE })).rejects.toThrow("列不全");
    // 项目检查的沙箱参数也就算不出来，一条命令都不跑
    await expect(remoteSandboxOptions({ machine: machine({ facts: facts({ sandbox: { state: "ok" } }) }), host: many.host, instanceId: INSTANCE })).rejects.toThrow("列不全");
  });

  it("没有 fs.listChecked 的 Host（会吞错的 fs.list）不收", async () => {
    const { host } = fakeHost();
    delete (host.fs as { listChecked?: unknown }).listChecked;
    await expect(remoteDenyReadEntries({ facts: facts(), host, instanceId: INSTANCE })).rejects.toThrow("listChecked");
  });
});

describe("服务器上的沙箱参数（6.6）", () => {
  it("还没连上过、沙箱还没探测完：推迟（MachineUnavailableError），不跑", async () => {
    const { host } = fakeHost();
    for (const m of [machine({ facts: null }), machine({ facts: facts({ sandbox: null }) })]) {
      const e = await remoteSandboxOptions({ machine: m, host, instanceId: INSTANCE }).catch((x: unknown) => x);
      expect(isMachineUnavailableError(e)).toBe(true);
    }
  });

  it("沙箱能用：服务器上的 codex、私有临时目录、服务器的环境、拒绝读取清单、这台机器；设置里的 codex 优先", async () => {
    const { host } = fakeHost();
    const o = await remoteSandboxOptions({ machine: machine({ settings: { paths: { codex: "/srv/codex" }, proxy: {}, inheritEnv: [], maxConcurrentHostAgents: 1 } as Machine["settings"] }), host, instanceId: INSTANCE });
    expect(o.noSandbox).toBeUndefined();
    expect(o).toMatchObject({ codexBinary: "/srv/codex", machine: { kind: "remote", machineId: MID }, platform: "linux", tmpRoot: `${INST_DIR}/tmp`, codexHome: null, networkEnv: {} });
    expect(o.host).toBe(host);
    expect(o.denyRead).toContain(`${HOME}/.ssh`);
    expect(o.hostEnv).toMatchObject({ PATH: "/usr/bin:/bin", HOME });
    const o2 = await remoteSandboxOptions({ machine: machine(), host, instanceId: INSTANCE });
    expect(o2.codexBinary).toBe("/opt/codex/bin/codex");
  });

  it("探测没过、没装 codex：走没有沙箱的路，文字写明是哪台服务器、为什么", async () => {
    const { host } = fakeHost();
    const o = await remoteSandboxOptions({ machine: machine({ facts: facts({ sandbox: { state: "unavailable", reason: "bwrap: setting up uid map: Permission denied" } }) }), host, instanceId: INSTANCE });
    expect(o.noSandbox).toBe(true);
    expect(o.noSandboxText?.note).toBe("跳过：没有沙箱（服务器 gpu-1 上 Codex 的沙箱用不了（bwrap: setting up uid map: Permission denied），项目检查和初始化命令要在 codex sandbox 里跑）");
    expect(o.noSandboxText?.initMessage).toContain("没有跑初始化命令，需要的依赖自己装（服务器 gpu-1 上 Codex 的沙箱用不了");
    const f = facts();
    const noCodex = await remoteSandboxOptions({ machine: machine({ facts: { ...f, programs: { ...f.programs, codex: null } } }), host, instanceId: INSTANCE });
    expect(noCodex.noSandbox).toBe(true);
    expect(noCodex.noSandboxText?.note).toContain("没有找到 codex");
  });

  it("代理只用机器设置里的，NO_PROXY 并上回环地址；codex 的环境挑最少的，LANG 缺了补 C.UTF-8", () => {
    expect(remoteProxyEnv(machine())).toEqual({});
    const env = remoteProxyEnv(machine({ settings: { paths: {}, proxy: { https: "http://p:3128", noProxy: "corp" }, inheritEnv: [], maxConcurrentHostAgents: 1 } as Machine["settings"] }));
    expect(env).toMatchObject({ HTTPS_PROXY: "http://p:3128", https_proxy: "http://p:3128" });
    expect(env.NO_PROXY).toContain("corp");
    expect(env.NO_PROXY).toContain("127.0.0.1");
    expect(remoteCodexEnv({ PATH: "/bin", HOME, SECRET: "x" }, "/c")).toEqual({ PATH: "/bin", HOME, LANG: "C.UTF-8", CODEX_HOME: "/c" });
    expect(remoteNoSandboxText("a", "").note).toBe("跳过：没有沙箱（服务器 a 上 Codex 的沙箱用不了，项目检查和初始化命令要在 codex sandbox 里跑）");
  });
});

describe("沙箱探测（8.3）", () => {
  it("缺 codex、node、git：直接算没过，不发请求", async () => {
    const { host } = fakeHost();
    const sent: unknown[] = [];
    const request = async (op: string, p: unknown) => (sent.push([op, p]), { ok: true, message: null });
    const f = facts();
    for (const [k, want] of [
      ["codex", "没有找到 codex"],
      ["node", "没有找到 node，没法探测"],
      ["git", "没有找到 git，没法探测"],
    ] as const) {
      const m = machine({ facts: { ...f, programs: { ...f.programs, [k]: null } } });
      expect(await probeRemoteSandbox({ machine: m, host, instanceId: INSTANCE, request })).toEqual({ state: "unavailable", reason: want });
    }
    expect(sent).toEqual([]);
  });

  it("发 sandbox.probe：服务器上的 codex、node、git，服务器的环境、拒绝读取清单；结果按 schema 校验，原因脱敏", async () => {
    const { host } = fakeHost();
    const sent: [string, Record<string, unknown>][] = [];
    let reply: unknown = { ok: true, message: null };
    const request = async (op: string, p: unknown) => (sent.push([op, p as Record<string, unknown>]), reply);
    const d = { machine: machine(), host, instanceId: INSTANCE, request, timeoutMs: 5_000, redactText: (s: string) => s.replace("sk-secret", "[已隐藏]") };
    expect(await probeRemoteSandbox(d)).toEqual({ state: "ok" });
    expect(sent[0]![0]).toBe("sandbox.probe");
    expect(sent[0]![1]).toMatchObject({ codex: "/opt/codex/bin/codex", node: "/usr/bin/node", git: "/usr/bin/git", timeoutMs: 5_000, env: { PATH: "/usr/bin:/bin", HOME, LANG: "en_US.UTF-8" } });
    expect(sent[0]![1].env).not.toHaveProperty("AWS_SECRET_ACCESS_KEY");
    expect(sent[0]![1].denyRead).toContain(`${HOME}/.ssh`);
    reply = { ok: false, message: "  能写 .git sk-secret " };
    expect(await probeRemoteSandbox(d)).toEqual({ state: "unavailable", reason: "能写 .git [已隐藏]" });
    // 助手不可信：对不上的回复抛错，不当成过了
    reply = { ok: true, message: "随便" };
    await expect(probeRemoteSandbox(d)).rejects.toThrow();
    reply = { ok: "yes" };
    await expect(probeRemoteSandbox(d)).rejects.toThrow();
  });

  it("Codex 条目填了配置目录：探测和检查的 CODEX_HOME、拒绝读取清单都按它（A2 复核第 1 条）", async () => {
    const { host } = fakeHost({ "/data/ch": [file("state_5.sqlite")] });
    const sent: Record<string, unknown>[] = [];
    const request = async (_op: string, p: unknown) => (sent.push(p as Record<string, unknown>), { ok: true, message: null });
    await probeRemoteSandbox({ machine: machine(), host, instanceId: INSTANCE, request, codexHome: "/data/ch" });
    expect(sent[0]!.env).toMatchObject({ CODEX_HOME: "/data/ch" });
    expect(sent[0]!.denyRead).toEqual(expect.arrayContaining(["/data/ch/auth.json", "/data/ch/sessions", "/data/ch/state_5.sqlite", `${HOME}/.codex/auth.json`]));
    const o = await remoteSandboxOptions({ machine: machine(), host, instanceId: INSTANCE, codexHome: "/data/ch" });
    expect(o.codexHome).toBe("/data/ch");
    expect(o.denyRead).toEqual(expect.arrayContaining(["/data/ch/auth.json", "/data/ch/sessions", "/data/ch/state_5.sqlite"]));
  });
});

describe("服务器上跑沙箱命令（6.6）", () => {
  const dirs: string[] = [];
  afterEach(() => {
    for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
  });

  it("SpawnSpec.machine 是这台服务器，时限另带给助手（多 5 秒），私有临时目录经 host.fs 建、删；没给 Host 不跑", async () => {
    const local = mkdtempSync(path.join(tmpdir(), "odr-w1-"));
    dirs.push(local);
    const { host, calls } = fakeHost();
    const specs: SpawnSpec[] = [];
    const pm: ProcessManager = {
      async spawn(s): Promise<ManagedChild> {
        specs.push(s);
        return { processId: "prc_r", pid: 1, write() {}, closeStdin() {}, onStdout() {}, onStderr() {}, exited: Promise.resolve({ code: 0, signal: null }) };
      },
      async terminate() {},
    };
    const tmp = `${INST_DIR}/tmp/runs/chk_1-0`;
    const base = {
      cwd: "/home/u/proj",
      commandLine: "make test",
      preset: "workspace_write" as const,
      network: false,
      denyRead: [`${HOME}/.ssh`],
      timeoutMs: 60_000,
      processes: pm,
      owner: { kind: "check_run" as const, id: "chk_1" },
      agentId: null,
      outputFile: path.join(local, "out", "1.log"),
      tmpDir: tmp,
      platform: "linux" as const,
      codexBinary: "/opt/codex/bin/codex",
      hostEnv: { PATH: "/usr/bin", HOME, LANG: "C.UTF-8" },
      machine: { kind: "remote" as const, machineId: MID },
    };
    const r = await runSandboxed({ ...base, host });
    expect(r.status).toBe("passed");
    expect(specs[0]).toMatchObject({ machine: { kind: "remote", machineId: MID }, command: "/opt/codex/bin/codex", cwd: "/home/u/proj", deadlineMs: 60_000 + REMOTE_DEADLINE_GRACE_MS });
    expect(specs[0]!.env).toEqual({ PATH: "/usr/bin", HOME, LANG: "C.UTF-8", TMPDIR: tmp });
    expect(specs[0]!.args).toContain("sh");
    expect(calls).toEqual([`rm ${tmp}`, `mkdirp ${tmp}`, `rm ${tmp}`]);
    // 没给 Host（或者给的是别的机器的）：不跑，更不在本机跑
    await expect(runSandboxed(base)).rejects.toThrow(/Host/);
    await expect(runSandboxed({ ...base, host: { ...host, machineId: "mch_other" } as Host })).rejects.toThrow(/Host/);
    expect(specs.length).toBe(1);
    // 本机的照旧不带 deadlineMs
    await runSandboxed({ ...base, machine: { kind: "local" }, tmpDir: null, cwd: local });
    expect(specs[1]).not.toHaveProperty("deadlineMs");
    expect(specs[1]!.machine).toEqual({ kind: "local" });
  });
});
