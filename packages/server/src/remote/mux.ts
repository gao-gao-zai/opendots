// SPDX-License-Identifier: GPL-3.0-or-later
// 本机这一端的帧编解码和多路复用（m7-spec 3.2、3.6）。协议本身（帧、多路复用、流量控制、控制帧优先、zod schema）在
// @opendots/remote-helper/protocol，两边共用；这里只包一层本机要的：
//   - 找握手行（3.5）：ssh 的 stdout 先是 shell 启动文件可能打印的东西，再是 `OPENDOTS-HELPER/1 <随机数>`，之后全是帧。
//     只在前 64 KiB 里找，前面的输出交给调用方记日志后丢掉；找到后把剩下的字节原样接给 Mux。
//   - 握手：本机先发 HELLO（实例编号、协议版本、限额、机器设置、runner 的哈希、临时目录的保留名单），等助手回 HELLO。
//   - 心跳（3.6）：Mux 每 15 秒发 PING，45 秒内没收到任何字节（不只是 PONG）才断开。控制帧排在 DATA 前面。
//   - 助手不可信（14.4）：HELLO、RES、EVT 都经 zod 校验（Mux、RpcClient 做），不合格按协议错误断开。
import { PassThrough, type Readable, type Writable } from "node:stream";
import {
  BannerScanner,
  type CloseReason,
  ConnectionClosedError,
  type Evt,
  type HeartbeatOptions,
  type HelperHello,
  type IsolationMode,
  LIMITS,
  type LocalHello,
  Mux,
  type Op,
  PROTOCOL_VERSION,
  RpcClient,
  type RequestOptions,
} from "@opendots/remote-helper/protocol";
import type { MachineSettings, RemoteIsolation } from "@opendots/contracts";

// ---------- 握手行 ----------

export type BannerOutcome =
  /** 找到了。`frames` 是握手行之后的字节流（已经是帧了），`discarded` 是行前面被丢掉的输出。 */
  | { kind: "found"; frames: Readable; discarded: Buffer }
  /** 前 64 KiB 里没有握手行。 */
  | { kind: "overflow"; discarded: Buffer }
  /** 还没找到 stdout 就结束了（run.sh 报错退出、ssh 断了）。 */
  | { kind: "ended"; discarded: Buffer }
  /** 等太久。 */
  | { kind: "timeout"; discarded: Buffer };

/**
 * 在 stdout 上找握手行（3.5）。找到后 stdout 剩下的字节都进返回的 `frames`（它跟着 stdout 结束、出错）。
 * 没找到（超量、结束、超时）时不再读 stdout。
 */
export function awaitHelperBanner(stdout: Readable, nonce: string, opts: { timeoutMs: number; limit?: number }): Promise<BannerOutcome> {
  const scanner = new BannerScanner(nonce, opts.limit);
  const seen: Buffer[] = [];
  let seenBytes = 0;
  const cap = (opts.limit ?? 64 * 1024) + 1024;
  return new Promise((resolve) => {
    let done = false;
    const discarded = (): Buffer => Buffer.concat(seen).subarray(0, cap);
    const finish = (o: BannerOutcome): void => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      stdout.off("data", onData);
      stdout.off("end", onEnd);
      stdout.off("close", onEnd);
      stdout.off("error", onEnd);
      resolve(o);
    };
    const onData = (chunk: Buffer): void => {
      if (seenBytes < cap) {
        seen.push(chunk);
        seenBytes += chunk.length;
      }
      const r = scanner.push(chunk);
      if (r.state === "pending") return;
      if (r.state === "overflow") {
        stdout.pause();
        finish({ kind: "overflow", discarded: Buffer.from(r.discarded) });
        return;
      }
      const frames = new PassThrough({ highWaterMark: 1024 * 1024 });
      if (r.rest.length > 0) frames.write(Buffer.from(r.rest));
      // 先摘掉自己的监听，再把 stdout 接到 frames 上（pipe 管背压：Mux 只在 data 事件里读，不会堆积）
      finish({ kind: "found", frames, discarded: Buffer.from(r.discarded) });
      stdout.on("error", (e) => frames.destroy(e));
      stdout.pipe(frames);
    };
    const onEnd = (): void => finish({ kind: "ended", discarded: discarded() });
    const timer = setTimeout(() => {
      stdout.pause();
      finish({ kind: "timeout", discarded: discarded() });
    }, opts.timeoutMs);
    timer.unref?.();
    stdout.on("data", onData);
    stdout.once("end", onEnd);
    stdout.once("close", onEnd);
    stdout.once("error", onEnd);
  });
}

// ---------- HELLO ----------

/** 机器设置里给助手的部分（3.5"握手"）：路径、代理、要继承的环境变量名。别的设置（并发上限）不发。 */
export function helperSettings(s: MachineSettings): LocalHello["settings"] {
  const paths: LocalHello["settings"]["paths"] = {};
  for (const k of ["node", "git", "codex", "claude"] as const) {
    const v = s.paths[k];
    if (v !== undefined) paths[k] = v;
  }
  const proxy: LocalHello["settings"]["proxy"] = {};
  for (const k of ["https", "http", "all", "noProxy"] as const) {
    const v = s.proxy[k];
    if (v !== undefined) proxy[k] = v;
  }
  return { paths, proxy, inheritEnv: [...s.inheritEnv] };
}

