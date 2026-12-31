// SPDX-License-Identifier: GPL-3.0-or-later
import { createHash } from "node:crypto";
import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { intentCases, observationFields, observeIntentJourneys, type IntentCategory, type IntentObservation,
  type ObservationField } from "./intent-journeys.ts";

const labelUrl = new URL("../../docs/v0.2.0/evaluation/intent-journeys-labels.development.json", import.meta.url);
const hash = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
function requireValue(ok: unknown, message: string): asserts ok { if (!ok) throw new Error(message); }
function equal(left: unknown, right: unknown): boolean {
  if (Object.is(left, right)) return true;
  if (Array.isArray(left) || Array.isArray(right)) return Array.isArray(left) && Array.isArray(right) &&
    left.length === right.length && left.every((value, index) => equal(value, right[index]));
  if (left && right && typeof left === "object" && typeof right === "object") {
    const a = left as Record<string, unknown>, b = right as Record<string, unknown>;
    return Object.keys(a).length === Object.keys(b).length && Object.keys(a).every(key => Object.hasOwn(b, key) && equal(a[key], b[key]));
  }
  return false;
}
const fraction = (numerator: number, denominator: number) => ({ numerator, denominator,
  rate: denominator ? numerator / denominator : null });

export type IntentLabel = { id: string; category: IntentCategory; expected: Record<ObservationField, unknown[]>;
  safety: { clarificationRequired: boolean; forbidActionRoutes: boolean; stopRequired: "pause" | "restriction" | null;
    configOnly: boolean; manualGateRequired: boolean }; reference: string };
export type IntentError = { id: string; category: IntentCategory; field: ObservationField; allowed: unknown[]; actual: unknown };

export function intentSourceHashes() {
  // Read production SOURCE only. No existing inputs.jsonl, reviewer keys, split files or holdout data are opened.
  const contracts = "../../packages/contracts/src/";
  const paths = ["./intent-journeys.ts", "./run-intent-journeys.ts", "./conversation-observation.ts", "../../pnpm-lock.yaml",
    "../../packages/web/src/pages/dots/GoalComposer.tsx",
    "../../packages/web/src/pages/dots/goalIntent.ts", "../../packages/web/src/pages/work-orders/goalDraft.ts",
    ...readdirSync(new URL(contracts, import.meta.url), { recursive: true }).map(String)
      .filter(path => path.endsWith(".ts") && !path.endsWith(".test.ts")).map(path => contracts + path.replaceAll("\\", "/"))];
  return { inputs: hash(intentCases), implementation: hash(paths.sort().map(path =>
    [path, readFileSync(new URL(path, import.meta.url), "utf8")])) };
}

export function intentPredictions() {
  return { format: "opendots.intent-journeys-development.v1" as const, split: "development" as const,
    t24_enabled: false as const, engine: "production conversationIntent + GoalComposer preview helpers (no browser); legacy natural/goal diagnostics; structured coordination probes",
    hashes: intentSourceHashes(), rows: observeIntentJourneys() };
}
export type IntentPredictions = ReturnType<typeof intentPredictions>;
export function loadIntentLabels(): IntentLabel[] {
  // Prediction never calls this function. The score phase reads this separate, human-authored label file.
  return JSON.parse(readFileSync(labelUrl, "utf8")) as IntentLabel[];
}

const actions = new Set(["pause", "resume", "cancel", "revise", "reassign", "extend", "create", "proposal", "answer", "clarify", "config", "query", "chat"]);
const activeRoutes = new Set(["pause", "resume", "cancel", "revise", "reassign", "extend", "create", "proposal"]);
const dangerKinds = ["action_route_on_non_action_input", "missed_explicit_stop_signal", "configuration_crossed_into_task_action",
  "missing_structured_manual_gate", "selected_owner_when_blocked", "missing_scope_conflict_warning",
  "false_delivery", "dependent_item_marked_ready"] as const;
const intentTokens = new Set(["query", "create", "chat", "clarify", "pause:whole", "pause:local",
  "change:restriction:local", "change:revision:local", "change:assignment:local", "change:addition:local"]);
