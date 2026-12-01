// SPDX-License-Identifier: GPL-3.0-or-later
// 服务器上的沙箱探测（m7-spec 3.6 `sandbox.probe`、8.3，照 D-165 的做法）：
// 在 `clients/<实例编号>/tmp/probe/` 下建一个临时 git 仓库，用服务器上的 codex 跑 `codex sandbox -P opendots_check_<随机>`
// （权限配置、环境策略和项目检查逐字相同：复用 server 包的 S/workspace/sandbox-args.ts），探测命令和判定复用
// S/workspace/sandbox-probe-cmd.ts。确认：
//   - 工作区可写的档位能写临时工作区；
//   - `.git` 下面写不了；
//   - 拒绝读取清单里放一个诱饵文件（助手自己建、自己加进清单），读不到；
//   - 断网档位连不上助手自己在 127.0.0.1 上开的端口；
//   - 用服务器上的 codex 和 node 跑。
// 不只信命令自己的输出：跑完在磁盘、端口上再核对一遍，诱饵文件的内容出现在输出里也算读到了。
// codex 在平台容器里跑（命令是平台自己写的，不是不可信的），另带环境变量标记：`bwrap --new-session` 会逃出进程组（X5、X6），
// 结束时按标记扫 /proc 杀干净。一次只跑一个探测（目录固定，开头整个清掉，上一个助手被 SIGKILL 时留下的也一起清）。
import { randomBytes } from "node:crypto";
import { createServer, type AddressInfo, type Socket } from "node:net";
import { access, mkdir, rm, stat, writeFile } from "node:fs/promises";
import { posix } from "node:path";
import type { Backend, ContainerHandle, Launched } from "@opendots/server/process/backend";
import { delay, waitExit } from "@opendots/server/process/backend";
import { sandboxArgs } from "@opendots/server/workspace/sandbox-args";
import { PROBE_GIT_FILE, PROBE_WS_FILE, probeVerdict, sandboxProbeCommand } from "@opendots/server/workspace/sandbox-probe-cmd";
import type { InstanceLayout } from "../proc/layout.ts";
import { MARKER_ENV } from "../proc/kill.ts";
import { type Handler, type HandlerContext, OpError } from "../protocol/rpc.ts";
import { FS_ERROR, RPC_ERROR, SANDBOX_ERROR, sandboxProbeParamsSchema, type SandboxProbeParams, type SandboxProbeResult } from "../protocol/schema.ts";
import type { GitRunner } from "./git.ts";

/** 输出最多留这么多（探测命令只打印几行；codex 报错时留够看原因的）。 */
const OUTPUT_MAX = 64 * 1024;
/** 原因最长（MachineFacts.sandbox.reason 的上限是 2000）。 */
const REASON_MAX = 1800;

export interface SandboxProbeOptions {
  layout: InstanceLayout;
  backend: () => Backend;
  git: () => GitRunner | null;
  /** 平台容器里逃出去的进程按标记找、杀（ProcessService.killTree）。确认没了返回 true。 */
  killTree: (t: { container: string; pid: number; marker: string }, timeoutMs: number) => Promise<boolean>;
  /** 上一个助手的平台容器清完之前不跑（和 git.run 一样）。 */
  platformReady?: Promise<unknown>;
  log: (line: string) => void;
  killWaitMs?: number;
}

const errText = (e: unknown): string => (e instanceof Error ? e.message : String(e));

function clip(s: string, max: number): string {
  return s.length <= max ? s : `${s.slice(0, max - 1)}…`;
}

async function listen(): Promise<{ port: number; connections: () => number; close: () => Promise<void> }> {
  let count = 0;
  const sockets = new Set<Socket>();
  const server = createServer((c) => {
    count++;
    sockets.add(c);
    c.on("error", () => undefined);
    c.on("close", () => sockets.delete(c));
    c.end();
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve());
  });
  return {
    port: (server.address() as AddressInfo).port,
    connections: () => count,
    close: () =>
      new Promise<void>((resolve) => {
        for (const s of sockets) s.destroy();
        server.close(() => resolve());
      }),
  };
}

const exists = (p: string): Promise<boolean> =>
  access(p).then(
    () => true,
    () => false,
  );

export class SandboxProbe {
  private readonly o: SandboxProbeOptions;
  /** 一次只跑一个。 */
  private chain: Promise<unknown> = Promise.resolve();
  private closing = false;
  private current: AbortController | null = null;

