// SPDX-License-Identifier: GPL-3.0-or-later
// 智能体进程的标准输入输出和 ACP SDK 之间的一层（m4-spec 4.1）。
//
// SDK 收到通知和请求后并发地调处理函数（acp 验证 3.1：同时 4～6 个），响应和通知之间的先后也由微任务决定。
// OpenDots 要求同一个 Agent 的事件和原生顺序一致（第 15 节第 8 条），所以这里自己按行解析智能体的输出，
// 按到达顺序把关心的帧（session/update、权限请求、prompt 和 load 的响应）排进一个队列，一个循环逐个处理；
// SDK 只用来编号、发请求和回复。认不出的 session/update 变体也在这里看得到，不会被 SDK 默默丢掉。
import * as acp from "@agentclientprotocol/sdk";

/** 智能体进程（ManagedChild 去掉进程编号；探测用的子进程也包装成它）。 */
export interface AcpIo {
  write(data: string): void;
  closeStdin(): void;
  onStdout(listener: (chunk: string) => void): void;
  onStderr(listener: (chunk: string) => void): void;
  readonly exited: Promise<{ code: number | null; signal: string | null }>;
}

export interface RpcErrorBody {
  code: number;
  message: string;
  data?: unknown;
}

/** 按到达顺序交给会话处理的帧。 */
export type WireFrame =
  | { kind: "update"; params: unknown }
  | { kind: "permission"; key: string; params: unknown }
  | { kind: "response"; key: string; method: string; result: unknown; error: RpcErrorBody | null };

export interface WireHooks {
  onFrame(frame: WireFrame): void;
  /** 发出被跟踪的请求（prompt、load）时同步调用，用来记下请求编号。 */
  onOutgoingRequest?(method: string, key: string, params: unknown): void;
  onProtocolError(message: string, detail?: unknown): void;
}

/** JSON-RPC 编号的键（1 和 "1" 是两个编号）。 */
export function rpcKey(id: unknown): string {
  return JSON.stringify(id ?? null);
}

/** 响应要按到达顺序处理的请求。 */
export const TRACKED_METHODS: readonly string[] = [acp.methods.agent.session.prompt, acp.methods.agent.session.load];

const CANCELLED: acp.RequestPermissionResponse = { outcome: { outcome: "cancelled" } };

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

export class AcpWire {
  readonly stream: acp.Stream;
  private readonly io: AcpIo;
  private readonly hooks: WireHooks;
  private controller: ReadableStreamDefaultController<acp.AnyMessage> | null = null;
  private partial = "";
  private ended = false;
  /** 发出去、响应要排队处理的请求：编号 → 方法。 */
  private readonly tracked = new Map<string, string>();
  /**
   * 权限请求：编号 → 回复。读到请求就建好；会话回复（answered）和 SDK 的处理函数取走（consumed）两件事谁先谁后都行，
   * 两件都做完才删。这样回复来得比处理函数早也不会丢，智能体只收到一次回复。
   */
  private readonly answers = new Map<
    string,
    { promise: Promise<acp.RequestPermissionResponse>; resolve: (r: acp.RequestPermissionResponse) => void; answered: boolean; consumed: boolean }
  >();
  private readonly queue: WireFrame[] = [];
  private draining = false;

  constructor(io: AcpIo, hooks: WireHooks) {
    this.io = io;
    this.hooks = hooks;
    const readable = new ReadableStream<acp.AnyMessage>({
      start: (c) => {
        this.controller = c;
      },
    });
    const writable = new WritableStream<acp.AnyMessage>({
      write: (m) => this.send(m),
    });
    this.stream = { readable, writable };
    io.onStdout((chunk) => this.onStdout(chunk));
  }

  /** SDK 的权限请求处理函数用：等会话回复（已经回复了就直接拿到）。 */
  permissionAnswer(requestId: unknown): Promise<acp.RequestPermissionResponse> {
    const key = rpcKey(requestId);
    const a = this.answers.get(key);
    // 没读到过这个请求（进程已经退出、清掉了）：按取消回答。
    if (!a) return Promise.resolve(CANCELLED);
    a.consumed = true;
    if (a.answered) this.answers.delete(key);
    return a.promise;
  }

