// SPDX-License-Identifier: GPL-3.0-or-later
import { evidenceControlFingerprint, type Command, type CommandOf } from "@opendots/contracts";
import type { Draft } from "../draft.ts";
import { must, reject } from "./helpers.ts";
import { invalidateSourceEvidence } from "./managed-delivery.ts";
import { archiveWorkOrderAgents } from "./lifecycle.ts";
import { revokeMerges } from "../managed-merge.ts";

type Control = Extract<CommandOf<"work_order.control">["payload"], { action: "clear_evidence" | "expire_evidence" }>;
/** Owner-only loss-of-evidence receipt. This never claims to erase the event journal. */
export function controlSourceEvidence(d: Draft, cmd: Command, p: Control) {
  if (cmd.actor !== "user" || d.viaClient || /^cmd:(bot|console):/.test(cmd.commandId))
    reject("forbidden", "证据引用只能由本人在已解锁的主控逐项核对");
  const order = must(d, "workOrders", p.workOrderId, "任务单"), m = order.managed;
  const c = m?.criteria.find(c => c.id === p.criterionId);
  if (!m || m.supersededBy || m.revision !== p.revision || !c || !c.reviewedAt || !c.source ||
      c.evidenceClearedAt || c.evidenceExpiredAt || p.expectedFingerprint !== evidenceControlFingerprint(order, c.id))
    reject("conflict", "证据、版本或引用状态已变化，请重新核对");
  const cleared = p.action === "clear_evidence";
  const reason = cleared ? "来源证据引用已清除，请修订并重新核对" : "来源证据已由本人标记过期，请修订并重新核对";
  const criteria = m.criteria.map(criterion => criterion.id !== c.id ? criterion : {
    ...criterion, ...(cleared ? { evidence: undefined, evidenceClearedAt: d.now } : { evidenceExpiredAt: d.now }),
  });
  revokeMerges(d, order.id);
  if (order.status === "working" && m.agentId) archiveWorkOrderAgents(d, order.id, { reason, silentImmediateStop: true });
  d.update("workOrders", order.id, { managed: { ...m, criteria,
    ...(order.status === "working" && { paused: true }),
    deliverySummary: undefined, deliverySummaryVersion: (m.deliverySummaryVersion ?? 0) + 1 },
    ...(order.status === "completed" && { result: "保留原验收判定；" + reason }), updatedAt: d.now });
  const affected = invalidateSourceEvidence(d, order.id, reason);
  d.result = { workOrderId: order.id, criterionId: c.id, cleared, expired: !cleared, affected };
}