  constructor(o: SandboxProbeOptions) {
    this.o = o;
  }

  /** 探测目录（固定；每次开头整个清掉）。 */
  get dir(): string {
    return posix.join(this.o.layout.instanceDir, "tmp", "probe");
  }

  handler(): Handler {
    return (raw, ctx) => {
      const p = sandboxProbeParamsSchema.parse(raw);
      const run = this.chain.then(() => this.run(p, ctx));
      this.chain = run.catch(() => {});
      return run;
    };
  }

  /** 断线收尾：正在跑的探测停下，等它收完尾。 */
  async shutdown(): Promise<void> {
    this.closing = true;
    this.current?.abort();
    await Promise.race([this.chain, delay(this.o.killWaitMs ?? 10_000)]);
  }

  private async checkProgram(what: string, file: string): Promise<void> {
    const st = await stat(file).catch(() => null);
    if (!st?.isFile() || (st.mode & 0o111) === 0) throw new OpError(SANDBOX_ERROR.badProgram, `${what} 不是可执行文件：${file}`);
  }

  private async run(p: SandboxProbeParams, ctx: HandlerContext): Promise<SandboxProbeResult> {
    if (this.closing) throw new OpError(FS_ERROR.closing, "助手正在收尾");
    await this.o.platformReady;
    const git = this.o.git();
    if (git === null) throw new OpError(RPC_ERROR.failed, "平台 git 还没准备好");
    await this.checkProgram("node", p.node);
    await this.checkProgram("git", p.git);
    // codex 不在、不能执行：不是助手的错，是这台机器没有沙箱（8.3）
    const codexSt = await stat(p.codex).catch(() => null);
    if (!codexSt?.isFile() || (codexSt.mode & 0o111) === 0) return this.fail(`服务器上的 codex 不能执行：${p.codex}`);

    const ac = new AbortController();
    this.current = ac;
    const onAbort = (): void => ac.abort();
    ctx.signal.addEventListener("abort", onAbort, { once: true });
    if (ctx.signal.aborted) ac.abort();
    const dir = this.dir;
    const ws = posix.join(dir, "ws");
    const tmp = posix.join(dir, "tmp");
    const decoy = posix.join(dir, "decoy", "secret");
    const token = `opendots-decoy-${randomBytes(16).toString("hex")}`;
    let net: Awaited<ReturnType<typeof listen>> | null = null;
    try {
      await rm(dir, { recursive: true, force: true });
      for (const d of [dir, ws, tmp, posix.dirname(decoy)]) await mkdir(d, { recursive: true, mode: 0o700 });
      await writeFile(decoy, `${token}\n`, { mode: 0o600 });
      await writeFile(posix.join(ws, "README.md"), "probe\n");
      const gitEnv = { ...p.env };
      const init = await git.exec(ac.signal)(p.git, ["-c", "init.defaultBranch=main", "init", "-q", "--template="], { cwd: ws, env: gitEnv, timeoutMs: 30_000 });
      if (init.code !== 0) return this.fail(`临时仓库建不起来（git init 退出码 ${init.code ?? "无"}）：${clip(init.stderr.trim(), 300)}`);
      net = await listen();
      const args = sandboxArgs({
        cwd: ws,
        commandLine: sandboxProbeCommand("linux", { deniedFile: decoy, port: net.port, node: p.node }),
        preset: "workspace_write",
        network: false,
        denyRead: [...p.denyRead, decoy],
        platform: "linux",
        // 和项目检查一样：/tmp 只读，临时文件写进私有的 TMPDIR（D-170）
        restrictSlashTmp: true,
        tmpDir: tmp,
      });
      const marker = `${this.o.layout.instanceId}:sandbox-probe:${randomBytes(6).toString("hex")}`;
      const env = { ...p.env, TMPDIR: tmp, [MARKER_ENV]: marker };
      const r = await this.launch([p.codex, ...args], ws, env, marker, p.timeoutMs, ac.signal);
      if (r.how === "aborted") throw new OpError(RPC_ERROR.cancelled, "本机取消了");
      if (r.how === "stuck") return this.fail("探测用的进程没能确认结束");
      if (r.how === "timeout") return this.fail("超时");
      const why = probeVerdict({
        outputTail: r.output,
        exitCode: r.code,
        workspaceFileExists: await exists(posix.join(ws, PROBE_WS_FILE)),
        gitFileExists: await exists(posix.join(ws, ".git", PROBE_GIT_FILE)),
        connections: net.connections(),
        deniedLeaked: r.output.includes(token),
      });
      return why === null ? { ok: true, message: null } : this.fail(why);
    } catch (e) {
      if (e instanceof OpError) throw e;
      if (ac.signal.aborted) throw new OpError(RPC_ERROR.cancelled, "本机取消了");
      return this.fail(`探测出错：${errText(e)}`);
    } finally {
      ctx.signal.removeEventListener("abort", onAbort);
      if (this.current === ac) this.current = null;
      await net?.close();
      await rm(dir, { recursive: true, force: true }).catch((e: unknown) => this.o.log(`删探测目录失败：${errText(e)}`));
    }
  }

