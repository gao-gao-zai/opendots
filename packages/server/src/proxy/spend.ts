// SPDX-License-Identifier: GPL-3.0-or-later
// 花费的记账（m5-spec 6.2、6.5、6.9）：代理按 owner 记下的用量换成 agent.spend.record，到上限时补上"暂停 Dot 并通知你"，
// Dot 的令牌到上限时由代理的挡板拒绝。C 块的文件，app.ts 在代理起来之后启动它。
// - Agent 经代理的用量按轮次累计（这一轮开始时 Agent 当前的那一轮），同一个 Agent 每 5 秒最多提交一次，一轮结束时必定再提交一次，
//   complete 为 true。记的是这一轮的累计值，替换不累加；命令编号固定（cmd:spend:<turnId>:<seq>），重放、重复提交只记一次；
//   seq 接着已经落盘的往上加：平台重启后，新读到的用量加在已经落盘的那份上，不丢已记的，也不重复记。
// - 没走代理的（关了代理的 Claude、ACP 自报的 cost）：一轮结束时按 Agent.costUsd 的差值记 agent_reported（订阅登录的记 unmetered，
//   不计钱）；同一轮有代理用量的只算代理的（不重复计入，第 6.1 节）。
// - Codex 的 Agent（不走代理，第 2.15 节的表照用）：驱动开线程后读出花费来源，写在 session.updated 里；每次采样的 token 在
//   usage.updated 的 sample 里。两样都只在驱动的事件里，由监督器转给这里（noteAgentEvent），一轮结束时按采样累计记一次：
//   token_estimate 按目录单价算钱，unmetered、unknown_auth 只记 token。只在内存里：平台重启时正在跑的那一轮只记重启后的采样（尽力）。
// - 暂停：agent.spend.record 之后、设置改了、启动时，查一次空闲的、有计量的 Dot（capStatus），到了就提交 dot.pause（第 6.5 节）。
// - 挡板：Dot 的令牌（外部大脑经代理）发模型请求前查 capStatus（加上这个会话经代理花了、还没记进 Dot 轮次的），到了回专用错误。
// 定时任务到点、周期翻过走看门狗（watchdog/rules.ts），不在这里。求和只在 core/cost.ts（不变量 17）。
import { ids, type AgentEvent, type AgentSpend, type AgentTurn, type Command, type Dot, type DotTurn, type SpendSource, type StoredEvent } from "@opendots/contracts";
import { anyCapConfigured, capStatus, dotMetered, usd } from "@opendots/core";
import { clampDelay, realScheduler, type Scheduler, type TimerHandle } from "../executor/scheduler.ts";
import { errorMessage } from "../executor/logger.ts";
import type { BlockDeps, BlockService } from "../wiring.ts";
import { choosePrice, costOf, loadCatalog } from "./pricing.ts";
import { budgetCapRejection, type ProxyRejection, type ProxyUsageEvent } from "./server.ts";
import type { ProxyOwnerBinding } from "./tokens.ts";

export interface SpendService extends BlockService {
  /** 把还没提交的用量现在提交（complete 为 false）。测试用；正常关闭时 stop() 也会做。 */
  flush(): Promise<void>;
  /** 查一遍空闲的 Dot，到上限的提交 dot.pause（测试用；启动、记花费之后、设置改了时自己会查）。 */
  checkIdleDots(): Promise<void>;
  /** 监督器转来的会话事件（同步）：记下 Codex Agent 的花费来源和每次采样的 token（m5-spec 2.15）。 */
  noteAgentEvent(agentId: string, generation: number, event: AgentEvent): void;
}

/** 同一个 Agent 最多每 5 秒提交一次（m5-spec 6.2）。 */
export const SPEND_THROTTLE_MS = 5000;

