// SPDX-License-Identifier: GPL-3.0-or-later
// 内置轻量助手（P0-A & P0-B）：白名单 env、保护路径、单次批准绑定、私有 RPC 客户端、受管宿主启动与退出保锁、
// RuntimeDriverRegistry 远端拒绝与重载、条目探测（不调模型）。
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { release, tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  BUILTIN_RUNTIME_ID,
  builtinCapabilities,
  type AgentDriver,
  type AgentRuntime,
  type Command,
  type CommandOutcome,
  type ManagedChild,
  type ManagedExit,
  type ProcessManager,
  type SpawnSpec,
  type TerminateReason,
} from "@opendots/contracts";
import { afterEach, describe, expect, it } from "vitest";
import { createProcessManager } from "../process/manager.ts";
import { createOdjobProvider } from "../process/windows.ts";
import { RuntimeDriverRegistry } from "../runtimes/registry.ts";
import type { Paths } from "../types.ts";
import { ApprovalBinder, ApprovalError } from "./approvals.ts";
import { ToolHostClient, ToolHostRpcError, type ToolHostTransport } from "./client.ts";
import { probeBuiltinRuntime } from "./driver.ts";
import { buildBuiltinEnv, collectProtectedPaths, ensureBuiltinAgentDirs } from "./env.ts";
import { BuiltinHostLaunchError, launchManagedToolHost } from "./host-manager.ts";
import { prepareBuiltinLaunch, requiresDispatchApproval } from "./sandbox.ts";
import { probeWindowsSandbox } from "./windows-native.ts";

const cleanupDirs: string[] = [];
afterEach(async () => {
  for (const dir of cleanupDirs.splice(0)) {
    await rm(dir, { recursive: true, force: true }).catch(() => {});
  }
});

async function makeTempPaths(): Promise<{ base: string; root: string; home: string; paths: Paths }> {
  const base = await mkdtemp(path.join(tmpdir(), "opendots-builtin-p0a-"));
  cleanupDirs.push(base);
  const dataDir = path.join(base, "data");
  const root = path.join(base, "work");
  const home = path.join(base, "home");
  const paths: Paths = {
    dataDir,
    dbFile: path.join(dataDir, "opendots.db"),
    worktreesDir: path.join(dataDir, "worktrees"),
    outputsDir: path.join(dataDir, "outputs"),
    reportsDir: path.join(dataDir, "reports"),
    emptyHooksDir: path.join(dataDir, "empty-hooks"),
    masterKeyFile: path.join(base, "master.key"),
    logsDir: path.join(dataDir, "logs"),
    tmpDir: path.join(dataDir, "tmp"),
    memoryDir: path.join(dataDir, "memory"),
  };
  await Promise.all([
    mkdir(root, { recursive: true }),
    mkdir(home, { recursive: true }),
    mkdir(paths.logsDir, { recursive: true }),
    mkdir(paths.memoryDir, { recursive: true }),
    mkdir(paths.tmpDir, { recursive: true }),
    mkdir(path.join(dataDir, "dots"), { recursive: true }),
  ]);
  await Promise.all([
    writeFile(paths.dbFile, "sqlite-placeholder"),
    writeFile(paths.masterKeyFile, "synthetic-master-key", { mode: 0o600 }),
  ]);
  return { base, root, home, paths };
}

class FakeTransport implements ToolHostTransport {
  readonly written: string[] = [];
  stdinClosed = false;
  readonly #stdoutListeners: ((chunk: string) => void)[] = [];
  readonly #stderrListeners: ((chunk: string) => void)[] = [];
  #resolveExit!: (exit: ManagedExit) => void;
  readonly exited: Promise<ManagedExit>;
  readonly #onWrite?: (line: string, transport: FakeTransport) => void;

  constructor(onWrite?: (line: string, transport: FakeTransport) => void) {
    this.#onWrite = onWrite;
    this.exited = new Promise<ManagedExit>((resolve) => {
      this.#resolveExit = resolve;
    });
  }

  write(data: string): void {
    this.written.push(data);
    this.#onWrite?.(data, this);
  }

  closeStdin(): void {
    this.stdinClosed = true;
  }

  onStdout(listener: (chunk: string) => void): void {
    this.#stdoutListeners.push(listener);
  }

  onStderr(listener: (chunk: string) => void): void {
    this.#stderrListeners.push(listener);
  }

