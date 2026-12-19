// SPDX-License-Identifier: GPL-3.0-or-later
import { describe, expect, it } from "vitest";
import type { ManagedChild, ManagedExit, ProcessManager } from "@opendots/contracts";
import { ApprovalBinder } from "./approvals.ts";
import { ToolHostRpcError, ToolHostClient } from "./client.ts";
import { launchManagedToolHost, ManagedToolHost, type ManagedToolHostDeps } from "./host-manager.ts";

describe("Windows 内置沙箱平台边界", () => {
  it.each([
    ["full_access", false, /完全访问/],
    ["workspace_write", true, /离线/],
  ] as const)("拒绝不支持的权限 %s network=%s，包括已批准降级", async (preset, network, reason) => {
    let spawned = false;
    const deps = { platform: "win32", processes: { spawn: () => { spawned = true; } } } as unknown as ManagedToolHostDeps;
    await expect(launchManagedToolHost(deps, { agentId: "fixture", generation: 1, root: "C:\\fixture", preset, network, allowUnconfinedFallback: true })).rejects.toThrow(reason);
    expect(spawned).toBe(false);
  });

  it("同一代和相同参数的批准不能跨沙箱策略复用", () => {
    const binder = new ApprovalBinder();
    const binding = { agentId: "fixture", generation: 1, tool: "run" as const, preset: "ask" as const, sandboxed: true, arguments: { command: "echo fixture" }, policyDigest: "old" };
    const issued = binder.issue(binding);
    binder.decide(issued.approvalId, "allow_once");
    expect(() => binder.consume({ ...binding, approvalId: issued.approvalId, policyDigest: "new" })).toThrow(/不一致/);
    binder.consume({ ...binding, approvalId: issued.approvalId });
  });

  it.each([
    ["read", "permission_denied", false], ["list", "path_denied", false], ["find", "invalid_params", false], ["grep", "invalid_params", false],
    ["write", "permission_denied", true], ["edit", "invalid_params", true], ["patch", "patch_partial", true], ["run", "spawn_failed", true],
    ["read", "cleanup_failed", true],
  ] as const)("%s 返回 %s 时正确决定是否保留副本并停止整代", async (tool, code, mustStop) => {
    let terminated = false;
    const error = new ToolHostRpcError(-32000, code, "synthetic denial");
    const host = new ManagedToolHost({
      agentId: "fixture", generation: 1, preset: "workspace_write", network: false, sandboxed: true, effectiveNetwork: false,
      sandboxStatus: { mode: "windows_mxc", available: true, reason: null }, fallbackReason: null,
      dirs: { root: "fixture", tmpDir: "fixture", outputDir: "fixture" },
      child: { processId: "fixture", pid: 1, exited: new Promise<ManagedExit>(() => {}) } as ManagedChild,
      client: { state: "ready", cleanupFailed: false, confirmTransportExit: () => {}, callTool: async () => { throw error; } } as unknown as ToolHostClient,
      processes: { terminate: async () => { terminated = true; } } as unknown as ProcessManager,
      approvals: new ApprovalBinder(), shutdownTimeoutMs: 100, exitGraceMs: 100,
      hooks: { policyDigest: "fixture", afterTool: async () => {}, cleanup: async () => {} },
    });
    await expect(host.callTool(tool, {})).rejects.toBe(error);
    expect(terminated).toBe(mustStop);
  });

  it("工具 RPC 已完成但回写尚未结束时，停止仍保留写锁直到回写结束", async () => {
    let exit!: (value: ManagedExit) => void;
    let releaseWriteback!: () => void;
    const exited = new Promise<ManagedExit>(resolve => { exit = resolve; });
    const writeback = new Promise<void>(resolve => { releaseWriteback = resolve; });
    let entered = false, cleaned = false;
    const host = new ManagedToolHost({
      agentId: "fixture", generation: 1, preset: "workspace_write", network: false, sandboxed: true, effectiveNetwork: false,
      sandboxStatus: { mode: "windows_mxc", available: true, reason: null }, fallbackReason: null,
      dirs: { root: "fixture", tmpDir: "fixture", outputDir: "fixture" },
      child: { processId: "fixture", pid: 1, exited } as ManagedChild,
      client: { state: "closed", cleanupFailed: false, confirmTransportExit: () => {}, callTool: async () => ({}) } as unknown as ToolHostClient,
      processes: {} as ProcessManager, approvals: new ApprovalBinder(), shutdownTimeoutMs: 100, exitGraceMs: 100,
      hooks: { policyDigest: "fixture", afterTool: async () => { entered = true; await writeback; }, cleanup: async () => { cleaned = true; } },
    });
    const call = host.callTool("write", { path: "fixture", content: "change" });
    await Promise.resolve();
    expect(entered).toBe(true);
    let stopped = false;
    const stop = host.stop().then(() => { stopped = true; });
    exit({ code: 0, signal: null });
    await Promise.resolve(); await Promise.resolve();
    expect(stopped).toBe(false); expect(cleaned).toBe(false);
    releaseWriteback();
    await Promise.all([call, stop]);
    expect(cleaned).toBe(true); expect(stopped).toBe(true);
  });

  it("写操作失败后的终止与退出前 barrier 不循环等待，清理只执行一次", async () => {
    let exit!: (value: ManagedExit) => void, host!: ManagedToolHost;
    const exited = new Promise<ManagedExit>(resolve => { exit = resolve; });
    const failure = new ToolHostRpcError(-32000, "workspace_conflict", "synthetic conflict");
    let cleaned = 0, published = false, calls = 0;
    const state: ManagedExit = { code: 1, signal: null };
    host = new ManagedToolHost({
      agentId: "fixture", generation: 1, preset: "workspace_write", network: false, sandboxed: true, effectiveNetwork: false,
      sandboxStatus: { mode: "windows_mxc", available: true, reason: null }, fallbackReason: null,
      dirs: { root: "fixture", tmpDir: "fixture", outputDir: "fixture" },
      child: { processId: "fixture", pid: 1, exited } as ManagedChild,
      client: { state: "ready", cleanupFailed: false, confirmTransportExit: () => {}, callTool: async () => { ++calls; return {}; } } as unknown as ToolHostClient,
      processes: { terminate: async () => { await host.beforeProcessExit(state); published = true; exit(state); } } as unknown as ProcessManager,
      approvals: new ApprovalBinder(), shutdownTimeoutMs: 100, exitGraceMs: 100,
      hooks: {
        policyDigest: "fixture", afterTool: async () => { throw failure; },
        cleanup: async (_exit, preserve) => { expect(preserve).toBe(true); expect(published).toBe(false); ++cleaned; },
      },
    });
    await expect(host.callTool("write", {})).rejects.toBe(failure);
    expect(await host.treeGone).toEqual(state);
    await host.beforeProcessExit(state);
    await expect(host.callTool("read", {})).rejects.toMatchObject({ code: "host_failed" });
    expect(calls).toBe(1); expect(cleaned).toBe(1); expect(published).toBe(true);
  }, 2000);

  it.each(["read", "write"] as const)("%s RPC 无超时且没有响应时，原生退出先终结 RPC 再等待退出前清理", async tool => {
    let exit!: (value: ManagedExit) => void, stdout!: (value: string) => void, requested!: () => void;
    const exited = new Promise<ManagedExit>(resolve => { exit = resolve; });
    const sent = new Promise<void>(resolve => { requested = resolve; });
    const client = new ToolHostClient({
      exited, closeStdin: () => {}, onStderr: () => {}, onStdout: listener => { stdout = listener; },
      write: data => {
        const frame = JSON.parse(data) as { id: number; method: string };
        if (frame.method === "initialize") queueMicrotask(() => stdout(JSON.stringify({ jsonrpc: "2.0", id: frame.id, result: { protocolVersion: 1 } }) + "\n"));
        else if (frame.method === "tool.call") requested();
      },
    });
    await client.initialize({ root: "fixture", tmpDir: "fixture", outputDir: "fixture", preset: "workspace_write", sandboxed: true, network: false, denyRead: [], denyWrite: [], env: {}, commandTimeoutMs: 1000, maxOutputBytes: 1024 });
    let preserved = false, published = false;
    const host = new ManagedToolHost({
      agentId: "fixture", generation: 1, preset: "workspace_write", network: false, sandboxed: true, effectiveNetwork: false,
      sandboxStatus: { mode: "windows_mxc", available: true, reason: null }, fallbackReason: null,
      dirs: { root: "fixture", tmpDir: "fixture", outputDir: "fixture" },
      child: { processId: "fixture", pid: 1, exited } as ManagedChild, client,
      processes: { terminate: async () => { await exited; } } as unknown as ProcessManager,
      approvals: new ApprovalBinder(), shutdownTimeoutMs: 100, exitGraceMs: 100,
      hooks: { policyDigest: "fixture", afterTool: async () => { throw new Error("RPC did not succeed"); }, cleanup: async (_exit, preserve) => { preserved = preserve; expect(published).toBe(false); } },
    });
    const invocation = expect(host.callTool(tool, {})).rejects.toMatchObject({ code: "disconnected" });
    await sent;
    const state = { code: 1, signal: null };
    await host.beforeProcessExit(state);
    published = true; exit(state);
    await invocation;
    expect(await host.treeGone).toEqual(state);
    expect(preserved).toBe(true); expect(client.state).toBe("broken");
  }, 2000);

  it("stop/treeGone 等待身份与私有目录清理，清理失败传递给调用方", async () => {
    let exit!: (value: ManagedExit) => void;
    let cleanup!: () => void;
    const exited = new Promise<ManagedExit>(resolve => { exit = resolve; });
    const cleaned = new Promise<void>(resolve => { cleanup = resolve; });
    const child = { processId: "fixture", pid: 1, exited } as ManagedChild;
    const host = new ManagedToolHost({
      agentId: "fixture", generation: 1, preset: "read_only", network: false, sandboxed: true, effectiveNetwork: false,
      sandboxStatus: { mode: "windows_mxc", available: true, reason: null }, fallbackReason: null,
      dirs: { root: "fixture", tmpDir: "fixture", outputDir: "fixture" }, child,
      client: { state: "closed", cleanupFailed: false, confirmTransportExit: () => {} } as unknown as ToolHostClient,
      processes: {} as ProcessManager, approvals: new ApprovalBinder(), shutdownTimeoutMs: 100, exitGraceMs: 100,
      hooks: { policyDigest: "fixture", afterTool: async () => {}, cleanup: async () => { await cleaned; throw new Error("fixture cleanup failed"); } },
    });
    let completed = false;
    const stop = host.stop().finally(() => { completed = true; });
    const gone = host.treeGone;
    exit({ code: 0, signal: null });
    await Promise.resolve(); await Promise.resolve();
    expect(completed).toBe(false);
    const stopAssertion = expect(stop).rejects.toThrow("fixture cleanup failed");
    const goneAssertion = expect(gone).rejects.toThrow("fixture cleanup failed");
    cleanup();
    await Promise.all([stopAssertion, goneAssertion]);
  });
});
