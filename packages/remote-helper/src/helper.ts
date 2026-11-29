// SPDX-License-Identifier: GPL-3.0-or-later
// 助手的运行框架（m7-spec 3.5、3.6、4.3）：先输出握手行，再等本机的 HELLO，核对后回自己的 HELLO，然后处理请求。
// 断线（stdin EOF、90 秒没收到任何东西、协议错误）或收到 SIGHUP / SIGTERM 时调 shutdown 收尾，然后结束。
//
// H1 只做框架。进程隔离方式、上一次留下的进程的清理（4.4）、proc.* 等操作由 H2 经 prepare / handlers / shutdown 接进来，
// 转发端口由 R1 接进来；没接时 prepare 报最保守的"进程组"方式、没有转发端口、清理结果为空。
import type { Readable, Writable } from "node:stream";
import type { HelperFacts } from "./facts.ts";
import { helperBannerLine } from "./protocol/banner.ts";
import { INSTANCE_ID_RE, LIMITS, NONCE_RE, PROTOCOL_VERSION } from "./protocol/constants.ts";
import { ProtocolError } from "./protocol/errors.ts";
import { type CloseReason, type HeartbeatOptions, Mux } from "./protocol/mux.ts";
import { type Handler, RpcServer } from "./protocol/rpc.ts";
import { type CleanupResult, type IsolationMode, type LocalHello, limitsEqual, type Op } from "./protocol/schema.ts";

export interface PrepareResult {
  isolation: IsolationMode;
  forwardPort: number | null;
  cleanup: CleanupResult;
}

export type ShutdownReason = CloseReason | { kind: "signal"; signal: string };

export interface HandlerDeps {
  mux: Mux;
  hello: LocalHello;
  rpc: RpcServer;
}

export interface HelperOptions {
  instanceId: string;
  nonce: string;
  input: Readable;
  output: Writable;
  log: (line: string) => void;
  facts: () => Promise<HelperFacts>;
  /** 回 HELLO 之前做的事（拿单实例锁、清理上一次留下的、开转发端口）。facts 是这次读到的身份事实（4.4 核对用）。 */
  prepare?: (hello: LocalHello, facts: HelperFacts) => Promise<PrepareResult>;
  /** 各 op 的处理函数。握手过了之后建。 */
  handlers?: (deps: Omit<HandlerDeps, "rpc"> & { emit: RpcServer["emitEvent"] }) => Partial<Record<Op, Handler>>;
  /** 断线收尾（4.3 的 1～5 步）。 */
  shutdown?: (reason: ShutdownReason) => Promise<void>;
  heartbeat?: HeartbeatOptions | null;
}

const DEFAULT_PREPARE = async (): Promise<PrepareResult> => ({
  isolation: "pgroup",
  forwardPort: null,
  cleanup: { gone: [], stuck: [], unknown: [] },
});

export class Helper {
  readonly mux: Mux;
  /** 收尾完了，带断开的原因。 */
  readonly done: Promise<ShutdownReason>;
  private resolveDone!: (r: ShutdownReason) => void;
  private signal: string | null = null;
  private rpc: RpcServer | null = null;

  private readonly opts: HelperOptions;

  constructor(opts: HelperOptions) {
    this.opts = opts;
    if (!INSTANCE_ID_RE.test(opts.instanceId)) throw new Error("实例编号不合格");
    if (!NONCE_RE.test(opts.nonce)) throw new Error("随机数不合格");
    this.done = new Promise((r) => (this.resolveDone = r));
    // 握手行在任何帧之前
    opts.output.write(helperBannerLine(opts.nonce));
    this.mux = new Mux({
      role: "helper",
      input: opts.input,
      output: opts.output,
      log: opts.log,
      ...(opts.heartbeat === undefined ? {} : { heartbeat: opts.heartbeat }),
    });
    this.mux.once("hello", (hello) => {
      this.handshake(hello as LocalHello).catch((err: unknown) => {
        if (this.mux.closed) return;
        opts.log(`握手失败：${err instanceof Error ? err.message : String(err)}`);
        this.mux.close({ kind: "closed", message: "握手失败" });
      });
    });
    this.mux.once("close", (reason) => {
      void this.finish(this.signal === null ? reason : { kind: "signal", signal: this.signal });
    });
  }

  /** 收到 SIGHUP / SIGTERM。 */
  stop(signal: string): void {
    if (this.mux.closed) return;
    this.signal = signal;
    this.mux.close({ kind: "closed", message: `收到 ${signal}` });
  }

  private async handshake(hello: LocalHello): Promise<void> {
    if (hello.instanceId !== this.opts.instanceId) {
      this.mux.protocolError(new ProtocolError("HELLO 里的实例编号和启动参数不一样"));
      return;
    }
    if (!limitsEqual(hello.limits, LIMITS)) {
      this.mux.protocolError(new ProtocolError("HELLO 里的限额和助手内置的不一样"));
      return;
    }
    const facts = await this.opts.facts();
    if (this.mux.closed) return;
    const prep = await (this.opts.prepare ?? DEFAULT_PREPARE)(hello, facts);
    if (this.mux.closed) return;
    const emitBox: { rpc: RpcServer | null } = { rpc: null };
    const handlers =
      this.opts.handlers?.({ mux: this.mux, hello, emit: (evt) => emitBox.rpc?.emitEvent(evt) }) ?? {};
    this.rpc = new RpcServer(this.mux, handlers);
    emitBox.rpc = this.rpc;
    this.mux.sendHello({
      protocol: PROTOCOL_VERSION,
      helperVersion: facts.helperVersion,
      bootId: facts.bootId,
      identity: facts.identity,
      isolation: prep.isolation,
      forwardPort: prep.forwardPort,
      cleanup: prep.cleanup,
    });
  }

  private async finish(reason: ShutdownReason): Promise<void> {
    try {
      await this.opts.shutdown?.(reason);
    } catch (err) {
      this.opts.log(`收尾出错：${err instanceof Error ? err.message : String(err)}`);
    }
    this.resolveDone(reason);
  }
}
