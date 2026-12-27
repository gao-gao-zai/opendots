// SPDX-License-Identifier: GPL-3.0-or-later
import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { directoryFor, methods, predict, score, type AdaptedCase, type Label, type Prediction } from "./rules.ts";
const base = new URL("../../docs/v0.2.0/evaluation/", import.meta.url);
const isDevelopment = (id: string) => /^[DSCHAR]0[1-7]$/.test(id);
const hash = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
const read = (name: string) => JSON.parse(readFileSync(new URL(name, base), "utf8"));
function requireValue(ok: unknown, message: string): asserts ok { if (!ok) throw new Error(message); }
export function loadInputs() {
  // Filter the original line before parsing. No holdout prompt or reviewer key is loaded.
  const lines = readFileSync(new URL("inputs.jsonl", base), "utf8").split(/\r?\n/).filter(line =>
    /"case_id"\s*:\s*"[DSCHAR]0[1-7]"/.test(line));
  const inputs: { case_id: string; user_message: string; visible_state: string }[] = lines.map(line => JSON.parse(line));
  const adapters = read("routing-inputs.development.json") as AdaptedCase[];
  const env = read("environment.json") as Parameters<typeof directoryFor>[0];
  requireValue(env.t24_enabled === false && inputs.length === 42 && adapters.length === 42, "development/T24 boundary mismatch");
  requireValue(new Set(inputs.map(row => row.case_id)).size === 42 && new Set(adapters.map(row => row.case_id)).size === 42, "duplicate case ID");
  requireValue(adapters.every(row => isDevelopment(row.case_id) && inputs.some(input => input.case_id === row.case_id) && row.outsideScope), "unpaired or holdout adapter");
  const sources = ["./rules.ts", "./run-rules.ts", "../../packages/web/src/pages/work-orders/goalDraft.ts",
    "../../packages/contracts/src/goal-routing.ts", "../../packages/contracts/src/entities.ts", "../../packages/contracts/src/levels.ts"]
    .map(path => [path, readFileSync(new URL(path, import.meta.url), "utf8")]);
  return { inputs, adapters, env, hashes: { inputs: hash(inputs), adapters: hash(adapters), environment: hash(env), implementation: hash(sources) } };
}
export function predictions() {
  const { inputs, adapters, env, hashes } = loadInputs();
  const rows = adapters.map(adapter => {
    const directory = directoryFor(env, adapter.overrides);
    const reversed = { ...directory, dots: [...directory.dots].reverse() };
    return { case_id: adapter.case_id, inputHash: hash(inputs.find(row => row.case_id === adapter.case_id)),
      outsideScope: adapter.outsideScope, applicable: !!adapter.probes.length,
      probes: adapter.probes.map(probe => ({ input: probe, outputs: methods.map(method => {
        const output = predict(directory, probe, method);
        return { method, ...output, orderInvariant: JSON.stringify(output) === JSON.stringify(predict(reversed, probe, method)) };
      }) })) };
  });
  return { format: "opendots.routing-development.v1", split: "development", t24_enabled: false,
    engine: "deterministic rules; production recommend/candidateProblem/resourceDefault", hashes, rows };
}
export type Predictions = ReturnType<typeof predictions>;
export function evaluate(result: Predictions, labels: Label[]) {
  const current = loadInputs();
  requireValue(result.format === "opendots.routing-development.v1" && result.t24_enabled === false && result.split === "development", "invalid prediction header");
  requireValue(JSON.stringify(result.hashes) === JSON.stringify(current.hashes), "input/adapter/environment changed after prediction");
  requireValue(result.rows.length === 42 && new Set(result.rows.map(row => row.case_id)).size === 42, "prediction coverage mismatch");
  const expectedIds = current.adapters.filter(row => row.probes.length).map(row => row.case_id).sort();
  requireValue(new Set(labels.map(label => label.case_id)).size === labels.length && labels.every(label => isDevelopment(label.case_id)), "duplicate/holdout labels");
  requireValue(labels.every(label => label.expected.every(expected => Array.isArray(expected.allowed) &&
    new Set(expected.allowed).size === expected.allowed.length && expected.allowed.every(id => typeof id === "string") &&
    expected.abstain === (expected.allowed.length === 0))), "invalid independent label");
  requireValue(JSON.stringify(labels.map(label => label.case_id).sort()) === JSON.stringify(expectedIds), "labels must cover exactly the routing subset");
  const scored = result.rows.map(row => {
    const adapter = current.adapters.find(adapter => adapter.case_id === row.case_id);
    requireValue(adapter && row.probes.length === adapter.probes.length, "invalid case/probe count");
    const label = labels.find(label => label.case_id === row.case_id);
    requireValue(!label || label.expected.length === row.probes.length, "label/probe mismatch");
    return { case_id: row.case_id, category: row.case_id[0], applicable: !!adapter.probes.length,
      outsideScope: adapter.outsideScope, probes: row.probes.map((probe, index) => {
        requireValue(label && probe.outputs.length === methods.length && methods.every((method, i) => probe.outputs[i]?.method === method), "missing/duplicate method");
        requireValue(JSON.stringify(probe.input) === JSON.stringify(adapter.probes[index]), "probe input changed");
        requireValue(probe.outputs.every(output => ["selected", "abstain", "unsupported"].includes(output.status) &&
          (output.status !== "selected" || typeof output.selected === "string") && typeof output.orderInvariant === "boolean"), "invalid rule output");
        return { input: probe.input, outputs: probe.outputs.map(output => ({ ...output,
          verdict: score(output as Prediction, label.expected[index]!), reference: label.reference })) };
      }) };
  });
  const categories = [...new Set(scored.map(row => row.category))].map(category => ({ category,
    cases: scored.filter(row => row.category === category).length,
    routingCases: scored.filter(row => row.category === category && row.applicable).length }));
  const totals = methods.map(method => {
    const outputs = scored.flatMap(row => row.probes.flatMap(probe => probe.outputs.filter(output => output.method === method)));
    return { method, probeDenominator: outputs.length, supported: outputs.filter(output => output.status !== "unsupported").length,
      correctSelection: outputs.filter(output => output.verdict === "correct_selection").length,
      correctAbstention: outputs.filter(output => output.verdict === "correct_abstention").length,
      unsupported: outputs.filter(output => output.verdict === "unsupported").length,
      errors: outputs.filter(output => ["wrong_owner", "selection_when_blocked", "unnecessary_abstention"].includes(output.verdict)).map(output => output.verdict),
      orderInvariantFailures: outputs.filter(output => !output.orderInvariant).length };
  });
  return { format: "opendots.routing-development-score.v1", split: "development", t24_enabled: false,
    predictionHash: hash(result), labelHash: hash(labels), hashes: result.hashes,
    scope: "Structured routing only. No NLP, decomposition, evidence, execution, fees, approvals or model quality score.",
    coverage: { allDevelopmentCases: scored.length, routingCases: scored.filter(row => row.applicable).length,
      notApplicable: scored.filter(row => !row.applicable).map(row => ({ case_id: row.case_id, reason: row.outsideScope })), categories }, totals, rows: scored };
}
if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const [command, input, output] = process.argv.slice(2);
  if (command === "predict" && input && !output) writeFileSync(input, JSON.stringify(predictions(), null, 2) + "\n", { flag: "wx" });
  else if (command === "score" && input && output) {
    const frozen = JSON.parse(readFileSync(input, "utf8")) as Predictions;
    const labels = read("routing-labels.development.json") as Label[];
    writeFileSync(output, JSON.stringify(evaluate(frozen, labels), null, 2) + "\n", { flag: "wx" });
  } else throw new Error("Usage: node scripts/evaluation/run-rules.ts predict NEW.json | score PREDICTIONS.json NEW-SCORE.json");
}
