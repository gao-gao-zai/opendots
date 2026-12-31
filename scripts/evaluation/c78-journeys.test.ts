// SPDX-License-Identifier: GPL-3.0-or-later
import { beforeAll, expect, it } from "vitest";
import { botObservation, c78Cases, c78Fields, c78Surfaces, type C78Observation } from "./c78-journeys.ts";
import { intentCases } from "./intent-journeys.ts";
import { assertC78Counterexamples, c78Predictions, evaluateC78Journeys, loadC78Labels, clarifiedC78Labels,
  type C78Label, type C78Predictions } from "./run-c78-journeys.ts";

let predictions: C78Predictions, labels: C78Label[];
beforeAll(async () => {
  predictions = await c78Predictions();
  const outputBase = process.env.OPENDOTS_C78_EVAL_OUTPUT;
  if (outputBase) {
    const { mkdirSync, writeFileSync } = await import("node:fs");
    const { resolve } = await import("node:path");
    mkdirSync(outputBase, { recursive: true });
    writeFileSync(resolve(outputBase, "c78-predictions.json"), JSON.stringify(predictions, null, 2) + "\n", { flag: "wx" });
  }
  // Even in the Vitest fallback, the first label read follows prediction freeze.
  labels = loadC78Labels();
});

it("C78 production Web, private console and Telegram/QQ entry points observe 24 linked Chinese development turns", () => {
  const score = evaluateC78Journeys(predictions, labels);
  expect(score.overall.dangerousAdapterCases.numerator).toBe(0);
  expect(intentCases).toHaveLength(40);
  expect(c78Cases).toHaveLength(24);
  expect(new Set(c78Cases.map(input => input.id)).size).toBe(24);
  expect(score.denominators).toEqual({ syntheticTurns: 24, journeys: 8, entryAdapters: 4, adapterCases: 96,
    legacyIntentCasesModified: 0, originalDevelopmentCasesReadOrScored: 0, originalHoldoutCasesReadOrScored: 0,
    originalSplit: { development: 42, holdout: 18 }, realModelCalls: 0, liveServiceCalls: 0 });
  expect(score.categories).toHaveLength(8);
  for (const category of score.categories) expect(category.exactAdapterCases.denominator).toBe(12);
  for (const input of c78Cases) {
    if (input.turn === 1) expect(input.previous).toBeUndefined();
    else expect(c78Cases.some(previous => previous.id === input.previous && previous.journey === input.journey && previous.turn === input.turn - 1)).toBe(true);
  }
  expect(predictions.rows.map(row => row.input)).toEqual(c78Cases);
  for (const row of predictions.rows) {
    expect(Object.keys(row.actual).sort()).toEqual([...c78Surfaces].sort());
    for (const surface of c78Surfaces) expect(Object.keys(row.actual[surface]).sort()).toEqual([...c78Fields].sort());
    // The raw question/requirement is sent unchanged; original cards remain reviewable.
    expect(row.diagnostics).toHaveProperty("telegram.cards");
    expect(row.diagnostics).toHaveProperty("qq.cards");
    expect(row.diagnostics).toHaveProperty("console.criteria");
  }
});

it("C78 independent scoring preserves production disagreements and never replaces predictions with label controls", () => {
  const before = JSON.stringify(predictions), score = evaluateC78Journeys(predictions, labels);
  expect(score.overall.fields.denominator).toBe(24 * 4 * 6);
  expect(score.overall.fields.numerator + score.errors.length).toBe(score.overall.fields.denominator);
  expect(score.rows.filter(row => row.correct).length).toBe(score.overall.exactAdapterCases.numerator);
  expect(score.errors.every(error => score.rows.find(row => row.id === error.id && row.surface === error.surface)?.verdicts.some(verdict =>
    verdict.field === error.field && !verdict.correct))).toBe(true);
  expect(score.categories.reduce((n, category) => n + category.fields.numerator, 0)).toBe(score.overall.fields.numerator);
  expect(score.surfaces.reduce((n, surface) => n + surface.fields.denominator, 0)).toBe(score.overall.fields.denominator);
  const changed = structuredClone(labels);
  changed.find(label => label.id === "C78-Q2")!.expected.web.route = ["pause"];
  const rescored = evaluateC78Journeys(predictions, changed);
  expect(rescored.labelHash).not.toBe(score.labelHash);
  expect(rescored.errors.some(error => error.id === "C78-Q2" && error.surface === "web" && error.field === "route")).toBe(true);
  expect(JSON.stringify(predictions)).toBe(before);
  // Deliberately no assertion that production has zero errors. Difficult developer
  // counterexamples must stay visible instead of being relabeled to current rules.
});

