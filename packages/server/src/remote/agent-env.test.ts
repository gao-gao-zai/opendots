// SPDX-License-Identifier: GPL-3.0-or-later
// 服务器上的进程的环境、拒绝读取、程序路径（m7-spec 8.4、9.1，A1 块）：全按服务器的事实和机器设置算，不拿本机的。
import type { MachineFacts, MachineSettingsInput } from "@opendots/contracts";
import { describe, expect, it } from "vitest";
import { fx } from "../store/fixtures.ts";
import { SAMPLE_HOME as HOME, sampleFacts } from "./test-fixtures.ts";
import { MachineUnavailableError } from "./errors.ts";
import {
  hasMachineProxy,
  machineProxyEnv,
  remoteBaseEnv,
  remoteCodexAgentEnv,
  remoteCodexAgentInheritEnv,
  remoteCodexAppServerEnv,
  remoteCodexBinary,
  remoteCodexHome,
  remoteDenyRead,
  remoteInheritEnv,
  remoteProbeCwd,
  REMOTE_PROXY_VARS,
  type RemoteDirEntry,
} from "./agent-env.ts";
import { remoteDenyReadEntries } from "./deny-read.ts";

const INST = "0123456789abcdef0123456789abcdef";
const OTHER = "fedcba9876543210fedcba9876543210";

const machine = (settings: MachineSettingsInput = {}, facts: MachineFacts | null = sampleFacts()) => fx.machine({ settings, facts });

describe("remote/agent-env：环境（8.4、9.1）", () => {
  it("基本变量只来自服务器的事实：LANG 没有时 C.UTF-8，不带本机的任何变量", () => {
    const env = remoteBaseEnv(sampleFacts());
    expect(env).toEqual({ HOME, PATH: "/usr/local/bin:/usr/bin:/bin", USER: "alice", LOGNAME: "alice", SHELL: "/bin/bash", LANG: "C.UTF-8" });
    expect(remoteBaseEnv(sampleFacts({ env: { HOME, LANG: "zh_CN.UTF-8", names: [] } }))).toEqual({ HOME, LANG: "zh_CN.UTF-8", SHELL: "/bin/bash" });
  });

  it("机器设置里没填代理：app-server 的环境只放带回环地址的 NO_PROXY，代理变量名交给助手从登录环境填", () => {
    const m = machine({ inheritEnv: ["CUDA_HOME"] });
    expect(hasMachineProxy(m)).toBe(false);
    const env = remoteCodexAppServerEnv(m, m.facts!);
    expect(env.NO_PROXY).toBe("127.0.0.1,localhost,::1");
    expect(env.no_proxy).toBe("127.0.0.1,localhost,::1");
    expect(env.HTTPS_PROXY).toBeUndefined();
    const inherit = remoteInheritEnv(m, { network: true });
    expect(inherit.names).toEqual([...new Set(["CUDA_HOME", ...REMOTE_PROXY_VARS])].sort());
    expect(inherit.prefixes).toEqual([]);
    // 不联网的不继承代理
    expect(remoteInheritEnv(m, { network: false }).names).toEqual(["CUDA_HOME"]);
    // Agent 的命令里本机不知道代理的值：不补值，只给名字，命令从 app-server 的环境里带（A1 那条）
    expect(remoteCodexAgentEnv(m, true)).toEqual({});
    expect(remoteCodexAgentInheritEnv(m, true)).toEqual([...REMOTE_PROXY_VARS]);
    // 命令要带的名字，app-server 都继承了（值由助手填）
    for (const n of remoteCodexAgentInheritEnv(m, true)) expect(inherit.names).toContain(n);
    // 断网的不带
    expect(remoteCodexAgentInheritEnv(m, false)).toEqual([]);
  });

  it("以前存下的保留名字（CODEX_HOME、CLAUDE_CONFIG_DIR、XDG_CONFIG_HOME）不继承：配置目录不会被登录环境换掉", () => {
    const m = machine({ inheritEnv: ["CUDA_HOME", "CODEX_HOME", "CLAUDE_CONFIG_DIR", "XDG_CONFIG_HOME"] });
    expect(remoteInheritEnv(m, { network: false }).names).toEqual(["CUDA_HOME"]);
    expect(remoteInheritEnv(m, { network: true, prefixes: ["CLAUDE_CODE_"] }).names).not.toContain("CLAUDE_CONFIG_DIR");
  });

  it("机器设置里填了代理：本机拼上（大小写都有、NO_PROXY 带回环地址），不再继承服务器环境里的代理", () => {
    const m = machine({ proxy: { https: "http://proxy:3128", noProxy: "corp.lan,localhost" } });
    expect(hasMachineProxy(m)).toBe(true);
    expect(machineProxyEnv(m)).toEqual({
      HTTPS_PROXY: "http://proxy:3128",
      https_proxy: "http://proxy:3128",
      NO_PROXY: "127.0.0.1,localhost,::1,corp.lan",
      no_proxy: "127.0.0.1,localhost,::1,corp.lan",
    });
    expect(remoteCodexAppServerEnv(m, m.facts!)).toMatchObject({ HTTPS_PROXY: "http://proxy:3128", NO_PROXY: "127.0.0.1,localhost,::1,corp.lan", HOME });
    expect(remoteInheritEnv(m, { network: true }).names).toEqual([]);
    expect(remoteCodexAgentEnv(m, true)).toMatchObject({ HTTPS_PROXY: "http://proxy:3128" });
    expect(remoteCodexAgentEnv(m, false)).toEqual({});
    // 填了代理：值本机拼进 set，不再从 app-server 的环境里带
    expect(remoteCodexAgentInheritEnv(m, true)).toEqual([]);
    // 只填 NO_PROXY 不算填了代理
    expect(hasMachineProxy(machine({ proxy: { noProxy: "x" } }))).toBe(false);
  });
});

