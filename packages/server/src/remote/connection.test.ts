// SPDX-License-Identifier: GPL-3.0-or-later
// 连接管理（m7-spec 3.2、3.5、3.6、4.6、4.7、2.8）：link 去抖、退避、握手和事实核对、身份、心跳、断线、关闭。
// 助手是真的 Helper（@opendots/remote-helper），接在进程内的一对 PassThrough 上（不起 ssh，不连网络）。
import { randomBytes } from "node:crypto";
import { PassThrough, Transform, type Readable } from "node:stream";
import { afterEach, describe, expect, it, vi } from "vitest";
import { type Command, type Machine, MachineFacts, type MachineLinkState, type ManagedProcess } from "@opendots/contracts";
import { Helper, type HelperFacts, type PrepareResult } from "@opendots/remote-helper";
import { encodeFrame, FrameDecoder, FrameType, helperBannerLine, type HelperHello, LIMITS, type LocalHello, type RpcServer } from "@opendots/remote-helper/protocol";
import { fx } from "../store/fixtures.ts";
import {
  BACKOFF_MS,
  type ConnectionContext,
  DialError,
  type Dialer,
  type LinkReport,
  linkReport,
  LinkReporter,
  MachineConnection,
  toMachineFacts,
  type Transport,
} from "./connection.ts";
import { type ProbeFacts, validateProbeFields } from "./facts.ts";
import { awaitHelperBanner, buildLocalHello, closeReasonText, isolationOf } from "./mux.ts";
import { MachineRegistry } from "./registry.ts";
import { sampleFacts } from "./test-fixtures.ts";

const INSTANCE = "0123456789abcdef0123456789abcdef";
const FP = `SHA256:${"A".repeat(43)}`;
const HV = "d".repeat(64);
const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

async function until(cond: () => boolean, timeoutMs = 3000): Promise<void> {
  const end = Date.now() + timeoutMs;
  while (!cond()) {
    if (Date.now() > end) throw new Error("等太久");
    await sleep(5);
  }
}

// ---------- 探测事实样本 ----------

function probeFields(): Record<string, string> {
  return {
    kernel: "Linux",
    arch: "x86_64",
    libc: "glibc",
    uid: "1000",
    user_name: "me",
    os_id: "ubuntu",
    os_id_like: "debian",
    os_version_id: "24.04",
    os_pretty: "Ubuntu 24.04.3 LTS",
    passwd_home: "/home/me",
    env_home: "/home/me",
    cwd: "/home/me",
    env_path: "/usr/local/bin:/usr/bin:/bin",
    env_user: "me",
    env_shell: "/bin/bash",
    env_lang: "C.UTF-8",
    codex_home: "",
    boot_id: "3f2b6a1e-1d2c-4e5f-8a9b-0c1d2e3f4a5b",
    machine_id_hash: "a".repeat(64),
    env_names: "PATH\nHOME\nhttps_proxy\nNO_PROXY",
    proxies: "https_proxy\tproxy.example.com\nNO_PROXY\t-",
    node_src: "path",
    node_path: "/usr/bin/node",
    node_ver: "v24.1.0",
    git_src: "path",
    git_path: "/usr/bin/git",
    git_ver: "git version 2.43.0",
    codex_src: "",
    codex_path: "",
    codex_ver: "",
    claude_src: "",
    claude_path: "",
    claude_ver: "",
    bwrap_src: "",
    bwrap_path: "",
    bwrap_ver: "",
    npm_src: "",
    npm_path: "",
    npm_ver: "",
    codex_login: "",
    systemd_user: "no",
    systemd_system: "yes",
    cgroup2: "yes",
    disk_free_kib: "1000",
    helper_installed: "yes",
    runsh_installed: "yes",
    runner_installed: "none",
    claude_sdk_dir: "",
    claude_sdk_ver: "",
    node_link: "/usr/bin/node",
  };
}

function probe(): ProbeFacts {
  const m = new Map<string, Buffer>();
  for (const [k, v] of Object.entries(probeFields())) m.set(k, Buffer.from(v));
  return validateProbeFields(m);
}

// ---------- 进程内的假传输（真的 Helper） ----------

interface Rig {
  dials: number;
  helpers: Helper[];
  hellos: LocalHello[];
  facts: HelperFacts;
  probe: ProbeFacts | null;
  helperVersion: string;
  prepare: () => PrepareResult | Promise<PrepareResult>;
  /** 第几次拨号失败（返回要抛的错）。 */
  fail: ((n: number) => Error | null) | null;
  /** 握手行之后、本机收之前的变换（丢帧用）。 */
  framesFilter: (() => Transform) | null;
  emit: RpcServer["emitEvent"] | null;
  /** 助手收到的 proc.forget（N1 复核 LIFE-7）。 */
  forgets: string[];
}

function rig(over: Partial<Rig> = {}): Rig {
  const p = probe();
  return {
    dials: 0,
    helpers: [],
    hellos: [],
    facts: { helperVersion: HV, bootId: p.bootId, identity: { machineIdHash: p.machineIdHash, uid: p.uid } },
    probe: p,
    helperVersion: HV,
    prepare: () => ({ isolation: "pgroup", forwardPort: null, cleanup: { gone: [], stuck: [], unknown: [] } }),
    fail: null,
    framesFilter: null,
    emit: null,
    forgets: [],
    ...over,
  };
}

function inProcDialer(r: Rig): Dialer {
  return async () => {
    r.dials++;
    const err = r.fail?.(r.dials) ?? null;
    if (err !== null) throw err;
    const up = new PassThrough();
    const down = new PassThrough();
    const nonce = randomBytes(16).toString("hex");
    const helper = new Helper({
      instanceId: INSTANCE,
      nonce,
      input: up,
      output: down,
      log: () => {},
      facts: async () => r.facts,
      heartbeat: null,
      prepare: async (h) => {
        r.hellos.push(h);
        return r.prepare();
      },
      handlers: ({ emit }) => {
        r.emit = emit;
        return {
          "proc.forget": async (params) => {
            r.forgets.push((params as { processId: string }).processId);
            return { forgotten: true };
          },
        };
      },
    });
    // 流由拥有者关：助手的 Mux 断了，它的 stdout 也结束（像助手进程退出）
    helper.mux.once("close", () => down.end());
    r.helpers.push(helper);
    const banner = await awaitHelperBanner(down, nonce, { timeoutMs: 2000 });
    if (banner.kind !== "found") throw new Error(`没找到握手行：${banner.kind}`);
    const input: Readable = r.framesFilter === null ? banner.frames : banner.frames.pipe(r.framesFilter());
    const exited = helper.done.then(() => {});
    const t: Transport = {
      input,
      output: up,
      exited,
      stderr: () => "",
      probe: r.probe,
      helperVersion: r.helperVersion,
      runnerHash: null,
      end: async (g) => {
        up.end();
        await Promise.race([exited, sleep(g)]);
      },
      kill: () => {
        helper.mux.close({ kind: "closed", message: "kill" });
        up.destroy();
      },
    };
    return t;
  };
}

