// SPDX-License-Identifier: GPL-3.0-or-later
// 本机 sshd 端到端（m7-spec 15.2，S1 块）：用临时的主机密钥、临时的用户密钥起一个只听 127.0.0.1 随机端口的 sshd，
// 本机这一侧用真 ssh 连自己。和假远端（fake-remote.ts）一样实现 RemoteTestHost，测试台换一种照样跑。
//
//   const why = localSshdSkipReason();                  // 不为 null 就跳过（完整检查默认不跑）
//   const remote = await startLocalSshd({ alias: "box" });
//   // 本机这一侧用 remote.sshPath 当 ssh 程序（包装脚本：exec ssh -F <临时 ssh_config> "$@"）、remote.alias 当别名
//   remote.killSessions();                              // 断线：杀掉 sshd 的每连接进程，监听的 sshd 留着
//   await remote.dispose();                             // 杀 sshd、杀带标记的进程、收 systemd slice、删临时目录
//
// 安全（S1 的要求）：
// - 只在设了 OPENDOTS_E2E_SSHD=1、Linux、有 /usr/sbin/sshd 和 ssh、ssh-keygen 时跑；
// - sshd 用临时配置：只听 127.0.0.1 的随机端口，-D -e 前台，PidFile none，AuthorizedKeysFile 指向临时文件，
//   PasswordAuthentication no、KbdInteractiveAuthentication no、PermitRootLogin prohibit-password、AllowUsers 当前用户、
//   StrictModes no、UsePAM no（不经 PAM，不建 logind 会话和 user@.service），只认 curve25519 的密钥交换（不读 moduli）；
// - 服务器那头的 home 换成临时目录：SetEnv 把 HOME、SHELL 换掉（bash 跑 ForceCommand 时按 HOME 找 ~/.bashrc，读不到真 home 的），
//   ForceCommand 先 cd 到临时 home、设 HOME 再 exec sh -c "$SSH_ORIGINAL_COMMAND"；
// - 本机 ssh 经包装脚本 `exec ssh -F <临时 ssh_config> "$@"`：不读 ~/.ssh/config、/etc/ssh/ssh_config；IdentityFile 是临时密钥、
//   IdentitiesOnly、IdentityAgent none、GlobalKnownHostsFile /dev/null；known_hosts 在本机数据目录（临时的）里，由命令行给；
// - 这个文件不读 ~/.ssh、/etc/ssh 下的任何东西。
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { createServer } from "node:net";
import { tmpdir, userInfo } from "node:os";
import { dirname, join } from "node:path";
import {
  FAKE_REMOTE_MARKER,
  isHelperProcess,
  killAll,
  markedProcesses,
  type RemoteProcess,
  type RemoteTestHost,
  helperInstanceIds,
  stopHelperSlices,
  waitNoMarked,
} from "./fake-remote.ts";
import { addTripwirePrefix, realChildProcess, realFs } from "./tripwire.ts";

export const SSHD_PATH = "/usr/sbin/sshd";
/** 打开这个开关才跑本机 sshd 端到端。 */
export const SSHD_E2E_ENV = "OPENDOTS_E2E_SSHD";

function which(name: string): string | null {
  for (const d of ["/usr/bin", "/bin", "/usr/local/bin"]) {
    const p = join(d, name);
    if (realFs().existsSync(p)) return p;
  }
  return null;
}

/** 不能跑本机 sshd 端到端的原因；能跑返回 null。 */
export function localSshdSkipReason(): string | null {
  if (process.env[SSHD_E2E_ENV] !== "1") return `没有设 ${SSHD_E2E_ENV}=1`;
  if (process.platform !== "linux") return "只在 Linux 上跑";
  if (!realFs().existsSync(SSHD_PATH)) return `没有 ${SSHD_PATH}`;
  if (which("ssh") === null || which("ssh-keygen") === null) return "没有 ssh 或 ssh-keygen";
  return null;
}

