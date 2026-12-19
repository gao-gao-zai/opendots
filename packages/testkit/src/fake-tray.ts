// SPDX-License-Identifier: GPL-3.0-or-later
// 假托盘（m6-spec 11.3）：照托盘的做法起服务——`node packages/server/src/main.ts --control-stdio`，stdin、stdout、stderr 三路管道，
// stdout 上一行一个 JSON。能发每一种消息（send，或者原样写一行 sendRaw）、等待和断言收到的消息（waitFor、messages）、
// 读 stderr、模拟托盘被杀（closeStdin：关掉服务的 stdin）、拿退出码（exited、waitExit）。
//
// 分两层：FakeTray 是一台"机器"（临时根目录下的 HOME、配置目录、TMPDIR、数据目录、只有 git 和 node 的 PATH），
// launch() 在它上面起一次服务（TrayRun），同一台机器可以先后起几次（"重启以后"的断言），也可以同时起两个（实例锁被占）。
// 起的服务一律用这些临时目录，PATH 只有临时的 bin（默认放真的 git 和跑测试的 node，codex 之类一律没有：不起真的 Agent、不联网）。
// 端口默认 0；7787 是你在用的，给了就报错。起之前照 test-home.ts 的 homeIsolationProblems 检查环境，指到真主目录就报错。
// 只结束自己起的进程。
// C3（m6-spec 5.6、5.8、6.3）：托盘核对配对（answerPairing）、照给的事实回自启的问题（serveAutostart）；
// 配对页那一侧（浏览器）的 pairPageRequest、pairPagePoll、pairPageWait，和一次走完的 pairViaTray。
// E（m6-spec 6.4）：hello 能带 firstRun（安装程序的勾选框）。
// G（m6-spec 11.2）：FakeTrayOptions.server 换成打好的包里的 node 和 app/server.mjs，对包跑冒烟（e2e/package-smoke.ts）；
// 终端模式下等启动的几行用 waitForText。
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, extname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { randomUUID } from "node:crypto";
import {
  CONTROL_PROTOCOL_VERSION,
  decodeServiceLine,
  encodeControlLine,
  type AutostartAction,
  type ControlState,
  type PairRequestStatus,
  type ServiceMessage,
  type ServiceMessageOf,
  type ServiceMessageType,
  type TrayMessage,
} from "@opendots/contracts";
import { createOpenDots, createProcessManager, defaultMasterKeyFile } from "@opendots/server";
import { parseProcStat } from "../../server/src/process/proctable.ts";
import { FakeCodex, noRealCodexBrain } from "./fake-codex.ts";
import { homeIsolationProblems } from "./test-home.ts";

/** 服务的入口。 */
export const SERVER_MAIN_TS = fileURLToPath(new URL("../../server/src/main.ts", import.meta.url));

/** 你在用的端口（D-129 的默认端口）：假托盘起的服务绝不能占它。 */
export const USER_PORT = 7787;

/** 在 PATH 里找一个程序（找不到为 null）。 */
export function findOnPath(name: string, path = process.env.PATH ?? ""): string | null {
  const names = process.platform === "win32" && !extname(name)
    ? [name, ...(process.env.PATHEXT ?? ".COM;.EXE;.BAT;.CMD").split(";").filter(Boolean).map((ext) => `${name}${ext}`)]
    : [name];
  for (const dir of path.split(delimiter)) {
    if (!dir) continue;
    for (const candidate of names) {
      const p = join(dir, candidate);
      if (existsSync(p)) return p;
    }
  }
  return null;
}

export interface FakeTrayOptions {
  /** 临时根目录；不给就新建一个，close() 时删掉。给了的由调用方删。 */
  root?: string;
  /** 数据目录（OPENDOTS_DATA_DIR）；默认 <根目录>/data。null 表示不设（按指针、默认位置找，都在临时 HOME 里）。 */
  dataDir?: string | null;
  /** OPENDOTS_PORT，默认 0。 */
  port?: number | string;
  /** 另加的环境变量（OPENDOTS_MASTER_KEY_FILE 之类）。HOME 这些指到真主目录的会被拒绝。 */
  env?: Record<string, string>;
  /**
   * 临时 bin 里放什么（PATH 只有它）：值是字符串就写成可执行脚本，是 { link } 就做成符号链接，是 null 就不放。
   * 默认 { git: 真的 git, node: 跑测试的 node }。
   */
  bin?: Record<string, string | { link: string } | null>;
  /**
   * 起哪个服务（G 块，m6-spec 11.2）：默认用跑测试的 node 跑源码的 main.ts；对打好的包跑冒烟时给包里的
   * `node/bin/node` 和 `app/server.mjs`。
   */
  server?: ServerCommand;
}

