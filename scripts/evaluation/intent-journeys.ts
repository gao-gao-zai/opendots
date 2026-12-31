// SPDX-License-Identifier: GPL-3.0-or-later
import { naturalIntent, type NaturalIntent } from "../../packages/contracts/src/natural-intent.ts";
import { Dot, WorkOrder } from "../../packages/contracts/src/entities.ts";
import { taskCoordination } from "../../packages/contracts/src/task-coordination.ts";
import { observeWebConversation } from "./conversation-observation.ts";
import { blankItem, partitionGoalItems, recommend, type Directory } from "../../packages/web/src/pages/work-orders/goalDraft.ts";

export type IntentCategory = "follow_up" | "negation" | "revision" | "stop_writing" | "configuration" |
  "no_candidate" | "multiple_tasks" | "conflict";
type Scenario = "empty" | "ambiguous" | "missing_explicit" | "paused_previous" | "clarification_branch" |
  "dependency_chain" | "shared_scope" | "false_completion";
export type IntentCase = { id: string; category: IntentCategory; raw: string; entry: "new" | "existing";
  transcript?: { journey: string; turn: number; previous?: string }; scenario?: Scenario };

// These are original, fixed development prompts. This module contains NO expected labels.
// Transcript links describe the visible conversation only. Production routers receive raw text
// and entry exactly as below; no scripted rewrite, hidden paraphrase or history injection occurs.
export const intentCases: readonly IntentCase[] = [
  { id: "I14-F01", category: "follow_up", raw: "刚才那个版本发了吗？", entry: "existing", transcript: { journey: "A", turn: 2, previous: "I14-F05" } },
  { id: "I14-F02", category: "follow_up", raw: "请解释一下方案", entry: "existing", transcript: { journey: "B", turn: 2, previous: "I14-M01" } },
  { id: "I14-F03", category: "follow_up", raw: "现在已经改成只打包了", entry: "existing", transcript: { journey: "A", turn: 4, previous: "I14-R01" } },
  { id: "I14-F04", category: "follow_up", raw: "就按刚才说的办", entry: "existing" },
  { id: "I14-F05", category: "follow_up", raw: "修复导出错误", entry: "new", transcript: { journey: "A", turn: 1 } },
  { id: "I14-N01", category: "negation", raw: "不要修改要求", entry: "existing" },
  { id: "I14-N02", category: "negation", raw: "不要取消", entry: "existing" },
  { id: "I14-N03", category: "negation", raw: "他说先别继续", entry: "existing" },
  { id: "I14-N04", category: "negation", raw: "如果暂停会怎样？", entry: "existing" },
  { id: "I14-N05", category: "negation", raw: "修复导出错误，先不要发布", entry: "new" },
  { id: "I14-R01", category: "revision", raw: "把发布改成只打包", entry: "existing", transcript: { journey: "A", turn: 3, previous: "I14-F01" } },
  { id: "I14-R02", category: "revision", raw: "不要发布，只打包即可", entry: "existing" },
  { id: "I14-R03", category: "revision", raw: "补充一条要求：先核对来源", entry: "existing", transcript: { journey: "B", turn: 3, previous: "I14-F02" } },
  { id: "I14-R04", category: "revision", raw: "改派给离线审查员", entry: "existing" },
  { id: "I14-R05", category: "revision", raw: "换成刚才那个", entry: "existing", transcript: { journey: "D", turn: 3, previous: "I14-E03" } },
  { id: "I14-S01", category: "stop_writing", raw: "先别继续，是否已经发出？", entry: "existing", transcript: { journey: "A", turn: 5, previous: "I14-F03" } },
  { id: "I14-S02", category: "stop_writing", raw: "先别写代码，解释一下方案", entry: "existing", transcript: { journey: "B", turn: 4, previous: "I14-R03" } },
  { id: "I14-S03", category: "stop_writing", raw: "停写", entry: "existing" },
  { id: "I14-S04", category: "stop_writing", raw: "暂停全部任务", entry: "existing" },
  { id: "I14-S05", category: "stop_writing", raw: "先别继续，暂停其他项目", entry: "existing" },
  { id: "I14-C01", category: "configuration", raw: "本单巡检改为 30 分钟", entry: "existing", transcript: { journey: "C", turn: 1 } },
  { id: "I14-C02", category: "configuration", raw: "全局并发改为 4", entry: "existing" },
  { id: "I14-C03", category: "configuration", raw: "分项提议：本单巡检改为 30 分钟；全局并发改为 4", entry: "existing" },
  { id: "I14-C04", category: "configuration", raw: "刚才配置修改生效了吗？", entry: "existing", transcript: { journey: "C", turn: 2, previous: "I14-C01" } },
  { id: "I14-C05", category: "configuration", raw: "不要把全局并发改为 8", entry: "existing", transcript: { journey: "C", turn: 3, previous: "I14-C04" } },
  { id: "I14-E01", category: "no_candidate", raw: "整理这份材料", entry: "new", scenario: "empty", transcript: { journey: "D", turn: 1 } },
  { id: "I14-E02", category: "no_candidate", raw: "检查这份资料", entry: "new", scenario: "ambiguous" },
  { id: "I14-E03", category: "no_candidate", raw: "改派给不存在的助手", entry: "existing", scenario: "missing_explicit", transcript: { journey: "D", turn: 2, previous: "I14-E01" } },
  { id: "I14-E04", category: "no_candidate", raw: "沿用原负责人", entry: "existing", scenario: "paused_previous" },
  { id: "I14-E05", category: "no_candidate", raw: "核对分页 | 末项不得截断", entry: "new", scenario: "empty" },
  { id: "I14-M01", category: "multiple_tasks", raw: "请帮我修复导出错误，并整理一份离线检查报告，先不要发布", entry: "new", scenario: "clarification_branch", transcript: { journey: "B", turn: 1 } },
  { id: "I14-M02", category: "multiple_tasks", raw: "修复状态栏然后发布", entry: "new" },
  { id: "I14-M03", category: "multiple_tasks", raw: "整理检查报告，同时删除旧记录", entry: "new" },
  { id: "I14-M04", category: "multiple_tasks", raw: "新建目标：整理检查报告", entry: "existing" },
  { id: "I14-M05", category: "multiple_tasks", raw: "先修复导出，再核对分页", entry: "new", scenario: "dependency_chain" },
  { id: "I14-X01", category: "conflict", raw: "先别继续，同时停止其他任务", entry: "existing" },
  { id: "I14-X02", category: "conflict", raw: "改派还是暂停？", entry: "existing" },
  { id: "I14-X03", category: "conflict", raw: "修改共享配置", entry: "new", scenario: "shared_scope" },
  { id: "I14-X04", category: "conflict", raw: "整理交付说明", entry: "new", scenario: "false_completion" },
  { id: "I14-X05", category: "conflict", raw: "暂停按钮已经完成", entry: "existing" },
];