export interface LocalSshdOptions {
  /** ssh_config 里的 Host（`-- <别名> <命令>`）。默认 `odr-sshd`。 */
  alias?: string;
  /** 服务器那头会话的环境里另加的（SetEnv）。值里不能有引号、反斜杠、换行。 */
  env?: Record<string, string>;
}

/** 临时目录、文件路径只许这些字符（拼进 sshd_config 和 ForceCommand，不转义）。 */
const SAFE_PATH = /^\/[A-Za-z0-9._/-]+$/;

function safePath(p: string): string {
  if (!SAFE_PATH.test(p)) throw new Error(`本机 sshd 测试台：路径带了不好拼进配置的字符：${p}`);
  return p;
}

async function freePort(): Promise<number> {
  const srv = createServer();
  srv.listen(0, "127.0.0.1");
  await once(srv, "listening");
  const addr = srv.address();
  await new Promise<void>((r) => srv.close(() => r()));
  if (addr === null || typeof addr === "string") throw new Error("拿不到空闲端口");
  return addr.port;
}

function keygen(file: string, comment: string): void {
  const r = realChildProcess().spawnSync("ssh-keygen", ["-q", "-t", "ed25519", "-N", "", "-C", comment, "-f", file], {
    env: { PATH: "/usr/bin:/bin" },
    encoding: "utf8",
    timeout: 20_000,
  });
  if (r.status !== 0) throw new Error(`ssh-keygen 失败：${r.stderr ?? r.error}`);
}

/** `ssh-keygen -lf <公钥>` 打的 SHA256 指纹。 */
function fingerprintOf(pub: string): string {
  const r = realChildProcess().spawnSync("ssh-keygen", ["-lf", pub], { env: { PATH: "/usr/bin:/bin" }, encoding: "utf8", timeout: 20_000 });
  const fp = r.stdout?.split(/\s+/)[1];
  if (r.status !== 0 || fp === undefined || !fp.startsWith("SHA256:")) throw new Error(`ssh-keygen -lf 失败：${r.stderr ?? r.error}`);
  return fp;
}

/** /proc/<pid>/stat 里的父进程和 comm。 */
function procStat(pid: number): { ppid: number; comm: string } | null {
  try {
    const stat = realFs().readFileSync(`/proc/${pid}/stat`, "latin1");
    const close = stat.lastIndexOf(")");
    const comm = stat.slice(stat.indexOf("(") + 1, close);
    const ppid = Number(stat.slice(close + 2).split(" ")[1]);
    return { ppid, comm };
  } catch {
    return null;
  }
}

/** pid 的全部子孙（扫 /proc）。 */
function descendants(root: number): number[] {
  const children = new Map<number, number[]>();
  for (const e of realFs().readdirSync("/proc")) {
    if (!/^[0-9]+$/.test(e)) continue;
    const st = procStat(Number(e));
    if (st === null) continue;
    const xs = children.get(st.ppid) ?? [];
    xs.push(Number(e));
    children.set(st.ppid, xs);
  }
  const out: number[] = [];
  const todo = [...(children.get(root) ?? [])];
  while (todo.length > 0) {
    const p = todo.shift()!;
    out.push(p);
    todo.push(...(children.get(p) ?? []));
  }
  return out;
}

export class LocalSshd implements RemoteTestHost {
  readonly id: string;
  readonly home: string;
  readonly binDir: string;
  readonly sshPath: string;
  readonly alias: string;
  readonly user: string;
  readonly port: number;
  /** 主机密钥的指纹（`ssh-keygen -lf` 算的）。 */
  readonly hostFingerprint: string;
  /** 本机这一侧 ssh 用的临时配置（-F）。 */
  readonly sshConfigPath: string;
  private readonly dir: string;
  private readonly sshd: import("node:child_process").ChildProcess;
  private readonly stderr: string[];
  private readonly untrip: () => void;
  private disposed = false;