/** 丢掉 PONG 的变换（心跳：除了 PONG，别的帧也算活着）。 */
function dropPong(): Transform {
  const dec = new FrameDecoder(LIMITS);
  return new Transform({
    transform(chunk: Buffer, _enc, cb) {
      try {
        for (const f of dec.push(chunk)) if (f.type !== FrameType.PONG) this.push(encodeFrame(f.type, f.channel, f.payload));
        cb();
      } catch (e) {
        cb(e as Error);
      }
    },
  });
}

// ---------- 假的读模型和命令总线 ----------

interface World {
  machines: Map<string, Machine>;
  processes: Map<string, ManagedProcess>;
  commands: Command[];
  links: { state: MachineLinkState; reason: string | null; lost: string[] }[];
  reject: Set<string>;
}

function world(m: Partial<Machine> = {}): World {
  const w: World = { machines: new Map(), processes: new Map(), commands: [], links: [], reject: new Set() };
  const mm = fx.machine({ hostKeys: [FP], ...m } as never);
  w.machines.set(mm.id, mm);
  return w;
}

function submitTo(w: World) {
  return async (cmd: Command) => {
    w.commands.push(cmd);
    const b = cmd.body;
    if (w.reject.has(b.type)) return { status: "rejected" as const, commandId: cmd.commandId, code: "invalid_state", message: "不收", duplicate: false };
    if (b.type === "machine.link") {
      const m = w.machines.get(b.payload.machineId);
      w.links.push({ state: b.payload.state, reason: b.payload.reason, lost: b.payload.lostProcessIds });
      if (m) {
        w.machines.set(m.id, {
          ...m,
          link: { state: b.payload.state, reason: b.payload.reason, since: new Date().toISOString() },
          identity: m.identity ?? (b.payload.state === "ready" ? b.payload.observedIdentity : null),
        });
      }
    } else if (b.type === "machine.facts") {
      const m = w.machines.get(b.payload.machineId);
      if (m) w.machines.set(m.id, { ...m, facts: b.payload.facts });
    } else if (b.type === "process.exited") {
      const p = w.processes.get(b.payload.processId);
      if (p) w.processes.set(p.id, { ...p, status: "exited", terminateReason: b.payload.terminateReason });
    }
    return { status: "accepted" as const, commandId: cmd.commandId, sequence: w.commands.length, result: null, duplicate: false };
  };
}

const quietLog = { info: () => {}, warn: () => {}, error: () => {} };

function ctxOf(w: World, dial: Dialer, over: Partial<ConnectionContext> = {}): ConnectionContext & { readies: string[] } {
  const submit = submitTo(w);
  const readies: string[] = [];
  return {
    readies,
    machine: (id) => w.machines.get(id) ?? null,
    instanceId: () => INSTANCE,
    runningProcessIds: (id) => [...w.processes.values()].filter((p) => p.machineId === id && p.status === "running").map((p) => p.id),
    keepTmp: () => ({ agents: ["agent-ag_1"], runs: [] }),
    submitLink: async (machineId, r) => {
      await submit({ commandId: `c${w.commands.length}`, actor: "runtime", issuedAt: new Date().toISOString(), body: { type: "machine.link", payload: { machineId, ...r } } } as Command);
    },
    submitFacts: async (machineId, facts) => {
      await submit({ commandId: `c${w.commands.length}`, actor: "runtime", issuedAt: new Date().toISOString(), body: { type: "machine.facts", payload: { machineId, facts } } } as Command);
    },
    onReady: async (id) => {
      readies.push(id);
    },
    dial,
    nowMs: () => Date.now(),
    nowIso: () => new Date().toISOString(),
    log: quietLog,
    heartbeat: null,
    backoffMs: [30, 60, 120],
    ...over,
  };
}

const conns: MachineConnection[] = [];
function conn(ctx: ConnectionContext, id = "mch_1"): MachineConnection {
  const c = new MachineConnection(id, ctx);
  conns.push(c);
  return c;
}

afterEach(() => {
  for (const c of conns.splice(0)) c.kill();
  vi.useRealTimers();
});

// ---------- 测试 ----------

describe("machine.link 去抖（4.7）", () => {
  function reporter(state: { current: MachineLinkState }, debounceMs = 60_000) {
    const got: LinkReport[] = [];
    const r = new LinkReporter({
      submit: async (x) => {
        got.push(x);
        state.current = x.state;
      },
      current: () => state.current,
      nowMs: () => Date.now(),
      debounceMs,
    });
    return { r, got };
  }

  it("状态没变不提交；一分钟内来回切的只记最后一次", async () => {
    vi.useFakeTimers();
    const s = { current: "unknown" as MachineLinkState };
    const { r, got } = reporter(s);
    r.report(linkReport("unknown"));
    await r.idle();
    expect(got).toEqual([]);
    // 第一次：离上次提交早超过一分钟，马上提交
    r.report(linkReport("connecting"));
    await r.idle();
    expect(got.map((x) => x.state)).toEqual(["connecting"]);
    // 一分钟内：先挂着，最后一条到时候提交
    r.report(linkReport("offline", "a"));
    r.report(linkReport("connecting"));
    r.report(linkReport("offline", "b"));
    expect(r.pendingState).toBe("offline");
    await vi.advanceTimersByTimeAsync(59_000);
    expect(got).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1_000);
    await r.idle();
    expect(got.map((x) => [x.state, x.reason])).toEqual([
      ["connecting", null],
      ["offline", "b"],
    ]);
  });

  it("切回读模型里的状态：扔掉还没提交的那条", async () => {
    vi.useFakeTimers();
    const s = { current: "unknown" as MachineLinkState };
    const { r, got } = reporter(s);
    r.report(linkReport("connecting"));
    await r.idle();
    r.report(linkReport("offline"));
    r.report(linkReport("connecting"));
    expect(r.pendingState).toBeNull();
    await vi.advanceTimersByTimeAsync(120_000);
    expect(got.map((x) => x.state)).toEqual(["connecting"]);
  });

  it("ready、不自动重试的状态、带要交代进程的 offline 马上提交", async () => {
    vi.useFakeTimers();
    const s = { current: "unknown" as MachineLinkState };
    const { r, got } = reporter(s);
    r.report(linkReport("connecting"));
    r.report(linkReport("ready", null, { observedIdentity: { machineIdHash: "a".repeat(64), uid: 1 } }));
    await r.idle();
    r.report(linkReport("offline", "断了", { lostProcessIds: ["prc_1"] }));
    await r.idle();
    r.report(linkReport("connecting"));
    r.report(linkReport("auth_failed", "认证失败"));
    await r.idle();
    expect(got.map((x) => x.state)).toEqual(["connecting", "ready", "offline", "auth_failed"]);
    expect(got[2]!.lostProcessIds).toEqual(["prc_1"]);
    expect(r.pendingState).toBeNull();
  });

  it("flush 马上提交挂着的；dispose 之后不再提交", async () => {
    vi.useFakeTimers();
    const s = { current: "unknown" as MachineLinkState };
    const { r, got } = reporter(s);
    r.report(linkReport("connecting"));
    r.report(linkReport("offline", "x"));
    await r.flush();
    expect(got.map((x) => x.state)).toEqual(["connecting", "offline"]);
    r.dispose();
    r.report(linkReport("ready"));
    await r.idle();
    expect(got).toHaveLength(2);
  });
});

