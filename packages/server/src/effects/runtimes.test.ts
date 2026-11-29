// SPDX-License-Identifier: GPL-3.0-or-later
// 外部智能体条目的检测和安装（m4-spec 第 7 节、4.7、5.2、13.1）：结果作为命令提交；ACP 检测用完就删的临时目录；
// 检测失败不冲掉上一次的版本；装好接着检测；Claude SDK 装好通知重建驱动。不调模型、不连网。
import { existsSync, mkdirSync, mkdtempSync as mkdtempRaw, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CLAUDE_RUNTIME_ID, CODEX_RUNTIME_ID, type AgentRuntime, type Command, type EffectBody, type EffectRecord } from "@opendots/contracts";
import { afterEach, describe, expect, it } from "vitest";
import { FakeClock, FakeReadStore, FakeSink } from "../http/test-helpers.ts";
import { resolvePaths } from "../runtime/basics.ts";
import { defaultRuntimeBindings, type RuntimeBindings, type RuntimeProbeOutcome, type SpawnInstall } from "../runtimes/bindings.ts";
import { fx } from "../store/fixtures.ts";
import type { EffectContext } from "../types.ts";
import {
  codexRuntimeStatus,
  createRuntimeEffectHandlers,
  defaultNpmCommand,
  npmCacheDir,
  probeFailureStatus,
  proxyVarsSet,
  registryForLog,
  withNpmCache,
  type RuntimeEffectDeps,
  type RuntimeInstallOutcome,
} from "./runtimes.ts";

const READY: RuntimeProbeOutcome = {
  state: "ready",
  version: "2.1.0",
  versionMessage: null,
  models: ["opus"],
  efforts: ["high"],
  supportedLevels: ["read_only", "workspace_write"],
  capabilities: null,
  message: null,
};

const made: string[] = [];
const mkdtempSync = (prefix: string): string => {
  const d = mkdtempRaw(prefix);
  made.push(d);
  return d;
};
afterEach(() => {
  for (const d of made.splice(0)) rmSync(d, { recursive: true, force: true });
});

function effect(id: string, body: EffectBody): EffectRecord {
  return {
    effectId: id,
    commandId: `cmd_${id}`,
    queueKey: "runtime:x",
    body,
    status: "running",
    attemptCount: 1,
    stopRequested: false,
    availableAt: "2026-11-18T00:00:00.000Z",
    lastError: null,
    createdAt: "2026-11-18T00:00:00.000Z",
    updatedAt: "2026-11-18T00:00:00.000Z",
    completedAt: null,
  };
}

