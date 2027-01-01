// SPDX-License-Identifier: GPL-3.0-or-later
import { describe, expect, it } from "vitest";
import { LoginGeneration } from "./login-generation.ts";
import { createCodexDriver } from "./driver.ts";
import { silentAdapterLogger } from "./logger.ts";
import { compareVersions, parseVersion, probeCodex, readCodexQuota, versionMessage, type ProbeChild, type ProbeOptions, type ProbeSpawn } from "./probe.ts";

type Script = (child: FakeChild, line: Record<string, unknown>) => void;

/** 假子进程：stdin 每收到一行就交给脚本处理，输出在微任务里送出，不用真实时间。 */
class FakeChild implements ProbeChild {
  readonly command: string;
  readonly args: string[];
  readonly env: Record<string, string>;
  killed = false;
  ended = false;
  private readonly out: ((c: string) => void)[] = [];
  private readonly err: ((c: string) => void)[] = [];
  private readonly exitL: ((code: number | null, signal: NodeJS.Signals | null) => void)[] = [];
  private readonly errorL: ((e: Error) => void)[] = [];
  private buf = "";
  private exited = false;
  onLine: Script = () => {};
  onEnd: (child: FakeChild) => void = () => {};

  constructor(command: string, args: string[], env: Record<string, string>) {
    this.command = command;
    this.args = args;
    this.env = env;
  }

  stdout = { on: (_e: "data", cb: (c: Buffer | string) => void) => void this.out.push(cb) };
  stderr = { on: (_e: "data", cb: (c: Buffer | string) => void) => void this.err.push(cb) };
  stdin = {
    write: (d: string) => {
      this.buf += d;
      let nl = this.buf.indexOf("\n");
      while (nl >= 0) {
        const line = JSON.parse(this.buf.slice(0, nl)) as Record<string, unknown>;
        this.buf = this.buf.slice(nl + 1);
        this.onLine(this, line);
        nl = this.buf.indexOf("\n");
      }
    },
    end: () => {
      this.ended = true;
      this.onEnd(this);
    },
  };

  on(event: "exit", cb: (code: number | null, signal: NodeJS.Signals | null) => void): unknown;
  on(event: "error", cb: (err: Error) => void): unknown;
  on(event: "exit" | "error", cb: ((code: number | null, signal: NodeJS.Signals | null) => void) | ((err: Error) => void)): unknown {
    if (event === "exit") this.exitL.push(cb as (code: number | null, signal: NodeJS.Signals | null) => void);
    else this.errorL.push(cb as (e: Error) => void);
    return this;
  }

  kill(signal: NodeJS.Signals = "SIGTERM"): void {
    this.killed = true;
    this.exit(null, signal);
  }

  stdoutWrite(s: string): void {
    queueMicrotask(() => this.out.forEach((l) => l(s)));
  }
  stderrWrite(s: string): void {
    queueMicrotask(() => this.err.forEach((l) => l(s)));
  }
  exit(code: number | null, signal: NodeJS.Signals | null = null): void {
    queueMicrotask(() => {
      if (this.exited) return;
      this.exited = true;
      this.exitL.forEach((l) => l(code, signal));
    });
  }
  fail(e: Error): void {
    queueMicrotask(() => this.errorL.forEach((l) => l(e)));
  }
  reply(line: Record<string, unknown>, result: unknown): void {
    this.stdoutWrite(JSON.stringify({ id: line.id, result }) + "\n");
  }
}

interface Behaviour {
  version?: (c: FakeChild) => void;
  login?: (c: FakeChild) => void;
  appServer?: Script;
}

const MODELS_PAGE_1 = { data: [{ id: "gpt-6-luna", hidden: false }, { id: "internal", hidden: true }], nextCursor: "p2" };
const MODELS_PAGE_2 = { data: [{ id: "gpt-6-sol", hidden: false }], nextCursor: null };