describe("握手行（3.5）", () => {
  const NONCE = "fedcba9876543210fedcba9876543210";

  it("前面的输出丢掉，后面的字节原样给 Mux", async () => {
    const s = new PassThrough();
    const p = awaitHelperBanner(s, NONCE, { timeoutMs: 1000 });
    s.write("Welcome to Ubuntu\nlast login ...\n");
    s.write(Buffer.concat([Buffer.from(helperBannerLine(NONCE)), Buffer.from([1, 2, 3])]));
    const o = await p;
    expect(o.kind).toBe("found");
    if (o.kind !== "found") return;
    expect(o.discarded.toString()).toContain("Welcome to Ubuntu");
    const chunks: Buffer[] = [];
    o.frames.on("data", (c: Buffer) => chunks.push(c));
    s.write(Buffer.from([4, 5]));
    s.end();
    await new Promise((r) => o.frames.once("end", r));
    expect(Buffer.concat(chunks)).toEqual(Buffer.from([1, 2, 3, 4, 5]));
  });

  it("随机数不对的握手行不算；前 64 KiB 里没有为 overflow；没找到就结束为 ended；等太久为 timeout", async () => {
    const a = new PassThrough();
    const pa = awaitHelperBanner(a, NONCE, { timeoutMs: 1000 });
    a.write(helperBannerLine("0".repeat(32)));
    a.write("x".repeat(70 * 1024));
    expect((await pa).kind).toBe("overflow");

    const b = new PassThrough();
    const pb = awaitHelperBanner(b, NONCE, { timeoutMs: 1000 });
    b.end("OPENDOTS-RUN-ERROR/1 node_missing\n");
    const ob = await pb;
    expect(ob.kind).toBe("ended");
    expect(ob.discarded.toString()).toContain("node_missing");

    const c = new PassThrough();
    expect((await awaitHelperBanner(c, NONCE, { timeoutMs: 30 })).kind).toBe("timeout");
  });
});

describe("HELLO 和事实", () => {
  it("本机的 HELLO：实例编号、限额、机器设置里给助手的部分、保留名单", () => {
    const m = fx.machine({ settings: { paths: { git: "/opt/git" }, proxy: { https: "http://p:1" }, inheritEnv: ["CUDA_HOME"], maxConcurrentHostAgents: 3 } });
    const h = buildLocalHello({ instanceId: INSTANCE, settings: m.settings, claudeRunnerHash: null, keepTmp: { agents: ["agent-x"], runs: [] } });
    expect(h).toMatchObject({ instanceId: INSTANCE, limits: LIMITS, settings: { paths: { git: "/opt/git" }, proxy: { https: "http://p:1" }, inheritEnv: ["CUDA_HOME"] } });
    expect(h.settings).not.toHaveProperty("maxConcurrentHostAgents");
    expect(h.keepTmp.agents).toEqual(["agent-x"]);
  });

  it("探测结果换成 machine.facts 的内容，过得了合同的 schema", () => {
    const f = toMachineFacts(probe(), { isolation: isolationOf("systemd-system"), probedAt: "2026-11-29T00:00:00.000Z" });
    expect(() => MachineFacts.parse(f)).not.toThrow();
    expect(f).toMatchObject({ os: "linux", arch: "x64", uid: 1000, home: "/home/me", isolation: "systemd_system_scope", diskFreeBytes: 1000 * 1024 });
    expect(f.programs.node).toEqual({ path: "/usr/bin/node", version: "24.1.0" });
    expect(f.proxy).toEqual({ https: "proxy.example.com", http: null, all: null, noProxySet: true });
    expect(f.codexHome).toBeNull();
    // 探测到的 CODEX_HOME 写进 facts（拒绝读取清单、Codex 的配置目录按它算，8.4）
    const withHome = toMachineFacts({ ...probe(), codexHome: "/data/ch" }, { isolation: "pgroup", probedAt: "2026-11-29T00:00:00.000Z" });
    expect(withHome.codexHome).toBe("/data/ch");
    expect(isolationOf("systemd-user")).toBe("systemd_user_scope");
    expect(isolationOf("cgroup")).toBe("cgroup");
    expect(isolationOf("pgroup")).toBe("pgroup");
  });

  it("断开原因写给人看", () => {
    expect(closeReasonText({ kind: "idle_timeout", idleMs: 45_000 })).toContain("45 秒没收到");
    expect(closeReasonText({ kind: "eof" })).toContain("断了");
  });
});

