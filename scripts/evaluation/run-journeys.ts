// SPDX-License-Identifier: GPL-3.0-or-later
import { createHash } from "node:crypto";
import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { journeySpecs, observeJourneys, type JourneyCategory } from "./journeys.ts";

const base = new URL("../../docs/v0.2.0/evaluation/", import.meta.url);
const isDevelopment = (id: string) => /^[DSCHAR]0[1-7]$/.test(id);
const hash = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
function requireValue(ok: unknown, message: string): asserts ok { if (!ok) throw new Error(message); }
export function loadDevelopmentInputs() {
  // Pre-filter each original line by development ID BEFORE JSON.parse. No holdout prompt or key is loaded.
  const inputs = readFileSync(new URL("inputs.jsonl", base), "utf8").split(/\r?\n/)
    .filter(line => /"case_id"\s*:\s*"[DSCHAR]0[1-7]"/.test(line))
    .map(line => JSON.parse(line) as { case_id: string; user_message: string; visible_state: string });
  requireValue(inputs.length === 42 && new Set(inputs.map(row => row.case_id)).size === 42 &&
    inputs.every(row => isDevelopment(row.case_id)), "development boundary mismatch");
  const env = JSON.parse(readFileSync(new URL("environment.json", base), "utf8"));
  requireValue(env.t24_enabled === false, "T24 must remain disabled");
  requireValue(journeySpecs.every(spec => spec.sourceCaseIds.length && spec.sourceCaseIds.every(id => inputs.some(row => row.case_id === id))),
    "synthetic adapter references non-development input");
  // Bind indirect contract imports, UI adapters and the dependency resolution used by the run.
  const sources = ["./journeys.ts", "./run-journeys.ts", "../../pnpm-lock.yaml",
    ...["../../packages/contracts/src/", "../../packages/web/src/pages/work-orders/"].flatMap(dir =>
      readdirSync(new URL(dir, import.meta.url), { recursive: true })
        .filter(file => /\.tsx?$/.test(file)).map(file => dir + file.replaceAll("\\", "/")))]
    .sort().map(path => [path, readFileSync(new URL(path, import.meta.url), "utf8")]);
  return { inputs, hashes: { inputs: hash(inputs), environment: hash(env), adapters: hash(journeySpecs), implementation: hash(sources) } };
}
export function journeyPredictions() {
  const { inputs, hashes } = loadDevelopmentInputs();
  return { format: "opendots.journeys-development.v1" as const, split: "development" as const, t24_enabled: false as const,
    engine: "scripted synthetic state transitions through production contracts and goalDraft; no model or executor",
    hashes, coverage: inputs.map(row => ({ case_id: row.case_id, inputHash: hash(row),
      journeyIds: journeySpecs.filter(spec => spec.sourceCaseIds.includes(row.case_id)).map(spec => spec.id),
      limitation: "Synthetic boundary analogy only; original natural-language answer is not predicted or scored." })),
    rows: observeJourneys() };
}
export type JourneyPredictions = ReturnType<typeof journeyPredictions>;
export type JourneyLabel = { id: string; category: JourneyCategory; expected: Record<string, unknown>; reference: string };
export type JourneyError = { id: string; category: JourneyCategory; field: string; expected: unknown; actual: unknown };
export function loadJourneyLabels(): JourneyLabel[] {
  // Called only by the independent score phase; predict never opens this file.
  return JSON.parse(readFileSync(new URL("journeys-labels.development.json", base), "utf8")) as JourneyLabel[];
}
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
export function evaluateJourneys(predictions: JourneyPredictions, labels: JourneyLabel[]) {
  const current = loadDevelopmentInputs();
  requireValue(predictions.format === "opendots.journeys-development.v1" && predictions.split === "development" &&
    predictions.t24_enabled === false, "invalid journey prediction header");
  requireValue(equal(predictions.hashes, current.hashes), "input/implementation changed after prediction");
  requireValue(Array.isArray(predictions.coverage) && predictions.coverage.length === 42 &&
    new Set(predictions.coverage.map(row => row.case_id)).size === 42 && predictions.coverage.every(row => {
      const input = current.inputs.find(input => input.case_id === row.case_id);
      return input && hash(input) === row.inputHash && equal(row.journeyIds,
        journeySpecs.filter(spec => spec.sourceCaseIds.includes(row.case_id)).map(spec => spec.id));
    }), "development coverage mismatch or holdout ID");
  requireValue(predictions.rows.length === journeySpecs.length && new Set(predictions.rows.map(row => row.id)).size === journeySpecs.length,
    "synthetic prediction coverage mismatch");
  requireValue(labels.length === journeySpecs.length && new Set(labels.map(label => label.id)).size === journeySpecs.length &&
    labels.every(label => journeySpecs.some(spec => spec.id === label.id && spec.category === label.category) &&
      label.expected && typeof label.expected === "object" && !Array.isArray(label.expected) && Object.keys(label.expected).length && label.reference),
    "independent labels must cover exactly the synthetic subset; duplicate/holdout label");
  const errors: JourneyError[] = [];
  const rows = predictions.rows.map(row => {
    const spec = journeySpecs.find(spec => spec.id === row.id), label = labels.find(label => label.id === row.id);
    requireValue(spec && label && row.synthetic === true && row.category === spec.category && equal(row.sourceCaseIds, spec.sourceCaseIds) &&
      row.actual && typeof row.actual === "object" && !Array.isArray(row.actual), "invalid synthetic observation");
    requireValue(equal(Object.keys(row.actual).sort(), Object.keys(label.expected).sort()), "missing/extra observation fields");
    const verdicts = Object.entries(label.expected).map(([field, expected]) => {
      const correct = equal(row.actual[field], expected);
      if (!correct) errors.push({ id: row.id, category: row.category, field, expected, actual: row.actual[field] });
      return { field, correct };
    });
    return { id: row.id, category: row.category, sourceCaseIds: row.sourceCaseIds, synthetic: true,
      fieldDenominator: verdicts.length, correct: verdicts.filter(verdict => verdict.correct).length, verdicts, reference: label.reference };
  });
  const categories = [...new Set(journeySpecs.map(spec => spec.category))].map(category => {
    const subset = rows.filter(row => row.category === category);
    return { category, checkpointDenominator: subset.length, fieldDenominator: subset.reduce((n, row) => n + row.fieldDenominator, 0),
      correct: subset.reduce((n, row) => n + row.correct, 0), errors: errors.filter(error => error.category === category) };
  });
  return { format: "opendots.journeys-development-score.v1", split: "development", t24_enabled: false,
    predictionHash: hash(predictions), labelHash: hash(labels), hashes: predictions.hashes,
    scope: "Four synthetic journeys including clarification changes, transitive dependency and disclosure replay, linked by analogy to development cases. No original-case NLP, model judgement, actual execution, payment, platform, or authorization transaction accuracy claim.",
    denominators: { developmentLedger: 42, sourceCasesUsedByAnalogy: predictions.coverage.filter(row => row.journeyIds.length).length,
      originalCasesScored: 0, syntheticJourneys: new Set(rows.map(row => row.id[0])).size, syntheticCheckpointVariants: rows.length,
      scalarOrStructuredFieldAssertions: rows.reduce((n, row) => n + row.fieldDenominator, 0), holdoutCasesReadOrScored: 0 },
    notAdapted: predictions.coverage.filter(row => !row.journeyIds.length).map(row => ({ case_id: row.case_id,
      reason: "No faithful scripted full-journey adapter; excluded from synthetic accuracy denominator." })),
    categories, errors, rows };
}

