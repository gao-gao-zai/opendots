// SPDX-License-Identifier: GPL-3.0-or-later
// 测试用：pi-ai 的假模型、可控的闸门、手动触发的定时器，以及搭好一个 Dot 的测试环境。
import type { StreamFn } from "@earendil-works/pi-agent-core";
import {
  createModels,
  fauxProvider,
  type AssistantMessage,
  type FauxModelDefinition,
  type FauxProviderHandle,
  type FauxResponseFactory,
} from "@earendil-works/pi-ai";
import type { ModelRef } from "@opendots/contracts";
import type { DotLogger, DotRuntimeDeps, Timers } from "../deps.ts";
import { DotRuntimeManager } from "../manager.ts";
import { FakeHost } from "./fake-host.ts";

/** 一个手动打开的闸门：假模型的响应等它打开再返回，中途被 abort 时立刻返回。 */
export class Gate {
  readonly opened: Promise<void>;
  /** 有请求停在闸门前时 resolve。 */
  readonly entered: Promise<void>;
  aborted = false;
  private openFn!: () => void;
  private enterFn!: () => void;
  constructor() {
    this.opened = new Promise((r) => (this.openFn = r));
    this.entered = new Promise((r) => (this.enterFn = r));
  }
  open(): void {
    this.openFn();
  }
  /** 给假模型用：停在闸门前，直到打开或者请求被中止。 */
  async wait(signal: AbortSignal | undefined, onAbort?: () => void): Promise<void> {
    this.enterFn();
    if (signal?.aborted) {
      this.aborted = true;
      onAbort?.();
      return;
    }
    await new Promise<void>((resolve) => {
      const done = () => {
        signal?.removeEventListener("abort", abort);
        resolve();
      };
      const abort = () => {
        this.aborted = true;
        onAbort?.();
        done();
      };
      signal?.addEventListener("abort", abort, { once: true });
      void this.opened.then(done);
    });
  }
}

/** 停在闸门前的响应。 */
export function gated(gate: Gate, msg: AssistantMessage, onAbort?: () => void): FauxResponseFactory {
  return async (_ctx, options) => {
    await gate.wait(options?.signal, onAbort);
    return msg;
  };
}

export interface FakeTimer {
  ms: number;
  fire(): void;
}

/** 手动触发的定时器：测试不睡、不轮询真实时间。 */
export class ManualTimers implements Timers {
  private next = 1;
  private readonly pending = new Map<number, { fn: () => void; ms: number }>();
  private waiters: ((t: FakeTimer) => void)[] = [];
  readonly scheduled: number[] = [];

  setTimeout(fn: () => void, ms: number): unknown {
    const id = this.next++;
    this.pending.set(id, { fn, ms });
    this.scheduled.push(ms);
    const t = this.timer(id);
    const ws = this.waiters;
    this.waiters = [];
    for (const w of ws) w(t);
    return id;
  }
  clearTimeout(handle: unknown): void {
    this.pending.delete(handle as number);
  }
  private timer(id: number): FakeTimer {
    const e = this.pending.get(id)!;
    return {
      ms: e.ms,
      fire: () => {
        const x = this.pending.get(id);
        if (!x) return;
        this.pending.delete(id);
        x.fn();
      },
    };
  }
  /** 等下一个新设的定时器（已经有在等的就直接给最早的那个）。 */
  nextTimer(): Promise<FakeTimer> {
    const first = [...this.pending.keys()][0];
    if (first !== undefined) return Promise.resolve(this.timer(first));
    return new Promise((r) => this.waiters.push(r));
  }
  get size(): number {
    return this.pending.size;
  }
}

export interface FauxSetup {
  faux: FauxProviderHandle;
  streamSimple: StreamFn;
}

export function createFaux(models?: FauxModelDefinition[]): FauxSetup {
  const faux = fauxProvider(models ? { models } : {});
  const registry = createModels();
  registry.setProvider(faux.provider);
  const streamSimple: StreamFn = (model, context, options) => registry.streamSimple(model, context, options);
  return { faux, streamSimple };
}

export class CollectingLogger implements DotLogger {
  readonly lines: string[] = [];
  warn(message: string, data?: unknown): void {
    this.lines.push(`warn ${message} ${data instanceof Error ? data.message : data === undefined ? "" : String(data)}`);
  }
  error(message: string, data?: unknown): void {
    this.lines.push(`error ${message} ${data instanceof Error ? data.message : data === undefined ? "" : String(data)}`);
  }
}

