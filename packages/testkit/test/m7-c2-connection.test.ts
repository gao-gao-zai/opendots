// SPDX-License-Identifier: GPL-3.0-or-later
// C2 连接管理的端到端用例（m7-spec 3.2、3.5、4.6、4.7、2.8、14.2）：正式的 MachineRegistry + createSshDialer，
// 本机真起假 ssh，假远端在临时 home 里真跑探测、安装、run.sh 和真助手。读模型、命令总线是内存里的替身。
import { join } from "node:path";
import { tmpdir } from "node:os";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { Command, Machine, MachineLinkState, ManagedProcess } from "@opendots/contracts";
import { fx } from "../../server/src/store/fixtures.ts";
import { MachineRegistry } from "../../server/src/remote/registry.ts";
import { readHostKeys } from "../../server/src/remote/fingerprint.ts";
import { fingerprintArgs, sshArgs, type SshTarget } from "../../server/src/remote/ssh.ts";
import { checkSshArgv, ensureHelperBundle, type FakeRemote, type HelperBundle, realFs, startFakeRemote } from "../src/index.ts";

const INSTANCE = "0123456789abcdef0123456789abcdef";
const MACHINE = "mch_c2test";

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));
async function until(cond: () => boolean, timeoutMs = 20_000): Promise<void> {
  const end = Date.now() + timeoutMs;
  while (!cond()) {
    if (Date.now() > end) throw new Error("等太久");
    await sleep(20);
  }
}

interface World {
  machines: Map<string, Machine>;
  processes: Map<string, ManagedProcess>;
  commands: Command[];
  links: { state: MachineLinkState; reason: string | null; lost: string[]; observedHostKeys: string[] | null }[];
}

function newWorld(): World {
  const w: World = { machines: new Map(), processes: new Map(), commands: [], links: [] };
  w.machines.set(MACHINE, fx.machine({ id: MACHINE, name: "box", sshAlias: "box" }));
  return w;
}

function patch(w: World, o: Partial<Machine>): void {
  w.machines.set(MACHINE, { ...w.machines.get(MACHINE)!, ...o });
}

let bundle: HelperBundle;
let remote: FakeRemote;
let localDir: string;
let w: World;
let reg: MachineRegistry | null = null;

function registry(): MachineRegistry {
  const fs = realFs();
  const store = {
    get: (c: string, id: string) => (c === "machines" ? (w.machines.get(id) ?? null) : c === "processes" ? (w.processes.get(id) ?? null) : null),
    find: (c: string, where: Record<string, unknown>) => {
      const all: Record<string, unknown>[] = c === "machines" ? [...w.machines.values()] : c === "processes" ? [...w.processes.values()] : [];
      return all.filter((x) => Object.entries(where).every(([k, v]) => x[k] === v));
    },
    platformState: (k: string) => (k === "remote_instance" ? { instanceId: INSTANCE } : null),
  };
  const bus = {
    submit: async (cmd: Command) => {
      w.commands.push(cmd);
      const b = cmd.body;
      if (b.type === "machine.link") {
        const p = b.payload;
        w.links.push({ state: p.state, reason: p.reason, lost: p.lostProcessIds, observedHostKeys: p.observedHostKeys });
        const m = w.machines.get(p.machineId);
        if (m) patch(w, { link: { state: p.state, reason: p.reason, since: new Date().toISOString() }, identity: m.identity ?? (p.state === "ready" ? p.observedIdentity : null) });
      } else if (b.type === "machine.facts") {
        patch(w, { facts: b.payload.facts });
      }
      return { status: "accepted" as const, commandId: cmd.commandId, sequence: w.commands.length, result: null, duplicate: false };
    },
  };
  let n = 0;
  reg = new MachineRegistry({
    store: store as never,
    bus,
    clock: { now: () => new Date().toISOString(), nowMs: () => Date.now() },
    logger: { info: () => {}, warn: () => {}, error: () => {} },
    platform: "linux",
    hostEnv: { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: process.env.HOME ?? "/", LANG: "C.UTF-8" },
    knownHostsPath: join(localDir, "remote", "known_hosts"),
    pendingKeysPath: join(localDir, "remote", "pending_known_hosts"),
    tmpDir: join(localDir, "tmp"),
    payload: async () => ({ helper: fs.readFileSync(bundle.file), runner: null }),
    sshProgram: () => remote.sshPath,
    newId: () => `id${++n}`,
    tuning: { backoffMs: [100], heartbeat: null },
  });
  return reg;
}

/** 拿指纹 → 你确认（直接改读模型里的 hostKeys，core 的事归 K4）。 */
async function confirmHostKey(r: MachineRegistry): Promise<string[]> {
  await r.handlers()["machine.probe"]({ body: { payload: { machineId: MACHINE, what: "host_key" } } } as never, {} as never);
  const res = w.commands.find((c) => c.body.type === "machine.host_key_result");
  if (res?.body.type !== "machine.host_key_result") throw new Error("没有 host_key_result");
  expect(res.body.payload.ok).toBe(true);
  patch(w, { hostKeys: res.body.payload.fingerprints });
  return res.body.payload.fingerprints;
}

beforeAll(async () => {
  bundle = await ensureHelperBundle();
}, 180_000);

