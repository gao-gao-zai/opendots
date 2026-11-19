// SPDX-License-Identifier: GPL-3.0-or-later
// 0 核对用的 codex app-server 驱动：临时 HOME 和 CODEX_HOME（只许在 /tmp/m5chk-* 下），config.toml 里自定义的模型提供方指到
// 假 Responses 服务，关掉统计上报、OTEL 导出、检查更新（m5-spec 12.3）。只用 app-server（stdio JSON-RPC），不用 codex exec。
// 环境变量从零拼：不带父进程的 OPENAI_*、代理设置、真的 HOME。调用方必须已经在没有外网的网络命名空间里（assertOffline）。
import { spawn, spawnSync, type ChildProcessWithoutNullStreams } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export const CODEX_BIN = process.env.OPENDOTS_M5CHK_CODEX ?? "codex";
export const TESTED_CODEX_VERSION = "0.169.0";
/** 假 Responses 服务的"API 密钥"（假的，只在临时目录和子进程环境里）。 */
export const FAKE_PROVIDER_KEY = "fake-provider-key-m5chk";
export const FAKE_PROVIDER = "opendots_fake";

/**
 * 断网用的配置（V52，0.169.0 的 `--strict-config` 认这些键）：
 * - `analytics.enabled = false`：app-server 默认就不开统计，写明；
 * - `feedback.enabled = false`：不上传反馈；
 * - `otel.exporter`、`otel.trace_exporter`、`otel.metrics_exporter` 都是 "none"；
 * - `check_for_update_on_startup = false`：不检查更新。
 */
export const OFFLINE_TOML = `check_for_update_on_startup = false

[analytics]
enabled = false

[feedback]
enabled = false

[otel]
exporter = "none"
trace_exporter = "none"
metrics_exporter = "none"
log_user_prompt = false
`;

export function providerToml(baseUrl: string): string {
  return `[model_providers.${FAKE_PROVIDER}]
name = "OpenDots fake Responses"
base_url = "${baseUrl}"
wire_api = "responses"
env_key = "OPENDOTS_FAKE_RESPONSES_KEY"
request_max_retries = 0
stream_max_retries = 0
stream_idle_timeout_ms = 60000
supports_websockets = false
`;
}

export interface CodexHome {
  root: string;
  home: string;
  codexHome: string;
  tmp: string;
}

/** 建临时目录，写 config.toml。root 必须是 /tmp/m5chk-* 下的新目录。 */
export function makeCodexHome(root: string, opts: { baseUrl: string; model?: string; topToml?: string; extraToml?: string }): CodexHome {
  if (!root.startsWith("/tmp/m5chk-")) throw new Error(`临时目录必须在 /tmp/m5chk-* 下：${root}`);
  const home = join(root, "home");
  const codexHome = join(home, ".codex");
  const tmp = join(root, "tmp");
  for (const d of [root, home, codexHome, tmp]) mkdirSync(d, { recursive: true, mode: 0o700 });
  chmodSync(codexHome, 0o700);
  const toml = [
    `model = "${opts.model ?? "gpt-6-luna"}"`,
    `model_provider = "${FAKE_PROVIDER}"`,
    opts.topToml ?? "",
    OFFLINE_TOML,
    providerToml(opts.baseUrl),
    opts.extraToml ?? "",
  ].join("\n");
  writeFileSync(join(codexHome, "config.toml"), toml, { mode: 0o600 });
  return { root, home, codexHome, tmp };
}

/** 子进程的环境：从零拼。 */
export function codexEnv(h: CodexHome, extra: Record<string, string> = {}): Record<string, string> {
  return {
    PATH: "/usr/local/bin:/usr/bin:/bin",
    HOME: h.home,
    CODEX_HOME: h.codexHome,
    TMPDIR: h.tmp,
    LANG: "C.UTF-8",
    OPENDOTS_FAKE_RESPONSES_KEY: FAKE_PROVIDER_KEY,
    ...extra,
  };
}

/** 当前进程所在的网络命名空间里只有 lo，并且连外面的地址立刻失败。不满足就抛错（m5-spec 12.3：不能断网就停）。 */
export function assertOffline(): void {
  const dev = readFileSync("/proc/self/net/dev", "utf8")
    .split("\n")
    .slice(2)
    .map((l) => l.split(":")[0]!.trim())
    .filter(Boolean);
  if (dev.length !== 1 || dev[0] !== "lo") throw new Error(`不在只有 lo 的网络命名空间里：${dev.join(",")}`);
  const r = spawnSync("bash", ["-c", "exec 3<>/dev/tcp/1.1.1.1/443"], { timeout: 5000, encoding: "utf8" });
  if (r.status === 0) throw new Error("能连到 1.1.1.1:443，没有断网");
}

