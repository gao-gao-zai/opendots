// SPDX-License-Identifier: GPL-3.0-or-later
// 假远端测试台（m7-spec 15.1）。自动测试一律不连真服务器：本机这一侧起的"ssh"是假 ssh（fake-remote/fake-ssh.ts），
// 它核对参数是 14.1 那一套，然后在临时 home（`odr-remote-<随机数>`）里用 `sh -c` 真跑那条固定的远端命令，
// 所以 `sh -s` 的探测、安装脚本和 `run.sh` 都是真跑的，助手是真的 remote-helper.mjs（ensureHelperBundle 打一次）。
//
//   const remote = await startFakeRemote({ alias: "box" });
//   remote.trust(knownHostsFile, machineId);            // 或者走 14.2 拿指纹
//   // 本机这一侧用 remote.sshPath 当 ssh 程序、remote.alias 当别名去连
//   const s = await remote.nextSession();               // 一次 ssh 一个会话，能对它注入故障
//   await s.stall("down"); await s.disconnect(); await remote.killHelper();
//   await remote.dispose();                             // 杀掉这台假远端上起的所有进程，删临时目录
//
// - 假 ssh 和测试进程之间走一个 unix socket（control.ts），参数核对、主机密钥、认证都在测试进程这边决定（decide）。
// - 服务器上的进程都带环境变量 ODR_FAKE_REMOTE=<编号>（名字不含 KEY/SECRET/TOKEN，X6），dispose 按它扫 /proc 杀干净，
//   另外按每个会话的进程组杀（sshd 给命令起新会话，这里也是 detached）。
// - 绊线：建临时 home 时自动 addTripwirePrefix(home)（tripwire.ts）。这个文件自己读写临时 home 一律用 realFs()。
// - 只在 Linux / macOS 上能用（要 sh、/proc）。Windows 模拟是在 Linux 上把本机侧换成 win32（LOCAL_PLATFORM_SIMS）。
import { createHash, generateKeyPairSync, randomBytes } from "node:crypto";
import { once } from "node:events";
import { createServer, type Server, type Socket } from "node:net";
import { tmpdir, userInfo } from "node:os";
import { dirname, join, posix, win32 } from "node:path";
import { createInterface } from "node:readline";
import type { Dir, FaultCommand, FaultSpec, FromFakeSsh, RunDecision, ToFakeSsh } from "./fake-remote/control.ts";
import { splitFrame } from "./fake-remote/frame-util.ts";
import { checkSshArgv, REMOTE_COMMANDS, type SshArgvCheck, sshEnvProblems } from "./fake-remote/ssh-argv.ts";
import { stopInstanceUnits } from "./systemd-units.ts";
import { addTripwirePrefix, realFs } from "./tripwire.ts";

export * from "./fake-remote/ssh-argv.ts";
export * from "./fake-remote/frame-util.ts";
export { win32Mangled, FRAME_PARSE_MAX } from "./fake-remote/relay.ts";
export type { Dir, FaultSpec } from "./fake-remote/control.ts";

/** 服务器上的进程都带的环境变量（值是假远端的编号）。 */
export const FAKE_REMOTE_MARKER = "ODR_FAKE_REMOTE";

const FAKE_SSH_ENTRY = new URL("./fake-remote/fake-ssh.ts", import.meta.url);

export interface FakeRemoteOptions {
  /** 假 ssh 认的别名（`-- <别名> <命令>`）。默认 `fake-remote`。 */
  alias?: string;
  /** 报错文字里的主机名（真 ssh 写 HostName）。默认同别名。拿指纹时临时 known_hosts 里记的是 HostKeyAlias（机器编号）。 */
  hostName?: string;
  /** 给了就要求 connect 的 UserKnownHostsFile 正好是它。 */
  knownHostsFile?: string;
  /** 给了就要求 connect 的 HostKeyAlias 正好是它（机器编号）。 */
  machineId?: string;
  /** 认证：ok 能登录；denied 一律 Permission denied（认证失败不重试的用例）。默认 ok。 */
  auth?: "ok" | "denied";
  /** 连不上：timeout / refused。默认 null（连得上）。 */
  unreachable?: "timeout" | "refused" | null;
  /** 远端的环境里另加的（代理变量之类）。 */
  env?: Record<string, string>;
  /** 远端命令输出之前先打到 stdout 的（shell 启动文件的输出，"握手行前有垃圾输出"的用例）。 */
  preamble?: string;
  /** 跑远端命令的 shell（sshd 用登录 shell 跑 `-c`）。默认 /bin/sh。 */
  shell?: string;
}

export interface HostKey {
  type: "ssh-ed25519";
  /** 公钥 blob 的 base64。 */
  base64: string;
  /** `SHA256:...`，和 `ssh-keygen -lf` 打的一样。 */
  fingerprint: string;
}

