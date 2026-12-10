// SPDX-License-Identifier: GPL-3.0-or-later
// G1（m7-spec 3.2、6.1）：machines.host(id)、machines.git(id)。机器记录不在抛错、没探测过等连上，绝不回落本机。
import path from "node:path";
import { describe, expect, it } from "vitest";
import type { Machine, MachineFacts } from "@opendots/contracts";
import { fx } from "../store/fixtures.ts";
import { isMachineUnavailableError } from "./errors.ts";
import { MachineRegistry } from "./registry.ts";

const INSTANCE = "0123456789abcdef0123456789abcdef";

function facts(over: Partial<MachineFacts> = {}): MachineFacts {
  return {
    probedAt: "2026-11-29T00:00:00.000Z",
    os: "linux",
    arch: "x64",
    libc: "glibc",
    distro: { id: "ubuntu", idLike: ["debian"], prettyName: null },
    uid: 1000,
    home: "/home/alice",
    shell: "/bin/bash",
    bootId: "b".repeat(32),
    machineIdHash: "c".repeat(64),
    programs: { node: null, npm: null, git: { path: "/usr/bin/git", version: "2.43.0" }, codex: null, claude: null, bwrap: null },
    codexHome: null,
    claudeSdk: null,
    systemdUser: false,
    cgroupV2: true,
    isolation: "pgroup",
    sandbox: null,
    diskFreeBytes: null,
    env: { PATH: "/usr/local/bin:/usr/bin", HOME: "/home/alice", USER: "alice", names: ["PATH", "HOME", "USER", "SECRET_TOKEN"] },
    proxy: { https: null, http: null, all: null, noProxySet: false },
    ...over,
  };
}

function registry(machines: Machine[], instanceId: string | null = INSTANCE) {
  const byId = new Map(machines.map((m) => [m.id, m]));
  const store = {
    get: (c: string, id: string) => (c === "machines" ? (byId.get(id) ?? null) : null),
    find: () => [],
    platformState: (k: string) => (k === "remote_instance" && instanceId !== null ? { instanceId } : null),
  };
  const reg = new MachineRegistry({
    store: store as never,
    bus: { submit: async () => ({ status: "accepted" }) as never },
    clock: { now: () => new Date().toISOString(), nowMs: () => Date.now() },
    logger: { info: () => {}, warn: () => {}, error: () => {} } as never,
    platform: "win32",
    hostEnv: { PATH: "C:\\Windows", SECRET_TOKEN: "local-secret" },
    knownHostsPath: "/nonexistent/opendots-test/known_hosts",
    pendingKeysPath: "/nonexistent/opendots-test/pending_known_hosts",
    tmpDir: "/nonexistent/opendots-test/tmp",
    payload: async () => ({ helper: Buffer.from("x"), runner: null }),
    sshProgram: () => "/usr/bin/false",
    dialer: async () => {
      throw new Error("测试里不拨号");
    },
  });
  return { reg, byId };
}

describe("machines.host / machines.git", () => {
  it("服务器的 Git：探测到的 git、服务器上的 hooks 目录、服务器的环境（本机是 Windows 也一样）", () => {
    const { reg } = registry([fx.machine({ facts: facts() })]);
    const git = reg.git("mch_1");
    expect(git.host.kind).toBe("remote");
    expect(git.host.machineId).toBe("mch_1");
    expect(git.host.pathApi).toBe(path.posix);
    expect(git.binary).toBe("/usr/bin/git");
    expect(git.hooksDir).toBe(`/home/alice/.opendots-remote/clients/${INSTANCE}/empty-hooks`);
    // 只有探测到值的那几个，没有本机的环境
    expect(git.hostEnv).toEqual({ PATH: "/usr/local/bin:/usr/bin", HOME: "/home/alice", USER: "alice" });
    // 事实没变就是同一个对象
    expect(reg.git("mch_1")).toBe(git);
    expect(reg.host("mch_1")).toBe(git.host);
  });

  it("事实变了（git 换了位置）就重建", () => {
    const { reg, byId } = registry([fx.machine({ facts: facts() })]);
    const g1 = reg.git("mch_1");
    byId.set("mch_1", fx.machine({ facts: facts({ programs: { ...facts().programs, git: { path: "/opt/git/bin/git", version: "2.45.0" } } }) }));
    const g2 = reg.git("mch_1");
    expect(g2).not.toBe(g1);
    expect(g2.binary).toBe("/opt/git/bin/git");
  });

  it("机器不在抛错；没探测过、没有实例编号的等连上；没有 git 的报错", () => {
    const { reg } = registry([fx.machine({ facts: null }), fx.machine({ id: "mch_2", name: "b", facts: facts({ programs: { ...facts().programs, git: null } }) })]);
    expect(() => reg.git("mch_9")).toThrow(/不在了/);
    let e: unknown = null;
    try {
      reg.git("mch_1");
    } catch (x) {
      e = x;
    }
    expect(isMachineUnavailableError(e)).toBe(true);
    expect(() => reg.git("mch_2")).toThrow(/没有找到 git/);
    const { reg: noInstance } = registry([fx.machine({ facts: facts() })], null);
    let e2: unknown = null;
    try {
      noInstance.host("mch_1");
    } catch (x) {
      e2 = x;
    }
    expect(isMachineUnavailableError(e2)).toBe(true);
  });
});

describe("ssh 程序网页上能改（14.1，第 20 节第 15 题，EDGE-1）", () => {
  const make = (configured: string | null) =>
    new MachineRegistry({
      store: { get: () => null, find: () => [], platformState: () => null } as never,
      bus: { submit: async () => ({ status: "accepted" }) as never },
      clock: { now: () => new Date().toISOString(), nowMs: () => Date.now() },
      logger: { info: () => {}, warn: () => {}, error: () => {} } as never,
      platform: process.platform,
      hostEnv: { PATH: "/nonexistent/opendots-test/bin", SystemRoot: "C:\\nonexistent\\opendots-test\\Windows" },
      knownHostsPath: "/nonexistent/opendots-test/known_hosts",
      pendingKeysPath: "/nonexistent/opendots-test/pending_known_hosts",
      tmpDir: "/nonexistent/opendots-test/tmp",
      payload: async () => ({ helper: Buffer.from("x"), runner: null }),
      configuredSshProgram: () => configured,
      dialer: async () => {
        throw new Error("测试里不拨号");
      },
    });
  // 只看选的是哪个程序，不起 ssh
  const program = (r: MachineRegistry) => (r as unknown as { sshProgram(): string }).sshProgram();

  it("设置里填了就用填的（每次拨号时读）", () => {
    // 一个肯定存在、能执行的绝对路径：跑测试的 node 自己
    expect(program(make(process.execPath))).toBe(process.execPath);
  });
  it("填的不是绝对路径、不存在时报错；默认的 PATH 或 Windows OpenSSH 缺失时指到网页上的那一项", () => {
    expect(() => program(make("ssh"))).toThrow(/设置里的 ssh 程序应是绝对路径/);
    expect(() => program(make("/nonexistent/opendots-test/ssh"))).toThrow(/设置里的 ssh 程序不存在/);
    expect(() => program(make(null))).toThrow(/本机的 ssh 程序/);
  });
});