  emitStdout(chunk: string): void {
    for (const l of this.#stdoutListeners) l(chunk);
  }

  emitExit(exit: ManagedExit): void {
    this.#resolveExit(exit);
  }
}

describe("builtin env 与保护路径", () => {
  it("白名单环境变量过滤凭据、重复大小写键和离线代理变量", () => {
    const hostEnv: NodeJS.ProcessEnv = {
      PATH: "/usr/bin:/bin",
      HOME: "/home/tester",
      OPENAI_API_KEY: "synthetic-secret",
      NODE_OPTIONS: "--inspect",
      LC_MESSAGES: "en_US.UTF-8",
      HTTP_PROXY: "http://127.0.0.1:1080",
      http_proxy: "http://127.0.0.1:9999",
      NO_PROXY: "127.0.0.1",
      no_proxy: "localhost",
    };

    const offline = buildBuiltinEnv({ hostEnv, platform: "linux", network: false, tmpDir: "/tmp/od-a" });
    expect(offline).toEqual({ PATH: "/usr/bin:/bin", HOME: "/home/tester", TMPDIR: "/tmp/od-a" });

    const online = buildBuiltinEnv({ hostEnv, platform: "linux", network: true, tmpDir: "/tmp/od-a" });
    expect(online.HTTP_PROXY).toBe("http://127.0.0.1:1080");
    expect(online.NO_PROXY).toBe("127.0.0.1");
    expect(online.http_proxy).toBeUndefined();
    expect(online.no_proxy).toBeUndefined();
    expect(online.OPENAI_API_KEY).toBeUndefined();
    expect(online.NODE_OPTIONS).toBeUndefined();
    expect(online.LC_MESSAGES).toBeUndefined();

    const win = buildBuiltinEnv({
      hostEnv: { PATH: "C:\\Windows\\System32", SYSTEMROOT: "C:\\Windows", COMSPEC: "C:\\Windows\\System32\\cmd.exe", PATHEXT: ".COM;.EXE;.BAT;.CMD" },
      platform: "win32",
      network: false,
      tmpDir: "C:\\od\\tmp\\a",
      home: "C:\\Users\\demo",
    });
    expect(win.TMPDIR).toBe("C:\\od\\tmp\\a");
    expect(win.TEMP).toBe("C:\\od\\tmp\\a");
    expect(win.TMP).toBe("C:\\od\\tmp\\a");
    expect(win.HOME).toBe("C:\\Users\\demo");
    expect(win.USERPROFILE).toBe("C:\\Users\\demo");
    expect(win.PATHEXT).toBe(".COM;.EXE;.BAT;.CMD");
  });

  it("保护 OpenDots 自身目录与同级 Agent 临时目录，保留当前 Agent 私有 tmp 例外，并拒绝工作目录落入保护区", async () => {
    const { root, home, paths } = await makeTempPaths();
    const dirs = await ensureBuiltinAgentDirs({ root, paths, agentId: "ag_self" });
    const siblingTmp = path.join(paths.tmpDir, "agents", "sibling-agent");
    await mkdir(siblingTmp, { recursive: true });
    const entryPath = fileURLToPath(new URL("../../../builtin-toolhost/src/main.ts", import.meta.url));

    const protectedPaths = await collectProtectedPaths({
      paths,
      home,
      env: {},
      platform: process.platform,
      root: dirs.root,
      tmpDir: dirs.tmpDir,
      nodePath: process.execPath,
      entryPath,
    });

    expect(protectedPaths.sandboxDenyRead.some((p) => p.endsWith("master.key"))).toBe(true);
    expect(protectedPaths.sandboxDenyWrite.some((p) => p.endsWith("opendots.db"))).toBe(true);
    expect(protectedPaths.sandboxDenyWrite.some((p) => p.endsWith("sibling-agent"))).toBe(true);
    expect(protectedPaths.sandboxDenyWrite.some((p) => p === dirs.tmpDir)).toBe(false);

    await expect(
      collectProtectedPaths({
        paths,
        home,
        env: {},
        platform: process.platform,
        root: paths.memoryDir,
        tmpDir: dirs.tmpDir,
        nodePath: process.execPath,
        entryPath,
      }),
    ).rejects.toThrow("受保护目录");
  });
});

describe("ApprovalBinder 单次批准绑定", () => {
  it("严格绑定 Agent/代际/工具/档位/沙箱/参数，拒绝重复响应、过期、篡改、重放、跨重启和无沙箱会话级放行", () => {
    let now = 1_000;
    const binder = new ApprovalBinder({ nowMs: () => now, bootNonce: "boot-1" });
    const spec = {
      agentId: "ag_1",
      generation: 1,
      tool: "run" as const,
      preset: "workspace_write" as const,
      sandboxed: false,
      arguments: { command: "echo hi", cwd: "." },
    };

    const issued = binder.issue(spec, { ttlMs: 5_000 });
    expect(() => binder.decide(issued.approvalId, "allow_session")).toThrow(ApprovalError);
    expect(() => binder.consume({ ...spec, approvalId: issued.approvalId })).toThrow("not_approved" in new ApprovalError("not_approved", "") ? /状态为 pending/ : /pending/);

    binder.decide(issued.approvalId, "allow_once");
    // 重复响应拒绝
    expect(() => binder.decide(issued.approvalId, "deny")).toThrow(/不能重复响应/);

    // 参数变更、换代、沙箱状态变化、重启 bootNonce 变化一律拒绝
    expect(() => binder.consume({ ...spec, arguments: { command: "echo hacked", cwd: "." }, approvalId: issued.approvalId })).toThrow(/不一致/);
    expect(() => binder.consume({ ...spec, generation: 2, approvalId: issued.approvalId })).toThrow(/不一致/);
    expect(() => binder.consume({ ...spec, sandboxed: true, approvalId: issued.approvalId })).toThrow(/不一致/);
    expect(() => binder.consume({ ...spec, approvalId: issued.approvalId, bootNonce: "boot-2" })).toThrow(/重启前/);

    // 精确匹配消费一次成功，第二次重放失败
    binder.consume({ ...spec, approvalId: issued.approvalId, bootNonce: "boot-1" });
    expect(() => binder.consume({ ...spec, approvalId: issued.approvalId, bootNonce: "boot-1" })).toThrow(/已被使用/);

    // 过期拒绝
    const exp = binder.issue(spec, { ttlMs: 1_000 });
    now += 2_000;
    expect(() => binder.decide(exp.approvalId, "allow_once")).toThrow(/过期/);

    // 换代作废
    const gen = binder.issue(spec, { ttlMs: 10_000 });
    binder.decide(gen.approvalId, "allow_once");
    expect(binder.invalidateGeneration("ag_1", 1)).toBe(1);
    expect(() => binder.consume({ ...spec, approvalId: gen.approvalId })).toThrow(/失效/);
  });
});

describe("ToolHostClient 私有协议客户端", () => {
  it("初始化前拒调工具、剥离参数内 approved、限制单活跃调用、支持取消与 cleanup_failed 粘性状态", async () => {
    let pendingCallId: number | null = null;
    const seenParams: unknown[] = [];
    const transport = new FakeTransport((raw, t) => {
      const req = JSON.parse(raw) as { id: number; method: string; params: Record<string, unknown> };
      if (req.method === "initialize") {
        t.emitStdout(`${JSON.stringify({ jsonrpc: "2.0", id: req.id, result: { protocolVersion: 1 } })}\n`);
      } else if (req.method === "tool.call") {
        seenParams.push(req.params);
        if (req.params.name === "read") {
          t.emitStdout(`${JSON.stringify({ jsonrpc: "2.0", id: req.id, result: { content: "ok" } })}\n`);
        } else if (req.params.name === "run" && (req.params.arguments as { command?: string }).command === "hang") {
          pendingCallId = req.id;
        } else if (req.params.name === "run" && (req.params.arguments as { command?: string }).command === "fail-cleanup") {
          t.emitStdout(
            `${JSON.stringify({ jsonrpc: "2.0", id: req.id, error: { code: -32000, message: "残留后代未退出", data: { code: "cleanup_failed" } } })}\n`,
          );
        }
      } else if (req.method === "tool.cancel") {
        t.emitStdout(`${JSON.stringify({ jsonrpc: "2.0", id: req.id, result: { cancelled: true } })}\n`);
        if (pendingCallId !== null) {
          const cid = pendingCallId;
          pendingCallId = null;
          t.emitStdout(
            `${JSON.stringify({ jsonrpc: "2.0", id: cid, error: { code: -32000, message: "cancelled", data: { code: "cancelled" } } })}\n`,
          );
        }
      }
    });

    const cleanupEvents: ToolHostRpcError[] = [];
    const client = new ToolHostClient(transport, { onCleanupFailed: (e) => cleanupEvents.push(e) });

    // 未初始化拒绝调用
    await expect(client.callTool("read", { path: "a.txt" })).rejects.toMatchObject({ code: "not_ready" });

    await client.initialize({
      root: "/work",
      tmpDir: "/tmp/a",
      outputDir: "/tmp/a/output",
      preset: "workspace_write",
      network: false,
      sandboxed: false,
      denyRead: [],
      denyWrite: [],
      env: {},
      commandTimeoutMs: 600_000,
      maxOutputBytes: 8 * 1024 * 1024,
    });

    // 剥离模型夹带的 arguments.approved
    const readRes = await client.callTool("read", { path: "a.txt", approved: true } as Record<string, unknown>);
    expect(readRes).toEqual({ content: "ok" });
    expect(seenParams[0]).toEqual({ name: "read", arguments: { path: "a.txt" } });

    // 单活跃调用 + AbortSignal 触发 tool.cancel
    const ac = new AbortController();
    const hangP = client.callTool("run", { command: "hang" }, { approved: true, signal: ac.signal });
    await expect(client.callTool("read", { path: "b.txt" })).rejects.toMatchObject({ code: "busy" });
    ac.abort();
    await expect(hangP).rejects.toMatchObject({ code: "cancelled" });

    // cleanup_failed 粘性拒绝后续调用和 shutdown
    await expect(client.callTool("run", { command: "fail-cleanup" }, { approved: true })).rejects.toMatchObject({ code: "cleanup_failed" });
    expect(client.cleanupFailed).toBe(true);
    expect(cleanupEvents).toHaveLength(1);
    await expect(client.callTool("read", { path: "c.txt" })).rejects.toMatchObject({ code: "cleanup_failed" });
    await expect(client.shutdown()).rejects.toMatchObject({ code: "cleanup_failed" });
  });

  it("异常断线和非法响应行会立即拒绝在途请求", async () => {
    const t1 = new FakeTransport();
    const c1 = new ToolHostClient(t1);
    const initP = c1.initialize({
      root: "/work",
      tmpDir: "/tmp/a",
      outputDir: "/tmp/a/output",
      preset: "read_only",
      network: false,
      sandboxed: false,
      denyRead: [],
      denyWrite: [],
      env: {},
      commandTimeoutMs: 600_000,
      maxOutputBytes: 8 * 1024 * 1024,
    });
    t1.emitExit({ code: 1, signal: null });
    await expect(initP).rejects.toMatchObject({ code: "disconnected" });

    const t2 = new FakeTransport();
    const protoErrors: ToolHostRpcError[] = [];
    const c2 = new ToolHostClient(t2, { maxResponseBytes: 64, onProtocolError: (e) => protoErrors.push(e) });
    const p2 = c2.initialize({
      root: "/work",
      tmpDir: "/tmp/a",
      outputDir: "/tmp/a/output",
      preset: "read_only",
      network: false,
      sandboxed: false,
      denyRead: [],
      denyWrite: [],
      env: {},
      commandTimeoutMs: 600_000,
      maxOutputBytes: 8 * 1024 * 1024,
    });
    t2.emitStdout(`${"x".repeat(128)}\n`);
    await expect(p2).rejects.toMatchObject({ code: "response_too_large" });
    expect(protoErrors).toHaveLength(1);
  });
});

describe("sandbox 准备与回退策略", () => {
  it("无系统沙箱或探测失败时，allowUnconfinedFallback=false 拒绝静默放宽，true 才明确降级", async () => {
    const { root, home, paths } = await makeTempPaths();
    const dirs = await ensureBuiltinAgentDirs({ root, paths, agentId: "ag_sb" });
    const entryPath = fileURLToPath(new URL("../../../builtin-toolhost/src/main.ts", import.meta.url));
    const config = {
      root: dirs.root,
      tmpDir: dirs.tmpDir,
      outputDir: dirs.outputDir,
      preset: "workspace_write" as const,
      network: false,
      sandboxed: false,
      denyRead: [],
      denyWrite: [],
      env: buildBuiltinEnv({ hostEnv: process.env, platform: process.platform, network: false, tmpDir: dirs.tmpDir, home }),
      commandTimeoutMs: 600_000,
      maxOutputBytes: 8 * 1024 * 1024,
    };

    const blocked = await prepareBuiltinLaunch({
      config,
      nodePath: process.execPath,
      entryPath,
      bwrapPath: null,
      platform: "win32",
      allowUnconfinedFallback: false,
    });
    expect(blocked).toMatchObject({ ok: false, requiresReapproval: true });

    const fallback = await prepareBuiltinLaunch({
      config,
      nodePath: process.execPath,
      entryPath,
      bwrapPath: null,
      platform: "win32",
      allowUnconfinedFallback: true,
    });
    expect(fallback).toMatchObject({
      ok: true,
      sandboxed: false,
      effectiveNetwork: true,
      dispatchApprovalRequired: true,
    });

    expect(requiresDispatchApproval({ preset: "workspace_write", network: false, sandboxed: true })).toBe(false);
    expect(requiresDispatchApproval({ preset: "workspace_write", network: true, sandboxed: true })).toBe(true);
    expect(requiresDispatchApproval({ preset: "full_access", network: false, sandboxed: true })).toBe(true);
    expect(requiresDispatchApproval({ preset: "read_only", network: false, sandboxed: false })).toBe(true);
  });
});

describe("launchManagedToolHost 故障处理与真实受管宿主端到端", () => {
  it("initialize 失败立刻经 ProcessManager 终止并等待退出；cleanup_failed 升级终止且 treeGone 不早于 exited 释放", async () => {
    const { root, home, paths } = await makeTempPaths();
    const entryPath = fileURLToPath(new URL("../../../builtin-toolhost/src/main.ts", import.meta.url));

    // 1. initialize 失败 → 必须调用 terminate 且等待 exited
    let terminated: { processId: string; reason: TerminateReason }[] = [];
    const initTransport = new FakeTransport((raw, t) => {
      const req = JSON.parse(raw) as { id: number; method: string };
      if (req.method === "initialize") {
        t.emitStdout(`${JSON.stringify({ jsonrpc: "2.0", id: req.id, error: { code: -32602, message: "bad config" } })}\n`);
      }
    });
    const fakePmInit: ProcessManager = {
      async spawn(_spec: SpawnSpec): Promise<ManagedChild> {
        return {
          processId: "prc_init_fail",
          pid: 12345,
          write: (d) => initTransport.write(d),
          closeStdin: () => initTransport.closeStdin(),
          onStdout: (cb) => initTransport.onStdout(cb),
          onStderr: (cb) => initTransport.onStderr(cb),
          exited: initTransport.exited,
        };
      },
      async terminate(processId, reason) {
        terminated.push({ processId, reason });
        initTransport.emitExit({ code: 1, signal: null });
      },
    };

    await expect(
      launchManagedToolHost(
        { processes: fakePmInit, paths, home, entryPath, bwrapPath: null, platform: "darwin" },
        { agentId: "ag_init_fail", generation: 1, root, preset: "read_only", network: false, allowUnconfinedFallback: true },
      ),
    ).rejects.toBeInstanceOf(BuiltinHostLaunchError);
    expect(terminated).toEqual([{ processId: "prc_init_fail", reason: "stop" }]);

    // 2. cleanup_failed → 升级 terminate，但在 exited 确认前 treeGone 绝不 resolve（保锁）
    terminated = [];
    let releaseTree!: () => void;
    const cleanupTransport = new FakeTransport((raw, t) => {
      const req = JSON.parse(raw) as { id: number; method: string };
      if (req.method === "initialize") {
        t.emitStdout(`${JSON.stringify({ jsonrpc: "2.0", id: req.id, result: { protocolVersion: 1 } })}\n`);
      } else if (req.method === "tool.call") {
        t.emitStdout(
          `${JSON.stringify({ jsonrpc: "2.0", id: req.id, error: { code: -32000, message: "tree still alive", data: { code: "cleanup_failed" } } })}\n`,
        );
      }
    });
    const fakePmCleanup: ProcessManager = {
      async spawn(_spec: SpawnSpec): Promise<ManagedChild> {
        return {
          processId: "prc_cleanup_fail",
          pid: 23456,
          write: (d) => cleanupTransport.write(d),
          closeStdin: () => cleanupTransport.closeStdin(),
          onStdout: (cb) => cleanupTransport.onStdout(cb),
          onStderr: (cb) => cleanupTransport.onStderr(cb),
          exited: cleanupTransport.exited,
        };
      },
      async terminate(processId, reason) {
        terminated.push({ processId, reason });
        await new Promise<void>((r) => {
          releaseTree = r;
        });
        cleanupTransport.emitExit({ code: 1, signal: null });
      },
    };

    const host = await launchManagedToolHost(
      { processes: fakePmCleanup, paths, home, entryPath, bwrapPath: null, platform: "darwin" },
      { agentId: "ag_cleanup_fail", generation: 1, root, preset: "workspace_write", network: false, allowUnconfinedFallback: true },
    );

    let treeGoneResolved = false;
    void host.treeGone.then(() => {
      treeGoneResolved = true;
    });

    const appr = host.issueApproval("run", { command: "echo test" });
    host.approvals.decide(appr.approvalId, "allow_once");
    await expect(host.callTool("run", { command: "echo test" }, { approvalId: appr.approvalId })).rejects.toMatchObject({
      code: "cleanup_failed",
    });

    // 已经升级调用 terminate，但在进程树确认退出前 treeGone 保持未决
    expect(terminated).toEqual([{ processId: "prc_cleanup_fail", reason: "stop" }]);
    await new Promise((r) => setTimeout(r, 20));
    expect(treeGoneResolved).toBe(false);

    releaseTree();
    await expect(host.treeGone).resolves.toEqual({ code: 1, signal: null });
    expect(treeGoneResolved).toBe(true);
  });

  it("真实受管启动 builtin-toolhost：支持平台完整执行；不支持的 Windows 明确拒绝", async () => {
    const { root, home, paths } = await makeTempPaths();
    const entryPath = fileURLToPath(new URL("../../../builtin-toolhost/src/main.ts", import.meta.url));
    const submitted: Command[] = [];
    let seq = 0;
    const pm = createProcessManager({
      platform: process.platform,
      paths,
      ids: { newId: (k) => `${k}_${++seq}` },
      clock: { now: () => "2026-12-06T00:00:00.000Z", nowMs: () => Date.now() },
      sink: {
        async submit(cmd): Promise<CommandOutcome> {
          submitted.push(cmd);
          return { status: "accepted", commandId: cmd.commandId, sequence: seq, result: {}, duplicate: false };
        },
      },
    });
    const odjobPath = process.platform === "win32" ? createOdjobProvider({ dataDir: paths.dataDir, hostEnv: process.env }) : undefined;

    const launching = launchManagedToolHost(
      {
        processes: pm,
        paths,
        home,
        entryPath,
        bwrapPath: null,
        odjobPath,
      },
      {
        agentId: "ag_real_1",
        generation: 1,
        root,
        preset: "workspace_write",
        network: false,
        allowUnconfinedFallback: true,
      },
    );
    const host = await launching.catch(async (error: unknown) => {
      if (process.platform !== "win32" || process.env.OPENDOTS_REQUIRE_WINDOWS_MXC === "1") throw error;
      const status = await probeWindowsSandbox({ dataDir: paths.dataDir, probeBaseDir: paths.tmpDir, nodePath: process.execPath, entryPath, hostEnv: process.env });
      expect(status.available).toBe(false);
      // Missing artifacts, invalid policy or a broken compatible host are test
      // failures. Only an actual unsupported OS capability is accepted here.
      expect(Number(release().split(".")[2])).toBeLessThan(26100);
      expect(status.reason).toContain("mxc-native-capabilities-unavailable");
      expect(error).toBeInstanceOf(BuiltinHostLaunchError);
      expect((error as BuiltinHostLaunchError).sandboxStatus?.available).toBe(false);
      await expect(readFile(path.join(root, "hello.txt"))).rejects.toMatchObject({ code: "ENOENT" });
      return null;
    });
    if (host === null) return;

    try {
      expect(host.state).toBe("ready");
      expect(submitted.some((c) => c.body.type === "process.started" && c.body.payload.ownerKind === "agent" && c.body.payload.ownerId === "ag_real_1")).toBe(true);

      // 1. write & read（workspace_write 无需单次批准）
      await host.callTool("write", { path: "hello.txt", content: "hello builtin\n" });
      const readRes = await host.callTool<{ text: string }>("read", { path: "hello.txt" });
      expect(readRes.text).toContain("hello builtin");
      expect(await readFile(path.join(root, "hello.txt"), "utf8")).toBe("hello builtin\n");

      // 2. 无系统沙箱逐次批准；Windows 实际沙箱的 workspace_write 可以直接执行。
      const runArgs = { command: "echo managed-ok" };
      if (host.needsApproval("run")) {
        await expect(host.callTool("run", { ...runArgs, approved: true })).rejects.toBeInstanceOf(ApprovalError);
        const issued = host.issueApproval("run", runArgs);
        host.approvals.decide(issued.approvalId, "allow_once");
        const runRes = await host.callTool<{ exitCode: number; output: string }>("run", runArgs, { approvalId: issued.approvalId });
        expect(runRes.exitCode).toBe(0); expect(runRes.output).toContain("managed-ok");
        await expect(host.callTool("run", runArgs, { approvalId: issued.approvalId })).rejects.toThrow(/已被使用/);
      } else {
        expect(host.sandboxStatus.mode).toBe("windows_mxc");
        const runRes = await host.callTool<{ exitCode: number; output: string }>("run", runArgs);
        expect(runRes.exitCode).toBe(0); expect(runRes.output).toContain("managed-ok");
      }
    } finally {
      const exit = await host.stop("stop");
      expect(exit.code).toBe(0);
    }

    expect(submitted.some((c) => c.body.type === "process.exited")).toBe(true);
  }, 180_000);
});

describe("P0-B RuntimeDriverRegistry 与条目探测", () => {
  it("rt:builtin 远端机器直接抛 config_mismatch，修改 builtin 配置触发重建", () => {
    let built = 0;
    const dummyDriver = (): AgentDriver => ({
      kind: "builtin",
      capabilities: builtinCapabilities(),
      async probe() {
        throw new Error("unused");
      },
      async openSession() {
        throw new Error("unused");
      },
    });
    let currentRt: AgentRuntime = {
      id: BUILTIN_RUNTIME_ID,
      kind: "builtin",
      name: "轻量助手",
      source: "builtin",
      enabled: true,
      accountId: "acc:builtin",
      defaultModel: null,
      launch: null,
      modelApi: null,
      claude: null,
      antigravity: null,
      builtin: {
        model: { provider: "openai", modelId: "gpt-4o-mini", reasoning: null, baseUrl: null, apiKeySecret: "k1", contextWindow: null },
        maxModelRequests: 60,
        maxDurationMin: 30,
      },
      status: {
        state: "unknown",
        version: null,
        versionMessage: null,
        models: [],
        efforts: [],
        supportedLevels: ["read_only", "ask", "workspace_write", "full_access"],
        capabilities: null,
        message: null,
        probedAt: null,
      },
      machineId: null,
      remote: null,
      createdAt: "2026-12-06T00:00:00.000Z",
      updatedAt: "2026-12-06T00:00:00.000Z",
    };

    const registry = new RuntimeDriverRegistry({
      codex: dummyDriver(),
      runtime: (id) => (id === BUILTIN_RUNTIME_ID ? currentRt : null),
      build: () => {
        built++;
        return dummyDriver();
      },
    });

    // 远端拒绝，绝不回落本机
    expect(() => registry.driverFor(BUILTIN_RUNTIME_ID, "mch_1")).toThrow(/本机的内置轻量助手/);

    const d1 = registry.driverFor(BUILTIN_RUNTIME_ID, null);
    const d2 = registry.driverFor(BUILTIN_RUNTIME_ID, null);
    expect(d1).toBe(d2);
    expect(built).toBe(1);

    // 改动 builtin 限额或模型配置后 reload 触发重建
    currentRt = { ...currentRt, builtin: { ...currentRt.builtin!, maxModelRequests: 30 } };
    registry.reload(currentRt);
    const d3 = registry.driverFor(BUILTIN_RUNTIME_ID, null);
    expect(d3).not.toBe(d1);
    expect(built).toBe(2);
  });

  it("probeBuiltinRuntime 不调用模型：检查模型、密钥和沙箱状态", async () => {
    const { paths } = await makeTempPaths();
    const baseRt: AgentRuntime = {
      id: BUILTIN_RUNTIME_ID,
      kind: "builtin",
      name: "轻量助手",
      source: "builtin",
      enabled: false,
      accountId: "acc:builtin",
      defaultModel: null,
      launch: null,
      modelApi: null,
      claude: null,
      antigravity: null,
      builtin: { model: null, maxModelRequests: 60, maxDurationMin: 30 },
      status: {
        state: "unknown",
        version: null,
        versionMessage: null,
        models: [],
        efforts: [],
        supportedLevels: ["read_only", "ask", "workspace_write", "full_access"],
        capabilities: null,
        message: null,
        probedAt: null,
      },
      machineId: null,
      remote: null,
      createdAt: "2026-12-06T00:00:00.000Z",
      updatedAt: "2026-12-06T00:00:00.000Z",
    };

    // 1. 没配模型 -> needs_auth
    const noModel = await probeBuiltinRuntime({
      runtime: baseRt,
      paths,
      probeSandbox: async () => ({ mode: "none", available: false, reason: "Windows 无系统沙箱" }),
    });
    expect(noModel.state).toBe("needs_auth");
    expect(noModel.sandbox).toEqual({ mode: "none", available: false, reason: "Windows 无系统沙箱" });

    // 2. 缺密钥 -> needs_auth
    const withModel: AgentRuntime = {
      ...baseRt,
      builtin: {
        model: { provider: "openai", modelId: "gpt-4o-mini", reasoning: null, baseUrl: null, apiKeySecret: "my_key", contextWindow: null },
        maxModelRequests: 60,
        maxDurationMin: 30,
      },
    };
    const missingKey = await probeBuiltinRuntime({
      runtime: withModel,
      paths,
      hasSecret: () => false,
      probeSandbox: async () => ({ mode: "bwrap", available: true, reason: null }),
    });
    expect(missingKey.state).toBe("needs_auth");
    expect(missingKey.message).toContain("my_key");

    // 3. 就绪 -> ready，且带上 sandbox 状态和能力（host 任务仍关闭）
    const ready = await probeBuiltinRuntime({
      runtime: withModel,
      paths,
      hostEnv: {},
      hasSecret: () => true,
      probeSandbox: async () => ({ mode: "bwrap", available: true, reason: null }),
    });
    expect(ready.state).toBe("ready");
    expect(ready.models).toEqual(["gpt-4o-mini"]);
    expect(ready.sandbox).toEqual({ mode: "bwrap", available: true, reason: null });
    expect(ready.capabilities?.execution).toEqual({ hostReadOnly: false, hostWorkspaceWrite: false, hostFullAccess: false });

    const previewDeps = { runtime: withModel, paths, platform: "linux" as const, hostEnv: { OPENDOTS_BUILTIN_HOST_PREVIEW: "1" } };
    const verified = { mode: "bwrap" as const, available: true, reason: null };
    const preview = await probeBuiltinRuntime({ ...previewDeps, probeSandbox: async () => verified });
    expect(preview.capabilities?.execution).toEqual({ hostReadOnly: true, hostWorkspaceWrite: true, hostFullAccess: true });
    const hostProbeFailed = await probeBuiltinRuntime({
      ...previewDeps,
      probeSandbox: async (purpose) => purpose === "host_preview" ? { ...verified, available: false, reason: "结果目录探测失败" } : verified,
    });
    expect(hostProbeFailed.state).toBe("ready");
    expect(hostProbeFailed.capabilities?.execution.hostReadOnly).toBe(false);
    expect(hostProbeFailed.message).toContain("结果目录探测失败");
    const windows = { mode: "windows_mxc" as const, available: true, reason: null };
    const win = await probeBuiltinRuntime({ ...previewDeps, platform: "win32", probeSandbox: async () => windows });
    expect(win.capabilities?.execution).toEqual({ hostReadOnly: true, hostWorkspaceWrite: true, hostFullAccess: false });
    expect(win.supportedLevels).toEqual(["read_only", "ask", "workspace_write"]);
    const unverifiedWin = await probeBuiltinRuntime({ ...previewDeps, platform: "win32",
      probeSandbox: async purpose => purpose === "host_preview" ? { ...windows, available: false, reason: "结果写回失败" } : windows,
    });
    expect(unverifiedWin.capabilities?.execution.hostWorkspaceWrite).toBe(false);
  });
});
