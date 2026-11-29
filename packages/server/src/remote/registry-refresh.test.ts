// SPDX-License-Identifier: GPL-3.0-or-later
// 重新检测（m7-spec 2.3、3.5）：探测结果要和记下的身份、当前连接的身份、boot id、home 对得上才提交。
// 连着时把别名改到同一台主机的另一个账号再点重新检测，facts.home 不能被换成那个账号的。
// 探测脚本换成假的（不起 ssh、不连任何机器），连接也是假的。
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Machine, MachineFacts } from "@opendots/contracts";
import { fx } from "../store/fixtures.ts";
import { EffectFatalError } from "../types.ts";
import type { ProbeFacts } from "./facts.ts";
import { refreshedFactsProblem } from "./connection.ts";
import { MachineRegistry } from "./registry.ts";
import { sampleFacts } from "./test-fixtures.ts";

const probeResult: { current: ProbeFacts | null } = { current: null };

vi.mock("./bootstrap.ts", async (orig) => {
  const real = await orig<typeof import("./bootstrap.ts")>();
  return {
    ...real,
    runProbe: async () => {
      if (probeResult.current === null) throw new Error("测试没给探测结果");
      return probeResult.current;
    },
  };
});

const INSTANCE = "0123456789abcdef0123456789abcdef";
const HOME = "/home/alice";
const BOOT = "b".repeat(32);
const MID_HASH = "a".repeat(64);

function probeFacts(o: Partial<ProbeFacts> = {}): ProbeFacts {
  const prog = { source: null, path: null, versionText: null, version: null };
  return {
    kernel: "Linux",
    arch: "x86_64",
    libc: "glibc",
    osRelease: { id: "ubuntu", idLike: ["debian"], versionId: "24.04", prettyName: "Ubuntu" },
    uid: 1000,
    userName: "alice",
    home: HOME,
    cwd: HOME,
    env: { path: "/usr/bin:/bin", user: "alice", shell: "/bin/bash", lang: null, names: ["PATH"] },
    codexHome: null,
    bootId: BOOT,
    machineIdHash: MID_HASH,
    programs: { node: prog, git: prog, codex: prog, claude: prog, bwrap: prog, npm: prog },
    codexLogin: "",
    nodeLink: null,
    systemd: { user: true, system: true },
    cgroupV2: true,
    diskFreeKiB: null,
    proxies: [],
    installed: { helper: true, runSh: true, runner: null },
    claudeSdk: null,
    ...o,
  };
}

function world(o: { connected: boolean }) {
  const m: Machine = fx.machine({ facts: sampleFacts({ home: HOME, uid: 1000, machineIdHash: MID_HASH, bootId: BOOT }), identity: { machineIdHash: MID_HASH, uid: 1000 } });
  const submitted: { type: string; payload: unknown }[] = [];
  const store = {
    get: (c: string, id: string) => (c === "machines" && id === m.id ? m : null),
    find: () => [],
    platformState: (k: string) => (k === "remote_instance" ? { instanceId: INSTANCE } : null),
  };
  const reg = new MachineRegistry({
    store: store as never,
    bus: {
      submit: async (cmd: { body: { type: string; payload: unknown } }) => {
        submitted.push(cmd.body);
        return { status: "accepted" } as never;
      },
    } as never,
    clock: { now: () => new Date().toISOString(), nowMs: () => Date.now() },
    logger: { info: () => {}, warn: () => {}, error: () => {} } as never,
    platform: "linux",
    hostEnv: { PATH: "/usr/bin" },
    knownHostsPath: "/nonexistent/opendots-test/known_hosts",
    pendingKeysPath: "/nonexistent/opendots-test/pending_known_hosts",
    tmpDir: "/nonexistent/opendots-test/tmp",
    payload: async () => ({ helper: Buffer.from("x"), runner: null }),
    sshProgram: () => "/usr/bin/false",
    dialer: async () => {
      throw new Error("测试里不拨号");
    },
  });
  // 主机密钥当已确认；沙箱探测不在这里测
  const priv = reg as unknown as { ensureKnownHosts: () => Promise<boolean>; probeSandbox: () => Promise<void>; get: (id: string) => unknown };
  priv.ensureKnownHosts = async () => true;
  priv.probeSandbox = async () => {};
  const hello = { identity: { machineIdHash: MID_HASH, uid: 1000 }, bootId: BOOT, isolation: "systemd-user" };
  priv.get = (id: string) => (o.connected && id === m.id ? { hello, current: null } : null);
  const facts = () => submitted.filter((c) => c.type === "machine.facts").map((c) => (c.payload as { facts: MachineFacts }).facts);
  const refresh = () => reg.handlers()["machine.probe"]({ body: { type: "machine.probe", payload: { machineId: m.id, what: "facts" } } } as never, { attempt: 1, signal: new AbortController().signal } as never);
  return { reg, m, facts, refresh };
}