const appServerOk: Script = (c, line) => {
  if (line.method === "initialize") c.reply(line, { userAgent: "codex/0.169.0" });
  if (line.method === "model/list") c.reply(line, (line.params as { cursor?: string }).cursor === "p2" ? MODELS_PAGE_2 : MODELS_PAGE_1);
  if (line.method === "windowsSandbox/readiness") c.reply(line, { status: "notConfigured" });
};

function fakeSpawn(b: Behaviour) {
  const children: FakeChild[] = [];
  const spawn: ProbeSpawn = (command, args, opts) => {
    const c = new FakeChild(command, args, opts.env);
    children.push(c);
    if (args[0] === "--version") c.onEnd = b.version ?? ((ch) => (ch.stdoutWrite("codex-cli 0.169.0\n"), ch.exit(0)));
    else if (args[0] === "login") c.onEnd = b.login ?? ((ch) => (ch.stderrWrite("Logged in using ChatGPT\n"), ch.exit(0)));
    else c.onLine = b.appServer ?? appServerOk;
    return c;
  };
  return { spawn, children };
}

function manualTimers() {
  const pending = new Map<number, () => void>();
  let n = 0;
  return {
    timers: {
      setTimeout: ((fn: () => void) => (pending.set(++n, fn), n)) as unknown as typeof setTimeout,
      clearTimeout: ((id: number) => void pending.delete(id)) as unknown as typeof clearTimeout,
    },
    pending,
    fireAll() {
      for (const [id, fn] of Array.from(pending)) {
        pending.delete(id);
        fn();
      }
    },
  };
}

function opts(spawn: ProbeSpawn, over: Partial<ProbeOptions> = {}): ProbeOptions {
  return {
    codexBinary: "codex",
    env: { PATH: "/usr/bin" },
    platform: "linux",
    windowsSandbox: null,
    logger: silentAdapterLogger,
    spawn,
    timeoutMs: 20_000,
    timers: manualTimers().timers,
    ...over,
  };
}

describe("版本号", () => {
  it("解析和比较", () => {
    expect(parseVersion("codex-cli 0.169.0\n")).toBe("0.169.0");
    expect(parseVersion("codex-cli 0.170.0-alpha.2")).toBe("0.170.0-alpha.2");
    expect(parseVersion("nope")).toBeNull();
    expect(compareVersions("0.168.9", "0.169.0")).toBeLessThan(0);
    expect(compareVersions("0.169.0", "0.169.0")).toBe(0);
    expect(compareVersions("1.0.0", "0.169.0")).toBeGreaterThan(0);
    expect(versionMessage("0.169.0")).toBeNull();
    expect(versionMessage("0.168.0")).toContain("低于 OpenDots 的 App Server 协议基线 0.169.0");
    expect(versionMessage("0.170.0")).toContain("高于 OpenDots 的 App Server 协议基线 0.169.0");
    expect(versionMessage("0.169.0-alpha.1")).toContain("不同于 OpenDots 的 App Server 协议基线 0.169.0");
    expect(versionMessage("0.169.0+custom")).toContain("部分功能可能不兼容");
  });
});