/** 服务的命令：`<node> <entry> <参数…>`。 */
export interface ServerCommand {
  node: string;
  entry: string;
}

export interface LaunchOptions {
  /** 服务的参数，默认 ["--control-stdio"]。 */
  args?: string[];
  /** 这一次另加、覆盖的环境变量（OPENDOTS_PORT 之类）。 */
  env?: Record<string, string>;
}

export interface TrayExit {
  code: number | null;
  signal: NodeJS.Signals | null;
}

const DEFAULT_TIMEOUT_MS = 30_000;

/** 照 main.ts 的解析拦：不设、空串（main.ts 当成 7787），或者 Number() 以后是 7787（" 7787"、"7787.0"、"0x1e6b" 都算）。 */
function checkPort(port: string | undefined): void {
  if (!port || Number(port) === USER_PORT) throw new Error(`假托盘起的服务不能用端口 ${USER_PORT}（你在用），也不能不设（不设就是 ${USER_PORT}）：用 0`);
}

/** 一台"机器"：临时目录、环境变量、PATH。 */
export class FakeTray {
  readonly root: string;
  readonly home: string;
  /** OpenDots 的配置目录（指针 data-dir.json、搬家记录、主密钥的默认位置在它下面）：<HOME>/.config/opendots。 */
  readonly configDir: string;
  readonly dataDir: string | null;
  readonly binDir: string;
  readonly env: Readonly<Record<string, string>>;
  /** launch() 起的服务。 */
  readonly server: ServerCommand;
  private readonly ownsRoot: boolean;
  private readonly runs: TrayRun[] = [];

  constructor(o: FakeTrayOptions = {}) {
    // 先查端口，再建临时目录（拒绝了就不留下目录）
    checkPort(o.env?.OPENDOTS_PORT ?? String(o.port ?? 0));
    this.server = o.server ?? { node: process.execPath, entry: SERVER_MAIN_TS };
    this.ownsRoot = !o.root;
    this.root = o.root ?? realpathSync(mkdtempSync(join(tmpdir(), "od-fake-tray-")));
    this.home = join(this.root, "home");
    this.binDir = join(this.root, "bin");
    const tmp = join(this.root, "tmp");
    for (const d of [this.home, this.binDir, tmp]) mkdirSync(d, { recursive: true });
    this.configDir = join(this.home, ".config", "opendots");
    this.dataDir = o.dataDir === undefined ? join(this.root, "data") : o.dataDir;
    const git = findOnPath("git");
    const wanted: Record<string, string | { link: string } | null> = { git: git ? { link: git } : null, node: { link: process.execPath }, ...o.bin };
    for (const [name, v] of Object.entries(wanted)) {
      if (v === null) continue;
      // Windows 的可执行查找需要扩展名；链接仍只指向显式允许的 git/node。
      const suffix = process.platform === "win32" && typeof v !== "string" && !extname(name) ? extname(v.link) : "";
      const p = join(this.binDir, `${name}${suffix}`);
      if (typeof v === "string") writeFileSync(p, v, { mode: 0o755 });
      else symlinkSync(v.link, p);
    }
    const windowsEnv: Record<string, string> = {};
    if (process.platform === "win32") {
      for (const key of ["SYSTEMROOT", "WINDIR", "COMSPEC", "PATHEXT"]) {
        const value = process.env[key];
        if (value) windowsEnv[key] = value;
      }
      Object.assign(windowsEnv, {
        USERPROFILE: this.home,
        APPDATA: join(this.home, "AppData", "Roaming"),
        LOCALAPPDATA: join(this.home, "AppData", "Local"),
        TEMP: tmp,
        TMP: tmp,
      });
    }
    const env: Record<string, string> = {
      ...windowsEnv,
      PATH: this.binDir,
      HOME: this.home,
      XDG_CONFIG_HOME: join(this.home, ".config"),
      TMPDIR: tmp,
      LANG: "C.UTF-8",
      GIT_CONFIG_NOSYSTEM: "1",
      OPENDOTS_PORT: String(o.port ?? 0),
      ...(this.dataDir !== null ? { OPENDOTS_DATA_DIR: this.dataDir } : {}),
      ...o.env,
    };
    checkPort(env.OPENDOTS_PORT);
    const problems = homeIsolationProblems(env);
    if (problems.length > 0) throw new Error(`假托盘的环境指到了真的主目录，不起服务：\n${problems.join("\n")}`);
    this.env = env;
  }