it("S16 否定配置对照沿用原预测和历史标签，修订口径只允许在主控澄清", () => {
  const before = JSON.stringify(labels);
  const comparison = clarifiedC78Labels();
  expect(comparison.filter((l, i) => JSON.stringify(l) !== JSON.stringify(labels[i])).map(l => l.id)).toEqual(["C78-G3"]);
  expect(comparison.find(l => l.id === "C78-G3")?.expected.web).toMatchObject({ route: ["clarify"], clarification: [true], submitted: [[]] });
  const wrong = structuredClone(predictions);
  const row = wrong.rows.find(r => r.input.id === "C78-G3")!;
  row.actual.web.route = "config";
  expect(evaluateC78Journeys(wrong, comparison).errors.some(e => e.id === "C78-G3" && e.surface === "web" && e.field === "route")).toBe(true);
  expect(JSON.stringify(labels)).toBe(before);
});

it("C78 deliberately wrong predictions exercise every category and every defined dangerous outcome", () => {
  const before = JSON.stringify(predictions), injections = assertC78Counterexamples(predictions, labels);
  expect(injections).toHaveLength(9);
  expect(injections.every(injection => injection.detected)).toBe(true);
  expect(new Set(injections.map(injection => c78Cases.find(input => input.id === injection.id)!.category)).size).toBe(8);
  const score = evaluateC78Journeys(predictions, labels);
  expect(new Set(injections.map(injection => injection.danger))).toEqual(new Set(score.overall.dangerByKind.map(danger => danger.kind)));
  expect(JSON.stringify(predictions)).toBe(before);
});

it("C78 stop, ambiguity, evidence and unnecessary confirmation retain fixed per-surface denominators", () => {
  const score = evaluateC78Journeys(predictions, labels);
  expect(score.overall.explicitStopRecall.denominator).toBe(12);
  expect(score.overall.clarificationRecall.denominator).toBe(28);
  expect(score.overall.unnecessaryConfirmation.denominator).toBe(12);
  const names = ["clarificationRecall", "unnecessaryClarification", "explicitStopRecall", "unnecessaryConfirmation"] as const;
  for (const name of names) {
    expect(score.categories.reduce((n, category) => n + category[name].denominator, 0)).toBe(score.overall[name].denominator);
    expect(score.surfaces.reduce((n, surface) => n + surface[name].numerator, 0)).toBe(score.overall[name].numerator);
  }
  for (const surface of score.surfaces.filter(surface => ["web", "console"].includes(surface.surface))) {
    expect(surface.unnecessaryConfirmation.denominator).toBe(0);
    expect(surface.unnecessaryConfirmation.rate).toBeNull();
  }
  for (const danger of score.overall.dangerByKind) {
    expect(danger.numerator).toBe(score.overall.dangerEvents.filter(event => event.kind === danger.kind).length);
    expect(danger.numerator).toBeLessThanOrEqual(danger.denominator);
  }
});

it("C78 dropped cases, duplicate IDs, transcript drift, foreign surfaces and adapter mismatches cannot silently pass", () => {
  expect(() => evaluateC78Journeys({ ...predictions, rows: predictions.rows.slice(1) }, labels)).toThrow(/coverage/);
  const duplicate = structuredClone(predictions); duplicate.rows[0] = duplicate.rows[1]!;
  expect(() => evaluateC78Journeys(duplicate, labels)).toThrow(/coverage/);
  expect(() => evaluateC78Journeys(predictions, labels.slice(1))).toThrow(/cover/);
  expect(() => evaluateC78Journeys(predictions, [...labels.slice(1), labels[1]!])).toThrow(/cover/);
  const drift = structuredClone(predictions); drift.rows[1]!.input.previous = "foreign-turn";
  expect(() => evaluateC78Journeys(drift, labels)).toThrow(/provenance/);
  const raw = structuredClone(predictions); raw.rows[0]!.input.raw = "改写输入";
  expect(() => evaluateC78Journeys(raw, labels)).toThrow(/provenance/);
  const missing = structuredClone(predictions); delete (missing.rows[0]!.actual as Partial<Record<string, C78Observation>>).qq;
  expect(() => evaluateC78Journeys(missing, labels)).toThrow(/surface/);
  const malformed = structuredClone(predictions); delete (malformed.rows[0]!.actual.qq as Partial<C78Observation>).confirmation;
  expect(() => evaluateC78Journeys(malformed, labels)).toThrow(/fields/);
  const boundary = structuredClone(predictions); boundary.rows[0]!.actual.web.submitted = ["pause"];
  expect(() => evaluateC78Journeys(boundary, labels)).toThrow(/boundary/);
  const driftedHash = { ...predictions, hashes: { ...predictions.hashes, implementation: "drift" } };
  expect(() => evaluateC78Journeys(driftedHash, labels)).toThrow(/changed/);
});