describe("probeCodex", () => {
  it("只返回随机登录代次，探测不换号时稳定，换回旧号、失去主体也不得沿用", async () => {
    let userId: string | null = "fixture-user-A";
    const fake = fakeSpawn({ appServer(c, line) {
      if (line.method !== "account/read") return appServerOk(c, line);
      c.reply(line, { account: { type: "chatgpt", email: "fixture@example.invalid" }, userId });
    } });
    const driver = createCodexDriver({
      machine: { kind: "local" }, processManager: { spawn: async () => { throw new Error("不启动"); }, terminate: async () => {} },
      codexBinary: "fake", codexHome: null, platform: "linux", windowsSandbox: null, baseEnv: {},
      probe: { spawn: fake.spawn, timers: manualTimers().timers }, trackLoginGeneration: true,
    });
    const first = await driver.probe();
    expect(first.loginGeneration).toMatch(/^[a-f0-9-]{36}$/);
    expect(JSON.stringify(first)).not.toMatch(/fixture|example\.invalid/);
    expect((await driver.probe()).loginGeneration).toBe(first.loginGeneration);
    userId = "fixture-user-B";
    expect((await driver.probe()).loginGeneration).not.toBe(first.loginGeneration);
    userId = "fixture-user-A";
    const back = await driver.probe();
    expect(back.loginGeneration).not.toBe(first.loginGeneration);
    userId = null;
    const missing = await driver.probe();
    expect(missing.loginGeneration).toBeUndefined();
    expect(missing.models).toEqual(first.models);
    userId = "fixture-user-A";
    expect((await driver.probe()).loginGeneration).not.toBe(back.loginGeneration);
  });

  it("Linux：版本、登录、分页的模型列表（去掉隐藏的），收尾时关掉 app-server", async () => {
    const f = fakeSpawn({});
    const r = await probeCodex(opts(f.spawn));
    expect(r).toMatchObject({ version: "0.169.0", loggedIn: true, models: ["gpt-6-luna", "gpt-6-sol"], windowsSandbox: null, message: null, versionMessage: null, capabilities: { execution: { hostReadOnly: true, hostWorkspaceWrite: false, hostFullAccess: true } } });
    expect(f.children.map((c) => c.args)).toEqual([["--version"], ["login", "status"], ["app-server"]]);
    const app = f.children[2];
    expect(app?.ended).toBe(true);
    expect(app?.killed).toBe(true);
    expect(app?.env).toEqual({ PATH: "/usr/bin" });
  });

  it("没登录、版本较新", async () => {
    const f = fakeSpawn({
      version: (c) => (c.stdoutWrite("codex-cli 0.171.2\n"), c.exit(0)),
      login: (c) => (c.stderrWrite("Not logged in\n"), c.exit(1)),
    });
    const r = await probeCodex(opts(f.spawn));
    expect(r.loggedIn).toBe(false);
    expect(r.version).toBe("0.171.2");
    const warning = "Codex 0.171.2 高于 OpenDots 的 App Server 协议基线 0.169.0，部分功能可能不兼容。请核对检测结果和审批卡上的权限";
    expect(r.message).toBe(`${warning}；Codex 没有登录，请在终端里运行 codex login`);
    // 单独的版本提示，用来发 driver_version 通知
    expect(r.versionMessage).toBe(warning);
  });

  it("找不到 codex：不再往下查", async () => {
    const f = fakeSpawn({ version: (c) => c.fail(Object.assign(new Error("spawn codex ENOENT"), { code: "ENOENT" })) });
    const r = await probeCodex(opts(f.spawn));
    expect(r).toMatchObject({ version: null, loggedIn: null, models: [], windowsSandbox: null, message: "未找到 Codex 程序", versionMessage: null, capabilities: { execution: { hostReadOnly: false, hostWorkspaceWrite: false, hostFullAccess: false } } });
    expect(f.children).toHaveLength(1);
  });

  it("Windows：带上沙箱实现，读 windowsSandbox/readiness", async () => {
    const f = fakeSpawn({});
    const r = await probeCodex(opts(f.spawn, { platform: "win32", windowsSandbox: "elevated" }));
    expect(f.children[2]?.args).toEqual(["app-server", "-c", 'windows.sandbox="elevated"']);
    expect(r.windowsSandbox).toEqual({ readiness: "notConfigured", effective: "elevated", probeOk: null, probeMessage: null });
  });

  it("app-server 不回应：超时后杀掉，其余结果照常返回", async () => {
    const t = manualTimers();
    let spawned!: () => void;
    const appStarted = new Promise<void>((r) => (spawned = r));
    const f = fakeSpawn({ appServer: () => {} });
    const spawn: ProbeSpawn = (cmd, args, o) => {
      const c = f.spawn(cmd, args, o);
      if (args[0] === "app-server") spawned();
      return c;
    };
    const p = probeCodex(opts(spawn, { timers: t.timers, timeoutMs: 5000 }));
    await appStarted;
    expect(t.pending.size).toBe(1);
    t.fireAll();
    const r = await p;
    expect(r.models).toEqual([]);
    expect(r.loggedIn).toBe(true);
    expect(r.message).toBe("读取 Codex 模型列表失败：codex app-server model/list 超时（5000 毫秒）");
    expect(f.children[2]?.killed).toBe(true);
  });

  it("命令卡住：超时后杀掉", async () => {
    const t = manualTimers();
    const f = fakeSpawn({ version: () => {} });
    const p = probeCodex(opts(f.spawn, { timers: t.timers }));
    await Promise.resolve();
    t.fireAll();
    const r = await p;
    expect(r.version).toBeNull();
    expect(f.children[0]?.killed).toBe(true);
  });

  it("驱动的 probe 给 app-server 设上 CODEX_HOME", async () => {
    const f = fakeSpawn({});
    const driver = createCodexDriver({
      machine: { kind: "local" },
      processManager: { spawn: () => Promise.reject(new Error("不该启动")), terminate: () => Promise.resolve() },
      codexBinary: "/opt/codex",
      codexHome: "/data/codex-home",
      platform: "linux",
      windowsSandbox: null,
      baseEnv: { PATH: "/usr/bin" },
      probe: { spawn: f.spawn, timers: manualTimers().timers },
    });
    const r = await driver.probe();
    expect(r.models).toEqual(["gpt-6-luna", "gpt-6-sol"]);
    expect(f.children.every((c) => c.command === "/opt/codex" && c.env.CODEX_HOME === "/data/codex-home")).toBe(true);
  });

  it("驱动的依赖可以是取值函数：每次 probe 时重新取（改了设置不用重启）", async () => {
    const f = fakeSpawn({});
    let binary = "/opt/codex-a";
    let home: string | null = null;
    let sandbox: "mxc" | "elevated" | null = null;
    const driver = createCodexDriver({
      machine: { kind: "local" },
      processManager: { spawn: () => Promise.reject(new Error("不该启动")), terminate: () => Promise.resolve() },
      codexBinary: () => binary,
      codexHome: () => home,
      platform: "win32",
      windowsSandbox: () => sandbox,
      baseEnv: { PATH: "/usr/bin" },
      probe: { spawn: f.spawn, timers: manualTimers().timers },
    });
    await driver.probe();
    expect(f.children[0]?.command).toBe("/opt/codex-a");
    expect(f.children[2]?.args).toEqual(["app-server"]);
    binary = "/opt/codex-b";
    home = "/data/h2";
    sandbox = "mxc";
    await driver.probe();
    expect(f.children[3]).toMatchObject({ command: "/opt/codex-b", env: { CODEX_HOME: "/data/h2" } });
    expect(f.children[5]?.args).toEqual(["app-server", "-c", 'windows.sandbox="mxc"']);
  });
});

