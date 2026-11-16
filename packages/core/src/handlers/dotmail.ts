// SPDX-License-Identifier: GPL-3.0-or-later
// Dot 之间的消息（m2-spec 3.5，D-58）：dot_send 发求助和通知。任务单不能夹在消息里发（3.5）：派活只走 work_order_create。
import type { DotMail } from "@opendots/contracts";
import type { HandlerMap } from "../decide.ts";
import { callerDot, must, reject, roleOf } from "./helpers.ts";
import { deliverFromDot, hourlyLimitHit, oldSessionProblem, recipientNote } from "./dotmail-deliver.ts";
import { decisionsLines, refsLines, resolveForwardReports } from "./workorder-rules.ts";

type H = Pick<HandlerMap, "dot.mail.send">;

const KIND_LABEL = { help: "求助", notice: "通知" } as const;

/** 正文由平台拼：标题、正文、待决策问题、引用（m2-spec 3.5）。来源是 dot，渲染信封时整段转义（D-135）。 */
export function mailBody(m: Pick<DotMail, "kind" | "title" | "body" | "decisionsNeeded" | "refs">): string {
  const parts = [`【${KIND_LABEL[m.kind]}】${m.title}`];
  if (m.body) parts.push(m.body);
  const ds = decisionsLines(m.decisionsNeeded, "待你拍板的问题：");
  if (ds.length) parts.push(ds.join("\n"));
  const rs = refsLines(m.refs);
  if (rs.length) parts.push(rs.join("\n"));
  return parts.join("\n\n");
}

export const dotMailHandlers: H = {
  "dot.mail.send"(d, cmd) {
    // 可选的任务单、回复编号写成空串的，当成没写（存 null，不存空串）。
    const p = { ...cmd.body.payload, workOrderId: cmd.body.payload.workOrderId || null, replyToMailId: cmd.body.payload.replyToMailId || null };
    // 两种身份都能发（m2-spec 3.2）：总 Dot 和每个专业 Dot 之间双向，专业 Dot 之间双向。
    const from = callerDot(d, cmd) ?? must(d, "dots", p.dotId, "Dot");
    const to = d.get("dots", p.toDotId);
    if (!to) reject("not_found", `收件方 ${p.toDotId} 不存在`);
    if (to.id === from.id) reject("bad_request", "不能发给自己");
    const old = oldSessionProblem(d, to);
    if (old) reject("invalid_state", old);
    if (p.workOrderId) {
      const wo = must(d, "workOrders", p.workOrderId, "任务单");
      if (wo.dotId !== from.id && wo.issuerDotId !== from.id) reject("forbidden", "这张任务单不是你办理或下发的");
    }
    // 回复链最多 settings.dots.mailMaxDepth 层（m2-spec 3.5 防来回，D-181）：不是回复的为 0，回复为被回复那条加一。
    let depth = 0;
    if (p.replyToMailId) {
      const parent = must(d, "dotMails", p.replyToMailId, "消息");
      if (parent.toDotId !== from.id) reject("forbidden", "只能回复发给你的消息");
      depth = parent.depth + 1;
      const maxDepth = d.settings().dots.mailMaxDepth;
      if (depth > maxDepth) reject("limit_exceeded", `回复链最多 ${maxDepth} 层，来回太多次，先用 ask_user 问用户`);
    }
    // 原始报告只有专业 Dot 能转交，Agent 必须是它自己的（m2-spec 3.5）；refs.agentIds 只是引用，不校验，收件方照样不能操作那些 Agent。
    if (p.forwardReports.length > 0 && roleOf(from) !== "specialist") reject("forbidden", "只有专业 Dot 能转交 Agent 的原始报告");
    const forwarded = resolveForwardReports(d, p.forwardReports, (a) => (a.dotId === from.id ? null : `Agent ${a.id} 不归你管`));
    // 限频（m2-spec 3.5）：同一对 Dot（发件 → 收件）一小时最多 settings.dots.mailPerPairPerHour 条。
    const perHour = d.settings().dots.mailPerPairPerHour;
    const recent = d.find("dotMails", { fromDotId: from.id, toDotId: to.id }, { orderBy: "createdAt", desc: true, limit: perHour });
    if (hourlyLimitHit(d, recent, perHour)) reject("limit_exceeded", "消息太频繁，先等对方回复");

    const mailId = d.newId("dotMail");
    const content = { kind: p.kind, title: p.title, body: p.body, decisionsNeeded: p.decisionsNeeded, refs: p.refs };
    const dl = deliverFromDot(
      d,
      to,
      from,
      {
        kind: "dot_mail",
        text: mailBody(content),
        attrs: {
          from_dot: from.id,
          mail: mailId,
          mail_kind: p.kind,
          ...(p.workOrderId ? { work_order: p.workOrderId } : {}),
          ...(p.replyToMailId ? { reply_to: p.replyToMailId } : {}),
        },
      },
      { reports: forwarded, via: { kind: "mail", mailId, workOrderId: p.workOrderId } },
    );
    d.put("dotMails", {
      id: mailId,
      fromDotId: from.id,
      toDotId: to.id,
      kind: p.kind,
      workOrderId: p.workOrderId,
      replyToMailId: p.replyToMailId,
      depth,
      title: p.title,
      body: p.body,
      decisionsNeeded: p.decisionsNeeded,
      refs: p.refs,
      forwardedReports: forwarded.map((r) => r.ref),
      deliveryId: dl.id,
      createdAt: d.now,
    });
    const note = recipientNote(to);
    d.result = { mailId, ...(note ? { note } : {}) };
  },
};