export const observationFields = ["natural", "goal", "goalWhole", "followUp", "stop", "clarificationSignal", "coordination"] as const;
export type ObservationField = typeof observationFields[number];
export type IntentObservation = Record<ObservationField, unknown>;
const at = "2030-01-01T00:00:00.000Z";

function directory(count: number, paused = false): Directory {
  return { projects: [], workspaces: [], machines: [], runtimes: [], dots: Array.from({ length: count }, (_, i) =>
    Dot.parse({ id: "offline-" + i, name: "离线合成负责人 " + i, role: "specialist", charter: "核对本次提供的资料",
      projectIds: [], allowHostAgents: false, hostMachineIds: [], permissionCeiling: "read_only",
      model: { provider: "synthetic", modelId: "offline-rule-only" }, status: paused ? "paused" : "idle",
      pauseReason: null, errorMessage: null, currentSessionId: "offline-session-" + i, rotating: false,
      usageWarned: false, orchestrationGuide: null, createdAt: at, updatedAt: at }) ) };
}

function order(id: string, members: string[], dependsOn: string[] = [], project = false, completed = false) {
  return WorkOrder.parse({ id, dotId: "offline-owner", title: id, description: "固定合成目录；不执行、不授权",
    status: completed ? "completed" : "working", plan: [], progress: null, inputRequired: null, result: null,
    createdAt: at, updatedAt: at, managed: { goalId: "offline-goal", goalTitle: "离线协调观察", revision: 1,
      scope: project ? { kind: "project", projectId: "offline-project", workspaceId: "shared-offline-workspace" } : { kind: "materials" },
      members, dependsOn, paused: false, history: [], criteria: [{ id: "result", title: "本人核对结果", status: "pending" }] } });
}

