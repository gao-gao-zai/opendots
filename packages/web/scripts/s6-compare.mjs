// SPDX-License-Identifier: GPL-3.0-or-later
// node scripts/s6-compare.mjs baseline.json candidate.json
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
const [baselinePath, candidatePath] = process.argv.slice(2);
assert.ok(baselinePath && candidatePath, "provide baseline.json and candidate.json");
const baseline = JSON.parse(readFileSync(baselinePath, "utf8"));
const candidate = JSON.parse(readFileSync(candidatePath, "utf8"));
assert.ok(baseline.s6 && candidate.s6 && !baseline.error && !candidate.error, "both complete runs must pass correctness checks");
assert.deepEqual(baseline.browser, candidate.browser, "browser and viewport must match");
assert.equal(baseline.node, candidate.node, "Node versions must match");
assert.equal(baseline.samples, candidate.samples, "sample counts must match");
assert.deepEqual(baseline.groups.map(group => group.kind).sort(), candidate.groups.map(group => group.kind).sort(), "same scenario set required");
const comparison = candidate.groups.map(after => {
  const before = baseline.groups.find(group => group.kind === after.kind);
  assert.equal(before.n, after.n);
  return { kind: after.kind, n: after.n, baselineMedianMs: before.medianMs, candidateMedianMs: after.medianMs,
    medianChangePercent: before.medianMs ? 100 * (after.medianMs / before.medianMs - 1) : null,
    baselineP95Ms: before.p95Ms, candidateP95Ms: after.p95Ms, baselineMaxMs: before.maxMs, candidateMaxMs: after.maxMs,
    review: after.medianMs > before.medianMs * 1.2 };
});
console.log(JSON.stringify({ baseline: baseline.label ?? baselinePath, candidate: candidate.label ?? candidatePath, comparison,
  note: "A >20% median regression requests fixed-load alternating-order review; it is not proof of a regression or a universal browser latency threshold." }, null, 2));