function setup(over: Partial<RuntimeBindings> = {}, extra: Partial<RuntimeEffectDeps> = {}) {
  const dataDir = mkdtempSync(join(tmpdir(), "od-rteff-"));
  const paths = resolvePaths(dataDir, join(dataDir, "master.key"));
  const store = new FakeReadStore();
  const sink = new FakeSink();
  const clock = new FakeClock(Date.parse("2026-11-18T01:00:00.000Z"));
  const calls: string[] = [];
  const sdkInstalled: string[] = [];
  const installs: [string, RuntimeInstallOutcome][] = [];
  const put = (o: Parameters<typeof fx.agentRuntime>[0]): AgentRuntime => {
    const rt = fx.agentRuntime(o);
    store.applyEvent({ type: "runtime.updated", payload: rt });
    return rt;
  };
  const spawns: { command: string; args: readonly string[]; signal: AbortSignal | undefined }[] = [];
  const spawnInstall: SpawnInstall = async (command, args, o) => {
    spawns.push({ command, args, signal: o.signal });
    if (args.includes("config")) return { code: 0, stdout: "https://registry.npmmirror.com/\n", stderr: "" };
    return { code: 0, stdout: "", stderr: "" };
  };
  const bindings: RuntimeBindings = { ...defaultRuntimeBindings, ...over };
  const handlers = createRuntimeEffectHandlers({
    store,
    sink,
    clock,
    paths,
    bindings,
    probeCodex: async () => {
      calls.push("probeCodex");
    },
    claudeDeps: (rt) => ({ processes: null as never, runtime: rt, nodePath: "/node", runnerEntry: "/runner.js", sdkEntry: null }),
    acpDeps: (rt) => ({ processes: null as never, runtime: rt }),
    npm: () => ({ command: "/node", args: ["/npm-cli.js"] }),
    fetch: (() => Promise.reject(new Error("测试里不连网"))) as typeof globalThis.fetch,
    spawnInstall,
    onClaudeSdkInstalled: (e) => sdkInstalled.push(e),
    onInstallResult: (id, o) => installs.push([id, o]),
    ...extra,
  });
  const ctx: EffectContext = { attempt: 1, signal: new AbortController().signal };
  const probe = (id: string, runtimeId: string) => handlers["runtime.probe"](effect(id, { type: "runtime.probe", payload: { runtimeId } }) as never, ctx);
  const install = (id: string, runtimeId: string, confirmNoChecksum = false) =>
    handlers["runtime.install"](effect(id, { type: "runtime.install", payload: { runtimeId, confirmNoChecksum } }) as never, ctx);
  return { paths, store, sink, clock, calls, sdkInstalled, installs, put, spawns, spawnInstall, probe, install, ctx, cache: npmCacheDir(dataDir) };
}

const bodies = (cmds: Command[]) => cmds.map((c) => [c.commandId, c.body.type]);

