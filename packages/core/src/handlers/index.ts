// SPDX-License-Identifier: GPL-3.0-or-later
// 所有命令的处理函数（5.3）。缺了哪一种，类型检查就过不了。
import type { HandlerMap } from "../decide.ts";
import { workflowHandlers } from "./workflow.ts";
import { skillsModelHandlers } from "./skills-models.ts";
import { agentHandlers } from "./agent.ts";
import { approvalReviewHandlers } from "./approval-review.ts";
import { apiTokenHandlers } from "./api-token.ts";
import { autostartHandlers } from "./autostart.ts";
import { budgetHandlers } from "./budget.ts";
import { compactionHandlers } from "./compaction.ts";
import { dataDirHandlers } from "./data-dir.ts";
import { dotHandlers } from "./dot.ts";
import { dotMailHandlers } from "./dotmail.ts";
import { infoHandlers } from "./info.ts";
import { installHandlers } from "./install.ts";
import { machineHandlers } from "./machine.ts";
import { ingestHandlers } from "./ingest.ts";
import { memoryHandlers } from "./memory.ts";
import { platformHandlers } from "./platform.ts";
import { processHandlers } from "./process.ts";
import { projectHandlers } from "./project.ts";
import { reconcileHandlers } from "./reconcile.ts";
import { requestHandlers } from "./request.ts";
import { resultHandlers } from "./results.ts";
import { runtimeHandlers } from "./runtime.ts";
import { scheduledTaskHandlers } from "./scheduled-task.ts";
import { spendHandlers } from "./spend.ts";
import { vaultHandlers } from "./vault.ts";
import { watchdogHandlers } from "./watchdog.ts";
import { workOrderHandlers } from "./workorder.ts";
import { goalHandlers } from "./goals.ts";
import { coordinationRuntimeHandlers } from "./coordination-runtime.ts";
import { planApprovalHandlers } from "./plan-approval.ts";
import { coordinationHandlers } from "./goal-coordination.ts";
import { workspaceHandlers } from "./workspace.ts";

export const HANDLERS: HandlerMap = {
  ...coordinationRuntimeHandlers,
  ...planApprovalHandlers,
  ...goalHandlers,
  ...coordinationHandlers,
  ...approvalReviewHandlers,
  ...skillsModelHandlers,
  ...workflowHandlers,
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
  // 里程碑 5（m5-spec 第 14 节"文件冲突"）：先放占位，C 块填 spend.ts、budget.ts、scheduled-task.ts，D 块填 api-token.ts，
  // E 块填 vault.ts、data-dir.ts。Dot 的大脑相关命令（dot.session.bind、dot.session.usage、dot.compaction.native_completed）
  // 在 A 块的 dot.ts、compaction.ts 里。
  ...spendHandlers,
  ...budgetHandlers,
  ...scheduledTaskHandlers,
  ...apiTokenHandlers,
  ...vaultHandlers,
  ...dataDirHandlers,
  // 里程碑 6（m6-spec 第 12 节"文件冲突"）：全局暂停先放占位，C 块填 platform.ts。这个文件只有 S 块改。
  ...platformHandlers,
  // 里程碑 6 B 块（m6-spec 4.9 第 2 点）：换了安装位置的提醒。
  ...installHandlers,
  // 里程碑 6 E 块（m6-spec 6.5）：免安装版挪了位置，自启改成指向这一份的提醒。
  ...autostartHandlers,
  // 里程碑 7（m7-spec 12.2）：机器的命令，先放占位，K3、K4、L1 块填 machine.ts。
  ...machineHandlers,
};
