// SPDX-License-Identifier: GPL-3.0-or-later
// 检测（m4-spec 5.4、5.6、5.10、7.2）。前半段接进程内的真 runner；最后一个起真的 runner 进程（node main.ts），
// SDK 是一个假的 .mjs，`claude` 是一个只会报版本的脚本：不调模型、不连网。
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { CLAUDE_RUNNER_ENTRY } from "@opendots/claude-runner/entry";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { writeFakeCli } from "../../claude-runner/test/fake-cli.ts";
import { createClaudeDriver } from "../src/driver.ts";
import type { ClaudeDriverDeps } from "../src/launch.ts";
import { defaultProbeSpawn, probeClaudeRuntime } from "../src/probe.ts";
import { CLAUDE_CAPABILITIES } from "../src/versions.ts";
import { FakeProcesses, InProcessRunner, runtime, sdkLayout } from "./harness.ts";

let dir: string;
let sdkEntry: string;
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "od-claude-probe-"));
  sdkEntry = sdkLayout(path.join(dir, "sdk"));
});
afterEach(() => {
  fs.rmSync(dir, { recursive: true, force: true });
});

function deps(r: InProcessRunner, over: Partial<ClaudeDriverDeps> = {}): ClaudeDriverDeps & { spawned: { command: string; args: string[]; env: Record<string, string> }[] } {
  const spawned: { command: string; args: string[]; env: Record<string, string> }[] = [];
  return {
    processes: new FakeProcesses(),
    runtime: runtime(),
    nodePath: "/usr/bin/node",
    runnerEntry: "/opt/runner/main.ts",
    sdkEntry,
    probeEnv: { PATH: "/usr/bin", HOME: "/home/u", ANTHROPIC_API_KEY: "sk-platform-env" },
    probeSpawn: (command, args, opts) => {
      spawned.push({ command, args, env: opts.env });
      return r.probeChild();
    },
    spawned,
    ...over,
  };
}

const LEVELS = ["read_only", "ask", "workspace_write", "full_access"];

