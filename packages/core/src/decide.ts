// SPDX-License-Identifier: GPL-3.0-or-later
// 决策函数入口（m1-spec 5.1）：decide(state, command) → { events, effects, cancelEffects }。纯函数。
import { CommandRejected, type Command, type CommandType, type CommandOf } from "@opendots/contracts";
import { Draft, type DecideContext, type DecideOutput } from "./draft.ts";
import type { StateView } from "./state.ts";
import { HANDLERS } from "./handlers/index.ts";
import { schedule } from "./schedule.ts";

export type Handler<T extends CommandType> = (d: Draft, cmd: Command & { body: CommandOf<T> }) => void;
export type HandlerMap = { [T in CommandType]: Handler<T> };

/**
 * 只许你（actor=user）发的命令（m2-spec 3.2）。前八条是里程碑 2 定的；其余是 M1 里只由网页提交的命令，
 * 核过没有 actor=dot 或别的调用方之后加进来的。别的身份提交一律 forbidden，免得总 Dot 借它绕过 D-104、D-135。
 */
export const USER_ONLY_COMMANDS: ReadonlySet<CommandType> = new Set<CommandType>([
  "agent.create",
  "agent.handover",
  "agent.archive",
  "workspace.create",
  "info.stop",
  "dot.create",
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
]);

/**
 * 处理一条命令。拒绝时抛出 CommandRejected（只写回执，不产生事件）。
 * 被接受的命令至少产生一个事件，否则视为错误（5.1）。
 */
export function decide(view: StateView, cmd: Command, ctx: DecideContext): DecideOutput {
  if (cmd.actor !== "user" && USER_ONLY_COMMANDS.has(cmd.body.type)) reject("forbidden", "这条命令只能由用户发");
  const d = new Draft(view, ctx);
  const h = HANDLERS[cmd.body.type] as Handler<CommandType>;
  h(d, cmd as Command & { body: CommandOf<CommandType> });
  // 每条命令之后都检查一遍排队的 Agent、存着的消息和待送答案（5.1）。
  schedule(d);
  // 结果可以是函数：等 schedule 跑完再取，返回的是排队判断之后的状态。
  if (typeof d.result === "function") d.result = (d.result as () => unknown)();
  if (d.eventCount === 0) throw new Error(`命令 ${cmd.body.type} 被接受但没有产生事件`);
  return d.output();
}

export function reject(code: CommandRejected["code"], message: string, details?: unknown): never {
  throw new CommandRejected(code, message, details);
}