describe("runtime.probe 动作", () => {
  // 里程碑 7 A1 块（m7-spec 3.2、8.1）：服务器上的条目经 probeRemote 检测；连不上时抛出去，不提交结果（留着上次的）
  it("服务器上的条目：走 probeRemote，不走本机的 Codex 检测；连不上抛出去，不提交结果", async () => {
    const mid = "mch_00000000-0000-7000-8000-000000000001";
    const seen: string[] = [];
    let lost = false;
    const t = setup({}, {
      probeRemote: async (rt) => {
        seen.push(rt.id);
        if (lost) throw Object.assign(new Error("连不上"), { name: "MachineUnavailableError", machineId: mid });
        return READY;
      },
    });
    const id = `rt:codex@${mid}`;
    t.put({ id, kind: "codex", source: "machine", launch: null, machineId: mid, remote: { executable: null, configDir: null, readUserSettings: null } });
    await t.probe("eff_r1", id);
    expect(t.calls).toEqual([]);
    expect(seen).toEqual([id]);
    expect(t.sink.last).toMatchObject({ commandId: "cmd:rtprobe:eff_r1", body: { type: "runtime.probe_result", payload: { runtimeId: id, status: { state: "ready" } } } });
    lost = true;
    await expect(t.probe("eff_r2", id)).rejects.toMatchObject({ name: "MachineUnavailableError" });
    expect(t.sink.commands).toHaveLength(1);
  });

  it("服务器上的条目、没接上 probeRemote：报检测失败，留着上次的版本", async () => {
    const t = setup();
    const id = "rt:codex@mch_x";
    t.put({ id, kind: "codex", source: "machine", launch: null, machineId: "mch_x", remote: { executable: null, configDir: null, readUserSettings: null }, status: { state: "ready", version: "0.169.0" } });
    await t.probe("eff_r3", id);
    expect(t.calls).toEqual([]);
    expect(t.sink.last).toMatchObject({ body: { payload: { status: { state: "error", version: "0.169.0" } } } });
  });

  it("Claude：调 C 块的检测，结果作为 runtime.probe_result 提交，时间由后台填", async () => {
    const seen: string[] = [];
    const t = setup({
      probeClaudeRuntime: async (d) => {
        seen.push(d.runtime.id);
        return READY;
      },
    });
    t.put({ id: CLAUDE_RUNTIME_ID, kind: "claude", launch: null, claude: { auth: "subscription", configDir: null, executable: null } });
    expect(await t.probe("eff_1", CLAUDE_RUNTIME_ID)).toEqual({});
    expect(seen).toEqual([CLAUDE_RUNTIME_ID]);
    expect(t.sink.commands).toHaveLength(1);
    expect(t.sink.last).toMatchObject({
      commandId: "cmd:rtprobe:eff_1",
      actor: "runtime",
      body: { type: "runtime.probe_result", payload: { runtimeId: CLAUDE_RUNTIME_ID, reason: "probe", status: { ...READY, probedAt: "2026-11-18T01:00:00.000Z" } } },
    });
  });

  it("ACP：检测时给一个私有临时目录，检测完删掉", async () => {
    let tmpRoot = "";
    let existedDuring = false;
    const t = setup({
      probeAcpRuntime: async (d) => {
        tmpRoot = d.tmpRoot;
        existedDuring = existsSync(d.tmpRoot);
        return READY;
      },
    });
    t.put({ id: "rt:acp:a" });
    await t.probe("eff_2", "rt:acp:a");
    expect(existedDuring).toBe(true);
    expect(tmpRoot.startsWith(join(t.paths.tmpDir, "runs"))).toBe(true);
    expect(existsSync(tmpRoot)).toBe(false);
    expect(t.sink.last?.body).toMatchObject({ type: "runtime.probe_result", payload: { runtimeId: "rt:acp:a", status: { state: "ready" } } });
  });

  it("检测出错：状态标成 error 写明原因，上一次的版本、模型不冲掉；临时目录照样删", async () => {
    let tmpRoot = "";
    const t = setup({
      probeAcpRuntime: async (d) => {
        tmpRoot = d.tmpRoot;
        throw new Error("spawn ENOENT");
      },
    });
    t.put({ id: "rt:acp:b", status: { state: "ready", version: "0.3.0", models: ["m1"] } });
    await t.probe("eff_3", "rt:acp:b");
    expect(existsSync(tmpRoot)).toBe(false);
    const status = (t.sink.last!.body.payload as { status: Record<string, unknown> }).status;
    expect(status).toMatchObject({ state: "error", version: "0.3.0", models: ["m1"], message: "检测失败：spawn ENOENT" });
  });

  it("rt:codex 走原来的 Codex 检测；条目已经删了的什么也不做", async () => {
    const t = setup();
    t.put({ id: CODEX_RUNTIME_ID, kind: "codex", launch: null });
    await t.probe("eff_4", CODEX_RUNTIME_ID);
    expect(t.calls).toEqual(["probeCodex"]);
    expect(await t.probe("eff_5", "rt:acp:gone")).toEqual({});
    expect(t.sink.commands).toEqual([]);
  });
});