describe("一台机器的连接", () => {
  it("连上：探测的事实提交 machine.facts，ready 带上看到的身份，HELLO 里带保留名单", async () => {
    const w = world();
    const r = rig();
    const ctx = ctxOf(w, inProcDialer(r));
    const c = conn(ctx);
    const ready = new Promise((res) => c.once("ready", res));
    c.connect({ manual: true });
    await ready;
    expect(c.status).toBe("ready");
    expect(c.hello?.isolation).toBe("pgroup");
    expect(ctx.readies).toEqual(["mch_1"]);
    expect(w.links.map((l) => l.state)).toEqual(["connecting", "ready"]);
    expect(w.machines.get("mch_1")!.identity).toEqual(r.facts.identity);
    expect(w.machines.get("mch_1")!.facts?.isolation).toBe("pgroup");
    expect(r.hellos[0]!.keepTmp.agents).toEqual(["agent-ag_1"]);
    expect(r.hellos[0]!.instanceId).toBe(INSTANCE);
    // 连着时再 connect 什么都不做
    c.connect({ manual: true });
    await c.settled();
    expect(r.dials).toBe(1);
  });

  it("重新连上：上次的沙箱探测结果不沿用，提交成\"还没探测完\"（N1 复核第 1 条：探测完之前不派这台机器上的 Codex）", async () => {
    const w = world({ facts: sampleFacts({ sandbox: { state: "ok" } }) });
    const r = rig();
    const ctx = ctxOf(w, inProcDialer(r));
    const c = conn(ctx);
    const ready = new Promise((res) => c.once("ready", res));
    c.connect({ manual: true });
    await ready;
    const sent = w.commands.find((x) => x.body.type === "machine.facts");
    expect(sent?.body.type === "machine.facts" && sent.body.payload.facts.sandbox).toBeNull();
    expect(w.machines.get("mch_1")!.facts?.sandbox).toBeNull();
    // 提交事实在报 ready 之前
    expect(w.commands.findIndex((x) => x.body.type === "machine.facts")).toBeLessThan(w.commands.findIndex((x) => x.body.type === "machine.link" && x.body.payload.state === "ready"));
  });

  it("助手报的版本不是传过去的那一版：unsupported，不自动重试", async () => {
    const w = world();
    const r = rig({ helperVersion: "e".repeat(64) });
    const c = conn(ctxOf(w, inProcDialer(r)));
    c.connect({ manual: true });
    await until(() => w.links.some((l) => l.state === "unsupported"));
    expect(w.links.at(-1)!.reason).toContain("版本");
    await sleep(150);
    expect(r.dials).toBe(1);
    expect(c.status).toBe("idle");
    await until(() => r.helpers[0]!.mux.closed);
  });

  it("boot id 和探测时的不一样：unsupported", async () => {
    const w = world();
    const r = rig();
    r.facts = { ...r.facts, bootId: "0".repeat(32) };
    const c = conn(ctxOf(w, inProcDialer(r)));
    c.connect({ manual: true });
    await until(() => w.links.some((l) => l.state === "unsupported"));
    expect(w.links.at(-1)!.reason).toContain("boot id");
  });

  it("身份和上次记下的不一样：identity_changed 带上看到的身份，断开，不认清理结果，不自动重试", async () => {
    const w = world({ identity: { machineIdHash: "b".repeat(64), uid: 1000 } });
    const r = rig();
    const ctx = ctxOf(w, inProcDialer(r));
    const c = conn(ctx);
    c.connect({ manual: true });
    await until(() => w.links.some((l) => l.state === "identity_changed"));
    const cmd = w.commands.findLast((x) => x.body.type === "machine.link")!;
    expect(cmd.body.type === "machine.link" && cmd.body.payload.observedIdentity).toEqual(r.facts.identity);
    expect(ctx.readies).toEqual([]);
    expect(w.commands.some((x) => x.body.type === "machine.facts")).toBe(false);
    await until(() => r.helpers[0]!.mux.closed);
    await sleep(150);
    expect(r.dials).toBe(1);
    // 身份变了等你确认：connect 不连
    c.connect({ manual: true });
    await c.settled();
    expect(r.dials).toBe(1);
  });

  it("断线：offline 带上这台机器上 running 的进程记录，然后退避重连", async () => {
    const w = world();
    w.processes.set("prc_a", fx.process({ id: "prc_a", machineId: "mch_1" }));
    w.processes.set("prc_local", fx.process({ id: "prc_local", machineId: null }));
    const r = rig();
    const ctx = ctxOf(w, inProcDialer(r));
    const c = conn(ctx);
    const lost: string[][] = [];
    c.on("lost", (x) => lost.push(x.lostProcessIds));
    let readies = 0;
    c.on("ready", () => readies++);
    c.connect({ manual: true });
    await until(() => readies === 1);
    r.helpers[0]!.stop("SIGTERM");
    await until(() => readies === 2);
    expect(lost).toEqual([["prc_a"]]);
    const off = w.links.find((l) => l.state === "offline")!;
    expect(off.lost).toEqual(["prc_a"]);
    expect(off.reason).toContain("断了");
    expect(r.dials).toBe(2);
  });

  it("你断开：offline 带上要交代的进程，之后不自动重连；手动连接再连", async () => {
    const w = world();
    w.processes.set("prc_a", fx.process({ id: "prc_a", machineId: "mch_1" }));
    const r = rig();
    const c = conn(ctxOf(w, inProcDialer(r)));
    c.connect({ manual: true });
    await until(() => c.status === "ready");
    await c.disconnect("你断开了和服务器的连接");
    expect(w.links.at(-1)).toEqual({ state: "offline", reason: "你断开了和服务器的连接", lost: ["prc_a"] });
    await until(() => r.helpers[0]!.mux.closed);
    await sleep(150);
    expect(r.dials).toBe(1);
    c.connect({ manual: true });
    await until(() => c.status === "ready");
    expect(r.dials).toBe(2);
  });

  it("认证失败、指纹不对不自动重试；手动连接马上试", async () => {
    const w = world();
    const r = rig({ fail: (n) => (n === 1 ? new DialError("auth_failed", "ssh 认证失败", { retry: false }) : n === 2 ? new DialError("host_key_changed", "指纹变了", { retry: false, observedHostKeys: [FP] }) : null) });
    const c = conn(ctxOf(w, inProcDialer(r)));
    c.connect({ manual: true });
    await c.settled();
    await sleep(100);
    expect(r.dials).toBe(1);
    expect(w.links.at(-1)!.state).toBe("auth_failed");
    c.connect({ manual: true });
    await c.settled();
    expect(w.links.at(-1)!.state).toBe("host_key_changed");
    const hk = w.commands.findLast((x) => x.body.type === "machine.link")!;
    expect(hk.body.type === "machine.link" && hk.body.payload.observedHostKeys).toEqual([FP]);
    await sleep(100);
    expect(r.dials).toBe(2);
  });

  it("退避（4.7）：5 秒、15 秒、1 分钟，之后每 5 分钟；手动连接重置", async () => {
    vi.useFakeTimers();
    const w = world();
    const r = rig({ fail: () => new DialError("offline", "连不上", { retry: true }) });
    const c = conn(ctxOf(w, inProcDialer(r), { backoffMs: BACKOFF_MS, linkDebounceMs: 60_000 }));
    c.connect();
    await vi.advanceTimersByTimeAsync(0);
    expect(r.dials).toBe(1);
    expect(c.status).toBe("backoff");
    const steps: [number, number][] = [
      [4_999, 1],
      [1, 2],
      [14_999, 2],
      [1, 3],
      [59_999, 3],
      [1, 4],
      [299_999, 4],
      [1, 5],
      [300_000, 6],
    ];
    for (const [ms, n] of steps) {
      await vi.advanceTimersByTimeAsync(ms);
      expect(r.dials).toBe(n);
    }
    // 手动连接：马上试，退避从 5 秒重新算
    c.connect({ manual: true });
    await vi.advanceTimersByTimeAsync(0);
    expect(r.dials).toBe(7);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(r.dials).toBe(8);
    // 一直失败时 link 不来回刷：connecting / offline 一分钟最多一条
    expect(w.links.length).toBeLessThan(12);
    c.kill();
  });

  it("心跳（3.6）：收到任何帧都算活着，不只是 PONG；什么都收不到才断开", async () => {
    const w = world();
    const r = rig({ framesFilter: dropPong });
    const c = conn(ctxOf(w, inProcDialer(r), { heartbeat: { pingIntervalMs: 20, idleTimeoutMs: 150 }, backoffMs: [60_000] }));
    c.connect({ manual: true });
    await until(() => c.status === "ready");
    // PONG 全被丢掉，助手每 40 毫秒发一个事件：连接一直活着
    const tick = setInterval(() => r.emit?.({ event: "proc.exited", processId: "prc_x" }), 40);
    await sleep(500);
    expect(c.status).toBe("ready");
    clearInterval(tick);
    await until(() => c.status !== "ready", 2000);
    await c.link.flush();
    expect(w.links.at(-1)!.state).toBe("offline");
    expect(w.links.at(-1)!.reason).toContain("没收到服务器的任何数据");
  });

  it("心跳：PONG 照常来时一直连着", async () => {
    const w = world();
    const r = rig();
    const c = conn(ctxOf(w, inProcDialer(r), { heartbeat: { pingIntervalMs: 20, idleTimeoutMs: 150 } }));
    c.connect({ manual: true });
    await until(() => c.status === "ready");
    await sleep(500);
    expect(c.status).toBe("ready");
  });

  it("关闭（2.8）：关 stdin，助手收尾退出；link 记 offline，不再重连", async () => {
    const w = world();
    const r = rig();
    const c = conn(ctxOf(w, inProcDialer(r)));
    c.connect({ manual: true });
    await until(() => c.status === "ready");
    const t0 = Date.now();
    await c.shutdown(5_000);
    expect(Date.now() - t0).toBeLessThan(2_000);
    expect(c.status).toBe("stopped");
    const reason = await r.helpers[0]!.done;
    expect(reason.kind).toBe("eof");
    expect(w.links.at(-1)).toEqual({ state: "offline", reason: "OpenDots 关闭了", lost: [] });
    c.connect({ manual: true });
    await sleep(100);
    expect(r.dials).toBe(1);
  });

  it("断线之后才登记上的进程（P1 复核第 1 条）：压着的 offline 换成带上它的、马上提交；还连着这条会话时不报", async () => {
    const w = world();
    const r = rig();
    const c = conn(ctxOf(w, inProcDialer(r), { backoffMs: [600_000] }));
    c.connect({ manual: true });
    await until(() => c.status === "ready");
    const s = c.current!;
    // 还连着（onClosed 还没跑）：什么都不做，断线时 onClosed 自己读库
    c.reportLateLost(s, ["prc_x"]);
    expect(w.links.map((l) => l.state)).toEqual(["connecting", "ready"]);
    r.helpers[0]!.stop("SIGTERM");
    await until(() => c.status === "backoff");
    // 库里没有 running 的：offline 被去抖压着（刚报过 ready），core 还没看到
    await sleep(30);
    expect(w.links.map((l) => l.state)).toEqual(["connecting", "ready"]);
    expect(c.link.pendingState).toBe("offline");
    c.reportLateLost(s, ["prc_x"]);
    await c.link.idle();
    expect(w.links.at(-1)).toMatchObject({ state: "offline", lost: ["prc_x"] });
    expect(w.links.at(-1)!.reason).toContain("断了");
    expect(c.link.pendingState).toBeNull();
  });

  it("报 ready 之前先等 beforeReady（旧连接上的 process.started 定下来）；等的时候会话断了按连接失败处理，不停在 connecting", async () => {
    const w = world();
    const r = rig();
    let release!: () => void;
    let gate = new Promise<void>((res) => (release = res));
    const waits: string[] = [];
    const c = conn(
      ctxOf(w, inProcDialer(r), {
        backoffMs: [30],
        beforeReady: async (id) => {
          waits.push(id);
          await gate;
        },
      }),
    );
    c.connect({ manual: true });
    await until(() => waits.length === 1);
    await sleep(30);
    expect(c.status).toBe("connecting");
    expect(c.current).toBeNull();
    expect(w.links.some((l) => l.state === "ready")).toBe(false);
    release();
    await until(() => c.status === "ready");
    expect(w.links.at(-1)!.state).toBe("ready");

    // 第二次：等的时候助手没了
    gate = new Promise<void>((res) => (release = res));
    r.helpers[0]!.stop("SIGTERM");
    await until(() => waits.length === 2);
    r.helpers[1]!.stop("SIGTERM");
    await until(() => r.helpers[1]!.mux.closed);
    await sleep(20);
    release();
    await until(() => c.status === "ready" && r.dials === 3);
    gate = Promise.resolve();
  });

  it("握手超时（P1 那条）：按连接失败退避重连，下次连上；不用你手动断开", async () => {
    const w = world();
    let n = 0;
    const r = rig({
      prepare: () => {
        n++;
        // 第一个助手一直不回 HELLO（比如还在等上一个助手放锁）
        if (n === 1) return new Promise<PrepareResult>(() => {});
        return { isolation: "pgroup", forwardPort: null, cleanup: { gone: [], stuck: [], unknown: [] } };
      },
    });
    const c = conn(ctxOf(w, inProcDialer(r), { handshakeTimeoutMs: 80, backoffMs: [30], linkDebounceMs: 0 }));
    c.connect({ manual: true });
    await until(() => c.status === "ready");
    expect(r.dials).toBe(2);
    expect(w.links.some((l) => l.state === "offline" && (l.reason ?? "").includes("HELLO"))).toBe(true);
    expect(w.links.at(-1)!.state).toBe("ready");
  });

  it("重连登记超时（P1 那条）：beforeReady 等不到（false）时不报 ready，退避重连；下次都定下来了才报 ready", async () => {
    const w = world();
    const r = rig();
    const answers = [false, true];
    const waits: number[] = [];
    const c = conn(
      ctxOf(w, inProcDialer(r), {
        backoffMs: [30],
        linkDebounceMs: 0,
        beforeReady: async () => {
          waits.push(r.dials);
          return answers.shift() ?? true;
        },
      }),
    );
    c.connect({ manual: true });
    await until(() => c.status === "ready");
    expect(waits).toEqual([1, 2]);
    expect(r.dials).toBe(2);
    // 第一次没报 ready（那次的清理结果不认），报的是连接失败
    expect(w.links.filter((l) => l.state === "ready")).toHaveLength(1);
    expect(w.links.some((l) => l.state === "offline" && (l.reason ?? "").includes("还没登记完"))).toBe(true);
    // 第一个助手被关掉了（没发过请求：它报的运行记录留着，下次再报）
    await until(() => r.helpers[0]!.mux.closed);
  });

  it("断线之后才登记上的进程、新连接已经 ready 了（P1 那条）：断开、退避重连，offline 带上它", async () => {
    const w = world();
    const r = rig();
    const c = conn(ctxOf(w, inProcDialer(r), { backoffMs: [30] }));
    c.connect({ manual: true });
    await until(() => c.status === "ready");
    const old = c.current!;
    r.helpers[0]!.stop("SIGTERM");
    await until(() => c.status === "ready" && r.dials === 2);
    w.processes.set("prc_late", fx.process({ id: "prc_late", machineId: "mch_1" }));
    c.reportLateLost(old, ["prc_late"]);
    expect(c.status).toBe("backoff");
    await c.link.idle();
    expect(w.links.at(-1)).toMatchObject({ state: "offline", lost: ["prc_late"] });
    await until(() => c.status === "ready" && r.dials === 3);
  });

  it("停用、没确认指纹、没实例编号的不连", async () => {
    const w = world({ enabled: false });
    const r = rig();
    const c = conn(ctxOf(w, inProcDialer(r)));
    c.connect({ manual: true });
    await c.settled();
    expect(r.dials).toBe(0);
    const w2 = world({ hostKeys: [] });
    const c2 = conn(ctxOf(w2, inProcDialer(r)));
    c2.connect({ manual: true });
    await c2.settled();
    expect(r.dials).toBe(0);
    const w3 = world();
    const c3 = conn(ctxOf(w3, inProcDialer(r), { instanceId: () => null }));
    c3.connect({ manual: true });
    await c3.settled();
    expect(r.dials).toBe(0);
    expect(w3.links.at(-1)!.reason).toContain("实例编号");
  });
});

