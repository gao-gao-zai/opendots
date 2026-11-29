// SPDX-License-Identifier: GPL-3.0-or-later
// 请求和回复（m7-spec 3.6）：本机发 REQ、助手回 RES。
// - 编号：本机在每条连接上从 1 递增分配。助手的 RES 必须对上一个没回的编号，对不上按协议错误断开。
// - 助手收到的编号必须比上一个大（本机递增分配），不然按协议错误断开。
// - 取消：本机发 `cancel {id}`；被取消的请求照样回一条 RES（cancelled），本机那时已经不等了，收下丢掉。
// - 校验：有 OP_SCHEMAS 的 op，助手校验参数，本机校验结果（结果不合格按协议错误断开：助手不可信）。
import { ConnectionClosedError, ProtocolError, RemoteOpError } from "./errors.ts";
import type { Mux } from "./mux.ts";
import { type Evt, type Op, OP_SCHEMAS, type Req, type Res, RPC_ERROR } from "./schema.ts";

export interface RequestOptions {
  signal?: AbortSignal;
}

interface Pending {
  op: Op;
  resolve: (v: unknown) => void;
  reject: (e: unknown) => void;
  /** 本机已经不等了（取消了），回复来了收下丢掉。 */
  abandoned: boolean;
  cleanup: () => void;
}

/** 本机这一端。 */
export class RpcClient {
  private nextId = 1;
  private readonly pending = new Map<number, Pending>();

  private readonly mux: Mux;

  constructor(mux: Mux) {
    this.mux = mux;
    mux.on("res", (res) => this.onRes(res));
    mux.on("close", () => this.onClose());
  }

  /** 还没回的请求数（含已取消、等回复的）。 */
  get inflight(): number {
    return this.pending.size;
  }

  request(op: Op, params: unknown, opts: RequestOptions = {}): Promise<unknown> {
    if (this.mux.closed) return Promise.reject(new ConnectionClosedError());
    const signal = opts.signal;
    if (signal?.aborted) return Promise.reject(signal.reason ?? new Error("已取消"));
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const onAbort = (): void => {
        const p = this.pending.get(id);
        if (p === undefined || p.abandoned) return;
        p.abandoned = true;
        reject(signal?.reason ?? new Error("已取消"));
        if (!this.mux.closed) {
          // cancel 自己的回复也要收下
          this.request("cancel", { id }).catch(() => {});
        }
      };
      const cleanup = (): void => signal?.removeEventListener("abort", onAbort);
      this.pending.set(id, { op, resolve, reject, abandoned: false, cleanup });
      signal?.addEventListener("abort", onAbort, { once: true });
      try {
        this.mux.sendReq({ id, op, params });
      } catch (err) {
        this.pending.delete(id);
        cleanup();
        reject(err);
      }
    });
  }

  private onRes(res: Res): void {
    const p = this.pending.get(res.id);
    if (p === undefined) {
      this.mux.protocolError(new ProtocolError(`RES 的编号 ${res.id} 对不上没回的请求`));
      return;
    }
    this.pending.delete(res.id);
    p.cleanup();
    if (p.abandoned) return;
    if (!res.ok) {
      p.reject(new RemoteOpError(res.error.code, res.error.message));
      return;
    }
    const schema = OP_SCHEMAS[p.op]?.result;
    if (schema !== undefined) {
      const r = schema.safeParse(res.result);
      if (!r.success) {
        const err = new ProtocolError(`${p.op} 的结果校验不过：${r.error.issues[0]?.message ?? ""}`);
        p.reject(err);
        this.mux.protocolError(err);
        return;
      }
      p.resolve(r.data);
      return;
    }
    p.resolve(res.result);
  }

  private onClose(): void {
    const err = new ConnectionClosedError();
    for (const p of this.pending.values()) {
      p.cleanup();
      if (!p.abandoned) p.reject(err);
    }
    this.pending.clear();
  }
}

export interface HandlerContext {
  id: number;
  /** 本机发了 cancel、或者连接断了。 */
  signal: AbortSignal;
}

