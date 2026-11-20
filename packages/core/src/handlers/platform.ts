// SPDX-License-Identifier: GPL-3.0-or-later
// 全局暂停、继续（m6-spec 4.7）：platform.pause、platform.resume，各是一个决策函数一次提交（不变量 10）。C 块的文件。
// 不拆成一串 dot.pause、agent.interrupt：中途崩溃会留下一半 Dot 暂停了、标记却没设上；agent.interrupt 会给 Dot 写"你中断了…"
// （agent.ts 的 userActedOnAgent），dot.pause 遇到不是 user 的原因会给每个 Dot 发一条"已自动暂停"（dot.ts 的 AUTO_PAUSE_TEXT）。
// 暂停期间的挡点（排队的 Agent 不启动、不发待发消息、不开新的一轮、不启动信息搜集）在 core/schedule.ts，不在这里。
// 权限：只有 actor=user（decide.ts 的 USER_ONLY_COMMANDS），外部程序令牌不在 CLIENT_COMMAND_SCOPE 里；HTTP 路由的 tokenScope 是 web。
import type { Agent, Dot, PlatformPause } from "@opendots/contracts";
import type { HandlerMap } from "../decide.ts";
import type { Draft } from "../draft.ts";
import { resumeStalledCompaction } from "./compaction.ts";
import { reject, setAgent } from "./helpers.ts";
import { stopInfoTasksForPlatformPause } from "./info.ts";
import { noteDotHealthChange } from "./workorder-health.ts";

type H = Pick<HandlerMap, "platform.pause" | "platform.resume">;

/**
 * 收尾时不再追问汇报的原因（追问是平台开的新一轮，暂停期间不开，m6-spec 4.7 第 5 点）。Dot 收到的"没有汇报"里写着它。
 * 收尾第 3 步（lifecycle.ts 的 advanceFinishing）走到时看标记：暂停那一刻在收尾的、平台的打断没成功照常结束的、
 * 你在暂停期间让它开的一轮，都在这一处判断。
 */
export const PLATFORM_PAUSE_FOLLOWUP_SKIPPED = "平台暂停了所有工作，没有追问汇报";

/** 全局暂停着就返回标记，没暂停是 null。草稿里这条命令刚写过的也算（Draft.platformState）。 */
export function platformPaused(d: Pick<Draft, "platformState">): PlatformPause | null {
  return d.platformState("paused");
}

/**
 * 你在全局暂停期间直接对这个 Agent 做了事（你发消息、你回答它的提问、你新建它，m6-spec 4.7 第 5 点"你在网页上直接对 Agent 的操作照常"）：
 * 记下这一次暂停的编号，排队判断（schedule.ts）放行一次。没暂停、标记没有编号时什么也不做。
 * 你点的中断不算（中断以后不该顺带把 Dot 排着的消息发出去）。
 */
export function markUserActedInPause(d: Draft, agentId: string): void {
  const id = platformPaused(d)?.pauseId;
  if (id) setAgent(d, agentId, { userActedInPause: id });
}

/** 这个 Agent 有没有这一次暂停里你直接做的事（编号相同才算；不比时间）。 */
export function userActedInThisPause(paused: PlatformPause, a: Pick<Agent, "userActedInPause">): boolean {
  return !!paused.pauseId && a.userActedInPause === paused.pauseId;
}

/** 全局暂停期间本该自动恢复的 Dot 原来是什么（Dot.platformHeldFrom）。 */
export type PlatformHeldFrom = NonNullable<Dot["platformHeldFrom"]>;

/**
 * 第 1 点：没暂停、正在工作的 Dot（idle、running）设成暂停，原因 platform。不走 dot.pause：不发逐个 Dot 的"已自动暂停"，
 * 也不告诉总 Dot"它手下的专业 Dot 暂停了"（noteDotHealthChange）：总 Dot 自己也暂停着，继续以后再收到"恢复正常"只是噪音，
 * 还会让它误以为要改派。已经因别的原因暂停的不动（你暂停的、花费上限、额度、失控保护、自带工具）。
 * 出错（error）、上下文满了（context_full）的本来就不跑，也不动：设成暂停的话，继续时会被当成正常的恢复成 idle，丢了要你处理的状态。
 */
function pauseDots(d: Draft): string[] {
  const out: string[] = [];
  for (const dot of d.find("dots", { status: ["idle", "running"] }, { orderBy: "createdAt" })) {
    d.update("dots", dot.id, { status: "paused", pauseReason: "platform", platformHeldFrom: null });
    out.push(dot.id);
  }
  return out;
}

/**
 * 第 2 点：平台的打断，照花费上限的写法（budget.ts 的 interruptMeteredAgent：记 interruptRequested、产生 agent.interrupt 效果），
 * 但不看计量和 budget.interruptMetered，所有在一轮里的 Agent 都打断；不写"你中断了"（不走 agent.ts 的 userActedOnAgent）。
 * 这一轮停下，会话留着；收尾照常，汇报照常投给 Dot（Dot 暂停着，继续以后再处理）。这一轮记下 interruptedBy=platform：
 * 以打断结束又没交汇报的，收尾时给 Dot 写一条平台的说明（lifecycle.ts 的 deliverTurnOutcome），继续以后由它决定续不续跑。
 * - running、waiting（等回答的也在一轮里，和 agent.interrupt 的条件一样）：会话在就发 agent.interrupt；
 * - starting（这一轮的 agent.start / ensure_session / send 已经排上了）：照样发，它和启动在同一个排队键（agent:<id>）上，
 *   执行器在启动之后才执行它，正好打断刚开始的这一轮；启动失败的，执行时找不到会话，什么也不做。
 *   不改成取消启动、退回排队：执行器提交后马上执行 agent.start，暂停时它多半已经在跑、取消不了；还排着的，
 *   消息那一轮的待发消息已经拼进这一轮的文字里退不回待发列表，简报那一轮要连带退轮次、进程代次和 Claude 预先定下的会话编号。
 *   打断刚开始的一轮只丢这一轮的开头，Dot 会收到上面那条说明。
 * - finishing（这一轮已经结束、在收尾）：不打断；收尾第 3 步看到暂停着就不追问（PLATFORM_PAUSE_FOLLOWUP_SKIPPED）。
 * 已经要求过打断的不再发（你点过的中断、上一次暂停发过的）。
 */
