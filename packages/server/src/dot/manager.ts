// SPDX-License-Identifier: GPL-3.0-or-later
// 所有 Dot 的运行时（m1-spec 3.1、3.10）：启动时恢复每个 Dot，订阅事件把投递和状态变化转给对应的 DotRuntime，
// 并提供 dot.wake、dot.session.rotate 两个动作的执行函数（5.5）。
import type { StoredEvent } from "@opendots/contracts";
import type { EffectHandlers } from "../types.ts";
import type { DotRuntimeDeps } from "./deps.ts";
import { DotRuntime } from "./runtime.ts";

export class DotRuntimeManager {
  private readonly deps: DotRuntimeDeps;
  private readonly runtimes = new Map<string, DotRuntime>();
  private unsubscribe: (() => void) | null = null;
  private stopped = false;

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
        this.runtimes.get(b.payload.dotId)?.noteChange();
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
