// SPDX-License-Identifier: GPL-3.0-or-later
// V41（account/read 的返回结构：没登录、API 密钥登录、ChatGPT 登录、登录文件坏了）、
// V52（断网的配置键；在命名空间里用 strace 看 app-server 往哪里连）。
// 只用临时 CODEX_HOME，密钥和令牌都是假的；不读用户的 ~/.codex。
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { FakeMcpServer } from "../../../src/fake-mcp.ts";
import { AppServer, CODEX_BIN, codexEnv, makeCodexHome, OFFLINE_TOML, providerToml, type CodexHome } from "./app-server.ts";
import { DOT_MCP_NAME } from "./dot-params.ts";
import { checksRoot, DOT_CREDENTIAL, directedScript, openEnv } from "./env.ts";
import { FakeResponses } from "./fake-responses.ts";
import { dotParams } from "./v03-v10-turns.ts";
import { sleep } from "./util.ts";

const FAKE_API_KEY = "sk-m5chk-FAKE-not-a-real-key-0000";

function runCodex(h: CodexHome, args: string[]): { status: number | null; stdout: string; stderr: string } {
  const r = spawnSync(CODEX_BIN, args, { env: codexEnv(h), cwd: h.home, encoding: "utf8", timeout: 30_000 });
  return { status: r.status, stdout: r.stdout.slice(0, 3000), stderr: r.stderr.replace(/WARNING: proceeding, even though we could not create PATH aliases[^\n]*\n?/g, "").slice(-1500) };
}

function b64url(v: unknown): string {
  return Buffer.from(JSON.stringify(v)).toString("base64url");
}

/** 一个不签名的假 JWT（只为让 Codex 解析出邮箱和套餐）。 */
function fakeJwt(payload: Record<string, unknown>): string {
  return `${b64url({ alg: "none", typ: "JWT" })}.${b64url(payload)}.m5chk`;
}

/** auth.json 的结构，密钥和令牌换成占位。 */
function redact(v: unknown): unknown {
  if (typeof v === "string") return v.length > 12 ? `<string ${v.length}>` : v;
  if (Array.isArray(v)) return v.map(redact);
  if (v && typeof v === "object") return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, redact(x)]));
  return v;
}

function readAuth(h: CodexHome): unknown {
  const p = join(h.codexHome, "auth.json");
  if (!existsSync(p)) return null;
  try {
    return JSON.parse(readFileSync(p, "utf8")) as unknown;
  } catch {
    return "(not JSON)";
  }
}

/** 手写的 ChatGPT 登录文件：auth_mode、OPENAI_API_KEY 照 API 密钥登录写出的结构，tokens 里是不签名的假 JWT。 */
function chatgptAuthFile(): Record<string, unknown> {
  const now = Math.floor(Date.now() / 1000);
  const claims = { chatgpt_plan_type: "plus", chatgpt_account_id: "acct_m5chk", chatgpt_user_id: "user_m5chk", user_id: "user_m5chk" };
  const profile = { email: "m5chk@example.invalid", email_verified: true };
  const idToken = fakeJwt({ email: "m5chk@example.invalid", email_verified: true, "https://api.openai.com/auth": claims, "https://api.openai.com/profile": profile, iat: now, exp: now + 3600 });
  const accessToken = fakeJwt({ "https://api.openai.com/auth": claims, "https://api.openai.com/profile": profile, iat: now, exp: now + 3600 });
  return { auth_mode: "chatgpt", OPENAI_API_KEY: null, tokens: { id_token: idToken, access_token: accessToken, refresh_token: "rt_m5chk_fake", account_id: "acct_m5chk" }, last_refresh: new Date().toISOString() };
}

// ---------- V41 ----------