describe("runtime.install 动作", () => {
  it("Claude：装 SDK，提交安装结果，通知重建驱动，接着检测", async () => {
    const t = setup({
      installClaudeSdk: async (_rt, d) => {
        await d.spawnInstall(d.npm.command, [...d.npm.args, "install"], { cwd: d.dataDir });
        return { ok: true, message: "装好了", sdkEntry: "/data/claude-sdk/1/sdk.mjs" };
      },
      probeClaudeRuntime: async () => READY,
    });
    t.put({ id: CLAUDE_RUNTIME_ID, kind: "claude", launch: null, claude: { auth: "api_key", configDir: null, executable: null } });
    await t.install("eff_6", CLAUDE_RUNTIME_ID);
    expect(bodies(t.sink.commands)).toEqual([
      ["cmd:rtinstall:eff_6", "runtime.install_result"],
      ["cmd:rtprobe:eff_6:after-install", "runtime.probe_result"],
    ]);
    expect(t.sink.commands[0]?.body.payload).toEqual({ runtimeId: CLAUDE_RUNTIME_ID, ok: true, message: "装好了", launch: null });
    expect(t.sdkInstalled).toEqual(["/data/claude-sdk/1/sdk.mjs"]);
    // 安装命令带上动作的中止信号（你停掉安装时 npm 一起停）；装之前先问一次 npm 的源；缓存在数据目录里（m6-spec 4.6）
    expect(t.spawns).toEqual([
      { command: "/node", args: ["/npm-cli.js", "--cache", t.cache, "config", "get", "registry"], signal: t.ctx.signal },
      { command: "/node", args: ["/npm-cli.js", "--cache", t.cache, "install"], signal: t.ctx.signal },
    ]);
  });

  it("npm 的源和代理（m6-spec 4.6）：第一次跑 npm 前问一次，记进日志；装失败时附在结果里；代理只记变量名", async () => {
    const logs: string[] = [];
    const t = setup(
      {
        installAcpRuntime: async (_rt, d) => {
          const a = await d.spawnInstall(d.npm.command, [...d.npm.args, "install", "x"], { cwd: d.dataDir });
          const b = await d.spawnInstall(d.npm.command, [...d.npm.args, "install", "y"], { cwd: d.dataDir });
          return { ok: false, message: `npm 退出码 ${String(a.code ?? b.code)}，装不上` };
        },
      },
      {
        logger: { info: (m) => logs.push(m), warn: (m) => logs.push(m) },
        installEnv: () => ({ PATH: "/bin", https_proxy: "http://user:secret@proxy:8080", NO_PROXY: "127.0.0.1" }),
      },
    );
    t.put({ id: "rt:acp:npmfail", source: "registry" });
    await t.install("eff_20", "rt:acp:npmfail");
    // 只问一次源
    expect(t.spawns.map((s) => s.args.slice(3).join(" "))).toEqual(["config get registry", "install x", "install y"]);
    const note = "npm 的源：https://registry.npmmirror.com/；代理：设了 https_proxy";
    expect(logs).toContain(`[安装 ${t.store.get("agentRuntimes", "rt:acp:npmfail")!.name}] ${note}`);
    expect(t.sink.last?.body.payload).toMatchObject({ ok: false, message: `npm 退出码 0，装不上\n${note}` });
    expect(JSON.stringify(logs)).not.toContain("secret");
  });

  it("npm 的源带用户名、口令、查询串（审查 R4）：进日志和安装结果之前去掉，保留路径", async () => {
    const logs: string[] = [];
    const t = setup(
      {
        installAcpRuntime: async (_rt, d) => {
          await d.spawnInstall(d.npm.command, [...d.npm.args, "install", "x"], { cwd: d.dataDir });
          return { ok: false, message: "装不上" };
        },
      },
      {
        logger: { info: (m) => logs.push(m), warn: (m) => logs.push(m) },
        spawnInstall: async (_c, args) =>
          args.includes("config")
            ? { code: 0, stdout: "https://bob:s3cret-pass@npm.corp.example:8443/repo/npm/?authToken=tok-xyz#frag\n", stderr: "" }
            : { code: 1, stdout: "", stderr: "" },
      },
    );
    t.put({ id: "rt:acp:cred", source: "registry" });
    await t.install("eff_22", "rt:acp:cred");
    const note = "npm 的源：https://npm.corp.example:8443/repo/npm/；代理：没有设";
    expect(logs.some((l) => l.endsWith(note))).toBe(true);
    expect(t.sink.last?.body.payload).toMatchObject({ ok: false, message: `装不上\n${note}` });
    const all = JSON.stringify([logs, t.sink.last?.body.payload]);
    for (const secret of ["bob", "s3cret-pass", "tok-xyz", "authToken", "frag"]) expect(all).not.toContain(secret);
  });

  it("registryForLog：网址去掉用户名、口令、查询串、片段；不是网址的照同样的规则去掉", () => {
    expect(registryForLog("https://registry.npmjs.org/")).toBe("https://registry.npmjs.org/");
    expect(registryForLog("https://u:p@r.example/a/b?x=1")).toBe("https://r.example/a/b");
    expect(registryForLog("https://only-user@r.example/")).toBe("https://r.example/");
    expect(registryForLog("//u:p@r.example/a?t=1")).toBe("//r.example/a");
    expect(registryForLog("undefined")).toBe("undefined");
  });

  it("不跑 npm 的安装（注册表的二进制包、uv）不问 npm 的源", async () => {
    const t = setup({
      installAcpRuntime: async (_rt, d) => {
        await d.spawnInstall("uv", ["tool", "install", "x"], { cwd: d.dataDir });
        return { ok: false, message: "uv 装不上" };
      },
    });
    t.put({ id: "rt:acp:uv", source: "registry" });
    await t.install("eff_21", "rt:acp:uv");
    expect(t.spawns.map((s) => s.command)).toEqual(["uv"]);
    expect(t.sink.last?.body.payload).toMatchObject({ ok: false, message: "uv 装不上" });
  });

  it("--cache 加在 npm 自己的参数后面；代理变量不分大小写，空的不算", () => {
    expect(withNpmCache({ command: "/node", args: ["/npm-cli.js"] }, "/d/npm-cache")).toEqual({ command: "/node", args: ["/npm-cli.js", "--cache", "/d/npm-cache"] });
    expect(withNpmCache({ command: "npm", args: [] }, "/d/npm-cache")).toEqual({ command: "npm", args: ["--cache", "/d/npm-cache"] });
    expect(npmCacheDir("/d")).toBe(join("/d", "npm-cache"));
    expect(proxyVarsSet({ HTTPS_PROXY: "http://p", http_proxy: "http://q", ALL_PROXY: " ", NO_PROXY: "x" })).toEqual(["HTTPS_PROXY", "http_proxy"]);
  });

  it("ACP：确认没有校验和的选择带给 B 块；装好的入口换进启动命令，按档位的设置留着", async () => {
    const got: (boolean | undefined)[] = [];
    const t = setup({
      installAcpRuntime: async (_rt, d) => {
        got.push(d.confirmNoChecksum);
        return { ok: true, message: "ok", launch: { command: "/data/acp/x/bin/agent", args: ["acp"] } };
      },
      probeAcpRuntime: async () => READY,
    });
    t.put({ id: "rt:acp:reg", source: "registry" });
    await t.install("eff_7", "rt:acp:reg", true);
    expect(got).toEqual([true]);
    expect(t.sink.commands[0]?.body.payload).toMatchObject({
      ok: true,
      launch: { command: "/data/acp/x/bin/agent", args: ["acp"], levels: { read_only: { modeId: "plan" } } },
    });
    expect(t.sink.commands[1]?.body.type).toBe("runtime.probe_result");
  });

  it("注册表的包没有校验和：结果带 needsChecksumConfirm（供 GET /runtimes/:id/install 读），不接着检测", async () => {
    const t = setup({
      installAcpRuntime: async (_rt, d) =>
        d.confirmNoChecksum ? { ok: true, message: "装好了" } : { ok: false, message: "这个包没有校验和，要你确认", needsChecksumConfirm: true },
      probeAcpRuntime: async () => READY,
    });
    t.put({ id: "rt:acp:nosum", source: "registry" });
    await t.install("eff_10", "rt:acp:nosum");
    expect(bodies(t.sink.commands)).toEqual([["cmd:rtinstall:eff_10", "runtime.install_result"]]);
    expect(t.installs).toEqual([["rt:acp:nosum", { ok: false, message: "这个包没有校验和，要你确认", needsChecksumConfirm: true, finishedAt: t.clock.now() }]]);
    await t.install("eff_11", "rt:acp:nosum", true);
    expect(t.installs[1]?.[1]).toMatchObject({ ok: true, needsChecksumConfirm: false });
    expect(t.sink.last?.body.type).toBe("runtime.probe_result");
  });

  it("安装出错：ok=false 带原文，不接着检测；Codex 不经 OpenDots 安装", async () => {
    const t = setup({
      installAcpRuntime: async () => {
        throw new Error("npm ERR! 404");
      },
    });
    t.put({ id: "rt:acp:bad" });
    await t.install("eff_8", "rt:acp:bad");
    expect(bodies(t.sink.commands)).toEqual([["cmd:rtinstall:eff_8", "runtime.install_result"]]);
    expect(t.sink.last?.body.payload).toEqual({ runtimeId: "rt:acp:bad", ok: false, message: "安装失败：npm ERR! 404", launch: null });

    t.put({ id: CODEX_RUNTIME_ID, kind: "codex", launch: null });
    await t.install("eff_9", CODEX_RUNTIME_ID);
    expect(t.sink.last?.body.payload).toMatchObject({ runtimeId: CODEX_RUNTIME_ID, ok: false });
  });
});

