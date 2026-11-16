// SPDX-License-Identifier: GPL-3.0-or-later
// 所有 Dot 的运行时（m1-spec 3.1、3.10）：启动时恢复每个 Dot，订阅事件把投递和状态变化转给对应的 DotRuntime，
// 并提供 dot.wake、dot.session.rotate 两个动作的执行函数（5.5）。清除泄露内容时让各 Dot 按改写后的数据库重建（D-134 第 5 点）。
import type { StoredEvent } from "@opendots/contracts";
import type { EffectHandlers } from "../types.ts";
import type { DotRuntimeDeps } from "./deps.ts";
import { DotRuntime } from "./runtime.ts";

export class DotRuntimeManager {
  private readonly deps: DotRuntimeDeps;
  private readonly runtimes = new Map<string, DotRuntime>();
  private unsubscribe: (() => void) | null = null;
  private stopped = false;
  /** 清除泄露内容一次只做一个。 */
  private purging: Promise<unknown> = Promise.resolve();
  /**
   * purgeLeak 已经改写、重建过，还没收到对应 leak.purged 的命令编号：收到时不再重建一遍。
   * 按命令编号记，命令没提交成（被拒绝、算重复、根本没提交）时由 purgeSettled 删掉，不会残留下来吞掉后面的重建。
   */
  private readonly rebuiltPurges = new Set<string>();

  constructor(deps: DotRuntimeDeps) {
    this.deps = deps;
  }

  /** 订阅事件，恢复每个 Dot（3.10）。返回时各 Dot 已经重建好；续跑在后台进行。 */
  async start(): Promise<void> {
    if (!this.unsubscribe) this.unsubscribe = this.deps.feed.subscribe((e) => this.onEvent(e));
    const dots = this.deps.store.find("dots", {});
    await Promise.all(dots.map((d) => this.runtime(d.id)?.reconcile()));
  }

  /** dot.wake 动作：对齐状态，有投递就拼一批、抽水。不等这一轮跑完。 */
  async wake(dotId: string): Promise<void> {
    if (!this.deps.store.get("dots", dotId)) return;
    await this.runtime(dotId)?.reconcile();
  }

  /** dot.session.rotate 动作（3.8 第 3 步）：abort，等在途命令提交完，再提交 dot.session.rotated。 */
  async rotate(dotId: string, oldSessionId: string | null): Promise<void> {
    if (!this.deps.store.get("dots", dotId)) return;
    const rt = this.runtime(dotId);
    if (!rt) throw new Error("DotRuntime 已经停止");
    await rt.rotate(oldSessionId);
  }

  async stop(): Promise<void> {
    this.stopped = true;
    this.unsubscribe?.();
    this.unsubscribe = null;
    await Promise.all([...this.runtimes.values()].map((r) => r.stop()));
  }

  /**
   * 清除泄露内容（D-134 第 5 点）：先让每个 Dot 停下（中止运行、等在途命令提交完、丢掉内存里的上下文），
   * 再执行 rewrite 改写数据库和文件，最后按改写后的数据库重建、续跑（和重启恢复同一条路，3.10）。
   * 停下期间 Dot 不发请求、不落库，改写前后不会有带着旧值的消息写进来。
   * commandId 是随后要提交的 secret.purge_leak 命令：同一命令的重试（并发的也算）只改写一次，
   * 已经有回执、或者已经改写过还没了结的，直接返回 null，不再中止各 Dot。
   * 调用方提交完命令（不管成没成）要调 purgeSettled。
   */
  purgeLeak<T>(commandId: string, rewrite: () => T | Promise<T>): Promise<T | null> {
    const run = this.purging.then(() => this.doPurge(commandId, rewrite));
    this.purging = run.catch(() => undefined);
    return run;
  }

  /**
   * 这条 secret.purge_leak 命令提交完了（被接受、被拒绝、算重复，或者没提交成）。被接受时 leak.purged 已经在提交时
   * 同步发布、处理过；其余情况不会再有对应的 leak.purged，把记录删掉。
   */
  purgeSettled(commandId: string): void {
    this.rebuiltPurges.delete(commandId);
  }