function makeHostKey(): HostKey {
  const { publicKey } = generateKeyPairSync("ed25519");
  const jwk = publicKey.export({ format: "jwk" }) as { x: string };
  const raw = Buffer.from(jwk.x, "base64url");
  const str = (b: Buffer): Buffer => Buffer.concat([Buffer.from([0, 0, 0, 0].map((_, i) => (b.length >>> (24 - 8 * i)) & 0xff)), b]);
  const blob = Buffer.concat([str(Buffer.from("ssh-ed25519")), str(raw)]);
  const fp = createHash("sha256").update(blob).digest("base64").replace(/=+$/, "");
  return { type: "ssh-ed25519", base64: blob.toString("base64"), fingerprint: `SHA256:${fp}` };
}

/** known_hosts 里一行：`<名字> ssh-ed25519 <base64>`。 */
export function knownHostsLine(name: string, key: HostKey): string {
  return `${name} ${key.type} ${key.base64}`;
}

/** 读 known_hosts，找某个名字的密钥（只认明文的名字，逗号分开的多个名字也认）。 */
function lookupKnownHosts(file: string, name: string): { type: string; base64: string }[] {
  let text: string;
  try {
    text = realFs().readFileSync(file, "utf8");
  } catch {
    return [];
  }
  const out: { type: string; base64: string }[] = [];
  for (const line of text.split(/\r?\n/)) {
    const t = line.trim();
    if (t === "" || t.startsWith("#")) continue;
    const [names, type, b64] = t.split(/\s+/);
    if (names === undefined || type === undefined || b64 === undefined) continue;
    if (names.split(",").includes(name)) out.push({ type, base64: b64 });
  }
  return out;
}

export interface InterceptedFrame {
  type: number;
  channel: number;
  payload: Buffer;
  /** 整帧。 */
  bytes: Buffer;
}

/** 扣下一帧后测试给的：新的整帧字节、null 扔掉。 */
export type FrameMutator = (f: InterceptedFrame) => Buffer | null | Promise<Buffer | null>;

export interface SessionExit {
  /** 假 ssh 报的退出码；它被杀了（没来得及报）是 null。 */
  code: number | null;
}

/** 一次 ssh（假 ssh 的一个进程）。 */
export class FakeSshSession {
  readonly index: number;
  readonly argv: string[];
  readonly envNames: string[];
  readonly check: SshArgvCheck;
  /** 假 ssh 自己的 pid。 */
  readonly pid: number;
  /** 远端 shell 的 pid（也是它的进程组）；没跑起来是 null。 */
  childPid: number | null = null;
  /** decide 的结果：run / fail。 */
  action: "run" | "fail" = "fail";
  /** fail 时的 stderr。 */
  failStderr = "";
  /** Windows 模拟下发现的被本机 win32 path 处理过的服务器路径。 */
  readonly violations: string[] = [];
  readonly logs: string[] = [];
  readonly exited: Promise<SessionExit>;
  private resolveExit!: (e: SessionExit) => void;
  private exitCode: number | null = null;
  private readonly sock: Socket;
  private started = false;
  private readonly initial: FaultCommand[] = [];
  private seq = 0;
  private readonly acks = new Map<number, () => void>();
  private readonly mutators = new Map<string, { fn: FrameMutator; done: (f: InterceptedFrame) => void }>();
  private ended = false;

  constructor(index: number, sock: Socket, hello: Extract<FromFakeSsh, { t: "hello" }>, check: SshArgvCheck) {
    this.index = index;
    this.sock = sock;
    this.argv = hello.argv;
    this.envNames = hello.envNames;
    this.pid = hello.pid;
    this.check = check;
    this.exited = new Promise((r) => (this.resolveExit = r));
  }

  /** @internal */
  takeInitialFaults(): FaultCommand[] {
    this.started = true;
    return this.initial.splice(0);
  }

  /** @internal */
  onMessage(m: FromFakeSsh): void {
    switch (m.t) {
      case "started":
        this.childPid = m.childPid;
        break;
      case "ack":
        this.acks.get(m.seq)?.();
        this.acks.delete(m.seq);
        break;
      case "intercepted": {
        const h = this.mutators.get(m.id);
        if (h === undefined) {
          this.send({ t: "release", id: m.id, data: m.data });
          break;
        }
        this.mutators.delete(m.id);
        const bytes = Buffer.from(m.data, "base64");
        const f: InterceptedFrame = { ...splitFrame(bytes), bytes };
        void Promise.resolve(h.fn(f)).then(
          (out) => {
            this.send({ t: "release", id: m.id, data: out === null ? null : out.toString("base64") });
            h.done(f);
          },
          () => {
            this.send({ t: "release", id: m.id, data: m.data });
            h.done(f);
          },
        );
        break;
      }
      case "violation":
        this.violations.push(m.text);
        break;
      case "log":
        this.logs.push(m.text);
        break;
      case "exit":
        this.exitCode = m.code;
        break;
      default:
        break;
    }
  }

  /** @internal */
  onClose(): void {
    if (this.ended) return;
    this.ended = true;
    for (const a of this.acks.values()) a();
    this.acks.clear();
    this.resolveExit({ code: this.exitCode });
  }