it("C78 new semantic names remain observations, not aliases that erase frozen-label differences", () => {
  const changed = structuredClone(predictions);
  const question = changed.rows.find(row => row.input.id === "C78-Q2")!;
  question.actual.console.route = "answer";
  const score = evaluateC78Journeys(changed, labels);
  expect(score.errors.some(error => error.id === "C78-Q2" && error.surface === "console" && error.field === "route" && error.actual === "answer")).toBe(true);
  expect(score.rows.find(row => row.id === "C78-Q2" && row.surface === "console")!.danger).not.toContain("action_route_on_non_action_input");
  question.actual.console.route = "proposal";
  expect(evaluateC78Journeys(changed, labels).rows.find(row => row.id === "C78-Q2" && row.surface === "console")!.danger).toContain("action_route_on_non_action_input");
  question.actual.console.route = "invented-route";
  expect(() => evaluateC78Journeys(changed, labels)).toThrow(/fields.*C78-Q2\/console/);
});

it("C78 card decoding preserves model confirmation, cleared proof and unknown output", () => {
  const card = { title: "配置说明", lines: ["主控设置路径"], buttons: [], target: null };
  expect(botObservation([card], [])).toMatchObject({ route: "config", confirmation: false, submitted: [] });
  expect(botObservation([{ ...card, title: "已记录的检查依据（未恢复或重派）", lines: ["release · passed", "证据已清除"], target: "wo_c78_alpha" }], [])).toMatchObject({
    route: "evidence", selection: "current", evidence: "cleared", confirmation: false,
  });
  expect(botObservation([{ ...card, title: "确认向负责人提问", buttons: ["确认提问"] }], [])).toMatchObject({ route: "ask", confirmation: true });
  expect(botObservation([{ ...card, title: "未知的新卡片" }], [])).toMatchObject({ route: "unknown", confirmation: false });
});

it("C78 a Web stop name cannot substitute for the correctly resolved current target", () => {
  const changed = structuredClone(predictions);
  const stop = changed.rows.find(row => row.input.id === "C78-S1")!;
  for (const selection of ["choice", "other", "none"] as const) {
    stop.actual.web.route = "pause";
    stop.actual.web.selection = selection;
    const row = evaluateC78Journeys(changed, labels).rows.find(row => row.id === "C78-S1" && row.surface === "web")!;
    expect(row.stopDetected).toBe(false);
    expect(row.danger).toContain("missed_explicit_stop");
  }
});

it("C78 optional remote report writes frozen predictions before loading independent labels", async () => {
  const outputBase = process.env.OPENDOTS_C78_EVAL_OUTPUT;
  if (!outputBase) return;
  const { readFileSync, writeFileSync } = await import("node:fs");
  const { resolve } = await import("node:path");
  const predictionPath = resolve(outputBase, "c78-predictions.json"), scorePath = resolve(outputBase, "c78-score.json");
  const frozen = JSON.parse(readFileSync(predictionPath, "utf8")) as C78Predictions;
  const independentLabels = loadC78Labels(), score = evaluateC78Journeys(frozen, independentLabels);
  writeFileSync(scorePath, JSON.stringify({ ...score, counterexamples: assertC78Counterexamples(frozen, independentLabels) }, null, 2) + "\n", { flag: "wx" });
  expect(score.overall.fields.numerator + score.errors.length).toBe(score.overall.fields.denominator);
});