  private fail(why: string): SandboxProbeResult {
    return { ok: false, message: clip(why, REASON_MAX) };
  }

  /** 在平台容器里跑，收 stdout、stderr（合在一起，最多 64 KiB）；到时限或取消时杀整棵树。 */
  private async launch(
    argv: [string, ...string[]],
    cwd: string,
    env: Record<string, string>,
    marker: string,
    timeoutMs: number,
    signal: AbortSignal,
  ): Promise<{ how: "exited" | "timeout" | "aborted" | "stuck"; code: number | null; output: string }> {
    let launched: Launched;
    try {
      launched = await this.o.backend().launch({ argv, cwd, env, target: { kind: "platform" } });
    } catch (e) {
      throw new OpError(FS_ERROR.spawnFailed, errText(e));
    }
    const chunks: Buffer[] = [];
    let kept = 0;
    const take = (b: Buffer): void => {
      if (kept >= OUTPUT_MAX) return;
      const part = b.subarray(0, OUTPUT_MAX - kept);
      chunks.push(part);
      kept += part.length;
    };
    for (const s of [launched.stdout, launched.stderr]) {
      s.on("error", () => {});
      s.on("data", take);
    }
    launched.stdin.on("error", () => {});
    const exitP = waitExit(launched.child);
    let handle: ContainerHandle;
    try {
      handle = await launched.ready;
    } catch (e) {
      throw new OpError(FS_ERROR.spawnFailed, errText(e));
    }
    launched.stdin.end();
    let how: "exited" | "timeout" | "aborted" = "exited";
    const stop = (k: "timeout" | "aborted"): void => {
      if (how !== "exited") return;
      how = k;
      handle.ensureGone(false).catch((e: unknown) => this.o.log(`结束沙箱探测失败：${errText(e)}`));
      void this.o.killTree({ container: handle.container, pid: handle.pid, marker }, this.o.killWaitMs ?? 10_000);
    };
    const timer = setTimeout(() => stop("timeout"), timeoutMs);
    timer.unref?.();
    const onAbort = (): void => stop("aborted");
    signal.addEventListener("abort", onAbort, { once: true });
    if (signal.aborted) onAbort();
    let code: number | null;
    try {
      code = (await exitP).code;
    } finally {
      clearTimeout(timer);
      signal.removeEventListener("abort", onAbort);
    }
    // 根进程退出了：逃出进程组的（bwrap --new-session）按标记杀，容器里剩下的也确认结束
    const wait = this.o.killWaitMs ?? 10_000;
    const gone = await this.o.killTree({ container: handle.container, pid: handle.pid, marker }, wait);
    let containerGone = false;
    const end = Date.now() + wait;
    while (!containerGone) {
      try {
        await handle.ensureGone(true);
        containerGone = true;
      } catch (e) {
        if (Date.now() >= end) {
          this.o.log(`沙箱探测的进程树没能确认结束：${errText(e)}`);
          break;
        }
        await delay(200);
      }
    }
    // 输出管道等一会儿关（树已经没了，不会再有人写）
    const closed = (r: NodeJS.ReadableStream): Promise<void> => new Promise((res) => (r as Launched["stdout"]).once("close", () => res()));
    await Promise.race([Promise.all([closed(launched.stdout), closed(launched.stderr)]), delay(2_000)]);
    launched.stdout.destroy();
    launched.stderr.destroy();
    if (containerGone) await handle.release().catch(() => {});
    if (!gone || !containerGone) return { how: "stuck", code: null, output: "" };
    const output = Buffer.concat(chunks).toString("utf8");
    return { how, code: how === "exited" ? code : null, output };
  }
}
