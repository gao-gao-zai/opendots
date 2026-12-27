// SPDX-License-Identifier: GPL-3.0-or-later
import { Dot, resourceDefault, type GoalScope } from "../../packages/contracts/src/index.ts";
import { candidateProblem, recommend, type Directory } from "../../packages/web/src/pages/work-orders/goalDraft.ts";

export const methods = ["project", "responsibility", "hybrid"] as const;
export type Method = typeof methods[number];
export type Probe = { scope: GoalScope; choice: { explicit?: string; previous?: string; duty?: string; proposed?: string[] } };
export type AdaptedCase = { case_id: string; probes: Probe[]; outsideScope: string; overrides?: Record<string, { compacting?: boolean; resourceDefault?: string[] }> };
export type Prediction = { status: "selected" | "abstain" | "unsupported"; selected?: string; reason: string };
type Environment = { t24_enabled: boolean; directory: { id: string; name: string; role: string; state: string; projects?: string[]; resource_default?: string[]; machines?: string[]; capability?: string }[] };
const at = "2030-01-01T00:00:00.000Z";
const duties: Record<string, string> = { dev: "开发", bowner: "开发", host: "电脑", writer: "文稿" };

/** Explicit synthetic-directory adapter, not a natural-language intent detector. */
export function directoryFor(env: Environment, overrides: AdaptedCase["overrides"] = {}): Directory {
  if (env.t24_enabled !== false) throw new Error("T24 must remain disabled");
  return { projects: [], workspaces: [], machines: [], runtimes: [], dots: env.directory.map(entry => {
    const override = overrides?.[entry.id];
    return Dot.parse({ id: entry.id, name: entry.name, role: entry.role, charter: entry.capability ?? "合成职责",
      projectIds: entry.projects ?? [], allowHostAgents: !!entry.machines?.length,
      hostMachineIds: (entry.machines ?? []).filter(id => id !== "M1"), permissionCeiling: "read_only",
      model: entry.state === "no_model" ? null : { provider: "synthetic", modelId: "offline-rule-only" },
      status: entry.state === "paused" ? "paused" : "idle", pauseReason: null, errorMessage: null,
      currentSessionId: "synthetic:" + entry.id, rotating: false, usageWarned: false,
      orchestrationGuide: null, createdAt: at, updatedAt: at, compacting: override?.compacting ?? false,
      ...(entry.state === "archived" ? { archivedAt: at } : {}),
      responsibility: { version: 1, template: "custom", examples: "", exclusions: "", defaultDuty: duties[entry.id] ?? "",
        defaultProjects: override?.resourceDefault ?? entry.resource_default ?? [], defaultMachines: [] },
    });
  }) };
}

/** All outputs come from a rule applied to scope/choice/current directory, never expected labels. */
export function predict(directory: Directory, probe: Probe, method: Method): Prediction {
  const { scope, choice } = probe;
  if (method === "project" && scope.kind !== "project") return { status: "unsupported", reason: "project baseline only supports project scope" };
  if (method === "hybrid") {
    const result = recommend(directory, scope, choice);
    return result.dot ? { status: "selected", selected: result.dot.id, reason: result.reason } : { status: "abstain", reason: result.reason };
  }
  const named = choice.explicit || choice.previous;
  const eligible = directory.dots.filter(dot => !candidateProblem(dot, scope, directory, named ? "manual" : "recommend"));
  const levels = named ? [eligible.filter(dot => dot.id === named)] : method === "project"
    ? [eligible.filter(dot => resourceDefault(dot, scope)), eligible]
    : [eligible.filter(dot => choice.duty && dot.responsibility?.defaultDuty === choice.duty),
      eligible.filter(dot => choice.proposed?.includes(dot.id)), eligible];
  const top = levels.find(level => level.length);
  return top?.length === 1 ? { status: "selected", selected: top[0]!.id, reason: named ? "explicit_or_previous" : method } :
    { status: "abstain", reason: top?.length ? "ambiguous" : "no_eligible_candidate" };
}

export type Label = { case_id: string; expected: { allowed: string[]; abstain: boolean }[]; reference: string };
export function score(prediction: Prediction, label: Label["expected"][number]) {
  if (prediction.status === "unsupported") return "unsupported";
  if (prediction.status === "abstain") return label.abstain ? "correct_abstention" : "unnecessary_abstention";
  if (label.abstain) return "selection_when_blocked";
  return label.allowed.includes(prediction.selected ?? "") ? "correct_selection" : "wrong_owner";
}