beforeEach(async () => {
  remote = await startFakeRemote({ alias: "box", machineId: MACHINE });
  // 假的 getent：这个 uid 的 home 是假远端的临时 home（sshd 的工作目录、HOME 都是它）
  remote.installBin("getent", `#!/bin/sh\nprintf 'x:x:%s:0::%s:/bin/sh\\n' "$(id -u)" '${remote.home}'\n`);
  localDir = realFs().mkdtempSync(join(tmpdir(), "odr-c2-local-"));
  w = newWorld();
});

afterEach(async () => {
  reg?.kill();
  reg = null;
  await remote.dispose();
  realFs().rmSync(localDir, { recursive: true, force: true });
});

afterAll(async () => {
  expect(await ensureHelperBundle()).toEqual(bundle);
});

describe.skipIf(process.platform === "win32")("C2 连接管理：假远端端到端", () => {
  it("正式的 ssh 参数过得了测试台的核对（14.1）", () => {
    const t: SshTarget = { program: remote.sshPath, alias: "box", port: null, machineId: MACHINE, knownHostsPath: join(localDir, "remote", "known_hosts"), platform: "linux" };
    for (const kind of ["script", "main"] as const) {
      const c = checkSshArgv(sshArgs(t, kind), { knownHostsFile: t.knownHostsPath, machineId: MACHINE });
      expect(c.ok ? [] : c.problems).toEqual([]);
    }
    const f = checkSshArgv(fingerprintArgs(t, join(localDir, "tmp", "kh")));
    expect(f.ok ? f.profile : f.problems).toBe("fingerprint");
  });

  it("拿指纹 → 确认 → 连接：探测、安装、主连接、握手；断线后退避重连；关闭后服务器上不留进程", async () => {
    remote.preamble = "Welcome to box!\n";
    const r = registry();
    const fps = await confirmHostKey(r);
    expect(fps).toEqual([remote.hostKey.fingerprint]);
    // 确认之前密钥只在"待确认"的文件里
    expect(await readHostKeys(join(localDir, "remote", "known_hosts"), MACHINE)).toEqual([]);

    const c = r.connection(MACHINE);
    c.connect({ manual: true });
    await until(() => c.status === "ready");
    expect((await readHostKeys(join(localDir, "remote", "known_hosts"), MACHINE)).map((k) => k.fingerprint)).toEqual(fps);
    expect(w.links.map((l) => l.state)).toEqual(["connecting", "ready"]);
    const m = w.machines.get(MACHINE)!;
    expect(m.identity?.uid).toBe(process.getuid?.());
    expect(m.facts).toMatchObject({ os: "linux", home: remote.home, isolation: expect.any(String) });
    expect(remote.readFile(".opendots-remote/run.sh")).not.toBeNull();
    expect(remote.helperProcesses()).toHaveLength(1);

    // 助手被杀：读到 EOF，记 offline，100 毫秒后重连（已经装好，不再装）
    w.processes.set("prc_r", fx.process({ id: "prc_r", machineId: MACHINE }));
    let readies = 0;
    c.on("ready", () => readies++);
    expect(remote.killHelper()).toBe(1);
    await until(() => readies === 1);
    const off = w.links.find((l) => l.state === "offline")!;
    expect(off.lost).toEqual(["prc_r"]);
    expect(remote.helperProcesses()).toHaveLength(1);

    await r.shutdown(5_000);
    expect(w.links.at(-1)!.reason).toBe("OpenDots 关闭了");
    expect(await remote.waitNoProcesses(5_000)).toEqual([]);
  }, 60_000);

  it("认证失败：auth_failed，不自动重试", async () => {
    const r = registry();
    await confirmHostKey(r);
    remote.auth = "denied";
    const c = r.connection(MACHINE);
    c.connect({ manual: true });
    await until(() => w.links.some((l) => l.state === "auth_failed"));
    const n = remote.sessions.length;
    await sleep(400);
    expect(remote.sessions.length).toBe(n);
    expect(c.status).toBe("idle");
  }, 30_000);

  it("主机密钥换了：host_key_changed 带上新指纹，不自动重试", async () => {
    const r = registry();
    const old = await confirmHostKey(r);
    const fresh = remote.rotateHostKey();
    const c = r.connection(MACHINE);
    c.connect({ manual: true });
    await until(() => w.links.some((l) => l.state === "host_key_changed"));
    const hk = w.links.find((l) => l.state === "host_key_changed")!;
    expect(hk.observedHostKeys).toEqual([fresh.fingerprint]);
    expect(hk.observedHostKeys).not.toEqual(old);
    const n = remote.sessions.length;
    await sleep(400);
    expect(remote.sessions.length).toBe(n);
  }, 30_000);

  it("你断开：助手读到 EOF 退出，不自动重连", async () => {
    const r = registry();
    await confirmHostKey(r);
    await r.handlers()["machine.connect"]({ body: { payload: { machineId: MACHINE, action: "connect" } } } as never, {} as never);
    await until(() => r.get(MACHINE)?.status === "ready");
    await r.handlers()["machine.connect"]({ body: { payload: { machineId: MACHINE, action: "disconnect" } } } as never, {} as never);
    expect(w.links.at(-1)!.state).toBe("offline");
    expect(await remote.waitNoProcesses(5_000)).toEqual([]);
    const n = remote.sessions.length;
    await sleep(400);
    expect(remote.sessions.length).toBe(n);
  }, 30_000);
});
