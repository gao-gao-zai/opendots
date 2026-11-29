// SPDX-License-Identifier: GPL-3.0-or-later
// E2 块的测试数据：在假宿主上直接摆出 Dot、项目、工作区、任务单、Agent、轮次、信息搜集任务、Dot 之间的消息（m2-spec 9.3）。
// 只给单元测试用，不经过别的块还没实现的命令。
import { upcastEntity } from "@opendots/core";
import type { Agent, AgentTurn, DotMail, DotRole, InfoTask, Project, Workspace, WorkOrder } from "@opendots/contracts";
import type { FakeHost } from "./fake-host.ts";

export interface DotFixture {
  name?: string;
  role?: DotRole;
  charter?: string;
  projectIds?: string[];
  /**
   * 当前会话的工具集版本：2 是新会话，1 是 M1 留下的旧会话（m2-spec 3.6）；null 不开会话（停在换会话中）。
   * 默认 2。
   */
  toolsetVersion?: number | null;
  contextWindow?: number | null;
}

/** 建一个 Dot，并（默认）给它开一个会话。假宿主不派发动作，不会真的去换会话。 */
export function addDot(host: FakeHost, f: DotFixture = {}): string {
  const saved = host.onEffect;
  host.onEffect = null;
  try {
    const out = host.run("dot.create", {
      name: f.name ?? "测试 Dot",
      charter: f.charter ?? "",
      model: { provider: "faux", modelId: "m", reasoning: null, baseUrl: null, apiKeySecret: null, contextWindow: f.contextWindow ?? null },
      projectIds: f.projectIds ?? [],
      role: f.role ?? "specialist",
    });
    if (out.status !== "accepted") throw new Error(out.message);
    const dotId = (out.result as { dotId: string }).dotId;
    const v = f.toolsetVersion === undefined ? 2 : f.toolsetVersion;
    if (v !== null) {
      const r = host.run(
        "dot.session.rotated",
        { dotId, oldSessionId: null, newSession: { nonce: "n0nce", systemPrompt: "s", tools: [], toolsetVersion: v } },
        "runtime",
      );
      if (r.status !== "accepted") throw new Error(r.message);
    }
    return dotId;
  } finally {
    host.onEffect = saved;
  }
}

export function addProject(host: FakeHost, f: Partial<Project> & { id: string }): Project {
  let out!: Project;
  host.mutate((d) => {
    out = d.put("projects", {
      name: f.id,
      machineId: null,
      rootPath: `/tmp/opendots-e2/${f.id}`,
      defaultBranch: "main",
      description: "",
      docRules: ["*.md"],
      copyIgnoredFiles: [],
      isGitRepo: true,
      createdAt: d.now,
      updatedAt: d.now,
      ...f,
    });
  });
  return out;
}

export function addWorkspace(host: FakeHost, f: Partial<Workspace> & { id: string; projectId: string }): Workspace {
  let out!: Workspace;
  host.mutate((d) => {
    out = d.put("workspaces", {
      machineId: null,
      path: `/tmp/opendots-e2/${f.id}`,
      kind: "project_root",
      status: "ready",
      branch: null,
      baseRef: null,
      shortName: null,
      workOrderId: null,
      mergeId: null,
      initFailReason: null,
      initCheckRunId: null,
      artifacts: [],
      createdAt: d.now,
      updatedAt: d.now,
      ...f,
    });
  });
  return out;
}

export function addWorkOrder(host: FakeHost, f: Partial<WorkOrder> & { id: string; dotId: string }): WorkOrder {
  let out!: WorkOrder;
  host.mutate((d) => {
    out = d.put(
      "workOrders",
      upcastEntity("workOrders", {
        origin: "user",
        title: `任务单 ${f.id}`,
        description: "",
        status: "working",
        plan: [],
        progress: null,
        inputRequired: null,
        result: null,
        createdAt: d.now,
        updatedAt: d.now,
        ...f,
      } as WorkOrder),
    );
  });
  return out;
}

export function updateWorkOrder(host: FakeHost, id: string, patch: Partial<WorkOrder>): void {
  host.mutate((d) => {
    d.update("workOrders", id, patch);
  });
}

