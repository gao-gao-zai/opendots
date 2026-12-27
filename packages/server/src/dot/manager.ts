// SPDX-License-Identifier: GPL-3.0-or-later
// 所有 Dot 的运行时（m1-spec 3.1、3.10）：启动时恢复每个 Dot，订阅事件把投递和状态变化转给对应的 DotRuntime，
// 并提供 dot.wake、dot.session.rotate、dot.compact 三个动作的执行函数（5.5、m3-spec 8.5）。清除泄露内容时让各 Dot 按改写后的数据库重建（D-134 第 5 点）。
// 里程碑 2（m2-spec 3.2）：总 Dot 的查询工具看全部数据，相关的变化都让总 Dot 的查询缓存失效（D-140）。
// 日花费上限挡住排着的信息搜集时让发起的 Dot 暂停并通知你（m2-spec 3.7，第三轮审查 core-cap-1，见 noteQueuedInfoCost）。
// 里程碑 5（m5-spec 2.3）：按大脑种类分给两种运行时。pi 的 DotRuntime 只管 API 大脑的，外部大脑的（Codex、Claude）交给
// ExternalDots（dot/external.ts，attachExternal 接上）。看的是当前会话的大脑快照（没有会话看 Dot 的）：换大脑的接替做完之前，
// 旧会话还归旧的运行时（存记忆、摘要用旧大脑，m5-spec 2.12），接替的最后一步（换上新会话）交给新大脑的运行时做。
import { INFO_TASK_TERMINAL, type Dot, type StoredEvent } from "@opendots/contracts";
import type { EffectHandlers } from "../types.ts";
import type { DotRuntimeDeps } from "./deps.ts";
import { BASED_ON_MAX_DEPTH } from "./read-tools.ts";
import { DotRuntime } from "./runtime.ts";

/** 外部大脑的 Dot 的运行时（ExternalDots，m5-spec 2.3）：和 pi 的 DotRuntime 对 manager 暴露同样的事。 */
export interface ExternalDotRouter {
  reconcile(dotId: string): Promise<void>;
  deliver(dotId: string): void;
  noteChange(dotId: string): void;
  rotate(dotId: string, oldSessionId: string | null): Promise<void>;
  compact(dotId: string, compactionId: string, signal?: AbortSignal): Promise<void>;
  /** 不再归它管（换成了 API 大脑）：结束进程，吊销凭据。 */
  teardown(dotId: string): Promise<void>;
  whenSettled(dotId: string): Promise<void>;
}

/** 管一个 Dot 的是哪种运行时。 */
export type RuntimeOwner = "api" | "external";
type Owner = RuntimeOwner;

/** 当前会话的大脑（没有会话看 Dot 的）：换大脑的接替做完之前旧会话归旧的运行时。 */
export function ownerOf(dot: Pick<Dot, "brain">, session: { brain: Dot["brain"] } | null): Owner {
  return (session ? session.brain.kind : dot.brain.kind) === "api" ? "api" : "external";
}

export class DotRuntimeManager {
  private readonly deps: DotRuntimeDeps;
  private external: ExternalDotRouter | null = null;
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
  /** 总 Dot 的编号（最多一个，m2-spec 2.4）。启动时从数据库读，之后跟着 dot.created / dot.updated 更新。 */
  private chiefDotId: string | null = null;

  constructor(deps: DotRuntimeDeps) {
    this.deps = deps;
  }

  /** 接上外部大脑的 Dot（ExternalDots 建好时调）。 */
  attachExternal(router: ExternalDotRouter): void {
    this.external = router;
  }

  /** 查询工具、改动类工具要的读取函数：外部大脑的 Dot 经 MCP 调工具时用同一套（m5-spec 2.6）。 */
  toolDeps(): Pick<DotRuntimeDeps, "workspaceRead" | "docDiff" | "readTextFile" | "dataDir" | "redactText"> {
    const d = this.deps;
    return {
      workspaceRead: d.workspaceRead,
      docDiff: d.docDiff,
      readTextFile: d.readTextFile,
      ...(d.dataDir !== undefined ? { dataDir: d.dataDir } : {}),
      ...(d.redactText ? { redactText: d.redactText } : {}),
    };
  }

  /**
   * 订阅事件，恢复每个 Dot（3.10）。返回时各 Dot 已经重建好；续跑在后台进行。
   * 启动对齐（runtime.reconcile）在这之前提交：崩溃前 Dot 已经花到上限、还没来得及暂停的，排着的信息搜集被挡住了，
   * 这里查一次，同样暂停并通知你（noteQueuedInfoCost）。
   */
  async start(): Promise<void> {
    if (!this.unsubscribe) this.unsubscribe = this.deps.feed.subscribe((e) => this.onEvent(e));
    const dots = this.deps.store.find("dots", {}).filter((d) => !d.archivedAt);
    for (const d of dots) this.noteRole(d);
    await Promise.all(dots.map((d) => this.reconcileDot(d.id)));
    this.noteQueuedInfoCost();
  }

