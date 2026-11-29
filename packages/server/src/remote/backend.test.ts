// SPDX-License-Identifier: GPL-3.0-or-later
// 远端进程（m7-spec 3.2、4.2、4.6 第 6 条、4.9、12.4 第 2、3 条）：RemoteProcessManager 经助手起进程、登记、退出、断线。
// 助手是真的 Helper（@opendots/remote-helper）的协议层，接在进程内的一对 PassThrough 上；proc.* 是测试自己的假处理函数，
// 不起任何真进程（真助手管进程的端到端用例在 testkit 的 m7-p1-remote-process.test.ts）。
import { randomBytes } from "node:crypto";
import { PassThrough } from "node:stream";
import { afterEach, describe, expect, it } from "vitest";
import { type Command, type CommandOutcome, type ManagedProcess, parseRemoteProcessContainer, type SpawnSpec } from "@opendots/contracts";
import { Helper, type HelperFacts } from "@opendots/remote-helper";
import { type Channel, type Mux, OpError, type ProcSpawnParams, type RpcServer } from "@opendots/remote-helper/protocol";
import { fx } from "../store/fixtures.ts";
import { procKindOf, RemoteProcessManager, RemoteSpawnError } from "./backend.ts";
import { isMachineUnavailableError } from "./errors.ts";
import { awaitHelperBanner, buildLocalHello, LocalMuxSession } from "./mux.ts";

const INSTANCE = "0123456789abcdef0123456789abcdef";
const MACHINE = "mch_p1";
const BOOT = "b".repeat(32);
const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));
async function until(cond: () => boolean, timeoutMs = 3000): Promise<void> {
  const end = Date.now() + timeoutMs;
  while (!cond()) {
    if (Date.now() > end) throw new Error("等太久");
    await sleep(5);
  }
}

interface FakeProc {
  params: ProcSpawnParams;
  stdin: Channel;
  stdout: Channel;
  stderr: Channel;
  stdinData: string;
}

/** 助手那头的假 proc.*：收下通道，不起进程；由测试决定输出和退出。 */
class FakeProcs {
  readonly procs = new Map<string, FakeProc>();
  readonly calls: { op: string; params: unknown }[] = [];
  mux: Mux | null = null;
  emit: RpcServer["emitEvent"] | null = null;
  bootId = BOOT;
  spawnError: OpError | null = null;
  terminateExited = true;
  /** proc.terminate 时自己退出（像真的杀掉了）。 */
  exitOnTerminate = true;

  handlers() {
    return ({ mux, emit }: { mux: Mux; emit: RpcServer["emitEvent"] }) => {
      this.mux = mux;
      this.emit = emit;
      return {
        "proc.spawn": async (raw: unknown) => {
          const params = raw as ProcSpawnParams;
          this.calls.push({ op: "proc.spawn", params });
          if (this.spawnError) throw this.spawnError;
          const stdin = mux.acceptChannel(params.stdio.stdin);
          const stdout = mux.acceptChannel(params.stdio.stdout);
          const stderr = mux.acceptChannel(params.stdio.stderr);
          stdin.end();
          stdout.resume();
          stderr.resume();
          const p: FakeProc = { params, stdin, stdout, stderr, stdinData: "" };
          stdin.setEncoding("utf8");
          stdin.on("data", (c: string) => (p.stdinData += c));
          this.procs.set(params.processId, p);
          return { pid: 4242, startTicks: 1, startedAtOs: "2026-11-29T00:00:00.000Z", container: "pgid:4242", bootId: this.bootId, file: `/usr/bin/${params.command}` };
        },
        "proc.terminate": async (raw: unknown) => {
          const { processId } = raw as { processId: string };
          this.calls.push({ op: "proc.terminate", params: raw });
          if (!this.procs.has(processId)) throw new OpError("unknown_process", "没有");
          if (this.exitOnTerminate) setTimeout(() => this.exit(processId, null, "SIGKILL"), 5);
          return { exited: this.terminateExited };
        },
        "proc.forget": async (raw: unknown) => {
          this.calls.push({ op: "proc.forget", params: raw });
          return { forgotten: true };
        },
      };
    };
  }

  out(processId: string, text: string): void {
    this.procs.get(processId)!.stdout.write(text);
  }