  private async doPurge<T>(commandId: string, rewrite: () => T | Promise<T>): Promise<T | null> {
    // 拿到锁之后再查一次：排在前面的同一命令已经改写过（可能已经提交了），这次不再中止、不再改写。
    if (this.rebuiltPurges.has(commandId) || this.deps.store.receipt(commandId) !== null) return null;
    const rts = this.stopped ? [] : [...this.runtimes.values()];
    await Promise.all(rts.map((r) => r.suspend()));
    try {
      const out = await rewrite();
      this.rebuiltPurges.add(commandId);
      return out;
    } finally {
      await Promise.all(rts.map((r) => r.resume()));
    }
  }

  /** 不是经 purgeLeak 改写的 leak.purged：每个 Dot 停下再按数据库重建一次。 */
  private rebuildAll(): void {
    for (const rt of this.runtimes.values()) void rt.suspend().then(() => rt.resume());
  }

  /** 等这个 Dot 的抽水和命令提交都停下来（测试和集成用）。 */
  async whenIdle(dotId: string): Promise<void> {
    await this.runtimes.get(dotId)?.whenIdle();
  }

  /** 测试用：看某个 Dot 内部的 pi Agent。 */
  inspect(dotId: string): ReturnType<DotRuntime["inspect"]> | null {
    return this.runtimes.get(dotId)?.inspect() ?? null;
  }

  private runtime(dotId: string): DotRuntime | null {
    if (this.stopped) return null;
    let rt = this.runtimes.get(dotId);
    if (!rt) {
      rt = new DotRuntime(dotId, this.deps);
      this.runtimes.set(dotId, rt);
    }
    return rt;
  }

  private agentDot(agentId: string | null): string | null {
    if (!agentId) return null;
    return this.deps.store.get("agents", agentId)?.dotId ?? null;
  }

  private onEvent(e: StoredEvent): void {
    if (this.stopped) return;
    const b = e.body;
    switch (b.type) {
      case "dot.created":
      case "dot.updated":
        // 进入 paused / error / context_full 时中止；回到 idle 时从数据库重建并抽水；换会话时重建。
        void this.runtime(b.payload.id)?.reconcile();
        break;
      case "delivery.updated":
        if (b.payload.status === "pending" || b.payload.status === "held") this.runtimes.get(b.payload.dotId)?.deliver();
        break;
      case "work_order.updated":
        this.runtimes.get(b.payload.dotId)?.noteChange();
        break;
      case "agent.updated":
        // 没有 Dot 的 Agent（你直接建的，m2-spec 6.2）不影响任何 Dot。
        if (b.payload.dotId) this.runtimes.get(b.payload.dotId)?.noteChange();
        break;
      case "agent_turn.updated":
      case "item.updated": {
        const dotId = this.agentDot(b.payload.agentId);
        if (dotId) this.runtimes.get(dotId)?.noteChange();
        break;
      }
      case "request.updated": {
        const dotId = b.payload.dotId ?? this.agentDot(b.payload.agentId);
        if (dotId) this.runtimes.get(dotId)?.noteChange();
        break;
      }
      case "leak.purged":
        // 事件里不说涉及哪些 Dot：全部重建。经 purgeLeak 改写的（按命令编号对）已经重建过，不再来一遍。
        if (e.commandId !== null && this.rebuiltPurges.delete(e.commandId)) break;
        this.rebuildAll();
        break;
      default:
        break;
    }
  }
}

/** 两个 Dot 动作的执行函数，交给执行器（5.5）。 */
export function dotEffectHandlers(m: DotRuntimeManager): Pick<EffectHandlers, "dot.wake" | "dot.session.rotate"> {
  return {
    "dot.wake": async (effect) => {
      await m.wake(effect.body.payload.dotId);
      return {};
    },
    "dot.session.rotate": async (effect) => {
      await m.rotate(effect.body.payload.dotId, effect.body.payload.oldSessionId);
      return {};
    },
  };
}
