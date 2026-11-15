// SPDX-License-Identifier: GPL-3.0-or-later
// Codex App Server 的 JSON-RPC 客户端（stdio，一行一个 JSON，m1-spec 4.4）。
// 从 spike 的 src/client.ts 改写：改成跑在进程管理器的 ManagedChild 上，不自己启动进程。
// 报文没有 `"jsonrpc": "2.0"` 字段（spike 3.2 第 7 条）。
import type { ManagedChild } from "@opendots/contracts";
import type { ClientMethod, ParamsOf, RequestId, ResultOf } from "./protocol.ts";

/** 连接只用到 ManagedChild 的这几样。 */
export type RpcTransport = Pick<ManagedChild, "write" | "onStdout" | "exited">;

export class RpcError extends Error {
  readonly code: number;
  readonly data: unknown;
  constructor(code: number, message: string, data: unknown) {
    super(message);
    this.name = "RpcError";
    this.code = code;
    this.data = data;
  }
}

/** 进程退出时，还没回来的调用都以它失败。 */
export class RpcClosedError extends Error {
  constructor(message = "codex app-server 已退出") {
    super(message);
    this.name = "RpcClosedError";
  }
}

export interface InboundRequest {
  id: RequestId;
  method: string;
  params: unknown;
}

export interface InboundNotification {
  method: string;
  params: unknown;
}

export interface RpcHandlers {
  onNotification?(n: InboundNotification): void;
  onRequest?(r: InboundRequest): void;
  /** 解析不了的行、对不上的响应等。 */
  onProtocolError?(message: string, detail: unknown): void;
}

interface Pending {
  method: string;
  onResult: ((result: unknown) => void) | undefined;
  resolve(v: unknown): void;
  reject(e: unknown): void;
}

export interface RequestOptions<R> {
  /**
   * 响应一到就同步调用，早于同一批数据里后面的通知。
   * 用来在后续通知处理前记下线程编号、轮次编号；抛出的错误让这次调用失败。
   */
  onResult?(result: R): void;
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function isRequestId(v: unknown): v is RequestId {
  return typeof v === "string" || typeof v === "number";
}

export class JsonRpcConnection {
  private readonly transport: RpcTransport;
  private readonly handlers: RpcHandlers;
  private readonly pending = new Map<RequestId, Pending>();
  private nextId = 1;
  private buffer = "";
  private closedFlag = false;
  /** 进程退出、所有挂起的调用都已失败后 resolve。 */
  readonly closed: Promise<{ code: number | null; signal: string | null }>;

  constructor(transport: RpcTransport, handlers: RpcHandlers = {}) {
    this.transport = transport;
    this.handlers = handlers;
    transport.onStdout((chunk) => this.onChunk(chunk));
    this.closed = transport.exited.then(
      (info) => {
        this.shutdown();
        return info;
      },
      () => {
        this.shutdown();
        return { code: null, signal: null };
      },
    );
  }

  get isClosed(): boolean {
    return this.closedFlag;
  }

  /** 发请求，等响应。错误响应以 RpcError 失败，进程退出以 RpcClosedError 失败。 */
  request<M extends ClientMethod>(method: M, params: ParamsOf<M>, opts: RequestOptions<ResultOf<M>> = {}): Promise<ResultOf<M>> {
    if (this.closedFlag) return Promise.reject(new RpcClosedError());
    const id = this.nextId++;
    return new Promise<ResultOf<M>>((resolve, reject) => {
      const onResult = opts.onResult as ((r: unknown) => void) | undefined;
      this.pending.set(id, { method, onResult, resolve: resolve as (v: unknown) => void, reject });
      const frame: Record<string, unknown> = { id, method };
      if (params !== undefined) frame.params = params;
      if (!this.send(frame)) {
        this.pending.delete(id);
        reject(new RpcClosedError("写入 codex app-server 失败"));
      }
    });
  }

  notify(method: string, params?: unknown): void {
    const frame: Record<string, unknown> = { method };
    if (params !== undefined) frame.params = params;
    this.send(frame);
  }

  /** 回复服务端发来的请求。 */
  respond(id: RequestId, result: unknown): void {
    this.send({ id, result });
  }

  respondError(id: RequestId, code: number, message: string, data?: unknown): void {
    const error: Record<string, unknown> = { code, message };
    if (data !== undefined) error.data = data;
    this.send({ id, error });
  }

  private send(frame: Record<string, unknown>): boolean {
    if (this.closedFlag) return false;
    try {
      this.transport.write(JSON.stringify(frame) + "\n");
      return true;
    } catch (e) {
      this.handlers.onProtocolError?.("写入失败", e);
      return false;
    }
  }

  private onChunk(chunk: string): void {
    if (this.closedFlag) return;
    this.buffer += chunk;
    let nl = this.buffer.indexOf("\n");
    while (nl >= 0) {
      const line = this.buffer.slice(0, nl);
      this.buffer = this.buffer.slice(nl + 1);
      this.onLine(line);
      if (this.closedFlag) return;
      nl = this.buffer.indexOf("\n");
    }
  }

  private onLine(raw: string): void {
    const line = raw.endsWith("\r") ? raw.slice(0, -1) : raw;
    if (line.trim() === "") return;
    let msg: unknown;
    try {
      msg = JSON.parse(line);
    } catch {
      this.handlers.onProtocolError?.("无法解析的行", line);
      return;
    }
    if (!isRecord(msg)) {
      this.handlers.onProtocolError?.("不是 JSON 对象", msg);
      return;
    }
    const method = msg.method;
    if (typeof method === "string") {
      if ("id" in msg && isRequestId(msg.id)) this.handlers.onRequest?.({ id: msg.id, method, params: msg.params });
      else this.handlers.onNotification?.({ method, params: msg.params });
      return;
    }
    if ("id" in msg && isRequestId(msg.id) && ("result" in msg || "error" in msg)) {
      const p = this.pending.get(msg.id);
      if (!p) {
        this.handlers.onProtocolError?.("对不上的响应", msg);
        return;
      }
      this.pending.delete(msg.id);
      if ("error" in msg && msg.error !== undefined && msg.error !== null) {
        const e = isRecord(msg.error) ? msg.error : {};
        const code = typeof e.code === "number" ? e.code : 0;
        const message = typeof e.message === "string" ? e.message : `${p.method} 失败`;
        p.reject(new RpcError(code, message, e.data));
      } else {
        try {
          p.onResult?.(msg.result);
          p.resolve(msg.result);
        } catch (e) {
          p.reject(e);
        }
      }
      return;
    }
    this.handlers.onProtocolError?.("不认识的报文", msg);
  }

  private shutdown(): void {
    if (this.closedFlag) return;
    // 进程退出前最后一行可能没有换行符。
    const rest = this.buffer;
    this.buffer = "";
    if (rest.trim() !== "") this.onLine(rest);
    this.closedFlag = true;
    const err = new RpcClosedError();
    for (const p of this.pending.values()) p.reject(err);
    this.pending.clear();
  }
}