/** 本机能不能建没有网络的命名空间（unshare -rn）。 */
export function netnsAvailable(): boolean {
  if (process.platform !== "linux") return false;
  const r = spawnSync("unshare", ["-rn", "sh", "-c", "ip link set lo up"], { stdio: "ignore", timeout: 10_000 });
  return r.status === 0;
}

/** codex 版本（在命名空间里、临时 HOME 下跑 --version）；没装返回 null。 */
export function codexVersionOffline(): string | null {
  const r = spawnSync("unshare", ["-rn", "env", "-i", "PATH=/usr/local/bin:/usr/bin:/bin", "HOME=/nonexistent-m5chk", "CODEX_HOME=/nonexistent-m5chk/.codex", CODEX_BIN, "--version"], {
    encoding: "utf8",
    timeout: 20_000,
  });
  if (r.status !== 0) return null;
  const m = /codex-cli\s+(\S+)/.exec(r.stdout);
  return m ? m[1]! : null;
}

export class RpcError extends Error {
  readonly code: number;
  readonly data: unknown;
  constructor(code: number, message: string, data: unknown) {
    super(message);
    this.code = code;
    this.data = data;
  }
}

export interface Frame {
  at: number;
  dir: "in" | "out" | "err";
  msg: Record<string, unknown> | string;
}

export interface Note {
  method: string;
  params: Record<string, unknown>;
  at: number;
}

export type ServerRequestHandler = (method: string, params: Record<string, unknown>) => unknown;

export class AppServer {
  readonly child: ChildProcessWithoutNullStreams;
  readonly frames: Frame[] = [];
  readonly notes: Note[] = [];
  readonly serverRequests: { method: string; params: Record<string, unknown>; reply: unknown }[] = [];
  stderr = "";
  readonly t0 = Date.now();
  private buf = "";
  private nextId = 1;
  private readonly pending = new Map<number, { resolve: (v: unknown) => void; reject: (e: unknown) => void }>();
  private readonly waiters: { pred: (n: Note) => boolean; resolve: (n: Note) => void }[] = [];
  readonly exited: Promise<number | null>;
  onServerRequest: ServerRequestHandler = (method) => {
    // 审批类：一律拒绝。
    if (/Approval$/.test(method) || /requestApproval$/.test(method)) return { decision: "decline" };
    return null;
  };

