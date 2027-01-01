// SPDX-License-Identifier: GPL-3.0-or-later
// 决策函数入口（m1-spec 5.1）：decide(state, command) → { events, effects, cancelEffects }。纯函数。
import { CommandRejected, type Command, type CommandType, type CommandOf } from "@opendots/contracts";
import { Draft, type DecideContext, type DecideOutput } from "./draft.ts";
import type { StateView } from "./state.ts";
import { HANDLERS } from "./handlers/index.ts";
import { guardManagedCommand } from "./handlers/goals.ts";
import { rememberStoppedTurns } from "./managed-repair.ts";
import { schedule } from "./schedule.ts";
import { reconcileTaskDuties } from "./task-duties.ts";
import { queuePendingApprovalReviews } from "./approval-review.ts";
import { callerDot } from "./handlers/helpers.ts";
import { checkClientCommand } from "./handlers/api-token.ts";
import { holdNoSandboxSpawns, holdUnapprovedSpawns } from "./handlers/agent.ts";
import { MACHINE_USER_COMMANDS } from "./handlers/machine.ts";

// 外部程序的令牌：server 的认证、看门狗规则和决策函数按同一套判断（core 的 index.ts 经这里导出）。
export { API_TOKEN_EXPIRING_LEAD_MS, API_TOKEN_EXPIRING_MIN_LIFETIME_MS, apiTokenUsable } from "./handlers/api-token.ts";

export type Handler<T extends CommandType> = (d: Draft, cmd: Command & { body: CommandOf<T> }) => void;
export type HandlerMap = { [T in CommandType]: Handler<T> };

/**
 * 只许你（actor=user）发的命令（m2-spec 3.2）。前八条是里程碑 2 定的；其余是 M1 里只由网页提交的命令，
 * 核过没有 actor=dot 或别的调用方之后加进来的。别的身份提交一律 forbidden，免得总 Dot 借它绕过 D-104、D-135。
 */
export const USER_ONLY_COMMANDS: ReadonlySet<CommandType> = new Set<CommandType>([
  "goal.approve_plan",
  "goal.create",
  "goal.extend",
  "goal.control",
  "work_order.review",
  "work_order.control",
  "work_order.dispatch",
  "work_order.merge",
  "work_order.reconcile_cost",
  "work_order.reassign",
  "skill.install",
  "skill.set_enabled",
  "model_profile.upsert",
  "model_profile.delete",
  "agent.create",
  "agent.environment.clean",
  "agent.handover",
  "agent.archive",
  "workspace.create",
  "info.stop",
  "dot.create",
  "dot.archive",
  "dot.update",
  "settings.update",
  // M1 的命令
  "project.create",
  "project.update",
  "command_config.propose",
  "dot.resume",
  "dot.retry",
  "dot.session.start_new",
  "dot.message.send",
  "agent.interrupt",
  "agent.reopen",
  "workspace.remove",
  "workspace.reinit",
  "notification.read",
  "secret.put",
  "secret.delete",
  "secret.purge_leak",
  "codex.windows_sandbox.setup",
  // 里程碑 3：一键撤销只许你发（m3-spec 3.6）
  "memory.revert",
  // 里程碑 4（m4-spec 13.1）：条目只有你能建、改、删、装。runtime.probe 平台也发（开会话失败时）。
  "runtime.create",
  "runtime.update",
  "runtime.delete",
  "runtime.install",
  // 没有沙箱时"不跑检查直接合并"（m4-spec 第 10 节）：Dot 不能代你点。
  "branch.merge.skip_checks",
  // 里程碑 5（m5-spec 13.1）：令牌只能在网页上管；调高任务单预算、直接建和改定时任务只有你（管理档令牌经 actor=client 另行核对）。
  "api_token.create",
  "api_token.update",
  "api_token.revoke",
  "work_order.set_budget",
  "schedule.create",
  "schedule.update",
  "schedule.pause",
  "schedule.resume",
  "schedule.delete",
  // 里程碑 6（m6-spec 4.7）：全局暂停、继续只有你能做（网页会话、托盘都是 actor=user）；外部程序令牌不能，Dot 不能。
  "platform.pause",
  "platform.resume",
  // 里程碑 7（m7-spec 12.2，D-352）：机器的登记、改、删、确认指纹和身份、连接、断开、放弃进程、装 SDK、重新探测、clone
  // 只有你在网页上能发；也不进 CLIENT_COMMAND_SCOPE，管理员令牌发不了。平台内部的四条另在处理函数里只认 actor=runtime。
  ...MACHINE_USER_COMMANDS,
]);

