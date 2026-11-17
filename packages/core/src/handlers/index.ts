// SPDX-License-Identifier: GPL-3.0-or-later
// 所有命令的处理函数（5.3）。缺了哪一种，类型检查就过不了。
import type { HandlerMap } from "../decide.ts";
import { agentHandlers } from "./agent.ts";
import { compactionHandlers } from "./compaction.ts";
import { dotHandlers } from "./dot.ts";
import { dotMailHandlers } from "./dotmail.ts";
import { infoHandlers } from "./info.ts";
import { ingestHandlers } from "./ingest.ts";
import { memoryHandlers } from "./memory.ts";
import { processHandlers } from "./process.ts";
import { projectHandlers } from "./project.ts";
import { reconcileHandlers } from "./reconcile.ts";
import { requestHandlers } from "./request.ts";
import { resultHandlers } from "./results.ts";
import { runtimeHandlers } from "./runtime.ts";
import { watchdogHandlers } from "./watchdog.ts";
import { workOrderHandlers } from "./workorder.ts";
import { workspaceHandlers } from "./workspace.ts";

export const HANDLERS: HandlerMap = {
  ...projectHandlers,
  ...dotHandlers,
  ...workOrderHandlers,
  ...workspaceHandlers,
  ...agentHandlers,
  ...ingestHandlers,
  ...requestHandlers,
  ...resultHandlers,
  ...processHandlers,
  ...watchdogHandlers,
  ...reconcileHandlers,
  // 里程碑 2（m2-spec 第 10 节）：占位处理函数放在各块自己的文件里，这里之后不用再改。
  ...dotMailHandlers,
  ...infoHandlers,
  // 里程碑 3（m3-spec 第 11 节）：同样先放占位，A 块填 memory.ts，D 块填 compaction.ts。
  ...memoryHandlers,
  ...compactionHandlers,
  // 里程碑 4（m4-spec 13.1）：外部智能体条目，先放占位，A 块填 runtime.ts。
  ...runtimeHandlers,
};
