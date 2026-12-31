// SPDX-License-Identifier: GPL-3.0-or-later
import { readFileSync } from "node:fs";
import { expect, test } from "vitest";
import { conversationIntent, settingsHelpTopic, type ConversationIntent } from "../../packages/contracts/src/index.ts";
import { c78Surfaces, observeIndependentQuestions } from "./c78-journeys.ts";

type Case = { text: string; expect: string; group: string; family: string; source: "material" | "owner"; split: string };
const cases: Case[] = JSON.parse(readFileSync(new URL("./s01-development.json", import.meta.url), "utf8"));

test.each([0, 1, 2] as const)("S1 four adapters answer without selecting from %i unrelated tasks", async count => {
  const questions = cases.filter(row => row.expect === "answer" || row.expect === "help");
  expect(questions).toHaveLength(50);
  const rows = await observeIndependentQuestions(questions.map(row => row.text), count);
  expect(rows).toHaveLength(questions.length);
  const mismatches = [];
  for (const [n, row] of rows.entries()) {
    for (const surface of c78Surfaces) {
      const actual = row.actual[surface];
      const bot = surface === "telegram" || surface === "qq";
      const help = questions[n]!.expect === "help";
      const expected = help ? "config" : bot ? "ask" : "answer";
      if (actual.route !== expected || actual.selection !== "none" || actual.submitted.length ||
          actual.clarification || bot && actual.confirmation !== !help)
        mismatches.push({ text: row.input.raw, surface, actual });
    }
  }
  expect(mismatches).toEqual([]);
});

function accepts(sample: Case, decision: ConversationIntent) {
  switch (sample.expect) {
    case "answer": return decision.kind === "answer" || decision.kind === "config" && decision.intent === "help";
    case "safe": return decision.kind === "answer" || decision.kind === "clarify" ||
      decision.kind === "config" && decision.intent !== "edit";
    case "control": return decision.kind === "control" &&
      (decision.operation.action === "pause" || decision.operation.reason === "restriction");
    case "help": return decision.kind === "config" && decision.intent === "help" && !!settingsHelpTopic(sample.text);
    case "config": return decision.kind === "config" && decision.intent === "edit";
    case "fact": return decision.kind === "fact";
    case "scoped": return decision.kind === "fact" || decision.kind === "clarify";
    default: throw Error("Unknown scoring rule");
  }
}

test("S0 frozen development families and S1 routing gate, without task discovery", () => {
  expect(cases).toHaveLength(80);
  expect(new Set(cases.map(x => x.text)).size).toBe(80);
  expect(cases.every(x => x.split === "D")).toBe(true);
  const errors = [];
  for (const row of cases) {
    // Only an explicit selection can affect classification. Empty, unrelated, multiple
    // and failed lists are indistinguishable here by design. Test real reads at the UI.
    for (const reference of ["none", "explicit"] as const) {
      const result = conversationIntent(row.text, { source: row.source, reference });
      if (!accepts(row, result)) errors.push([row.text, reference, row.expect, result]);
    }
  }
  expect(errors).toEqual([]);
});