  /** 回复一个权限请求；已经回复过、进程已经退出时返回 false。 */
  answer(key: string, response: acp.RequestPermissionResponse): boolean {
    const a = this.answers.get(key);
    if (!a || a.answered) return false;
    a.answered = true;
    a.resolve(response);
    if (a.consumed) this.answers.delete(key);
    return true;
  }

  /** 进程退出：处理最后半行，关掉给 SDK 的流（挂着的请求随之失败），挂着的权限请求按取消回答。 */
  end(): void {
    if (this.ended) return;
    if (this.partial.trim() !== "") this.onLine(this.partial);
    this.partial = "";
    this.ended = true;
    for (const [key] of Array.from(this.answers)) this.answer(key, CANCELLED);
    this.answers.clear();
    try {
      this.controller?.close();
    } catch {
      // 已经关了
    }
  }

  get isEnded(): boolean {
    return this.ended;
  }

  private send(m: acp.AnyMessage): void {
    const r = m as { method?: unknown; id?: unknown; params?: unknown };
    if (typeof r.method === "string" && "id" in r && TRACKED_METHODS.includes(r.method)) {
      const key = rpcKey(r.id);
      this.tracked.set(key, r.method);
      this.hooks.onOutgoingRequest?.(r.method, key, r.params);
    }
    if (this.ended) return;
    try {
      this.io.write(`${JSON.stringify(m)}\n`);
    } catch (e) {
      this.hooks.onProtocolError("写入智能体的标准输入失败", String(e));
    }
  }

  private onStdout(chunk: string): void {
    if (this.ended) return;
    const parts = (this.partial + chunk).split("\n");
    this.partial = parts.pop() ?? "";
    for (const line of parts) this.onLine(line);
  }

  private onLine(raw: string): void {
    const line = raw.trim();
    if (line === "") return;
    let msg: unknown;
    try {
      msg = JSON.parse(line);
    } catch {
      this.hooks.onProtocolError("智能体输出了不是 JSON 的一行", line.slice(0, 200));
      return;
    }
    if (!isRecord(msg)) {
      this.hooks.onProtocolError("智能体输出了不是 JSON-RPC 消息的一行", line.slice(0, 200));
      return;
    }
    const hasId = "id" in msg;
    if (typeof msg.method === "string") {
      if (!hasId) {
        // 通知：session/update 只走自己的队列，不交给 SDK（SDK 会丢掉认不出的变体）。
        if (msg.method === acp.methods.client.session.update) {
          this.push({ kind: "update", params: msg.params });
          return;
        }
      } else if (msg.method === acp.methods.client.session.requestPermission) {
        const key = rpcKey(msg.id);
        let resolve!: (r: acp.RequestPermissionResponse) => void;
        const promise = new Promise<acp.RequestPermissionResponse>((r) => (resolve = r));
        this.answers.set(key, { promise, resolve, answered: false, consumed: false });
        this.push({ kind: "permission", key, params: msg.params });
      }
    } else if (hasId) {
      const key = rpcKey(msg.id);
      const method = this.tracked.get(key);
      if (method !== undefined) {
        this.tracked.delete(key);
        const err = isRecord(msg.error)
          ? { code: typeof msg.error.code === "number" ? msg.error.code : -32603, message: String(msg.error.message ?? ""), data: msg.error.data }
          : null;
        this.push({ kind: "response", key, method, result: msg.result, error: err });
      }
    }
    try {
      this.controller?.enqueue(msg as acp.AnyMessage);
    } catch {
      // 流已经关了
    }
  }

  /** 串行队列：一个循环按到达顺序处理（m4-spec 4.1）。处理函数里再到达的帧排在后面。 */
  private push(frame: WireFrame): void {
    this.queue.push(frame);
    if (this.draining) return;
    this.draining = true;
    try {
      for (let f = this.queue.shift(); f !== undefined; f = this.queue.shift()) {
        try {
          this.hooks.onFrame(f);
        } catch (e) {
          this.hooks.onProtocolError("处理智能体消息时出错", e instanceof Error ? e.message : String(e));
        }
      }
    } finally {
      this.draining = false;
    }
  }
}
