// SPDX-License-Identifier: GPL-3.0-or-later
// RemoteExec（m7-spec 3.2、6.1）：git 的 Exec 接口，经助手的 `git.run` 在服务器上跑平台 git。
// - stdout、stderr 经两个本机开的通道流回来；RES 是控制帧、排在数据前面，所以要等 RES 加两个通道都收完。
// - 时限：助手到点自己杀（结果里 timedOut）；本机另有一个晚 30 秒的计时器兜底（发 cancel）。
// - 连不上、连接中途断了：抛 MachineUnavailableError（执行器不记失败，等机器连上再做，4.8）。
// - 助手不可信：结果按 schema 校验过（RpcClient），收到的字节数和结果里报的对不上、超过上限，都算错。
// 这里不碰本机的 fs、child_process、path（12.4 第 5 条）。
import {
  type Channel,
  ConnectionClosedError,
  GIT_RUN_MAX_STDERR,
  GIT_RUN_MAX_STDOUT,
  type GitRunParams,
  gitRunParamsSchema,
  gitRunResultSchema,
  ProtocolError,
  RemoteOpError,
} from "@opendots/remote-helper/protocol";
import type { Exec, ExecResult } from "../git/exec.ts";
import { MachineUnavailableError } from "./errors.ts";
import type { LocalMuxSession } from "./mux.ts";

/** 本机计时器比助手的晚这么久才动手（助手自己到点会杀，本机这个只防助手不回）。 */
export const REMOTE_EXEC_GRACE_MS = 30_000;
/** 这几种错是助手在调处理函数之前回的（处理函数一开头就接下通道，之后的错误都是接下以后的）。 */
const NOT_ACCEPTED: ReadonlySet<string> = new Set(["bad_params", "unsupported_op"]);
/** 调用方没给时限时用的（Git 总会给）。 */
const DEFAULT_TIMEOUT_MS = 5 * 60_000;

export interface RemoteSessionSource {
  machineId: string;
  /** 这台机器现在连着的会话（握手过了、身份对得上）；没连着为 null。 */
  session: () => LocalMuxSession | null;
}

function abortError(): Error {
  const e = new Error("操作已取消");
  e.name = "AbortError";
  return e;
}

/** 等通道读完（END）或者关掉（RST、连接断了）。读到的字节交给 onData。 */
function drain(ch: Channel, onData: (b: Buffer) => void): Promise<"end" | "closed"> {
  return new Promise((resolve) => {
    let done = false;
    const finish = (how: "end" | "closed"): void => {
      if (done) return;
      done = true;
      resolve(how);
    };
    ch.on("data", (b: Buffer) => onData(b));
    ch.once("end", () => finish("end"));
    ch.once("close", () => finish("closed"));
    ch.once("error", () => finish("closed"));
  });
}

/** 收一个通道，最多留 max 字节。 */
class Sink {
  readonly chunks: Buffer[] = [];
  bytes = 0;
  kept = 0;
  private readonly max: number;
  constructor(max: number) {
    this.max = max;
  }
  push(b: Buffer): void {
    this.bytes += b.length;
    if (this.kept >= this.max) return;
    const take = b.subarray(0, this.max - this.kept);
    this.chunks.push(take);
    this.kept += take.length;
  }
  text(): string {
    return Buffer.concat(this.chunks).toString("utf8");
  }
}

export function createRemoteExec(src: RemoteSessionSource): Exec {
  const unavailable = (why: string) => new MachineUnavailableError(src.machineId, `服务器 ${src.machineId} ${why}`);
  return async (file, args, opts): Promise<ExecResult> => {
    if (opts.signal?.aborted) throw abortError();
    const timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    const base: GitRunParams = {
      binary: file,
      args: [...args],
      cwd: opts.cwd,
      env: opts.env,
      input: opts.input ?? null,
      timeoutMs,
      maxStdout: GIT_RUN_MAX_STDOUT,
      lockEvidence: opts.lockEvidence === true,
      stdio: { stdout: 1, stderr: 3 },
    };
    // 先在本机校验：助手校验不过时不会接下通道，之后发到那两个通道上的帧会被当成协议错误
    const pre = gitRunParamsSchema.safeParse(base);
    if (!pre.success) throw new Error(`git.run 的参数不合格：${pre.error.issues[0]?.message ?? ""}`);
    const s = src.session();
    if (s === null || s.isClosed) throw unavailable("现在连不上，等它连上再做");

    let out: Channel;
    let err: Channel;
    try {
      out = s.mux.openChannel();
      err = s.mux.openChannel();
    } catch (e) {
      if (s.isClosed) throw unavailable("的连接断了");
      throw e;
    }
    // 本机不往这两个通道写：END 先排着，establish 之后发出去
    out.end();
    err.end();
    const stdout = new Sink(GIT_RUN_MAX_STDOUT);
    const stderr = new Sink(GIT_RUN_MAX_STDERR);
    const outDone = drain(out, (b) => stdout.push(b));
    const errDone = drain(err, (b) => stderr.push(b));

    const ac = new AbortController();
    let backstop = false;
    const timer = setTimeout(() => {
      backstop = true;
      ac.abort();
    }, timeoutMs + REMOTE_EXEC_GRACE_MS);
    timer.unref?.();
    const signal = opts.signal ? AbortSignal.any([opts.signal, ac.signal]) : ac.signal;

    let raw: unknown;
    try {
      raw = await s.request("git.run", { ...base, stdio: { stdout: out.id, stderr: err.id } }, { signal });
    } catch (e) {
      clearTimeout(timer);
      if (e instanceof RemoteOpError && NOT_ACCEPTED.has(e.code)) {
        // 助手没走到处理函数，没接下这两个通道：不能往上面发东西（对它来说是没开过的通道）
        out.destroy();
        err.destroy();
        throw new Error(`服务器上的 git 没跑成（${e.code}）：${e.message}`);
      }
      out.establish();
      err.establish();
      if (opts.signal?.aborted) {
        out.destroy();
        err.destroy();
        throw abortError();
      }
      if (backstop) {
        out.destroy();
        err.destroy();
        return { code: null, stdout: stdout.text(), stderr: stderr.text(), timedOut: true };
      }
      if (e instanceof ConnectionClosedError || e instanceof ProtocolError || s.isClosed) throw unavailable("的连接断了，git 没跑完");
      if (e instanceof RemoteOpError) {
        // 助手接下通道以后才会回错：剩下的输出收完再报，免得通道留着
        await Promise.race([Promise.all([outDone, errDone]), s.closed]);
        throw new Error(`服务器上的 git 没跑成（${e.code}）：${e.message}`);
      }
      throw e;
    }
    clearTimeout(timer);
    out.establish();
    err.establish();
    const result = gitRunResultSchema.parse(raw);
    const [o, r] = await Promise.all([outDone, errDone]);
    if (o !== "end" || r !== "end") throw unavailable("的连接断了，git 的输出没收完");
    if (stdout.bytes !== result.stdoutBytes || stdout.bytes > GIT_RUN_MAX_STDOUT) {
      throw new Error(`服务器上的 git 输出对不上：收到 ${stdout.bytes} 字节，助手说是 ${result.stdoutBytes} 字节`);
    }
    return {
      code: result.timedOut ? null : result.code,
      stdout: stdout.text(),
      stderr: stderr.text(),
      ...(result.timedOut ? { timedOut: true } : {}),
    };
  };
}