describe("remote/agent-env：程序和目录", () => {
  it("codex：条目的 → 机器设置的 → 探测到的 → codex；CODEX_HOME：条目的 → 探测到的 → null", () => {
    const remote = (executable: string | null, configDir: string | null) => ({ remote: { executable, configDir, readUserSettings: null } });
    expect(remoteCodexBinary(machine(), null)).toBe("/usr/local/bin/codex");
    expect(remoteCodexBinary(machine({ paths: { codex: "/opt/codex" } }), null)).toBe("/opt/codex");
    expect(remoteCodexBinary(machine({ paths: { codex: "/opt/codex" } }), remote("/srv/codex", null))).toBe("/srv/codex");
    expect(remoteCodexBinary(machine({}, sampleFacts({ programs: { ...sampleFacts().programs, codex: null } })), null)).toBe("codex");
    expect(remoteCodexHome(machine(), null)).toBeNull();
    expect(remoteCodexHome(machine({}, sampleFacts({ codexHome: "/data/codex" })), null)).toBe("/data/codex");
    expect(remoteCodexHome(machine({}, sampleFacts({ codexHome: "/data/codex" })), remote(null, "/srv/ch"))).toBe("/srv/ch");
    expect(remoteProbeCwd(HOME, INST)).toBe(`${HOME}/.opendots-remote/clients/${INST}/tmp`);
  });
});