export interface LocalHelloInput {
  instanceId: string;
  settings: MachineSettings;
  /** claude-runner.mjs 的 sha256；还不传 runner 时为 null（A2 接）。 */
  claudeRunnerHash: string | null;
  /** 临时目录的保留名单（4.4 第 3 步）。 */
  keepTmp: { agents: string[]; runs: string[] };
}

export function buildLocalHello(i: LocalHelloInput): LocalHello {
  return {
    protocol: PROTOCOL_VERSION,
    instanceId: i.instanceId,
    limits: { ...LIMITS },
    settings: helperSettings(i.settings),
    claudeRunnerHash: i.claudeRunnerHash,
    keepTmp: { agents: [...i.keepTmp.agents], runs: [...i.keepTmp.runs] },
  };
}

/** 助手报的隔离方式（H 的写法）→ 合同里的写法（C/machine.ts 的 RemoteIsolation）。 */
export function isolationOf(mode: IsolationMode): RemoteIsolation {
  switch (mode) {
    case "systemd-user":
      return "systemd_user_scope";
    case "systemd-system":
      return "systemd_system_scope";
    case "cgroup":
      return "cgroup";
    case "pgroup":
      return "pgroup";
  }
}

/** 断开原因写给人看的话（4.6 第 1 条的 reason）。 */
export function closeReasonText(r: CloseReason): string {
  switch (r.kind) {
    case "eof":
      return "ssh 连接断了";
    case "idle_timeout":
      return `${Math.round(r.idleMs / 1000)} 秒没收到服务器的任何数据，当作断线`;
    case "protocol":
      return r.limit ? `服务器发来的数据超限：${r.message}` : `服务器违反协议：${r.message}`;
    case "io_error":
      return `和服务器的连接读写出错：${r.message}`;
    case "send_overflow":
      return `服务器不读本机发过去的数据：${r.message}`;
    case "closed":
      return r.message;
  }
}

// ---------- 一条连接上的会话 ----------

export class HandshakeError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "HandshakeError";
  }
}

export interface LocalMuxOptions {
  /** 助手发来的字节（握手行之后）。 */
  input: Readable;
  /** 发给助手的字节（ssh 的 stdin）。 */
  output: Writable;
  log?: (line: string) => void;
  /** 不给按 3.6 的数字（15 秒 PING、45 秒没收到任何东西断开）。 */
  heartbeat?: HeartbeatOptions | null;
}

/**
 * 本机这一端：一个 Mux（本机角色）加一个 RpcClient。握手（HELLO 来回）、请求、事件、关闭。
 * 断开（对方 EOF、心跳超时、协议错误、本机关）都经 `closed` 报出来，只报一次。
 */
export class LocalMuxSession {
  readonly mux: Mux;
  readonly rpc: RpcClient;
  /** 断开的原因（只 resolve 一次）。 */
  readonly closed: Promise<CloseReason>;
  private helloValue: HelperHello | null = null;

  constructor(opts: LocalMuxOptions) {
    this.mux = new Mux({
      role: "local",
      input: opts.input,
      output: opts.output,
      ...(opts.log ? { log: opts.log } : {}),
      ...(opts.heartbeat === undefined ? {} : { heartbeat: opts.heartbeat }),
    });
    this.rpc = new RpcClient(this.mux);
    this.closed = new Promise((resolve) => {
      if (this.mux.reason) resolve(this.mux.reason);
      else this.mux.once("close", resolve);
    });
  }

  /** 握手完成后助手的 HELLO。 */
  get hello(): HelperHello {
    if (this.helloValue === null) throw new Error("握手还没完成");
    return this.helloValue;
  }

  get isClosed(): boolean {
    return this.mux.closed;
  }

  /** 发本机的 HELLO，等助手回 HELLO（已按 schema 校验）。超时、连接先断了都抛 HandshakeError。 */
  handshake(hello: LocalHello, timeoutMs: number): Promise<HelperHello> {
    return new Promise((resolve, reject) => {
      let settled = false;
      const done = (fn: () => void): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        this.mux.off("hello", onHello);
        this.mux.off("close", onClose);
        fn();
      };
      const onHello = (h: unknown): void =>
        done(() => {
          this.helloValue = h as HelperHello;
          resolve(this.helloValue);
        });
      const onClose = (r: CloseReason): void => done(() => reject(new HandshakeError(`握手时${closeReasonText(r)}`)));
      const timer = setTimeout(() => {
        done(() => reject(new HandshakeError(`${Math.round(timeoutMs / 1000)} 秒内没等到助手的 HELLO`)));
        this.close({ kind: "closed", message: "握手超时" });
      }, timeoutMs);
      timer.unref?.();
      this.mux.on("hello", onHello);
      this.mux.on("close", onClose);
      try {
        this.mux.sendHello(hello);
      } catch (e) {
        done(() => reject(e instanceof ConnectionClosedError ? new HandshakeError("握手时连接已经断了") : e));
      }
    });
  }

  /** 发一个请求（结果有 schema 的按 schema 校验过）。连接断了抛 ConnectionClosedError。 */
  request(op: Op, params: unknown, opts: RequestOptions = {}): Promise<unknown> {
    return this.rpc.request(op, params, opts);
  }

  /** 订阅助手的事件。返回取消订阅的函数。 */
  onEvent(listener: (evt: Evt) => void): () => void {
    this.mux.on("evt", listener);
    return () => this.mux.off("evt", listener);
  }

  close(reason: CloseReason = { kind: "closed", message: "本机关闭" }): void {
    this.mux.close(reason);
  }
}