describe("probeClaudeRuntime", () => {
  it("可用：版本、模型、思考强度、四档、能力；不经进程管理器；做完关掉 stdin", async () => {
    const r = new InProcessRunner();
    const d = deps(r);
    const o = await probeClaudeRuntime(d);
    expect(o).toEqual({
      state: "ready",
      version: "2.1.326 (SDK 0.3.326)",
      versionMessage: null,
      models: ["default", "sonnet"],
      efforts: ["low", "medium", "high", "xhigh", "max"],
      supportedLevels: LEVELS,
      capabilities: CLAUDE_CAPABILITIES,
      message: null,
    });
    expect((d.processes as FakeProcesses).specs).toEqual([]);
    expect(d.spawned).toEqual([{ command: "/usr/bin/node", args: ["/opt/runner/main.ts", "--sdk", sdkEntry], env: { PATH: "/usr/bin", HOME: "/home/u" } }]);
    expect(r.requests("probe")[0]?.params).toEqual({ configDir: null, auth: "api_key", env: d.probeEnv });
    expect(r.stdinClosed).toBe(true);
    // runner 给 CLI 的是假密钥。
    expect(r.sdk.last.options.env.ANTHROPIC_API_KEY).toBe("opendots-probe-no-model-call");
    expect(r.sdk.last.pushed).toEqual([]);
  });

  it("结束检测：runner 退了马上整组 SIGKILL（不等宽限期）；宽限期一到不管退没退再补一次", async () => {
    const r = new InProcessRunner();
    const kills: string[] = [];
    const timers: { fn: () => void; ms: number }[] = [];
    const d = deps(r, {
      probeSpawn: () => {
        const c = r.probeChild();
        return { ...c, kill: (sig?: NodeJS.Signals) => void kills.push(sig ?? "SIGTERM") };
      },
      timers: { setTimeout: (fn: () => void, ms: number) => timers.push({ fn, ms }), clearTimeout: () => {} },
    });
    expect(await probeClaudeRuntime(d)).toMatchObject({ state: "ready" });
    expect(r.stdinClosed).toBe(true);
    expect(kills).toEqual(["SIGKILL"]);
    const grace = timers.find((t) => t.ms === 5000);
    expect(grace).toBeDefined();
    grace!.fn();
    await Promise.resolve();
    expect(kills).toEqual(["SIGKILL", "SIGKILL"]);
  });

  it("SDK 没装 → not_installed，不起进程", async () => {
    const r = new InProcessRunner();
    const d = deps(r, { sdkEntry: null });
    expect(await probeClaudeRuntime(d)).toMatchObject({ state: "not_installed", message: "还没有安装 Claude Agent SDK", supportedLevels: LEVELS });
    expect(d.spawned).toEqual([]);
    // 入口文件不在了（被删了）→ runner 报 sdkNotFound。
    fs.rmSync(sdkEntry);
    expect(await probeClaudeRuntime(deps(new InProcessRunner()))).toMatchObject({ state: "not_installed" });
  });

  it("API 密钥没用上 → needs_auth", async () => {
    const r = new InProcessRunner();
    r.sdk.onQuery = (q) => {
      q.account = { apiKeySource: "none" };
    };
    const o = await probeClaudeRuntime(deps(r));
    expect(o.state).toBe("needs_auth");
    expect(o.message).toContain("ANTHROPIC_API_KEY");
    expect(o.models).toEqual(["default", "sonnet"]);
  });

  it("订阅登录：传条目的配置目录；没有凭据 → needs_auth 并给出登录命令；没有配置目录 → needs_auth 不起进程", async () => {
    const r = new InProcessRunner();
    r.sdk.onQuery = (q) => {
      q.account = { tokenSource: "none" };
    };
    const cfg = path.join(dir, "cfg");
    fs.mkdirSync(cfg);
    const d = deps(r, { runtime: runtime({ claude: { auth: "subscription", configDir: cfg, executable: null } }) });
    const o = await probeClaudeRuntime(d);
    expect(r.requests("probe")[0]?.params).toMatchObject({ configDir: cfg, auth: "subscription" });
    expect(o).toMatchObject({ state: "needs_auth" });
    expect(o.message).toContain(`CLAUDE_CONFIG_DIR=${cfg} claude`);
    const d2 = deps(new InProcessRunner(), { runtime: runtime({ claude: { auth: "subscription", configDir: null, executable: null } }) });
    expect(await probeClaudeRuntime(d2)).toMatchObject({ state: "needs_auth" });
    expect(d2.spawned).toEqual([]);
  });

  it("版本：协议不一致 → error 提示重新安装；claude 太老 → error；找不到 claude → not_installed；和测过的不同 → 提示", async () => {
    const mismatch = new InProcessRunner({ rewrite: (f) => (f.id === 1 && f.result ? { ...f, result: { ...(f.result as object), protocolVersion: 7 } } : f) });
    const o1 = await probeClaudeRuntime(deps(mismatch));
    expect(o1.state).toBe("error");
    expect(o1.message).toContain("重新安装");
    expect(mismatch.requests("probe")).toEqual([]);

    const old = await probeClaudeRuntime(deps(new InProcessRunner({ cliVersion: "2.1.100" })));
    expect(old).toMatchObject({ state: "error", version: "2.1.100 (SDK 0.3.326)" });
    expect(old.message).toContain("低于最低要求");
    expect(old.versionMessage).toBe("claude 2.1.100 低于测试过的 2.1.326，建议升级");

    expect(await probeClaudeRuntime(deps(new InProcessRunner({ cliVersion: null })))).toMatchObject({ state: "not_installed" });
    const own = runtime({ claude: { auth: "api_key", configDir: null, executable: "/opt/my-claude" } });
    expect(await probeClaudeRuntime(deps(new InProcessRunner({ cliVersion: null }), { runtime: own }))).toMatchObject({ state: "error" });

    const newer = await probeClaudeRuntime(deps(new InProcessRunner({ cliVersion: "2.2.0" })));
    expect(newer).toMatchObject({ state: "ready", versionMessage: "claude 2.2.0 高于测试过的 2.1.326，建议先跑一遍回放测试（D-142）" });
    expect(newer.message).toBe(newer.versionMessage);

    sdkEntry = sdkLayout(path.join(dir, "sdk-old"), "0.3.300");
    const oldSdk = await probeClaudeRuntime(deps(new InProcessRunner()));
    expect(oldSdk.versionMessage).toBe("Claude Agent SDK 0.3.300 低于测试过的 0.3.326，建议升级");
  });

  it("CLI 起不来 → error；runner 提前退出 → error 带 stderr；超时 → error 并杀掉", async () => {
    const r = new InProcessRunner();
    r.sdk.onQuery = (q) => {
      q.initError = new Error("CLI 退出了");
    };
    expect(await probeClaudeRuntime(deps(r))).toMatchObject({ state: "error", message: "检测 Claude 失败：CLI 退出了", version: "2.1.326 (SDK 0.3.326)" });

    const dead = new InProcessRunner({ inbound: () => null });
    const d = deps(dead, {
      probeSpawn: () => {
        const c = dead.probeChild();
        setImmediate(() => {
          dead.writeStderr("node: bad option\n");
          dead.kill(9, null);
        });
        return c;
      },
    });
    const o = await probeClaudeRuntime(d);
    expect(o.state).toBe("error");
    expect(o.message).toContain("claude-runner 提前退出");
    expect(o.message).toContain("node: bad option");

    const hung = new InProcessRunner({ inbound: () => null });
    const fns: (() => void)[] = [];
    const timers = {
      setTimeout: ((fn: () => void) => {
        fns.push(fn);
        return fns.length;
      }) as unknown as typeof setTimeout,
      clearTimeout: (() => {}) as typeof clearTimeout,
    };
    const p = probeClaudeRuntime(deps(hung, { timers, probeTimeoutMs: 1000 }));
    await new Promise((res) => setImmediate(res));
    fns.shift()!(); // 检测超时
    await new Promise((res) => setImmediate(res));
    fns.shift()!(); // 关 stdin 后 5 秒还没退
    expect(await p).toMatchObject({ state: "error", message: "检测 Claude 超时（1000 毫秒）" });
  });

  it("driver.probe() 换成 DriverProbe", async () => {
    const r = new InProcessRunner();
    const d = createClaudeDriver(deps(r));
    expect(await d.probe()).toEqual({
      version: "2.1.326 (SDK 0.3.326)",
      loggedIn: true,
      models: ["default", "sonnet"],
      windowsSandbox: null,
      message: null,
      versionMessage: null,
      state: "ready",
      efforts: ["low", "medium", "high", "xhigh", "max"],
      supportedLevels: LEVELS,
      capabilities: CLAUDE_CAPABILITIES,
    });
  });
});

