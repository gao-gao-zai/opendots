// SPDX-License-Identifier: GPL-3.0-or-later
// Agent 的花费落盘（m5-spec 6.1、6.2）：agent.spend.record 把这一轮的用量和花费写进 AgentTurn.spend（seq 只增），
// 跨过上限时暂停 Dot、打断有计量的 Agent。C 块的文件；骨架只留入口。
import type { HandlerMap } from "../decide.ts";
import { notImplemented } from "./helpers.ts";

type H = Pick<HandlerMap, "agent.spend.record">;

export const spendHandlers: H = {
  "agent.spend.record"() {
    notImplemented("agent.spend.record（C 块，core/src/handlers/spend.ts）");
  },
};