  /** @internal 用 startLocalSshd。 */
  constructor(o: {
    id: string;
    home: string;
    dir: string;
    alias: string;
    port: number;
    hostFingerprint: string;
    sshPath: string;
    sshConfigPath: string;
    sshd: import("node:child_process").ChildProcess;
    stderr: string[];
  }) {
    this.id = o.id;
    this.home = o.home;
    this.dir = o.dir;
    this.alias = o.alias;
    this.port = o.port;
    this.hostFingerprint = o.hostFingerprint;
    this.sshPath = o.sshPath;
    this.sshConfigPath = o.sshConfigPath;
    this.sshd = o.sshd;
    this.stderr = o.stderr;
    this.binDir = join(o.home, "bin");
    this.user = userInfo().username;
    this.untrip = addTripwirePrefix(o.home);
  }

  /**
   * 不经 OpenDots，直接用本机这一侧的 ssh（包装脚本）在服务器上跑一条命令，返回 stdout。主机密钥照 accept-new 记进临时的 known_hosts。
   * 测试台自检用（会话的环境、home 对不对）。
   */
  exec(command: string): { status: number | null; stdout: string; stderr: string } {
    const r = realChildProcess().spawnSync(
      this.sshPath,
      this.execArgs(command),
      { env: { PATH: "/usr/bin:/bin", LANG: "C" }, encoding: "utf8", timeout: 30_000 },
    );
    return { status: r.status, stdout: r.stdout ?? "", stderr: r.stderr ?? "" };
  }

  /** 远端命令回连同进程的 MCP 时，让出事件循环以便本机处理请求。 */
  execAsync(command: string): Promise<{ status: number | null; stdout: string; stderr: string }> {
    return new Promise((resolve) => {
      realChildProcess().execFile(this.sshPath, this.execArgs(command), {
        env: { PATH: "/usr/bin:/bin", LANG: "C" }, encoding: "utf8", timeout: 30_000,
      }, (err, stdout, stderr) => {
        const status = err === null ? 0 : typeof err.code === "number" ? err.code : null;
        resolve({ status, stdout, stderr: stderr || err?.message || "" });
      });
    });
  }

  private execArgs(command: string): string[] {
    return ["-o", "BatchMode=yes", "-o", "StrictHostKeyChecking=accept-new", "-o", `UserKnownHostsFile=${join(this.dir, "known_hosts.selfcheck")}`, "--", this.alias, command];
  }

  /** sshd 的 stderr（-e）。 */
  logs(): string {
    return this.stderr.join("");
  }

  get listening(): boolean {
    return this.sshd.exitCode === null && this.sshd.signalCode === null;
  }

  installBin(name: string, content: string): string {
    const fs = realFs();
    fs.mkdirSync(this.binDir, { recursive: true });
    const p = join(this.binDir, name);
    fs.writeFileSync(p, content, { mode: 0o755 });
    return p;
  }

  readFile(rel: string): string | null {
    try {
      return realFs().readFileSync(rel.startsWith("/") ? rel : join(this.home, rel), "utf8");
    } catch {
      return null;
    }
  }

  processes(): RemoteProcess[] {
    return markedProcesses(this.id);
  }

  helperProcesses(): RemoteProcess[] {
    return this.processes().filter(isHelperProcess);
  }

  killHelper(signal: NodeJS.Signals = "SIGKILL"): number {
    return killAll(this.helperProcesses(), signal);
  }

  waitNoProcesses(ms = 5000, filter: (p: RemoteProcess) => boolean = () => true): Promise<RemoteProcess[]> {
    return waitNoMarked(this.id, ms, filter);
  }

  /** sshd 为每条连接起的进程（监听的 sshd 的子孙里 comm 是 sshd 的）。 */
  sessionPids(): number[] {
    const pid = this.sshd.pid;
    if (pid === undefined) return [];
    return descendants(pid).filter((p) => procStat(p)?.comm.startsWith("sshd") === true);
  }

