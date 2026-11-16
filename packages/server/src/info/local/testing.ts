// SPDX-License-Identifier: GPL-3.0-or-later
// 本地读取的单元测试用的小工具：造 InfoTask、InfoToolContext、读模型。
import type { AgentTool } from "@earendil-works/pi-agent-core";
import { DEFAULT_SETTINGS, type Dot, type InfoTask, type Settings, type Workspace } from "@opendots/contracts";
import type { StateView } from "@opendots/core";
import type { InfoBudgetKind, InfoToolContext } from "../provider.ts";

export function infoTask(over: Partial<InfoTask> & Pick<InfoTask, "mode">): InfoTask {
  const now = "2026-11-16T00:00:00.000Z";
  return {
    id: "info_1",
    dotId: "dot_1",
    workOrderId: null,
    question: "看看",
    scope: { roots: [], workspaceIds: [], paths: [] },
    status: "running",
    approvalRequestId: null,
    model: { provider: "faux", modelId: "m", reasoning: null, baseUrl: null, apiKeySecret: null, contextWindow: null },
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
    usage: { modelRequests: 0, toolCalls: 0, pagesFetched: 0, charsRead: 0, inputTokens: 0, outputTokens: 0, costUsd: 0 },
    dedupeKey: null,
    stopRequestedBy: null,
    logFile: null,
    createdAt: now,
    updatedAt: now,
    startedAt: now,
    completedAt: null,
    ...over,
  };
}

export function dotEntity(over: Partial<Dot> = {}): Dot {
  return { id: "dot_1", role: "specialist", projectIds: ["prj_1"], ...over } as Dot;
}

export function workspaceEntity(over: Partial<Workspace> & Pick<Workspace, "id" | "path">): Workspace {
  return { projectId: "prj_1", kind: "worktree", status: "ready", ...over } as Workspace;
}

/** 只实现 get 的读模型。 */
export function fakeStore(entities: { dots?: Dot[]; workspaces?: Workspace[] }): Pick<StateView, "get"> {
  const maps: Record<string, Map<string, unknown>> = {
    dots: new Map((entities.dots ?? []).map((d) => [d.id, d])),
    workspaces: new Map((entities.workspaces ?? []).map((w) => [w.id, w])),
  };
  return { get: ((c: string, id: string) => maps[c]?.get(id) ?? null) as StateView["get"] };
}

export function settingsWith(info: Partial<Settings["info"]> = {}): Settings {
  return { ...DEFAULT_SETTINGS, info: { ...DEFAULT_SETTINGS.info, ...info } };
}

export interface TestCtx extends InfoToolContext {
  logs: { kind: string; detail: Record<string, unknown> }[];
  taken: Record<InfoBudgetKind, number>;
  abort: AbortController;
}

/** 上限：给了哪种就只许那么多次（chars 按字数）。 */
export function testCtx(task: InfoTask, opts: { settings?: Settings; dataDir: string; redact?: (s: string) => string; caps?: Partial<Record<InfoBudgetKind, number>> }): TestCtx {
  const logs: TestCtx["logs"] = [];
  const taken: Record<InfoBudgetKind, number> = { tool_call: 0, page: 0, chars: 0 };
  const abort = new AbortController();
  return {
    task,
    settings: opts.settings ?? settingsWith(),
    dataDir: opts.dataDir,
    signal: abort.signal,
    redact: opts.redact ?? ((s) => s),
    log: (e) => logs.push(e),
    budget: {
      take(kind, n = 1) {
        const cap = opts.caps?.[kind];
        if (cap !== undefined && taken[kind] + n > cap) return false;
        taken[kind] += n;
        return true;
      },
    },
    logs,
    taken,
    abort,
  };
}

export function textOf(r: { content: { type: string; text?: string }[] }): string {
  return r.content.map((c) => (c.type === "text" ? (c.text ?? "") : "")).join("");
}

export function toolNamed(tools: AgentTool<any>[], name: string): AgentTool<any> {
  const t = tools.find((x) => x.name === name);
  if (!t) throw new Error(`没有工具 ${name}`);
  return t;
}
