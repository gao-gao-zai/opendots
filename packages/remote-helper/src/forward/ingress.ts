// SPDX-License-Identifier: GPL-3.0-or-later
// 助手的转发端口（m7-spec 5.1）：服务器上的 Agent 经它连回本机的汇报 MCP。
//
// - 只在服务器的 127.0.0.1 上开一个随机端口，避开 fetch 的禁用端口（isFetchBadPort，和本机模型接口代理同一张表）。
//   端口在助手的 HELLO 里报给本机。
// - 每来一条 TCP 连接，开一个偶数通道（Mux.openIngress 先发 OPEN{kind:"ingress"}），之后两边照通道转字节，
//   流量控制、背压都走通道的额度（3.6）。这里不解析 HTTP：放行哪个路径、核对 Host 和令牌全在本机（5.2、5.3）。
// - 转发通道 ≤ 32 个（Mux 的上限），超了直接关新连接；握手完成前、连接断了以后来的连接也直接关。
// - 断线收尾先关监听（4.3 第 1 步），再关掉还开着的连接，然后才交给进程管理杀进程。
import { createServer, type Server, type Socket } from "node:net";
import { isFetchBadPort } from "@opendots/server/proxy/ports";
import type { Channel, Mux } from "../protocol/mux.ts";

/** 转发端口只听这个地址（5.1）。 */
export const INGRESS_HOST = "127.0.0.1";

/** 选到禁用端口时最多换几次。 */
const MAX_LISTEN_TRIES = 16;

export interface IngressForwarderOptions {
  log: (line: string) => void;
  /** 端口能不能用（测试换掉）。默认：1024～65535、不在 fetch 的禁用表里（和本机的事实校验表一致，3.5）。 */
  portOk?: (port: number) => boolean;
}

export function ingressPortOk(port: number): boolean {
  return Number.isInteger(port) && port >= 1024 && port <= 65535 && !isFetchBadPort(port);
}

export class IngressForwarder {
  private readonly log: (line: string) => void;
  private readonly portOk: (port: number) => boolean;
  private server: Server | null = null;
  private portValue: number | null = null;
  private mux: Mux | null = null;
  private closed = false;
  private readonly sockets = new Set<Socket>();

  constructor(opts: IngressForwarderOptions) {
    this.log = opts.log;
    this.portOk = opts.portOk ?? ingressPortOk;
  }

  /** 监听的端口；没开为 null。 */
  get port(): number | null {
    return this.portValue;
  }

  /** 还在监听。 */
  get listening(): boolean {
    return this.server !== null;
  }

  /** 开着的转发连接数（测试看）。 */
  get connectionCount(): number {
    return this.sockets.size;
  }

  /** 开监听，返回端口。选到禁用端口就换一个，换了 16 次还不行就抛错（握手失败）。 */
  async start(): Promise<number> {
    if (this.closed) throw new Error("转发端口已经关了");
    if (this.server !== null && this.portValue !== null) return this.portValue;
    for (let i = 0; i < MAX_LISTEN_TRIES; i++) {
      const server = createServer({ allowHalfOpen: true, pauseOnConnect: true }, (s) => this.onConnection(s));
      await new Promise<void>((resolve, reject) => {
        server.once("error", reject);
        server.listen({ host: INGRESS_HOST, port: 0, exclusive: true }, () => {
          server.off("error", reject);
          resolve();
        });
      });
      const addr = server.address();
      const port = addr !== null && typeof addr === "object" ? addr.port : -1;
      if (this.closed) {
        server.close();
        throw new Error("转发端口已经关了");
      }
      if (this.portOk(port)) {
        server.on("error", (e) => this.log(`转发端口出错：${e.message}`));
        this.server = server;
        this.portValue = port;
        return port;
      }
      this.log(`转发端口选到了不能用的 ${port}，换一个`);
      await new Promise<void>((r) => server.close(() => r()));
    }
    throw new Error(`转发端口换了 ${MAX_LISTEN_TRIES} 次都选到不能用的端口`);
  }

  /** 握手过了：之后来的连接走这条 Mux。 */
  attach(mux: Mux): void {
    this.mux = mux;
  }

  /** 关监听、关掉还开着的转发连接（4.3 第 1 步）。可以重复调。 */
  async close(): Promise<void> {
    this.closed = true;
    const server = this.server;
    this.server = null;
    this.mux = null;
    const closing = server === null ? Promise.resolve() : new Promise<void>((r) => server.close(() => r()));
    for (const s of this.sockets) s.destroy();
    this.sockets.clear();
    await closing;
  }

  private onConnection(socket: Socket): void {
    socket.on("error", () => {});
    const mux = this.mux;
    if (this.closed || mux === null || mux.closed) {
      socket.destroy();
      return;
    }
    let ch: Channel;
    try {
      ch = mux.openIngress();
    } catch (e) {
      // 握手还没完成、转发通道到上限了（5.1：超了直接关新连接）
      this.log(`不收新的转发连接：${e instanceof Error ? e.message : String(e)}`);
      socket.destroy();
      return;
    }
    this.sockets.add(socket);
    bridge(socket, ch, () => this.sockets.delete(socket));
  }
}

/**
 * 把一条 TCP 连接和一个通道接起来：两个方向各自 pipe（背压照常），半关闭照传（END ↔ FIN）。
 * 任一头出错或被重置，两头一起关：通道发 RST，TCP 直接断。
 */
function bridge(socket: Socket, ch: Channel, onDone: () => void): void {
  let done = false;
  const finish = (): void => {
    if (done) return;
    done = true;
    onDone();
  };
  socket.pipe(ch);
  ch.pipe(socket);
  socket.on("error", () => ch.reset("服务器上的转发连接出错"));
  socket.on("close", () => {
    // 收到了对方的 FIN：pipe 会给通道发 END，通道两头都结束后自己关；没收到 FIN 就关了，是对方直接断了
    if (!socket.readableEnded) ch.reset("服务器上的转发连接断了");
    finish();
  });
  ch.on("close", () => {
    // 两头都正常结束时 pipe 已经给 TCP 发了 FIN，让它写完自己关；别的（RST、连接断了）直接断
    if (!(ch.readableEnded && ch.writableFinished)) socket.destroy();
    finish();
  });
  socket.resume();
}
