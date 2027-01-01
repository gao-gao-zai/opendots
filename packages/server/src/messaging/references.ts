// SPDX-License-Identifier: GPL-3.0-or-later
import { createHash } from "node:crypto";
import type { Request } from "@opendots/contracts";

/** A location only. Neither a short code nor a stored card reference grants an action. */
export interface CardReference { target: string; revision: number }
const requestPrefix = "request:";
export function requestReference(request: Request): CardReference {
  return { target: requestPrefix + request.id,
    // This private receipt column is a fingerprint, not a request or task revision.
    revision: Number.parseInt(createHash("sha256").update(JSON.stringify(request)).digest("hex").slice(0, 12), 16) + 1 };
}
export function referencedRequest(reference: CardReference | undefined) {
  return reference?.target.startsWith(requestPrefix) ? reference.target.slice(requestPrefix.length) : undefined;
}

/** Plain agreement locates a decision; it never consumes one or calls a model. */
export function decisionHint(text: string) {
  return /^(?:(?:我|本人)?(?:已|已经)?(?:批准了?|同意了?|确认了?)|可以执行了?|按建议(?:办|修)|approve|approved|yes)[。！!\s]*$/iu.test(text.trim());
}
export function activityQuery(text: string) {
  return /^(?:查看|看看|打开)?(?:我的)?(?:活动|待办|需要我处理的(?:事|事项)?|需要我决定的(?:事|事项)?|有哪些待办)[。？?！!\s]*$/u.test(text.trim());
}