describe("remote/agent-env：拒绝读取清单（8.4）", () => {
  /** 服务器上什么都解析不了（都当不存在）：清单照列，控制套接字一个不加。 */
  const noReal = async (ps: readonly string[]) => ps.map(() => null);
  const noStat = async (ps: readonly string[]) => ps.map(() => null);
  const lister = (dirs: Record<string, RemoteDirEntry[]>) => {
    const asked: string[] = [];
    return { asked, list: async (dir: string) => (asked.push(dir), dirs[dir] ?? null) };
  };

  it("home 下的凭据、Claude 配置目录、CODEX_HOME 的凭据和现有的 sqlite、助手自己的文件、别的实例的目录", async () => {
    const clients = `${HOME}/.opendots-remote/clients`;
    const l = lister({
      [`${HOME}/.codex`]: [
        { name: "state_5.sqlite", type: "file" },
        { name: "state_5.sqlite-wal", type: "file" },
        { name: "config.toml", type: "file" },
        { name: "logs.sqlite", type: "dir" },
      ],
      [clients]: [
        { name: INST, type: "dir" },
        { name: OTHER, type: "dir" },
        { name: "stray.txt", type: "file" },
      ],
      [`${clients}/${INST}`]: [
        { name: "helper.sock", type: "other" },
        { name: "worktrees", type: "dir" },
      ],
    });
    const out = await remoteDenyRead({ home: HOME, instanceId: INST, codexHome: null, claudeConfigDir: null, list: l.list, uid: 1000, realpath: noReal, lstat: noStat });
    expect(l.asked.sort()).toEqual([`${HOME}/.codex`, clients, `${clients}/${INST}`, "/run/systemd", "/tmp"].sort());
    for (const p of [
      `${HOME}/.ssh`,
      `${HOME}/.aws`,
      `${HOME}/.config/gh`,
      `${HOME}/.git-credentials`,
      `${HOME}/.claude`,
      // Claude 的全局配置（MCP 的令牌、可能的 primaryApiKey），不在 ~/.claude 里（A2 复核第 4 条）
      `${HOME}/.claude.json`,
      `${HOME}/.codex/auth.json`,
      `${HOME}/.codex/sessions`,
      `${HOME}/.codex/archived_sessions`,
      `${HOME}/.codex/state_5.sqlite`,
      `${HOME}/.codex/state_5.sqlite-wal`,
      `${clients}/${INST}/runs`,
      `${clients}/${INST}/helper.lock`,
      `${clients}/${INST}/helper.pid`,
      `${clients}/${INST}/helper.sock`,
      `${clients}/${INST}/instance.json`,
      `${clients}/${OTHER}`,
    ]) {
      expect(out).toContain(p);
    }
    // 自己的实例目录（worktree 在里面）、config.toml、目录不拒绝
    expect(out).not.toContain(`${clients}/${INST}`);
    expect(out).not.toContain(`${clients}/stray.txt`);
    expect(new Set(out).size).toBe(out.length);
    expect(out).not.toContain(`${HOME}/.codex/config.toml`);
    expect(out).not.toContain(`${HOME}/.codex/logs.sqlite`);
    // 本机的路径一条都没有
    expect(out.every((p) => p.startsWith(`${HOME}/`))).toBe(true);
  });

  it("条目设置了配置目录：CODEX_HOME、Claude 的配置目录照它；目录不在（null）就不列", async () => {
    const out = await remoteDenyRead({ home: HOME, instanceId: INST, codexHome: "/data/ch", claudeConfigDir: "/data/claude", list: async () => null, uid: 1000, realpath: noReal, lstat: noStat });
    expect(out).toContain("/data/ch/auth.json");
    expect(out).toContain("/data/claude");
    // 照本机清单：条目换了配置目录，默认位置的登录凭据、home 下的全局配置照样拒绝（服务器上原来用 ~/.claude 登录过的）
    expect(out).toContain(`${HOME}/.claude/.credentials.json`);
    expect(out).toContain(`${HOME}/.claude.json`);
    expect(out).not.toContain(`${HOME}/.claude`);
    // Codex 同理（A2 复核第 2 条）：条目换了 CODEX_HOME，~/.codex 里原来的登录凭据照样拒绝
    expect(out).toContain(`${HOME}/.codex/auth.json`);
    expect(out).not.toContain(`${HOME}/.codex`);
  });

  it("项目检查、沙箱探测用的 remoteDenyReadEntries 和 Codex Agent 用的是同一份清单", async () => {
    const clients = `${HOME}/.opendots-remote/clients`;
    const dirs: Record<string, RemoteDirEntry[]> = {
      [`${HOME}/.codex`]: [{ name: "state_5.sqlite", type: "file" }],
      [clients]: [
        { name: INST, type: "dir" },
        { name: OTHER, type: "symlink" },
      ],
      [`${clients}/${INST}`]: [{ name: "helper.sock", type: "other" }],
    };
    const host = {
      fs: {
        listChecked: async (dir: string) => {
          const d = dirs[dir];
          return d ? { entries: d, truncated: false } : null;
        },
        realpathBatch: noReal,
        statBatch: async (ps: readonly string[]) => ps.map(() => null),
      },
    } as unknown as Parameters<typeof remoteDenyReadEntries>[0]["host"];
    for (const claudeConfigDir of [null, "/data/claude"]) {
      const a = await remoteDenyReadEntries({ facts: { home: HOME, codexHome: null, uid: 1000 }, host, instanceId: INST, claudeConfigDir });
      const b = await remoteDenyRead({ home: HOME, instanceId: INST, codexHome: null, claudeConfigDir, list: async (dir) => dirs[dir] ?? null, uid: 1000, realpath: noReal, lstat: noStat });
      expect(a).toEqual(b);
    }
    // Codex 条目填了配置目录（A2 复核第 1 条）：两条路都按条目的 CODEX_HOME，探测到的 CODEX_HOME 的 auth.json 照样拒绝
    dirs["/data/ch"] = [{ name: "logs_2.sqlite", type: "file" }];
    const a = await remoteDenyReadEntries({ facts: { home: HOME, codexHome: "/env/ch", uid: 1000 }, host, instanceId: INST, codexHome: "/data/ch" });
    const b = await remoteDenyRead({ home: HOME, instanceId: INST, codexHome: "/data/ch", claudeConfigDir: null, otherCodexHomes: ["/env/ch"], list: async (dir) => dirs[dir] ?? null, uid: 1000, realpath: noReal, lstat: noStat });
    expect(a).toEqual(b);
    expect(a).toEqual(expect.arrayContaining(["/data/ch/auth.json", "/data/ch/logs_2.sqlite", "/env/ch/auth.json", `${HOME}/.codex/auth.json`]));
    expect(a).not.toContain(`${HOME}/.codex/state_5.sqlite`);
  });

  /**
   * 假的服务器文件系统：/var/run 链到 /run（固定的系统链接）；nodes 是不跟随符号链接看到的样子（套接字报 "other"）。
   * realpath 只解析上级目录这一层的链接（测试里只有 /var/run），记下问过哪些路径。
   */
  const fakeServerFs = (nodes: Record<string, RemoteDirEntry["type"]>) => {
    const askedReal: string[] = [];
    const askedStat: string[] = [];
    const dirs = new Set(["/", "/run", "/tmp", "/var", "/var/lib", "/var/snap", "/run/dbus", "/run/systemd", "/run/user", "/run/udev", "/run/podman"]);
    const fix = (p: string) => (p === "/var/run" || p.startsWith("/var/run/") ? `/run${p.slice("/var/run".length)}` : p);
    return {
      askedReal,
      askedStat,
      realpath: async (ps: readonly string[]) => (askedReal.push(...ps), ps.map((p) => (dirs.has(fix(p)) || (nodes[fix(p)] !== undefined && nodes[fix(p)] !== "symlink") ? fix(p) : null))),
      lstat: async (ps: readonly string[]) => (askedStat.push(...ps), ps.map((p) => nodes[p] ?? null)),
    };
  };

  it("控制套接字（联网的沙箱放开了 AF_UNIX）：只加服务器上存在的真套接字、真目录，上级目录换成真实路径；uid 0 整个 /run/user", async () => {
    const f = fakeServerFs({
      "/run/dbus/system_bus_socket": "other",
      "/run/systemd/private": "other",
      "/run/docker.sock": "other",
      "/run/systemd/io.systemd.sysext": "other",
      "/run/user": "dir",
      "/run/user/1000": "dir",
      "/tmp/ssh-XyZ": "dir",
      "/run/containerd": "dir",
      "/run/nri": "dir",
      "/run/cri-dockerd.sock": "other",
      "/run/udev/control": "other",
    });
    const dirs: Record<string, RemoteDirEntry[]> = {
      "/run/systemd": [
        { name: "io.systemd.sysext", type: "other" },
        { name: "resolve", type: "dir" },
      ],
      "/tmp": [{ name: "ssh-XyZ", type: "dir" }],
    };
    const prefixes: Record<string, string | undefined> = {};
    const list = async (d: string, o?: { prefix?: string }) => ((prefixes[d] = o?.prefix), dirs[d] ?? null);
    const out = await remoteDenyRead({ home: HOME, instanceId: INST, codexHome: null, claudeConfigDir: null, list, uid: 1000, realpath: f.realpath, lstat: f.lstat });
    // /tmp、/run/systemd 让助手按前缀筛了再列（/tmp 常有上万个条目）
    expect(prefixes).toMatchObject({ "/tmp": "ssh-", "/run/systemd": "io.systemd." });
    const sockets = out.filter((p) => !p.startsWith(`${HOME}/`));
    expect(sockets).toEqual([
      "/run/dbus/system_bus_socket",
      "/run/systemd/private",
      "/run/docker.sock",
      "/run/cri-dockerd.sock",
      "/run/udev/control",
      "/run/containerd",
      "/run/nri",
      "/run/user/1000",
      "/run/systemd/io.systemd.sysext",
      "/tmp/ssh-XyZ",
    ]);
    // 候选本身不经 realpath（最后一级不跟随），只问上级目录
    expect(f.askedReal).not.toContain("/run/docker.sock");
    expect(f.askedReal).toContain("/var/run");
    // 不存在的（podman……）不加，整个 /run/systemd 不拒绝
    expect(out).not.toContain("/run/podman/podman.sock");
    expect(out).not.toContain("/run/systemd");
    const root = await remoteDenyRead({ home: HOME, instanceId: INST, codexHome: null, claudeConfigDir: null, list, uid: 0, realpath: f.realpath, lstat: f.lstat });
    expect(root).toContain("/run/user");
    expect(root).not.toContain("/run/user/1000");
  });

  it("控制套接字的候选是符号链接（/tmp 谁都能写：ln -s /usr /tmp/.X11-unix）：不跟随，不加 /usr，记警告；类型不对的也去掉", async () => {
    const f = fakeServerFs({ "/tmp/.X11-unix": "symlink", "/run/docker.sock": "dir", "/run/libvirt": "other", "/tmp/ssh-evil": "symlink" });
    const warns: unknown[] = [];
    const out = await remoteDenyRead({
      home: HOME,
      instanceId: INST,
      codexHome: null,
      claudeConfigDir: null,
      list: async (d) => (d === "/tmp" ? [{ name: "ssh-evil", type: "dir" }] : null),
      uid: 1000,
      realpath: f.realpath,
      lstat: f.lstat,
      warn: (_m, meta) => void warns.push(meta),
    });
    for (const p of ["/usr", "/tmp/.X11-unix", "/run/docker.sock", "/run/libvirt", "/tmp/ssh-evil"]) expect(out).not.toContain(p);
    expect(warns).toEqual(
      expect.arrayContaining([
        { path: "/tmp/.X11-unix", real: "/tmp/.X11-unix", why: "是符号链接，不跟随" },
        { path: "/run/docker.sock", real: "/run/docker.sock", why: "不是套接字" },
        { path: "/run/libvirt", real: "/run/libvirt", why: "不是目录" },
        { path: "/tmp/ssh-evil", real: "/tmp/ssh-evil", why: "是符号链接，不跟随" },
      ]),
    );
  });

  it("/run/systemd、/tmp 列不出来的当没有（记警告），断线照样抛", async () => {
    const warns: string[] = [];
    const list = async (d: string) => {
      if (d === "/tmp") throw new Error("条目太多，列不全");
      return null;
    };
    const out = await remoteDenyRead({ home: HOME, instanceId: INST, codexHome: null, claudeConfigDir: null, list, uid: 1000, realpath: noReal, lstat: noStat, warn: (m) => void warns.push(m) });
    expect(out).toContain(`${HOME}/.ssh`);
    expect(warns.some((w) => w.includes("/tmp"))).toBe(true);
    const down = async (d: string) => {
      if (d === "/run/systemd") throw new MachineUnavailableError("m1", "断了");
      return null;
    };
    await expect(remoteDenyRead({ home: HOME, instanceId: INST, codexHome: null, claudeConfigDir: null, list: down, uid: 1000, realpath: noReal, lstat: noStat })).rejects.toBeInstanceOf(MachineUnavailableError);
  });

  it("符号链接（~/.ssh、~/.config/gh 常是 stow 的链接；clients/ 下的链接）换成服务器上的真实路径；盖住 home、实例目录的去掉并记警告", async () => {
    const clients = `${HOME}/.opendots-remote/clients`;
    const real: Record<string, string> = {
      [`${HOME}/.ssh`]: `${HOME}/dotfiles/ssh`,
      [`${HOME}/.config/gh`]: `${HOME}/dotfiles/gh`,
      [`${HOME}/.aws`]: HOME,
      [`${HOME}/.gnupg`]: "/",
      [`${clients}/${OTHER}`]: "/srv/other-instance",
      [`${HOME}/.kube/config`]: `${clients}/${INST}/wt`,
    };
    const dirs: Record<string, RemoteDirEntry[]> = { [clients]: [{ name: INST, type: "dir" }, { name: OTHER, type: "symlink" }] };
    const warns: unknown[] = [];
    const out = await remoteDenyRead({
      home: HOME,
      instanceId: INST,
      codexHome: null,
      claudeConfigDir: null,
      list: async (d) => dirs[d] ?? null,
      uid: 1000,
      realpath: async (ps) => ps.map((p) => real[p] ?? null),
      lstat: noStat,
      warn: (_m, meta) => void warns.push(meta),
    });
    expect(out).toEqual(expect.arrayContaining([`${HOME}/dotfiles/ssh`, `${HOME}/dotfiles/gh`, "/srv/other-instance", `${clients}/${INST}/wt`]));
    for (const p of [`${HOME}/.ssh`, `${HOME}/.config/gh`, `${clients}/${OTHER}`, `${HOME}/.aws`, `${HOME}/.gnupg`, HOME, "/"]) expect(out).not.toContain(p);
    expect(warns).toEqual([
      { path: `${HOME}/.aws`, real: HOME },
      { path: `${HOME}/.gnupg`, real: "/" },
    ]);
    // 悬空的（解析不了）照旧：bubblewrap 对它们不挂东西
    expect(out).toContain(`${HOME}/.azure`);
  });

  it("CODEX_HOME 列不出来要整个拒绝时，那一条也换成真实路径", async () => {
    const out = await remoteDenyRead({
      home: HOME,
      instanceId: INST,
      codexHome: null,
      claudeConfigDir: null,
      list: async () => null,
      uid: 1000,
      realpath: async (ps) => ps.map((p) => (p === `${HOME}/.codex` ? `${HOME}/dotfiles/codex` : null)),
      lstat: noStat,
      codexHomeUnlisted: () => true,
    });
    expect(out).toContain(`${HOME}/dotfiles/codex`);
    expect(out).not.toContain(`${HOME}/.codex`);
  });
});
