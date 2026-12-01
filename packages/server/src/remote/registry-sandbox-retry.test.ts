// SPDX-License-Identifier: GPL-3.0-or-later
// N1 复核第 2 条（m7-spec 8.3）：沙箱探测本身出错（助手请求超时、回复格式不对）时不提交结果，照旧当"还没探测完"；
// 记下错误给机器页写出来，自动再试，成功了提交、清掉错误。连接是假的，不连任何机器，不调 codex。
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Machine, MachineFacts } from "@opendots/contracts";
import { fx } from "../store/fixtures.ts";
import { machineDetectionTable } from "./install-hints.ts";
import { MachineRegistry } from "./registry.ts";

const INSTANCE = "0123456789abcdef0123456789abcdef";

function facts(): MachineFacts {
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
    programs: {
      node: { path: "/usr/bin/node", version: "22.0.0" },
      npm: null,
      git: { path: "/usr/bin/git", version: "2.43.0" },
      codex: { path: "/usr/bin/codex", version: "0.60.0" },
      claude: null,
      bwrap: null,
    },
    codexHome: null,
    claudeSdk: null,
    systemdUser: false,
    cgroupV2: true,
    isolation: "pgroup",
    sandbox: null,
    diskFreeBytes: null,
    env: { PATH: "/usr/bin", HOME: "/home/alice", USER: "alice", names: ["PATH", "HOME", "USER"] },
    proxy: { https: null, http: null, all: null, noProxySet: false },
  } as MachineFacts;
}

interface FakeSession {
  isClosed: boolean;
  request: (op: string, params: unknown) => Promise<unknown>;
}

function world(probe: () => Promise<unknown>) {
  const m: Machine = fx.machine({ facts: facts() });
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
    redact: (s) => s.replace(/sk-[a-z0-9]+/g, "[已隐去]"),
    sandboxProbeRetryMs: [20, 40],
  });
  const session: FakeSession = {
    isClosed: false,
    request: async (op, params) => {
      if (op === "sandbox.probe") return probe();
      // 拒绝读取清单要现列的目录：都是空的
      if (op === "fs.list") return { entries: [], truncated: false };
      if (op === "fs.realpathBatch") return { paths: (params as { paths: string[] }).paths.map(() => null) };
      throw new Error(`假连接不支持 ${op}`);
    },
  };
  const conn = { current: session as unknown };
  (reg as unknown as { get: (id: string) => unknown }).get = (id: string) => (id === m.id ? conn : null);
  const sandboxFacts = () => submitted.filter((c) => c.type === "machine.facts").map((c) => (c.payload as { facts: MachineFacts }).facts.sandbox);
  return { reg, m, session, conn, sandboxFacts };
}

let regs: MachineRegistry[] = [];
afterEach(() => {
  for (const r of regs) r.kill();
  regs = [];
});

describe("沙箱探测出错（N1 复核第 2 条）", () => {
  it("出错不提交、记下错误（脱敏），过一会儿自动再试；成功了提交结果、清掉错误", async () => {
    let calls = 0;
    const w = world(async () => {
      calls += 1;
      if (calls <= 2) throw new Error("助手请求超时 sk-abc123");
      return { ok: true, message: null };
    });
    regs.push(w.reg);
    await w.reg.probeSandbox(w.m.id);
    expect(w.sandboxFacts()).toEqual([]);
    const f = w.reg.sandboxProbeFailure(w.m.id);
    expect(f).toMatchObject({ attempts: 1, error: "助手请求超时 [已隐去]" });
    expect(f?.nextRetryAt).not.toBeNull();
    // 机器页：沙箱那行写出错误、会自动再试，不再是"还没探测"
    const row = machineDetectionTable(w.m, { sandboxProbeFailure: f })!.find((r) => r.item === "sandbox")!;
    expect(row.status).toBe("warn");
    expect(row.detail).toContain("探测出错了（这次连上后已经试了 1 次）：助手请求超时 [已隐去]");
    expect(row.detail).toContain("会自动再试");
    await vi.waitFor(() => expect(w.reg.sandboxProbeFailure(w.m.id)?.attempts).toBe(2), { timeout: 2000, interval: 5 });
    await vi.waitFor(() => expect(w.sandboxFacts()).toEqual([{ state: "ok" }]), { timeout: 2000, interval: 5 });
    expect(calls).toBe(3);
    expect(w.reg.sandboxProbeFailure(w.m.id)).toBeNull();
  });

  it("回复格式不对也算出错，自动再试", async () => {
    let calls = 0;
    const w = world(async () => (++calls === 1 ? { nope: 1 } : { ok: false, message: "bwrap: setting up uid map: Permission denied" }));
    regs.push(w.reg);
    await w.reg.probeSandbox(w.m.id);
    expect(w.reg.sandboxProbeFailure(w.m.id)?.attempts).toBe(1);
    await vi.waitFor(() => expect(w.sandboxFacts()).toEqual([{ state: "unavailable", reason: "bwrap: setting up uid map: Permission denied" }]), { timeout: 2000, interval: 5 });
    expect(w.reg.sandboxProbeFailure(w.m.id)).toBeNull();
  });

  it("连接断了：不算探测出错、不再自动再试", async () => {
    let calls = 0;
    const w = world(async () => {
      calls += 1;
      throw new Error("超时");
    });
    regs.push(w.reg);
    await w.reg.probeSandbox(w.m.id);
    expect(w.reg.sandboxProbeFailure(w.m.id)).not.toBeNull();
    w.session.isClosed = true;
    expect(w.reg.sandboxProbeFailure(w.m.id)).toBeNull();
    await new Promise((r) => setTimeout(r, 120));
    expect(calls).toBe(1);
  });

  it("关掉连接管理：等着的自动再试不跑", async () => {
    let calls = 0;
    const w = world(async () => {
      calls += 1;
      throw new Error("超时");
    });
    await w.reg.probeSandbox(w.m.id);
    w.reg.kill();
    await new Promise((r) => setTimeout(r, 120));
    expect(calls).toBe(1);
    expect(w.reg.sandboxProbeFailure(w.m.id)).toBeNull();
  });

  it("沿用着上次的结果时出错：写明那是上次的结果", () => {
    const m = fx.machine({ facts: { ...facts(), sandbox: { state: "ok" } } });
    const row = machineDetectionTable(m, { sandboxProbeFailure: { error: "超时", attempts: 3 } })!.find((r) => r.item === "sandbox")!;
    expect(row.status).toBe("ok");
    expect(row.detail).toBe("探测通过（这是上次的结果；探测出错了（这次连上后已经试了 3 次）：超时。会自动再试，也可以点“重新检测”）");
    expect(machineDetectionTable(m)!.find((r) => r.item === "sandbox")!.detail).toBe("探测通过");
  });
});
