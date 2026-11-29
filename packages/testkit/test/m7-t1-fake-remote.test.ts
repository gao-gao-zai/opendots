// SPDX-License-Identifier: GPL-3.0-or-later
// 假远端测试台（m7-spec 15.1）的端到端用例：本机这一侧真起假 ssh，假 ssh 在临时 home 里真跑 `sh -s`、`run.sh`、真的助手单文件。
// 本机这一侧用的 run.sh 和连接代码是测试台自己的替身（正式的在 C1 的 bootstrap.ts、C2 的 connection.ts）。
import { type ChildProcessWithoutNullStreams, spawn, spawnSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { once } from "node:events";
import { join, win32 } from "node:path";
import { tmpdir } from "node:os";
import { PassThrough } from "node:stream";
import {
  BannerScanner,
  type CloseReason,
  type HeartbeatOptions,
  helperHelloSchema,
  LIMITS,
  type LocalHello,
  Mux,
  PROTOCOL_VERSION,
  RpcClient,
} from "@opendots/remote-helper/protocol";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  buildFrame,
  connectSshArgv,
  ensureHelperBundle,
  type FakeRemote,
  type FakeSshSession,
  fingerprintSshArgv,
  frameHeader,
  type HelperBundle,
  LOCAL_PLATFORM_SIMS,
  realFs,
  seedRemoteInstall,
  startFakeRemote,
} from "../src/index.ts";

const INSTANCE = "0123456789abcdef0123456789abcdef";
const MACHINE = "mch_t1test";

/** 测试台自己的 run.sh 替身（照 3.5 写；正式的由 C1 给）。 */
const STANDIN_RUN_SH = `# 测试台的 run.sh 替身
set -u
fail() { printf 'OPENDOTS-ERROR/1 %s\\n' "$1"; exit 1; }
IFS= read -r line || fail no-start-line
set -f
set -- $line
[ "$#" -eq 5 ] || fail fields
[ "$1" = "OPENDOTS-START/1" ] || fail magic
for v in "$2" "$3" "$4" "$5"; do case "$v" in ""|*[!0-9a-f]*) fail not-hex;; esac; done
base="$HOME/.opendots-remote"
helper="$base/bin/$3/helper.mjs"
sum=$(sha256sum < "$helper" | cut -d' ' -f1)
[ "$sum" = "$3" ] || fail helper-hash
link=$(readlink "$base/clients/$2/node") || fail no-node
lsum=$(printf %s "$link" | sha256sum | cut -d' ' -f1)
[ "$lsum" = "$4" ] || fail node-link
exec "$base/clients/$2/node" "$helper" "$2" "$5"
`;

const sha256 = (s: string): string => createHash("sha256").update(s).digest("hex");
const tick = (ms = 20): Promise<void> => new Promise((r) => setTimeout(r, ms));

function localHello(): LocalHello {
  return {
    protocol: PROTOCOL_VERSION,
    instanceId: INSTANCE,
    limits: { ...LIMITS },
    settings: { paths: {}, proxy: {}, inheritEnv: [] },
    claudeRunnerHash: null,
    keepTmp: { agents: [], runs: [] },
  };
}

interface Spawned {
  child: ChildProcessWithoutNullStreams;
  stdout: () => string;
  stderr: () => string;
  exit: Promise<number | null>;
}

const spawned: ChildProcessWithoutNullStreams[] = [];

/** 本机这一侧起 ssh：环境只给白名单里的（14.1）。 */
function ssh(remote: FakeRemote, args: string[], env: Record<string, string> = {}): Spawned {
  const child = spawn(remote.sshPath, args, {
    env: { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: process.env.HOME ?? "/", LANG: "C.UTF-8", ...env },
    stdio: ["pipe", "pipe", "pipe"],
  });
  spawned.push(child);
  let out = "";
  let err = "";
  child.stdout.on("data", (b: Buffer) => (out += b.toString()));
  child.stderr.on("data", (b: Buffer) => (err += b.toString()));
  child.stdin.on("error", () => {});
  const exit = new Promise<number | null>((r) => child.on("close", (code) => r(code)));
  return { child, stdout: () => out, stderr: () => err, exit };
}

interface MainConn {
  child: ChildProcessWithoutNullStreams;
  mux: Mux;
  session: FakeSshSession;
  /** 握手行前面被丢掉的输出。 */
  discarded: Promise<string>;
  closed: Promise<CloseReason>;
  stderr: () => string;
  exit: Promise<number | null>;
}