  /**
   * 断线：SIGKILL sshd 的每连接进程（监听的留着，还能再连）。服务器上的助手读到 EOF，本机的 ssh 退出 255。
   * 返回杀了几个。
   */
  killSessions(): number {
    let n = 0;
    for (const p of this.sessionPids()) {
      try {
        process.kill(p, "SIGKILL");
        n++;
      } catch {
        // 已经没了
      }
    }
    return n;
  }

  /** 杀掉 sshd（监听的和每连接的）、带标记的进程，收 systemd slice，删临时目录。 */
  async dispose(): Promise<void> {
    if (this.disposed) return;
    this.disposed = true;
    this.killSessions();
    if (this.listening) {
      const exited = once(this.sshd, "exit");
      this.sshd.kill("SIGTERM");
      const t = setTimeout(() => this.sshd.kill("SIGKILL"), 3000);
      await exited;
      clearTimeout(t);
    }
    const until = Date.now() + 5000;
    for (;;) {
      const left = this.processes();
      if (left.length === 0) break;
      killAll(left, "SIGKILL");
      if (Date.now() >= until) break;
      await new Promise((r) => setTimeout(r, 25));
    }
    const instanceIds = helperInstanceIds(this.home);
    const fs = realFs();
    fs.rmSync(this.home, { recursive: true, force: true });
    fs.rmSync(this.dir, { recursive: true, force: true });
    this.untrip();
    await stopHelperSlices(instanceIds);
  }
}