  /** 进程树结束：stdout、stderr 发完 END，再发 proc.exited（照 H2 的顺序）。 */
  exit(processId: string, code: number | null, signal: string | null = null): void {
    const p = this.procs.get(processId);
    if (!p) return;
    this.procs.delete(processId);
    p.stdout.end();
    p.stderr.end();
    setTimeout(() => this.emit?.({ event: "proc.exited", processId, code, signal }), 5);
  }

  ops(op: string): unknown[] {
    return this.calls.filter((c) => c.op === op).map((c) => c.params);
  }
}

interface Rig {
  fake: FakeProcs;
  session: LocalMuxSession;
  helper: Helper;
  commands: Command[];
  reject: Set<string>;
  /** 这几种命令提交时先停住，等测试放行（模拟总线忙）。 */
  hold: Map<string, Promise<void>>;
  /** 正停在 hold 上的命令种类。 */
  holding: string[];
  lateLost: { machineId: string; session: LocalMuxSession; processIds: string[] }[];
  pm: RemoteProcessManager;
  linkOrder: string[];
  down: () => void;
}

const rigs: Rig[] = [];

async function rig(opts: { linkSettled?: () => Promise<void>; noSession?: boolean; onLateLost?: () => void; localSecrets?: { name: string; value: string }[] } = {}): Promise<Rig> {
  const fake = new FakeProcs();
  const up = new PassThrough();
  const downStream = new PassThrough();
  const nonce = randomBytes(16).toString("hex");
  const facts: HelperFacts = { helperVersion: "d".repeat(64), bootId: BOOT, identity: { machineIdHash: "a".repeat(64), uid: 1000 } };
  const helper = new Helper({ instanceId: INSTANCE, nonce, input: up, output: downStream, log: () => {}, facts: async () => facts, heartbeat: null, handlers: fake.handlers() });
  helper.mux.once("close", () => downStream.end());
  const banner = await awaitHelperBanner(downStream, nonce, { timeoutMs: 2000 });
  if (banner.kind !== "found") throw new Error(banner.kind);
  const session = new LocalMuxSession({ input: banner.frames, output: up, heartbeat: null });
  await session.handshake(buildLocalHello({ instanceId: INSTANCE, settings: fx.machine().settings, claudeRunnerHash: null, keepTmp: { agents: [], runs: [] } }), 2000);
  const commands: Command[] = [];
  const reject = new Set<string>();
  const hold = new Map<string, Promise<void>>();
  const holding: string[] = [];
  const lateLost: Rig["lateLost"] = [];
  const linkOrder: string[] = [];
  let n = 0;
  const pm = new RemoteProcessManager({
    sink: {
      async submit(cmd: Command): Promise<CommandOutcome> {
        const h = hold.get(cmd.body.type);
        if (h) {
          holding.push(cmd.body.type);
          await h;
          holding.splice(holding.indexOf(cmd.body.type), 1);
        }
        commands.push(cmd);
        if (reject.has(cmd.body.type)) return { status: "rejected", commandId: cmd.commandId, code: "bad_request", message: "不行", duplicate: false };
        return { status: "accepted", commandId: cmd.commandId, sequence: commands.length, result: null, duplicate: false };
      },
    },
    ids: { newId: (k) => `${k === "process" ? "prc" : k}_${++n}` },
    clock: { now: () => "2026-11-29T00:00:00.000Z", nowMs: () => 0 },
    session: (id) => (id === MACHINE && !opts.noSession ? session : null),
    ...(opts.linkSettled ? { linkSettled: () => opts.linkSettled!() } : {}),
    lateLost: (machineId, s, processIds) => {
      lateLost.push({ machineId, session: s, processIds });
      opts.onLateLost?.();
    },
    streamCloseTimeoutMs: 500,
    terminateTimeoutMs: 1000,
    ...(opts.localSecrets ? { localSecrets: () => opts.localSecrets! } : {}),
  });
  const r: Rig = {
    fake,
    session,
    helper,
    commands,
    reject,
    hold,
    holding,
    lateLost,
    pm,
    linkOrder,
    down: () => {
      helper.mux.close({ kind: "closed", message: "断了" });
      up.destroy();
    },
  };
  rigs.push(r);
  return r;
}

afterEach(() => {
  for (const r of rigs.splice(0)) r.down();
});