/** 主连接的替身：写 START 行，找握手行，之后交给本机的 Mux，发 HELLO 等回 HELLO。 */
async function connectMain(remote: FakeRemote, kh: string, bundle: HelperBundle, o: { heartbeat?: HeartbeatOptions | null; waitHello?: boolean } = {}): Promise<MainConn> {
  const nextSession = remote.nextSession();
  const s = ssh(remote, connectSshArgv({ ssh: remote.sshPath, alias: remote.alias, knownHostsFile: kh, machineId: MACHINE, command: "main" }).slice(1));
  const nonce = randomBytes(16).toString("hex");
  s.child.stdin.write(`OPENDOTS-START/1 ${INSTANCE} ${bundle.sha256} ${sha256(process.execPath)} ${nonce}\n`);
  const frames = new PassThrough();
  const scanner = new BannerScanner(nonce);
  let found = false;
  let resolveDiscarded!: (s: string) => void;
  const discarded = new Promise<string>((r) => (resolveDiscarded = r));
  s.child.stdout.on("data", (chunk: Buffer) => {
    if (found) {
      frames.write(chunk);
      return;
    }
    const r = scanner.push(chunk);
    if (r.state === "found") {
      found = true;
      resolveDiscarded(r.discarded.toString());
      frames.write(r.rest);
    } else if (r.state === "overflow") {
      resolveDiscarded(r.discarded.toString());
      frames.destroy(new Error("没找到握手行"));
    }
  });
  s.child.stdout.on("end", () => frames.end());
  const mux = new Mux({ role: "local", input: frames, output: s.child.stdin, heartbeat: o.heartbeat ?? null });
  const closed = new Promise<CloseReason>((r) => mux.once("close", r));
  const session = await nextSession;
  if (o.waitHello !== false) {
    const got = once(mux, "hello");
    mux.sendHello(localHello());
    helperHelloSchema.parse((await got)[0]);
  }
  return { child: s.child, mux, session, discarded, closed, stderr: s.stderr, exit: s.exit };
}

let bundle: HelperBundle;
let remote: FakeRemote;
let localDir: string;
let kh: string;

beforeAll(async () => {
  bundle = await ensureHelperBundle();
}, 180_000);

beforeEach(async () => {
  remote = await startFakeRemote({ alias: "box", machineId: MACHINE });
  localDir = realFs().mkdtempSync(join(tmpdir(), "odr-local-"));
  kh = join(localDir, "remote", "known_hosts");
});

afterEach(async () => {
  for (const c of spawned.splice(0)) if (c.exitCode === null && c.signalCode === null) c.kill("SIGKILL");
  await remote.dispose();
  realFs().rmSync(localDir, { recursive: true, force: true });
});

afterAll(async () => {
  // 两次 ensureHelperBundle 拿到的是同一份
  expect(await ensureHelperBundle()).toEqual(bundle);
});