  /** dot.wake 动作：对齐状态，有投递就拼一批、抽水。不等这一轮跑完。 */
  async wake(dotId: string): Promise<void> {
    if (!this.deps.store.get("dots", dotId)) return;
    await this.reconcileDot(dotId);
  }

  /**
   * dot.session.rotate 动作（3.8 第 3 步）：abort，等在途命令提交完，再提交 dot.session.rotated。
   * 新会话跑在 Dot 现在的大脑上，由那种运行时生成会话内容；旧会话归另一种运行时的，先让它停下（m5-spec 2.3）。
   */
  async rotate(dotId: string, oldSessionId: string | null): Promise<void> {
    const dot = this.deps.store.get("dots", dotId);
    if (!dot || dot.archivedAt) return;
    if (this.stopped) throw new Error("DotRuntime 已经停止");
    const target: Owner = dot.brain.kind === "api" ? "api" : "external";
    await this.release(dotId, target === "api" ? "external" : "api");
    if (target === "external") {
      if (!this.external) throw new Error("外部大脑的运行时没有接上");
      await this.external.rotate(dotId, oldSessionId);
      return;
    }
    const rt = this.runtime(dotId);
    if (!rt) throw new Error("DotRuntime 已经停止");
    await rt.rotate(oldSessionId);
  }

  /**
   * dot.compact 动作（m3-spec 7.2、8.5）：交给这个 Dot 的 runtime，先等这一轮跑完，再按阶段做。
   * 执行器关停时 signal 中止：runtime 中止摘要请求，抛错，重启后重跑（7.10）。
   * 换大脑的接替（m5-spec 2.1、2.12）：存记忆、摘要由旧会话的运行时用旧大脑做；它做到"换会话"这一步停下，
   * 新会话的内容（工具名、开头）按新大脑生成，这一步交给新大脑的运行时。
   */
  async compact(dotId: string, compactionId: string, signal?: AbortSignal): Promise<void> {
    const dot = this.deps.store.get("dots", dotId);
    if (!dot || dot.archivedAt) return;
    if (this.stopped) throw new Error("DotRuntime 已经停止");
    const c = this.deps.store.get("dotCompactions", compactionId);
    const session = c ? this.deps.store.get("dotSessions", c.sessionId) : null;
    const first = ownerOf(dot, session);
    await this.compactOn(first, dotId, compactionId, signal);
    const now = this.deps.store.get("dots", dotId);
    const after = this.deps.store.get("dotCompactions", compactionId);
    if (!now || after?.status !== "swapping" || now.currentSessionId !== after.sessionId) return;
    const second: Owner = now.brain.kind === "api" ? "api" : "external";
    if (second === first) return;
    await this.compactOn(second, dotId, compactionId, signal);
    // 换上新会话以后旧的运行时不再管这个 Dot。
    if (this.deps.store.get("dotCompactions", compactionId)?.status === "completed") await this.release(dotId, first);
  }

  private async compactOn(owner: Owner, dotId: string, compactionId: string, signal: AbortSignal | undefined): Promise<void> {
    if (owner === "external") {
      if (!this.external) throw new Error("外部大脑的运行时没有接上");
      await this.external.compact(dotId, compactionId, signal);
      return;
    }
    const rt = this.runtime(dotId);
    if (!rt) throw new Error("DotRuntime 已经停止");
    await rt.compact(compactionId, signal);
  }

  /** 按归属对齐一个 Dot；归另一种运行时的那一份停掉。 */
  private async reconcileDot(dotId: string): Promise<void> {
    if (this.stopped) return;
    const owner = this.ownerOfId(dotId);
    if (owner === null) {
      await Promise.all([this.release(dotId, "api"), this.release(dotId, "external")]);
      return;
    }
    if (owner === "external") {
      await this.release(dotId, "api");
      await this.external?.reconcile(dotId);
      return;
    }
    void this.release(dotId, "external");
    await this.runtime(dotId)?.reconcile();
  }

  /** 让一种运行时放下这个 Dot：pi 的停掉、从表里删掉；外部大脑的结束进程、吊销凭据。 */
  private async release(dotId: string, owner: Owner): Promise<void> {
    if (owner === "external") {
      await this.external?.teardown(dotId);
      return;
    }
    const rt = this.runtimes.get(dotId);
    if (!rt) return;
    this.runtimes.delete(dotId);
    await rt.stop();
  }

