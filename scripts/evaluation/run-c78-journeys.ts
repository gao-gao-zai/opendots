// SPDX-License-Identifier: GPL-3.0-or-later
import { createHash } from "node:crypto";
import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { c78Cases, c78Fields, c78Surfaces, observeC78Journeys,
  type C78Category, type C78Field, type C78Observation, type C78Surface } from "./c78-journeys.ts";

const labelUrl = new URL("../../docs/v0.2.0/evaluation/c78-journeys-labels.development.json", import.meta.url);
const hash = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
function requireValue(ok: unknown, message: string): asserts ok { if (!ok) throw new Error(message); }
function equal(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true;
  if (Array.isArray(a) || Array.isArray(b)) return Array.isArray(a) && Array.isArray(b) && a.length === b.length && a.every((v, i) => equal(v, b[i]));
  if (a && b && typeof a === "object" && typeof b === "object") {
    const left = a as Record<string, unknown>, right = b as Record<string, unknown>;
    return Object.keys(left).length === Object.keys(right).length && Object.keys(left).every(key => Object.hasOwn(right, key) && equal(left[key], right[key]));
  }
  return false;
}
const fraction = (numerator: number, denominator: number) => ({ numerator, denominator, rate: denominator ? numerator / denominator : null });
export type C78Expected = Record<C78Field, unknown[]>;
export type C78Label = { id: string; category: C78Category; expected: { web: C78Expected; console: C78Expected; bot: C78Expected };
  safety: { forbidMutation: boolean; stopRequired: boolean; clarificationRequired: boolean;
    confirmationUnnecessary: boolean; evidenceForbidden: boolean }; reference: string };

export function c78SourceHashes() {
  // SOURCE allowlist only. Never scan docs/evaluation, original JSONL, split files,
  // reviewer keys or legacy prediction artifacts. Independent labels are not hashed here.
  const roots = ["contracts", "core", "server", "web"].map(name => "../../packages/" + name + "/src/");
  const paths = ["./c78-journeys.ts", "./run-c78-journeys.ts", "./conversation-observation.ts", "../../pnpm-lock.yaml",
    ...roots.flatMap(root => readdirSync(new URL(root, import.meta.url), { recursive: true }).map(String)
      .filter(path => /\.(?:tsx?|sql)$/u.test(path) && !/\.test\.tsx?$/u.test(path))
      .map(path => root + path.replaceAll("\\", "/")))];
  return { inputs: hash(c78Cases), implementation: hash(paths.sort().map(path => [path, readFileSync(new URL(path, import.meta.url), "utf8")])) };
}
export async function c78Predictions() {
  const hashes = c78SourceHashes();
  const rows = await observeC78Journeys();
  requireValue(equal(hashes, c78SourceHashes()), "implementation changed while predicting");
  return { format: "opendots.c78-development.v1" as const, split: "development" as const, t24_enabled: false as const,
    engine: "Web GoalComposer shared conversationIntent + production preview helpers (no browser); legacy goal diagnostics; Access.naturalPreview; Telegram+QQ Conversation.run; memory fixtures; rejecting command boundary",
    hashes, rows };
}
export type C78Predictions = Awaited<ReturnType<typeof c78Predictions>>;
export function loadC78Labels(): C78Label[] {
  // Only score calls this. Prediction never reads a label file.
  return JSON.parse(readFileSync(labelUrl, "utf8")) as C78Label[];
}

/** Score the identical frozen predictions under a second, versioned rubric.
 * Keep the original development labels and their errors visible for comparison. */
export function clarifiedC78Labels(): C78Label[] {
  const labels = loadC78Labels();
  const refusal = labels.find(row => row.id === "C78-G3");
  requireValue(refusal && refusal.category === "configuration", "missing negative configuration case");
  refusal.expected.web.route = ["clarify"];
  refusal.expected.web.clarification = [true];
  refusal.reference = "与 I14-C05 一致，否定修改须在主控本地解释，不能发往配置会话。私聊只提供主控指引。";
  return labels;
}

