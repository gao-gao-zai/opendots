// SPDX-License-Identifier: GPL-3.0-or-later
// 信封里的条目按来源和种类显示成卡片（m1-spec 3.3）。
import type { EnvelopeItem, ParsedEnvelope } from "../lib/envelope.ts";
import { links } from "../lib/router.ts";
import { deliveryKind, deliverySource, label } from "../i18n/zh.ts";
import { Id, Time } from "./ui.tsx";

/** 带编号的属性显示成链接。 */
function AttrValue({ name, value }: { name: string; value: string }) {
  if (name === "agent") return <a href={links.agent(value)}><Id id={value} /></a>;
  if (name === "dot") return <a href={links.dot(value)}><Id id={value} /></a>;
  if (/_id$|^(work_order|request|check|merge|workspace|turn|item)$/.test(name)) return <Id id={value} />;
  return <span>{value}</span>;
}

const ATTR_LABELS: Record<string, string> = {
  agent: "Agent",
  work_order: "任务单",
  request: "请求",
  check: "检查",
  merge: "合并",
  workspace: "工作区",
  turn: "轮次",
  path: "路径",
};

export function EnvelopeItemCard({ item }: { item: EnvelopeItem }) {
  // Agent 发来的条目把 agent 属性并进“来自”里，不重复显示。
  const fromAgent = item.source === "agent" ? item.attrs["agent"] : undefined;
  const attrs = Object.entries(item.attrs).filter(([k]) => !(fromAgent && k === "agent"));
  const source = label(deliverySource, item.source);
  return (
    <div className={`env src-${item.source}`}>
      <div className="env-head">
        <span className="kind">{label(deliveryKind, item.kind)}</span>
        <span className="muted">
          {fromAgent ? (
            <>
              来自 Agent <AttrValue name="agent" value={fromAgent} />
            </>
          ) : (
            `来自${/^[A-Za-z]/.test(source) ? " " : ""}${source}`
          )}
        </span>
        {attrs.map(([k, v]) => (
          <span key={k} className="muted small">
            {ATTR_LABELS[k] ?? k} <AttrValue name={k} value={v} />
          </span>
        ))}
      </div>
      <div className="env-body">{item.text}</div>
    </div>
  );
}

export function EnvelopeCards({ parsed }: { parsed: ParsedEnvelope }) {
  return (
    <>
      {parsed.before && <div className="msg-text">{parsed.before}</div>}
      {parsed.items.map((item, i) => (
        <EnvelopeItemCard key={i} item={item} />
      ))}
      {parsed.after && <div className="msg-text">{parsed.after}</div>}
      {parsed.batchAt && (
        <div className="env-batch">
          这一批送进去的时间 <Time iso={parsed.batchAt} />
        </div>
      )}
    </>
  );
}
