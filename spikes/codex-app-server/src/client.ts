// SPDX-License-Identifier: GPL-3.0-or-later
// Minimal typed JSON-RPC client for `codex app-server` (stdio, one JSON object per line).
// All protocol types come from the generated bindings in ../gen/stable (codex 0.169.0).
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { createInterface } from "node:readline";
import { appendFileSync, mkdirSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

import type {
  ClientRequest,
  ServerNotification,
  ServerRequest,
  InitializeResponse,
  RequestId,
} from "../gen/stable/index.ts";
import type {
  ModelListResponse,
  ThreadStartResponse,
  ThreadResumeResponse,
  ThreadReadResponse,
  TurnStartResponse,
  TurnSteerResponse,
  TurnInterruptResponse,
  ThreadCompactStartResponse,
} from "../gen/stable/v2/index.ts";

type Method = ClientRequest["method"];
export type ParamsOf<M extends Method> = Extract<ClientRequest, { method: M }>["params"];

// The generator emits request params but no method -> response map; this part is hand-written.
interface ResponseMap {
  initialize: InitializeResponse;
  "model/list": ModelListResponse;
  "thread/start": ThreadStartResponse;
  "thread/resume": ThreadResumeResponse;
  "thread/read": ThreadReadResponse;
  "turn/start": TurnStartResponse;
  "turn/steer": TurnSteerResponse;
  "turn/interrupt": TurnInterruptResponse;
  "thread/compact/start": ThreadCompactStartResponse;
}
export type ResultOf<M extends Method> = M extends keyof ResponseMap ? ResponseMap[M] : unknown;

export type NotificationMethod = ServerNotification["method"];
export type NotificationOf<M extends NotificationMethod> = Extract<ServerNotification, { method: M }>;

export class RpcError extends Error {
  readonly code: number;
  readonly data: unknown;
  constructor(code: number, message: string, data: unknown) {
    super(message);
    this.code = code;
    this.data = data;
  }
}

interface Pending {
  resolve: (v: unknown) => void;
  reject: (e: unknown) => void;
}

type Listener = (n: ServerNotification) => void;

export class AppServer {
  private proc: ChildProcessWithoutNullStreams;
  private nextId = 1;
  private pending = new Map<RequestId, Pending>();
  private listeners = new Set<Listener>();
  readonly t0 = Date.now();

  readonly logFile: string;

  constructor(logFile: string, args: string[] = []) {
    this.logFile = logFile;
    mkdirSync(dirname(logFile), { recursive: true });
    writeFileSync(logFile, "");
    this.proc = spawn("codex", ["app-server", ...args], { stdio: ["pipe", "pipe", "pipe"] });
    createInterface({ input: this.proc.stdout }).on("line", (l) => this.onLine(l));
    createInterface({ input: this.proc.stderr }).on("line", (l) => this.log("stderr", { line: l }));
  }

  elapsed(): number {
    return Date.now() - this.t0;
  }

  log(dir: string, msg: unknown): void {
    appendFileSync(this.logFile, JSON.stringify({ t: this.elapsed(), wall: new Date().toISOString(), dir, msg }) + "\n");
  }

  private onLine(line: string): void {
    let msg: unknown;
    try {
      msg = JSON.parse(line);
    } catch {
      this.log("bad", { line });
      return;
    }
    this.log("in", msg);
    if (typeof msg !== "object" || msg === null) return;
    const m = msg as Record<string, unknown>;
    if ("id" in m && ("result" in m || "error" in m) && !("method" in m)) {
      const p = this.pending.get(m.id as RequestId);
      if (!p) return;
      this.pending.delete(m.id as RequestId);
      if ("error" in m) {
        const e = m.error as { code: number; message: string; data?: unknown };
        p.reject(new RpcError(e.code, e.message, e.data));
      } else p.resolve(m.result);
    } else if ("id" in m && "method" in m) {
      this.onServerRequest(msg as ServerRequest);
    } else if ("method" in m) {
      for (const l of this.listeners) l(msg as ServerNotification);
    }
  }

  // The spike runs with approvalPolicy "never", so no approval request is expected.
  // If one arrives anyway, decline it and record that it happened.
  private onServerRequest(req: ServerRequest): void {
    this.send({ id: req.id, error: { code: -32601, message: `spike client does not handle ${req.method}` } });
  }

  private send(obj: unknown): void {
    this.log("out", obj);
    this.proc.stdin.write(JSON.stringify(obj) + "\n");
  }

  request<M extends Method>(method: M, params: ParamsOf<M>): Promise<ResultOf<M>> {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve: resolve as (v: unknown) => void, reject });
      this.send({ id, method, params });
    });
  }

  notify(method: "initialized"): void {
    this.send({ method });
  }

  on(l: Listener): () => void {
    this.listeners.add(l);
    return () => this.listeners.delete(l);
  }

  waitFor<M extends NotificationMethod>(
    method: M,
    pred: (n: NotificationOf<M>) => boolean = () => true,
    timeoutMs = 180_000,
  ): Promise<NotificationOf<M>> {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        off();
        reject(new Error(`timeout waiting for ${method}`));
      }, timeoutMs);
      const off = this.on((n) => {
        if (n.method === method && pred(n as NotificationOf<M>)) {
          clearTimeout(timer);
          off();
          resolve(n as NotificationOf<M>);
        }
      });
    });
  }

  async init(experimentalApi = false): Promise<InitializeResponse> {
    const r = await this.request("initialize", {
      clientInfo: { name: "opendots-spike", title: "OpenDots spike", version: "0.0.0" },
      capabilities: { experimentalApi, requestAttestation: false },
    });
    this.notify("initialized");
    return r;
  }

  close(): void {
    this.proc.stdin.end();
    this.proc.kill("SIGTERM");
  }
}

export function text(t: string) {
  return [{ type: "text" as const, text: t, text_elements: [] }];
}

export const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
