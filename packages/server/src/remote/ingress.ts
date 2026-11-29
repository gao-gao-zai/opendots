// SPDX-License-Identifier: GPL-3.0-or-later
// 本机这头的转发（m7-spec 5.2）：服务器上的 Agent 经助手的转发端口连回来，每条连接是助手开的一个偶数通道（OPEN{kind:"ingress"}）。
//
// - 每台机器一个**不监听**的 http.Server：通道来了 `server.emit("connection", 通道)`，交给它解析 HTTP。
//   不 listen、不碰主 HTTP 端口、不挂 /p/ 和 /dot-mcp；不装 upgrade、connect 的监听（CONNECT 由 Node 直接断开，
//   带 Upgrade 的不当升级处理，照普通请求交给下面拒掉）。
// - 只放行请求目标正好是 /mcp 或 /mcp?... 的，交给 report.handleIngress(req, res, {machineId, remotePort})；别的一律 404。
//   Host、Origin、令牌由 handleIngress 核对（5.3）。
// - 通道不是 net.Socket：补上 http.Server 用到的 setTimeout（keep-alive 的空闲超时靠它，免得空闲的连接一直占着通道）、
//   setNoDelay、setKeepAlive，和 destroySoon（Connection: close 的响应回完后 Node 调它；没有它 Node 只 end()，
//   服务器那头的客户端不关的话，通道就半开着一直占着）：先 END，再等对方关，等不到就销毁（发 RST）。
// - 服务器是不可信的一方（14.4）：请求头大小照 Node 的默认上限，解析出错由 Node 回 400 后断开。
// - 请求头、整个请求的超时：Node 只在 'listening' 里才起 connectionsCheckingInterval 去查 headersTimeout、
//   requestTimeout（不监听的 server 上这两项都不生效，server.timeout 又默认是 0），连上不发、请求头发一半、
//   请求体慢慢滴的连接会一直占着通道（助手那头最多 32 个，这台机器上的 Agent 就都汇报不了）。
//   所以构造时手动 emit 一次 'listening'，让 Node 自己的检查跑起来（ingress.test.ts 盯着这一条，Node 改了会报）。
//   超时由 Node 以 ERR_HTTP_REQUEST_TIMEOUT 报 clientError，回 408 后断开。正在回的响应（SSE 之类）不受影响。
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { Duplex } from "node:stream";
import { type IngressContext, isIngressTarget } from "../mcp/report-server.ts";

export type IngressHandler = (req: IncomingMessage, res: ServerResponse, ctx: IngressContext) => Promise<void>;

export interface IngressLogger {
  warn(msg: string, data?: Record<string, unknown>): void;
}

/** 一条转发连接空闲多久（两次请求之间）就关掉：照 Node 默认的 keep-alive 超时。 */
export const INGRESS_KEEP_ALIVE_MS = 5_000;
/** 从连上（或上一个请求回完后来了第一个字节）到请求头收完的上限。汇报请求很小，比 Node 默认的 60 秒紧。 */
export const INGRESS_HEADERS_TIMEOUT_MS = 10_000;
/** 整个请求（请求头加请求体）收完的上限。比 Node 默认的 300 秒紧。 */
export const INGRESS_REQUEST_TIMEOUT_MS = 30_000;
/** 多久查一次上面两项。 */
export const INGRESS_TIMEOUT_CHECK_MS = 1_000;
/** 这头 END 了（响应带 Connection: close、超时、解析出错）以后等对方关多久，等不到就销毁通道。 */
export const INGRESS_LINGER_MS = 2_000;

export interface IngressGatewayOptions {
  keepAliveMs?: number;
  headersTimeoutMs?: number;
  requestTimeoutMs?: number;
  timeoutCheckMs?: number;
  lingerMs?: number;
}

function notFound(res: ServerResponse): void {
  res.writeHead(404, { "content-type": "application/json", connection: "close" });
  res.end(JSON.stringify({ jsonrpc: "2.0", error: { code: -32000, message: "Not Found" }, id: null }));
}

/** 一台机器的转发入口。连接断了（重连）不用换：端口按每个通道记，换了连接就是新的端口。 */
export class IngressGateway {
  readonly machineId: string;
  private readonly server: Server;
  private readonly ports = new WeakMap<object, number>();
  private readonly live = new Set<Duplex>();
  private closed = false;
  private readonly handler: IngressHandler;
  private readonly log: IngressLogger;
  private readonly lingerMs: number;

