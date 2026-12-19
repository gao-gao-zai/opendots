// SPDX-License-Identifier: GPL-3.0-or-later
// 内置轻量助手（P0-A）：私有 NDJSON JSON-RPC 2.0 客户端。
// 只与受管 builtin-toolhost 通信：严格版本协商、逐行字节上限、单活跃调用、取消、断线/EOF 失败传递与 cleanup_failed 粘性保护。
import {
  MAX_REQUEST_BYTES,
  TOOLHOST_PROTOCOL_VERSION,
  type ToolHostConfig,
  type ToolName,
} from "@opendots/builtin-toolhost/protocol";
import type { ManagedExit } from "@opendots/contracts";

/** 客户端读取工具宿主单行响应的最大字节数（8 MiB，与请求限额对称）。 */
export const MAX_RESPONSE_BYTES = 8 * 1024 * 1024;

export interface ToolHostTransport {
  write(data: string): void;
  closeStdin(): void;
  onStdout(listener: (chunk: string) => void): void;
  onStderr(listener: (chunk: string) => void): void;
  readonly exited: Promise<ManagedExit>;
}

export type ToolHostClientState = "new" | "initializing" | "ready" | "closing" | "closed" | "cleanup_failed" | "broken";

export class ToolHostRpcError extends Error {
  readonly rpcCode: number;
  readonly code: string;
  constructor(rpcCode: number, code: string, message: string) {
    super(message);
    this.name = "ToolHostRpcError";
    this.rpcCode = rpcCode;
    this.code = code;
  }
}

export interface ToolHostClientOptions {
  maxResponseBytes?: number;
  onCleanupFailed?: (error: ToolHostRpcError) => void;
  onProtocolError?: (error: ToolHostRpcError) => void;
  onStderr?: (chunk: string) => void;
}

interface PendingRequest {
  method: string;
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
  timer?: ReturnType<typeof setTimeout>;
}

interface RpcResponseFrame {
  jsonrpc?: unknown;
  id?: unknown;
  result?: unknown;
  error?: { code?: unknown; message?: unknown; data?: { code?: unknown } };
}

function stripApprovedFromArgs(args: Record<string, unknown>): Record<string, unknown> {
  if (!Object.hasOwn(args, "approved")) return args;
  const copy: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(args)) {
    if (k !== "approved") copy[k] = v;
  }
  return copy;
}

export class ToolHostClient {
  readonly #transport: ToolHostTransport;
  readonly #maxResponseBytes: number;
  readonly #opts: ToolHostClientOptions;
  readonly #pending = new Map<number, PendingRequest>();
  #state: ToolHostClientState = "new";
  #nextId = 1;
  #activeToolRequestId: number | null = null;
  #stdoutBuf = "";
  #stdoutBytes = 0;
  #fatalError: ToolHostRpcError | null = null;
  #exited: ManagedExit | null = null;