/**
 * Dot 能提交的命令（m2-spec 3.2 那张表里专业 Dot、总 Dot、两种都行的三行）。`actor=dot` 提交别的命令一律 forbidden：
 * 运行时只以 dot 身份提交工具调用（`server/src/dot/runtime.ts`），其余命令（看门狗、适配器、执行器回报等）冒充不了。
 * 按身份的核对（谁能发哪一条）在各处理函数里用 `requireRole` 做。
 */
export const DOT_COMMANDS: ReadonlySet<CommandType> = new Set<CommandType>([
  // 专业 Dot
  "workflow.propose",
  "workflow.advance",
  "workflow.cancel",
  "agent.spawn",
  "agent.message.send",
  "agent.stop",
  "request.respond",
  "request.cancel",
  "workspace.request",
  "work_order.open",
  "work_order.update",
  "plan.update",
  "branch.merge",
  // 总 Dot
  "work_order.create",
  "work_order.cancel",
  "dot.propose",
  // 两种都行
  "dot.mail.send",
  "info.start",
  "dot.ask_user",
  // 里程碑 3（m3-spec 8.2）：两种都行的记忆工具；user_profile.update 只有总 Dot（处理函数里按身份核对）
  "memory.create",
  "memory.update",
  "memory.delete",
  "user_profile.update",
  // 里程碑 5（m5-spec 7.3）：两种都行的 schedule_request（create、cancel）
  "schedule.request",
  "schedule.cancel",
]);

/**
 * 处理一条命令。拒绝时抛出 CommandRejected（只写回执，不产生事件）。
 * 被接受的命令至少产生一个事件，否则视为错误（5.1）。
 */
export function decide(view: StateView, cmd: Command, ctx: DecideContext): DecideOutput {
  const d = new Draft(view, ctx);
  let handled = cmd;
  // 外部程序（actor=client，m5-spec 5.4、5.6）：令牌、档位和字段级的限制都在 checkClientCommand 里核对，
  // 过了的照你发的处理（USER_ONLY_COMMANDS 不再挡）：处理函数看到的是 actor=user，发出方记在草稿上（d.viaClient），
  // 要区分外部程序的处理函数（request.respond、agent.create、api_token.claim）看它。命令编号不变，事件和回执里仍带令牌编号。
  if (cmd.actor === "client") {
    const token = checkClientCommand(d, cmd);
    d.viaClient = { tokenId: token.id, name: token.name };
    handled = { ...cmd, actor: "user" };
  } else if (cmd.actor !== "user" && USER_ONLY_COMMANDS.has(cmd.body.type) &&
      !(cmd.actor === "runtime" && cmd.body.type === "work_order.control" && cmd.body.payload.action === "record_recovery_wait")) reject("forbidden", "这条命令只能由用户发");
  if (cmd.actor === "dot" && !DOT_COMMANDS.has(cmd.body.type)) reject("forbidden", "Dot 不能提交这条命令");
  // actor=dot 的命令先认准调用方（m2-spec 3.2）：命令编号里的会话、载荷里的 dotId。处理函数里要用调用方时再调一次，结果一样。
  // 放在这里，还没实现的命令（占位）和以后新加的命令也都先过这一关。
  if (cmd.actor === "dot") callerDot(d, cmd);
  guardManagedCommand(d, handled);
  const h = HANDLERS[cmd.body.type] as Handler<CommandType>;
  h(d, handled as Command & { body: CommandOf<CommandType> });
  // 排队判断（schedule）不是这条命令的话：它新建的投递不算外部程序发的。
  d.viaClient = null;
  // Rebuilding a missing owner notification cannot be a trigger for any
  // queued delivery, agent, approval review, or other external effect.
  if (cmd.body.type === "coordination.recheck") {
    if (d.eventCount === 0) throw new Error("协调复查没有产生提醒变更");
    return { ...d.output(), scheduling: d.scheduling };
  }
  rememberStoppedTurns(d);
  // 没有沙箱的服务器上还没开始的 Codex（m7-spec 8.3）：不是完全访问的转为 failed，完全访问的要有写明风险、你批过的卡片。
  holdNoSandboxSpawns(d);
  // 要批准而还没批过的 Agent 又要开始干活：重新排队等你批（m5-spec 5.6），排队判断不会去启动它。
  holdUnapprovedSpawns(d);
  queuePendingApprovalReviews(d);
  // 每条命令之后都检查一遍排队的 Agent、存着的消息和待送答案（5.1）。
  schedule(d);
  reconcileTaskDuties(d);
  // 结果可以是函数：等 schedule 跑完再取，返回的是排队判断之后的状态。
  if (typeof d.result === "function") d.result = (d.result as () => unknown)();
  if (d.eventCount === 0) throw new Error(`命令 ${cmd.body.type} 被接受但没有产生事件`);
  return { ...d.output(), scheduling: d.scheduling };
}

export function reject(code: CommandRejected["code"], message: string, details?: unknown): never {
  throw new CommandRejected(code, message, details);
}