describe("辅助函数", () => {
  it("probeFailureStatus、codexRuntimeStatus", () => {
    expect(probeFailureStatus(null, "坏了")).toEqual({
      state: "error",
      version: null,
      versionMessage: null,
      models: [],
      efforts: [],
      supportedLevels: [],
      capabilities: null,
      message: "坏了",
    });
    const base = { version: "0.169.0", loggedIn: true, models: ["gpt-5"], message: null, windowsSandbox: null };
    expect(codexRuntimeStatus(base, null)).toMatchObject({ state: "ready", supportedLevels: ["read_only", "workspace_write", "full_access"] });
    expect(codexRuntimeStatus({ ...base, loggedIn: false }, null).state).toBe("needs_auth");
    expect(codexRuntimeStatus({ ...base, version: null }, null).state).toBe("not_installed");
  });

  it("defaultNpmCommand：node 旁边有 npm-cli.js 就用它，没有用 PATH 里的", () => {
    const root = mkdtempSync(join(tmpdir(), "od-npm-"));
    const bin = join(root, "bin");
    mkdirSync(join(root, "lib", "node_modules", "npm", "bin"), { recursive: true });
    writeFileSync(join(root, "lib", "node_modules", "npm", "bin", "npm-cli.js"), "");
    expect(defaultNpmCommand(join(bin, "node"), "linux")).toEqual({ command: join(bin, "node"), args: [join(bin, "..", "lib", "node_modules", "npm", "bin", "npm-cli.js")] });
    const empty = mkdtempSync(join(tmpdir(), "od-npm-empty-"));
    expect(defaultNpmCommand(join(empty, "bin", "node"), "linux")).toEqual({ command: "npm", args: [] });
    expect(defaultNpmCommand(join(empty, "node.exe"), "win32")).toEqual({ command: "npm.cmd", args: [] });
  });

  it("findClaudeSdk（后台用的那一份）：取版本号最大的一份；装到一半的 .staging-…、换下来的 .old-… 不认", () => {
    const find = defaultRuntimeBindings.findClaudeSdk;
    const data = mkdtempSync(join(tmpdir(), "od-sdk-"));
    const sdkDir = (v: string) => join(data, "claude-sdk", v, "node_modules", "@anthropic-ai", "claude-agent-sdk");
    expect(find(data)).toBeNull();
    // 只剩暂存目录、旧目录（里面有入口文件）时也当没装
    for (const v of [".staging-9.9.9-abcd1234", ".old-9.9.8-abcd1234"]) {
      mkdirSync(sdkDir(v), { recursive: true });
      writeFileSync(join(sdkDir(v), "sdk.mjs"), "");
    }
    expect(find(data)).toBeNull();
    for (const v of ["0.9.0", "0.10.2", "0.10.10"]) {
      mkdirSync(sdkDir(v), { recursive: true });
      if (v !== "0.10.10") writeFileSync(join(sdkDir(v), "sdk.mjs"), "");
    }
    // 0.10.10 没有入口文件（没装完），用下一个
    expect(find(data)).toBe(join(sdkDir("0.10.2"), "sdk.mjs"));
  });
});