  private ownerOfId(dotId: string): Owner | null {
    const dot = this.deps.store.get("dots", dotId);
    if (!dot || dot.archivedAt) return null;
    const session = dot.currentSessionId ? this.deps.store.get("dotSessions", dot.currentSessionId) : null;
    return ownerOf(dot, session);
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

  /** 等这个 Dot 的抽水和命令提交都停下来，正在做的压缩也做完（测试和集成用）。 */
  async whenIdle(dotId: string): Promise<void> {
    await this.runtimes.get(dotId)?.whenSettled();
    await this.external?.whenSettled(dotId);
  }

  /** 测试用：看某个 Dot 内部的 pi Agent。 */
  inspect(dotId: string): ReturnType<DotRuntime["inspect"]> | null {
    return this.runtimes.get(dotId)?.inspect() ?? null;
  }

  /** pi 的 DotRuntime（API 大脑）。只在归它管的时候建（m5-spec 2.3）；Dot 不在了照旧建（它自己按库处理）。 */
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

  /**
   * 还有排着的信息搜集的 Dot 各查一次日花费（DotRuntime.noteInfoCost）：schedule 的 dailyCostCap 挡住今天已经花到上限的
   * Dot 排着的任务（m2-spec 3.7），这个 Dot 要暂停并通知你，"挡住"和"暂停"成对（第三轮审查 core-cap-1）。
   * 别的 Dot 的任务结束、名额空出来时（它的任务这时本该启动），改了设置时（上限调低了），启动对齐之后调。
   * 没设上限的不查；排着的任务每个 Dot 最多几个，按 info_tasks_by_status 索引读，不随历史变多。
   * Dot 不空闲（正在跑一轮、换会话、上下文满了）时 noteInfoCost 照旧不当场暂停：跑着的那一轮下一次请求前、或者抽水结束时再查。
   */
  private noteQueuedInfoCost(): void {
    if (this.stopped || this.deps.store.settings().runaway.dailyCostUsd === null) return;
    const dotIds = new Set(this.deps.store.find("infoTasks", { status: "queued" }).map((t) => t.dotId));
    for (const dotId of dotIds) this.runtimes.get(dotId)?.noteInfoCost();
  }

  /** 记下总 Dot 是谁。身份建好后不能改（m2-spec 2.4），这里只是跟着数据走。 */
  private noteRole(d: Pick<Dot, "id" | "role">): void {
    if (d.role === "chief") this.chiefDotId = d.id;
    else if (this.chiefDotId === d.id) this.chiefDotId = null;
  }

  /**
   * 沿 basedOnWorkOrderId 引用这张任务单的单（往下最多 3 层，m2-spec 2.4）的办理 Dot：
   * 专业 Dot 能只读查看自己办理的单引用的原单（read-tools 的 work_order_read），原单变了它的缓存也要失效。
   * 每个 work_order.updated 都要查：按 based_on_work_order_id 列的索引（004）查，不随全部任务单的数量变慢（D-03）。
   */
  private citingDots(workOrderId: string, out: Set<string>): void {
    let frontier = [workOrderId];
    const seen = new Set(frontier);
    for (let depth = 0; depth < BASED_ON_MAX_DEPTH && frontier.length > 0; depth++) {
      const next: string[] = [];
      for (const w of this.deps.store.find("workOrders", { basedOnWorkOrderId: frontier })) {
        if (seen.has(w.id)) continue;
        seen.add(w.id);
        out.add(w.dotId);
        next.push(w.id);
      }
      frontier = next;
    }
  }

  private onEvent(e: StoredEvent): void {
    if (this.stopped) return;
    const b = e.body;
    /** 查询缓存要失效的 Dot（D-140）。最后每个调一次 noteChange。 */
    const changed = new Set<string>();
    /** 总 Dot 的查询工具看全部数据（m2-spec 3.2）：下面这些变化也让总 Dot 的缓存失效。 */
    let chief = false;
    switch (b.type) {
      case "dot.created":
      case "dot.updated":
        this.noteRole(b.payload);
        // 进入 paused / error / context_full 时中止；回到 idle 时从数据库重建并抽水；换会话时重建。
        // 按归属交给 pi 或外部大脑的运行时；换了归属的（接替做完、换会话），另一种的那一份停掉。
        void this.reconcileDot(b.payload.id);
        // dot_list、dot_status 列的是专业 Dot 的状态；新建的也算（名册变了）。
        chief = true;
        break;
      case "delivery.updated":
        if (b.payload.status === "pending" || b.payload.status === "held") {
          if (this.ownerOfId(b.payload.dotId) === "external") this.external?.deliver(b.payload.dotId);
          else this.runtimes.get(b.payload.dotId)?.deliver();
        }
        break;
      case "work_order.updated":
        // 办理的专业 Dot、下单的总 Dot（m2-spec 2.4），和引用这张单的单的办理 Dot。
        changed.add(b.payload.dotId);
        if (b.payload.issuerDotId) changed.add(b.payload.issuerDotId);
        this.citingDots(b.payload.id, changed);
        chief = true;
        break;
      case "agent.updated":
        // 没有 Dot 的 Agent（你直接建的，m2-spec 6.2）不影响任何专业 Dot，但总 Dot 的 agent_list 列它们。
        if (b.payload.dotId) changed.add(b.payload.dotId);
        chief = true;
        break;
      case "agent_turn.updated":
      case "item.updated": {
        const dotId = this.agentDot(b.payload.agentId);
        if (dotId) changed.add(dotId);
        chief = true;
        break;
      }
      case "request.updated": {
        const dotId = b.payload.dotId ?? this.agentDot(b.payload.agentId);
        if (dotId) changed.add(dotId);
        chief = true;
        break;
      }
      case "info_task.updated":
        // info_read 只看自己发起的（m2-spec 4.5）。
        changed.add(b.payload.dotId);
        chief = true;
        // 用量变了：发起的 Dot 空闲时日花费到了上限，当场暂停（3.7）。
        this.runtimes.get(b.payload.dotId)?.noteInfoCost();
        // 结束了，名额空出来：排着的任务里被日花费上限挡住的，它们的 Dot 也暂停（core-cap-1）。
        if (INFO_TASK_TERMINAL.includes(b.payload.status)) this.noteQueuedInfoCost();
        break;
      case "dot_mail.updated":
        chief = true;
        break;
      case "memory.updated":
      case "memory_usage.updated":
        // memory_view、memory_search 只看自己的记忆（m3-spec 5.2）；总 Dot 的 dot_memory_index 看专业 Dot 现在的索引，
        // 索引的顺序还看使用时间，所以使用次数变了也算。总 Dot 自己的记忆只让它自己的缓存失效（上面那句已经加了）。
        changed.add(b.payload.dotId);
        if (b.payload.dotId !== this.chiefDotId) chief = true;
        break;
      case "dot_session.started":
      case "dot_session.ended":
      case "dot_session.updated":
      case "dot.turn.updated":
        // 提案独占总 Dot 的 API 轮次，但不切换旧会话。结束后恢复积压的正常消息。
        if (b.type === "dot.turn.updated" && (b.payload.purpose === "goal_preview" || b.payload.purpose === "private_chat") && b.payload.endedAt) {
          void this.reconcileDot(b.payload.dotId);
        }
        // dot_status 列专业 Dot 的会话（新旧、上下文用量）和最近一轮。总 Dot 自己的不算，免得每一轮都让缓存失效。
        if (b.payload.dotId !== this.chiefDotId) chief = true;
        break;
      case "project.created":
      case "project.updated":
        // dot_list 列专业 Dot 绑定的项目名。
        chief = true;
        break;
      case "settings.updated":
        // 日花费上限调低了：已经到新上限、有排着的信息搜集的 Dot 暂停（core-cap-1）。调高了的，这条命令的调度已经启动了它们。
        this.noteQueuedInfoCost();
        break;
      case "leak.purged":
        // 事件里不说涉及哪些 Dot：全部重建。经 purgeLeak 改写的（按命令编号对）已经重建过，不再来一遍。
        if (e.commandId !== null && this.rebuiltPurges.delete(e.commandId)) break;
        this.rebuildAll();
        break;
      default:
        break;
    }
    if (chief && this.chiefDotId) changed.add(this.chiefDotId);
    for (const dotId of changed) {
      this.runtimes.get(dotId)?.noteChange();
      this.external?.noteChange(dotId);
    }
  }
}

/** 三个 Dot 动作的执行函数，交给执行器（5.5、m3-spec 8.5）。 */
export function dotEffectHandlers(m: DotRuntimeManager): Pick<EffectHandlers, "dot.wake" | "dot.session.rotate" | "dot.compact"> {
  return {
    "dot.wake": async (effect) => {
      await m.wake(effect.body.payload.dotId);
      return {};
    },
    "dot.session.rotate": async (effect) => {
      await m.rotate(effect.body.payload.dotId, effect.body.payload.oldSessionId);
      return {};
    },
    "dot.compact": async (effect, ctx) => {
      await m.compact(effect.body.payload.dotId, effect.body.payload.compactionId, ctx.signal);
      return {};
    },
  };
}