describe("连接管理（registry）", () => {
  function registry(w: World, r: Rig, extra: Partial<ConstructorParameters<typeof MachineRegistry>[0]> = {}) {
    const store = {
      get: (c: string, id: string) => (c === "machines" ? (w.machines.get(id) ?? null) : c === "processes" ? (w.processes.get(id) ?? null) : null),
      find: (c: string, where: Record<string, unknown>) => {
        const all: Record<string, unknown>[] = c === "machines" ? [...w.machines.values()] : c === "processes" ? [...w.processes.values()] : [];
        return all.filter((x) => Object.entries(where).every(([k, v]) => x[k] === v));
      },
      platformState: (k: string) => (k === "remote_instance" ? { instanceId: INSTANCE } : null),
    };
    let n = 0;
    return new MachineRegistry({
      store: store as never,
      bus: { submit: submitTo(w) },
      clock: { now: () => new Date().toISOString(), nowMs: () => Date.now() },
      logger: quietLog,
      platform: "linux",
      hostEnv: {},
      knownHostsPath: "/nonexistent/opendots-test/known_hosts",
      pendingKeysPath: "/nonexistent/opendots-test/pending_known_hosts",
      tmpDir: "/nonexistent/opendots-test/tmp",
      payload: async () => ({ helper: Buffer.from("x"), runner: null }),
      sshProgram: () => "/usr/bin/false",
      dialer: inProcDialer(r),
      newId: () => `id${++n}`,
      tuning: { heartbeat: null, backoffMs: [30] },
      ...extra,
    });
  }

  it("启动：重启前记成连着的先记 offline，再自动连；认证失败、停用的不连", async () => {
    const w = world({ link: { state: "ready", reason: null, since: "2026-11-15T00:00:00.000Z" } });
    w.machines.set("mch_2", fx.machine({ id: "mch_2", name: "b", sshAlias: "b", hostKeys: [FP], link: { state: "auth_failed", reason: "x", since: "2026-11-15T00:00:00.000Z" } }));
    w.machines.set("mch_3", fx.machine({ id: "mch_3", name: "c", sshAlias: "c", hostKeys: [FP], enabled: false }));
    const r = rig();
    const reg = registry(w, r);
    await reg.start();
    await until(() => reg.get("mch_1")?.status === "ready");
    expect(w.links.map((l) => l.state)).toEqual(["offline", "connecting", "ready"]);
    expect(w.links[0]!.reason).toContain("重启");
    expect(reg.get("mch_2")).toBeNull();
    expect(reg.get("mch_3")).toBeNull();
    expect(r.dials).toBe(1);
    const cmd = w.commands[0]!;
    expect(cmd.actor).toBe("runtime");
    expect(cmd.commandId).toBe("cmd:remote:machine.link:id1");
    await reg.shutdown(2_000);
    expect(w.links.at(-1)!.reason).toBe("OpenDots 关闭了");
    await r.helpers[0]!.done;
  });

  it("清理结果：只认这台机器上 running 的；接受了再提交 process.exited（重启前留下的 restart_cleanup）", async () => {
    const w = world();
    w.processes.set("prc_a", fx.process({ id: "prc_a", machineId: "mch_1" }));
    w.processes.set("prc_b", fx.process({ id: "prc_b", machineId: "mch_1" }));
    w.processes.set("prc_c", fx.process({ id: "prc_c", machineId: "mch_1" }));
    w.processes.set("prc_other", fx.process({ id: "prc_other", machineId: "mch_9" }));
    const reg = registry(w, rig());
    const hello: HelperHello = { protocol: 1, helperVersion: HV, bootId: "0".repeat(32), identity: { machineIdHash: "a".repeat(64), uid: 1 }, isolation: "pgroup", forwardPort: null, cleanup: { gone: ["prc_a", "prc_other", "prc_zz"], stuck: ["prc_b", "prc_a"], unknown: [] } };
    await reg.reportCleanup("mch_1", hello);
    const cleaned = w.commands.find((x) => x.body.type === "machine.cleaned")!;
    expect(cleaned.body.payload).toEqual({ machineId: "mch_1", gone: ["prc_a"], stuck: ["prc_b"], unknown: [], unmentioned: ["prc_c"] });
    const exited = w.commands.filter((x) => x.body.type === "process.exited").map((x) => x.body.payload);
    expect(exited).toEqual([{ processId: "prc_a", exitCode: null, signal: null, terminateReason: "restart_cleanup" }]);
  });

  it("清理结果被拒（core 还不收）：不提交 process.exited；没有 running 也没有待确认的不提交", async () => {
    const w = world();
    w.reject.add("machine.cleaned");
    w.processes.set("prc_a", fx.process({ id: "prc_a", machineId: "mch_1" }));
    const reg = registry(w, rig());
    const hello: HelperHello = { protocol: 1, helperVersion: HV, bootId: "0".repeat(32), identity: { machineIdHash: "a".repeat(64), uid: 1 }, isolation: "pgroup", forwardPort: null, cleanup: { gone: ["prc_a"], stuck: [], unknown: [] } };
    await reg.reportCleanup("mch_1", hello);
    expect(w.commands.map((x) => x.body.type)).toEqual(["machine.cleaned"]);
    const w2 = world();
    const reg2 = registry(w2, rig());
    await reg2.reportCleanup("mch_1", { ...hello, cleanup: { gone: [], stuck: [], unknown: [] } });
    expect(w2.commands).toEqual([]);
  });

  it("这次运行里断线交代过的，重连后助手说清掉了：machine_lost", async () => {
    const w = world();
    w.processes.set("prc_a", fx.process({ id: "prc_a", machineId: "mch_1" }));
    const r = rig();
    const reg = registry(w, r);
    reg.connection("mch_1").connect({ manual: true });
    await until(() => reg.get("mch_1")?.status === "ready");
    r.prepare = () => ({ isolation: "pgroup", forwardPort: null, cleanup: { gone: ["prc_a"], stuck: [], unknown: [] } });
    r.helpers[0]!.stop("SIGTERM");
    await until(() => w.commands.some((x) => x.body.type === "process.exited"));
    const exited = w.commands.find((x) => x.body.type === "process.exited")!;
    expect(exited.body.payload).toMatchObject({ processId: "prc_a", terminateReason: "machine_lost" });
    expect(w.processes.get("prc_a")!.status).toBe("exited");
    await reg.shutdown(2_000);
  });

  it("本机记下结束（process.exited 接受了）以后才让助手删运行记录；本机已经不是 running 的也删；没提交成的不删（N1 复核 LIFE-7）", async () => {
    const w = world();
    w.processes.set("prc_a", fx.process({ id: "prc_a", machineId: "mch_1" }));
    w.processes.set("prc_b", fx.process({ id: "prc_b", machineId: "mch_1" }));
    w.processes.set("prc_old", fx.process({ id: "prc_old", machineId: "mch_1", status: "exited" }));
    w.reject.add("process.exited:prc_b");
    const submit = submitTo(w);
    const r = rig();
    const reg = registry(w, r, {
      bus: {
        submit: async (cmd: Command) =>
          cmd.body.type === "process.exited" && w.reject.has(`process.exited:${cmd.body.payload.processId}`)
            ? { status: "rejected" as const, commandId: cmd.commandId, code: "invalid_state", message: "不收", duplicate: false }
            : submit(cmd),
      },
    });
    reg.connection("mch_1").connect({ manual: true });
    await until(() => reg.get("mch_1")?.status === "ready");
    r.prepare = () => ({ isolation: "pgroup", forwardPort: null, cleanup: { gone: ["prc_a", "prc_b", "prc_old"], stuck: [], unknown: [] } });
    r.helpers[0]!.stop("SIGTERM");
    await until(() => r.forgets.length >= 2);
    await sleep(50);
    expect(w.processes.get("prc_a")!.status).toBe("exited");
    expect(w.processes.get("prc_b")!.status).toBe("running");
    expect(r.forgets.sort()).toEqual(["prc_a", "prc_old"]);
    await reg.shutdown(2_000);
  });

  it("助手报了没了、本机还不认识的编号不让助手删记录，记着等它落库（LIFE-7 和 GA 合起来）", async () => {
    const w = world();
    w.processes.set("prc_old", fx.process({ id: "prc_old", machineId: "mch_1", status: "exited" }));
    const r = rig();
    const reg = registry(w, r);
    reg.connection("mch_1").connect({ manual: true });
    await until(() => reg.get("mch_1")?.status === "ready");
    r.prepare = () => ({ isolation: "pgroup", forwardPort: null, cleanup: { gone: ["prc_old", "prc_new"], stuck: [], unknown: [] } });
    r.helpers[0]!.stop("SIGTERM");
    await until(() => r.forgets.length >= 1);
    await sleep(50);
    expect(r.forgets).toEqual(["prc_old"]);
    // 后来落库成 running、助手没再提：照样算没了
    w.processes.set("prc_new", fx.process({ id: "prc_new", machineId: "mch_1" }));
    const hello: HelperHello = { protocol: 1, helperVersion: HV, bootId: "0".repeat(32), identity: { machineIdHash: "a".repeat(64), uid: 1 }, isolation: "pgroup", forwardPort: null, cleanup: { gone: [], stuck: [], unknown: [] } };
    expect(await reg.reportCleanup("mch_1", hello)).toEqual(["prc_new"]);
    await reg.shutdown(2_000);
  });

  it("清理结果被拒：一个运行记录都不让助手删", async () => {
    const w = world();
    w.reject.add("machine.cleaned");
    w.processes.set("prc_a", fx.process({ id: "prc_a", machineId: "mch_1" }));
    const r = rig();
    const reg = registry(w, r);
    reg.connection("mch_1").connect({ manual: true });
    await until(() => reg.get("mch_1")?.status === "ready");
    r.prepare = () => ({ isolation: "pgroup", forwardPort: null, cleanup: { gone: ["prc_a"], stuck: [], unknown: [] } });
    r.helpers[0]!.stop("SIGTERM");
    await until(() => w.commands.filter((x) => x.body.type === "machine.cleaned").length > 0);
    await sleep(100);
    expect(r.forgets).toEqual([]);
    await reg.shutdown(2_000);
  });

  it("清理结果不报这次连接起的进程（4.4 第 5 步，P1 复核第 1 条）；重连前等旧连接上的 process.started", async () => {
    const w = world();
    const r = rig();
    const settles: string[] = [];
    let mine: string[] = [];
    let seen: unknown = null;
    const reg = registry(w, r, {
      remoteProcesses: () => ({
        settleStarts: async (id) => {
          settles.push(id);
          return true;
        },
        sessionProcessIds: (s) => {
          seen = s;
          return mine;
        },
      }),
    });
    reg.connection("mch_1").connect({ manual: true });
    await until(() => reg.get("mch_1")?.status === "ready");
    expect(settles).toEqual(["mch_1"]);
    w.processes.set("prc_old", fx.process({ id: "prc_old", machineId: "mch_1" }));
    w.processes.set("prc_new", fx.process({ id: "prc_new", machineId: "mch_1" }));
    mine = ["prc_new"];
    const hello: HelperHello = { protocol: 1, helperVersion: HV, bootId: "0".repeat(32), identity: { machineIdHash: "a".repeat(64), uid: 1 }, isolation: "pgroup", forwardPort: null, cleanup: { gone: ["prc_new"], stuck: [], unknown: [] } };
    await reg.reportCleanup("mch_1", hello);
    expect(seen).toBe(reg.get("mch_1")!.current);
    const cleaned = w.commands.find((x) => x.body.type === "machine.cleaned")!;
    expect(cleaned.body.payload).toEqual({ machineId: "mch_1", gone: [], stuck: [], unknown: [], unmentioned: ["prc_old"] });
    await reg.shutdown(2_000);
  });

  it("断线之后才登记上的进程：重连确认清掉时按 machine_lost 提交", async () => {
    const w = world();
    const r = rig();
    const reg = registry(w, r, { tuning: { heartbeat: null, backoffMs: [600_000] } });
    reg.connection("mch_1").connect({ manual: true });
    await until(() => reg.get("mch_1")?.status === "ready");
    const s = reg.get("mch_1")!.current!;
    r.helpers[0]!.stop("SIGTERM");
    await until(() => reg.get("mch_1")?.status === "backoff");
    w.processes.set("prc_late", fx.process({ id: "prc_late", machineId: "mch_1" }));
    reg.reportLateLost("mch_1", s, ["prc_late"]);
    await reg.get("mch_1")!.link.idle();
    expect(w.links.at(-1)).toMatchObject({ state: "offline", lost: ["prc_late"] });
    // 再报一次（交代过了）不重复
    reg.reportLateLost("mch_1", s, ["prc_late"]);
    await reg.get("mch_1")!.link.idle();
    expect(w.links.filter((l) => l.lost.includes("prc_late"))).toHaveLength(1);
    r.prepare = () => ({ isolation: "pgroup", forwardPort: null, cleanup: { gone: ["prc_late"], stuck: [], unknown: [] } });
    reg.connection("mch_1").connect({ manual: true });
    await until(() => w.commands.some((x) => x.body.type === "process.exited"));
    expect(w.commands.find((x) => x.body.type === "process.exited")!.body.payload).toMatchObject({ processId: "prc_late", terminateReason: "machine_lost" });
    await reg.shutdown(2_000);
  });

  it("重连登记超时（P1 那条）：先不报 ready、退避重连，晚到的登记补报 offline；下次助手再报清理结果时确认清掉、按 machine_lost 提交", async () => {
    const w = world();
    const r = rig();
    let s: unknown = null;
    let settleCalls = 0;
    let reg!: MachineRegistry;
    reg = registry(w, r, {
      tuning: { heartbeat: null, backoffMs: [30], linkDebounceMs: 0 },
      remoteProcesses: () => ({
        settleStarts: async () => {
          settleCalls++;
          if (settleCalls !== 2) return true;
          // 第二次连接（断线后的重连）：旧连接上的 process.started 等超时了，之后才落库、补报
          setTimeout(() => {
            w.processes.set("prc_late", fx.process({ id: "prc_late", machineId: "mch_1" }));
            reg.reportLateLost("mch_1", s as never, ["prc_late"]);
          }, 5);
          return false;
        },
        sessionProcessIds: () => [],
      }),
    });
    // 助手每次都报 prc_late 没了（没收到过请求的助手不删运行记录，下次还报）
    r.prepare = () => ({ isolation: "pgroup", forwardPort: null, cleanup: { gone: ["prc_late"], stuck: [], unknown: [] } });
    reg.connection("mch_1").connect({ manual: true });
    await until(() => reg.get("mch_1")?.status === "ready");
    s = reg.get("mch_1")!.current;
    r.helpers[0]!.stop("SIGTERM");
    await until(() => w.commands.some((x) => x.body.type === "process.exited"), 5000);
    expect(settleCalls).toBe(3);
    expect(r.dials).toBe(3);
    const late = w.links.find((l) => l.lost.includes("prc_late"))!;
    expect(late.state).toBe("offline");
    // 登记超时的那次没报 ready、没报清理结果；第三次连上时才认它
    const cleaned = w.commands.filter((x) => x.body.type === "machine.cleaned").map((x) => x.body.payload);
    expect(cleaned).toEqual([{ machineId: "mch_1", gone: ["prc_late"], stuck: [], unknown: [], unmentioned: [] }]);
    expect(w.commands.find((x) => x.body.type === "process.exited")!.body.payload).toMatchObject({ processId: "prc_late", terminateReason: "machine_lost" });
    expect(w.processes.get("prc_late")!.status).toBe("exited");
    await reg.shutdown(2_000);
  });

  it("助手报了没了、当时本机还不认识的编号：记着，以后它落库成 running、助手没再提时照样认作没了", async () => {
    const w = world();
    const reg = registry(w, rig());
    const hello = (gone: string[]): HelperHello => ({ protocol: 1, helperVersion: HV, bootId: "0".repeat(32), identity: { machineIdHash: "a".repeat(64), uid: 1 }, isolation: "pgroup", forwardPort: null, cleanup: { gone, stuck: [], unknown: [] } });
    await reg.reportCleanup("mch_1", hello(["prc_x"]));
    expect(w.commands).toEqual([]);
    w.processes.set("prc_x", fx.process({ id: "prc_x", machineId: "mch_1" }));
    w.processes.set("prc_y", fx.process({ id: "prc_y", machineId: "mch_1" }));
    await reg.reportCleanup("mch_1", hello([]));
    const cleaned = w.commands.find((x) => x.body.type === "machine.cleaned")!;
    expect(cleaned.body.payload).toEqual({ machineId: "mch_1", gone: ["prc_x"], stuck: [], unknown: [], unmentioned: ["prc_y"] });
    expect(w.processes.get("prc_x")!.status).toBe("exited");
    // 用过就忘：同一个编号不会再认第二次
    w.processes.set("prc_x", fx.process({ id: "prc_x", machineId: "mch_1" }));
    w.commands.length = 0;
    await reg.reportCleanup("mch_1", hello([]));
    expect(w.commands.find((x) => x.body.type === "machine.cleaned")!.body.payload).toMatchObject({ gone: [], unmentioned: ["prc_x", "prc_y"] });
  });

  it("machine.connect：connect 不等连上；删了的机器 disconnect 扔掉连接", async () => {
    const w = world();
    const r = rig();
    const reg = registry(w, r);
    const h = reg.handlers();
    const effect = (action: "connect" | "disconnect" | "reconnect") => ({ body: { payload: { machineId: "mch_1", action } } }) as never;
    await h["machine.connect"](effect("connect"), {} as never);
    await until(() => reg.get("mch_1")?.status === "ready");
    await h["machine.connect"](effect("reconnect"), {} as never);
    await until(() => r.dials === 2 && reg.get("mch_1")?.status === "ready");
    w.machines.delete("mch_1");
    await h["machine.connect"](effect("disconnect"), {} as never);
    expect(reg.get("mch_1")).toBeNull();
    await until(() => r.helpers.every((x) => x.mux.closed));
    await expect(h["machine.connect"](effect("connect"), {} as never)).rejects.toThrow("已经删了");
    await reg.shutdown(100);
  });
});