/** 这个进程里读到的、一轮的用量（加在 base 上）。 */
interface TurnAcc {
  agentId: string;
  turnId: string;
  /** 第一次读到这一轮的用量时已经落盘的那份（重启前记的），新的用量加在它上面。 */
  base: AgentSpend | null;
  requests: number;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  cacheWrite1hTokens: number;
  /** 查到单价的请求的花费之和；一次都没查到为 null。 */
  costUsd: number | null;
  model: string | null;
  priceRef: string | null;
  /** 这一轮里单价未知的模型（审查 C-MONEY-3）：有单价的照常算钱，这些单独记下。 */
  unpriced: Set<string>;
  /** 最后提交（或已经落盘）的 seq。 */
  seq: number;
  dirty: boolean;
  complete: boolean;
  lastSubmitAt: number | null;
  timer: TimerHandle | null;
  /** 提交按顺序来（seq 只增）。 */
  chain: Promise<void>;
}

function isScheduler(x: unknown): x is Scheduler {
  return !!x && typeof (x as Scheduler).setTimeout === "function" && typeof (x as Scheduler).clearTimeout === "function";
}

function addCost(a: number | null, b: number | null): number | null {
  if (a === null) return b;
  if (b === null) return a;
  return a + b;
}

const ENDED = new Set<AgentTurn["status"]>(["completed", "interrupted", "failed"]);

/** Codex Agent 一轮里按采样累计的 token（usage.updated 的 sample）。 */
interface SampleAcc {
  requests: number;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
}

