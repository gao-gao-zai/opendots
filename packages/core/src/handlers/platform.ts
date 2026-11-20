// SPDX-License-Identifier: GPL-3.0-or-later
// 全局暂停、继续（m6-spec 4.7）：platform.pause、platform.resume，各是一个决策函数一次提交（不变量 10）。
// C 块的文件；骨架只留入口，调到就拒绝（invalid_state），不产生事件。
//
// TODO(C 块) platform.pause：
//   1. 每个没暂停的 Dot 设成暂停、原因 platform，不发逐个 Dot 的通知（不走 dot.pause，AUTO_PAUSE_TEXT 的 platform 只是兜底）；
//      已经因别的原因暂停的不动。
//   2. 每个正在跑一轮的 Agent 走平台的打断：照 budget.ts 的 interruptMeteredAgent（记 interruptRequested、产生 agent.interrupt 效果），
//      不看计量和 budget.interruptMetered，不写"你中断了"（不走 agent.ts 的 userActedOnAgent）。
//   3. 正在跑的信息搜集停下：和你点停止同一条路（info.ts 的 stopTask，stopRequestedBy 是 platform）。
//   4. emit platform.paused {since: d.now, by: payload.via}；已经暂停着的再发一次不改标记。
//   5. schedule.ts 的挡点（和 costBlocker 同一处）：d.platformState("paused") 不为 null 时排队原因 platform_paused；
//      startInfoTasks 本来就跳过暂停着的 Dot。
// TODO(C 块) platform.resume：只恢复原因是 platform 的 Dot；emit platform.resumed {at: d.now, by: payload.via}（标记清成 null）；
//   排队的 Agent 由 schedule 按先来先到启动；被打断的 Agent 不自动续跑，停下的信息搜集不重跑。没暂停时怎么回由 C 块定。
// 权限：只有 actor=user（decide.ts 的 USER_ONLY_COMMANDS），外部程序令牌不在 CLIENT_COMMAND_SCOPE 里；HTTP 路由的 tokenScope 是 web。
import type { HandlerMap } from "../decide.ts";
import { reject } from "./helpers.ts";

type H = Pick<HandlerMap, "platform.pause" | "platform.resume">;

const todo = (what: string) => (): never => reject("invalid_state", `${what} 还没有实现（C 块，core/src/handlers/platform.ts）`);

export const platformHandlers: H = {
  "platform.pause": todo("全局暂停"),
  "platform.resume": todo("全局继续"),
};