let regs: MachineRegistry[] = [];
afterEach(() => {
  for (const r of regs) r.kill();
  regs = [];
  probeResult.current = null;
});

describe("重新检测核对身份（3.5）", () => {
  it("对得上：提交新的事实", async () => {
    const w = world({ connected: true });
    regs.push(w.reg);
    probeResult.current = probeFacts({ diskFreeKiB: 5 });
    await w.refresh();
    expect(w.facts()).toHaveLength(1);
    expect(w.facts()[0]).toMatchObject({ home: HOME, diskFreeBytes: 5 * 1024, sandbox: null });
  });

  it("连着时别名指到了同一台主机的另一个账号（uid、home 不一样）：不提交，报原因", async () => {
    const w = world({ connected: true });
    regs.push(w.reg);
    probeResult.current = probeFacts({ uid: 1001, home: "/home/bob", cwd: "/home/bob" });
    const e = await w.refresh().catch((x: unknown) => x);
    expect(e).toBeInstanceOf(EffectFatalError);
    expect(String((e as Error).message)).toContain("身份");
    expect(w.facts()).toEqual([]);
  });

  it("没连着：照样和记下的身份比；换了机器（machine-id 不一样）不提交", async () => {
    const w = world({ connected: false });
    regs.push(w.reg);
    probeResult.current = probeFacts({ machineIdHash: "c".repeat(64) });
    await expect(w.refresh()).rejects.toBeInstanceOf(EffectFatalError);
    expect(w.facts()).toEqual([]);
    // 身份一样、没连着：home 变了也提交（下次连上按新的算）
    probeResult.current = probeFacts({ home: "/srv/alice", cwd: "/srv/alice" });
    await w.refresh();
    expect(w.facts()[0]?.home).toBe("/srv/alice");
  });
});

describe("refreshedFactsProblem", () => {
  const p = { uid: 1000, machineIdHash: MID_HASH, bootId: BOOT, home: HOME };
  const identity = { machineIdHash: MID_HASH, uid: 1000 };
  const hello = { identity, bootId: BOOT };
  it("全对得上为 null；没记下身份、没连着时不比", () => {
    expect(refreshedFactsProblem(p, { identity, hello, home: HOME })).toBeNull();
    expect(refreshedFactsProblem({ ...p, uid: 1 }, { identity: null, hello: null, home: null })).toBeNull();
  });
  it("记下的身份、连接的身份、boot id、连着时的 home，哪个对不上都不行", () => {
    expect(refreshedFactsProblem({ ...p, uid: 1001 }, { identity, hello: null, home: null })).toContain("记下的");
    expect(refreshedFactsProblem(p, { identity: null, hello: { ...hello, identity: { ...identity, uid: 1001 } }, home: null })).toContain("当前连接");
    expect(refreshedFactsProblem({ ...p, bootId: "d".repeat(32) }, { identity, hello, home: HOME })).toContain("boot id");
    expect(refreshedFactsProblem({ ...p, home: "/home/bob" }, { identity, hello, home: HOME })).toContain("home");
  });
});
