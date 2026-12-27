// SPDX-License-Identifier: GPL-3.0-or-later
import type { Proposal } from "../http/goal-preview.ts";

export type RemotePlan = {
  title: string; questions: string[]; globalQuestions?: string[];
  items: Pick<Proposal["items"][number], "title" | "description" | "criteria" | "dependsOn" | "questions">[];
};
export type PlanSelection = { index: number; answers?: string[] };

export function remotePlan(proposal: Proposal): RemotePlan {
  return { title: proposal.title, questions: proposal.questions, globalQuestions: proposal.globalQuestions,
    items: proposal.items.map(({ title, description, criteria, dependsOn, questions }) =>
      ({ title, description, criteria, dependsOn, ...(questions?.length && { questions }) })) };
}

function answered(questions: readonly string[], answers: readonly string[]) {
  return questions.length === answers.length && answers.every(a => a.trim().length > 0 && a.length <= 1000);
}

// An older producer's aggregate questions remain globally blocking. Only an
// explicit globalQuestions envelope permits advancing an independent branch.
export function selectRemotePlan(plan: RemotePlan, selected: readonly PlanSelection[], globalAnswers: readonly string[] = []) {
  const global = plan.globalQuestions ?? plan.questions;
  if (!answered(global, globalAnswers) || !selected.length || selected.length > 16) return null;
  const indices = selected.map(s => s.index);
  if (new Set(indices).size !== indices.length || indices.some((i, n) => !Number.isInteger(i) ||
      i < 0 || i >= plan.items.length || (n > 0 && i <= indices[n - 1]!))) return null;
  const mapping = new Map(indices.map((index, position) => [index, position]));
  const items = [];
  for (const selection of selected) {
    const item = plan.items[selection.index]!;
    const questions = item.questions ?? [], answers = selection.answers ?? [];
    if (!answered(questions, answers) || item.dependsOn.some(i => !mapping.has(i) || i >= selection.index)) return null;
    const clarification = [...global.map((q, i) => q + "：" + globalAnswers[i]!.trim()),
      ...questions.map((q, i) => q + "：" + answers[i]!.trim())];
    const description = item.description + (clarification.length ? "\n\n本人补充（仅本项）：\n" + clarification.join("\n") : "");
    if (description.length > 12000) return null;
    items.push({ title: item.title, description, criteria: item.criteria,
      dependsOn: item.dependsOn.map(i => mapping.get(i)!) });
  }
  return { items, remaining: plan.items.flatMap((item, index) => mapping.has(index) ? [] : [{ index, ...item }]) };
}