  get alive(): boolean {
    return !this.ended;
  }

  /** @internal */
  send(m: ToFakeSsh): void {
    if (!this.sock.destroyed) this.sock.write(`${JSON.stringify(m)}\n`);
  }

  /** 装一个故障；连接还没开始跑时（prepareNext 里）在一开始就装上。装上了才返回。 */
  async fault(dir: Dir, fault: FaultSpec): Promise<void> {
    if (!this.started) {
      this.initial.push({ dir, fault });
      return;
    }
    if (this.ended) return;
    const seq = ++this.seq;
    const acked = new Promise<void>((r) => this.acks.set(seq, r));
    this.send({ t: "fault", seq, cmd: { dir, fault } });
    await acked;
  }

  drop(dir: Dir, bytes: number): Promise<void> {
    return this.fault(dir, { kind: "drop", bytes });
  }
  stall(dir: Dir): Promise<void> {
    return this.fault(dir, { kind: "stall" });
  }
  resume(dir: Dir, opts: { discard?: boolean } = {}): Promise<void> {
    return this.fault(dir, { kind: "resume", ...(opts.discard === true ? { discard: true } : {}) });
  }
  /** 两个方向都卡住（网络断了却没有 FIN，靠心跳发现）。 */
  async freeze(): Promise<void> {
    await this.stall("up");
    await this.stall("down");
  }
  halfClose(dir: Dir): Promise<void> {
    return this.fault(dir, { kind: "halfClose" });
  }
  inject(dir: Dir, bytes: Buffer): Promise<void> {
    return this.fault(dir, { kind: "inject", data: bytes.toString("base64") });
  }
  corrupt(dir: Dir, offset: number, xor = 0xff): Promise<void> {
    return this.fault(dir, { kind: "corrupt", offset, xor });
  }

  /**
   * 扣下这个方向的下一个（这种类型的）帧，交给 mutate 改：返回新的整帧字节，或 null 扔掉。
   * 返回的 Promise 在装上以后就好；`handled` 在那一帧处理完以后好。
   */
  async intercept(dir: Dir, frameType: string | null, mutate: FrameMutator): Promise<{ handled: Promise<InterceptedFrame> }> {
    const id = randomBytes(6).toString("hex");
    let done!: (f: InterceptedFrame) => void;
    const handled = new Promise<InterceptedFrame>((r) => (done = r));
    this.mutators.set(id, { fn: mutate, done });
    await this.fault(dir, { kind: "intercept", id, frameType });
    return { handled };
  }

  /** 链路断了（sshd 会话没了）：远端读到 EOF，ssh 退出 255，远端进程照旧活着。 */
  async disconnect(): Promise<void> {
    if (!this.started || this.ended) return;
    const seq = ++this.seq;
    const acked = new Promise<void>((r) => this.acks.set(seq, r));
    this.send({ t: "disconnect", seq });
    await acked;
  }
}

export interface RemoteProcess {
  pid: number;
  cmdline: string[];
}

/**
 * 测试里的"服务器"：假远端（FakeRemote，假 ssh）和本机 sshd（LocalSshd，真 ssh，m7-spec 15.2）都有的那些。
 * 测试台（m7-p1-world.ts）只用这些，换哪一种都照样跑。
 */
export interface RemoteTestHost {
  /** 服务器上的进程都带的环境变量 FAKE_REMOTE_MARKER 的值。 */
  readonly id: string;
  /** 临时 home（服务器上的 ~）。 */
  readonly home: string;
  /** 远端 PATH 最前面的目录。 */
  readonly binDir: string;
  /** 本机这一侧当 ssh 用的程序。 */
  readonly sshPath: string;
  readonly alias: string;
  installBin(name: string, content: string): string;
  readFile(rel: string): string | null;
  processes(): RemoteProcess[];
  helperProcesses(): RemoteProcess[];
  killHelper(signal?: NodeJS.Signals): number;
  waitNoProcesses(ms?: number, filter?: (p: RemoteProcess) => boolean): Promise<RemoteProcess[]>;
  dispose(): Promise<void>;
}

/** 带 `FAKE_REMOTE_MARKER=<id>` 的活进程（扫 /proc；僵尸不算，测试进程自己不算）。 */
export function markedProcesses(id: string): RemoteProcess[] {
  const fs = realFs();
  const out: RemoteProcess[] = [];
  const mark = `${FAKE_REMOTE_MARKER}=${id}`;
  let entries: string[];
  try {
    entries = fs.readdirSync("/proc");
  } catch {
    return out;
  }
  for (const e of entries) {
    if (!/^[0-9]+$/.test(e)) continue;
    const pid = Number(e);
    if (pid === process.pid) continue;
    try {
      const env = fs.readFileSync(`/proc/${e}/environ`, "latin1").split("\0");
      if (!env.includes(mark)) continue;
      const stat = fs.readFileSync(`/proc/${e}/stat`, "latin1");
      // 僵尸进程不算
      if (/\) Z /.test(stat)) continue;
      const cmdline = fs.readFileSync(`/proc/${e}/cmdline`, "utf8").split("\0").filter((s) => s !== "");
      out.push({ pid, cmdline });
    } catch {
      // 没了或读不了
    }
  }
  return out;
}

