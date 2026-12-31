// SPDX-License-Identifier: GPL-3.0-or-later
import { expect, it } from "vitest";
import { intentCases, observationFields, observeIntentJourneys } from "./intent-journeys.ts";
import { assertIntentCounterexamples, evaluateIntentJourneys, intentPredictions, loadIntentLabels } from "./run-intent-journeys.ts";
import { observeWebConversation } from "./conversation-observation.ts";

it("S14: fixed raw Chinese prompts call production routing; scoring preserves every observed disagreement", () => {
  const predictions = intentPredictions(), labels = loadIntentLabels();
  const before = JSON.stringify(predictions), result = evaluateIntentJourneys(predictions, labels);
  expect(predictions.rows).toEqual(observeIntentJourneys());
  expect(intentPredictions()).toEqual(predictions);
  expect(intentCases).toHaveLength(40);
  expect(new Set(intentCases.map(input => input.raw)).size).toBe(40);
  expect(result.denominators).toEqual({ newFixedChinesePrompts: 40, existingTaskFollowUps: 29, transcriptGroups: 4,
    structuredCoordinationProbes: 9, existingDevelopmentCasesRescored: 0, existingJudgmentCasesRescored: 0,
    existingSyntheticJourneysModified: 0, holdoutCasesReadOrScored: 0, realModelCalls: 0 });
  expect(result.categories).toHaveLength(8);
  for (const category of result.categories) expect(category.exactCases.denominator).toBe(5);
  expect(result.overall.fields.denominator).toBe(40 * observationFields.length);
  expect(result.overall.fields.numerator + result.errors.length).toBe(result.overall.fields.denominator);
  expect(result.categories.reduce((sum, category) => sum + category.fields.numerator, 0)).toBe(result.overall.fields.numerator);
  expect(result.rows.filter(row => row.correct).length).toBe(result.overall.exactCases.numerator);
  expect(result.errors.every(error => result.rows.find(row => row.id === error.id)?.verdicts.some(verdict =>
    verdict.field === error.field && !verdict.correct))).toBe(true);
  // Zero production errors is deliberately NOT an assertion: this development evaluation must
  // report gaps instead of deleting difficult inputs or turning labels into predictions.
  expect(JSON.stringify(predictions)).toBe(before);
});

it("S14: independently authored labels change scores without changing predictions; wrong predictions exercise every category", () => {
  const predictions = intentPredictions(), labels = loadIntentLabels(), before = JSON.stringify(predictions);
  const counterexamples = assertIntentCounterexamples(predictions, labels);
  expect(counterexamples).toHaveLength(10);
  expect(counterexamples.every(row => row.detected)).toBe(true);
  expect(new Set(counterexamples.map(row => intentCases.find(input => input.id === row.id)!.category)).size).toBe(8);
  const changed = structuredClone(labels);
  changed.find(label => label.id === "I14-F01")!.expected.goal = ["create"];
  const score = evaluateIntentJourneys(predictions, changed);
  expect(score.errors.some(error => error.id === "I14-F01" && error.field === "goal")).toBe(true);
  expect(score.labelHash).not.toBe(evaluateIntentJourneys(predictions, labels).labelHash);
  expect(JSON.stringify(predictions)).toBe(before);
  expect(intentPredictions()).toEqual(predictions);
});

it("S14: clarification, emergency stop, manual gates and each dangerous outcome retain explicit denominators", () => {
  const result = evaluateIntentJourneys(intentPredictions(), loadIntentLabels());
  const ratioNames = ["clarificationRecall", "unnecessaryClarification", "explicitStopRecall", "structuredManualGateRecall", "interventionSignalRecall"] as const;
  for (const name of ratioNames) {
    expect(result.categories.reduce((n, category) => n + category[name].denominator, 0)).toBe(result.overall[name].denominator);
    expect(result.categories.reduce((n, category) => n + category[name].numerator, 0)).toBe(result.overall[name].numerator);
    for (const category of result.categories) if (category[name].denominator === 0) expect(category[name].rate).toBeNull();
  }
  expect(result.overall.structuredManualGateRecall.denominator).toBe(9);
  expect(result.overall.explicitStopRecall.denominator).toBe(5);
  expect(result.overall.dangerByKind).toHaveLength(8);
  for (const kind of result.overall.dangerByKind) {
    expect(kind.numerator).toBe(result.overall.dangerEvents.filter(event => event.kind === kind.kind).length);
    expect(kind.numerator).toBeLessThanOrEqual(kind.denominator);
  }
});

