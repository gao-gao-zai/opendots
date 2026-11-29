// SPDX-License-Identifier: GPL-3.0-or-later
// 本机这头的转发（m7-spec 5.2）：服务器上的 Agent 经助手的转发端口连回来，每条连接是助手开的一个偶数通道（OPEN{kind:"ingress"}）。
//
// - 每台机器一个**不监听**的 http.Server：通道来了 `server.emit("connection", 通道)`，交给它解析 HTTP。
//   不 listen、不碰主 HTTP 端口、不挂 /p/ 和 /dot-mcp；不装 upgrade、connect 的监听（CONNECT 由 Node 直接断开，
//   带 Upgrade 的不当升级处理，照普通请求交给下面拒掉）。
// - 只放行请求目标正好是 /mcp 或 /mcp?... 的，交给 report.handleIngress(req, res, {machineId, remotePort})；别的一律 404。
//   Host、Origin、令牌由 handleIngress 核对（5.3）。
// - 通道不是 net.Socket：补上 http.Server 用到的 setTimeout（keep-alive 的空闲超时靠它，免得空闲的连接一直占着通道）、
//   setNoDelay、setKeepAlive。
// - 服务器是不可信的一方（14.4）：请求头大小照 Node 的默认上限，解析出错由 Node 回 400 后断开。
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { Duplex } from "node:stream";
import { type IngressContext, isIngressTarget } from "../mcp/report-server.ts";

export type IngressHandler = (req: IncomingMessage, res: ServerResponse, ctx: IngressContext) => Promise<void>;

export interface IngressLogger {
  warn(msg: string, data?: Record<string, unknown>): void;
}

/** 一条转发连接空闲多久（两次请求之间）就关掉：照 Node 默认的 keep-alive 超时。 */
export const INGRESS_KEEP_ALIVE_MS = 5_000;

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

  constructor(machineId: string, handler: IngressHandler, log: IngressLogger, opts: { keepAliveMs?: number } = {}) {
    this.machineId = machineId;
    this.handler = handler;
    this.log = log;
    // shouldUpgradeCallback 恒为 false：带 Upgrade 的请求不升级，当普通请求处理（handleIngress 再拒一次）
    const options = { keepAliveTimeout: opts.keepAliveMs ?? INGRESS_KEEP_ALIVE_MS, shouldUpgradeCallback: () => false };
    this.server = createServer(options as Parameters<typeof createServer>[0], (req, res) => this.onRequest(req, res));
    this.server.on("clientError", (err: Error & { code?: string }, socket: Duplex) => {
      if (socket.writable && !socket.destroyed) socket.end("HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n");
      else socket.destroy();
      this.log.warn("服务器转发过来的请求解析不了", { machineId: this.machineId, code: err.code ?? null });
    });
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
    socketShims(ch);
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
function socketShims(ch: Duplex): void {
  const s = ch as Duplex & {
    setTimeout?: (ms: number, cb?: () => void) => Duplex;
    setNoDelay?: () => Duplex;
    setKeepAlive?: () => Duplex;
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
  });
}
