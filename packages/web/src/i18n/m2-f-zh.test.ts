// SPDX-License-Identifier: GPL-3.0-or-later
// 中文标签覆盖 contracts 里每个枚举值，没有多余的（块 F，m2-spec 8.2 的新枚举）。
import { describe, expect, it } from "vitest";
import {
  AgentPreset,
  AgentStatus,
  CheckRunStatus,
  CommandConfigKind,
  CommandConfigStatus,
  DeliveryKind,
  DeliverySource,
  DeliveryStatus,
  DotMailKind,
  DotPauseReason,
  DotRole,
  DotStatus,
  InfoFailureKind,
  InfoMode,
  InfoTaskStatus,
  ItemStatus,
  ItemType,
  MergeStatus,
  NotificationKind,
  PlanStepStatus,
  RequestKind,
  RequestStatus,
  ResponseCapability,
  SearchSourceConfig,
  SendMode,
  TurnEndKind,
  WindowsSandboxMode,
  WorkOrderOrigin,
  WorkOrderStatus,
  WorkOrderTrigger,
  WorkspaceKind,
  WorkspaceStatus,
} from "@opendots/contracts";
import * as zh from "./zh.ts";

const PAIRS: [string, Record<string, string>, readonly string[]][] = [
  ["dotStatus", zh.dotStatus, DotStatus.options],
  ["dotPauseReason", zh.dotPauseReason, DotPauseReason.options],
  ["dotRole", zh.dotRole, DotRole.options],
  ["workOrderStatus", zh.workOrderStatus, WorkOrderStatus.options],
  ["workOrderOrigin", zh.workOrderOrigin, WorkOrderOrigin.options],
  ["workOrderOriginShort", zh.workOrderOriginShort, WorkOrderOrigin.options],
  ["workOrderTrigger", zh.workOrderTrigger, WorkOrderTrigger.options],
  ["dotMailKind", zh.dotMailKind, DotMailKind.options],
  ["infoMode", zh.infoMode, InfoMode.options],
  ["infoTaskStatus", zh.infoTaskStatus, InfoTaskStatus.options],
  ["infoFailureKind", zh.infoFailureKind, InfoFailureKind.options],
  ["searchSourceKind", zh.searchSourceKind, SearchSourceConfig.shape.kind.options],
  ["infoSourceKind", zh.infoSourceKind, ["url", "file", "mcp"]],
  ["planStepStatus", zh.planStepStatus, PlanStepStatus.options],
  ["workspaceKind", zh.workspaceKind, WorkspaceKind.options],
  ["workspaceStatus", zh.workspaceStatus, WorkspaceStatus.options],
  ["agentStatus", zh.agentStatus, AgentStatus.options],
  ["preset", zh.preset, AgentPreset.options],
  ["presetMeaning", zh.presetMeaning, AgentPreset.options],
  ["turnEndKind", zh.turnEndKind, TurnEndKind.options],
  ["itemType", zh.itemType, ItemType.options],
  ["itemStatus", zh.itemStatus, ItemStatus.options],
  ["requestKind", zh.requestKind, RequestKind.options],
  ["requestStatus", zh.requestStatus, RequestStatus.options],
  ["responseCapability", zh.responseCapability, ResponseCapability.options],
  ["notificationKind", zh.notificationKind, NotificationKind.options],
  ["deliveryKind", zh.deliveryKind, DeliveryKind.options],
  ["deliverySource", zh.deliverySource, DeliverySource.options],
  ["deliveryStatus", zh.deliveryStatus, DeliveryStatus.options],
  ["commandConfigKind", zh.commandConfigKind, CommandConfigKind.options],
  ["commandConfigStatus", zh.commandConfigStatus, CommandConfigStatus.options],
  ["checkRunStatus", zh.checkRunStatus, CheckRunStatus.options],
  ["mergeStatus", zh.mergeStatus, MergeStatus.options],
  ["sendMode", zh.sendMode, SendMode.options],
  ["windowsSandboxMode", zh.windowsSandboxMode, WindowsSandboxMode.options],
];

describe("中文标签", () => {
  it.each(PAIRS)("%s 覆盖每个枚举值、没有多余的、都不为空", (_name, map, values) => {
    expect(Object.keys(map).sort()).toEqual([...values].sort());
    for (const v of values) expect(map[v]?.trim(), v).toBeTruthy();
  });

  it("信封条目在投递种类之外加了状态更新、完整状态板，以及查询工具结果里包起来的几种", () => {
    // server/src/dot/read-tools.ts：任务单里别的 Dot 写的段、引用的原单、信息搜集的出错原文；
    // agent_read 的 what（contracts/src/tools.ts）；workspace_read 的 workspace_<op>。
    const readTools = [
      "work_order_text",
      "work_order_origin",
      "info_failure",
      "messages",
      "timeline",
      "changes",
      "doc_diff",
      "report",
      ...["tree", "files", "branches", "log", "diffstat", "doc_toc", "doc_section"].map((op) => `workspace_${op}`),
    ];
    // 里程碑 3（m3-spec 8.4，core 的 ITEM_KINDS）：记忆索引、记忆全文，压缩的几种
    const m3 = ["memory_index", "memory", "compaction", "compaction_flush", "compaction_request", "compaction_summary", "earlier_user_message"];
    expect(Object.keys(zh.envelopeKind).sort()).toEqual([...DeliveryKind.options, "status_update", "status_board", ...readTools, ...m3].sort());
    for (const k of [...readTools, ...m3]) expect(zh.envelopeKind[k]?.trim(), k).toBeTruthy();
  });

  it("label 找不到时原样显示", () => {
    expect(zh.label(zh.workOrderStatus, "completed")).toBe(zh.workOrderStatus.completed);
    expect(zh.label(zh.workOrderStatus, "什么")).toBe("什么");
  });
});
