// SPDX-License-Identifier: GPL-3.0-or-later
// 打开会话失败的几种情况，转录直接写在这里（正常打开见 replay/replay.test.ts）。
import { describe, expect, it } from "vitest";
import type { OpenSessionInput } from "@opendots/contracts";
import { CodexOpenError, createCodexDriver, sessionEnv, type CodexDriverDeps } from "./driver.ts";
import { createReplay } from "./replay/player.ts";
import type { TranscriptEntry } from "./replay/transcript.ts";

const INPUT: OpenSessionInput = {
  agentId: "ag_1",
  generation: 1,
  cwd: "C:\\work",
  model: null,
  reasoningEffort: null,
  preset: "workspace_write",
  network: false,
  env: {},
  denyRead: [],
  developerInstructions: "",
  mcpServers: [],
  resume: null,
};

const init: TranscriptEntry[] = [
  { type: "expect_outbound", frame: { id: "$id:init", method: "initialize", params: "$any" } },
  { type: "emit_inbound", frame: { id: "$id:init", result: { userAgent: "codex/0.169.0" } } },
  { type: "expect_outbound", frame: { method: "initialized" } },
];

function manualTimers() {
  const pending: (() => void)[] = [];
  return {
    timers: {
      setTimeout: ((fn: () => void) => (pending.push(fn), pending.length)) as unknown as typeof setTimeout,
      clearTimeout: ((id: number) => void (pending[id - 1] = () => {})) as unknown as typeof clearTimeout,
    },
    fire: () => pending.splice(0).forEach((f) => f()),
  };
}

function driverFor(entries: TranscriptEntry[], over: Partial<CodexDriverDeps> = {}) {
  const { player, processManager } = createReplay(entries);
  const t = manualTimers();
  const driver = createCodexDriver({
    processManager,
    codexBinary: "codex.exe",
    codexHome: null,
    platform: "linux",
    windowsSandbox: null,
    baseEnv: { PATH: "C:\\bin" },
    timers: t.timers,
    ...over,
  });
  return { player, driver, timers: t };
}

describe("app-server 的环境变量", () => {
  it("工作区可写且有私有临时目录时 TMPDIR 指向它（D-170，:tmpdir 由它决定）；其他情况沿用平台环境", () => {
    const deps = { baseEnv: { PATH: "/bin", TMPDIR: "/tmp" }, codexHome: null };
    expect(sessionEnv(deps, { preset: "workspace_write", tmpDir: "/d/tmp/agents/ag_1" }).TMPDIR).toBe("/d/tmp/agents/ag_1");
    expect(sessionEnv(deps, { preset: "workspace_write", tmpDir: null }).TMPDIR).toBe("/tmp");
    expect(sessionEnv(deps, { preset: "read_only", tmpDir: "/d/tmp/agents/ag_1" }).TMPDIR).toBe("/tmp");
    expect(deps.baseEnv.TMPDIR).toBe("/tmp");
  });
});

describe("打开会话失败", () => {
  it("Windows 上没选沙箱实现：不启动进程", async () => {
    const { player, driver } = driverFor([], { platform: "win32" });
    await expect(driver.openSession(INPUT)).rejects.toBeInstanceOf(CodexOpenError);
    expect(player.spawned).toEqual([]);
  });

  it("Windows 沙箱实现每次 openSession 时重新取：启动时还没探测完，探测完之后不用重启就能派 Agent", async () => {
    let sandbox: "mxc" | "elevated" | null = null;
    const { player, driver } = driverFor(init, { platform: "win32", windowsSandbox: () => sandbox, codexBinary: () => "codex-now.exe" });
    await expect(driver.openSession(INPUT)).rejects.toBeInstanceOf(CodexOpenError);
    expect(player.spawned).toEqual([]);
    sandbox = "elevated";
    void driver.openSession(INPUT).catch(() => {});
    await player.done;
    expect(player.spawned[0]).toMatchObject({ command: "codex-now.exe", args: ["app-server", "-c", 'windows.sandbox="elevated"'] });
  });

  it("Windows 上完全访问不需要沙箱；选了沙箱实现时加在命令行上", async () => {
    const entries: TranscriptEntry[] = [
      ...init,
      { type: "expect_outbound", frame: { id: "$id:start", method: "thread/start", params: { sandbox: "danger-full-access", approvalPolicy: "never" } }, partial: true },
    ];
    const a = driverFor(entries, { platform: "win32" });
    void a.driver.openSession({ ...INPUT, preset: "full_access" }).catch(() => {});
    await a.player.done;
    a.player.assertComplete();
    expect(a.player.spawned[0]?.args).toEqual(["app-server"]);

    const b = driverFor(init, { platform: "win32", windowsSandbox: "mxc" });
    void b.driver.openSession(INPUT).catch(() => {});
    await b.player.done;
    expect(b.player.spawned[0]).toMatchObject({ args: ["app-server", "-c", 'windows.sandbox="mxc"'], env: { PATH: "C:\\bin" }, cwd: "C:\\work" });
  });

  it("thread/start 回错误：关掉 stdin，报出原因", async () => {
    const { player, driver } = driverFor([
      ...init,
      { type: "expect_outbound", frame: { id: "$id:start", method: "thread/start", params: "$any" } },
      { type: "emit_inbound", frame: { id: "$id:start", error: { code: -32600, message: "invalid config: permissions.opendots" } } },
    ]);
    const e = await driver.openSession(INPUT).catch((x: unknown) => x);
    expect(e).toBeInstanceOf(CodexOpenError);
    expect((e as Error).message).toBe("打开 Codex 会话失败：invalid config: permissions.opendots");
    expect(player.child?.stdinClosed).toBe(true);
    player.assertComplete();
  });

  it("恢复时进程提前退出，带上 stderr", async () => {
    const { player, driver } = driverFor([...init, { type: "expect_outbound", frame: { id: "$id:r", method: "thread/resume", params: "$any" } }]);
    const p = driver.openSession({ ...INPUT, resume: { nativeThreadId: "th_gone" } });
    await player.done;
    player.child?.pushStderr("Error: no rollout found for thread id th_gone\n");
    player.child?.exit({ code: 1, signal: null });
    const e = await p.catch((x: unknown) => x);
    expect(e).toBeInstanceOf(CodexOpenError);
    expect((e as CodexOpenError).message).toBe("恢复 Codex 会话失败：codex app-server 提前退出\nError: no rollout found for thread id th_gone");
    expect((e as CodexOpenError).stderr).toBe("Error: no rollout found for thread id th_gone");
  });

  it("超时", async () => {
    const { player, driver, timers } = driverFor([{ type: "expect_outbound", frame: { id: "$id:init", method: "initialize", params: "$any" } }]);
    const p = driver.openSession(INPUT);
    await player.done;
    timers.fire();
    await expect(p).rejects.toThrow("打开 Codex 会话超时（120000 毫秒）");
    expect(player.child?.stdinClosed).toBe(true);
  });
});