export async function checkV41(): Promise<unknown> {
  const out: Record<string, unknown> = {};
  const env = await openEnv("v41-account");
  try {
    const h = env.h;
    out.customProviderNoAuth = await env.s.tryRequest("account/read", {});
    out.customProviderNoAuthRefresh = await env.s.tryRequest("account/read", { refreshToken: true });
    out.loginStatusBefore = runCodex(h, ["login", "status"]);
    // API 密钥登录（app-server 的 account/login/start）。
    const n0 = env.s.notes.length;
    out.apiKeyLogin = await env.s.tryRequest("account/login/start", { type: "apiKey", apiKey: FAKE_API_KEY });
    await sleep(500);
    out.apiKeyLoginNotes = env.s.notes.slice(n0).filter((n) => n.method.startsWith("account/")).map((n) => ({ method: n.method, params: redact(n.params) }));
    out.afterApiKeyLogin = await env.s.tryRequest("account/read", {});
    const authApi = readAuth(h);
    out.authJsonAfterApiKey = redact(authApi);
    out.authJsonHasKeyInClear = JSON.stringify(authApi).includes(FAKE_API_KEY);
    out.loginStatusApiKey = runCodex(h, ["login", "status"]);
    out.requestsToFakeAfterLogin = env.fake.requests.map((r) => `${r.method} ${r.path}`);
    out.logout = await env.s.tryRequest("account/logout", {});
    out.afterLogout = await env.s.tryRequest("account/read", {});
    out.authJsonAfterLogout = redact(readAuth(h));
    await env.s.stop();
    // 手写 ChatGPT 登录文件（照 API 密钥登录写出的结构）。
    const chatgptAuth = chatgptAuthFile();
    writeFileSync(join(h.codexHome, "auth.json"), JSON.stringify(chatgptAuth, null, 2), { mode: 0o600 });
    const s2 = await env.restart();
    out.handWrittenChatgpt = { authJsonShape: redact(chatgptAuth), read: await s2.tryRequest("account/read", {}), readRefresh: await s2.tryRequest("account/read", { refreshToken: true }, 30_000) };
    out.loginStatusChatgpt = runCodex(h, ["login", "status"]);
    await s2.stop();
    // 登录文件坏了。
    writeFileSync(join(h.codexHome, "auth.json"), "{ not json", { mode: 0o600 });
    const s3 = await env.restart();
    out.corruptAuthJson = { read: await s3.tryRequest("account/read", {}), status: runCodex(h, ["login", "status"]) };
    await s3.stop();
  } finally {
    await env.close();
  }
  // 内置的 OpenAI 提供方、没有登录。
  const h2 = makeCodexHome(join(checksRoot(), "v41-openai-provider"), { baseUrl: "http://127.0.0.1:9/v1" });
  writeFileSync(join(h2.codexHome, "config.toml"), `model = "gpt-5.5"\n${OFFLINE_TOML}\n`, { mode: 0o600 });
  const s4 = await AppServer.start(h2);
  try {
    out.openaiProviderNoAuth = await s4.tryRequest("account/read", {});
    // CLI 的 `codex login --with-api-key`（从标准输入读）。
    const r = spawnSync(CODEX_BIN, ["login", "--with-api-key"], { env: codexEnv(h2), cwd: h2.home, encoding: "utf8", input: FAKE_API_KEY, timeout: 30_000 });
    out.cliLoginWithApiKey = { status: r.status, stdout: r.stdout.slice(0, 500), stderr: r.stderr.replace(/WARNING: proceeding[^\n]*\n?/g, "").slice(-500), authJson: redact(readAuth(h2)) };
    out.openaiProviderAfterCliLogin = await s4.tryRequest("account/read", {});
  } finally {
    await s4.stop();
  }
  const s5 = await AppServer.start(h2);
  try {
    out.openaiProviderAfterCliLoginRestart = await s5.tryRequest("account/read", {});
    await s5.tryRequest("account/logout", {});
    out.openaiProviderAfterLogout = await s5.tryRequest("account/read", {});
    // 同一进程里用 account/login/start 登录，马上读。
    out.openaiProviderInProcessLogin = await s5.tryRequest("account/login/start", { type: "apiKey", apiKey: FAKE_API_KEY });
    out.openaiProviderAfterInProcessLogin = await s5.tryRequest("account/read", {});
  } finally {
    await s5.stop();
  }
  // 内置提供方 + 手写的 ChatGPT 登录文件。
  writeFileSync(join(h2.codexHome, "auth.json"), JSON.stringify(chatgptAuthFile(), null, 2), { mode: 0o600 });
  const s6 = await AppServer.start(h2);
  try {
    const t0 = Date.now();
    const read = await s6.tryRequest("account/read", {}, 60_000);
    const msRead = Date.now() - t0;
    const t1 = Date.now();
    const readRefresh = await s6.tryRequest("account/read", { refreshToken: true }, 60_000);
    out.openaiProviderChatgpt = { read, msRead, readRefresh, msReadRefresh: Date.now() - t1, loginStatus: runCodex(h2, ["login", "status"]) };
  } finally {
    await s6.stop();
  }
  // 内置提供方 + 坏的登录文件。
  writeFileSync(join(h2.codexHome, "auth.json"), "{ not json", { mode: 0o600 });
  const s7 = await AppServer.start(h2);
  try {
    out.openaiProviderCorrupt = await s7.tryRequest("account/read", {});
  } finally {
    await s7.stop();
  }
  return out;
}