function spec(over: Partial<SpawnSpec> = {}): SpawnSpec {
  return {
    machine: { kind: "remote", machineId: MACHINE },
    owner: { kind: "agent", id: "agt_1" },
    agentId: "agt_1",
    generation: 1,
    command: "codex",
    args: ["app-server", "--x y"],
    cwd: "/home/u/repo",
    env: { PATH: "/home/u/bin:/usr/bin" },
    ...over,
  };
}

/** 让这种命令的提交停住，返回放行的函数。 */
function gate(r: Rig, type: string): () => void {
  let release!: () => void;
  r.hold.set(type, new Promise<void>((res) => (release = res)));
  return () => {
    r.hold.delete(type);
    release();
  };
}

const bodies = (r: Rig, type: string) => r.commands.filter((c) => c.body.type === type).map((c) => c.body.payload as Record<string, unknown>);

describe("RemoteProcessManager", () => {
  it("经助手起进程：process.started 带机器、remote: 容器、按 posix 拼的命令行；输出、输入走通道；退出后提交 process.exited 再 proc.forget", async () => {
    const r = await rig();
    const child = await r.pm.spawn(spec());
    const [sp] = r.fake.ops("proc.spawn") as ProcSpawnParams[];
    expect(sp).toMatchObject({ processId: child.processId, kind: "agent", command: "codex", args: ["app-server", "--x y"], cwd: "/home/u/repo", env: { PATH: "/home/u/bin:/usr/bin" }, scratch: null });
    const [started] = bodies(r, "process.started");
    expect(started).toMatchObject({ processId: child.processId, machineId: MACHINE, pid: 4242, commandLine: "/usr/bin/codex app-server '--x y'", ownerKind: "agent", agentId: "agt_1" });
    expect(parseRemoteProcessContainer(started!.container as string)).toEqual({ machineId: MACHINE, bootId: BOOT, inner: "pgid:4242" });
    expect(r.pm.has(child.processId)).toBe(true);

    const got: string[] = [];
    child.onStdout((c) => got.push(c));
    r.fake.out(child.processId, "你好\n");
    child.write("{\"id\":1}\n");
    await until(() => got.join("") === "你好\n" && r.fake.procs.get(child.processId)!.stdinData === "{\"id\":1}\n");

    r.fake.exit(child.processId, 3);
    expect(await child.exited).toEqual({ code: 3, signal: null });
    expect(bodies(r, "process.exited")).toEqual([{ processId: child.processId, exitCode: 3, signal: null, terminateReason: null }]);
    await until(() => r.fake.ops("proc.forget").length === 1);
    expect(r.fake.ops("proc.forget")).toEqual([{ processId: child.processId }]);
    expect(r.pm.has(child.processId)).toBe(false);
  });

  it("terminate：经助手杀整棵树，等确认退出、带上结束原因提交", async () => {
    const r = await rig();
    const child = await r.pm.spawn(spec({ owner: { kind: "check_run", id: "chk_1" } }));
    expect((r.fake.ops("proc.spawn")[0] as ProcSpawnParams).kind).toBe("check");
    await r.pm.terminate(child.processId, "stop");
    expect(r.fake.ops("proc.terminate")).toEqual([{ processId: child.processId, timeoutMs: 1000 }]);
    expect(bodies(r, "process.exited")).toEqual([{ processId: child.processId, exitCode: null, signal: "SIGKILL", terminateReason: "stop" }]);
    expect(await child.exited).toEqual({ code: null, signal: "SIGKILL" });
    // 已经处理完的再 terminate 什么都不做
    await r.pm.terminate(child.processId, "stop");
    expect(r.fake.ops("proc.terminate")).toHaveLength(1);
  });

  it("terminateOwner：Agent 名下的连带它的检查进程", async () => {
    const r = await rig();
    const a = await r.pm.spawn(spec());
    const c = await r.pm.spawn(spec({ owner: { kind: "check_run", id: "chk_1" } }));
    const other = await r.pm.spawn(spec({ owner: { kind: "agent", id: "agt_2" }, agentId: "agt_2" }));
    const ids = await r.pm.terminateOwner("agent", "agt_1", "archive");
    expect(ids.sort()).toEqual([a.processId, c.processId].sort());
    expect(r.pm.has(other.processId)).toBe(true);
  });

  it("助手说没确认结束：terminate 抛错，进程照旧算活着", async () => {
    const r = await rig();
    r.fake.terminateExited = false;
    r.fake.exitOnTerminate = false;
    const child = await r.pm.spawn(spec());
    await expect(r.pm.terminate(child.processId, "stop")).rejects.toThrow(/没能确认/);
    expect(r.pm.has(child.processId)).toBe(true);
    expect(bodies(r, "process.exited")).toEqual([]);
  });

  it("断线（4.6 第 6 条）：exited 马上带 lost 结束，不提交 process.exited；先等 machine.link 提交完", async () => {
    const order: string[] = [];
    let releaseLink!: () => void;
    const linkDone = new Promise<void>((res) => (releaseLink = res));
    const r = await rig({
      linkSettled: async () => {
        order.push("wait-link");
        await linkDone;
        order.push("link-done");
      },
    });
    const child = await r.pm.spawn(spec());
    void child.exited.then(() => order.push("exited"));
    r.down();
    await until(() => order.includes("wait-link"));
    await sleep(20);
    expect(order).toEqual(["wait-link"]);
    releaseLink();
    expect(await child.exited).toEqual({ code: null, signal: null, lost: true });
    expect(order).toEqual(["wait-link", "link-done", "exited"]);
    expect(bodies(r, "process.exited")).toEqual([]);
    expect(r.pm.has(child.processId)).toBe(false);
    // 断线以后 terminate 不再等什么
    await r.pm.terminate(child.processId, "restart_cleanup");
    // 写进去的不再往通道里送
    child.write("x");
  });

  // A1 块（m7-spec 8.2、9.1）：要继承的变量本机只给名字和前缀，值由助手填
  it("inheritEnv：proc.spawn 带上去重的名字和前缀；没给、给空的是 null", async () => {
    const r = await rig();
    await r.pm.spawn(spec({ machine: { kind: "remote", machineId: MACHINE, inheritEnv: { names: ["HTTPS_PROXY", "CUDA_HOME", "HTTPS_PROXY"], prefixes: ["ANTHROPIC_"] } } }));
    await r.pm.spawn(spec({ generation: 2 }));
    await r.pm.spawn(spec({ generation: 3, machine: { kind: "remote", machineId: MACHINE, inheritEnv: { names: [], prefixes: [] } } }));
    const sp = r.fake.ops("proc.spawn") as ProcSpawnParams[];
    expect(sp[0]!.inherit).toEqual({ names: ["HTTPS_PROXY", "CUDA_HOME"], prefixes: ["ANTHROPIC_"] });
    expect(sp[1]!.inherit).toBeNull();
    expect(sp[2]!.inherit).toBeNull();
  });

  // A1 块（m7-spec 8.4 末条）：本机拼的部分里有本机密钥的值，不起、不登记，错误里只有名字
  it.each([
    ["环境变量", { env: { OPENAI_API_KEY: "sk-local-secret-123" } }],
    ["参数", { args: ["--token=sk-local-secret-123"] }],
    ["命令", { command: "/opt/sk-local-secret-123/codex" }],
  ] as const)("本机密钥的绊线：%s 里混进了密钥库的值就拒绝启动", async (_where, over) => {
    const r = await rig({ localSecrets: [{ name: "openai", value: "sk-local-secret-123" }, { name: "short", value: "abc" }] });
    const e = (await r.pm.spawn(spec(over as Partial<SpawnSpec>)).catch((x: unknown) => x)) as Error;
    expect(e.name).toBe("LocalSecretInRemoteSpawnError");
    expect(e.message).toContain("openai");
    expect(e.message).not.toContain("sk-local-secret-123");
    expect(r.fake.ops("proc.spawn")).toEqual([]);
    expect(r.commands).toEqual([]);
    // 短的值不比（误报太多）；不含密钥的照常起
    await r.pm.spawn(spec({ args: ["abc"] }));
    expect(r.fake.ops("proc.spawn")).toHaveLength(1);
  });

  it("没连着：MachineUnavailableError，不分配进程编号以外的东西", async () => {
    const r = await rig({ noSession: true });
    const e = await r.pm.spawn(spec()).catch((x: unknown) => x);
    expect(isMachineUnavailableError(e)).toBe(true);
    expect(r.commands).toEqual([]);
  });

  it("起的过程中连接断了：MachineUnavailableError", async () => {
    const r = await rig();
    r.fake.spawnError = null;
    const p = r.pm.spawn(spec());
    r.down();
    const e = await p.catch((x: unknown) => x);
    expect(isMachineUnavailableError(e)).toBe(true);
  });

  it("助手报错：命令找不到时和本机同名（CommandNotFoundError），带错误码", async () => {
    const r = await rig();
    r.fake.spawnError = new OpError("command_not_found", "PATH 里没有 codex");
    const e = (await r.pm.spawn(spec()).catch((x: unknown) => x)) as RemoteSpawnError;
    expect(e).toBeInstanceOf(RemoteSpawnError);
    expect(e.name).toBe("CommandNotFoundError");
    expect(e.code).toBe("command_not_found");
    expect(e.message).toMatch(/PATH 里没有 codex/);
    expect(r.commands).toEqual([]);
  });

  it("process.started 被拒绝：进程不能留着，杀掉、等退出、让助手删记录", async () => {
    const r = await rig();
    r.reject.add("process.started");
    await expect(r.pm.spawn(spec())).rejects.toThrow(/没有被接受/);
    expect(r.fake.ops("proc.terminate")).toHaveLength(1);
    await until(() => r.fake.ops("proc.forget").length === 1);
    expect(bodies(r, "process.exited")).toEqual([]);
  });

  it("助手报的 boot id 和握手时的不一样：不登记，杀掉", async () => {
    const r = await rig();
    r.fake.bootId = "c".repeat(32);
    await expect(r.pm.spawn(spec())).rejects.toThrow(/boot id/);
    expect(bodies(r, "process.started")).toEqual([]);
    expect(r.fake.ops("proc.terminate")).toHaveLength(1);
  });

  it("不合格的 proc.exited：按协议错误断开（助手不可信）", async () => {
    const r = await rig();
    const child = await r.pm.spawn(spec());
    r.fake.emit!({ event: "proc.exited", processId: child.processId, code: "x" as never, signal: null });
    expect(await child.exited).toMatchObject({ lost: true });
    expect(r.session.isClosed).toBe(true);
  });

  it("只起服务器上的；Dot 的进程不起到服务器上", async () => {
    const r = await rig();
    await expect(r.pm.spawn(spec({ machine: { kind: "local" } }))).rejects.toThrow(/只起服务器上的进程/);
    expect(() => procKindOf("dot")).toThrow(/只在本机跑/);
    expect(procKindOf("runtime")).toBe("probe");
    expect(procKindOf("workspace")).toBe("check");
  });

  it("cleanupRecord（4.10、12.4 第 3 条）：远端记录在本机确认不了；本机记录直接抛错", async () => {
    const r = await rig();
    const remote: ManagedProcess = fx.process({ id: "prc_r", machineId: MACHINE, container: `remote:${MACHINE}:${BOOT}:pgid:1` });
    expect(await r.pm.cleanupRecord(remote)).toBe(false);
    await expect(r.pm.cleanupRecord(fx.process({ id: "prc_l", container: "cgroup:/sys/fs/cgroup/x" }))).rejects.toThrow(/不是服务器上的/);
    await expect(r.pm.cleanupRecord(fx.process({ id: "prc_m", machineId: null, container: `remote:${MACHINE}:${BOOT}:pgid:1` }))).rejects.toThrow(/不是服务器上的/);
  });
  describe("断线和别的事撞在一起（P1 复核第 1、4 条）", () => {
    it("proc.spawn 成功后、process.started 被接受前断线：接受后补报一次 offline（lateLost），排在 lost 收尾之前", async () => {
      const order: string[] = [];
      const r = await rig({
        linkSettled: async () => {
          order.push("wait-link");
        },
        onLateLost: () => order.push("late-lost"),
      });
      const release = gate(r, "process.started");
      const p = r.pm.spawn(spec());
      await until(() => r.holding.includes("process.started"));
      const id = (r.fake.ops("proc.spawn")[0] as ProcSpawnParams).processId;
      r.down();
      await until(() => r.session.isClosed);
      // 重连时要等这条（settleStarts）：没定下来之前不返回
      let settled = false;
      const waiting = r.pm.settleStarts(MACHINE, 5_000).then((ok) => (settled = ok));
      // 等不到：返回 false（连接管理这次不报 ready，退避重连）
      expect(await r.pm.settleStarts(MACHINE, 20)).toBe(false);
      await sleep(30);
      expect(settled).toBe(false);
      release();
      const child = await p;
      expect(await waiting).toBe(true);
      expect(child.processId).toBe(id);
      expect(r.lateLost).toEqual([{ machineId: MACHINE, session: r.session, processIds: [id] }]);
      expect(await child.exited).toEqual({ code: null, signal: null, lost: true });
      // 补报在 lost 等 link 之前：linkSettled 等得到它
      expect(order).toEqual(["late-lost", "wait-link"]);
      expect(bodies(r, "process.exited")).toEqual([]);
      expect(r.pm.has(id)).toBe(false);
    });

    it("连接一直连着时 process.started 晚到：不补报", async () => {
      const r = await rig();
      const release = gate(r, "process.started");
      const p = r.pm.spawn(spec());
      await until(() => r.holding.includes("process.started"));
      release();
      await p;
      expect(r.lateLost).toEqual([]);
      // 没有旧连接上没定下来的：马上返回
      expect(await r.pm.settleStarts(MACHINE, 5_000)).toBe(true);
    });

    it("起的过程中断线、没回 proc.spawn：settleStarts 不卡（请求收到断线就定下来了）", async () => {
      const r = await rig();
      const p = r.pm.spawn(spec()).catch((e: unknown) => e);
      r.down();
      await r.pm.settleStarts(MACHINE, 5_000);
      expect(isMachineUnavailableError(await p)).toBe(true);
      expect(r.lateLost).toEqual([]);
    });

    it("已经收到 proc.exited、正在提交 process.exited 时断线：照常提交，exited 不带 lost，不等 machine.link", async () => {
      let linkWaits = 0;
      const r = await rig({
        linkSettled: async () => {
          linkWaits++;
        },
      });
      const child = await r.pm.spawn(spec());
      const release = gate(r, "process.exited");
      r.fake.exit(child.processId, 0);
      await until(() => r.holding.includes("process.exited"));
      r.down();
      await until(() => r.session.isClosed);
      let done = false;
      void child.exited.then(() => (done = true));
      await sleep(30);
      expect(done).toBe(false);
      release();
      expect(await child.exited).toEqual({ code: 0, signal: null });
      expect(bodies(r, "process.exited")).toEqual([{ processId: child.processId, exitCode: 0, signal: null, terminateReason: null }]);
      // 连接已经断了：不发 proc.forget（下次连上助手照 4.4 判成没了，本机那时已不是 running，丢掉）
      expect(r.fake.ops("proc.forget")).toEqual([]);
      expect(linkWaits).toBe(0);
      expect(r.lateLost).toEqual([]);
    });

    it("收到 proc.exited、输出还没发完时断线：通道随连接关掉，照常提交 process.exited", async () => {
      const r = await rig();
      const child = await r.pm.spawn(spec());
      // 只发 proc.exited，stdout、stderr 不发 END（finish 在等输出发完）
      r.fake.emit!({ event: "proc.exited", processId: child.processId, code: 7, signal: null });
      await sleep(30);
      expect(bodies(r, "process.exited")).toEqual([]);
      r.down();
      expect(await child.exited).toEqual({ code: 7, signal: null });
      expect(bodies(r, "process.exited")).toEqual([{ processId: child.processId, exitCode: 7, signal: null, terminateReason: null }]);
    });

    it("连接断着时 terminate、terminateOwner：等 lost 收尾（machine.link 提交完）再返回，不报已确认结束、不发 proc.terminate", async () => {
      let releaseLink!: () => void;
      const linkDone = new Promise<void>((res) => (releaseLink = res));
      const r = await rig({ linkSettled: () => linkDone });
      const a = await r.pm.spawn(spec());
      const c = await r.pm.spawn(spec({ owner: { kind: "check_run", id: "chk_1" } }));
      r.down();
      await until(() => r.session.isClosed);
      let terminated = false;
      let ownerIds: string[] | null = null;
      const t = r.pm.terminate(a.processId, "stop").then(() => (terminated = true));
      const o = r.pm.terminateOwner("agent", "agt_1", "archive").then((ids) => (ownerIds = ids));
      await sleep(30);
      expect(terminated).toBe(false);
      expect(ownerIds).toBeNull();
      releaseLink();
      await Promise.all([t, o]);
      expect(ownerIds).toEqual([]);
      expect(await a.exited).toMatchObject({ lost: true });
      expect(await c.exited).toMatchObject({ lost: true });
      expect(r.fake.ops("proc.terminate")).toEqual([]);
      expect(bodies(r, "process.exited")).toEqual([]);
    });
  });
});