export function addAgent(host: FakeHost, f: Partial<Agent> & { id: string; dotId: string | null }): Agent {
  let out!: Agent;
  host.mutate((d) => {
    out = d.put(
      "agents",
      upcastEntity("agents", {
        workOrderId: null,
        workspaceId: "ws_1",
        accountId: "acc_default",
        driver: "codex",
        status: "running",
        title: `Agent ${f.id}`,
        brief: "b",
        model: null,
        reasoningEffort: null,
        preset: "read_only",
        network: false,
        changeScope: null,
        allowSharedWrite: false,
        dedupeKey: null,
        nativeThreadId: null,
        generation: 1,
        sessionLoaded: true,
        startCommit: null,
        currentTurnId: null,
        turnCount: 1,
        briefSent: true,
        outbox: [],
        pendingAnswerRequestIds: [],
        queuedReason: null,
        spawnApprovalRequestId: null,
        queuedAt: null,
        pendingIntent: null,
        queuedFrom: null,
        finishing: null,
        interruptRequested: false,
        limited: null,
        stopping: null,
        stopReason: null,
        failReason: null,
        archivePending: false,
        usage: null,
        lastActivityAt: null,
        idleSince: null,
        version: 0,
        createdAt: d.now,
        updatedAt: d.now,
        createdBy: f.dotId === null ? "user" : "dot",
        takenOverAt: null,
        ...f,
      } as Agent),
    );
  });
  return out;
}

export function addTurn(host: FakeHost, f: Partial<AgentTurn> & { id: string; agentId: string; ordinal: number }): AgentTurn {
  let out!: AgentTurn;
  host.mutate((d) => {
    out = d.put(
      "agentTurns",
      upcastEntity("agentTurns", {
        kind: "brief",
        status: "completed",
        nativeTurnId: null,
        input: "做事",
        answerRequestIds: [],
        checkpointCommit: null,
        checkpointError: null,
        report: null,
        reportFile: null,
        scope: null,
        checkRunId: null,
        endKind: "completed",
        failure: null,
        lastAgentMessage: null,
        startedAt: d.now,
        completedAt: d.now,
        ...f,
      } as AgentTurn),
    );
  });
  return out;
}

export function addInfoTask(host: FakeHost, f: Partial<InfoTask> & { id: string; dotId: string }): InfoTask {
  let out!: InfoTask;
  host.mutate((d) => {
    out = d.put("infoTasks", {
      workOrderId: null,
      mode: "web",
      question: "查一下",
      scope: { roots: [], workspaceIds: [], paths: [] },
      status: "completed",
      approvalRequestId: null,
      model: { provider: "faux", modelId: "info", reasoning: null, baseUrl: null, apiKeySecret: null, contextWindow: null },
      limits: {
        maxModelRequests: 25,
        maxToolCalls: 50,
        maxPages: 20,
        maxCharsRead: 500_000,
        maxInputTokens: 1_500_000,
        maxCostUsd: null,
        timeoutMin: 10,
        resultMaxChars: 8000,
        fetchMaxBytes: 5_242_880,
      },
      result: null,
      failure: null,
      usage: { modelRequests: 1, toolCalls: 2, pagesFetched: 3, charsRead: 400, inputTokens: 10, outputTokens: 5, costUsd: 0.01 },
      dedupeKey: null,
      stopRequestedBy: null,
      logFile: null,
      createdAt: d.now,
      updatedAt: d.now,
      startedAt: d.now,
      completedAt: d.now,
      ...f,
    });
  });
  return out;
}

/** 一条 Dot 之间的消息（m2-spec 3.5）：假宿主的 dot.mail.send 不存消息，测试里直接摆。 */
export function addDotMail(host: FakeHost, f: Partial<DotMail> & { id: string; fromDotId: string; toDotId: string }): DotMail {
  let out!: DotMail;
  host.mutate((d) => {
    out = d.put("dotMails", {
      kind: "help",
      workOrderId: null,
      replyToMailId: null,
      depth: 0,
      title: "求助",
      body: "正文",
      decisionsNeeded: [],
      refs: { branches: [], commits: [], paths: [], agentIds: [] },
      forwardedReports: [],
      deliveryId: "dlv_x",
      createdAt: d.now,
      ...f,
    });
  });
  return out;
}