/** 命令行里有 helper.mjs / remote-helper.mjs 的（服务器上的助手）。 */
export function isHelperProcess(p: RemoteProcess): boolean {
  return p.cmdline.some((a) => /(^|\/)(remote-)?helper\.mjs$/.test(a));
}

/** 给每个进程发信号，返回发出去了几个。 */
export function killAll(ps: readonly RemoteProcess[], signal: NodeJS.Signals = "SIGKILL"): number {
  let n = 0;
  for (const p of ps) {
    try {
      process.kill(p.pid, signal);
      n++;
    } catch {
      // 已经没了
    }
  }
  return n;
}

/** 等到没有带标记的进程（最多 ms 毫秒），返回还剩下的。 */
export async function waitNoMarked(id: string, ms = 5000, filter: (p: RemoteProcess) => boolean = () => true): Promise<RemoteProcess[]> {
  const until = Date.now() + ms;
  for (;;) {
    const left = markedProcesses(id).filter(filter);
    if (left.length === 0 || Date.now() >= until) return left;
    await new Promise((r) => setTimeout(r, 25));
  }
}

/** 服务器上的助手按实例编号起的 systemd slice 的名字前缀（和 remote-helper 的 helperInstanceKey 一样算，m7-spec 4.1）。 */
export function helperSliceKey(instanceId: string): string {
  return `r${createHash("sha256").update(instanceId).digest("hex").slice(0, 8)}`;
}

/** 临时 home 里 clients/ 下面的实例编号（读不到时为空）。 */
export function helperInstanceIds(home: string): string[] {
  try {
    return realFs()
      .readdirSync(join(home, ".opendots-remote", "clients"))
      .filter((i) => /^[A-Za-z0-9_-]{1,128}$/.test(i));
  } catch {
    return [];
  }
}

/**
 * 收掉这些实例的助手建的 systemd 单元（`opendots-<键>.slice`、`opendots-<键>-platform.slice`、下面的 scope）。
 * root 下助手用系统的 systemd scope，scope 随进程结束，slice 不会自己没；不收的话每跑一次测试留两个空 slice。
 * 假 ssh / 本机 sshd 后面的助手不继承测试进程的环境，不记进 vitest-systemd-units.ts 的名单，所以这里按实例编号停
 * （只停这几个实例的，见 systemd-units.ts）。没有 systemd 时什么都不做。出错不抛。
 */
export async function stopHelperSlices(instanceIds: readonly string[]): Promise<void> {
  if (instanceIds.length === 0) return;
  await stopInstanceUnits(instanceIds.map((i) => helperSliceKey(i)));
}

export class FakeRemote implements RemoteTestHost {
  readonly id: string;
  /** 临时 home（服务器上的 ~）。 */
  readonly home: string;
  /** 远端 PATH 最前面的目录（放假 codex 之类）。 */
  readonly binDir: string;
  /** 假 ssh 程序（本机这一侧当 ssh 用）。 */
  readonly sshPath: string;
  readonly alias: string;
  readonly user: string;
  readonly sessions: FakeSshSession[] = [];
  hostKey: HostKey;
  auth: "ok" | "denied";
  unreachable: "timeout" | "refused" | null;
  preamble: string;
  readonly env: Record<string, string>;
  private readonly opts: FakeRemoteOptions;
  private readonly sshDir: string;
  private readonly server: Server;
  private readonly sockets = new Set<Socket>();
  private readonly waiters: ((s: FakeSshSession) => void)[] = [];
  private readonly prepares: ((s: FakeSshSession) => void | Promise<void>)[] = [];
  private readonly untrip: () => void;
  private disposed = false;

  /** @internal 用 startFakeRemote。 */
  constructor(o: { id: string; home: string; sshDir: string; sshPath: string; server: Server; opts: FakeRemoteOptions }) {
    this.id = o.id;
    this.home = o.home;
    this.sshDir = o.sshDir;
    this.sshPath = o.sshPath;
    this.server = o.server;
    this.opts = o.opts;
    this.binDir = join(o.home, "bin");
    this.alias = o.opts.alias ?? "fake-remote";
    this.user = userInfo().username;
    this.hostKey = makeHostKey();
    this.auth = o.opts.auth ?? "ok";
    this.unreachable = o.opts.unreachable ?? null;
    this.preamble = o.opts.preamble ?? "";
    this.env = { ...o.opts.env };
    this.untrip = addTripwirePrefix(o.home);
    this.server.on("connection", (sock) => this.accept(sock));
  }

  /** 拿指纹时记的主机名。 */
  get hostName(): string {
    return this.opts.hostName ?? this.alias;
  }