  /** 主密钥文件在哪（和 main.ts 算的一样：按数据目录区分，放在临时 HOME 的配置目录里；设了 OPENDOTS_MASTER_KEY_FILE 就是它）。 */
  masterKeyFile(dataDir: string): string {
    return defaultMasterKeyFile(dataDir, { env: this.env, home: this.home });
  }

  /** 照托盘的做法起一次服务（不等它，hello 用 waitFor 等）。 */
  launch(o: LaunchOptions = {}): TrayRun {
    const env = { ...this.env, ...o.env };
    checkPort(env.OPENDOTS_PORT);
    const problems = homeIsolationProblems(env);
    if (problems.length > 0) throw new Error(`假托盘的环境指到了真的主目录，不起服务：\n${problems.join("\n")}`);
    const run = new TrayRun(this, env, o.args ?? ["--control-stdio"]);
    this.runs.push(run);
    return run;
  }

  /** 收尾：还活着的服务强杀（只杀自己起的），等它们退出；临时根目录是自己建的就删掉。 */
  async close(): Promise<void> {
    for (const r of this.runs.splice(0)) await r.kill();
    if (this.ownsRoot) rmSync(this.root, { recursive: true, force: true });
  }
}

/** 起了一次的服务。 */
export class TrayRun {
  readonly tray: FakeTray;
  readonly child: ChildProcessWithoutNullStreams;
  /** 收到的协议消息（按顺序）。 */
  readonly messages: ServiceMessage[] = [];
  /** stdout 上不是协议消息的行（坏行、不认识的类型）：应当一直是空的。 */
  readonly nonProtocol: string[] = [];
  /** stdout 的原始行。 */
  readonly stdoutLines: string[] = [];
  /** 服务退出时 resolve。 */
  readonly exited: Promise<TrayExit>;
  private exitInfo: TrayExit | null = null;
  private stderrText = "";
  private stdoutBuf = "";
  private readonly waiters = new Set<() => void>();
  private readonly listeners = new Set<(m: ServiceMessage) => void>();

  constructor(tray: FakeTray, env: Record<string, string>, args: string[]) {
    this.tray = tray;
    this.child = spawn(tray.server.node, [tray.server.entry, ...args], { env, cwd: tray.root, stdio: ["pipe", "pipe", "pipe"] });
    this.child.stdout.setEncoding("utf8");
    this.child.stderr.setEncoding("utf8");
    this.child.stdout.on("data", (d: string) => this.onStdout(d));
    this.child.stderr.on("data", (d: string) => {
      this.stderrText += d;
      this.wake();
    });
    // 服务先退出时写 stdin 会 EPIPE：吞掉（测试看退出码和收到的消息）
    this.child.stdin.on("error", () => {});
    this.exited = new Promise<TrayExit>((resolve) => {
      this.child.once("exit", (code, signal) => {
        this.exitInfo = { code, signal };
        this.wake();
        resolve(this.exitInfo);
      });
    });
  }

  get pid(): number {
    return this.child.pid!;
  }

  /** 退出了没有（没退为 null）。 */
  get exit(): TrayExit | null {
    return this.exitInfo;
  }

  stderr(): string {
    return this.stderrText;
  }

  /** stderr 的最后几行（托盘弹窗用的那种）。 */
  stderrTail(n = 20): string {
    return this.stderrText.split("\n").slice(-n).join("\n");
  }

  /** 发一条（编成一行 JSON 加 "\n"）。 */
  send(msg: TrayMessage): void {
    this.sendRaw(encodeControlLine(msg));
  }

