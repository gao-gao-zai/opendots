// SPDX-License-Identifier: GPL-3.0-or-later
// 花费的记账（m5-spec 第 6 节）：代理按 owner 记下的用量换成 agent.spend.record、单价未知的提醒（price_unknown）、
// 有计量的 Agent 到上限时的处理。C 块的文件；骨架只留工厂函数，app.ts 已经接好（在代理起来之后启动）。
// 定时任务到点、周期翻过走看门狗（watchdog/rules.ts），不在这里。
import { idleService, type BlockDeps, type BlockService } from "../wiring.ts";

export type SpendService = BlockService;

export function createSpendService(_deps: BlockDeps): SpendService {
  // C 块实现。
  return idleService();
}