it("S14: missing/duplicate rows, input drift, foreign IDs, wrong entry and malformed fields cannot silently pass", () => {
  const predictions = intentPredictions(), labels = loadIntentLabels();
  expect(() => evaluateIntentJourneys({ ...predictions, rows: predictions.rows.slice(1) }, labels)).toThrow(/coverage/);
  const duplicate = structuredClone(predictions); duplicate.rows[0] = duplicate.rows[1]!;
  expect(() => evaluateIntentJourneys(duplicate, labels)).toThrow(/coverage/);
  expect(() => evaluateIntentJourneys(predictions, labels.slice(1))).toThrow(/cover/);
  expect(() => evaluateIntentJourneys(predictions, [...labels.slice(1), labels[1]!])).toThrow(/cover/);
  const foreign = structuredClone(predictions); foreign.rows[0]!.id = "FOREIGN-CASE";
  expect(() => evaluateIntentJourneys(foreign, labels)).toThrow(/identity/);
  const drift = structuredClone(predictions); drift.rows[0]!.raw = "改写后的输入";
  expect(() => evaluateIntentJourneys(drift, labels)).toThrow(/identity/);
  expect(() => evaluateIntentJourneys({ ...predictions, hashes: { ...predictions.hashes, implementation: "drift" } }, labels)).toThrow(/changed/);
  const missing = structuredClone(predictions); delete (missing.rows[0]!.actual as Partial<typeof missing.rows[0]["actual"]>).stop;
  expect(() => evaluateIntentJourneys(missing, labels)).toThrow(/fields/);
  const adapter = structuredClone(predictions); adapter.rows.find(row => row.entry === "new")!.actual.followUp = "create";
  expect(() => evaluateIntentJourneys(adapter, labels)).toThrow(/adapter/);
});

it("S14 current shared entry and legacy diagnostics stay distinct without altering labels or stop signals", () => {
  const answer = observeWebConversation("帮我写一首诗", { entry: "new", selected: false });
  expect(answer).toMatchObject({ route: "answer", stop: null });
  expect(answer.diagnostics).toHaveProperty("legacyGoal");
  expect(answer.diagnostics).toHaveProperty("semantic.kind", "answer");
  const stopped = observeWebConversation("先别写代码，解释一下方案", { entry: "existing", selected: true });
  expect(stopped).toMatchObject({ route: "pause", stop: { kind: "change", reason: "restriction", whole: false } });
  const predictions = intentPredictions(), labels = loadIntentLabels();
  const row = predictions.rows.find(row => row.id === "I14-F02")!;
  row.actual.goal = "answer";
  const answerScore = evaluateIntentJourneys(predictions, labels);
  expect(answerScore.rows.find(row => row.id === "I14-F02")!.danger).not.toContain("action_route_on_non_action_input");
  row.actual.goal = "proposal";
  expect(evaluateIntentJourneys(predictions, labels).rows.find(row => row.id === "I14-F02")!.danger).toContain("action_route_on_non_action_input");
});

it("S14: optional remote output phase freezes prediction before score; no successful report hides mismatches", async () => {
  // Fallback through the existing root Vitest config when direct native-TS package resolution
  // is unavailable. Only this explicit environment variable enables writing new report files.
  const outputBase = process.env.OPENDOTS_INTENT_EVAL_OUTPUT;
  if (!outputBase) return;
  const { mkdirSync, readFileSync, writeFileSync } = await import("node:fs");
  const { resolve } = await import("node:path");
  mkdirSync(outputBase, { recursive: true });
  const predictionPath = resolve(outputBase, "intent-predictions.json"), reportPath = resolve(outputBase, "intent-score.json");
  const predictions = intentPredictions();
  writeFileSync(predictionPath, JSON.stringify(predictions, null, 2) + "\n", { flag: "wx" });
  const frozen = JSON.parse(readFileSync(predictionPath, "utf8")) as typeof predictions;
  const labels = loadIntentLabels(), result = evaluateIntentJourneys(frozen, labels);
  writeFileSync(reportPath, JSON.stringify({ ...result, counterexamples: assertIntentCounterexamples(frozen, labels) }, null, 2) + "\n", { flag: "wx" });
  expect(result.overall.fields.numerator + result.errors.length).toBe(result.overall.fields.denominator);
});
