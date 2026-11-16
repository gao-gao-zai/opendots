// SPDX-License-Identifier: GPL-3.0-or-later
// 块 F 测试用的里程碑 2 实体：任务单、Dot 之间的消息、信息搜集任务、会话、层级图。
// 用 contracts 的 schema 补默认值（只在测试里引 contracts 的值）。
import { DotMail, DotSession, InfoTask, WorkOrder, emptyInfoUsage, emptyWorkOrderRefs } from "@opendots/contracts";
import type { DotHierarchy, HierarchyDot, InfoLogEntry } from "@opendots/contracts";

const AT = "2026-11-15T10:00:00.000Z";

export function workOrder(over: Partial<WorkOrder> = {}): WorkOrder {
  return WorkOrder.parse({
    id: "wo_1",
    dotId: "dot_1",
    title: "修登录页",
    description: "登录按钮点了没反应",
    status: "working",
    plan: [],
    progress: null,
    inputRequired: null,
    result: null,
    createdAt: AT,
    updatedAt: AT,
    ...over,
  });
}

export function dotMail(over: Partial<DotMail> = {}): DotMail {
  return DotMail.parse({
    id: "dm_1",
    fromDotId: "dot_1",
    toDotId: "dot_2",
    kind: "help",
    workOrderId: null,
    replyToMailId: null,
    depth: 0,
    title: "接口怎么调",
    body: "登录接口返回 500",
    decisionsNeeded: [],
    refs: emptyWorkOrderRefs(),
    forwardedReports: [],
    deliveryId: "dlv_1",
    createdAt: AT,
    ...over,
  });
}

export function infoTask(over: Partial<InfoTask> = {}): InfoTask {
  return InfoTask.parse({
    id: "info_1",
    dotId: "dot_1",
    workOrderId: null,
    mode: "web",
    question: "X 是哪年发布的",
    scope: { roots: [], workspaceIds: [], paths: [] },
    status: "running",
    approvalRequestId: null,
    model: { provider: "anthropic", modelId: "claude-mini", reasoning: null, baseUrl: null, apiKeySecret: null, contextWindow: null },
    limits: {
      maxModelRequests: 20,
      maxToolCalls: 40,
      maxPages: 10,
      maxCharsRead: 200_000,
      maxInputTokens: 400_000,
      maxCostUsd: null,
      timeoutMin: 10,
      resultMaxChars: 8000,
      fetchMaxBytes: 2_000_000,
    },
    result: null,
    failure: null,
    usage: emptyInfoUsage(),
    dedupeKey: null,
    stopRequestedBy: null,
    logFile: null,
    createdAt: AT,
    updatedAt: AT,
    startedAt: AT,
    completedAt: null,
    ...over,
  });
}

export function dotSession(over: Partial<DotSession> = {}): DotSession {
  return DotSession.parse({
    id: "dss_2",
    dotId: "dot_1",
    status: "active",
    nonce: "n",
    systemPrompt: "",
    tools: [],
    startedAt: AT,
    endedAt: null,
    lastContextTokens: null,
    toolsetVersion: 2,
    ...over,
  });
}

export function hDot(over: Partial<HierarchyDot> = {}): HierarchyDot {
  return { id: "dot_1", name: "前端 Dot", role: "specialist", status: "idle", toolsetVersion: 2, workOrders: [], agents: [], ...over };
}

export function hierarchy(over: Partial<DotHierarchy> = {}): DotHierarchy {
  return {
    chief: hDot({ id: "dot_c", name: "总 Dot", role: "chief" }),
    specialists: [hDot()],
    unownedAgents: [],
    ...over,
  };
}

export function logEntry(over: Partial<InfoLogEntry> = {}): InfoLogEntry {
  return { seq: 1, at: AT, tool: "web_search", params: { query: "x" }, resultChars: 10, durationMs: 100, outbound: true, error: null, ...over };
}