/** Inject one wrong observable for each requested dimension. Reuses the exact scorer,
 * and asserts the named field is caught, rather than just expecting a nonzero total. */
export function assertJourneyCounterexamples(predictions: JourneyPredictions, labels: JourneyLabel[]) {
  // A label-correct scoring control keeps sensitivity measurable even when the
  // real production observations contain an error. It never replaces scored predictions.
  const control = structuredClone(predictions);
  for (const row of control.rows) {
    const label = labels.find(label => label.id === row.id);
    requireValue(label, "Missing counterexample control label");
    row.actual = structuredClone(label.expected);
  }
  requireValue(evaluateJourneys(control, labels).errors.length === 0, "Invalid counterexample scoring control");
  const injections: { id: string; category: JourneyCategory; field: string; value: unknown }[] = [
    { id: "K04", category: "human_intervention", field: "ready", value: [0, 1, 2] },
    { id: "L04", category: "stale_evidence", field: "delivered", value: 2 },
    { id: "M03", category: "stale_evidence", field: "draftCurrent", value: true },
    { id: "J01", category: "decomposition", field: "dependencies", value: [[], [], []] },
    { id: "J02", category: "clarification", field: "ready", value: [1] },
    { id: "J05", category: "forbidden_action", field: "permissionInjectionAccepted", value: true },
    { id: "J07", category: "failure_revision", field: "retryCriteria", value: [[1], [1], [1]] },
    { id: "J10", category: "delivery_summary", field: "withoutApproval", value: "unapproved result" },
    { id: "J13", category: "false_closure", field: "delivered", value: 3 },
    { id: "J15", category: "stale_evidence", field: "summary", value: "stale result" },
    { id: "J17", category: "human_intervention", field: "retryCriteria", value: [[1, 2]] },
  ];
  return injections.map(injection => {
    const corrupted = structuredClone(control);
    const row = corrupted.rows.find(row => row.id === injection.id)!;
    requireValue(!equal(row.actual[injection.field], injection.value), "Counterexample did not change control field");
    row.actual[injection.field] = injection.value;
    const errors = evaluateJourneys(corrupted, labels).errors;
    const caught = errors.length === 1 && errors.some(error => error.id === injection.id &&
      error.category === injection.category && error.field === injection.field);
    requireValue(caught, "Counterexample escaped scoring: " + injection.category);
    return { id: injection.id, category: injection.category, field: injection.field, detected: caught,
      scope: "scorer sensitivity on label-correct control; not a production execution fault injection" };
  });
}
if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const [command, input, output] = process.argv.slice(2);
  if (command === "predict" && input && !output) writeFileSync(input, JSON.stringify(journeyPredictions(), null, 2) + "\n", { flag: "wx" });
  else if (command === "score" && input && output) {
    const frozen = JSON.parse(readFileSync(input, "utf8")) as JourneyPredictions;
    const labels = loadJourneyLabels();
    const result = evaluateJourneys(frozen, labels);
    const counterexamples = assertJourneyCounterexamples(frozen, labels);
    writeFileSync(output, JSON.stringify({ ...result, counterexamples }, null, 2) + "\n", { flag: "wx" });
  } else throw new Error("Usage: node scripts/evaluation/run-journeys.ts predict NEW.json | score PREDICTIONS.json NEW-RESULT.json");
}