  constructor(transport: ToolHostTransport, opts: ToolHostClientOptions = {}) {
    this.#transport = transport;
    this.#maxResponseBytes = opts.maxResponseBytes ?? MAX_RESPONSE_BYTES;
    this.#opts = opts;

    this.#transport.onStderr((chunk) => {
      this.#opts.onStderr?.(chunk);
    });
    this.#transport.onStdout((chunk) => {
      this.#onStdoutChunk(chunk);
    });
    void this.#transport.exited.then(
      (exit) => this.confirmTransportExit(exit),
      (err) => {
        const rpcErr = new ToolHostRpcError(-32000, "transport_error", `工具宿主进程退出等待异常：${err instanceof Error ? err.message : String(err)}`);
        this.#failAll(rpcErr, "broken");
      },
    );
  }

  get state(): ToolHostClientState {
    return this.#state;
  }

  get cleanupFailed(): boolean {
    return this.#state === "cleanup_failed";
  }

  get activeToolRequestId(): number | null {
    return this.#activeToolRequestId;
  }

  get exited(): Promise<ManagedExit> {
    return this.#transport.exited;
  }

  /** Trusted pre-publish notification; closes RPC before lifecycle cleanup waits for active calls. */
  confirmTransportExit(exit: ManagedExit): void {
    if (this.#exited !== null) return;
    this.#onTransportExit(exit);
  }

  /** 发送 initialize 并核对协议版本 1。未初始化完成前不允许发送 tool.call。 */
  async initialize(config: ToolHostConfig, opts: { timeoutMs?: number } = {}): Promise<{ protocolVersion: number }> {
    if (this.#state !== "new") {
      throw new ToolHostRpcError(-32600, "invalid_state", `工具宿主当前状态为 ${this.#state}，不能重复初始化`);
    }
    this.#state = "initializing";
    try {
      const result = await this.#request(
        "initialize",
        { protocolVersion: TOOLHOST_PROTOCOL_VERSION, config },
        opts.timeoutMs ?? 15_000,
      );
      if (
        !result ||
        typeof result !== "object" ||
        (result as { protocolVersion?: unknown }).protocolVersion !== TOOLHOST_PROTOCOL_VERSION
      ) {
        const err = new ToolHostRpcError(-32000, "protocol_version_mismatch", "工具宿主返回的协议版本不匹配");
        this.#tripProtocolError(err);
        throw err;
      }
      if (this.#state === "initializing") this.#state = "ready";
      return { protocolVersion: TOOLHOST_PROTOCOL_VERSION };
    } catch (err) {
      if (this.#state === "initializing") {
        this.#state = this.#fatalError ? this.#state : "broken";
      }
      throw err;
    }
  }

  /**
   * 发起单次工具调用。
   * arguments 中任何模型夹带的 approved 字段都会被剥离；只有平台显式传入 options.approved=true 才会写到外层 params.approved。
   */
  async callTool<T = unknown>(
    name: ToolName,
    args: Record<string, unknown>,
    opts: { approved?: boolean; timeoutMs?: number; signal?: AbortSignal } = {},
  ): Promise<T> {
    return this.#invokeTool<T>("tool.call", name, args, opts);
  }

  /** Non-mutating policy preflight; never carries or grants approval. */
  async checkTool(name: ToolName, args: Record<string, unknown>, opts: { timeoutMs?: number; signal?: AbortSignal } = {}): Promise<void> {
    const result = await this.#invokeTool<{ allowed?: boolean }>("tool.check", name, args, opts);
    if (!result || result.allowed !== true) throw new ToolHostRpcError(-32000, "invalid_preflight", "文件工具预检未明确通过");
  }

  async #invokeTool<T>(
    method: "tool.call" | "tool.check",
    name: ToolName,
    args: Record<string, unknown>,
    opts: { approved?: boolean; timeoutMs?: number; signal?: AbortSignal },
  ): Promise<T> {
    if (this.#state === "cleanup_failed") {
      throw this.#fatalError ?? new ToolHostRpcError(-32000, "cleanup_failed", "工具宿主清理失败，已拒绝后续调用");
    }
    if (this.#state !== "ready") {
      throw new ToolHostRpcError(-32000, "not_ready", `工具宿主尚未就绪（当前状态：${this.#state}）`);
    }
    if (this.#activeToolRequestId !== null) {
      throw new ToolHostRpcError(-32000, "busy", "同一时间只允许一个活跃工具调用");
    }
    if (opts.signal?.aborted) {
      throw new ToolHostRpcError(-32000, "cancelled", "工具调用在发送前已被取消");
    }

    const sanitizedArgs = stripApprovedFromArgs(args);
    const params: Record<string, unknown> = {
      name,
      arguments: sanitizedArgs,
      ...(method === "tool.call" && opts.approved === true ? { approved: true } : {}),
    };

    const reqId = this.#nextId;
    this.#activeToolRequestId = reqId;

    const onAbort = () => {
      void this.cancel(reqId).catch(() => {});
    };
    opts.signal?.addEventListener("abort", onAbort, { once: true });

    try {
      return (await this.#request(method, params, opts.timeoutMs)) as T;
    } finally {
      opts.signal?.removeEventListener("abort", onAbort);
      if (this.#activeToolRequestId === reqId) this.#activeToolRequestId = null;
    }
  }

  /** 请求取消正在执行的工具调用。 */
  async cancel(requestId: number, opts: { timeoutMs?: number } = {}): Promise<{ cancelled: boolean }> {
    if (this.#state === "closed" || this.#state === "broken") {
      return { cancelled: false };
    }
    const res = await this.#request("tool.cancel", { requestId }, opts.timeoutMs ?? 5_000);
    const cancelled = Boolean(res && typeof res === "object" && (res as { cancelled?: unknown }).cancelled === true);
    return { cancelled };
  }

  /** 请求优雅关闭并关闭 stdin；若宿主返回 cleanup_failed 或超时则抛出错误（不能误报已清理）。 */
  async shutdown(opts: { timeoutMs?: number } = {}): Promise<void> {
    if (this.#state === "cleanup_failed") {
      this.#safeCloseStdin();
      throw this.#fatalError ?? new ToolHostRpcError(-32000, "cleanup_failed", "工具宿主清理失败");
    }
    if (this.#state === "closed") return;
    if (this.#state === "broken") {
      this.#safeCloseStdin();
      throw this.#fatalError ?? new ToolHostRpcError(-32000, "disconnected", "工具宿主连接已断开");
    }
    this.#state = "closing";
    try {
      await this.#request("shutdown", {}, opts.timeoutMs ?? 10_000);
      this.#safeCloseStdin();
      if (this.#state === "closing") this.#state = "closed";
    } catch (err) {
      this.#safeCloseStdin();
      throw err;
    }
  }

  #safeCloseStdin(): void {
    try {
      this.#transport.closeStdin();
    } catch {
      // 忽略已关闭的管道
    }
  }

  #request(method: string, params: Record<string, unknown>, timeoutMs?: number): Promise<unknown> {
    if (this.#exited !== null) {
      return Promise.reject(
        new ToolHostRpcError(-32000, "disconnected", `工具宿主已退出（code=${this.#exited.code}, signal=${this.#exited.signal}）`),
      );
    }
    const id = this.#nextId++;
    const line = `${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`;
    if (Buffer.byteLength(line, "utf8") > MAX_REQUEST_BYTES) {
      return Promise.reject(new ToolHostRpcError(-32600, "request_too_large", "请求体超过 8 MiB 上限"));
    }

    return new Promise((resolve, reject) => {
      const entry: PendingRequest = { method, resolve, reject };
      if (timeoutMs !== undefined && timeoutMs > 0) {
        entry.timer = setTimeout(() => {
          if (!this.#pending.delete(id)) return;
          const err = new ToolHostRpcError(-32000, "timeout", `工具宿主请求 ${method} 超时（${timeoutMs}ms）`);
          if (method === "initialize" || method === "shutdown") {
            this.#tripProtocolError(err);
          }
          reject(err);
        }, timeoutMs);
      }
      this.#pending.set(id, entry);
      try {
        this.#transport.write(line);
      } catch (writeErr) {
        if (entry.timer) clearTimeout(entry.timer);
        this.#pending.delete(id);
        const err = new ToolHostRpcError(
          -32000,
          "write_failed",
          `向工具宿主写入 ${method} 失败：${writeErr instanceof Error ? writeErr.message : String(writeErr)}`,
        );
        this.#tripProtocolError(err);
        reject(err);
      }
    });
  }

  #onStdoutChunk(chunk: string): void {
    if (this.#state === "broken" || this.#state === "closed") return;
    const chunkBytes = Buffer.byteLength(chunk, "utf8");
    if (this.#stdoutBytes + chunkBytes > this.#maxResponseBytes) {
      // 检查是否是因为多行合在一起超过上限，还是单行超过上限
      const combined = this.#stdoutBuf + chunk;
      const nl = combined.indexOf("\n");
      if (nl === -1 || Buffer.byteLength(combined.slice(0, nl), "utf8") > this.#maxResponseBytes) {
        this.#stdoutBuf = "";
        this.#stdoutBytes = 0;
        this.#tripProtocolError(new ToolHostRpcError(-32000, "response_too_large", "工具宿主单行响应超过字节上限"));
        return;
      }
    }

    this.#stdoutBuf += chunk;
    this.#stdoutBytes += chunkBytes;

    while (true) {
      const nl = this.#stdoutBuf.indexOf("\n");
      if (nl === -1) break;
      const rawLine = this.#stdoutBuf.slice(0, nl).replace(/\r$/, "");
      this.#stdoutBuf = this.#stdoutBuf.slice(nl + 1);
      this.#stdoutBytes = Buffer.byteLength(this.#stdoutBuf, "utf8");

      if (Buffer.byteLength(rawLine, "utf8") > this.#maxResponseBytes) {
        this.#tripProtocolError(new ToolHostRpcError(-32000, "response_too_large", "工具宿主单行响应超过字节上限"));
        return;
      }
      if (!rawLine.trim()) continue;
      this.#handleLine(rawLine);
      if ((this.#state as ToolHostClientState) === "broken") return;
    }
  }

  #handleLine(line: string): void {
    let parsed: RpcResponseFrame;
    try {
      parsed = JSON.parse(line) as RpcResponseFrame;
    } catch {
      this.#tripProtocolError(new ToolHostRpcError(-32700, "protocol_error", "工具宿主返回了非法 JSON 行"));
      return;
    }
    if (!parsed || typeof parsed !== "object" || parsed.jsonrpc !== "2.0") {
      this.#tripProtocolError(new ToolHostRpcError(-32600, "protocol_error", "工具宿主返回了非 JSON-RPC 2.0 消息"));
      return;
    }

    const id = parsed.id;
    if (id === null) {
      const code = typeof parsed.error?.data?.code === "string" ? parsed.error.data.code : "protocol_error";
      const rpcCode = typeof parsed.error?.code === "number" ? parsed.error.code : -32600;
      const msg = typeof parsed.error?.message === "string" ? parsed.error.message : "工具宿主返回协议错误";
      this.#tripProtocolError(new ToolHostRpcError(rpcCode, code, msg));
      return;
    }
    if (typeof id !== "number" || !Number.isSafeInteger(id)) {
      this.#tripProtocolError(new ToolHostRpcError(-32600, "protocol_error", "工具宿主返回了无效响应 id"));
      return;
    }

    const pending = this.#pending.get(id);
    if (!pending) return;
    this.#pending.delete(id);
    if (pending.timer) clearTimeout(pending.timer);

    if (parsed.error && typeof parsed.error === "object") {
      const rpcCode = typeof parsed.error.code === "number" ? parsed.error.code : -32000;
      const code = typeof parsed.error.data?.code === "string" ? parsed.error.data.code : "tool_failed";
      const message = typeof parsed.error.message === "string" ? parsed.error.message : "工具宿主调用失败";
      const err = new ToolHostRpcError(rpcCode, code, message);
      if (code === "cleanup_failed") {
        this.#fatalError = err;
        this.#state = "cleanup_failed";
        this.#opts.onCleanupFailed?.(err);
      }
      pending.reject(err);
      return;
    }

    pending.resolve(parsed.result);
  }

  #tripProtocolError(err: ToolHostRpcError): void {
    if (this.#state === "cleanup_failed") return;
    this.#fatalError = err;
    this.#failAll(err, "broken");
    this.#opts.onProtocolError?.(err);
  }

  #onTransportExit(exit: ManagedExit): void {
    this.#exited = exit;
    const err =
      this.#fatalError ??
      new ToolHostRpcError(
        -32000,
        "disconnected",
        `工具宿主进程已退出（code=${exit.code}, signal=${exit.signal}）`,
      );
    if (this.#state === "cleanup_failed") {
      this.#rejectPending(err);
      return;
    }
    if (this.#state === "closed" || (this.#state === "closing" && exit.code === 0 && exit.signal === null)) {
      this.#state = "closed";
      this.#rejectPending(err);
      return;
    }
    this.#failAll(err, "broken");
  }

  #rejectPending(err: Error): void {
    for (const [id, pending] of this.#pending) {
      this.#pending.delete(id);
      if (pending.timer) clearTimeout(pending.timer);
      pending.reject(err);
    }
  }

  #failAll(err: ToolHostRpcError, nextState: "broken" | "cleanup_failed"): void {
    this.#fatalError = err;
    this.#state = nextState;
    this.#rejectPending(err);
  }
}