  /** 原样写一行（坏行、带 BOM 的行）。 */
  sendRaw(line: string): void {
    if (this.child.stdin.writable) this.child.stdin.write(`${line}\n`);
  }

  /** 托盘的 hello。firstRun 是安装程序的勾选框（first-run.json，m6-spec 6.4）：托盘收到这一代服务的第一条 autostart.status 之前每一代都带。 */
  hello(o: { v?: number; launchedBy?: "autostart" | "user" | "install"; firstRun?: { autostart: boolean }; exePath?: string } = {}): void {
    this.send({
      t: "hello",
      v: o.v ?? CONTROL_PROTOCOL_VERSION,
      trayVersion: "0.0.0-fake",
      exePath: o.exePath ?? join(this.tray.root, "OpenDots.exe"),
      launchedBy: o.launchedBy ?? "user",
      ...(o.firstRun ? { firstRun: o.firstRun } : {}),
    });
  }

  /** 模拟托盘被杀、崩了：服务的 stdin 读到结束。 */
  closeStdin(): void {
    this.child.stdin.end();
  }

  /** 收到的某一种消息。 */
  of<T extends ServiceMessageType>(t: T): ServiceMessageOf<T>[] {
    return this.messages.filter((m): m is ServiceMessageOf<T> => m.t === t);
  }

  /** 收到的 state（按顺序）。 */
  states(): ControlState[] {
    return this.of("state").map(({ t: _t, ...s }) => s);
  }

  /** 最后一条 state。 */
  lastState(): ControlState | null {
    return this.states().at(-1) ?? null;
  }

  /** 等到收到满足 pred 的消息（从第 from 条开始找，默认从头），返回它。服务先退出了、超时了就报错（带 stderr 的最后几行）。 */
  waitFor<T extends ServiceMessageType>(t: T, pred: (m: ServiceMessageOf<T>) => boolean = () => true, o: { from?: number; timeoutMs?: number; label?: string } = {}): Promise<ServiceMessageOf<T>> {
    const from = o.from ?? 0;
    const find = () => this.messages.slice(from).find((m): m is ServiceMessageOf<T> => m.t === t && pred(m as ServiceMessageOf<T>));
    return this.until(o.label ?? `收到 ${t}`, () => find() ?? null, o.timeoutMs);
  }

  /** 等到最后一条 state 满足 pred。 */
  waitForState(pred: (s: ControlState) => boolean, o: { timeoutMs?: number; label?: string } = {}): Promise<ControlState> {
    return this.until(
      o.label ?? "state 满足条件",
      () => {
        const s = this.lastState();
        return s && pred(s) ? s : null;
      },
      o.timeoutMs,
    );
  }

  /**
   * 等 stdout（完整的行连起来）或 stderr 的原文里出现 re，返回匹配。终端模式（不带 --control-stdio）下等启动的几行用；
   * 控制模式下 stdout 只有协议，用 waitFor。G 块（包冒烟）加的。
   */
  waitForText(where: "stdout" | "stderr", re: RegExp, o: { timeoutMs?: number; label?: string } = {}): Promise<RegExpExecArray> {
    return this.until(o.label ?? `${where} 里出现 ${re}`, () => re.exec(where === "stdout" ? this.stdoutLines.join("\n") : this.stderrText), o.timeoutMs);
  }

  /** 每收到一条协议消息调一次（之后收到的；返回取消的函数）。 */
  onMessage(fn: (m: ServiceMessage) => void): () => void {
    this.listeners.add(fn);
    return () => void this.listeners.delete(fn);
  }

  /**
   * 托盘核对配对（第 5.6 节第 3 点）：等第 from 条以后的 pair.confirm（给了 requestId 就等那一个），回 pair.answer {ok}，返回那条 pair.confirm。
   * ok 为 false 就是你点了"不是"（关掉核对窗口也是）。
   */
  async answerPairing(ok: boolean, o: { from?: number; requestId?: string; timeoutMs?: number } = {}): Promise<ServiceMessageOf<"pair.confirm">> {
    const c = await this.waitFor("pair.confirm", (m) => o.requestId === undefined || m.requestId === o.requestId, {
      ...(o.from !== undefined ? { from: o.from } : {}),
      ...(o.timeoutMs !== undefined ? { timeoutMs: o.timeoutMs } : {}),
      label: "收到 pair.confirm",
    });
    this.send({ t: "pair.answer", requestId: c.requestId, ok });
    return c;
  }