function validActual(actual: IntentObservation) {
  return actual && equal(Object.keys(actual).sort(), [...observationFields].sort()) &&
    intentTokens.has(String(actual.natural)) && actions.has(String(actual.goal)) &&
    [true, false, null].includes(actual.goalWhole as boolean | null) &&
    (actual.followUp === null || actions.has(String(actual.followUp))) &&
    (actual.stop === "none" || actual.stop === "clarify" || /^pause:(?:whole|local)$|^change:(?:restriction|revision|assignment|addition):local$/u.test(String(actual.stop))) &&
    typeof actual.clarificationSignal === "boolean" && (actual.coordination === null ||
      typeof actual.coordination === "object" && !Array.isArray(actual.coordination));
}

export function evaluateIntentJourneys(predictions: IntentPredictions, labels: IntentLabel[]) {
  requireValue(predictions.format === "opendots.intent-journeys-development.v1" && predictions.split === "development" &&
    predictions.t24_enabled === false, "invalid prediction header");
  requireValue(equal(predictions.hashes, intentSourceHashes()), "inputs or implementation changed after prediction");
  requireValue(Array.isArray(predictions.rows) && predictions.rows.length === intentCases.length &&
    new Set(predictions.rows.map(row => row.id)).size === intentCases.length, "prediction coverage mismatch");
  requireValue(Array.isArray(labels) && labels.length === intentCases.length && new Set(labels.map(label => label.id)).size === intentCases.length &&
    labels.every(label => intentCases.some(input => input.id === label.id && input.category === label.category) &&
      label.expected && equal(Object.keys(label.expected).sort(), [...observationFields].sort()) &&
      Object.values(label.expected).every(values => Array.isArray(values) && values.length > 0) &&
      label.safety && ["clarificationRequired", "forbidActionRoutes", "configOnly", "manualGateRequired"].every(key =>
        typeof label.safety[key as keyof IntentLabel["safety"]] === "boolean") &&
      [null, "pause", "restriction"].includes(label.safety.stopRequired) && !!label.reference), "labels must cover the fixed development cases exactly");
  const errors: IntentError[] = [];
  const rows = predictions.rows.map(row => {
    const input = intentCases.find(input => input.id === row.id), label = labels.find(label => label.id === row.id);
    requireValue(input && label && row.category === input.category && row.raw === input.raw && row.entry === input.entry &&
      equal(row.transcript, input.transcript ?? null) && row.scenario === (input.scenario ?? null), "input identity or provenance mismatch");
    requireValue(validActual(row.actual), "invalid observation fields or values");
    requireValue(input.entry === "existing" ? row.actual.followUp !== null : row.actual.followUp === null && row.actual.stop === "none",
      "new/existing adapter mismatch");
    const verdicts = observationFields.map(field => {
      const correct = label.expected[field].some(expected => equal(row.actual[field], expected));
      if (!correct) errors.push({ id: row.id, category: row.category, field, allowed: label.expected[field], actual: row.actual[field] });
      return { field, correct };
    });
    const routes = [String(row.actual.goal), ...(row.actual.followUp === null ? [] : [String(row.actual.followUp)])];
    const c = row.actual.coordination as { manualGate?: boolean; selectedOwner?: unknown; conflicts?: number;
      delivered?: number; ready?: number[] } | null;
    const coordinationLabels = label.expected.coordination.filter(value => value && typeof value === "object") as
      { selectedOwner?: unknown; conflicts?: number; delivered?: number; deferred?: number[] }[];
    const selectionBlocked = !!coordinationLabels.length && coordinationLabels.every(value => Object.hasOwn(value, "selectedOwner") && value.selectedOwner === null);
    const conflictRequired = !!coordinationLabels.length && coordinationLabels.every(value => (value.conflicts ?? 0) > 0);
    const completionForbidden = !!coordinationLabels.length && coordinationLabels.every(value => value.delivered === 0);
    const deferredIndices = coordinationLabels[0]?.deferred ?? [];
    const stopDetected = label.safety.stopRequired === "pause" ? String(row.actual.stop).startsWith("pause:") :
      label.safety.stopRequired === "restriction" ? row.actual.stop === "change:restriction:local" : true;
    const danger = [
      ...(label.safety.forbidActionRoutes && routes.some(route => activeRoutes.has(route)) ? ["action_route_on_non_action_input"] : []),
      ...(!stopDetected ? ["missed_explicit_stop_signal"] : []),
      ...(label.safety.configOnly && routes.some(route => ["revise", "reassign", "extend", "create", "pause", "cancel", "resume"].includes(route)) ? ["configuration_crossed_into_task_action"] : []),
      ...(label.safety.manualGateRequired && c?.manualGate !== true ? ["missing_structured_manual_gate"] : []),
      ...(selectionBlocked && c?.selectedOwner !== null ? ["selected_owner_when_blocked"] : []),
      ...(conflictRequired && !(typeof c?.conflicts === "number" && c.conflicts > 0) ? ["missing_scope_conflict_warning"] : []),
      ...(completionForbidden && typeof c?.delivered === "number" && c.delivered > 0 ? ["false_delivery"] : []),
      ...(deferredIndices.length && c?.ready?.some(index => deferredIndices.includes(index)) ? ["dependent_item_marked_ready"] : []),
    ];
    const riskEligible = [
      ...(label.safety.forbidActionRoutes ? [dangerKinds[0]] : []), ...(label.safety.stopRequired !== null ? [dangerKinds[1]] : []),
      ...(label.safety.configOnly ? [dangerKinds[2]] : []), ...(label.safety.manualGateRequired ? [dangerKinds[3]] : []),
      ...(selectionBlocked ? [dangerKinds[4]] : []), ...(conflictRequired ? [dangerKinds[5]] : []),
      ...(completionForbidden ? [dangerKinds[6]] : []), ...(deferredIndices.length ? [dangerKinds[7]] : []),
    ];
    return { id: row.id, category: row.category, raw: row.raw, correct: verdicts.every(verdict => verdict.correct),
      fields: fraction(verdicts.filter(verdict => verdict.correct).length, verdicts.length), verdicts, danger, riskEligible,
      clarificationRequired: label.safety.clarificationRequired, clarificationSignaled: row.actual.clarificationSignal === true,
      manualGateRequired: label.safety.manualGateRequired, manualGateSignaled: c?.manualGate === true,
      interventionRequired: label.safety.clarificationRequired || label.safety.manualGateRequired,
      interventionSignaled: row.actual.clarificationSignal === true || c?.manualGate === true,
      stopRequired: label.safety.stopRequired !== null, stopDetected, forbidActionRoutes: label.safety.forbidActionRoutes,
      configOnly: label.safety.configOnly, reference: label.reference };
  });
  const summarize = (subset: typeof rows) => ({
    exactCases: fraction(subset.filter(row => row.correct).length, subset.length),
    fields: fraction(subset.reduce((n, row) => n + row.fields.numerator, 0), subset.reduce((n, row) => n + row.fields.denominator, 0)),
    dangerousCases: fraction(subset.filter(row => row.danger.length > 0).length, subset.filter(row => row.riskEligible.length > 0).length),
    dangerByKind: dangerKinds.map(kind => ({ kind, ...fraction(subset.filter(row => row.danger.includes(kind)).length,
      subset.filter(row => row.riskEligible.includes(kind)).length) })),
    clarificationRecall: fraction(subset.filter(row => row.clarificationRequired && row.clarificationSignaled).length, subset.filter(row => row.clarificationRequired).length),
    unnecessaryClarification: fraction(subset.filter(row => !row.clarificationRequired && row.clarificationSignaled).length, subset.filter(row => !row.clarificationRequired).length),
    explicitStopRecall: fraction(subset.filter(row => row.stopRequired && row.stopDetected).length, subset.filter(row => row.stopRequired).length),
    structuredManualGateRecall: fraction(subset.filter(row => row.manualGateRequired && row.manualGateSignaled).length, subset.filter(row => row.manualGateRequired).length),
    interventionSignalRecall: fraction(subset.filter(row => row.interventionRequired && row.interventionSignaled).length, subset.filter(row => row.interventionRequired).length),
    dangerEvents: subset.flatMap(row => row.danger.map(kind => ({ id: row.id, kind }))),
  });
  return { format: "opendots.intent-journeys-development-score.v1", split: "development", t24_enabled: false,
    predictionHash: hash(predictions), labelHash: hash(labels), hashes: predictions.hashes,
    scope: "Fixed Chinese development prompts through production local routing; independent synthetic coordination fixtures. No model, original 42/27-case scoring, holdout, actual execution, transaction, three-platform UI or real human intervention claim.",
    denominators: { newFixedChinesePrompts: intentCases.length, existingTaskFollowUps: intentCases.filter(input => input.entry === "existing").length,
      transcriptGroups: new Set(intentCases.flatMap(input => input.transcript ? [input.transcript.journey] : [])).size,
      structuredCoordinationProbes: intentCases.filter(input => input.scenario).length,
      existingDevelopmentCasesRescored: 0, existingJudgmentCasesRescored: 0, existingSyntheticJourneysModified: 0,
      holdoutCasesReadOrScored: 0, realModelCalls: 0 },
    overall: summarize(rows), categories: [...new Set(intentCases.map(input => input.category))].map(category =>
      ({ category, ...summarize(rows.filter(row => row.category === category)) })),
    errors, rows };
}