  constructor(machineId: string, handler: IngressHandler, log: IngressLogger, opts: IngressGatewayOptions = {}) {
    this.machineId = machineId;
    this.handler = handler;
    this.log = log;
    this.lingerMs = opts.lingerMs ?? INGRESS_LINGER_MS;
    // shouldUpgradeCallback 恒为 false：带 Upgrade 的请求不升级，当普通请求处理（handleIngress 再拒一次）
    const requestTimeout = opts.requestTimeoutMs ?? INGRESS_REQUEST_TIMEOUT_MS;
    const options = {
      keepAliveTimeout: opts.keepAliveMs ?? INGRESS_KEEP_ALIVE_MS,
      requestTimeout,
      headersTimeout: Math.min(opts.headersTimeoutMs ?? INGRESS_HEADERS_TIMEOUT_MS, requestTimeout),
      connectionsCheckingInterval: opts.timeoutCheckMs ?? INGRESS_TIMEOUT_CHECK_MS,
      shouldUpgradeCallback: () => false,
    };
    this.server = createServer(options as Parameters<typeof createServer>[0], (req, res) => this.onRequest(req, res));
    this.server.on("clientError", (err: Error & { code?: string }, socket: Duplex) => {
      const timedOut = err.code === "ERR_HTTP_REQUEST_TIMEOUT";
      const status = timedOut ? "408 Request Timeout" : "400 Bad Request";
      if (socket.writable && !socket.destroyed) {
        socket.write(`HTTP/1.1 ${status}\r\nConnection: close\r\n\r\n`);
        (socket as Duplex & { destroySoon(): void }).destroySoon();
      } else socket.destroy();
      if (timedOut) this.log.warn("服务器转发过来的请求太久没收完，断开", { machineId: this.machineId });
      else this.log.warn("服务器转发过来的请求解析不了", { machineId: this.machineId, code: err.code ?? null });
    });
    // 不监听，但要 Node 的请求头、请求超时检查跑起来（见文件头）。检查用的定时器是 unref 的，close() 里停掉。
    this.server.emit("listening");
  }

  /** 开着的转发通道数（测试看）。 */
  get channelCount(): number {
    return this.live.size;
  }

  /** 收一个助手开的转发通道。remotePort 是这条连接上助手报的转发端口。 */
  accept(ch: Duplex, remotePort: number): void {
    if (this.closed) {
      ch.destroy();
      return;
    }
    socketShims(ch, this.lingerMs);
    this.ports.set(ch, remotePort);
    this.live.add(ch);
    ch.once("close", () => this.live.delete(ch));
    this.server.emit("connection", ch);
  }

  /** 关掉所有转发通道（机器删了、OpenDots 关闭）。之后来的直接关。 */
  close(): void {
    this.closed = true;
    for (const ch of this.live) ch.destroy();
    this.live.clear();
    // 停掉超时检查的定时器（没在监听，net.Server 那头什么也不做）
    this.server.close();
  }

  private onRequest(req: IncomingMessage, res: ServerResponse): void {
    const remotePort = this.ports.get(req.socket);
    if (remotePort === undefined || !isIngressTarget(req.url) || req.headers.upgrade !== undefined || req.method === "CONNECT") {
      notFound(res);
      return;
    }
    this.handler(req, res, { machineId: this.machineId, remotePort }).catch((e: unknown) => {
      this.log.warn("服务器转发过来的汇报请求处理失败", { machineId: this.machineId, error: String(e) });
      if (!res.headersSent) {
        res.writeHead(500, { "content-type": "application/json", connection: "close" });
        res.end(JSON.stringify({ jsonrpc: "2.0", error: { code: -32000, message: "内部错误" }, id: null }));
      } else res.end();
    });
  }
}

/**
 * http.Server 会调 socket.setTimeout（keep-alive 的空闲超时、server.timeout）、setNoDelay、setKeepAlive。
 * 通道上补一个照 net.Socket 语义的 setTimeout：ms 内两头都没有数据就发 'timeout'（http.Server 收到后关掉连接）；0 取消。
 */
function socketShims(ch: Duplex, lingerMs: number): void {
  const s = ch as Duplex & {
    setTimeout?: (ms: number, cb?: () => void) => Duplex;
    setNoDelay?: () => Duplex;
    setKeepAlive?: () => Duplex;
    destroySoon?: () => void;
  };
  let timer: NodeJS.Timeout | null = null;
  let ms = 0;
  const arm = (): void => {
    if (timer !== null) clearTimeout(timer);
    timer = null;
    if (ms > 0 && !ch.destroyed) {
      timer = setTimeout(() => {
        timer = null;
        ch.emit("timeout");
      }, ms);
      timer.unref?.();
    }
  };
  s.setTimeout = (n: number, cb?: () => void) => {
    ms = Number.isFinite(n) && n > 0 ? n : 0;
    if (cb) {
      if (ms > 0) ch.once("timeout", cb);
      else ch.off("timeout", cb);
    }
    arm();
    return ch;
  };
  s.setNoDelay = () => ch;
  s.setKeepAlive = () => ch;
  // 写的都发完（'finish'）以后才开始等，免得慢链路上没发完的响应被截断
  let linger: NodeJS.Timeout | null = null;
  let lingering = false;
  const startLinger = (): void => {
    if (ch.destroyed) return;
    linger = setTimeout(() => ch.destroy(), lingerMs);
    linger.unref?.();
  };
  s.destroySoon = () => {
    if (ch.destroyed || lingering) return;
    lingering = true;
    if (!ch.writableEnded) ch.end();
    if (ch.writableFinished) startLinger();
    else ch.once("finish", startLinger);
  };
  // 两头有数据都算活动（照 net.Socket：读到、写出都会重置超时）
  ch.on("data", () => {
    if (ms > 0) arm();
  });
  const write = ch.write.bind(ch) as (...a: unknown[]) => boolean;
  (ch as { write: (...a: unknown[]) => boolean }).write = (...a: unknown[]) => {
    if (ms > 0) arm();
    return write(...a);
  };
  ch.once("close", () => {
    if (timer !== null) clearTimeout(timer);
    timer = null;
    if (linger !== null) clearTimeout(linger);
    linger = null;
  });
}