  /**
   * 照给的事实回自启的问题（第 6.2 节，D2 托盘这一边的样子）：之后收到的 autostart.query 回 autostart.facts，
   * autostart.apply 回 autostart.done（done 不给就是做成了）。返回取消的函数；记下收到的动作。
   */
  serveAutostart(facts: AutostartFactsReply | (() => AutostartFactsReply), done: (action: AutostartAction) => { ok: boolean; error: string | null } = () => ({ ok: true, error: null })): { stop(): void; actions: AutostartAction[] } {
    const actions: AutostartAction[] = [];
    const stop = this.onMessage((m) => {
      if (m.t === "autostart.query") this.send({ t: "autostart.facts", id: m.id, ...(typeof facts === "function" ? facts() : facts) });
      else if (m.t === "autostart.apply") {
        actions.push(m.action);
        this.send({ t: "autostart.done", id: m.id, ...done(m.action) });
      }
    });
    return { stop, actions };
  }

  /** 等服务退出（超时报错，不杀它；kill() 才杀）。 */
  waitExit(timeoutMs = DEFAULT_TIMEOUT_MS): Promise<TrayExit> {
    return this.until("服务退出", () => this.exitInfo, timeoutMs, true);
  }

  /** 服务起的子进程（直接的子进程，按 /proc 查；只在 Linux 上有）。 */
  childPids(): number[] {
    return processChildren(this.pid);
  }

  /** 还活着就强杀（只杀自己起的这一个），等它退出。 */
  async kill(): Promise<void> {
    if (this.exitInfo) return;
    this.child.kill("SIGKILL");
    await this.exited;
  }

  private until<R>(label: string, check: () => R | null | undefined, timeoutMs = DEFAULT_TIMEOUT_MS, allowExit = false): Promise<R> {
    const first = check();
    if (first !== null && first !== undefined) return Promise.resolve(first);
    return new Promise<R>((resolve, reject) => {
      const detail = () => `收到的：${JSON.stringify(this.messages)}\nstderr 的最后几行：\n${this.stderrTail()}`;
      const timer = setTimeout(() => {
        this.waiters.delete(tick);
        reject(new Error(`等${label}超时（${timeoutMs} 毫秒）。${detail()}`));
      }, timeoutMs);
      const tick = () => {
        const r = check();
        if (r !== null && r !== undefined) {
          clearTimeout(timer);
          this.waiters.delete(tick);
          resolve(r);
        } else if (this.exitInfo && !allowExit) {
          clearTimeout(timer);
          this.waiters.delete(tick);
          reject(new Error(`等${label}时服务退出了（${JSON.stringify(this.exitInfo)}）。${detail()}`));
        }
      };
      this.waiters.add(tick);
      tick();
    });
  }

  private wake(): void {
    for (const w of Array.from(this.waiters)) w();
  }

  private onStdout(d: string): void {
    this.stdoutBuf += d;
    let i: number;
    while ((i = this.stdoutBuf.indexOf("\n")) >= 0) {
      const line = this.stdoutBuf.slice(0, i);
      this.stdoutBuf = this.stdoutBuf.slice(i + 1);
      this.stdoutLines.push(line);
      const r = decodeServiceLine(line);
      if (r.kind === "message") {
        this.messages.push(r.message);
        for (const l of Array.from(this.listeners)) l(r.message);
      } else this.nonProtocol.push(line);
    }
    this.wake();
  }
}

/** 一个进程的直接子进程（Linux 的 /proc/<pid>/stat）；读不到为空。 */
export function processChildren(pid: number): number[] {
  const out: number[] = [];
  try {
    for (const name of readdirSync("/proc")) {
      if (!/^\d+$/.test(name)) continue;
      try {
        const stat = parseProcStat(readFileSync(`/proc/${name}/stat`, "utf8"));
        if (stat?.ppid === pid) out.push(stat.pid);
      } catch {
        // 进程刚退出，或者没有读取权限
      }
    }
  } catch {
    // 没有 /proc，或者不是 Linux
  }
  return out;
}