const FAKE_SDK = `
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
const here = path.dirname(fileURLToPath(import.meta.url));
export function query({ prompt, options }) {
  const { canUseTool, stderr, ...rest } = options;
  const pushed = [];
  void (async () => { for await (const m of prompt) pushed.push(m); })();
  let closed = false;
  let wake = null;
  const record = () => fs.writeFileSync(path.join(here, "last-query.json"), JSON.stringify({ options: rest, pushed }));
  record();
  return {
    async *[Symbol.asyncIterator]() { while (!closed) await new Promise((r) => (wake = r)); },
    async initializationResult() { return { models: [{ value: "default", displayName: "Default", supportedEffortLevels: ["low", "high"] }], account: { apiKeySource: "ANTHROPIC_API_KEY", tokenSource: "none" } }; },
    async supportedModels() { return [{ value: "default", displayName: "Default", supportedEffortLevels: ["low", "high"] }]; },
    async accountInfo() { return { apiKeySource: "ANTHROPIC_API_KEY", tokenSource: "none" }; },
    async interrupt() { return { still_queued: [] }; },
    close() { record(); closed = true; wake?.(); },
  };
}
`;

describe("真的 runner 进程", () => {
  it("node main.ts --sdk <假 SDK>：initialize 读到三个版本，probe 不推消息、给假密钥，做完自己退出", async () => {
    fs.writeFileSync(sdkEntry, FAKE_SDK);
    const claude = path.join(dir, "sdk", "node_modules", "@anthropic-ai", `claude-agent-sdk-${process.platform}-${process.arch}`, process.platform === "win32" ? "claude.exe" : "claude");
    writeFakeCli(claude);
    const o = await probeClaudeRuntime({
      processes: new FakeProcesses(),
      runtime: runtime(),
      nodePath: process.execPath,
      runnerEntry: CLAUDE_RUNNER_ENTRY,
      sdkEntry,
      probeEnv: { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: dir, LANG: "C.UTF-8" },
    });
    expect(o).toMatchObject({ state: "ready", version: "2.1.326 (SDK 0.3.326)", models: ["default"], efforts: ["low", "high"], message: null });
    const last = JSON.parse(fs.readFileSync(path.join(path.dirname(sdkEntry), "last-query.json"), "utf8")) as {
      options: { env: Record<string, string>; settingSources: unknown[]; pathToClaudeCodeExecutable: string };
      pushed: unknown[];
    };
    expect(last.pushed).toEqual([]);
    expect(last.options.settingSources).toEqual([]);
    expect(last.options.env.ANTHROPIC_API_KEY).toBe("opendots-probe-no-model-call");
    expect(last.options.env.ANTHROPIC_BASE_URL).toBe("http://127.0.0.1:9/opendots-probe");
    expect(last.options.pathToClaudeCodeExecutable).toBe(fs.realpathSync(claude));
    // 临时配置目录用完删掉。
    expect(fs.existsSync(last.options.env.CLAUDE_CONFIG_DIR!)).toBe(false);

    // 包的 index.ts 只当库用，拿它当入口什么都不跑（m6-spec 4.2：它会被打进服务，不能自己起 runner 的 main）：
    // 检测拿不到 initialize 的回复，报 runner 退出了。
    const viaIndex = await probeClaudeRuntime({
      processes: new FakeProcesses(),
      runtime: runtime(),
      nodePath: process.execPath,
      runnerEntry: path.join(path.dirname(CLAUDE_RUNNER_ENTRY), "index.ts"),
      sdkEntry,
      probeEnv: { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: dir, LANG: "C.UTF-8" },
    });
    expect(viaIndex.state).toBe("error");
  });

  it.skipIf(process.platform === "win32")("强杀检测的 runner 时连它起的子进程一起杀（进程组）", async () => {
    // 子进程起一个孙进程，孙进程继承标准输出；标准输出读到头说明两个都没了。
    const src = `require("node:child_process").spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: ["ignore", "inherit", "ignore"] }); process.stdout.write("up\\n"); setInterval(() => {}, 1000);`;
    const child = defaultProbeSpawn(process.execPath, ["-e", src], { env: { PATH: process.env.PATH ?? "/usr/bin:/bin" } });
    const stdout = child.stdout as NodeJS.ReadableStream;
    await new Promise<void>((r) => stdout.once("data", () => r()));
    const ended = new Promise<"ended">((r) => stdout.once("end", () => r("ended")));
    stdout.resume();
    child.kill("SIGKILL");
    let timer: NodeJS.Timeout | undefined;
    const r = await Promise.race([ended, new Promise<"orphan">((res) => (timer = setTimeout(() => res("orphan"), 5000)))]);
    clearTimeout(timer);
    expect(r).toBe("ended");
  });
});