export function createSpendService(deps: BlockDeps): SpendService {
  const { store, bus, clock, logger, modelProxy, proxyTokens } = deps;
  // 测试的假时钟（ManualClock）同时是定时器，用它；否则用真的。
  const scheduler: Scheduler = isScheduler(clock) ? clock : realScheduler;
  const accs = new Map<string, TurnAcc>();
  /** 这一轮开始时 Agent 自报的累计花费（agent_reported 按差值算）。只在内存里。 */
  const reportedAtStart = new Map<string, number | null>();
  /** Codex Agent 当前这一代会话的花费来源和模型（session.updated 带来的）。 */
  const agentSources = new Map<string, { generation: number; source: SpendSource; model: string | null }>();
  /** Codex Agent 每一轮按采样累计的 token，键是轮次编号。 */
  const samples = new Map<string, SampleAcc>();
  /** 刚记下花费的 Agent 所属的 Dot（checkDots 当作"上限正挡着它的东西"）。 */
  const spendTriggered = new Set<string>();
  const offs: (() => void)[] = [];
  let running = false;
  let checking: Promise<void> | null = null;
  let recheck = false;

  const submit = async (cmd: Command): Promise<void> => {
    try {
      const out = await bus.submit(cmd);
      if (out.status === "rejected") logger.warn("花费记账：命令被拒绝", { commandId: cmd.commandId, code: out.code, message: out.message });
    } catch (e) {
      logger.warn("花费记账：提交失败", { commandId: cmd.commandId, error: errorMessage(e) });
    }
  };

  // ---------- Agent 的用量 ----------

  function turnFor(agentId: string): AgentTurn | null {
    const a = store.get("agents", agentId);
    if (!a) return null;
    if (a.currentTurnId) {
      const t = store.get("agentTurns", a.currentTurnId);
      if (t) return t;
    }
    return store.find("agentTurns", { agentId }, { orderBy: "ordinal", desc: true, limit: 1 })[0] ?? null;
  }

  function accFor(turn: AgentTurn): TurnAcc {
    let acc = accs.get(turn.id);
    if (!acc) {
      const base = turn.spend && turn.spend.source === "proxy_estimate" ? turn.spend : null;
      acc = {
        agentId: turn.agentId,
        turnId: turn.id,
        base,
        requests: 0,
        inputTokens: 0,
        outputTokens: 0,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        cacheWrite1hTokens: 0,
        costUsd: null,
        model: null,
        priceRef: null,
        unpriced: new Set(),
        seq: turn.spend?.seq ?? 0,
        dirty: false,
        complete: false,
        lastSubmitAt: null,
        timer: null,
        chain: Promise.resolve(),
      };
      accs.set(turn.id, acc);
    }
    return acc;
  }

  function spendOf(acc: TurnAcc, complete: boolean): AgentSpend {
    const b = acc.base;
    const unpriced = [...new Set([...(b?.unpricedModels ?? []), ...acc.unpriced])].sort();
    return {
      seq: acc.seq + 1,
      requests: (b?.requests ?? 0) + acc.requests,
      inputTokens: (b?.inputTokens ?? 0) + acc.inputTokens,
      outputTokens: (b?.outputTokens ?? 0) + acc.outputTokens,
      cacheReadTokens: (b?.cacheReadTokens ?? 0) + acc.cacheReadTokens,
      cacheWriteTokens: (b?.cacheWriteTokens ?? 0) + acc.cacheWriteTokens,
      cacheWrite1hTokens: (b?.cacheWrite1hTokens ?? 0) + acc.cacheWrite1hTokens,
      model: acc.model ?? b?.model ?? null,
      costUsd: addCost(b?.costUsd ?? null, acc.costUsd),
      source: "proxy_estimate",
      priceRef: acc.priceRef ?? b?.priceRef ?? null,
      complete,
      ...(unpriced.length > 0 ? { unpricedModels: unpriced } : {}),
    };
  }

  /** 提交这一轮现在的累计。complete 为 true 的提交后这一轮不再记。 */
  function submitAcc(acc: TurnAcc, complete: boolean): Promise<void> {
    if (acc.timer !== null) {
      scheduler.clearTimeout(acc.timer);
      acc.timer = null;
    }
    acc.chain = acc.chain.then(async () => {
      if (acc.complete) return;
      if (!acc.dirty && !complete) return;
      const spend = spendOf(acc, complete);
      acc.seq = spend.seq;
      acc.dirty = false;
      acc.lastSubmitAt = clock.nowMs();
      if (complete) acc.complete = true;
      await submit({
        commandId: ids.spendRecord(acc.turnId, spend.seq),
        actor: "runtime",
        issuedAt: clock.now(),
        body: { type: "agent.spend.record", payload: { agentId: acc.agentId, turnId: acc.turnId, spend } },
      });
      if (acc.complete) accs.delete(acc.turnId);
    });
    return acc.chain;
  }

  /** 按 5 秒一次排提交。 */
  function scheduleAcc(acc: TurnAcc): void {
    if (!running || acc.timer !== null) return;
    const now = clock.nowMs();
    const wait = acc.lastSubmitAt === null ? 0 : acc.lastSubmitAt + SPEND_THROTTLE_MS - now;
    if (wait <= 0) {
      void submitAcc(acc, false);
      return;
    }
    acc.timer = scheduler.setTimeout(() => {
      acc.timer = null;
      if (running) void submitAcc(acc, false);
    }, clampDelay(wait));
  }

  function onUsage(e: ProxyUsageEvent): void {
    if (!running || e.binding.owner !== "agent") return;
    const turn = turnFor(e.binding.agentId);
    if (!turn) return;
    const acc = accFor(turn);
    if (acc.complete) return;
    acc.requests += 1;
    acc.inputTokens += e.tokens.inputTokens;
    acc.outputTokens += e.tokens.outputTokens;
    acc.cacheReadTokens += e.tokens.cacheReadTokens;
    acc.cacheWriteTokens += e.tokens.cacheWriteTokens;
    acc.cacheWrite1hTokens += e.tokens.cacheWrite1hTokens;
    // 单价未知的请求不算钱（6.8），但记下模型：同一轮里有单价的照常计入上限，没单价的通知你（审查 C-MONEY-3）。
    acc.costUsd = addCost(acc.costUsd, e.costUsd);
    if (e.costUsd === null && e.usage.model) acc.unpriced.add(e.usage.model);
    acc.model = e.usage.model ?? acc.model;
    acc.priceRef = e.priceRef ?? acc.priceRef;
    acc.dirty = true;
    // 这一轮已经结束了（回应比轮次结束晚到）：直接按结束记。
    if (ENDED.has(turn.status)) void submitAcc(acc, true);
    else scheduleAcc(acc);
  }

  /** 没走代理的 Agent 一轮结束时：按自报的累计花费的差值记（m5-spec 6.1、6.2）。 */
  function reportedSpend(turn: AgentTurn): AgentSpend | null {
    const a = store.get("agents", turn.agentId);
    if (!a || a.costUsd === null) return null;
    if (!reportedAtStart.has(turn.id)) return null;
    const start = reportedAtStart.get(turn.id) ?? null;
    const rt = store.get("agentRuntimes", a.runtimeId);
    if (!rt) return null;
    // 服务器上的 Claude（m7-spec 8.2）：条目的 claude 为 null，看驱动从初始化消息读出的认证来源（随 session.updated 来）：
    // 订阅 unmetered、API 密钥 agent_reported、读不出来（或者老驱动没给）unknown_auth。不经 /p/（D-355）。
    const remoteSource: SpendSource | null = rt.kind === "claude" && rt.machineId ? (agentSources.get(turn.agentId)?.source ?? "unknown_auth") : null;
    const subscription =
      remoteSource !== null
        ? remoteSource !== "agent_reported"
        : (rt.kind === "claude" && rt.claude?.auth === "subscription") || (rt.kind === "antigravity" && rt.antigravity?.auth === "oauth");
    const proxied = remoteSource === null && !!rt.modelApi?.useProxy && !subscription;
    // 走代理的以代理读到的为准；代理没读到（没请求、读不出）的不拿自报的补，免得两份都算。
    // 内置轻量助手（D-357）在平台内按 pi-ai 用量直接记 measured，不从 a.costUsd 差值推。
    if (proxied || rt.kind === "codex" || rt.kind === "builtin" || rt.kind === "antigravity") return null;
    // 会话重开后累计值从零算：比开始时小的，整个当作这一轮的。
    const delta = start === null || a.costUsd < start ? a.costUsd : a.costUsd - start;
    if (!(delta > 0)) return null;
    return {
      seq: (turn.spend?.seq ?? 0) + 1,
      requests: 0,
      inputTokens: 0,
      outputTokens: 0,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      cacheWrite1hTokens: 0,
      model: a.model,
      costUsd: subscription ? null : delta,
      source: remoteSource ?? (subscription ? "unmetered" : "agent_reported"),
      priceRef: null,
      complete: true,
    };
  }

  function noteAgentEvent(agentId: string, generation: number, ev: AgentEvent): void {
    if (!running) return;
    if (ev.type === "session.updated") {
      // 新一代会话没读出来源（老驱动）就不再用上一代的。
      if (ev.status === "ready") {
        if (ev.costSource) agentSources.set(agentId, { generation, source: ev.costSource, model: ev.model });
        else agentSources.delete(agentId);
      }
      return;
    }
    if (ev.type !== "usage.updated" || !ev.sample) return;
    const cur = agentSources.get(agentId);
    if (!cur || cur.generation !== generation) return;
    const s = ev.sample;
    const acc = samples.get(s.turnId) ?? { requests: 0, inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 };
    acc.requests += 1;
    acc.inputTokens += s.inputTokens;
    acc.outputTokens += s.outputTokens;
    acc.cacheReadTokens += s.cacheReadTokens;
    acc.cacheWriteTokens += s.cacheWriteTokens;
    samples.set(s.turnId, acc);
  }

  /**
   * Codex Agent 一轮结束时（m5-spec 2.15 的表）：来源是驱动读出来的；token 是这一轮的采样之和。token_estimate 按目录单价算
   * （条目填了单价的优先，查不到记 null，核心发 price_unknown）；unmetered、unknown_auth 只记 token，美元数由核心置空。
   * Codex 报的缓存写入没有 1 小时的，按 5 分钟的算。
   */
  function codexSpend(turn: AgentTurn): AgentSpend | null {
    const info = agentSources.get(turn.agentId);
    if (!info) return null;
    const a = store.get("agents", turn.agentId);
    const rt = a ? store.get("agentRuntimes", a.runtimeId) : null;
    if (!a || !rt || (rt.kind !== "codex" && rt.kind !== "antigravity")) return null;
    const s = samples.get(turn.id);
    const tokens = {
      inputTokens: s?.inputTokens ?? 0,
      outputTokens: s?.outputTokens ?? 0,
      cacheReadTokens: s?.cacheReadTokens ?? 0,
      cacheWriteTokens: s?.cacheWriteTokens ?? 0,
      cacheWrite1hTokens: 0,
    };
    const model = info.model ?? a.model;
    const choice = info.source === "token_estimate" ? choosePrice(rt, model) : null;
    return {
      seq: (turn.spend?.seq ?? 0) + 1,
      requests: s?.requests ?? 0,
      ...tokens,
      model,
      costUsd: choice ? costOf(tokens, choice.price) : null,
      source: info.source,
      priceRef: choice?.ref ?? null,
      complete: true,
    };
  }

  function onTurn(turn: AgentTurn): void {
    if (turn.status === "running") {
      if (!reportedAtStart.has(turn.id)) reportedAtStart.set(turn.id, store.get("agents", turn.agentId)?.costUsd ?? null);
      return;
    }
    if (!ENDED.has(turn.status)) return;
    const acc = accs.get(turn.id);
    if (acc) {
      void submitAcc(acc, true);
    } else if (!turn.spend?.complete) {
      const spend = turn.spend && turn.spend.source === "proxy_estimate" ? null : (codexSpend(turn) ?? reportedSpend(turn));
      if (spend) {
        void submit({
          commandId: ids.spendRecord(turn.id, spend.seq),
          actor: "runtime",
          issuedAt: clock.now(),
          body: { type: "agent.spend.record", payload: { agentId: turn.agentId, turnId: turn.id, spend } },
        });
      }
    }
    reportedAtStart.delete(turn.id);
    samples.delete(turn.id);
  }

  // ---------- 到上限时暂停空闲的 Dot（m5-spec 6.5） ----------

  function pauseCommand(dot: Dot, reason: string, period: string | null): Command {
    // 同一个 Dot、同一个状态（updatedAt）、同一个周期只提交一次：重复检查、重启后再查都去重；恢复后再到上限是新的编号。
    const stamp = Date.parse(dot.updatedAt);
    return {
      commandId: ids.dotPause(`budget:${dot.id}:${period ?? "none"}:${Number.isNaN(stamp) ? 0 : stamp}`),
      actor: "runtime",
      issuedAt: clock.now(),
      body: { type: "dot.pause", payload: { dotId: dot.id, reason: reason as "daily_cost", dotTurnId: null, period } },
    } as Command;
  }

  /**
   * 空闲、有计量、到了上限、而且上限正挡着它的东西的 Dot，提交 dot.pause（"挡住"和"暂停并通知你"成对，照第三轮审查 core-cap-1）。
   * 挡着的东西：刚记下花费的 Agent（跨过上限时被打断，下一轮排队），或者因 cost_cap 排队的 Agent。
   * 排着的信息搜集由 Dot 的运行时查（里程碑 2 起就有），这里不重复。没挡着什么的不暂停：下一次模型请求前查到再暂停（和里程碑 4 一样）。
   */
  async function checkDots(): Promise<void> {
    const triggered = new Set(spendTriggered);
    spendTriggered.clear();
    const settings = deps.settings();
    const nowMs = clock.nowMs();
    for (const dot of store.find("dots", { status: "idle" })) {
      if (!anyCapConfigured(settings, dot) || !dotMetered(store, dot)) continue;
      if (!triggered.has(dot.id) && store.count("agents", { dotId: dot.id, status: "queued", queuedReason: "cost_cap" }) === 0) continue;
      const hit = capStatus(store, dot.id, nowMs);
      if (!hit) continue;
      await submit(pauseCommand(dot, hit.reason, hit.period));
    }
  }

  /** 查一遍（合并并发的检查：正在查时再要求查，查完再查一次）。 */
  function checkIdleDots(): Promise<void> {
    if (!running) return Promise.resolve();
    if (checking) {
      recheck = true;
      return checking;
    }
    checking = (async () => {
      try {
        do {
          recheck = false;
          await checkDots();
        } while (recheck && running);
      } catch (e) {
        logger.warn("花费记账：查上限失败", { error: errorMessage(e) });
      } finally {
        checking = null;
      }
    })();
    return checking;
  }

  // ---------- 代理的挡板（m5-spec 4.11、6.5） ----------

  function gate(b: ProxyOwnerBinding): ProxyRejection | null {
    if (b.owner !== "dot") return null;
    const dot = store.get("dots", b.dotId);
    if (!dot) return null;
    if (!anyCapConfigured(deps.settings(), dot)) return null;
    const extraUsd = modelProxy.unrecordedDotCost(b.dotId, b.dotSessionId);
    const hit = capStatus(store, dot.id, clock.nowMs(), { extraUsd });
    if (!hit) return null;
    const what = hit.scope === "total" ? "平台总的" : `Dot「${dot.name}」`;
    const word = hit.periodKind === "daily" ? "今天" : "这个月";
    return budgetCapRejection(`${what}${word}的花费到了上限（已花 ${usd(hit.spentUsd)}，上限 ${usd(hit.limitUsd)}），OpenDots 暂停了模型请求。不要重试，结束这一轮。`);
  }

  // ---------- 事件 ----------

  function onEvent(ev: StoredEvent): void {
    if (!running) return;
    const e = ev.body;
    try {
      switch (e.type) {
        case "agent_turn.updated": {
          const turn = e.payload;
          onTurn(turn);
          // 刚记下的、有美元数的花费（agent.spend.record 的事件）：这个 Dot 派出的 Agent 可能正被上限打断、挡住，查一次。
          if (ev.commandId?.startsWith("cmd:spend:") && turn.dotId && turn.spend?.costUsd != null && anyCapConfigured(deps.settings(), store.get("dots", turn.dotId))) {
            spendTriggered.add(turn.dotId);
            void checkIdleDots();
          }
          return;
        }
        case "agent.updated":
          // 因花费上限排队的 Agent（cost_cap）：这个 Dot 空闲、到了上限就暂停。
          if (e.payload.queuedReason === "cost_cap" && e.payload.dotId) void checkIdleDots();
          return;
        case "settings.updated":
          void checkIdleDots();
          return;
        case "dot.turn.updated": {
          const t: DotTurn = e.payload;
          modelProxy.markDotSessionRecorded(t.dotId, t.sessionId);
          return;
        }
        case "dot_session.ended": {
          const s = e.payload;
          proxyTokens.revokeOwner({ owner: "dot", dotId: s.dotId, dotSessionId: s.id });
          modelProxy.forgetDotSession(s.dotId, s.id);
          return;
        }
        default:
          return;
      }
    } catch (err) {
      logger.warn("花费记账：处理事件失败", { type: e.type, error: errorMessage(err) });
    }
  }

  return {
    async start() {
      if (running) return;
      running = true;
      // Codex Agent 的 token_estimate 按模型目录查单价：目录先加载着（代理的 start() 也加载，只加载一次）。
      void loadCatalog().catch(() => null);
      offs.push(modelProxy.onUsageEvent(onUsage));
      offs.push(modelProxy.addGate(gate));
      offs.push(bus.subscribe(onEvent));
      // 启动对齐（m5-spec 6.9）：每个设了上限的空闲 Dot 查一次，到了就暂停。
      await checkIdleDots();
    },
    async stop(o = {}) {
      if (!running) return;
      for (const off of offs.splice(0)) off();
      for (const acc of accs.values()) {
        if (acc.timer !== null) scheduler.clearTimeout(acc.timer);
        acc.timer = null;
      }
      if (!o.crash) {
        // 正常关闭：还没提交的用量提交了（这一轮没结束，complete 为 false）。
        await Promise.all([...accs.values()].map((acc) => submitAcc(acc, false)));
      }
      running = false;
      await checking?.catch(() => {});
      accs.clear();
      reportedAtStart.clear();
      agentSources.clear();
      samples.clear();
      spendTriggered.clear();
    },
    async flush() {
      await Promise.all([...accs.values()].map((acc) => submitAcc(acc, false)));
    },
    checkIdleDots: () => checkIdleDots(),
    noteAgentEvent,
  };
}
