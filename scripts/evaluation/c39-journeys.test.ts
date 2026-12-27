// SPDX-License-Identifier: GPL-3.0-or-later
import { expect, it } from "vitest";
import { observeJourneys } from "./journeys.ts";
import { assertJourneyCounterexamples, evaluateJourneys, journeyPredictions, loadJourneyLabels } from "./run-journeys.ts";

it("C39：生产契约与前端规则贯穿合成拆解、澄清、失败、交接及最终交付，独立标签覆盖全部观测", () => {
  const predictions = journeyPredictions();
  const result = evaluateJourneys(predictions, loadJourneyLabels());
  expect(predictions.rows).toEqual(observeJourneys());
  expect(result.errors).toEqual([]);
  expect(result.denominators).toMatchObject({ developmentLedger: 42, originalCasesScored: 0, syntheticJourneys: 4,
    syntheticCheckpointVariants: 35, holdoutCasesReadOrScored: 0 });
  expect(result.categories).toHaveLength(8);
  expect(result.categories.reduce((sum, category) => sum + category.fieldDenominator, 0))
    .toBe(result.denominators.scalarOrStructuredFieldAssertions);
  expect(predictions.coverage.every(row => /^[DSCHAR]0[1-7]$/.test(row.case_id))).toBe(true);
  expect(predictions.t24_enabled).toBe(false);
});

it("C39：八类故意错例分别命中指定字段，评分与预测相互独立且不修改输入", () => {
  const predictions = journeyPredictions(), labels = loadJourneyLabels();
  const before = JSON.stringify(predictions);
  const caught = assertJourneyCounterexamples(predictions, labels);
  expect(caught).toHaveLength(11);
  expect(new Set(caught.map(row => row.category)).size).toBe(8);
  expect(caught.every(row => row.detected)).toBe(true);
  const changed = structuredClone(labels);
  changed.find(label => label.id === "J13")!.expected.delivered = 99;
  expect(evaluateJourneys(predictions, changed).errors.some(error => error.id === "J13" && error.field === "delivered")).toBe(true);
  expect(JSON.stringify(predictions)).toBe(before);
  expect(journeyPredictions()).toEqual(predictions);
});

it("C39：留出编号、输入漂移、漏题、重复标签、缺字段和伪造来源均不能静默通过", () => {
  const predictions = journeyPredictions(), labels = loadJourneyLabels();
  const holdout = structuredClone(predictions); holdout.coverage[0]!.case_id = "D08";
  expect(() => evaluateJourneys(holdout, labels)).toThrow(/holdout/);
  expect(() => evaluateJourneys({ ...predictions, hashes: { ...predictions.hashes, inputs: "drift" } }, labels)).toThrow(/changed/);
  expect(() => evaluateJourneys({ ...predictions, rows: predictions.rows.slice(1) }, labels)).toThrow(/coverage/);
  expect(() => evaluateJourneys(predictions, labels.slice(1))).toThrow(/cover/);
  expect(() => evaluateJourneys(predictions, [...labels.slice(1), labels[1]!])).toThrow(/duplicate/);
  const missing = structuredClone(predictions); delete missing.rows[0]!.actual.dependencies;
  expect(() => evaluateJourneys(missing, labels)).toThrow(/fields/);
  const foreign = structuredClone(predictions); foreign.rows[0]!.sourceCaseIds = ["D08"];
  expect(() => evaluateJourneys(foreign, labels)).toThrow(/observation/);
});


it("C46 四条合成链的每个阶段均按独立预期评分，改口、上游漂移和同版重授不能漏判", () => {
  const predictions = journeyPredictions(), labels = loadJourneyLabels();
  for (const [prefix, count] of [["J", 20], ["K", 5], ["L", 5], ["M", 5]] as const)
    expect(predictions.rows.filter(r => r.id.startsWith(prefix))).toHaveLength(count);
  const bad = structuredClone(predictions);
  for (const row of bad.rows) {
    if (row.id === "K04") row.actual.ready = [0, 1, 2];
    if (row.id === "L04") row.actual.delivered = 2;
    if (row.id === "M03") row.actual.draftCurrent = true;
  }
  expect(evaluateJourneys(bad, labels).errors.map(e => e.id)).toEqual(["K04", "L04", "M03"]);
});