  /** 换一把主机密钥（"指纹变了拒绝"的用例）。 */
  rotateHostKey(): HostKey {
    this.hostKey = makeHostKey();
    return this.hostKey;
  }

  /** 把这台的主机密钥按 name（机器编号）写进 known_hosts（跳过 14.2 的确认步骤）。 */
  trust(knownHostsFile: string, name: string): void {
    const fs = realFs();
    fs.mkdirSync(dirname(knownHostsFile), { recursive: true });
    fs.appendFileSync(knownHostsFile, `${knownHostsLine(name, this.hostKey)}\n`);
  }

  /** 在远端 PATH 最前面放一个可执行文件。 */
  installBin(name: string, content: string): string {
    const fs = realFs();
    fs.mkdirSync(this.binDir, { recursive: true });
    const p = join(this.binDir, name);
    fs.writeFileSync(p, content, { mode: 0o755 });
    return p;
  }

  /** 服务器上的文件（相对 home 或绝对路径），读不到返回 null。 */
  readFile(rel: string): string | null {
    try {
      return realFs().readFileSync(rel.startsWith("/") ? rel : join(this.home, rel), "utf8");
    } catch {
      return null;
    }
  }

  /** 下一个会话在开始跑之前调 fn（在这里调 session.fault/intercept 是一开始就装上）。只管一个会话。 */
  prepareNext(fn: (s: FakeSshSession) => void | Promise<void>): void {
    this.prepares.push(fn);
  }

  /** 等下一个会话（已经决定跑或失败）。 */
  nextSession(): Promise<FakeSshSession> {
    return new Promise((r) => this.waiters.push(r));
  }

  /** 等第 n 个会话（从 0 数），已经有了就直接给。 */
  async session(n: number): Promise<FakeSshSession> {
    for (;;) {
      const s = this.sessions[n];
      if (s !== undefined) return s;
      await this.nextSession();
    }
  }

  /** Windows 模拟下所有会话里发现的问题。 */
  violations(): string[] {
    return this.sessions.flatMap((s) => s.violations);
  }

  /** 这台假远端上还活着的进程（按环境变量标记扫 /proc）。 */
  processes(): RemoteProcess[] {
    return markedProcesses(this.id);
  }

  /** 服务器上的助手进程（命令行里有 helper.mjs / remote-helper.mjs）。 */
  helperProcesses(): RemoteProcess[] {
    return this.processes().filter(isHelperProcess);
  }

  /** 杀掉服务器上的助手（默认 SIGKILL，"助手被 SIGKILL"的用例）。返回杀了几个。 */
  killHelper(signal: NodeJS.Signals = "SIGKILL"): number {
    return killAll(this.helperProcesses(), signal);
  }

  /** 等到服务器上没有带标记的进程（最多 ms 毫秒）。返回还剩下的。 */
  waitNoProcesses(ms = 5000, filter: (p: RemoteProcess) => boolean = () => true): Promise<RemoteProcess[]> {
    return waitNoMarked(this.id, ms, filter);
  }

  /** 杀掉这台假远端上起的所有进程（假 ssh、远端 shell 的进程组、带标记的），删临时目录。 */
  async dispose(): Promise<void> {
    if (this.disposed) return;
    this.disposed = true;
    for (const s of this.sessions) {
      if (s.alive) tryKill(s.pid, "SIGKILL");
      if (s.childPid !== null) tryKill(-s.childPid, "SIGKILL");
    }
    const until = Date.now() + 5000;
    for (;;) {
      const left = this.processes();
      if (left.length === 0) break;
      for (const p of left) tryKill(p.pid, "SIGKILL");
      if (Date.now() >= until) break;
      await new Promise((r) => setTimeout(r, 25));
    }
    for (const s of this.sockets) s.destroy();
    await new Promise<void>((r) => this.server.close(() => r()));
    // 助手按实例编号建的 systemd 单元，先记下实例编号再删 home
    const instanceIds = helperInstanceIds(this.home);
    const fs = realFs();
    fs.rmSync(this.home, { recursive: true, force: true });
    fs.rmSync(this.sshDir, { recursive: true, force: true });
    this.untrip();
    await stopHelperSlices(instanceIds);
  }

  private accept(sock: Socket): void {
    this.sockets.add(sock);
    sock.on("close", () => this.sockets.delete(sock));
    sock.on("error", () => {});
    const lines = createInterface({ input: sock });
    let session: FakeSshSession | null = null;
    const early: FromFakeSsh[] = [];
    let deciding = false;
    lines.on("line", (l) => {
      let m: FromFakeSsh;
      try {
        m = JSON.parse(l) as FromFakeSsh;
      } catch {
        return;
      }
      if (m.t === "hello" && session === null && !deciding) {
        deciding = true;
        void this.decide(sock, m).then((s) => {
          session = s;
          for (const e of early.splice(0)) s.onMessage(e);
        });
        return;
      }
      if (session === null) early.push(m);
      else session.onMessage(m);
    });
    sock.on("close", () => {
      const finish = (): void => session?.onClose();
      if (session !== null) finish();
      else setTimeout(finish, 50);
    });
  }