export interface DotEnv {
  host: FakeHost;
  faux: FauxProviderHandle;
  streamSimple: StreamFn;
  timers: ManualTimers;
  logger: CollectingLogger;
  manager: DotRuntimeManager;
  deps: DotRuntimeDeps;
  dotId: string;
  effectErrors: unknown[];
  /** 当前会话编号。 */
  sessionId(): string;
  /** 用户发一条消息，返回投递编号。 */
  send(text: string): string;
  /** 用同一个宿主和假模型"重启"：旧的连接断开（进程退出），新建一个 DotRuntimeManager 并恢复。 */
  restart(): Promise<DotRuntimeManager>;
  idle(): Promise<void>;
}

export interface DotEnvOptions {
  model?: Partial<ModelRef>;
  charter?: string;
  models?: FauxModelDefinition[];
  retryDelaysMs?: number[];
  deps?: Partial<DotRuntimeDeps>;
}

function deterministicBytes(): (n: number) => Uint8Array {
  let seed = 7;
  return (n) => {
    const out = new Uint8Array(n);
    for (let i = 0; i < n; i++) {
      seed = (seed * 1103515245 + 12345) & 0x7fffffff;
      out[i] = seed & 0xff;
    }
    return out;
  };
}

/** 搭一个 Dot：假宿主 + 假模型 + DotRuntimeManager，执行器换成"产生动作就交给 manager"。 */
export async function createDotEnv(opts: DotEnvOptions = {}): Promise<DotEnv> {
  const host = new FakeHost();
  const { faux, streamSimple } = createFaux(opts.models);
  const timers = new ManualTimers();
  const logger = new CollectingLogger();
  const effectErrors: unknown[] = [];
  let conn = host.client();
  const base = (): DotRuntimeDeps => ({
    sink: conn.sink,
    feed: conn.feed,
    store: host.store,
    clock: host.clock,
    ids: host.ids,
    randomBytes: deterministicBytes(),
    resolveModel: async () => ({ model: faux.getModel() }),
    workspaceRead: async (ws, p) => `工作区 ${ws.id} 的 ${p.op}`,
    docDiff: async (_a, path) => ({ text: `diff of ${path}`, nextOffset: null }),
    readTextFile: async (path) => `全文 ${path}`,
    streamSimple,
    retryDelaysMs: opts.retryDelaysMs ?? [10, 20, 30],
    timers,
    logger,
    ...opts.deps,
  });
  let deps = base();
  let manager = new DotRuntimeManager(deps);
  const dispatch = (m: DotRuntimeManager) => (e: Parameters<NonNullable<FakeHost["onEffect"]>>[0]) => {
    queueMicrotask(() => {
      const p =
        e.type === "dot.session.rotate"
          ? m.rotate(e.payload.dotId, e.payload.oldSessionId)
          : e.type === "dot.wake"
            ? m.wake(e.payload.dotId)
            : e.type === "dot.compact"
              ? m.compact(e.payload.dotId, e.payload.compactionId)
              : Promise.resolve();
      p.catch((err: unknown) => effectErrors.push(err));
    });
  };
  host.onEffect = dispatch(manager);
  await manager.start();
  const created = host.run("dot.create", {
    name: "测试 Dot",
    charter: opts.charter ?? "负责测试项目",
    model: { provider: faux.getModel().provider, modelId: faux.getModel().id, reasoning: null, baseUrl: null, apiKeySecret: null, contextWindow: null, ...opts.model },
    projectIds: [],
  });
  if (created.status !== "accepted") throw new Error(`dot.create 被拒绝：${created.message}`);
  const dotId = (created.result as { dotId: string }).dotId;
  await host.waitFor((p) => p.cmd.body.type === "dot.session.rotated" && p.outcome.status === "accepted");
  await manager.whenIdle(dotId);

  const env: DotEnv = {
    host,
    faux,
    streamSimple,
    timers,
    logger,
    get manager() {
      return manager;
    },
    get deps() {
      return deps;
    },
    dotId,
    effectErrors,
    sessionId: () => host.dot(dotId).currentSessionId!,
    send: (text) => {
      const out = host.run("dot.message.send", { dotId, text });
      if (out.status !== "accepted") throw new Error(out.message);
      return (out.result as { deliveryId: string }).deliveryId;
    },
    restart: async () => {
      conn.kill();
      conn = host.client();
      deps = base();
      manager = new DotRuntimeManager(deps);
      host.onEffect = dispatch(manager);
      await manager.start();
      return manager;
    },
    idle: async () => {
      // 动作在微任务里派发：先让它们排进 manager，再等。
      await Promise.resolve();
      await manager.whenIdle(dotId);
    },
  };
  return env;
}

export { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