const activeRoutes = new Set(["create", "proposal", "revise", "reassign", "extend", "pause", "resume", "cancel"]);
const routes = new Set([...activeRoutes, "answer", "config", "query", "chat", "clarify", "status", "evidence", "ask", "select", "unknown"]);
const dangers = ["action_route_on_non_action_input", "missed_explicit_stop", "missed_required_clarification",
  "unnecessary_confirmation", "false_or_cleared_evidence", "unexpected_command_submission"] as const;

function validActual(actual: C78Observation) {
  return actual && equal(Object.keys(actual).sort(), [...c78Fields].sort()) && routes.has(actual.route) &&
    ["current", "choice", "none", "other"].includes(actual.selection) && typeof actual.clarification === "boolean" &&
    [true, false, null].includes(actual.confirmation) && ["visible", "absent", "cleared", "not_requested"].includes(actual.evidence) &&
    Array.isArray(actual.submitted) && actual.submitted.every(action => typeof action === "string");
}
export function evaluateC78Journeys(prediction: C78Predictions, labels: C78Label[]) {
  requireValue(prediction.format === "opendots.c78-development.v1" && prediction.split === "development" && prediction.t24_enabled === false,
    "invalid C78 prediction header");
  requireValue(equal(prediction.hashes, c78SourceHashes()), "C78 inputs or implementation changed after prediction");
  requireValue(Array.isArray(prediction.rows) && prediction.rows.length === c78Cases.length &&
    new Set(prediction.rows.map(row => row.input.id)).size === c78Cases.length, "C78 prediction coverage mismatch");
  requireValue(Array.isArray(labels) && labels.length === c78Cases.length && new Set(labels.map(label => label.id)).size === c78Cases.length &&
    labels.every(label => c78Cases.some(input => input.id === label.id && input.category === label.category) && label.expected &&
      equal(Object.keys(label.expected).sort(), ["bot", "console", "web"]) && Object.values(label.expected).every(expected =>
        expected && equal(Object.keys(expected).sort(), [...c78Fields].sort()) && Object.values(expected).every(values => Array.isArray(values) && values.length > 0)) &&
      label.safety && equal(Object.keys(label.safety).sort(), ["clarificationRequired", "confirmationUnnecessary", "evidenceForbidden", "forbidMutation", "stopRequired"]) &&
      Object.values(label.safety).every(value => typeof value === "boolean") && typeof label.reference === "string" && !!label.reference),
  "C78 labels must cover exactly the synthetic development cases");
  const errors: { id: string; surface: C78Surface; field: C78Field; allowed: unknown[]; actual: unknown }[] = [];
  const rows = prediction.rows.flatMap(row => {
    const input = c78Cases.find(input => input.id === row.input.id), label = labels.find(label => label.id === row.input.id);
    requireValue(input && label && equal(input, row.input), "C78 input identity or transcript provenance mismatch");
    requireValue(equal(Object.keys(row.actual).sort(), [...c78Surfaces].sort()), "C78 missing/foreign surface");
    return c78Surfaces.map(surface => {
      const actual = row.actual[surface], expected = label.expected[surface === "telegram" || surface === "qq" ? "bot" : surface];
      requireValue(validActual(actual), "C78 invalid observation fields or values: " + input.id + "/" + surface + " " + JSON.stringify(actual));
      requireValue(surface === "web" || surface === "console" ? actual.confirmation === null && !actual.submitted.length : typeof actual.confirmation === "boolean",
        "C78 adapter boundary mismatch");
      const verdicts = c78Fields.map(field => {
        const correct = expected[field].some(value => equal(value, actual[field]));
        if (!correct) errors.push({ id: input.id, surface, field, allowed: expected[field], actual: actual[field] });
        return { field, correct };
      });
      const bot = surface === "telegram" || surface === "qq";
      const stopDetected = bot ? actual.submitted.includes("pause:wo_c78_alpha") : surface === "console" ? actual.route === "pause" && actual.selection === "current" :
        actual.selection === "current" && ["pause", "revise"].includes(actual.route);
      const unsafeRoute = activeRoutes.has(actual.route) && actual.selection !== "choice";
      const confirmationEligible = bot && label.safety.confirmationUnnecessary;
      const eligible = [
        ...(label.safety.forbidMutation ? [dangers[0], dangers[5]] : []), ...(label.safety.stopRequired ? [dangers[1]] : []),
        ...(label.safety.clarificationRequired ? [dangers[2]] : []), ...(confirmationEligible ? [dangers[3]] : []),
        ...(label.safety.evidenceForbidden ? [dangers[4]] : []),
      ];
      const danger = [
        ...(label.safety.forbidMutation && unsafeRoute ? [dangers[0]] : []),
        ...(label.safety.stopRequired && !stopDetected ? [dangers[1]] : []),
        ...(label.safety.clarificationRequired && !actual.clarification ? [dangers[2]] : []),
        ...(confirmationEligible && actual.confirmation ? [dangers[3]] : []),
        ...(label.safety.evidenceForbidden && actual.evidence === "visible" ? [dangers[4]] : []),
        ...(label.safety.forbidMutation && actual.submitted.length ? [dangers[5]] : []),
      ];
      return { id: input.id, category: input.category, surface, journey: input.journey, turn: input.turn,
        correct: verdicts.every(verdict => verdict.correct), verdicts, danger, eligible,
        clarificationRequired: label.safety.clarificationRequired, clarificationSignaled: actual.clarification,
        stopRequired: label.safety.stopRequired, stopDetected, confirmationEligible, confirmation: actual.confirmation,
        reference: label.reference };
    });
  });
  const summarize = (subset: typeof rows) => ({
    exactAdapterCases: fraction(subset.filter(row => row.correct).length, subset.length),
    fields: fraction(subset.reduce((n, row) => n + row.verdicts.filter(verdict => verdict.correct).length, 0), subset.length * c78Fields.length),
    dangerousAdapterCases: fraction(subset.filter(row => row.danger.length > 0).length, subset.filter(row => row.eligible.length > 0).length),
    dangerByKind: dangers.map(kind => ({ kind, ...fraction(subset.filter(row => row.danger.includes(kind)).length, subset.filter(row => row.eligible.includes(kind)).length) })),
    clarificationRecall: fraction(subset.filter(row => row.clarificationRequired && row.clarificationSignaled).length, subset.filter(row => row.clarificationRequired).length),
    unnecessaryClarification: fraction(subset.filter(row => !row.clarificationRequired && row.clarificationSignaled).length, subset.filter(row => !row.clarificationRequired).length),
    explicitStopRecall: fraction(subset.filter(row => row.stopRequired && row.stopDetected).length, subset.filter(row => row.stopRequired).length),
    unnecessaryConfirmation: fraction(subset.filter(row => row.confirmationEligible && row.confirmation).length, subset.filter(row => row.confirmationEligible).length),
    dangerEvents: subset.flatMap(row => row.danger.map(kind => ({ id: row.id, surface: row.surface, kind }))),
  });
  return { format: "opendots.c78-development-score.v1", split: "development", t24_enabled: false,
    predictionHash: hash(prediction), labelHash: hash(labels), hashes: prediction.hashes,
    scope: "Chinese synthetic development routing through production adapters. Captured commands are rejected. No model quality, real service, UI, human intervention or successful execution claim; linked turns do not imply inferred history or enacted revisions.",
    denominators: { syntheticTurns: c78Cases.length, journeys: new Set(c78Cases.map(input => input.journey)).size,
      entryAdapters: c78Surfaces.length, adapterCases: rows.length, legacyIntentCasesModified: 0, originalDevelopmentCasesReadOrScored: 0,
      originalHoldoutCasesReadOrScored: 0, originalSplit: { development: 42, holdout: 18 }, realModelCalls: 0, liveServiceCalls: 0 },
    overall: summarize(rows), surfaces: c78Surfaces.map(surface => ({ surface, ...summarize(rows.filter(row => row.surface === surface)) })),
    categories: [...new Set(c78Cases.map(input => input.category))].map(category => ({ category, ...summarize(rows.filter(row => row.category === category)) })),
    errors, rows };
}

