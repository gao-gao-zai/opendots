// SPDX-License-Identifier: GPL-3.0-or-later
// 回放转录的假进程（m1-spec 9.4）：实现 contracts 的 ProcessManager 和 ManagedChild，
// 按转录断言我们发出的帧、回放 Codex 发来的帧。只替换最外层的边界，中间全用真代码。
import type { ManagedChild, ProcessManager, SpawnSpec, TerminateReason } from "@opendots/contracts";
import { matchFrame, substitute, type TranscriptEntry } from "./transcript.ts";

/**
 * frame：一帧一块；split：每帧拆成两块（检验按行缓冲）；batch：连续的几帧拼成一块（检验同一块里的先后）。
 */
export type Chunking = "frame" | "split" | "batch";

export interface ReplayOptions {
  chunking?: Chunking;
  /** 调度下一步；默认 setImmediate，让上一帧引起的 Promise 回调先跑完，接近真实的 IO。 */
  schedule?: (fn: () => void) => void;
}

type ExitInfo = { code: number | null; signal: string | null };

export class ReplayChild implements ManagedChild {
  readonly processId: string;
  readonly pid: number;
  readonly exited: Promise<ExitInfo>;
  stdinClosed = false;
  private resolveExit!: (info: ExitInfo) => void;
  private readonly stdoutListeners: ((chunk: string) => void)[] = [];
  private readonly stderrListeners: ((chunk: string) => void)[] = [];
  private readonly onWrite: (data: string) => void;
  private exitedFlag = false;

  constructor(processId: string, pid: number, onWrite: (data: string) => void) {
    this.processId = processId;
    this.pid = pid;
    this.onWrite = onWrite;
    this.exited = new Promise((r) => (this.resolveExit = r));
  }

  get hasExited(): boolean {
    return this.exitedFlag;
  }

  write(data: string): void {
    if (this.exitedFlag || this.stdinClosed) throw new Error("stdin 已关闭");
    this.onWrite(data);
  }

  closeStdin(): void {
    this.stdinClosed = true;
  }

  onStdout(listener: (chunk: string) => void): void {
    this.stdoutListeners.push(listener);
  }

  onStderr(listener: (chunk: string) => void): void {
    this.stderrListeners.push(listener);
  }

  pushStdout(chunk: string): void {
    if (this.exitedFlag) return;
    for (const l of this.stdoutListeners) l(chunk);
  }

  pushStderr(chunk: string): void {
    if (this.exitedFlag) return;
    for (const l of this.stderrListeners) l(chunk);
  }

  exit(info: ExitInfo): void {
    if (this.exitedFlag) return;
    this.exitedFlag = true;
    this.resolveExit(info);
  }
}

/** 按转录驱动一个假进程。 */
export class ReplayPlayer {
  readonly entries: readonly TranscriptEntry[];
  readonly bindings = new Map<string, unknown>();
  /** 我们发出的所有帧（解析后）。 */
  readonly outbound: unknown[] = [];
  readonly failures: string[] = [];
  readonly spawned: SpawnSpec[] = [];
  readonly terminated: { processId: string; reason: TerminateReason }[] = [];
  readonly done: Promise<void>;
  child: ReplayChild | null = null;

  private readonly chunking: Chunking;
  private readonly schedule: (fn: () => void) => void;
  private pos = 0;
  private queued: unknown[] = [];
  private writeBuffer = "";
  private pumping = false;
  private finished = false;
  private resolveDone!: () => void;
  private rejectDone!: (e: Error) => void;
  /** 停在 expect_outbound 上、等我们发帧。 */
  private blocked = false;
  private idleWaiters: (() => void)[] = [];

  constructor(entries: readonly TranscriptEntry[], opts: ReplayOptions = {}) {
    this.entries = entries;
    this.chunking = opts.chunking ?? "frame";
    this.schedule = opts.schedule ?? ((fn) => void setImmediate(fn));
    this.done = new Promise<void>((resolve, reject) => {
      this.resolveDone = resolve;
      this.rejectDone = reject;
    });
    // 失败由 done 和 assertComplete 报告；先挂一个空的处理，免得没人 await 时报未处理的拒绝。
    this.done.catch(() => {});
  }

  get processManager(): ProcessManager {
    return {
      spawn: async (spec) => this.spawn(spec),
      terminate: async (processId, reason) => {
        this.terminated.push({ processId, reason });
        this.child?.exit({ code: null, signal: "SIGKILL" });
      },
    };
  }

  /**
   * 回放停下来等我们发帧（或者已经结束）时 resolve。测试用它当同步点：
   * Codex 的帧都已经送达，下一步该测试调用会话的方法了。不用真实时间。
   */
  idle(): Promise<void> {
    if (this.blocked || this.finished) return Promise.resolve();
    return new Promise((r) => this.idleWaiters.push(r));
  }