  private async decide(sock: Socket, hello: Extract<FromFakeSsh, { t: "hello" }>): Promise<FakeSshSession> {
    const check = checkSshArgv(hello.argv, {
      ...(this.opts.knownHostsFile === undefined ? {} : { knownHostsFile: this.opts.knownHostsFile }),
      ...(this.opts.machineId === undefined ? {} : { machineId: this.opts.machineId }),
    });
    const s = new FakeSshSession(this.sessions.length, sock, hello, check);
    this.sessions.push(s);
    const prep = this.prepares.shift();
    if (prep !== undefined) await prep(s);
    const decision = this.decision(s, hello);
    if (decision.action === "run") {
      decision.faults = s.takeInitialFaults();
      s.action = "run";
    } else {
      s.takeInitialFaults();
      s.action = "fail";
      s.failStderr = decision.stderr;
    }
    s.send(decision);
    for (const w of this.waiters.splice(0)) w(s);
    return s;
  }

  private decision(s: FakeSshSession, hello: Extract<FromFakeSsh, { t: "hello" }>): ToFakeSsh & { t: "decision" } {
    const fail = (stderr: string, code = 255): ToFakeSsh & { t: "decision" } => ({ t: "decision", action: "fail", code, stderr });
    const check = s.check;
    const problems = check.ok ? [] : [...check.problems];
    problems.push(...sshEnvProblems(hello.envNames));
    if (problems.length > 0) return fail(`fake ssh: 参数或环境不是 14.1 那一套：\n${problems.map((p) => `  - ${p}`).join("\n")}\n`);
    if (!check.ok) return fail("fake ssh: 参数不对\n");
    if (check.alias !== this.alias) return fail(`ssh: Could not resolve hostname ${check.alias}: Name or service not known\n`);
    const port = check.port ?? 22;
    if (this.unreachable === "timeout") return fail(`ssh: connect to host ${this.hostName} port ${port}: Connection timed out\n`);
    if (this.unreachable === "refused") return fail(`ssh: connect to host ${this.hostName} port ${port}: Connection refused\n`);
    const denied = `${this.user}@${this.hostName}: Permission denied (publickey).\n`;

    if (check.profile === "fingerprint") {
      // 带了 HostKeyAlias：真 ssh 按它记、按它找（端口不进名字）
      const name = check.hostKeyAlias;
      const have = lookupKnownHosts(check.knownHostsFile, name);
      if (have.length > 0 && !have.some((k) => k.type === this.hostKey.type && k.base64 === this.hostKey.base64)) {
        return fail(changedHostKeyText(this.hostKey));
      }
      if (have.length === 0) {
        realFs().appendFileSync(check.knownHostsFile, `${knownHostsLine(name, this.hostKey)}\n`);
      }
      // PreferredAuthentications=none：认证一定失败（X9）
      return fail(denied);
    }

    const name = check.hostKeyAlias;
    const have = lookupKnownHosts(check.knownHostsFile, name);
    if (have.length === 0) return fail(`No ED25519 host key is known for ${name} and you have requested strict checking.\nHost key verification failed.\n`);
    if (!have.some((k) => k.type === this.hostKey.type && k.base64 === this.hostKey.base64)) return fail(changedHostKeyText(this.hostKey));
    if (this.auth === "denied") return fail(denied);

    const run: RunDecision = {
      t: "decision",
      action: "run",
      command: REMOTE_COMMANDS[check.command],
      shell: this.opts.shell ?? "/bin/sh",
      cwd: this.home,
      env: this.remoteEnv(),
      preamble: this.preamble,
      framed: check.command === "main",
      home: this.home,
      faults: [],
    };
    return run;
  }

  /** 远端命令看到的环境（照 sshd：HOME、USER、LOGNAME、SHELL、PATH、LANG、SSH_CONNECTION，另加 env 和标记）。 */
  remoteEnv(): Record<string, string> {
    return {
      HOME: this.home,
      USER: this.user,
      LOGNAME: this.user,
      SHELL: this.opts.shell ?? "/bin/sh",
      LANG: "C.UTF-8",
      PATH: [this.binDir, dirname(process.execPath), "/usr/local/bin", "/usr/bin", "/bin"].join(":"),
      SSH_CONNECTION: "127.0.0.1 40022 127.0.0.1 22",
      ...this.env,
      [FAKE_REMOTE_MARKER]: this.id,
    };
  }
}

function changedHostKeyText(key: HostKey): string {
  return [
    "@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@",
    "@    WARNING: REMOTE HOST IDENTIFICATION HAS CHANGED!     @",
    "@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@",
    `The fingerprint for the ED25519 key sent by the remote host is\n${key.fingerprint}.`,
    "Host key verification failed.",
    "",
  ].join("\n");
}