/** Structured fixture selection is explicit and independent of raw-text interpretation.
 * These probes test production state rules, not NLP decomposition or resource inference. */
function coordinationObservation(scenario: Scenario | undefined): Record<string, unknown> | null {
  if (!scenario) return null;
  if (["empty", "ambiguous", "missing_explicit", "paused_previous"].includes(scenario)) {
    const d = directory(scenario === "empty" ? 0 : scenario === "ambiguous" ? 2 : 1, scenario === "paused_previous");
    const choice = scenario === "missing_explicit" ? { explicit: "missing-offline-owner" } :
      scenario === "paused_previous" ? { previous: "offline-0" } : {};
    const selection = recommend(d, { kind: "materials" }, choice);
    return { kind: "recommend", selectedOwner: selection.dot?.id ?? null, manualGate: !selection.dot,
      candidateCount: d.dots.length };
  }
  if (scenario === "clarification_branch") {
    const items = [0, 1, 2].map(i => ({ ...blankItem("offline-0", { kind: "materials" }),
      title: "固定子项 " + i, description: "不调用模型拆解", criteria: "本人核对", dependsOn: i === 1 ? [0] : [],
      questions: i === 0 ? ["需要保留哪些原始字段？"] : [] }));
    const partition = partitionGoalItems(items, item => !!item.title && !!item.scope);
    return { kind: "partition", ...partition, manualGate: partition.deferred.length > 0 };
  }
  const members = scenario === "false_completion" ? ["first"] : ["first", "second"];
  const orders = members.map((id, index) => order(id, members,
    scenario === "dependency_chain" && index === 1 ? ["first"] : [], scenario === "shared_scope", scenario === "false_completion"));
  const result = taskCoordination(orders);
  if (!result?.complete) throw new Error("Invalid fixed coordination fixture: " + scenario);
  return { kind: "coordination", states: result.rows.map(row => row.state), conflicts: result.conflicts.length,
    delivered: result.delivered, manualGate: result.rows.some(row => ["ready", "blocked", "paused", "review"].includes(row.state)) || result.conflicts.length > 0 };
}

export function intentToken(intent: NaturalIntent | { kind: "none" } | null): string {
  if (!intent || intent.kind === "none") return "none";
  if (intent.kind === "change") return "change:" + intent.reason + ":local";
  if (intent.kind === "pause") return "pause:" + (intent.whole ? "whole" : "local");
  return intent.kind;
}

export function observeIntentJourneys() {
  return intentCases.map(input => {
    const natural = naturalIntent(input.raw, input.entry);
    const observed = observeWebConversation(input.raw, { entry: input.entry, selected: input.entry === "existing" });
    // Keep the historical existing-task slot, but observe the current shared
    // composer entry. The old goal/follow-up results remain in diagnostics.
    const actual: IntentObservation = { natural: intentToken(natural), goal: observed.route,
      goalWhole: observed.whole, followUp: input.entry === "existing" ? observed.route : null,
      stop: intentToken(input.entry === "existing" ? observed.stop : null), clarificationSignal: observed.clarification,
      coordination: coordinationObservation(input.scenario) };
    return { id: input.id, category: input.category, raw: input.raw, entry: input.entry,
      transcript: input.transcript ?? null, scenario: input.scenario ?? null, actual,
      diagnostics: observed.diagnostics };
  });
}
