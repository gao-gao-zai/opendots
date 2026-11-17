// SPDX-License-Identifier: GPL-3.0-or-later
// Dot 之间的一条消息（DotMail，m2-spec 2.1、3.5）：谁发给谁、求助还是通知、标题、正文、待决策问题、引用。
// 正文是 Dot 写的，按纯文本显示。对话页的抽屉、任务单详情共用；样子在 styles/conversation.css（cv-mail）。
import type { DotMail, WorkOrderRefs } from "@opendots/contracts";
import { dotMailKind, label } from "../i18n/zh.ts";
import { AgentLink, DotLink, WorkOrderLink } from "./links.tsx";
import { When } from "../pages/dots/When.tsx";
import { Tag } from "./Status.tsx";
import { Fold, MetaLine } from "./ui.tsx";

/** 引用：分支、提交、文件路径、Agent。全空时不显示。 */
export function RefsView({ refs }: { refs: WorkOrderRefs | null | undefined }) {
  if (!refs) return null;
  const { branches = [], commits = [], paths = [], agentIds = [] } = refs;
  if (!branches.length && !commits.length && !paths.length && !agentIds.length) return null;
  return (
    <dl className="kv cv-refs">
      {branches.length > 0 && (
        <>
          <dt>分支</dt>
          <dd>{branches.map((b) => <code key={b}>{b} </code>)}</dd>
        </>
      )}
      {commits.length > 0 && (
        <>
          <dt>提交</dt>
          <dd>{commits.map((c) => <code key={c}>{c.slice(0, 12)} </code>)}</dd>
        </>
      )}
      {paths.length > 0 && (
        <>
          <dt>文件</dt>
          <dd>{paths.map((p) => <code key={p}>{p} </code>)}</dd>
        </>
      )}
      {agentIds.length > 0 && (
        <>
          <dt>Agent</dt>
          <dd>
            {agentIds.map((id, i) => (
              <span key={id}>
                {i > 0 && "、"}
                <AgentLink agentId={id} />
              </span>
            ))}
          </dd>
        </>
      )}
    </dl>
  );
}

export function DotMailCard({ mail: m, showWorkOrder = true }: { mail: DotMail; showWorkOrder?: boolean }) {
  return (
    <div className="cv-mail">
      <div className="cv-mail-head">
        <Tag tone={m.kind === "help" ? "warn" : undefined}>{label(dotMailKind, m.kind)}</Tag>
        <span className="cv-mail-title">{m.title}</span>
      </div>
      <div className="cv-mail-meta">
        <MetaLine
          parts={[
            <>
              <DotLink dotId={m.fromDotId} /> → <DotLink dotId={m.toDotId} />
            </>,
            showWorkOrder && m.workOrderId && <WorkOrderLink workOrderId={m.workOrderId} />,
            m.replyToMailId && "回复上一条",
            <When iso={m.createdAt} />,
          ]}
        />
      </div>
      <Fold summary="正文">
        <div className="msg-text">{m.body || <span className="muted">（没有正文）</span>}</div>
        {m.decisionsNeeded.length > 0 && (
          <div className="cv-mail-decisions">
            <h4>待决策：</h4>
            <ul>
              {m.decisionsNeeded.map((q, i) => (
                <li key={i} className="msg-text">{q}</li>
              ))}
            </ul>
          </div>
        )}
        <RefsView refs={m.refs} />
        {m.forwardedReports.length > 0 && <div className="small muted">附了 {m.forwardedReports.length} 份原始报告</div>}
      </Fold>
    </div>
  );
}
