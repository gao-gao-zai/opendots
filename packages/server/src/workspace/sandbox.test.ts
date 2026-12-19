// SPDX-License-Identifier: GPL-3.0-or-later
// 真实的 codex sandbox（不调模型）。本机没有 codex 时跳过。
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import type { AddressInfo } from "node:net";
import { homedir, tmpdir } from "node:os";
import path from "node:path";
import type { ManagedChild, ProcessManager } from "@opendots/contracts";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { initRepo, makeTestEnv } from "../git/test-helpers.ts";
import { isMachineUnavailableError, type MachineUnavailableError, throwIfLost } from "../remote/errors.ts";
import type { TestEnv } from "../git/test-helpers.ts";
import { localProcessManager } from "./process.ts";
import type { LocalProcessManager } from "./process.ts";
import { permissionProfileToml, runSandboxed, SandboxDenyReadConflictError, sandboxArgs, sandboxDenyReadConflicts, shellFor, tailOf, windowsCoreExtras } from "./sandbox.ts";
import type { SandboxRunInput, Schedule } from "./sandbox.ts";

function hasCodex(): boolean {
  try {
    execFileSync("codex", ["sandbox", "--help"], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
}

describe("sandboxArgs", () => {
  it("权限配置、环境变量策略和命令", () => {
    expect(permissionProfileToml("workspace_write", false, ['/a "b"', "C:\\x"])).toBe(
      '{extends=":workspace", filesystem={"/a \\"b\\""="deny", "C:\\\\x"="deny"}, network={enabled=false}}',
    );
    expect(permissionProfileToml("read_only", true, [])).toBe('{extends=":read-only", network={enabled=true}}');
    // D-170：/tmp 改为只读，只对工作区可写的预设生效。
    expect(permissionProfileToml("workspace_write", false, ["/s"], true)).toBe(
      '{extends=":workspace", filesystem={"/s"="deny", ":slash_tmp"="read"}, network={enabled=false}}',
    );
    expect(permissionProfileToml("read_only", false, [], true)).toBe('{extends=":read-only", network={enabled=false}}');
    const args = sandboxArgs({ cwd: "/w", commandLine: "pnpm test", preset: "read_only", network: false, denyRead: [], env: { CI: "1" }, platform: "linux" });
    expect(args.slice(0, 3)).toEqual(["sandbox", "-C", "/w"]);
    expect(args).toContain('shell_environment_policy.inherit="core"');
    expect(args).toContain('shell_environment_policy.set={"CI"="1"}');
    expect(args.slice(-4)).toEqual(["--", "sh", "-c", "pnpm test"]);
    // 权限配置名每次现生成（m7-spec 8.4：项目里的 .codex/config.toml 写 [permissions.opendots_check] 合并不到我们这份上）
    const profile = args.at(-5)!;
    expect(args.at(-6)).toBe("-P");
    expect(profile).toMatch(/^opendots_check_[0-9a-f]{32}$/);
    expect(args.filter((a) => a.startsWith(`permissions.${profile}=`))).toHaveLength(1);
    expect(args.some((a) => a.startsWith("permissions.opendots_check="))).toBe(false);
    const again = sandboxArgs({ cwd: "/w", commandLine: "pnpm test", preset: "read_only", network: false, denyRead: [], platform: "linux" });
    expect(again.at(-5)).not.toBe(profile);
    expect(sandboxArgs({ cwd: "/w", commandLine: "x", preset: "read_only", network: false, denyRead: [], platform: "linux", profile: "opendots_check_fixed" }).at(-5)).toBe("opendots_check_fixed");
    expect(() => sandboxArgs({ cwd: "/w", commandLine: "x", preset: "read_only", network: false, denyRead: [], platform: "linux", profile: "a.b" })).toThrow();
    // 拒绝读取盖住只读的工作目录（比如工作目录在整个拒绝的 ~/.claude 里面）：报错，不悄悄去掉（m7-spec 8.4）
    expect(() => sandboxArgs({ cwd: "/home/u/.claude/proj", commandLine: "x", preset: "read_only", network: false, denyRead: ["/home/u/.claude", "/home/u/.ssh"], platform: "linux", profile: "p" })).toThrow(
      /拒绝读取的 \/home\/u\/\.claude 包含了只读的工作目录 \/home\/u\/\.claude\/proj/,
    );
    expect(() => sandboxArgs({ cwd: "/w", commandLine: "x", preset: "read_only", network: false, denyRead: ["/w"], platform: "linux" })).toThrow(SandboxDenyReadConflictError);
    // 工作区可写：工作目录严格在拒绝读取的目录里面照旧（X13 实测可写目录赢），原样下发；正好等于工作目录、临时目录的报错
    const ws = sandboxArgs({ cwd: "/home/u/w", commandLine: "x", preset: "workspace_write", network: false, denyRead: ["/home/u", "/home/u/.ssh"], platform: "linux", profile: "p" });
    expect(ws.find((a) => a.startsWith("permissions.p="))).toBe('permissions.p={extends=":workspace", filesystem={"/home/u"="deny", "/home/u/.ssh"="deny"}, network={enabled=false}}');
    expect(() => sandboxArgs({ cwd: "/home/u/w", commandLine: "x", preset: "workspace_write", network: false, denyRead: ["/home/u/w/"], platform: "linux" })).toThrow(/正好是可写的工作目录/);
    expect(() => sandboxArgs({ cwd: "/w", commandLine: "x", preset: "workspace_write", network: false, denyRead: ["/d/tmp/r1"], platform: "linux", restrictSlashTmp: true, tmpDir: "/d/tmp/r1" })).toThrow(/正好是可写的临时目录/);
    expect(sandboxDenyReadConflicts({ cwd: "/w", preset: "workspace_write", denyRead: ["/d"], tmpDir: "/d/tmp/r1" })).toEqual([]);
    expect(sandboxDenyReadConflicts({ cwd: "C:\\Users\\U\\w", preset: "read_only", denyRead: ["c:\\users\\u"] })).toHaveLength(1);
    expect(sandboxArgs({ cwd: "C:\\w", commandLine: "npm test", preset: "workspace_write", network: false, denyRead: [], platform: "win32" }).slice(-9)).toEqual([
      "--",
      "powershell",
      "-NoLogo",
      "-NoProfile",
      "-NonInteractive",
      "-ExecutionPolicy",
      "Bypass",
      "-Command",
      "try { [Console]::OutputEncoding = New-Object System.Text.UTF8Encoding $false } catch {}; npm test",
    ]);
  });

  it("Windows 的 PowerShell（WIN-01、WIN-09）：执行策略 Bypass（npm 的 .ps1 shim 不被拦），输出改成 UTF-8；别的系统照旧 sh -c", () => {
    const ps = shellFor("win32", "npx tsc --noEmit");
    expect(ps.slice(0, ps.indexOf("-Command"))).toEqual(["powershell", "-NoLogo", "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass"]);
    // 先设输出编码（没有控制台时设不了，包在 try 里），再跑你的命令；命令原样放在最后
    expect(ps.at(-1)).toMatch(/^try \{ \[Console\]::OutputEncoding = New-Object System\.Text\.UTF8Encoding \$false \} catch \{\}; npx tsc --noEmit$/);
    expect(shellFor("linux", "npx tsc --noEmit")).toEqual(["sh", "-c", "npx tsc --noEmit"]);
    expect(shellFor("darwin", "x")).toEqual(["sh", "-c", "x"]);
  });

  it("Windows 上补的变量带上 PSExecutionPolicyPreference=Bypass（命令里再起的 powershell 也继承）；别的系统什么都不补", () => {
    const host = { OS: "Windows_NT", PSModulePath: "C:\\m", PSExecutionPolicyPreference: "Restricted", SECRET: "x" };
    expect(windowsCoreExtras(host, "win32")).toEqual({ OS: "Windows_NT", PSModulePath: "C:\\m", PSExecutionPolicyPreference: "Bypass" });
    expect(windowsCoreExtras(host, "linux")).toEqual({});
  });

  it("tailOf 取最后若干行", () => {
    const text = Array.from({ length: 80 }, (_, i) => `line ${i}`).join("\n");
    const t = tailOf(`${text}\n`, 50).split("\n");
    expect(t).toHaveLength(50);
    expect(t[0]).toBe("line 30");
    expect(t[49]).toBe("line 79");
  });
});

describe("runSandboxed 生命周期（模拟进程，不调用 Codex）", () => {
  let env: TestEnv;
  let ws: string;
  beforeEach(() => { env = makeTestEnv("od-sbx-fake-"); ws = initRepo(env, "ws"); });
  afterEach(() => env.cleanup());

  function controlled(code?: number) {
    let finish!: (result: { code: number | null; signal: string | null }) => void;
    const exited = new Promise<{ code: number | null; signal: string | null }>((resolve) => (finish = resolve));
    const reasons: string[] = [];
    const child: ManagedChild = {
      processId: "fake", pid: 1, write() {}, closeStdin() {},
      onStdout: (listener) => { listener("hello\n"); }, onStderr: (listener) => { listener("oops\n"); }, exited,
    };
    const processes: ProcessManager = {
      async spawn() { if (code !== undefined) finish({ code, signal: null }); return child; },
      async terminate(_id, reason) { reasons.push(reason); finish({ code: null, signal: "SIGTERM" }); },
    };
    return { processes, reasons };
  }
  const input = (processes: ProcessManager): SandboxRunInput => ({
    cwd: ws, commandLine: "fake-command", preset: "workspace_write", network: false, denyRead: [], timeoutMs: 1234,
    processes, owner: { kind: "check_run", id: "chk_fake" }, agentId: null,
    outputFile: path.join(env.dir, "out", "fake.log"), tmpDir: path.join(env.dir, "tmp", "private"), hostEnv: {},
  });

  it("正常退出保留退出码和完整输出，关闭计时器并清理私有临时目录", async () => {
    const fake = controlled(7);
    let cancelled = false;
    const base = input(fake.processes);
    const r = await runSandboxed({ ...base, schedule: () => () => { cancelled = true; } });
    expect(r).toMatchObject({ status: "failed", exitCode: 7 });
    expect(readFileSync(r.outputFile, "utf8")).toBe("hello\noops\n");
    expect(cancelled).toBe(true);
    expect(existsSync(base.tmpDir!)).toBe(false);
    expect(fake.reasons).toEqual([]);
  });

  it("超时等待进程管理器结束进程后返回 timed_out，再清理临时目录", async () => {
    const fake = controlled();
    const base = input(fake.processes);
    const r = await runSandboxed({ ...base, schedule: (ms, fire) => { expect(ms).toBe(1234); queueMicrotask(fire); return () => {}; } });
    expect(r).toMatchObject({ status: "timed_out", exitCode: null });
    expect(fake.reasons).toEqual(["check_timeout"]);
    expect(existsSync(base.tmpDir!)).toBe(false);
  });

  it("运行期间停止返回 cancelled 并传递 stop，不把退出算成普通失败", async () => {
    const fake = controlled();
    const ac = new AbortController();
    const r = await runSandboxed({ ...input(fake.processes), signal: ac.signal, onSpawn: () => { queueMicrotask(() => ac.abort()); } });
    expect(r).toMatchObject({ status: "cancelled", exitCode: null });
    expect(fake.reasons).toEqual(["stop"]);
  });
});

// 真实集成命令使用 sh、/tmp、/proc，只适用于 Linux；codex sandbox 不调用模型。
describe.skipIf(process.platform !== "linux" || !hasCodex())("runSandboxed（真实 codex sandbox）", () => {
  let env: TestEnv;
  let ws: string;
  let pm: LocalProcessManager;
  beforeEach(() => {
    env = makeTestEnv("od-sbx-");
    ws = initRepo(env, "ws");
    pm = localProcessManager();
  });
  afterEach(() => env.cleanup());

  let n = 0;
  const run = (commandLine: string, over: Partial<SandboxRunInput> = {}) =>
    runSandboxed({
      cwd: ws,
      commandLine,
      preset: "workspace_write",
      network: false,
      denyRead: [],
      timeoutMs: 60_000,
      processes: pm,
      owner: { kind: "agent", id: "ag_1" },
      agentId: "ag_1",
      outputFile: path.join(env.dir, "out", `${++n}.log`),
      hostEnv: process.env,
      ...over,
    });

  it("退出码原样传出，完整输出写进文件", async () => {
    const r = await run("echo hello; echo oops >&2; exit 7");
    expect(r).toMatchObject({ status: "failed", exitCode: 7 });
    expect(r.outputTail).toContain("hello");
    expect(readFileSync(r.outputFile, "utf8")).toContain("oops");
    expect(await run("true")).toMatchObject({ status: "passed", exitCode: 0 });
  });

  it("能写工作区，写不了 .git（包括 linked worktree 指向的 git 目录）", async () => {
    const r = await run("echo x > made.txt && touch .git/evil");
    expect(r.status).toBe("failed");
    expect(existsSync(path.join(ws, "made.txt"))).toBe(true);
    expect(existsSync(path.join(ws, ".git/evil"))).toBe(false);
    expect(r.outputTail).toMatch(/Read-only file system|Permission denied/);

    execFileSync("git", ["-C", ws, "worktree", "add", "-q", "--detach", path.join(env.dir, "wt")], { env: { PATH: process.env.PATH, HOME: env.home } });
    const gitDir = readFileSync(path.join(env.dir, "wt", ".git"), "utf8").replace(/^gitdir:\s*/, "").trim();
    const w = await run(`touch '${gitDir}/evil'`, { cwd: path.join(env.dir, "wt") });
    expect(w.status).toBe("failed");
    expect(existsSync(path.join(gitDir, "evil"))).toBe(false);
  });

  it("私有临时目录（D-170）：/tmp 写不了，TMPDIR 指向私有目录、能写，跑完删掉；不给时 /tmp 照旧可写", async () => {
    const probe = `/tmp/od-slash-tmp-probe-${process.pid}-${++n}`;
    const tmpDir = path.join(env.dir, "data", "tmp", "runs", "0123456789ab");
    const r = await run(`echo "tmp=$TMPDIR"; f=$(mktemp) && echo "made=$f"; echo x > "$TMPDIR/a" && echo okprivate; echo x > '${probe}'`, { tmpDir });
    expect(r.status).toBe("failed");
    expect(r.outputTail).toContain(`tmp=${tmpDir}`);
    expect(r.outputTail).toContain(`made=${tmpDir}/`);
    expect(r.outputTail).toContain("okprivate");
    expect(r.outputTail).toMatch(/Read-only file system|Permission denied/);
    expect(existsSync(probe)).toBe(false);
    expect(existsSync(tmpDir)).toBe(false);
    // 工作区（这里也在 /tmp 下）照样能写。
    expect(await run("echo x > in-ws.txt", { tmpDir })).toMatchObject({ status: "passed" });
    expect(existsSync(path.join(ws, "in-ws.txt"))).toBe(true);

    const control = await run(`echo x > '${probe}' && rm '${probe}'`);
    expect(control.status).toBe("passed");
  });

  it("只读预设写不了工作区", async () => {
    const r = await run("echo x > ro.txt", { preset: "read_only" });
    expect(r.status).toBe("failed");
    expect(existsSync(path.join(ws, "ro.txt"))).toBe(false);
  });

  it("拒绝读取的文件和目录读不到（包括 ~/.ssh）", async () => {
    const secretDir = path.join(env.dir, "secrets");
    mkdirSync(secretDir);
    writeFileSync(path.join(secretDir, "key"), "TOPSECRET");
    const secretFile = path.join(env.dir, "secret.txt");
    writeFileSync(secretFile, "TOPSECRET");
    const ssh = path.join(homedir(), ".ssh");
    const deny = [secretFile, secretDir, ...(existsSync(ssh) ? [ssh] : [])];
    const control = await run(`cat '${secretFile}'`);
    expect(control).toMatchObject({ status: "passed" });
    expect(control.outputTail).toContain("TOPSECRET");

    const f = await run(`cat '${secretFile}'`, { denyRead: deny });
    expect(f.status).toBe("failed");
    expect(f.outputTail).not.toContain("TOPSECRET");
    const d = await run(`cat '${path.join(secretDir, "key")}'`, { denyRead: deny });
    expect(d.status).toBe("failed");
    if (existsSync(ssh)) {
      const s = await run(`ls '${ssh}'`, { denyRead: deny });
      expect(s.status).toBe("failed");
      expect(s.outputTail).toMatch(/Permission denied/);
    }
  });

  it("断网时连不上（连本机端口也不行），联网时能连上", async () => {
    const server = createServer((c) => {
      c.on("error", () => undefined);
      c.end("ok");
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const port = (server.address() as AddressInfo).port;
    // 沙箱里 node 的标准输出是异步的，process.exit 前要同步写
    const probe = `node -e "require('net').connect(${port},'127.0.0.1').on('connect',()=>process.exit(0)).on('error',e=>{require('fs').writeSync(1,String(e.code));process.exit(3)})"`;
    try {
      const off = await run(probe, { network: false });
      expect(off).toMatchObject({ status: "failed", exitCode: 3 });
      expect(off.outputTail).toMatch(/EPERM|EACCES|ECONNREFUSED|ENETUNREACH/);
      expect(await run(probe, { network: true })).toMatchObject({ status: "passed" });
    } finally {
      server.close();
    }
  });

  it("环境变量只带最少的：平台环境里的密钥进不去，额外变量用 set 传入", async () => {
    const r = await run("env", {
      hostEnv: { ...process.env, MY_API_KEY: "leak1", OPENDOTS_TOKEN: "leak2", HTTPS_PROXY: "http://leak:1" },
      env: { CI: "1" },
    });
    expect(r.status).toBe("passed");
    expect(r.outputTail).toContain("CI=1");
    expect(r.outputTail).not.toMatch(/leak/);
  });

  /** 不用真实时间：注入的定时器在子进程打印 started 之后手动触发。 */
  function manualTimer(): { schedule: Schedule; fire: () => void; armedMs: () => number | null } {
    let fn: (() => void) | null = null;
    let ms: number | null = null;
    return {
      schedule: (m, f) => {
        ms = m;
        fn = f;
        return () => {
          fn = null;
        };
      },
      fire: () => fn?.(),
      armedMs: () => ms,
    };
  }
  const whenPrinted = (child: ManagedChild, marker: string) =>
    new Promise<void>((resolve) => {
      let buf = "";
      child.onStdout((c) => {
        buf += c;
        if (buf.includes(marker)) resolve();
      });
    });
  const deferred = () => {
    let resolve: () => void = () => undefined;
    const promise = new Promise<void>((r) => {
      resolve = r;
    });
    return { promise, resolve: () => resolve() };
  };
  /** 宿主上命令行为 `sleep <marker>` 的进程。 */
  const sleepers = (marker: string) =>
    readdirSync("/proc")
      .filter((d) => /^\d+$/.test(d))
      .filter((d) => {
        try {
          return readFileSync(`/proc/${d}/cmdline`, "utf8") === `sleep\0${marker}\0`;
        } catch {
          return false;
        }
      });

  it("超时结束整棵进程树（沙箱里的命令在新会话里）", async () => {
    const timer = manualTimer();
    const started = deferred();
    // 沙箱可能在新的进程号命名空间里，$! 不是宿主上的进程号，所以按命令行在 /proc 里找
    const marker = String(30_000 + Math.floor(Math.random() * 9_999));
    const p = run(`sleep ${marker} & echo started; wait`, {
      timeoutMs: 1234,
      schedule: timer.schedule,
      onSpawn: (c) => void whenPrinted(c, "started").then(started.resolve),
    });
    let r;
    try {
      // 父 shell 打印 started 时，后台子进程可能还没有 exec 为 sleep。
      // 先观察到目标进程，再触发注入的定时器，仍要求整棵进程树消失。
      await Promise.race([started.promise, p.then((result) => {
        throw new Error(`沙箱在输出 started 前退出（${result.status}）：${result.outputTail}`);
      })]);
      expect(timer.armedMs()).toBe(1234);
      await expect.poll(() => sleepers(marker).length, { timeout: 5000 }).toBe(1);
    } finally {
      timer.fire();
      r = await p;
    }
    expect(r).toMatchObject({ status: "timed_out", exitCode: null });
    expect(sleepers(marker)).toEqual([]);
    expect(pm.terminations.map((t) => t.reason)).toEqual(["check_timeout"]);
    expect(pm.aliveCount()).toBe(0);
  });

  it("被停止时取消", async () => {
    const ac = new AbortController();
    const started = deferred();
    const p = run("echo started; sleep 300", {
      signal: ac.signal,
      onSpawn: (c) => void whenPrinted(c, "started").then(started.resolve),
    });
    await started.promise;
    ac.abort();
    expect(await p).toMatchObject({ status: "cancelled", exitCode: null });
    expect(pm.terminations.map((t) => t.reason)).toEqual(["stop"]);
  });
});

// P1 复核第 2 条：exited 带 lost（远端进程随连接断了）时进程树没确认结束，不能记成检查失败、不能删临时目录。
describe("进程随连接断了（exited 带 lost）", () => {
  it("runSandboxed 不当成退出：抛错、临时目录留着", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "odr-sbx-lost-"));
    try {
      const tmp = path.join(dir, "tmp", "run1");
      const pm: ProcessManager = {
        async spawn(): Promise<ManagedChild> {
          return { processId: "prc_l", pid: 1, write() {}, closeStdin() {}, onStdout() {}, onStderr() {}, exited: Promise.resolve({ code: null, signal: null, lost: true as const }) };
        },
        async terminate() {},
      };
      await expect(
        runSandboxed({
          cwd: dir,
          commandLine: "true",
          preset: "workspace_write",
          network: false,
          denyRead: [],
          timeoutMs: 60_000,
          processes: pm,
          owner: { kind: "check_run", id: "chk_1" },
          agentId: null,
          outputFile: path.join(dir, "out", "1.log"),
          hostEnv: {},
          tmpDir: tmp,
        }),
      ).rejects.toThrow(/lost/);
      expect(existsSync(tmp)).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("throwIfLost：远端的抛 MachineUnavailableError（不算尝试次数，连上再做）；没 lost 的不抛", () => {
    expect(() => throwIfLost({}, { kind: "remote", machineId: "mch_1" })).not.toThrow();
    let e: unknown = null;
    try {
      throwIfLost({ lost: true }, { kind: "remote", machineId: "mch_1" });
    } catch (x) {
      e = x;
    }
    expect(isMachineUnavailableError(e)).toBe(true);
    expect((e as MachineUnavailableError).machineId).toBe("mch_1");
    expect(() => throwIfLost({ lost: true }, { kind: "local" })).toThrow(/本机进程/);
  });
});