describe.skipIf(process.platform === "win32")("假 ssh：参数、环境、主机密钥、认证", () => {
  const probeArgs = () => connectSshArgv({ ssh: remote.sshPath, alias: "box", knownHostsFile: kh, machineId: MACHINE, command: "probe" }).slice(1);

  it("参数不是 14.1 那一套：退出 255，stderr 列出问题", async () => {
    const s = ssh(remote, ["-v", ...probeArgs()]);
    expect(await s.exit).toBe(255);
    expect(s.stderr()).toContain("多出来的参数：-v");
    const sess = remote.sessions[0]!;
    expect(sess.check.ok).toBe(false);
    expect(sess.action).toBe("fail");
  });

  it("ssh 的环境里带了白名单以外的变量：退出 255", async () => {
    remote.trust(kh, MACHINE);
    const s = ssh(remote, probeArgs(), { OPENAI_API_KEY: "sk-test" });
    expect(await s.exit).toBe(255);
    expect(s.stderr()).toContain("OPENAI_API_KEY");
    expect(s.stderr()).not.toContain("sk-test");
  });

  it("别名不认识、连不上：照真 ssh 的样子失败", async () => {
    const other = connectSshArgv({ ssh: remote.sshPath, alias: "nope", knownHostsFile: kh, machineId: MACHINE, command: "probe" }).slice(1);
    const a = ssh(remote, other);
    expect(await a.exit).toBe(255);
    expect(a.stderr()).toContain("Could not resolve hostname nope");
    remote.unreachable = "timeout";
    const b = ssh(remote, probeArgs());
    expect(await b.exit).toBe(255);
    expect(b.stderr()).toContain("Connection timed out");
  });

  it("known_hosts 里没有：Host key verification failed", async () => {
    const s = ssh(remote, probeArgs());
    expect(await s.exit).toBe(255);
    expect(s.stderr()).toContain("Host key verification failed");
  });

  it("拿指纹（14.2）：临时 known_hosts 里记下主机密钥，认证失败退出 255；ssh-keygen 算出的指纹一样", async () => {
    const tmpKh = join(localDir, "fp-known_hosts");
    const s = ssh(remote, fingerprintSshArgv({ ssh: remote.sshPath, alias: "box", tempKnownHostsFile: tmpKh, machineId: MACHINE }).slice(1));
    expect(await s.exit).toBe(255);
    expect(s.stderr()).toContain("Permission denied");
    const text = realFs().readFileSync(tmpKh, "utf8");
    expect(text.trim()).toBe(`${MACHINE} ssh-ed25519 ${remote.hostKey.base64}`);
    const kg = spawnSync("ssh-keygen", ["-lf", tmpKh], { encoding: "utf8" });
    if (kg.error === undefined && kg.status === 0) expect(kg.stdout).toContain(remote.hostKey.fingerprint);
  });

  it("主机密钥变了：拒绝，提示 REMOTE HOST IDENTIFICATION HAS CHANGED", async () => {
    remote.trust(kh, MACHINE);
    remote.rotateHostKey();
    const s = ssh(remote, probeArgs());
    expect(await s.exit).toBe(255);
    expect(s.stderr()).toContain("REMOTE HOST IDENTIFICATION HAS CHANGED");
  });

  it("认证失败：退出 255，Permission denied", async () => {
    remote.trust(kh, MACHINE);
    remote.auth = "denied";
    const s = ssh(remote, probeArgs());
    expect(await s.exit).toBe(255);
    expect(s.stderr()).toContain("Permission denied (publickey)");
  });

  it("sh -s 真跑：脚本从 stdin 来，工作目录是临时 home，环境照 sshd；退出码原样带回", async () => {
    remote.trust(kh, MACHINE);
    remote.env.https_proxy = "http://proxy.invalid:3128";
    const s = ssh(remote, probeArgs());
    s.child.stdin.end(`printf '%s|%s|%s|%s\\n' "$HOME" "$(pwd)" "\${https_proxy:-}" "$(command -v node)"\nexit 7\n`);
    expect(await s.exit).toBe(7);
    const [home, pwd, proxy, node] = s.stdout().trim().split("|");
    expect(home).toBe(remote.home);
    expect(pwd).toBe(remote.home);
    expect(home!.split("/").pop()).toMatch(/^odr-remote-/);
    expect(proxy).toBe("http://proxy.invalid:3128");
    expect(node).not.toBe("");
  });

  it("dispose：服务器上留下的后台进程（sshd 会话没了也不会自己死，X3）一个不剩", async () => {
    remote.trust(kh, MACHINE);
    const s = ssh(remote, probeArgs());
    s.child.stdin.end("sleep 300 </dev/null >/dev/null 2>&1 &\nsetsid sleep 301 </dev/null >/dev/null 2>&1 &\nexit 0\n");
    expect(await s.exit).toBe(0);
    await tick(100);
    expect(remote.processes().map((p) => p.cmdline.join(" ")).sort()).toEqual(["sleep 300", "sleep 301"]);
    await remote.dispose();
    expect(remote.processes()).toEqual([]);
  });
});

