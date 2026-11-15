// SPDX-License-Identifier: GPL-3.0-or-later
// 初始化 Windows 沙箱（4.4、D-164）：用回放转录代替真的 Codex，不弹 UAC。
// 方法名、参数和通知的形状取自生成的类型（gen/0.169.0/v2/WindowsSandbox*.ts）。
import { describe, expect, it } from "vitest";
import { createReplay } from "./replay/player.ts";
import type { TranscriptEntry } from "./replay/transcript.ts";
import { WindowsSandboxSetupError, readWindowsSandboxReadiness, setupWindowsSandbox, type WindowsSandboxSetupOptions } from "./windows-setup.ts";

const init: TranscriptEntry[] = [
  {
    type: "expect_outbound",
    frame: { id: "$id:init", method: "initialize", params: { clientInfo: { name: "opendots", title: "OpenDots", version: "0.1.0" }, capabilities: { experimentalApi: false, requestAttestation: false } } },
  },
  { type: "emit_inbound", frame: { id: "$id:init", result: { userAgent: "codex/0.169.0", platformFamily: "windows", platformOs: "windows" } } },
  { type: "expect_outbound", frame: { method: "initialized" } },
];

const readiness = (name: string, status: string): TranscriptEntry[] => [
  { type: "expect_outbound", frame: { id: `$id:${name}`, method: "windowsSandbox/readiness" } },
  { type: "emit_inbound", frame: { id: `$id:${name}`, result: { status } } },
];

const setupStart: TranscriptEntry = { type: "expect_outbound", frame: { id: "$id:setup", method: "windowsSandbox/setupStart", params: { mode: "elevated" } } };
const started: TranscriptEntry = { type: "emit_inbound", frame: { id: "$id:setup", result: { started: true } } };
const completed = (success: boolean, error: string | null): TranscriptEntry => ({
  type: "emit_inbound",
  frame: { method: "windowsSandbox/setupCompleted", params: { mode: "elevated", success, error } },
});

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
      for (const [id, fn] of pending) {
        pending.delete(id);
        fn();
      }
    },
  };
}

function run(entries: TranscriptEntry[], over: Partial<WindowsSandboxSetupOptions> = {}) {
  const { player, processManager } = createReplay(entries);
  const t = manualTimers();
  const p = setupWindowsSandbox({
    processManager,
    codexBinary: "codex.exe",
    env: { PATH: "C:\\bin", CODEX_HOME: "C:\\Users\\u\\.codex" },
    cwd: "C:\\data",
    platform: "win32",
    owner: { kind: "check_run", id: "sandbox_setup:1" },
    timers: t.timers,
    ...over,
  });
  p.catch(() => {});
  return { player, p, t };
}

