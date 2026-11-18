// SPDX-License-Identifier: GPL-3.0-or-later
// 检测的中止（第 15 节第 15 条）：平台退出时执行器中止 runtime.probe，检测立刻整组结束 runner、抛 ClaudeProbeAbortedError，
// 不等 90 秒的超时，也不等结束时的宽限期。runner 是一个从不回话的假进程。
import { EventEmitter } from "node:events";
import { describe, expect, it } from "vitest";
import type { ProbeChild } from "../src/launch.ts";
import { ClaudeProbeAbortedError, probeClaudeRuntime } from "../src/probe.ts";
import { FakeProcesses, runtime } from "./harness.ts";

/** 从不回话的 runner：kill 时退出。 */
function silentChild(kills: string[]): ProbeChild {
  const ee = new EventEmitter();
  const stream = () => ({ on: () => undefined });
  return {
    stdout: stream(),
    stderr: stream(),
    stdin: { write: () => true, end: () => undefined },
    on: ((event: string, cb: (...a: unknown[]) => void) => ee.on(event, cb)) as ProbeChild["on"],
    kill: (signal?: NodeJS.Signals) => {
      kills.push(signal ?? "SIGTERM");
      ee.emit("exit", null, signal ?? "SIGTERM");
    },
  };
}

describe("probeClaudeRuntime 的中止", () => {
  it("中止信号一来就整组结束 runner，抛 ClaudeProbeAbortedError；已经中止的不起进程", async () => {
    const kills: string[] = [];
    let spawned = 0;
    const ac = new AbortController();
    const deps = {
      processes: new FakeProcesses(),
      runtime: runtime(),
      nodePath: "/usr/bin/node",
      runnerEntry: "/opt/runner/main.ts",
      sdkEntry: "/opt/sdk/sdk.mjs",
      probeEnv: { PATH: "/usr/bin" },
      probeTimeoutMs: 90_000,
      probeSpawn: () => {
        spawned += 1;
        return silentChild(kills);
      },
    };
    const probing = probeClaudeRuntime({ ...deps, signal: ac.signal });
    await new Promise((r) => setImmediate(r));
    const t0 = Date.now();
    ac.abort();
    await expect(probing).rejects.toBeInstanceOf(ClaudeProbeAbortedError);
    expect(Date.now() - t0).toBeLessThan(2_000);
    expect(kills).toEqual(["SIGKILL"]);

    await expect(probeClaudeRuntime({ ...deps, signal: ac.signal })).rejects.toBeInstanceOf(ClaudeProbeAbortedError);
    expect(spawned).toBe(1);
  });
});