describe.skipIf(process.platform === "win32")("主连接：run.sh、真助手、故障注入", () => {
  beforeEach(() => {
    remote.trust(kh, MACHINE);
    seedRemoteInstall(remote, { bundle, instanceId: INSTANCE, runSh: STANDIN_RUN_SH });
  });

  it("握手行前的垃圾输出丢掉；HELLO 来回；本机关掉 stdin 后助手退出，ssh 退出 0", async () => {
    remote.preamble = "Welcome to box!\nlast login: never\n";
    const c = await connectMain(remote, kh, bundle);
    expect(await c.discarded).toBe("Welcome to box!\nlast login: never\n");
    expect(remote.helperProcesses()).toHaveLength(1);
    c.child.stdin.end();
    expect(await c.exit).toBe(0);
    expect((await c.closed).kind).toBe("eof");
    expect(await remote.waitNoProcesses()).toEqual([]);
  });

  it("助手发来超限的帧（帧头报 10 MB 的 DATA）：本机按超限断开", async () => {
    const c = await connectMain(remote, kh, bundle);
    await c.session.inject("down", frameHeader("DATA", 2, 10 * 1024 * 1024));
    const r = await c.closed;
    expect(r).toMatchObject({ kind: "protocol", limit: true });
  });

  it("本机发去超限的帧：助手按超限断开、退出", async () => {
    const c = await connectMain(remote, kh, bundle);
    await c.session.inject("up", frameHeader("REQ", 0, LIMITS.maxControlJson + 1));
    expect(await c.exit).toBe(1);
    expect((await c.closed).kind).toBe("eof");
    expect(await remote.waitNoProcesses()).toEqual([]);
  });

  it("改帧：扣下助手的 HELLO 换成校验不过的 → 本机断开", async () => {
    remote.prepareNext(async (s) => {
      await s.intercept("down", "HELLO", () => buildFrame("HELLO", 0, { protocol: PROTOCOL_VERSION, bogus: true }));
    });
    const c = await connectMain(remote, kh, bundle, { waitHello: false });
    c.mux.sendHello(localHello());
    expect(await c.closed).toMatchObject({ kind: "protocol" });
  });

  it("改字节：本机发的下一帧的类型字节被改坏 → 助手按协议错误断开", async () => {
    const c = await connectMain(remote, kh, bundle);
    await c.session.corrupt("up", 4, 0xff);
    c.mux.sendPing();
    expect(await c.exit).toBe(1);
  });

  it("丢字节：正好丢掉一个 PING，那次没有 PONG，下一次照常", async () => {
    const c = await connectMain(remote, kh, bundle);
    let pongs = 0;
    c.mux.on("pong", () => pongs++);
    await c.session.drop("up", 17);
    c.mux.sendPing();
    await tick(200);
    expect(pongs).toBe(0);
    c.mux.sendPing();
    await tick(200);
    expect(pongs).toBe(1);
  });

  it("卡住再放开：扣着的 PONG 一个不丢", async () => {
    const c = await connectMain(remote, kh, bundle);
    let pongs = 0;
    c.mux.on("pong", () => pongs++);
    await c.session.stall("down");
    for (let i = 0; i < 3; i++) c.mux.sendPing();
    await tick(200);
    expect(pongs).toBe(0);
    await c.session.resume("down");
    await tick(200);
    expect(pongs).toBe(3);
    expect(c.mux.closed).toBe(false);
  });

  it("两个方向都卡住（断了却没有 FIN）：本机心跳超时断开", async () => {
    const c = await connectMain(remote, kh, bundle, { heartbeat: { pingIntervalMs: 200, idleTimeoutMs: 3000 } });
    await c.session.freeze();
    expect(await c.closed).toMatchObject({ kind: "idle_timeout" });
  });

  it("助手被 SIGKILL：本机读到 EOF，ssh 退出非 0", async () => {
    const c = await connectMain(remote, kh, bundle);
    expect(remote.killHelper()).toBe(1);
    expect((await c.closed).kind).toBe("eof");
    expect(await c.exit).not.toBe(0);
    expect(await remote.waitNoProcesses()).toEqual([]);
  });

  it("链路断了（sshd 会话没了）：ssh 退出 255，助手读到 EOF 自己退出（X3）", async () => {
    const c = await connectMain(remote, kh, bundle);
    await c.session.disconnect();
    expect(await c.exit).toBe(255);
    expect(c.stderr()).toContain("closed by remote host");
    expect((await c.closed).kind).toBe("eof");
    expect(await remote.waitNoProcesses()).toEqual([]);
  });

  it("半关 down：本机读到 EOF，助手还活着（等 dispose 收拾）", async () => {
    const c = await connectMain(remote, kh, bundle);
    await c.session.halfClose("down");
    expect((await c.closed).kind).toBe("eof");
    expect(remote.helperProcesses()).toHaveLength(1);
  });

  describe.each(LOCAL_PLATFORM_SIMS)("本机侧 $name", (sim) => {
    it("本机发给助手的 JSON 里的服务器路径：posix 不报，被本机 path.win32 处理过的记下来", async () => {
      const c = await connectMain(remote, kh, bundle);
      const rpc = new RpcClient(c.mux);
      const p = sim.pathApi.join(remote.home, ".opendots-remote", "clients");
      // fs.realpath 已经由 G1 实现：posix 路径照常回结果，win32 拼的路径被 schema 拒；这里只看绊线记没记下
      await rpc.request("fs.realpath", { path: p }).catch(() => null);
      await tick(50);
      if (sim.platform === "win32") {
        expect(remote.violations()).toHaveLength(1);
        expect(remote.violations()[0]).toContain("params.path");
        expect(p).toBe(win32.join(remote.home, ".opendots-remote", "clients"));
      } else {
        expect(remote.violations()).toEqual([]);
      }
    });
  });
});
