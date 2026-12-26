// SPDX-License-Identifier: GPL-3.0-or-later
import { GoalExtend, WORK_ORDER_TERMINAL, type WorkOrder } from "@opendots/contracts";
import { goalPreview, needsClarification, type Directory, type ItemDraft } from "./goalDraft.ts";

/** Construct one append against the complete, freshly read version vector. */
export function continuationPreview(d: Directory, goalId: string, items: readonly ItemDraft[],
  created: Readonly<Record<number, string>>, orders: readonly WorkOrder[], index: number, globallyBlocked = false) {
  const draft = items[index];
  const root = orders[0]?.managed;
  if (!draft || created[index] || globallyBlocked || needsClarification(draft) || !root?.coordination ||
      root.goalId !== goalId || !root.members?.length || root.members.length >= 16 ||
      orders.length !== root.members.length || new Set(orders.map(o => o.id)).size !== orders.length ||
      root.members.some(id => !orders.some(o => o.id === id)) ||
      Object.values(created).some(id => !root.members!.includes(id)) ||
      orders.some(o => !o.managed || o.managed.goalId !== goalId || o.managed.supersededBy ||
        JSON.stringify(o.managed.members) !== JSON.stringify(root.members) ||
        JSON.stringify(o.managed.coordination) !== JSON.stringify(root.coordination)) ||
      !orders.some(o => !WORK_ORDER_TERMINAL.includes(o.status) && !o.managed?.paused && !o.managed?.blockedBy)) return null;
  if (draft.dependsOn.some(n => !Number.isInteger(n) || n < 0 || n >= index || !created[n])) return null;
  const dependsOn = [...new Set([...draft.dependsOn.map(n => created[n]!), ...(draft.waitFor ?? [])])];
  if (dependsOn.some(id => !orders.some(o => o.id === id && !["failed", "rejected", "canceled"].includes(o.status)))) return null;
  const item = goalPreview(d, draft.title || root.goalTitle, [{ ...draft, dependsOn: [] }])?.items[0];
  if (!item) return null;
  const chief = d.dots.find(x => x.role === "chief" && !x.archivedAt && !x.rotating && !x.compacting && ["idle", "running"].includes(x.status));
  const source = d.dots.find(x => x.id === root.coordination!.coordinatorId && !x.archivedAt && !x.rotating);
  const owner = d.dots.find(x => x.id === item.dotId);
  if (!chief || !source || !owner) return null;
  const { dependsOn: _indices, ...details } = item;
  return GoalExtend.safeParse({ goalId, conversation: { dotId: source.id, sessionId: source.currentSessionId },
    consent: { chiefId: chief.id, generation: chief.contextGeneration ?? 1, confirmed: true },
    ownerGeneration: owner.contextGeneration ?? 1, item: details, dependsOn,
    revisions: orders.map(o => ({ workOrderId: o.id, revision: o.managed!.revision })),
  }).data ?? null;
}