it("协议基线提示与电脑任务的原生写入权限分别判断", async () => {
  for (const [platform, windowsSandbox, version, writable] of [
    ["linux", null, "0.171.0-alpha.13", true],
    ["linux", null, "0.172.0-alpha.2", true],
    ["win32", "mxc", "0.171.0-alpha.13", true],
    ["win32", "elevated", "0.171.0-alpha.13", false],
    ["win32", "mxc", "0.172.0-alpha.2", false],
    ["linux", null, "0.172.0", false],
  ] as const) {
    const fake = fakeSpawn({ version: (child) => { child.stdoutWrite(`codex-cli ${version}\n`); child.exit(0); } });
    const result = await probeCodex(opts(fake.spawn, { platform, windowsSandbox }));
    expect(result.versionMessage).toContain("App Server 协议基线 0.169.0");
    expect(result.capabilities?.execution).toEqual({ hostReadOnly: true, hostWorkspaceWrite: writable, hostFullAccess: true });
  }
});

describe("readCodexQuota", () => {
  it.each(["same", "before", "during"])("binds quota on the same connection before and after reading · %s", async when => {
    const tracker = new LoginGeneration();
    let user = "fixture-a";
    let reads = 0;
    const { spawn } = fakeSpawn({ appServer(c, line) {
      if (line.method === "account/read") {
        c.reply(line, { account: { type: "chatgpt", email: "fixture@example.invalid" }, userId: user });
      } else if (line.method === "account/rateLimits/read") {
        reads++;
        if (when === "during") user = "fixture-b";
        c.reply(line, { rateLimitsByLimitId: { codex: {} } });
      } else appServerOk(c, line);
    } });
    const identity = await probeCodex({ ...opts(spawn), loginTracker: tracker });
    expect(identity.loginGeneration).toBeTruthy();
    if (when === "before") user = "fixture-b";
    const result = readCodexQuota(opts(spawn), new AbortController().signal,
      { loginTracker: tracker, expected: identity.loginGeneration! });
    if (when === "same") await expect(result).resolves.toMatchObject({ rateLimitsByLimitId: { codex: {} } });
    else await expect(result).rejects.toThrow("登录已变化");
    expect(reads).toBe(when === "before" ? 0 : 1);
  });
  it("only initializes and reads limits without a user turn", async () => {
    const calls: unknown[] = [];
    const { spawn, children } = fakeSpawn({ appServer(child, line) {
      calls.push(line.method);
      if (line.method === "initialize") child.reply(line, {});
      if (line.method === "account/rateLimits/read") child.reply(line, { rateLimitsByLimitId: { codex: {} } });
    } });
    const result = await readCodexQuota(opts(spawn), new AbortController().signal);
    expect(result.rateLimitsByLimitId).toEqual({ codex: {} });
    expect(calls).toEqual(["initialize", "initialized", "account/rateLimits/read"]);
    expect(children[0]?.killed).toBe(true);
  });

  it("stops an unfinished initialization on cancellation", async () => {
    const { spawn, children } = fakeSpawn({ appServer() {} });
    const controller = new AbortController();
    const result = readCodexQuota(opts(spawn), controller.signal);
    controller.abort();
    await expect(result).rejects.toThrow();
    expect(children[0]?.killed).toBe(true);
  });
});