  private constructor(child: ChildProcessWithoutNullStreams) {
    this.child = child;
    this.exited = new Promise((r) => child.on("exit", (c) => r(c)));
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (d: string) => this.onData(d));
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (d: string) => {
      this.stderr += d;
      if (this.stderr.length > 2_000_000) this.stderr = this.stderr.slice(-1_000_000);
    });
    void this.exited.then(() => {
      for (const p of this.pending.values()) p.reject(new Error(`app-server 退出了：${this.stderr.slice(-2000)}`));
      this.pending.clear();
    });
  }

  /** `wrap`：套在 codex 前面的命令（V52 用 strace）。 */
  static async start(h: CodexHome, opts: { args?: string[]; env?: Record<string, string>; cwd?: string; wrap?: string[]; experimentalApi?: boolean } = {}): Promise<AppServer> {
    assertOffline();
    const argv = [CODEX_BIN, "app-server", ...(opts.args ?? [])];
    const full = opts.wrap?.length ? [...opts.wrap, ...argv] : argv;
    const child = spawn(full[0]!, full.slice(1), {
      cwd: opts.cwd ?? h.home,
      env: codexEnv(h, opts.env),
      stdio: ["pipe", "pipe", "pipe"],
    });
    const s = new AppServer(child);
    await s.request("initialize", {
      clientInfo: { name: "opendots_m5chk", title: "OpenDots m5 checks", version: "0.0.0" },
      capabilities: { experimentalApi: opts.experimentalApi ?? false, requestAttestation: false },
    });
    s.notify("initialized");
    return s;
  }

  ms(): number {
    return Date.now() - this.t0;
  }

  private onData(d: string): void {
    this.buf += d;
    let nl: number;
    while ((nl = this.buf.indexOf("\n")) >= 0) {
      const line = this.buf.slice(0, nl);
      this.buf = this.buf.slice(nl + 1);
      if (!line.trim()) continue;
      let msg: Record<string, unknown>;
      try {
        msg = JSON.parse(line) as Record<string, unknown>;
      } catch {
        this.frames.push({ at: this.ms(), dir: "err", msg: line });
        continue;
      }
      this.frames.push({ at: this.ms(), dir: "in", msg });
      const id = msg.id as number | string | undefined;
      const method = msg.method as string | undefined;
      if (method !== undefined && id !== undefined) {
        const params = (msg.params ?? {}) as Record<string, unknown>;
        const reply = this.onServerRequest(method, params);
        this.serverRequests.push({ method, params, reply });
        const out = reply === null ? { id, error: { code: -32601, message: "not supported by m5 checks" } } : { id, result: reply };
        this.write(out);
      } else if (method !== undefined) {
        const n: Note = { method, params: (msg.params ?? {}) as Record<string, unknown>, at: this.ms() };
        this.notes.push(n);
        for (const w of [...this.waiters]) {
          if (w.pred(n)) {
            this.waiters.splice(this.waiters.indexOf(w), 1);
            w.resolve(n);
          }
        }
      } else if (typeof id === "number") {
        const p = this.pending.get(id);
        this.pending.delete(id);
        const err = msg.error as { code: number; message: string; data?: unknown } | undefined;
        if (err) p?.reject(new RpcError(err.code, err.message, err.data));
        else p?.resolve(msg.result);
      }
    }
  }

  private write(msg: Record<string, unknown>): void {
    this.frames.push({ at: this.ms(), dir: "out", msg });
    this.child.stdin.write(JSON.stringify(msg) + "\n");
  }

  request<T = Record<string, unknown>>(method: string, params?: unknown, timeoutMs = 60_000): Promise<T> {
    const id = this.nextId++;
    this.write(params === undefined ? { id, method } : { id, method, params });
    return new Promise<T>((resolve, reject) => {
      const t = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`${method} 超时`));
      }, timeoutMs);
      this.pending.set(id, {
        resolve: (v) => {
          clearTimeout(t);
          resolve(v as T);
        },
        reject: (e) => {
          clearTimeout(t);
          reject(e);
        },
      });
    });
  }

  /** 调用，出错时返回错误而不是抛。 */
  async tryRequest(method: string, params?: unknown, timeoutMs = 60_000): Promise<{ ok: true; result: Record<string, unknown> } | { ok: false; error: { code: number | null; message: string; data: unknown } }> {
    try {
      return { ok: true, result: await this.request(method, params, timeoutMs) };
    } catch (e) {
      if (e instanceof RpcError) return { ok: false, error: { code: e.code, message: e.message, data: e.data } };
      return { ok: false, error: { code: null, message: e instanceof Error ? e.message : String(e), data: null } };
    }
  }

  notify(method: string, params?: unknown): void {
    this.write(params === undefined ? { method } : { method, params });
  }

  waitNote(pred: (n: Note) => boolean, timeoutMs = 60_000, fromIndex = 0): Promise<Note> {
    const hit = this.notes.slice(fromIndex).find(pred);
    if (hit) return Promise.resolve(hit);
    return new Promise((resolve, reject) => {
      const t = setTimeout(() => reject(new Error(`等通知超时（${timeoutMs} ms）`)), timeoutMs);
      this.waiters.push({
        pred,
        resolve: (n) => {
          clearTimeout(t);
          resolve(n);
        },
      });
    });
  }

  /** 开一轮，等 turn/completed；返回这一轮的通知。 */
  async runTurn(threadId: string, input: string | Record<string, unknown>[], extra: Record<string, unknown> = {}, timeoutMs = 90_000): Promise<{ turnId: string; status: string; notes: Note[]; turn: Record<string, unknown> }> {
    const from = this.notes.length;
    const items = typeof input === "string" ? [{ type: "text", text: input, text_elements: [] }] : input;
    const r = await this.request<{ turn: { id: string } }>("turn/start", { threadId, input: items, ...extra });
    const turnId = r.turn.id;
    const done = await this.waitNote((n) => n.method === "turn/completed" && (n.params.turn as { id?: string } | undefined)?.id === turnId, timeoutMs, from);
    const turn = done.params.turn as Record<string, unknown>;
    return { turnId, status: String(turn.status), turn, notes: this.notes.slice(from).filter((n) => (n.params.turnId ?? (n.params.turn as { id?: string } | undefined)?.id) === turnId || n === done) };
  }

  async stop(): Promise<void> {
    if (this.child.exitCode !== null || this.child.signalCode !== null) return;
    this.child.stdin.end();
    this.child.kill("SIGTERM");
    const t = setTimeout(() => this.child.kill("SIGKILL"), 5000);
    await this.exited;
    clearTimeout(t);
  }
}

/** 一轮里某类条目（item/completed 的 item.type）。 */
export function completedItems(notes: Note[], type?: string): Record<string, unknown>[] {
  return notes
    .filter((n) => n.method === "item/completed")
    .map((n) => n.params.item as Record<string, unknown>)
    .filter((i) => !type || i.type === type);
}

export function existsDir(p: string): boolean {
  return existsSync(p);
}
