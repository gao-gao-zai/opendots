// SPDX-License-Identifier: GPL-3.0-or-later
// 测试用：真进程（只在 Linux 上跑）和本机这一端的 proc.* 调用。
import { type ChildProcess, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseBootId } from "../src/facts.ts";
import type { HelperFacts } from "../src/facts.ts";
import { type Channel, type Evt, type Mux, type ProcSpawnParams, procSpawnResultSchema, type RpcClient } from "../src/protocol/index.ts";

export const isLinux = process.platform === "linux";
export const PATH_ENV = "/usr/local/bin:/usr/bin:/bin";

export const randHex = (n = 16): string => randomBytes(n).toString("hex");
export const procId = (): string => `prc_${randHex(8)}`;

export function bootId(): string {
  return parseBootId(readFileSync("/proc/sys/kernel/random/boot_id", "utf8"));
}

export function testFacts(over: Partial<HelperFacts> = {}): HelperFacts {
  return {
    helperVersion: "d".repeat(64),
    bootId: bootId(),
    identity: { machineIdHash: "f".repeat(64), uid: process.getuid?.() ?? 0 },
    ...over,
  };
}

export function alive(pid: number): boolean {
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
    const state = stat.slice(stat.lastIndexOf(")") + 2, stat.lastIndexOf(")") + 3);
    return state !== "Z" && state !== "X";
  } catch {
    return false;
  }
}

export async function waitFor(pred: () => boolean | Promise<boolean>, ms = 10_000): Promise<void> {
  const until = Date.now() + ms;
  while (!(await pred())) {
    if (Date.now() > until) throw new Error("等不到");
    await new Promise((r) => setTimeout(r, 20));
  }
}

/** 测试里起的进程，测完杀掉。 */
export class Reaper {
  private readonly pids = new Set<number>();
  private readonly dirs: string[] = [];
  readonly children: ChildProcess[] = [];
  add(pid: number): number {
    // 0、负数、1 号进程不收：kill(0) / kill(-n) 是按进程组杀，会把测试自己也带走
    if (!Number.isInteger(pid) || pid <= 1) throw new Error(`不收这个 pid：${pid}`);
    this.pids.add(pid);
    return pid;
  }
  tmp(prefix = "odr-proc-"): string {
    const d = mkdtempSync(join(tmpdir(), prefix));
    this.dirs.push(d);
    return d;
  }
  /** 起一个独立的进程（自己一个进程组），stdio 全接 /dev/null。 */
  spawnDetached(argv: string[], env: Record<string, string> = { PATH: PATH_ENV }): number {
    const c = spawn(argv[0] as string, argv.slice(1), { detached: true, stdio: "ignore", env });
    c.unref();
    this.children.push(c);
    return this.add(c.pid as number);
  }
  cleanup(): void {
    for (const pid of this.pids) {
      try {
        process.kill(pid, "SIGKILL");
      } catch {
        // 已经没了
      }
    }
    for (const c of this.children) if (c.exitCode === null) c.kill("SIGKILL");
    for (const d of this.dirs) rmSync(d, { recursive: true, force: true });
  }
}

/** 本机这一端：开三个通道、发 proc.spawn、收 stdout。 */
export interface RemoteProc {
  result: ReturnType<typeof procSpawnResultSchema.parse>;
  stdin: Channel;
  stdout: () => string;
  stderr: () => string;
  /** stdout 读到 END。 */
  stdoutEnded: Promise<void>;
}

export async function spawnRemote(rpc: RpcClient, mux: Mux, params: Omit<ProcSpawnParams, "stdio">): Promise<RemoteProc> {
  const stdin = mux.openChannel();
  const stdout = mux.openChannel();
  const stderr = mux.openChannel();
  // 本机不往 stdout、stderr 写；stdin 通道上助手发来的只有一个 END
  stdout.end();
  stderr.end();
  stdin.resume();
  let out = "";
  let err = "";
  stdout.on("data", (b: Buffer) => (out += b.toString()));
  stderr.on("data", (b: Buffer) => (err += b.toString()));
  // 通道被重置时 once 会 reject：只关心读没读完，出错也算结束
  const stdoutEnded = once(stdout, "end").then(
    () => {},
    () => {},
  );
  try {
    const result = procSpawnResultSchema.parse(
      await rpc.request("proc.spawn", { ...params, stdio: { stdin: stdin.id, stdout: stdout.id, stderr: stderr.id } }),
    );
    for (const c of [stdin, stdout, stderr]) c.establish();
    return { result, stdin, stdout: () => out, stderr: () => err, stdoutEnded };
  } catch (e) {
    for (const c of [stdin, stdout, stderr]) c.destroy();
    throw e;
  }
}

/** 收本机收到的事件。 */
export function collectEvents(mux: Mux): { events: Evt[]; wait: (pred: (e: Evt) => boolean, ms?: number) => Promise<Evt> } {
  const events: Evt[] = [];
  mux.on("evt", (e) => events.push(e));
  return {
    events,
    async wait(pred, ms = 15_000) {
      let found: Evt | undefined;
      await waitFor(() => (found = events.find(pred)) !== undefined, ms);
      return found as Evt;
    },
  };
}