function interruptAgents(d: Draft): string[] {
  const out: string[] = [];
  for (const a of d.find("agents", { status: ["starting", "running", "waiting"] }, { orderBy: "createdAt" })) {
    if (!a.currentTurnId || a.interruptRequested) continue;
    setAgent(d, a.id, { interruptRequested: true });
    const turn = d.get("agentTurns", a.currentTurnId);
    if (turn && turn.interruptedBy !== "platform") d.put("agentTurns", { ...turn, interruptedBy: "platform" });
    if (a.sessionLoaded || a.status === "starting") d.effect({ type: "agent.interrupt", payload: { agentId: a.id, turnId: a.currentTurnId } });
    out.push(a.id);
  }
  return out;
}

/**
 * 全局暂停期间到了某个 Dot 的自动恢复（额度到点 dot.limit_resume_due、花费周期翻过 budget_period），或者把 Dot 改回 idle 的
 * 事做完了（压缩做完、换会话做完）：不恢复，改成因 platform 暂停，等 platform.resume 一起恢复（第 4.7 节"暂停期间平台不自己开始新的工作"）。
 * 不唤醒、不发"已自动恢复"。from 是原来的暂停原因或状态，记在 Dot.platformHeldFrom：总 Dot 之前收到过它"异常"的说明，
 * 继续时补发"恢复正常了"。返回是不是接管了：true 时调用方不再恢复、不唤醒。没暂停时什么也不做。
 */
export function holdAutoResumeForPlatformPause(d: Draft, dot: Pick<Dot, "id">, from: PlatformHeldFrom): boolean {
  if (!platformPaused(d)) return false;
  d.update("dots", dot.id, { status: "paused", pauseReason: "platform", pausedUntil: null, pausedPeriod: null, platformHeldFrom: from });
  return true;
}

export const platformHandlers: H = {
  /**
   * 暂停所有工作（m6-spec 4.7 第 1～4 点）：标记、Dot、Agent、信息搜集在同一条命令里，一次提交。
   * 已经暂停着再发一次：since、by 照旧，编号（pauseId）换成这条命令的，之前你在暂停期间做的、还没放行的事不再放行；
   * 暂停以后又跑起来的（你单独继续的 Dot、暂停期间你新建的 Dot、你直接让 Agent 开的一轮、那些 Dot 起的信息搜集）照常再暂停一遍——
   * 暂停是保险的那个方向，点几次都应该落到"全都停着"。
   */
  "platform.pause"(d, cmd) {
    const prev = platformPaused(d);
    // 每次点暂停都换编号（这条命令的编号）：第一次暂停之后你做的事，再点一次暂停以后不再放行。since、by 照旧，只给显示用。
    const paused: PlatformPause = prev ? { ...prev, pauseId: cmd.commandId } : { since: d.now, by: cmd.body.payload.via, pauseId: cmd.commandId };
    // 标记先记：后面的步骤（和这条命令之后的 schedule）读到的都是暂停着。
    d.emit({ type: "platform.paused", payload: paused });
    const dots = pauseDots(d);
    const agents = interruptAgents(d);
    const infoTasks = stopInfoTasksForPlatformPause(d);
    d.result = { paused, alreadyPaused: prev !== null, pausedDotIds: dots, interruptedAgentIds: agents, stoppedInfoTaskIds: infoTasks };
  },

  /**
   * 继续（m6-spec 4.7）：只恢复原因是 platform 的 Dot（唤醒，停在某个阶段的外部大脑压缩接着做）；你单独暂停的、花费上限暂停的、
   * 额度用完暂停的保持原样。清掉标记，排队的 Agent 由这条命令之后的 schedule 按先来先到启动；被打断的 Agent 不自动续跑
   * （等 Dot 处理汇报时决定），停下的信息搜集不重跑。
   * 没暂停时拒绝（invalid_state），不当作成功：决策函数被接受就得有事件，再记一条"继续了"会让托盘、网页以为刚继续过；
   * 和 dot.resume、schedule.resume 对没暂停的一样。
   */
  "platform.resume"(d, cmd) {
    if (!platformPaused(d)) reject("invalid_state", "平台没有暂停");
    d.emit({ type: "platform.resumed", payload: { at: d.now, by: cmd.body.payload.via } });
    const dots: string[] = [];
    for (const dot of d.find("dots", { status: "paused", pauseReason: "platform" }, { orderBy: "createdAt" })) {
      const after = d.update("dots", dot.id, { status: "idle", pauseReason: null, pausedUntil: null, pausedPeriod: null, platformHeldFrom: null });
      // 暂停期间本该自动恢复、被接管的（额度到点、花费周期翻过、压缩或换会话做完）：总 Dot 之前收到过"暂停了 / 出错了，可以改派"，
      // 补发"恢复正常了"。只因全局暂停而暂停的照旧不发（总 Dot 没收到过"暂停了"）。
      if (dot.platformHeldFrom) noteDotHealthChange(d, dot, after);
      d.effect({ type: "dot.wake", payload: { dotId: dot.id } });
      resumeStalledCompaction(d, dot.id);
      dots.push(dot.id);
    }
    d.result = { resumedDotIds: dots };
  },
};
