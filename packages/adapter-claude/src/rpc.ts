// SPDX-License-Identifier: GPL-3.0-or-later
// 和 claude-runner 说话的 JSON-RPC 2.0 客户端（m4-spec 5.4）：一行一条，跑在进程管理器的 ManagedChild 上
// （检测时跑在直接起的子进程上）。每一行、每个结果、每条通知都用 zod 校验，不合格的记日志丢掉。
import type { ManagedChild } from "@opendots/contracts";
import type { RunnerMethod, RunnerMethodMap, RunnerNotification } from "@opendots/claude-runner/protocol";
import type { z } from "zod";
import { NOTIFICATION_SCHEMAS, RESULT_SCHEMAS, RunnerFrame } from "./schemas.ts";

export type RunnerTransport = Pick<ManagedChild, "write" | "onStdout" | "exited">;

/** runner 回的错误。`code` 见 claude-runner 的 RUNNER_ERRORS。 */
export class RunnerRpcError extends Error {
  readonly code: number;
  readonly data: unknown;
  constructor(code: number, message: string, data?: unknown) {
    super(message);
    this.name = "RunnerRpcError";
    this.code = code;
    this.data = data;
  }
}

/** runner 已退出，还没回来的调用都以它失败。 */
export class RunnerClosedError extends Error {
  constructor(message = "claude-runner 已退出") {
    super(message);
    this.name = "RunnerClosedError";
  }
}

/** runner 回的结果形状不对。 */
export class RunnerProtocolError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "RunnerProtocolError";
  }
}

export type RunnerNotificationHandler = <N extends RunnerNotification>(method: N, params: z.infer<(typeof NOTIFICATION_SCHEMAS)[N]>) => void;

export interface RunnerRpcHandlers {
  onNotification?: RunnerNotificationHandler;
  /**
   * 换掉 `event` 通知的 schema：Dot 模式的会话（m5-spec 4.2）发的是 RunnerDotEvent，用 DotEventSchema 校验。
   * 这时 onNotification 收到的 event 参数是这个 schema 的结果。不给就是 Agent 模式的 AgentEvent。
   */
  eventSchema?: z.ZodType;
  /** 解析不了、校验不过、对不上的行。 */
  onProtocolError?(message: string, detail: unknown): void;
}

interface Pending {
  method: RunnerMethod;
  resolve(v: unknown): void;
  reject(e: unknown): void;
}

function issues(e: z.ZodError): string {
  return e.issues
    .slice(0, 3)
    .map((i) => `${i.path.join(".") || "(根)"}: ${i.message}`)
    .join("; ");
}

export class RunnerRpc {
  private readonly transport: RunnerTransport;
  private readonly handlers: RunnerRpcHandlers;
  private readonly pending = new Map<number, Pending>();
  private nextId = 1;
  private buffer = "";
  private closedFlag = false;
  readonly closed: Promise<{ code: number | null; signal: string | null }>;

  constructor(transport: RunnerTransport, handlers: RunnerRpcHandlers = {}) {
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

  request<M extends RunnerMethod>(method: M, params: RunnerMethodMap[M]["params"]): Promise<RunnerMethodMap[M]["result"]> {
    if (this.closedFlag) return Promise.reject(new RunnerClosedError());
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { method, resolve: resolve as (v: unknown) => void, reject });
      try {
        this.transport.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
      } catch (e) {
        this.pending.delete(id);
        reject(new RunnerClosedError(`写入 claude-runner 失败：${e instanceof Error ? e.message : String(e)}`));
      }
    });
  }

  private onChunk(chunk: string): void {
    if (this.closedFlag) return;
    this.buffer += chunk;
    let nl = this.buffer.indexOf("\n");
    while (nl >= 0) {
      const line = this.buffer.slice(0, nl);
      this.buffer = this.buffer.slice(nl + 1);
      this.onLine(line);
      nl = this.buffer.indexOf("\n");
    }
  }

  private onLine(raw: string): void {
    const line = raw.endsWith("\r") ? raw.slice(0, -1) : raw;
    if (line.trim() === "") return;
    let json: unknown;
    try {
      json = JSON.parse(line);
    } catch {
      this.handlers.onProtocolError?.("无法解析的行", line.slice(0, 500));
      return;
    }
    const f = RunnerFrame.safeParse(json);
    if (!f.success) {
      this.handlers.onProtocolError?.(`不认识的报文：${issues(f.error)}`, json);
      return;
    }
    const frame = f.data;
    if ("method" in frame) return this.onNotification(frame.method, frame.params);
    if (frame.id === null || typeof frame.id !== "number") {
      // 解析不了的请求，runner 回的是 id 为 null 的错误。
      this.handlers.onProtocolError?.("对不上的响应", frame);
      return;
    }
    const p = this.pending.get(frame.id);
    if (!p) {
      this.handlers.onProtocolError?.("对不上的响应", frame);
      return;
    }
    this.pending.delete(frame.id);
    if ("error" in frame) {
      p.reject(new RunnerRpcError(frame.error.code, frame.error.message, frame.error.data));
      return;
    }
    const r = RESULT_SCHEMAS[p.method].safeParse(frame.result);
    if (!r.success) {
      p.reject(new RunnerProtocolError(`claude-runner 的 ${p.method} 结果不对：${issues(r.error)}`));
      return;
    }
    p.resolve(r.data);
  }

  private onNotification(method: string, params: unknown): void {
    if (!(method in NOTIFICATION_SCHEMAS)) {
      this.handlers.onProtocolError?.(`不认识的通知 ${method}`, params);
      return;
    }
    const name = method as RunnerNotification;
    const schema: z.ZodType = name === "event" && this.handlers.eventSchema ? this.handlers.eventSchema : NOTIFICATION_SCHEMAS[name];
    const r = schema.safeParse(params);
    if (!r.success) {
      this.handlers.onProtocolError?.(`通知 ${method} 的参数不对：${issues(r.error)}`, params);
      return;
    }
    this.handlers.onNotification?.(name, r.data as never);
  }

  private shutdown(): void {
    if (this.closedFlag) return;
    const rest = this.buffer;
    this.buffer = "";
    if (rest.trim() !== "") this.onLine(rest);
    this.closedFlag = true;
    const err = new RunnerClosedError();
    for (const p of this.pending.values()) p.reject(err);
    this.pending.clear();
  }
}