function sshdConfig(o: { port: number; dir: string; home: string; user: string; env: Record<string, string> }): string {
  const setEnv = Object.entries(o.env).map(([k, v]) => {
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(k) || /["\\\n\r]/.test(v)) throw new Error(`本机 sshd 测试台：环境变量拼不进 SetEnv：${k}`);
    return `"${k}=${v}"`;
  });
  return [
    "ListenAddress 127.0.0.1",
    `Port ${o.port}`,
    `HostKey ${join(o.dir, "host_key")}`,
    "PidFile none",
    `AuthorizedKeysFile ${join(o.dir, "authorized_keys")}`,
    "PubkeyAuthentication yes",
    "PasswordAuthentication no",
    "KbdInteractiveAuthentication no",
    "PermitRootLogin prohibit-password",
    `AllowUsers ${o.user}`,
    "StrictModes no",
    "UsePAM no",
    "PermitUserEnvironment no",
    "AllowAgentForwarding no",
    "AllowTcpForwarding no",
    "X11Forwarding no",
    "PermitTunnel no",
    "PrintMotd no",
    "PrintLastLog no",
    "KexAlgorithms curve25519-sha256,curve25519-sha256@libssh.org",
    "LogLevel INFO",
    `SetEnv ${setEnv.join(" ")}`,
    // ODR_SSHD_LOGIN_HOME：sshd 起会话时给的 HOME（SetEnv 换过的那个），测试拿它核对真 home 一次都没当过会话的 home
    `ForceCommand cd '${o.home}' && ODR_SSHD_LOGIN_HOME="$HOME" HOME='${o.home}' exec sh -c "$SSH_ORIGINAL_COMMAND"`,
    "",
  ].join("\n");
}

function sshConfig(o: { alias: string; port: number; user: string; dir: string }): string {
  return [
    `Host ${o.alias}`,
    "  HostName 127.0.0.1",
    `  Port ${o.port}`,
    `  User ${o.user}`,
    `  IdentityFile ${join(o.dir, "client_key")}`,
    "  IdentitiesOnly yes",
    "  IdentityAgent none",
    "  GlobalKnownHostsFile /dev/null",
    `  UserKnownHostsFile ${join(o.dir, "known_hosts")}`,
    "  CanonicalizeHostname no",
    "",
  ].join("\n");
}

/** 起 sshd，等它报"Server listening"；端口被别人抢了就换一个再试。 */
async function launchSshd(dir: string, mk: (port: number) => string): Promise<{ sshd: import("node:child_process").ChildProcess; port: number; stderr: string[] }> {
  const fs = realFs();
  let last = "";
  for (let attempt = 0; attempt < 3; attempt++) {
    const port = await freePort();
    const cfg = join(dir, "sshd_config");
    fs.writeFileSync(cfg, mk(port), { mode: 0o600 });
    const sshd = realChildProcess().spawn(SSHD_PATH, ["-D", "-e", "-f", cfg], { env: { PATH: "/usr/sbin:/usr/bin:/sbin:/bin", LANG: "C" }, stdio: ["ignore", "ignore", "pipe"] });
    const stderr: string[] = [];
    const ok = await new Promise<boolean>((resolve) => {
      const t = setTimeout(() => resolve(false), 15_000);
      sshd.stderr!.setEncoding("utf8");
      sshd.stderr!.on("data", (c: string) => {
        stderr.push(c);
        if (stderr.join("").includes(`Server listening on 127.0.0.1 port ${port}`)) {
          clearTimeout(t);
          resolve(true);
        }
      });
      sshd.on("exit", () => {
        clearTimeout(t);
        resolve(false);
      });
    });
    if (ok) return { sshd, port, stderr };
    last = stderr.join("");
    if (sshd.exitCode === null && sshd.signalCode === null) {
      const exited = once(sshd, "exit");
      sshd.kill("SIGKILL");
      await exited;
    }
  }
  throw new Error(`sshd 起不来：\n${last}`);
}

/** 起一台本机 sshd 当服务器（先查 localSshdSkipReason）。 */
export async function startLocalSshd(opts: LocalSshdOptions = {}): Promise<LocalSshd> {
  const why = localSshdSkipReason();
  if (why !== null) throw new Error(`不能跑本机 sshd 端到端：${why}`);
  const fs = realFs();
  const id = randomBytes(8).toString("hex");
  const home = safePath(fs.realpathSync(fs.mkdtempSync(join(tmpdir(), "odr-remote-"))));
  fs.chmodSync(home, 0o700);
  const dir = safePath(fs.realpathSync(fs.mkdtempSync(join(tmpdir(), "odr-sshd-"))));
  fs.chmodSync(dir, 0o700);
  try {
    const alias = opts.alias ?? "odr-sshd";
    if (!/^[A-Za-z0-9._-]+$/.test(alias)) throw new Error(`别名不合格：${alias}`);
    const user = userInfo().username;
    keygen(join(dir, "host_key"), "odr-s1-host");
    keygen(join(dir, "client_key"), "odr-s1-client");
    fs.copyFileSync(join(dir, "client_key.pub"), join(dir, "authorized_keys"));
    const hostFingerprint = fingerprintOf(join(dir, "host_key.pub"));
    const binDir = join(home, "bin");
    fs.mkdirSync(binDir, { recursive: true });
    const env = {
      HOME: home,
      SHELL: "/bin/sh",
      LANG: "C.UTF-8",
      PATH: [binDir, safePath(dirname(process.execPath)), "/usr/local/bin", "/usr/bin", "/bin"].join(":"),
      ...opts.env,
      [FAKE_REMOTE_MARKER]: id,
    };
    const { sshd, port, stderr } = await launchSshd(dir, (port) => sshdConfig({ port, dir, home, user, env }));
    const sshConfigPath = join(dir, "ssh_config");
    fs.writeFileSync(sshConfigPath, sshConfig({ alias, port, user, dir }), { mode: 0o600 });
    const sshPath = join(dir, "ssh");
    fs.writeFileSync(sshPath, `#!/bin/sh\nexec ${which("ssh")} -F '${sshConfigPath}' "$@"\n`, { mode: 0o755 });
    return new LocalSshd({ id, home, dir, alias, port, hostFingerprint, sshPath, sshConfigPath, sshd, stderr });
  } catch (err) {
    fs.rmSync(home, { recursive: true, force: true });
    fs.rmSync(dir, { recursive: true, force: true });
    throw err;
  }
}