describe("setupWindowsSandbox", () => {
  it("已经就绪：不再 setupStart（动作可重放）", async () => {
    const { player, p } = run([...init, ...readiness("r1", "ready")]);
    expect(await p).toEqual({ readiness: "ready", message: "Windows 沙箱已经就绪，不需要初始化" });
    player.assertComplete();
    expect(player.spawned[0]).toMatchObject({
      command: "codex.exe",
      args: ["app-server", "-c", 'windows.sandbox="elevated"'],
      env: { CODEX_HOME: "C:\\Users\\u\\.codex" },
      owner: { kind: "check_run", id: "sandbox_setup:1" },
    });
    expect(player.terminated).toEqual([{ processId: "prc_replay", reason: "stop" }]);
    expect(player.child?.stdinClosed).toBe(true);
  });

  it("没就绪：setupStart（elevated），等 setupCompleted，再查一次 readiness", async () => {
    const { player, p } = run([...init, ...readiness("r1", "notConfigured"), setupStart, started, completed(true, null), ...readiness("r2", "ready")]);
    expect(await p).toEqual({ readiness: "ready", message: null });
    player.assertComplete();
    expect(player.terminated).toHaveLength(1);
  });

  it("setupCompleted 比 setupStart 的响应先到也能收到", async () => {
    const { player, p } = run([...init, ...readiness("r1", "updateRequired"), setupStart, completed(true, null), started, ...readiness("r2", "ready")]);
    expect(await p).toEqual({ readiness: "ready", message: null });
    player.assertComplete();
  });

  it("初始化完成但 readiness 仍然不是 ready：照实报告", async () => {
    const { p } = run([...init, ...readiness("r1", "notConfigured"), setupStart, started, completed(true, null), ...readiness("r2", "updateRequired")]);
    expect(await p).toEqual({ readiness: "updateRequired", message: "初始化完成，但 Codex 报告的状态是 updateRequired" });
  });

  it("Codex 报告初始化失败：带上原因，结束进程", async () => {
    const { player, p } = run([...init, ...readiness("r1", "notConfigured"), setupStart, started, completed(false, "UAC 被拒绝")]);
    const e = await p.catch((x: unknown) => x);
    expect(e).toBeInstanceOf(WindowsSandboxSetupError);
    expect(e).toMatchObject({ kind: "failed", message: "Windows 沙箱初始化失败：UAC 被拒绝" });
    player.assertComplete();
    expect(player.terminated).toHaveLength(1);
  });

  it("setupStart 回 started=false", async () => {
    const { p } = run([...init, ...readiness("r1", "notConfigured"), setupStart, { type: "emit_inbound", frame: { id: "$id:setup", result: { started: false } } }]);
    await expect(p).rejects.toMatchObject({ kind: "failed", message: "Codex 没有开始初始化 Windows 沙箱" });
  });

  it("等不到 setupCompleted：平台自己的超时，结束进程树", async () => {
    const { player, p, t } = run([...init, ...readiness("r1", "notConfigured"), setupStart, started], { timeoutMs: 60_000 });
    await player.done;
    expect(t.pending.size).toBe(1);
    t.fireAll();
    await expect(p).rejects.toMatchObject({ kind: "timeout", message: "Windows 沙箱初始化超时（60 秒内没有完成）" });
    player.assertComplete();
    expect(player.terminated).toEqual([{ processId: "prc_replay", reason: "stop" }]);
  });

  it("被取消（动作被中止）：结束进程树", async () => {
    const ac = new AbortController();
    const { player, p, t } = run([...init, ...readiness("r1", "notConfigured"), setupStart, started], { signal: ac.signal });
    await player.done;
    ac.abort();
    await expect(p).rejects.toMatchObject({ kind: "cancelled" });
    expect(player.terminated).toHaveLength(1);
    expect(t.pending.size).toBe(0);
  });

  it("app-server 提前退出：带上 stderr", async () => {
    const { player, p } = run([...init, { type: "expect_outbound", frame: { id: "$id:r1", method: "windowsSandbox/readiness" } }]);
    await player.done;
    player.child?.pushStderr("error: bad config\n");
    player.child?.exit({ code: 1, signal: null });
    await expect(p).rejects.toMatchObject({ kind: "failed", message: "Windows 沙箱初始化失败：codex app-server 提前退出：error: bad config" });
  });

  it("开始前已经取消：不启动进程", async () => {
    const ac = new AbortController();
    ac.abort();
    const { player, p } = run([], { signal: ac.signal });
    await expect(p).rejects.toMatchObject({ kind: "cancelled" });
    expect(player.spawned).toEqual([]);
  });
});

describe("readWindowsSandboxReadiness", () => {
  function read(entries: TranscriptEntry[]) {
    const { player, processManager } = createReplay(entries);
    const t = manualTimers();
    const p = readWindowsSandboxReadiness({
      processManager,
      codexBinary: "codex.exe",
      env: { PATH: "C:\\bin", CODEX_HOME: "C:\\Users\\u\\.codex" },
      cwd: "C:\\data",
      platform: "win32",
      owner: { kind: "check_run", id: "sandbox_readiness" },
      timers: t.timers,
    });
    p.catch(() => {});
    return { player, p, t };
  }

  it("只读 elevated 的 readiness，不 setupStart（不会弹 UAC），读完结束进程", async () => {
    const { player, p } = read([...init, ...readiness("r1", "notConfigured")]);
    expect(await p).toBe("notConfigured");
    player.assertComplete();
    expect(player.spawned[0]).toMatchObject({ args: ["app-server", "-c", 'windows.sandbox="elevated"'], owner: { kind: "check_run", id: "sandbox_readiness" } });
    expect(player.terminated).toEqual([{ processId: "prc_replay", reason: "stop" }]);
  });

  it("超时或 app-server 提前退出：抛错，说清楚是读状态失败", async () => {
    const a = read([...init, { type: "expect_outbound", frame: { id: "$id:r1", method: "windowsSandbox/readiness" } }]);
    await a.player.done;
    a.t.fireAll();
    await expect(a.p).rejects.toThrow("读取 elevated 的 Windows 沙箱状态超时（20 秒内没有完成）");
    expect(a.player.terminated).toHaveLength(1);

    const b = read([...init, { type: "expect_outbound", frame: { id: "$id:r1", method: "windowsSandbox/readiness" } }]);
    await b.player.done;
    b.player.child?.pushStderr("error: bad config\n");
    b.player.child?.exit({ code: 1, signal: null });
    await expect(b.p).rejects.toThrow("读不到 elevated 的 Windows 沙箱状态：codex app-server 提前退出：error: bad config");
  });
});