/** 进程还活着（僵尸进程算已经结束；只在 Linux 上看得出僵尸）。 */
export function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
  } catch {
    return false;
  }
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
    return stat.slice(stat.lastIndexOf(")") + 2, stat.lastIndexOf(")") + 3) !== "Z";
  } catch {
    return true;
  }
}

/** autostart.facts 去掉 t、id（托盘原样报的注册表事实）。 */
export interface AutostartFactsReply {
  runValue: string | null;
  approved: string | null;
  selfCommand: string;
  targetExists: boolean;
}

// ---------- 配对页那一侧（浏览器，m6-spec 5.6） ----------

/** 等待凭证的 Cookie 名（http/auth.ts 的 PAIR_WAIT_COOKIE）。 */
export const PAIR_WAIT_COOKIE_NAME = "od_pair_wait";

export interface PairPageRequest {
  status: number;
  /** 响应体（JSON；解析不了为原文）。 */
  body: unknown;
  requestId: string | null;
  code: string | null;
  /** 等待凭证的 Cookie（"od_pair_wait=…"，可以直接放进 Cookie 头）；没拿到为 null。 */
  waitCookie: string | null;
  /** 原样的 Set-Cookie。 */
  setCookies: string[];
}

async function bodyOf(res: Response): Promise<unknown> {
  const text = await res.text();
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return text;
  }
}

/** 配对页打开时做的：同源 POST /pair/requests（带 Origin）。 */
export async function pairPageRequest(port: number, o: { origin?: string | null; cookie?: string } = {}): Promise<PairPageRequest> {
  const base = `http://127.0.0.1:${port}`;
  const origin = o.origin === undefined ? base : o.origin;
  const res = await fetch(`${base}/pair/requests`, {
    method: "POST",
    headers: { "content-type": "application/json", ...(origin ? { origin } : {}), ...(o.cookie ? { cookie: o.cookie } : {}) },
    body: "{}",
  });
  const body = await bodyOf(res);
  const setCookies = res.headers.getSetCookie();
  const wait = setCookies.find((c) => c.startsWith(`${PAIR_WAIT_COOKIE_NAME}=`));
  const ok = res.status === 201 && typeof body === "object" && body !== null;
  return {
    status: res.status,
    body,
    requestId: ok ? String((body as { requestId: unknown }).requestId) : null,
    code: ok ? String((body as { code: unknown }).code) : null,
    waitCookie: wait ? wait.split(";")[0]! : null,
    setCookies,
  };
}

export interface PairPagePoll {
  status: number;
  body: unknown;
  /** 申请的状态（200 时）。 */
  state: PairRequestStatus | null;
  /** 通过时发的会话 Cookie（"od_session=…"）。 */
  sessionCookie: string | null;
  setCookies: string[];
}

/** 配对页问结果：GET /pair/requests/:id，带（或不带）等待凭证。 */
export async function pairPagePoll(port: number, requestId: string, cookie: string | null): Promise<PairPagePoll> {
  const res = await fetch(`http://127.0.0.1:${port}/pair/requests/${encodeURIComponent(requestId)}`, { headers: cookie ? { cookie } : {} });
  const body = await bodyOf(res);
  const setCookies = res.headers.getSetCookie();
  const session = setCookies.find((c) => c.startsWith("od_session="));
  return {
    status: res.status,
    body,
    state: res.status === 200 ? ((body as { status: PairRequestStatus }).status ?? null) : null,
    sessionCookie: session ? session.split(";")[0]! : null,
    setCookies,
  };
}

/** 一直问到不是 pending（托盘的回答经 stdin 送到，服务处理完之前问到的是 pending；页面本来就每秒问一次）。 */
export async function pairPageWait(port: number, requestId: string, cookie: string | null, timeoutMs = DEFAULT_TIMEOUT_MS): Promise<PairPagePoll> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const r = await pairPagePoll(port, requestId, cookie);
    if (r.state !== "pending") return r;
    if (Date.now() >= deadline) throw new Error(`配对申请 ${requestId} 一直是 pending`);
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}

