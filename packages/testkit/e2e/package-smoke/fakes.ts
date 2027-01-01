// SPDX-License-Identifier: GPL-3.0-or-later
// 包冒烟（m6-spec 11.2，e2e/package-smoke.ts）用的假东西。打包后的服务是另一个进程，进程内的假驱动、假 SDK 都接不进去，
// 只能经 PATH、设置（settings.codex.binary）、数据目录（claude-sdk/）、环境变量（HTTP_PROXY）接，所以这里都是独立的
// 可执行脚本或本机 127.0.0.1 上的小服务：
// - 假 codex（CodexStub）：第 7 步。退路 (a) 的 recordingCodex 只支持只读检测；Agent 开线程时记下来，以 3 退出。
//   第 14 节第 18 题定成 (b) 以后，在这里加一个 kind 为 "full" 的实现（stdio 上的 JSON-RPC 回放），冒烟脚本按 kind 分支，不用重写；
// - 假 Claude Agent SDK：第 5 步。照 SDK 的样子放进 `<数据目录>/claude-sdk/<版本>/node_modules/`，query() 记下自己是谁起的；
// - 假代理：第 4 步。HTTP CONNECT 代理，记下 CONNECT 的目标，一律转到本机的假网页（fake-web），不连别处；
// - 假 dsh：第 8 步。照场景 162，`dsh --version` 不退出，好让 kill -9 以后留下一个要对账清理的子进程。
// 脚本的 shebang 都是跑冒烟的 node（process.execPath）的绝对路径，不靠 PATH。只用 Node 内置模块。
import { chmodSync, mkdirSync, readdirSync, readFileSync, watch, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { connect, type AddressInfo, type Socket } from "node:net";
import { join } from "node:path";

// ---------- 等文件 ----------

/** 等目录里出现满足 pick 的文件（inotify，不轮询；先看一次已有的）。pick 返回非 null 就算等到了。 */
export function waitForFile<T>(dir: string, pick: (names: string[]) => T | null, timeoutMs: number, label: string): Promise<T> {
  return new Promise((resolve, reject) => {
    let done = false;
    const finish = (v: T | null, err?: Error) => {
      if (done) return;
      if (v === null && !err) return;
      done = true;
      clearTimeout(timer);
      w.close();
      if (err) reject(err);
      else resolve(v as T);
    };
    const look = () => {
      try {
        finish(pick(readdirSync(dir)));
      } catch (e) {
        finish(null, e as Error);
      }
    };
    const w = watch(dir, look);
    const timer = setTimeout(() => finish(null, new Error(`等${label}超时（${timeoutMs} 毫秒）`)), timeoutMs);
    look();
  });
}

// ---------- 假 codex（第 7 步） ----------

/** 假 codex 的一次调用（脚本自己记下的）。 */
export interface CodexCall {
  pid: number;
  ppid: number;
  argv: string[];
  cwd: string;
  home: string | null;
  tmpdir: string | null;
  /** /proc/self/fd 下的链接（fd 号 → 目标，比如 pipe:[123]）。 */
  fds: Record<string, string>;
  /** 环境变量的名字（值不记）和 CODEX_HOME。 */
  envKeys: string[];
  codexHome: string | null;
  /** 记下的时间（毫秒）。 */
  at: number;
  /** app-server 收到的方法名（不记参数），包括让退路 (a) 退出的开线程请求。 */
  rpcMethods: string[];
}

/**
 * 第 7 步的假 codex。kind：
 * - "dispatch"：第 14 节第 18 题的退路 (a)，只跑到"派 Agent"：`--version` 回 `codex-cli 0.169.0`，`login status` 回已登录（退出码 0）；
 *   `app-server` 只回 initialize、model/list、account/read；开线程等别的请求记下来就以 3 退出，Agent 因此 failed。
 *   模型列表必须能读到：检测失败现在会把条目标成 error，只有版本和登录成功还不能派活。
 *   `login status` 必须回已登录：检测结果是 needs_auth 的条目不能派活（core 的 unusableReason，m4-spec 8.1），只有 unknown 不挡；
 *   0 核对 F7 的假 codex 只回 --version，能派出去是因为派活时检测还没做完（碰巧）。
 * - "full"：(b)，stdio 上的 JSON-RPC，照 adapter-codex 的 fixtures 回放、改工作区文件、调 submit_report。还没写（等第 18 题）。
 */
export interface CodexStub {
  readonly kind: "dispatch" | "full";
  /** settings.codex.binary 填它。 */
  readonly binary: string;
  /** 到现在为止的调用，按时间。 */
  calls(): CodexCall[];
  /** 等到有一次满足 pred 的调用。 */
  waitCall(pred: (c: CodexCall) => boolean, timeoutMs: number): Promise<CodexCall>;
}

/** 退路 (a) 的假 codex：每次调用及其 RPC 方法在 <dir>/calls/ 里写一个 JSON（先写临时文件再改名）。 */
export function recordingCodex(dir: string): CodexStub {
  const callsDir = join(dir, "calls");
  mkdirSync(callsDir, { recursive: true });
  const binary = join(dir, "codex");
  const script = [
    `#!${process.execPath}`,
    `const fs = require("node:fs");`,
    `const path = require("node:path");`,
    `const dir = ${JSON.stringify(callsDir)};`,
    `const fds = {};`,
    `try { for (const n of fs.readdirSync("/proc/self/fd")) { try { fds[n] = fs.readlinkSync("/proc/self/fd/" + n); } catch {} } } catch {}`,
    `const rec = { pid: process.pid, ppid: process.ppid, argv: process.argv.slice(2), cwd: process.cwd(), home: process.env.HOME ?? null, tmpdir: process.env.TMPDIR ?? null, fds, envKeys: Object.keys(process.env).sort(), codexHome: process.env.CODEX_HOME ?? null, at: Date.now(), rpcMethods: [] };`,
    `const tmp = path.join(dir, "." + process.pid + ".tmp");`,
    `function record() { fs.writeFileSync(tmp, JSON.stringify(rec)); fs.renameSync(tmp, path.join(dir, "call-" + process.pid + ".json")); }`,
    `record();`,
    `if (process.argv[2] === "--version") { process.stdout.write("codex-cli 0.169.0\\n"); process.exit(0); }`,
    `if (process.argv[2] === "login" && process.argv[3] === "status") { process.stderr.write("Logged in using an API key\\n"); process.exit(0); }`,
    `if (process.argv[2] !== "app-server") process.exit(3);`,
    `const lines = require("node:readline").createInterface({ input: process.stdin });`,
    `lines.on("line", (line) => {`,
    `  if (!line.trim()) return;`,
    `  let req; try { req = JSON.parse(line); } catch { process.exit(3); }`,
    `  if (!req || typeof req.method !== "string") process.exit(3);`,
    `  rec.rpcMethods.push(req.method); record();`,
    `  if (req.id === undefined && req.method === "initialized") return;`,
    `  const reply = (result) => process.stdout.write(JSON.stringify({ id: req.id, result }) + "\\n");`,
    `  if (req.id !== undefined && req.method === "initialize") return reply({ userAgent: "codex/0.169.0", codexHome: process.env.CODEX_HOME ?? path.join(process.env.HOME ?? process.cwd(), ".codex"), platformFamily: "unix", platformOs: "linux" });`,
    `  if (req.id !== undefined && req.method === "model/list") return reply({ data: [{ id: "gpt-fake", hidden: false }], nextCursor: null });`,
    `  if (req.id !== undefined && req.method === "account/read") return reply({ account: { type: "apiKey" }, requiresOpenaiAuth: true });`,
    `  process.stderr.write("package-smoke dispatch stub rejects " + req.method + "\\n");`,
    `  process.exit(3);`,
    `});`,
    `lines.on("close", () => process.exit(0));`,
    ``,
  ].join("\n");
  writeFileSync(binary, script, { mode: 0o755 });
  chmodSync(binary, 0o755);
  const read = (names: string[]): CodexCall[] =>
    names
      .filter((n) => n.startsWith("call-") && n.endsWith(".json"))
      .map((n) => JSON.parse(readFileSync(join(callsDir, n), "utf8")) as CodexCall)
      .sort((a, b) => a.at - b.at);
  return {
    kind: "dispatch",
    binary,
    calls: () => read(readdirSync(callsDir)),
    waitCall: (pred, timeoutMs) => waitForFile(callsDir, (names) => read(names).find(pred) ?? null, timeoutMs, "假 codex 的调用"),
  };
}

// ---------- 假 Claude Agent SDK（第 5 步） ----------

/** 假 SDK 的 query() 记下的。 */
export interface SdkQueryRecord {
  pid: number;
  ppid: number;
  argv: string[];
  cwd: string;
  home: string | null;
  tmpdir: string | null;
  /** options.env 里的键（值不记：可能有探测用的假密钥）。 */
  envKeys: string[];
  pathToClaudeCodeExecutable: string | null;
  /** runner 进程 /proc/self/fd 下的链接。 */
  fds: Record<string, string>;
}

export interface FakeClaudeSdk {
  /** sdk.mjs 的位置（服务按数据目录找到的就该是它）。 */
  entry: string;
  /** SDK 自带的 claude（假的，只回 --version）。 */
  claude: string;
  /** query() 的记录写在这里（sdk-<pid>.json）。 */
  recordDir: string;
  records(): SdkQueryRecord[];
}

/**
 * 在 `<数据目录>/claude-sdk/<版本>/` 放一份假 SDK：package.json 的 name、version 照真的（runner 按它读 SDK 版本），
 * sdk.mjs 只导出 query()（initializationResult、supportedModels、accountInfo、close、消息流），不起 claude、不联网；
 * `@anthropic-ai/claude-agent-sdk-linux-x64/claude` 是一个只回 `<cli 版本> (Claude Code)` 的脚本（runner 照 SDK 的顺序找它）。
 */
export function fakeClaudeSdk(o: { dataDir: string; recordDir: string; sdkVersion: string; cliVersion: string }): FakeClaudeSdk {
  const nm = join(o.dataDir, "claude-sdk", o.sdkVersion, "node_modules", "@anthropic-ai");
  const sdkDir = join(nm, "claude-agent-sdk");
  const cliDir = join(nm, `claude-agent-sdk-linux-${process.arch}`);
  for (const d of [sdkDir, cliDir, o.recordDir]) mkdirSync(d, { recursive: true });
  writeFileSync(join(o.dataDir, "claude-sdk", o.sdkVersion, "package.json"), `${JSON.stringify({ name: "opendots-claude-sdk", private: true })}\n`);
  writeFileSync(join(sdkDir, "package.json"), `${JSON.stringify({ name: "@anthropic-ai/claude-agent-sdk", version: o.sdkVersion, type: "module", main: "sdk.mjs" })}\n`);
  const entry = join(sdkDir, "sdk.mjs");
  writeFileSync(
    entry,
    [
      `// 包冒烟的假 Claude Agent SDK：只够 runner 的 probe 用。不起 claude、不联网。`,
      `import { readdirSync, readlinkSync, renameSync, writeFileSync } from "node:fs";`,
      `import { join } from "node:path";`,
      `const RECORD_DIR = ${JSON.stringify(o.recordDir)};`,
      `const MODELS = [{ value: "claude-fake-1", displayName: "Fake 1", supportedEffortLevels: ["low", "high"] }];`,
      `export function query({ options }) {`,
      `  const fds = {};`,
      `  try { for (const n of readdirSync("/proc/self/fd")) { try { fds[n] = readlinkSync("/proc/self/fd/" + n); } catch {} } } catch {}`,
      `  const rec = { pid: process.pid, ppid: process.ppid, argv: process.argv, cwd: process.cwd(), home: process.env.HOME ?? null, tmpdir: process.env.TMPDIR ?? null,`,
      `    envKeys: Object.keys(options?.env ?? {}).sort(), pathToClaudeCodeExecutable: options?.pathToClaudeCodeExecutable ?? null, fds };`,
      `  const tmp = join(RECORD_DIR, "." + process.pid + ".tmp");`,
      `  writeFileSync(tmp, JSON.stringify(rec));`,
      `  renameSync(tmp, join(RECORD_DIR, "sdk-" + process.pid + ".json"));`,
      `  let closed = false;`,
      `  let wake = null;`,
      `  const key = options?.env?.ANTHROPIC_API_KEY ? "ANTHROPIC_API_KEY" : "none";`,
      `  return {`,
      `    async initializationResult() { return { models: MODELS, account: { apiKeySource: key } }; },`,
      `    async supportedModels() { return MODELS; },`,
      `    async accountInfo() { return { apiKeySource: key }; },`,
      `    close() { closed = true; if (wake) wake(); },`,
      `    async *[Symbol.asyncIterator]() { while (!closed) await new Promise((r) => { wake = r; }); },`,
      `  };`,
      `}`,
      ``,
    ].join("\n"),
  );
  writeFileSync(join(cliDir, "package.json"), `${JSON.stringify({ name: `@anthropic-ai/claude-agent-sdk-linux-${process.arch}`, version: o.sdkVersion })}\n`);
  const claude = join(cliDir, "claude");
  writeFileSync(claude, `#!${process.execPath}\nif (process.argv[2] === "--version") { process.stdout.write(${JSON.stringify(`${o.cliVersion} (Claude Code)\n`)}); process.exit(0); }\nprocess.exit(3);\n`, { mode: 0o755 });
  chmodSync(claude, 0o755);
  return {
    entry,
    claude,
    recordDir: o.recordDir,
    records: () =>
      readdirSync(o.recordDir)
        .filter((n) => n.startsWith("sdk-") && n.endsWith(".json"))
        .map((n) => JSON.parse(readFileSync(join(o.recordDir, n), "utf8")) as SdkQueryRecord),
  };
}

// ---------- 假代理（第 4 步） ----------

/**
 * HTTP CONNECT 代理：CONNECT 一律转到 forwardPort（127.0.0.1 上的假网页），记下目标；不是 CONNECT 的请求回 502 并记下。
 * 服务的抓取走代理时 CONNECT 写检查过的 IP 字面量（info/net/http.ts），所以这里看得到服务认的是哪个地址。
 */
export class ConnectProxy {
  readonly connects: string[] = [];
  readonly plain: string[] = [];
  private readonly server: Server;
  private readonly sockets = new Set<Socket>();
  private portValue = 0;

  private constructor(forwardPort: number) {
    this.server = createServer((req, res) => {
      this.plain.push(`${req.method} ${req.url}`);
      res.writeHead(502, { "content-type": "text/plain; charset=utf-8" });
      res.end("假代理只接 CONNECT");
    });
    this.server.on("connection", (s: Socket) => {
      this.sockets.add(s);
      s.on("close", () => this.sockets.delete(s));
    });
    this.server.on("connect", (req, client: Socket, head: Buffer) => {
      this.connects.push(req.url ?? "");
      client.on("error", () => {});
      const up = connect({ host: "127.0.0.1", port: forwardPort }, () => {
        client.write("HTTP/1.1 200 Connection Established\r\n\r\n");
        if (head.length > 0) up.write(head);
        up.pipe(client);
        client.pipe(up);
      });
      this.sockets.add(up);
      up.on("close", () => this.sockets.delete(up));
      up.on("error", () => client.destroy());
    });
  }

  static async start(forwardPort: number): Promise<ConnectProxy> {
    const p = new ConnectProxy(forwardPort);
    await new Promise<void>((resolve) => p.server.listen(0, "127.0.0.1", () => resolve()));
    p.portValue = (p.server.address() as AddressInfo).port;
    return p;
  }

  get url(): string {
    return `http://127.0.0.1:${this.portValue}`;
  }

  async close(): Promise<void> {
    for (const s of this.sockets) s.destroy();
    await new Promise<void>((resolve) => this.server.close(() => resolve()));
  }
}

/**
 * 这台机器有没有能把包发到 addr（IPv6，32 位十六进制）的路由：读 /proc/net/ipv6_route，去掉 RTF_REJECT（0x0200）的，
 * 看前缀盖不盖得住。第 4 步抓的是 3ffe::1（6bone，早已收回、不再路由），代理万一没生效，包也出不去；有路由就不跑这一步。
 */
export function ipv6Routed(addrHex: string, table = "/proc/net/ipv6_route"): string[] {
  let text: string;
  try {
    text = readFileSync(table, "utf8");
  } catch {
    return [];
  }
  const want = BigInt(`0x${addrHex}`);
  const out: string[] = [];
  for (const line of text.split("\n")) {
    const f = line.trim().split(/\s+/);
    if (f.length < 10) continue;
    const [dest, plenHex, , , , , , , flagsHex, dev] = f as [string, string, string, string, string, string, string, string, string, string];
    if ((parseInt(flagsHex, 16) & 0x0200) !== 0) continue;
    const plen = parseInt(plenHex, 16);
    const mask = plen === 0 ? 0n : ((1n << BigInt(plen)) - 1n) << BigInt(128 - plen);
    if ((BigInt(`0x${dest}`) & mask) === (want & mask)) out.push(`${dest}/${plen} dev ${dev}`);
  }
  return out;
}

// ---------- 假 dsh（第 8 步） ----------

/**
 * 照场景 162 的假 dsh：起来先在 pidDir 里留一个 dsh-<pid> 的空文件，然后一直不退（`dsh --version` 也不回）。
 * 父进程没了以后再等 120 秒才自己退：服务被 kill -9 以后它成了孤儿，要等重启后的对账结束它；120 秒以后自己退只是给冒烟脚本
 * 被杀的情况兜底。冒烟脚本漏下的按记下的 pid 结束（只结束这里起的）。
 */
export function hangingDsh(pidDir: string): string {
  const watchParent = `const parent = process.ppid; let gone = 0; setInterval(() => { if (process.ppid !== parent || process.ppid === 1) { if (++gone >= 240) process.exit(0); } }, 500);`;
  return `#!${process.execPath}\nrequire("node:fs").writeFileSync(${JSON.stringify(pidDir)} + "/dsh-" + process.pid, "");\n${watchParent}\n`;
}

/** 等 pidDir 里出现 dsh-<pid>，返回 pid。 */
export function waitDshPid(pidDir: string, timeoutMs = 30_000): Promise<number> {
  return waitForFile(
    pidDir,
    (names) => {
      const f = names.find((n) => n.startsWith("dsh-"));
      return f ? Number(f.slice(4)) : null;
    },
    timeoutMs,
    "假 dsh 起来",
  );
}
