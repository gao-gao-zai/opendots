// SPDX-License-Identifier: GPL-3.0-or-later
// adapter-claude 的测试工具：把真的 claude-runner（Runner 类，进程内）接到一个假的 ManagedChild 上，SDK 用
// claude-runner 测试里的假 SDK。这样测的是适配器和 runner 两边真的协议实现，不起 CLI、不调模型。
import fs from "node:fs";
import path from "node:path";
import { AgentRuntime, type ManagedChild, type ProcessManager, type SpawnSpec, type TerminateReason } from "@opendots/contracts";
import { Runner } from "../../claude-runner/src/runner.ts";
import { FakeSdk } from "../../claude-runner/test/helpers.ts";
import type { ProbeChild } from "../src/launch.ts";

export { FakeSdk };
export { tick } from "../../claude-runner/test/helpers.ts";

/** 在 dir 下摆一个假的 SDK 安装（package.json 和入口文件），返回入口文件。 */
export function sdkLayout(dir: string, version = "0.3.326"): string {
  const pkg = path.join(dir, "node_modules", "@anthropic-ai", "claude-agent-sdk");
  fs.mkdirSync(pkg, { recursive: true });
  fs.writeFileSync(path.join(pkg, "package.json"), JSON.stringify({ name: "@anthropic-ai/claude-agent-sdk", version }));
  const entry = path.join(pkg, "sdk.mjs");
  fs.writeFileSync(entry, "export {};\n");
  // SDK 自带的 claude（假的，runner 只用它的路径，版本由测试注入）。
  const native = path.join(dir, "node_modules", "@anthropic-ai", `claude-agent-sdk-${process.platform}-${process.arch}`);
  fs.mkdirSync(native, { recursive: true });
  fs.writeFileSync(path.join(native, "package.json"), JSON.stringify({ name: `@anthropic-ai/claude-agent-sdk-${process.platform}-${process.arch}` }));
  fs.writeFileSync(path.join(native, process.platform === "win32" ? "claude.exe" : "claude"), "#!/bin/sh\nexit 1\n", { mode: 0o755 });
  return entry;
}

type Frame = Record<string, unknown>;

export interface InProcessRunnerOptions {
  /** `<claude> --version` 的结果；null 是找不到。 */
  cliVersion?: string | null;
  /** 改写 runner 写出去的帧（模拟别的 runner 版本）。 */
  rewrite?: (frame: Frame) => Frame | null;
  /** 改写核心写给 runner 的行。 */
  inbound?: (line: string) => string | null;
  /** runner 自己的环境（服务器上的：助手从登录环境填过的）。 */
  env?: Record<string, string>;
}

/** 一个进程内的 runner 和它的标准输入输出。 */
export class InProcessRunner {
  readonly sdk = new FakeSdk();
  readonly runner: Runner;
  readonly received: Frame[] = [];
  readonly sent: Frame[] = [];
  stdinClosed = false;
  private readonly stdout: ((c: string) => void)[] = [];
  private readonly stderr: ((c: string) => void)[] = [];
  private resolveExit!: (v: { code: number | null; signal: string | null }) => void;
  readonly exited: Promise<{ code: number | null; signal: string | null }>;
  private gone = false;
  private buffer = "";
  private readonly opts: InProcessRunnerOptions;

  constructor(opts: InProcessRunnerOptions = {}) {
    this.opts = opts;
    this.exited = new Promise((r) => (this.resolveExit = r));
    this.runner = new Runner({
      write: (line) => {
        // 退出之前写出去的都送达（真的 runner 等标准输出写完才退出，main.ts 的 exit）。
        if (this.gone) return;
        let f = JSON.parse(line) as Frame;
        if (opts.rewrite) {
          const r = opts.rewrite(f);
          if (r === null) return;
          f = r;
        }
        this.sent.push(f);
        const out = `${JSON.stringify(f)}\n`;
        setImmediate(() => {
          for (const l of this.stdout) l(out);
        });
      },
      exit: (code) => this.kill(code, null),
      env: opts.env ?? { PATH: "/nonexistent-bin" },
      isRoot: false,
      sdkPathArg: null,
      loadSdk: async () => this.sdk,
      cliVersion: async () => (opts.cliVersion === undefined ? "2.1.326" : opts.cliVersion),
      realpath: (p) => p,
      stderr: (d) => {
        for (const l of this.stderr) l(d);
      },
    });
  }