describe("运行时诊断分类", () => {
  it.each([
    ["codex", "ENOENT", "not_found"],
    ["C:\\missing\\codex.exe", "ENOENT", "configured_path_invalid"],
    ["codex", "EACCES", "permission_denied"],
  ])("%s / %s → %s", async (binary, code, reason) => {
    const f = fakeSpawn({ version: c => c.fail(Object.assign(new Error(code), { code })) });
    const result = await probeCodex(opts(f.spawn, { codexBinary: binary }));
    expect(result.diagnostic?.reason).toBe(reason);
    expect(result.diagnostic?.nextAction).toBeTruthy();
    expect(f.children).toHaveLength(1);
  });
  it("自动发现的程序在检测时消失，不误报为用户手填了无效路径", async () => {
    const f = fakeSpawn({ version: c => c.fail(Object.assign(new Error("gone"), { code: "ENOENT" })) });
    const result = await probeCodex(opts(f.spawn, { platform: "win32", codexBinary: "D:\\old\\codex.exe", binaryConfigured: false }));
    expect(result.diagnostic).toMatchObject({ reason: "not_found", nextAction: expect.stringContaining("codex.exe") });
  });
  it("可执行程序存在但输出无版本", async () => {
    const f = fakeSpawn({ version: c => { c.stdoutWrite("invalid"); c.exit(0); } });
    expect((await probeCodex(opts(f.spawn))).diagnostic?.reason).toBe("version_unreadable");
  });
  it.each([["permission denied", "permission_denied"], ["unexpected exit", "unknown"]])("登录失败 %s 不误报未登录", async (output, reason) => {
    const f = fakeSpawn({ login: c => { c.stderrWrite(output); c.exit(1); } });
    const result = await probeCodex(opts(f.spawn));
    expect(result.loggedIn).toBeNull();
    expect(result.state).toBe("error");
    expect(result.diagnostic?.reason).toBe(reason);
  });
});