// ---------- V52 ----------

interface Dest {
  syscall: string;
  family: string;
  addr: string;
  result: string;
  count: number;
}

/** strace 转义过的 DNS 查询报文里的域名（"\\3api\\6github\\3com\\0" → api.github.com）。 */
function dnsName(payload: string): string {
  const body = payload.replace(/^.{0,40}?\\0\\1\\0\\0\\0\\0\\0\\[01]/, "");
  const tokens = body.split(/\\[0-7]{1,3}|\\[a-z]|[^A-Za-z0-9-]/).filter((t) => /^[A-Za-z0-9-]{2,}$/.test(t));
  return tokens.join(".");
}

function parseStrace(file: string, ignorePorts: number[]): { dests: Dest[]; dnsQueries: string[]; programs: string[]; lines: number } {
  const text = existsSync(file) ? readFileSync(file, "utf8") : "";
  const map = new Map<string, Dest>();
  const dns = new Set<string>();
  const programs = new Set<string>();
  // strace -f 下多个线程交错时，一个调用会拆成 "<unfinished ...>" 和 "<... execve resumed>" 两行。
  const pendingExec = new Map<string, string>();
  let lines = 0;
  for (const line of text.split("\n")) {
    const pid = /^(\d+) /.exec(line)?.[1] ?? "";
    const ex = /execve\("([^"]+)", \[([^\]]*)\]/.exec(line);
    if (ex) {
      const argv = ex[2]!.replace(/"/g, "").split(", ");
      const prog = /\/(git|curl|wget)$/.test(ex[1]!) || argv[0] === "git" ? argv.join(" ").slice(0, 160) : ex[1]!.replace(/.*\//, "");
      if (/\)\s+=\s+0\s*$/.test(line)) programs.add(prog);
      else if (line.includes("<unfinished ...>")) pendingExec.set(pid, prog);
      continue;
    }
    const resumed = /<\.\.\. execve resumed>.*\)\s+=\s+(-?\d+)/.exec(line);
    if (resumed) {
      const prog = pendingExec.get(pid);
      if (prog && resumed[1] === "0") programs.add(prog);
      pendingExec.delete(pid);
      continue;
    }
    // DNS 查询（glibc 常在已连接的 UDP 套接字上用 sendto/sendmmsg，不带地址，也可能拆成 resumed 行）：从报文里取出域名。
    if (/send(to|msg|mmsg)/.test(line)) {
      for (const q of line.matchAll(/"((?:[^"\\]|\\.)*)"/g)) {
        if (!/\\[0-7]{1,3}[A-Za-z0-9-]+\\[0-7]{1,3}[A-Za-z]{2,}\\0/.test(q[1]!)) continue;
        const name = dnsName(q[1]!);
        if (name) dns.add(name);
      }
    }
    const m = /(connect|sendto|sendmsg|sendmmsg)\((\d+), (.*)/.exec(line);
    if (!m) continue;
    lines++;
    const rest = m[3]!;
    const fam = /sa_family=(AF_\w+)/.exec(rest)?.[1] ?? "connected-socket";
    let addr = "";
    if (fam === "AF_INET") addr = `${/inet_addr\("([^"]+)"\)/.exec(rest)?.[1] ?? "?"}:${/sin_port=htons\((\d+)\)/.exec(rest)?.[1] ?? "?"}`;
    else if (fam === "AF_INET6") addr = `[${/inet_pton\(AF_INET6, "([^"]+)"/.exec(rest)?.[1] ?? "?"}]:${/sin6_port=htons\((\d+)\)/.exec(rest)?.[1] ?? "?"}`;
    else if (fam === "AF_UNIX") addr = /sun_path=("[^"]*"|@"[^"]*")/.exec(rest)?.[1] ?? "?";
    else if (fam === "AF_NETLINK") addr = "netlink";
    else continue; // 已连接的套接字上的 sendto/sendmsg（目的地看它的 connect）
    const port = Number(/:(\d+)$/.exec(addr)?.[1] ?? -1);
    if (addr.startsWith("127.0.0.1:") && ignorePorts.includes(port)) addr = `127.0.0.1:<fake ${port}>`;
    const result = /= (-?\d+)(?: (\w+))?/.exec(rest.slice(rest.lastIndexOf(")")))?.slice(1).filter(Boolean).join(" ") ?? "?";
    const key = `${m[1]} ${fam} ${addr} ${result}`;
    const d = map.get(key) ?? { syscall: m[1]!, family: fam, addr, result, count: 0 };
    d.count++;
    map.set(key, d);
  }
  return { dests: [...map.values()].sort((a, b) => b.count - a.count), dnsQueries: [...dns].sort(), programs: [...programs].sort(), lines };
}