  write(data: string): void {
    if (this.gone) return;
    this.buffer += data;
    let nl = this.buffer.indexOf("\n");
    while (nl >= 0) {
      let line: string | null = this.buffer.slice(0, nl);
      this.buffer = this.buffer.slice(nl + 1);
      this.received.push(JSON.parse(line) as Frame);
      if (this.opts.inbound) line = this.opts.inbound(line);
      if (line !== null) this.runner.handleLine(line);
      nl = this.buffer.indexOf("\n");
    }
  }

  closeStdin(): void {
    if (this.stdinClosed) return;
    this.stdinClosed = true;
    void this.runner.stdinClosed();
  }

  onStdout(l: (c: string) => void): void {
    this.stdout.push(l);
  }

  onStderr(l: (c: string) => void): void {
    this.stderr.push(l);
  }

  /** 写一段 stderr（模拟 CLI 的输出）。 */
  writeStderr(text: string): void {
    for (const l of this.stderr) l(text);
  }

  kill(code: number | null, signal: string | null): void {
    if (this.gone) return;
    this.gone = true;
    setImmediate(() => this.resolveExit({ code, signal }));
  }

  /** 收到的某个方法的请求。 */
  requests(method: string): Frame[] {
    return this.received.filter((f) => f.method === method);
  }

  managedChild(processId: string): ManagedChild {
    return {
      processId,
      pid: 4242,
      write: (d) => this.write(d),
      closeStdin: () => this.closeStdin(),
      onStdout: (l) => this.onStdout(l),
      onStderr: (l) => this.onStderr(l),
      exited: this.exited,
    };
  }

  /** 当作检测时直接起的子进程。 */
  probeChild(): ProbeChild {
    const exitCbs: ((code: number | null, signal: NodeJS.Signals | null) => void)[] = [];
    void this.exited.then((i) => {
      for (const cb of exitCbs) cb(i.code, i.signal as NodeJS.Signals | null);
    });
    return {
      stdout: { on: (_e: "data", cb: (c: Buffer | string) => void) => this.onStdout(cb) },
      stderr: { on: (_e: "data", cb: (c: Buffer | string) => void) => this.onStderr(cb) },
      stdin: { write: (d: string) => this.write(d), end: () => this.closeStdin() },
      on: ((e: string, cb: (...a: never[]) => void) => {
        if (e === "exit") exitCbs.push(cb as never);
      }) as ProbeChild["on"],
      kill: () => this.kill(null, "SIGKILL"),
    };
  }
}

/** 假的进程管理器：spawn 记下参数，交给工厂；terminate 结束对应的假进程。 */
export class FakeProcesses implements ProcessManager {
  readonly specs: SpawnSpec[] = [];
  readonly terminated: { processId: string; reason: TerminateReason }[] = [];
  readonly runners: InProcessRunner[] = [];
  private readonly make: (spec: SpawnSpec) => InProcessRunner;
  constructor(make: (spec: SpawnSpec) => InProcessRunner = () => new InProcessRunner()) {
    this.make = make;
  }

  async spawn(spec: SpawnSpec): Promise<ManagedChild> {
    this.specs.push(spec);
    const r = this.make(spec);
    this.runners.push(r);
    return r.managedChild(`proc_${this.runners.length}`);
  }

  async terminate(processId: string, reason: TerminateReason): Promise<void> {
    this.terminated.push({ processId, reason });
    const i = Number(processId.slice("proc_".length)) - 1;
    const r = this.runners[i];
    if (r) {
      r.kill(null, "SIGTERM");
      await r.exited;
    }
  }

  get last(): InProcessRunner {
    const r = this.runners[this.runners.length - 1];
    if (!r) throw new Error("还没有起 runner");
    return r;
  }
}

/** 一个 Claude 条目（默认是内置的 rt:claude，API 密钥、走代理）。 */
export function runtime(over: Partial<AgentRuntime> = {}): AgentRuntime {
  return AgentRuntime.parse({
    id: "rt:claude",
    kind: "claude",
    name: "claude",
    source: "builtin",
    enabled: true,
    accountId: "acc:claude",
    claude: { auth: "api_key", configDir: null, executable: null },
    modelApi: { upstreamUrl: "https://api.anthropic.com", secretName: "anthropic", useProxy: true },
    status: { state: "unknown" },
    createdAt: "2026-11-18T00:00:00.000Z",
    updatedAt: "2026-11-18T00:00:00.000Z",
    ...over,
  });
}