  /** 还没回放的条目数。 */
  remaining(): number {
    return this.entries.length - this.pos;
  }

  /** 转录全部回放完、没有不一致、也没有多发的帧。 */
  assertComplete(): void {
    const problems = [...this.failures];
    if (this.pos < this.entries.length) problems.push(`还有 ${this.entries.length - this.pos} 个条目没有回放，下一个：${JSON.stringify(this.entries[this.pos])}`);
    if (this.queued.length) problems.push(`多发了 ${this.queued.length} 帧：${this.queued.map((f) => JSON.stringify(f)).join("\n")}`);
    if (problems.length) throw new Error(problems.join("\n"));
  }

  private spawn(spec: SpawnSpec): ManagedChild {
    if (this.child) throw new Error("回放只支持启动一次进程");
    this.spawned.push(spec);
    this.child = new ReplayChild("prc_replay", 4242, (data) => this.onWrite(data));
    this.kick();
    return this.child;
  }

  /** 对不上就停下，并让假进程退出（signal 为 SIGABRT），免得被测代码一直等下去。 */
  private fail(message: string): void {
    this.failures.push(message);
    if (!this.finished) {
      this.finished = true;
      this.rejectDone(new Error(message));
      this.wakeIdle();
      this.child?.exit({ code: null, signal: "SIGABRT" });
    }
  }

  private wakeIdle(): void {
    for (const w of this.idleWaiters.splice(0)) w();
  }

  private onWrite(data: string): void {
    this.writeBuffer += data;
    let nl = this.writeBuffer.indexOf("\n");
    while (nl >= 0) {
      const line = this.writeBuffer.slice(0, nl);
      this.writeBuffer = this.writeBuffer.slice(nl + 1);
      nl = this.writeBuffer.indexOf("\n");
      let frame: unknown;
      try {
        frame = JSON.parse(line);
      } catch {
        this.fail(`发出了不是 JSON 的一行：${line}`);
        continue;
      }
      this.outbound.push(frame);
      this.blocked = false;
      if (this.finished) this.failures.push(`转录结束后又发了一帧：${line}`);
      else this.queued.push(frame);
    }
    this.kick();
  }

  private kick(): void {
    if (this.pumping || this.finished) return;
    this.pumping = true;
    this.schedule(() => {
      this.pumping = false;
      this.step();
    });
  }

  /** 推进一步；能继续就再排一次。 */
  private step(): void {
    if (this.finished || !this.child) return;
    const e = this.entries[this.pos];
    if (e === undefined) {
      this.finished = true;
      this.resolveDone();
      this.wakeIdle();
      return;
    }
    switch (e.type) {
      case "note":
        this.pos++;
        return this.kick();
      case "runtime_exit":
        this.pos++;
        this.child.exit({ code: e.code ?? null, signal: e.signal ?? null });
        return this.kick();
      case "expect_outbound": {
        const actual = this.queued.shift();
        if (actual === undefined) {
          // 等我们发
          this.blocked = true;
          return this.wakeIdle();
        }
        const problems = matchFrame(e.frame, actual, this.bindings, e.partial ?? false);
        if (problems.length) {
          return this.fail(`第 ${this.pos + 1} 个条目${e.note ? `（${e.note}）` : ""}发出的帧不一致：\n${problems.join("\n")}\n实际：${JSON.stringify(actual)}`);
        }
        this.pos++;
        return this.kick();
      }
      case "emit_inbound": {
        const frames: unknown[] = [];
        try {
          frames.push(substitute(e.frame, this.bindings));
          this.pos++;
          if (this.chunking === "batch") {
            for (let next = this.entries[this.pos]; next?.type === "emit_inbound"; next = this.entries[this.pos]) {
              frames.push(substitute(next.frame, this.bindings));
              this.pos++;
            }
          }
        } catch (err) {
          return this.fail(err instanceof Error ? err.message : String(err));
        }
        this.deliver(frames.map((f) => JSON.stringify(f) + "\n"));
        return this.kick();
      }
    }
  }

  private deliver(lines: string[]): void {
    const child = this.child;
    if (!child) return;
    if (this.chunking === "split") {
      for (const l of lines) {
        const cut = Math.max(1, Math.floor(l.length / 2));
        child.pushStdout(l.slice(0, cut));
        child.pushStdout(l.slice(cut));
      }
      return;
    }
    child.pushStdout(lines.join(""));
  }
}

/** 便捷写法：一个转录对应一个假的进程管理器。 */
export function createReplay(entries: readonly TranscriptEntry[], opts: ReplayOptions = {}): {
  player: ReplayPlayer;
  processManager: ProcessManager;
} {
  const player = new ReplayPlayer(entries, opts);
  return { player, processManager: player.processManager };
}