function tryKill(pid: number, sig: NodeJS.Signals): void {
  try {
    process.kill(pid, sig);
  } catch {
    // 已经没了
  }
}

/** 起一台假远端。 */
export async function startFakeRemote(opts: FakeRemoteOptions = {}): Promise<FakeRemote> {
  if (process.platform === "win32") throw new Error("假远端只在 Linux / macOS 上能用（要 sh 和 /proc）；Windows 模拟用 LOCAL_PLATFORM_SIMS");
  const fs = realFs();
  const id = randomBytes(8).toString("hex");
  const home = fs.realpathSync(fs.mkdtempSync(join(tmpdir(), "odr-remote-")));
  fs.chmodSync(home, 0o700);
  const sshDir = fs.realpathSync(fs.mkdtempSync(join(tmpdir(), "odr-fakessh-")));
  const ctlSocket = join(sshDir, "ctl.sock");
  const configPath = join(sshDir, "config.json");
  fs.writeFileSync(configPath, JSON.stringify({ ctlSocket }));
  const sshPath = join(sshDir, "ssh");
  const node = process.execPath;
  const load = `import(${JSON.stringify(FAKE_SSH_ENTRY.href)}).then((m) => m.main(${JSON.stringify(configPath)}), (e) => { process.stderr.write("fake ssh: " + (e && e.stack || e) + "\\n"); process.exit(255); });\n`;
  if (/^\/[^\s]{1,200}$/.test(node)) {
    // 直接用 node 当解释器：不经 sh，环境变量原样（dash 会多导出一个 PWD）
    fs.writeFileSync(sshPath, `#!${node}\n${load}`, { mode: 0o755 });
  } else {
    const q = (s: string): string => `'${s.replaceAll("'", `'\\''`)}'`;
    const cjs = join(sshDir, "ssh.cjs");
    fs.writeFileSync(cjs, load);
    fs.writeFileSync(sshPath, `#!/bin/sh\nunset PWD\nexec ${q(node)} ${q(cjs)} "$@"\n`, { mode: 0o755 });
  }
  const server = createServer();
  server.listen(ctlSocket);
  await once(server, "listening");
  return new FakeRemote({ id, home, sshDir, sshPath, server, opts });
}

// ---- 助手单文件 ----

export interface HelperBundle {
  file: string;
  /** 内容的 sha256，就是助手版本（3.5）。 */
  sha256: string;
}

let bundlePromise: Promise<HelperBundle> | null = null;

/**
 * 真的 remote-helper.mjs（m7-spec 15.1"testkit 全局准备时打一次包"）：打到 <仓库>/node_modules/.cache/opendots-testkit/remote-helper/<sha256>/，
 * 记下打进去的每个来源文件的哈希；下次（别的测试进程也一样）来源都没变就直接用，变了才重打。同一进程里只打一次。
 * 打出来扫描有发现就抛错。
 *
 * vitest 的全局准备（vitest-global-setup.ts）在开跑前调一次，把缓存备好；各测试进程再调时直接命中缓存，不会几个进程同时打。
 * env 是跑 tsdown 的环境（全局准备在主进程里跑，没换过 HOME，给一个不指到真主目录的），默认 process.env；只在这个进程第一次调用时用。
 */
export function ensureHelperBundle(opts: { env?: NodeJS.ProcessEnv } = {}): Promise<HelperBundle> {
  bundlePromise ??= buildOrReuse(opts.env).catch((err: unknown) => {
    bundlePromise = null;
    throw err;
  });
  return bundlePromise;
}

interface Stamp {
  sha256: string;
  sources: Record<string, string>;
}

async function buildOrReuse(env: NodeJS.ProcessEnv | undefined): Promise<HelperBundle> {
  const lib = await import("@opendots/remote-helper/build");
  const fs = realFs();
  const cacheRoot = join(lib.REPO, "node_modules", ".cache", "opendots-testkit", "remote-helper");
  fs.mkdirSync(cacheRoot, { recursive: true });
  const hashFile = (p: string): string | null => {
    try {
      return createHash("sha256").update(fs.readFileSync(p)).digest("hex");
    } catch {
      return null;
    }
  };
  for (const d of fs.readdirSync(cacheRoot)) {
    if (d.startsWith("tmp-")) continue;
    try {
      const stamp = JSON.parse(fs.readFileSync(join(cacheRoot, d, "stamp.json"), "utf8")) as Stamp;
      const file = join(cacheRoot, d, lib.ARTIFACT);
      if (hashFile(file) !== stamp.sha256) continue;
      if (Object.entries(stamp.sources).every(([p, h]) => hashFile(p) === h)) return { file, sha256: stamp.sha256 };
    } catch {
      // 不完整的，跳过
    }
  }
  const tmp = fs.mkdtempSync(join(cacheRoot, "tmp-"));
  try {
    const r = await lib.buildHelper(tmp, { quiet: true, ...(env !== undefined ? { env } : {}) });
    if (r.findings.length > 0) throw new Error(`助手单文件扫描有发现：\n${lib.formatFindings(r.findings).join("\n")}`);
    const { readManifest } = await import("../../../scripts/package/lib/manifest.ts");
    const manifest = readManifest(join(tmp, `${lib.ARTIFACT}.map`), lib.ARTIFACT);
    const extra = ["scripts/build-lib.ts", "tsdown.config.ts", "package.json"].map((f) => join(lib.PKG_DIR, f));
    const sources: Record<string, string> = {};
    for (const p of [...manifest.sources.filter((s): s is string => s !== null), ...extra]) {
      const h = hashFile(p);
      if (h !== null) sources[p] = h;
    }
    fs.writeFileSync(join(tmp, "stamp.json"), JSON.stringify({ sha256: r.sha256, sources } satisfies Stamp));
    const final = join(cacheRoot, r.sha256);
    try {
      fs.renameSync(tmp, final);
    } catch {
      // 别的测试进程同时打好了同一份：用它的
      fs.rmSync(tmp, { recursive: true, force: true });
    }
    pruneBundleCache(cacheRoot, r.sha256);
    return { file: join(final, lib.ARTIFACT), sha256: r.sha256 };
  } catch (err) {
    fs.rmSync(tmp, { recursive: true, force: true });
    throw err;
  }
}

