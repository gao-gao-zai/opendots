// SPDX-License-Identifier: GPL-3.0-or-later
import { conversationIntent, naturalCandidates, naturalExact, referencedFact, requestedConfigChange, sha256Hex, type WorkOrder } from "../../packages/contracts/src/index.ts";
import { goalFollowUp, goalIntent, statusAnswer } from "../../packages/web/src/pages/dots/goalIntent.ts";

/** Observes the production shared entry used by GoalComposer plus its production
 * preview helpers. This is not a browser interaction or successful command run. */
export function observeWebConversation(raw: string, input: {
  entry: "new" | "existing"; selected: boolean; orders?: WorkOrder[]; currentId?: string;
}) {
  const legacyGoal = goalIntent(raw, input.entry);
  const legacyFollow = input.entry === "existing" ? goalFollowUp(raw) : null;
  let semantic = conversationIntent(raw, { source: "owner", reference: input.selected ? "explicit" : "none", entry: input.entry });
  // The shipped composer offers candidates for an unresolved factual pointer.
  if (semantic.kind === "clarify" && semantic.reason === "target" && referencedFact(raw))
    semantic = conversationIntent(raw, { source: "owner", reference: "explicit", entry: input.entry });
  let selection: "current" | "choice" | "none" | "other" = input.selected ? "current" : "none";
  let route: string = semantic.kind;
  let whole: boolean | null = null;
  let stop: { kind: "pause"; whole: boolean } | { kind: "change"; reason: "restriction"; whole: false } | null = null;
  let answer = "";
  let selected = input.selected ? input.orders?.find(order => order.id === input.currentId) : undefined;
  let clarification = semantic.kind === "clarify";
  if (semantic.kind === "fact" || semantic.kind === "control") {
    const operation = semantic.operation;
    const code = (order: WorkOrder) => ({ ...order, code: sha256Hex(JSON.stringify(order.id)).slice(0, 8).toUpperCase() });
    if (selected && operation.address && !naturalExact(code(selected), operation.address)) {
      route = "clarify"; clarification = true; selected = undefined;
    } else if (input.orders && !selected) {
      const candidates = naturalCandidates(input.orders.map(code), operation.address);
      selected = !referencedFact(raw) && candidates.length === 1 && (!operation.address || naturalExact(candidates[0]!, operation.address)) ? candidates[0] : undefined;
      if (!selected) { selection = "choice"; clarification = true; }
    } else if (!input.selected) {
      selection = "choice"; clarification = true;
    }
    if (selected) selection = selected.id === input.currentId ? "current" : "other";
    if (route !== "clarify") {
      route = semantic.kind === "fact" ? "query" : operation.action === "change" ? goalIntent(raw, "existing").action : operation.action;
      if (semantic.kind === "control" && (operation.action === "pause" || operation.reason === "restriction")) {
        route = "pause"; whole = operation.whole;
        stop = operation.reason === "restriction" ? { kind: "change", reason: "restriction", whole: false } : { kind: "pause", whole: operation.whole };
      } else if (operation.action === "resume" || operation.action === "cancel") whole = operation.whole;
      if (semantic.kind === "fact" && (!input.orders || selected)) answer = input.orders && selected ? statusAnswer([selected], raw) : "";
    }
  } else if (semantic.kind === "proposal" || semantic.kind === "config" &&
      !(semantic.intent === "follow-up" || requestedConfigChange(raw)?.field === "patrolIntervalMin")) selection = "none";
  return { route, selection, clarification, whole, stop, answer,
    diagnostics: { semantic, legacyGoal, legacyFollow } };
}