export type Handler = (params: unknown, ctx: HandlerContext) => Promise<unknown>;

/** 处理函数抛这个，RES 里就带这个错误码；别的错误一律是 `failed`。 */
export class OpError extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.name = "OpError";
    this.code = code;
  }
}

/** 助手这一端。 */
export class RpcServer {
  private lastId = 0;
  private readonly running = new Map<number, AbortController>();
  private readonly handlers: Partial<Record<Op, Handler>>;

  private readonly mux: Mux;

  constructor(mux: Mux, handlers: Partial<Record<Op, Handler>>) {
    this.mux = mux;
    this.handlers = handlers;
    mux.on("req", (req) => this.onReq(req));
    mux.on("close", () => {
      for (const ac of this.running.values()) ac.abort(new ConnectionClosedError());
      this.running.clear();
    });
  }

  /** 正在处理的请求数。 */
  get inflight(): number {
    return this.running.size;
  }

  /** 发事件（进程退出、clone 进度等）。连接断了就不发。 */
  emitEvent(evt: Evt): void {
    if (this.mux.closed) return;
    this.mux.sendEvt(evt);
  }

  private onReq(req: Req): void {
    if (req.id <= this.lastId) {
      this.mux.protocolError(new ProtocolError(`REQ 的编号 ${req.id} 不比上一个 ${this.lastId} 大`));
      return;
    }
    this.lastId = req.id;
    const schema = OP_SCHEMAS[req.op]?.params;
    let params: unknown = req.params;
    if (schema !== undefined) {
      const r = schema.safeParse(req.params);
      if (!r.success) {
        this.reply({ id: req.id, ok: false, error: { code: RPC_ERROR.badParams, message: r.error.issues[0]?.message ?? "参数不合格" } });
        return;
      }
      params = r.data;
    }
    if (req.op === "cancel") {
      const target = (params as { id: number }).id;
      const ac = this.running.get(target);
      if (ac !== undefined) ac.abort(new OpError(RPC_ERROR.cancelled, "本机取消了"));
      this.reply({ id: req.id, ok: true, result: { cancelled: ac !== undefined } });
      return;
    }
    const handler = this.handlers[req.op];
    if (handler === undefined) {
      this.reply({ id: req.id, ok: false, error: { code: RPC_ERROR.unsupportedOp, message: `助手不支持 ${req.op}` } });
      return;
    }
    const ac = new AbortController();
    this.running.set(req.id, ac);
    let p: Promise<unknown>;
    try {
      p = handler(params, { id: req.id, signal: ac.signal });
    } catch (err) {
      p = Promise.reject(err);
    }
    p.then(
      (result) => this.finish(req, ac, result, null),
      (err: unknown) => this.finish(req, ac, undefined, err),
    );
  }

  private finish(req: Req, ac: AbortController, result: unknown, err: unknown): void {
    this.running.delete(req.id);
    if (this.mux.closed) return;
    if (ac.signal.aborted) {
      this.reply({ id: req.id, ok: false, error: { code: RPC_ERROR.cancelled, message: "本机取消了" } });
      return;
    }
    if (err !== null) {
      const code = err instanceof OpError ? err.code : RPC_ERROR.failed;
      const message = err instanceof Error ? err.message : String(err);
      this.reply({ id: req.id, ok: false, error: { code, message: message.slice(0, 4096) } });
      return;
    }
    const schema = OP_SCHEMAS[req.op]?.result;
    if (schema !== undefined && !schema.safeParse(result).success) {
      this.reply({ id: req.id, ok: false, error: { code: RPC_ERROR.badResult, message: `${req.op} 的结果不合 schema` } });
      return;
    }
    this.reply({ id: req.id, ok: true, result: result ?? null });
  }

  private reply(res: Res): void {
    if (this.mux.closed) return;
    try {
      this.mux.sendRes(res);
    } catch (err) {
      if (err instanceof RangeError && res.ok) {
        this.mux.sendRes({ id: res.id, ok: false, error: { code: RPC_ERROR.resultTooLarge, message: err.message } });
        return;
      }
      throw err;
    }
  }
}