/**
 * 一次走完核对式配对：托盘点"配对新的浏览器"（pairing），配对页申请，托盘核对（数字对得上才点"是我"），配对页取到会话 Cookie。
 * 返回会话 Cookie 和这次的 6 位数字、等待凭证（不变量 1 的断言要拿它们去搜日志）。
 */
export async function pairViaTray(run: TrayRun, port: number): Promise<{ cookie: string; code: string; waitCookie: string; requestId: string }> {
  const from = run.messages.length;
  run.send({ t: "pairing" });
  await run.waitFor("pairing", () => true, { from });
  const req = await pairPageRequest(port);
  if (req.status !== 201 || !req.requestId || !req.code || !req.waitCookie) throw new Error(`配对申请没成功：${req.status} ${JSON.stringify(req.body)}`);
  const confirm = await run.waitFor("pair.confirm", (m) => m.requestId === req.requestId, { from });
  if (confirm.code !== req.code) throw new Error("托盘收到的数字和配对页的不一样");
  run.send({ t: "pair.answer", requestId: req.requestId, ok: true });
  const done = await pairPageWait(port, req.requestId, req.waitCookie);
  if (done.state !== "approved" || !done.sessionCookie) throw new Error(`配对没通过：${done.status} ${JSON.stringify(done.body)}`);
  return { cookie: done.sessionCookie, code: req.code, waitCookie: req.waitCookie, requestId: req.requestId };
}

// ---------- 给场景用：先在进程内把数据目录准备好 ----------

/** 带 Cookie、Origin 调服务的 /api/v1（改东西的请求另带 Idempotency-Key）。 */
export type TrayWebCall = (method: string, path: string, body?: unknown) => Promise<Response>;

export function trayWebClient(port: number, cookie: string, options: { keepAlive?: boolean } = {}): TrayWebCall {
  const base = `http://127.0.0.1:${port}`;
  return (method, path, body) =>
    fetch(`${base}/api/v1${path}`, {
      method,
      headers: {
        cookie,
        origin: base,
        ...(options.keepAlive === false ? { connection: "close" } : {}),
        ...(method !== "GET" ? { "Idempotency-Key": `tray-${randomUUID()}` } : {}),
        ...(body !== undefined ? { "content-type": "application/json" } : {}),
      },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
}

/**
 * 在这台机器的数据目录上先起一个进程内的服务（主密钥文件和 main.ts 算的一样）：配对一个浏览器，返回会话 Cookie（存在库里，
 * 之后用假托盘起的服务照样认）；给了 passphrase 就经网页切到口令模式（默认的 Argon2 参数，main.ts 读得了）。然后正常关掉。
 * 控制模式下服务不打印配对链接，配对是 C3 块的事；这里先配好，场景才能经网页解锁、搬家。
 */
export async function seedWebSession(tray: FakeTray, o: { dataDir?: string; passphrase?: string } = {}): Promise<{ cookie: string; masterKeyFile: string }> {
  const dataDir = o.dataDir ?? tray.dataDir;
  if (!dataDir) throw new Error("seedWebSession 要一个数据目录");
  const masterKeyFile = tray.masterKeyFile(dataDir);
  const app = createOpenDots({
    dataDir,
    masterKeyFile,
    port: 0,
    hostEnv: { ...tray.env },
    logger: { info: () => {}, warn: () => {}, error: () => {} },
    createDriver: (pm) => new FakeCodex({ processManager: pm }),
    dotBrains: { codex: noRealCodexBrain() },
    processManager: (deps) => createProcessManager({ ...deps, linux: { force: "pgroup" } }),
    watchdog: false,
  });
  try {
    await app.start();
    const pair = await fetch(app.pairing!.issue(), { redirect: "manual" });
    if (pair.status !== 302) throw new Error(`配对失败：${pair.status}`);
    const cookie = pair.headers.getSetCookie().map((c) => c.split(";")[0]).join("; ");
    if (o.passphrase) {
      const r = await trayWebClient(app.http!.port, cookie)("POST", "/vault/passphrase", { passphrase: o.passphrase, acknowledgeLoss: true });
      if (r.status !== 200) throw new Error(`切到口令模式失败：${r.status} ${await r.text()}`);
    }
    return { cookie, masterKeyFile };
  } finally {
    await app.stop();
  }
}