export async function checkV52(): Promise<unknown> {
  const out: Record<string, unknown> = {};
  // 命名空间本身。
  out.netns = {
    devices: readFileSync("/proc/self/net/dev", "utf8").split("\n").slice(2).map((l) => l.split(":")[0]!.trim()).filter(Boolean),
    resolvConf: existsSync("/etc/resolv.conf") ? readFileSync("/etc/resolv.conf", "utf8").split("\n").filter((l) => l.startsWith("nameserver")) : [],
    tcpTo1111: spawnSync("bash", ["-c", "exec 3<>/dev/tcp/1.1.1.1/443"], { encoding: "utf8", timeout: 5000 }).stderr.trim(),
  };
  // 断网键在 --strict-config 下认不认。
  const hs = makeCodexHome(join(checksRoot(), "v52-strict"), { baseUrl: "http://127.0.0.1:9/v1" });
  out.strictConfigOfflineKeys = runCodex(hs, ["app-server", "--strict-config", "--print-startup-config"]);
  const tomlPath = join(hs.codexHome, "config.toml");
  const good = readFileSync(tomlPath, "utf8");
  const strictRows: Record<string, unknown> = {};
  for (const [label, add] of [
    ["analytics.bogus", "\n[analytics]\nbogus = 1\n"],
    ["otel.bogus", "\n[otel]\nbogus = 1\n"],
    ["feedback.bogus", "\n[feedback]\nbogus = 1\n"],
    ["top-level bogus", "bogus_m5chk = 1\n"],
  ] as [string, string][]) {
    // 把 bogus 并进已有的表里（不能重复写表头）。
    const table = /^\n\[(\w+)\]/.exec(add)?.[1];
    const toml = table ? good.replace(`[${table}]\n`, `[${table}]\nbogus = 1\n`) : `${add}${good}`;
    writeFileSync(tomlPath, toml);
    const r = runCodex(hs, ["app-server", "--strict-config", "--print-startup-config"]);
    strictRows[label] = { status: r.status, err: r.stderr.slice(-300) };
  }
  writeFileSync(tomlPath, good);
  out.strictConfigBogus = strictRows;
  // strace：有断网键和没有断网键各跑一次同样的流程。
  const strace = spawnSync("strace", ["-V"], { encoding: "utf8" });
  if (strace.status !== 0) {
    out.strace = "strace 不可用";
    return out;
  }
  const runs: Record<string, unknown> = {};
  // 断网键用命令行传（Dot 跑在你的 CODEX_HOME 上，不改你的 config.toml）。
  const offlineArgs = [
    "-c", "check_for_update_on_startup=false",
    "-c", "analytics.enabled=false",
    "-c", "feedback.enabled=false",
    "-c", 'otel.exporter="none"',
    "-c", 'otel.trace_exporter="none"',
    "-c", 'otel.metrics_exporter="none"',
    "-c", "otel.log_user_prompt=false",
  ];
  const variants: [string, "offline" | "bare" | "offline+plugins", string[]][] = [
    ["offline keys in config.toml", "offline", []],
    ["no offline keys", "bare", []],
    ["offline keys + [features] plugins=false in config.toml", "offline+plugins", []],
    ["no offline keys in config.toml; all on the command line + --disable plugins", "bare", [...offlineArgs, "--disable", "plugins"]],
    ["no offline keys at all; only --disable plugins", "bare", ["--disable", "plugins"]],
  ];
  for (const [variant, toml, args] of variants) {
    const fake = await FakeResponses.start(directedScript());
    const mcp = await FakeMcpServer.start({ token: DOT_CREDENTIAL, tools: [{ name: "echo", description: "Echo back msg.", reply: (a) => `echo:${String(a.msg ?? "")}` }] });
    const root = join(checksRoot(), `v52-strace-${Object.keys(runs).length}`);
    const h = makeCodexHome(root, { baseUrl: fake.baseUrl });
    if (toml === "bare") writeFileSync(join(h.codexHome, "config.toml"), `model = "gpt-6-luna"\nmodel_provider = "opendots_fake"\n${providerToml(fake.baseUrl)}`);
    if (toml === "offline+plugins") writeFileSync(join(h.codexHome, "config.toml"), `${readFileSync(join(h.codexHome, "config.toml"), "utf8")}\n[features]\nplugins = false\n`);
    const traceFile = join(root, "strace.txt");
    const s = await AppServer.start(h, { args, wrap: ["strace", "-f", "-qq", "-e", "trace=execve,connect,sendto,sendmsg,sendmmsg", "-s", "160", "-o", traceFile] });
    const env = { fake, mcp, h, s, root } as unknown as Parameters<typeof dotParams>[0];
    let cfg: unknown = null;
    try {
      const c = await s.tryRequest("config/read", {});
      if (c.ok) {
        const conf = c.result.config as Record<string, unknown>;
        cfg = { analytics: conf.analytics ?? null, check_for_update_on_startup: conf.check_for_update_on_startup ?? null, otel: conf.otel ?? null, plugins: (conf.features as Record<string, unknown> | undefined)?.plugins ?? null };
      }
      const st = await s.request<{ thread: { id: string } }>("thread/start", dotParams(env, { model: "gpt-5.5" }));
      await s.runTurn(st.thread.id, `[[CALL mcp__${DOT_MCP_NAME}/echo {"msg":"v52"}]]`);
      await s.tryRequest("account/read", {});
      await s.tryRequest("model/list", {});
      await sleep(8000);
    } finally {
      s.child.stdin.end();
      await Promise.race([s.exited, sleep(10_000)]);
      await s.stop();
      await mcp.stop().catch(() => {});
      await fake.stop().catch(() => {});
    }
    const parsed = parseStrace(traceFile, [fake.port, Number(new URL(mcp.url).port)]);
    runs[variant] = { args, configRead: cfg, ...parsed, requestsToFake: fake.requests.map((r) => `${r.method} ${r.path}`) };
  }
  out.strace = runs;
  return out;
}