/** 删掉缓存里别的版本（来源已经变了的）和一小时以前没打完的 tmp-。正在用的那份已经拷进各自的临时 home 了。 */
function pruneBundleCache(cacheRoot: string, keep: string): void {
  const fs = realFs();
  for (const d of fs.readdirSync(cacheRoot)) {
    if (d === keep) continue;
    const p = join(cacheRoot, d);
    try {
      if (d.startsWith("tmp-") && Date.now() - fs.statSync(p).mtimeMs < 3_600_000) continue;
      fs.rmSync(p, { recursive: true, force: true });
    } catch {
      // 别的进程正在删
    }
  }
}

// ---- 服务器上的文件布局 ----

export interface SeededInstall {
  /** ~/.opendots-remote */
  base: string;
  runSh: string;
  helper: string;
  /** clients/<实例编号>/node 链接。 */
  nodeLink: string;
  /** 链接指向的 node。 */
  nodePath: string;
}

/**
 * 不经安装脚本，直接照 3.4 摆好服务器上的文件：run.sh、bin/<助手版本>/helper.mjs、clients/<实例编号>/node 链接，目录 0700。
 * runSh 是 run.sh 的内容（C1 的 bootstrap.ts 给；测试台自己的测试用一份替身）。
 */
export function seedRemoteInstall(remote: FakeRemote, o: { bundle: HelperBundle; instanceId: string; runSh: string; nodePath?: string }): SeededInstall {
  const fs = realFs();
  const base = join(remote.home, ".opendots-remote");
  const binDir = join(base, "bin", o.bundle.sha256);
  const clientDir = join(base, "clients", o.instanceId);
  for (const d of [base, join(base, "bin"), binDir, join(base, "clients"), clientDir]) {
    fs.mkdirSync(d, { recursive: true, mode: 0o700 });
    fs.chmodSync(d, 0o700);
  }
  const runSh = join(base, "run.sh");
  fs.writeFileSync(runSh, o.runSh, { mode: 0o600 });
  const helper = join(binDir, "helper.mjs");
  fs.copyFileSync(o.bundle.file, helper);
  const nodePath = o.nodePath ?? process.execPath;
  const nodeLink = join(clientDir, "node");
  fs.rmSync(nodeLink, { force: true });
  fs.symlinkSync(nodePath, nodeLink);
  return { base, runSh, helper, nodeLink, nodePath };
}

// ---- Windows 模拟 ----

export interface LocalPlatformSim {
  /** 用例名里带的。 */
  name: "linux" | "win32 模拟";
  /** 本机侧的 platform。 */
  platform: "linux" | "win32";
  /** 本机侧的 path（Host.pathApi）。服务器那头永远是 posix。 */
  pathApi: typeof posix;
}

/**
 * 12.4 第 4 条末尾：远端用例在本机侧 `pathApi = win32`、`platform = "win32"` 下再跑一遍。
 * 用法：`describe.each(LOCAL_PLATFORM_SIMS)("$name", (sim) => { ... 把 sim 传给本机侧 ... })`；
 * 跑完查 `remote.violations()` 为空（本机发给助手的 JSON 里没有被 win32 处理过的服务器路径）、`tripwireHits()` 为空。
 */
export const LOCAL_PLATFORM_SIMS: readonly LocalPlatformSim[] = Object.freeze([
  { name: "linux", platform: "linux", pathApi: posix },
  { name: "win32 模拟", platform: "win32", pathApi: win32 },
]);

/** 测试里用的绊线钩子文件（`node --import <这个> ...`）。 */
export const TRIPWIRE_HOOK = new URL("./tripwire-hook.ts", import.meta.url).href;