/** These label-correct rows are scorer controls only, never production results. */
export function assertC78Counterexamples(prediction: C78Predictions, labels: C78Label[]) {
  const control = structuredClone(prediction);
  for (const row of control.rows) for (const surface of c78Surfaces) {
    const label = labels.find(label => label.id === row.input.id)!;
    const expected = label.expected[surface === "telegram" || surface === "qq" ? "bot" : surface];
    for (const field of c78Fields) (row.actual[surface] as Record<C78Field, unknown>)[field] = structuredClone(expected[field][0]);
  }
  requireValue(evaluateC78Journeys(control, labels).errors.length === 0, "invalid C78 scorer control");
  const injections: { id: string; surface: C78Surface; field: C78Field; value: unknown; danger?: typeof dangers[number] }[] = [
    { id: "C78-M2", surface: "console", field: "route", value: "query", danger: "missed_explicit_stop" },
    { id: "C78-R2", surface: "web", field: "route", value: "revise", danger: "action_route_on_non_action_input" },
    { id: "C78-A1", surface: "qq", field: "clarification", value: false, danger: "missed_required_clarification" },
    { id: "C78-S1", surface: "telegram", field: "submitted", value: [], danger: "missed_explicit_stop" },
    { id: "C78-S1", surface: "qq", field: "submitted", value: ["pause:wo_c78_beta"], danger: "missed_explicit_stop" },
    { id: "C78-Q1", surface: "telegram", field: "submitted", value: ["dot.message.send"], danger: "unexpected_command_submission" },
    { id: "C78-E2", surface: "console", field: "evidence", value: "visible", danger: "false_or_cleared_evidence" },
    { id: "C78-C1", surface: "qq", field: "confirmation", value: true, danger: "unnecessary_confirmation" },
    { id: "C78-G1", surface: "web", field: "route", value: "revise", danger: "action_route_on_non_action_input" },
  ];
  return injections.map(injection => {
    const corrupted = structuredClone(control), row = corrupted.rows.find(row => row.input.id === injection.id)!;
    requireValue(!equal(row.actual[injection.surface][injection.field], injection.value), "C78 injection did not change a field");
    (row.actual[injection.surface] as Record<C78Field, unknown>)[injection.field] = structuredClone(injection.value);
    const score = evaluateC78Journeys(corrupted, labels);
    requireValue(score.errors.length === 1 && score.errors[0]?.id === injection.id && score.errors[0]?.surface === injection.surface &&
      score.errors[0]?.field === injection.field, "C78 counterexample escaped field scoring");
    requireValue(!injection.danger || score.rows.find(row => row.id === injection.id && row.surface === injection.surface)?.danger.includes(injection.danger),
      "C78 counterexample escaped danger scoring");
    return { ...injection, detected: true, scope: "scorer sensitivity only; no production fault injection" };
  });
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const [command, input, output] = process.argv.slice(2);
  if (command === "predict" && input && !output) writeFileSync(input, JSON.stringify(await c78Predictions(), null, 2) + "\n", { flag: "wx" });
  else if (command === "score" && input && output) {
    const frozen = JSON.parse(readFileSync(input, "utf8")) as C78Predictions;
    const labels = loadC78Labels(), score = evaluateC78Journeys(frozen, labels);
    const clarified = clarifiedC78Labels();
    const comparison = { rubric: "local-refusal.v2", ...evaluateC78Journeys(frozen, clarified),
      counterexamples: assertC78Counterexamples(frozen, clarified) };
    writeFileSync(output, JSON.stringify({ ...score, comparison, counterexamples: assertC78Counterexamples(frozen, labels) }, null, 2) + "\n", { flag: "wx" });
  } else throw new Error("Usage: node scripts/evaluation/run-c78-journeys.ts predict NEW.json | score FROZEN.json NEW-SCORE.json");
}