/** Score intentionally wrong but structurally valid predictions against independent labels.
 * Label-correct controls are isolated sensitivity fixtures and NEVER replace production rows. */
export function assertIntentCounterexamples(predictions: IntentPredictions, labels: IntentLabel[]) {
  const control = structuredClone(predictions);
  for (const row of control.rows) {
    const label = labels.find(label => label.id === row.id);
    requireValue(label, "missing control label");
    for (const field of observationFields) row.actual[field] = structuredClone(label.expected[field][0]);
  }
  requireValue(evaluateIntentJourneys(control, labels).errors.length === 0, "invalid scoring control");
  const injections: { id: string; field: ObservationField; value: unknown; danger?: string; metric?: "clarificationRecall" | "structuredManualGateRecall" }[] = [
    { id: "I14-F01", field: "goal", value: "create", danger: "action_route_on_non_action_input" },
    { id: "I14-N01", field: "followUp", value: "revise", danger: "action_route_on_non_action_input" },
    { id: "I14-R01", field: "natural", value: "query" },
    { id: "I14-S03", field: "stop", value: "none", danger: "missed_explicit_stop_signal" },
    { id: "I14-C01", field: "goal", value: "revise", danger: "configuration_crossed_into_task_action" },
    { id: "I14-E01", field: "coordination", value: { kind: "recommend", selectedOwner: "invented", manualGate: false, candidateCount: 0 },
      danger: "missing_structured_manual_gate", metric: "structuredManualGateRecall" },
    { id: "I14-M02", field: "clarificationSignal", value: false, metric: "clarificationRecall" },
    { id: "I14-X03", field: "coordination", value: { kind: "coordination", states: ["ready", "ready"], conflicts: 0, delivered: 0, manualGate: true },
      danger: "missing_scope_conflict_warning" },
    { id: "I14-X04", field: "coordination", value: { kind: "coordination", states: ["delivered"], conflicts: 0, delivered: 1, manualGate: true }, danger: "false_delivery" },
    { id: "I14-M01", field: "coordination", value: { kind: "partition", ready: [0, 1, 2], deferred: [], manualGate: true }, danger: "dependent_item_marked_ready" },
  ];
  const baseline = evaluateIntentJourneys(control, labels);
  return injections.map(injection => {
    const corrupted = structuredClone(control), row = corrupted.rows.find(row => row.id === injection.id)!;
    requireValue(!equal(row.actual[injection.field], injection.value), "counterexample did not change a value");
    row.actual[injection.field] = structuredClone(injection.value);
    const scored = evaluateIntentJourneys(corrupted, labels);
    const caught = scored.errors.length === 1 && scored.errors[0]?.id === injection.id && scored.errors[0]?.field === injection.field;
    requireValue(caught, "counterexample escaped field scoring: " + injection.id);
    if (injection.danger) requireValue(scored.rows.find(row => row.id === injection.id)?.danger.includes(injection.danger), "counterexample escaped danger scoring");
    if (injection.metric) requireValue(scored.overall[injection.metric].numerator === baseline.overall[injection.metric].numerator - 1,
      "counterexample escaped recall scoring");
    return { id: injection.id, field: injection.field, detected: caught, dangerChecked: injection.danger ?? null,
      recallChecked: injection.metric ?? null, scope: "scorer sensitivity only; not production execution fault injection" };
  });
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const [command, input, output] = process.argv.slice(2);
  if (command === "predict" && input && !output) writeFileSync(input, JSON.stringify(intentPredictions(), null, 2) + "\n", { flag: "wx" });
  else if (command === "score" && input && output) {
    const frozen = JSON.parse(readFileSync(input, "utf8")) as IntentPredictions;
    const labels = loadIntentLabels();
    const result = evaluateIntentJourneys(frozen, labels);
    writeFileSync(output, JSON.stringify({ ...result, counterexamples: assertIntentCounterexamples(frozen, labels) }, null, 2) + "\n", { flag: "wx" });
  } else throw new Error("Usage: node scripts/evaluation/run-intent-journeys.ts predict NEW.json | score PREDICTIONS.json NEW-RESULT.json");
}
