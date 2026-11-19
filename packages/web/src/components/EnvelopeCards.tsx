// SPDX-License-Identifier: GPL-3.0-or-later
// 信封里的条目按来源和种类显示成卡片（m1-spec 3.3）。里程碑 2 加 Dot 之间的投递（source=dot）、
// 任务单、Dot 消息、巡检、停滞、信息搜集，以及状态板的 status_update / status_board（m2-spec 3.3、3.5、8.2）。
// 正文一律按纯文本显示（文字节点），Dot 和外部写的内容不会被当成 HTML。
// 对话页平常把它们收进折起来的事件里（pages/dots/Thread.tsx），展开后看到这里的卡片。样子在 styles/conversation.css（cv-env）。
import type { EnvelopeItem, EnvelopePart, ParsedEnvelope } from "../lib/envelope.ts";
import { links } from "../lib/router.ts";
import {
  deliverySource,
  dotMailKind,
  envelopeKind,
  infoFailureKind,
  infoMode,
  label,
  watchdogRule,
  workOrderStatus,
  workOrderTrigger,
} from "../i18n/zh.ts";
import { DotLink, ProjectName } from "./links.tsx";
import { Id, Time } from "./ui.tsx";

/** 属性值是逗号隔开的多个编号（work_orders）。 */
function idList(value: string, href: (id: string) => string) {
  const ids = value.split(",").filter(Boolean);
  return (
    <>
      {ids.map((id, i) => (
        <span key={id}>
          {i > 0 && "、"}
          <a href={href(id)}>
            <Id id={id} />
          </a>
        </span>
      ))}
    </>
  );
}

/** 带编号的属性显示成链接，枚举显示成中文。 */
export function AttrValue({ name, value }: { name: string; value: string }) {
  switch (name) {
    case "agent":
      return <a href={links.agent(value)}><Id id={value} /></a>;
    case "dot":
    case "from_dot":
      return <DotLink dotId={value} />;
    case "work_order":
    case "based_on":
      return <a href={links.workOrder(value)}><Id id={value} /></a>;
    case "work_orders":
      return idList(value, links.workOrder);
    case "info":
      return <a href={links.infoTask(value)}><Id id={value} /></a>;
    case "mail_kind":
      return <span>{label(dotMailKind, value)}</span>;
    case "mode":
      return <span>{label(infoMode, value)}</span>;
    case "trigger":
      return <span>{label(workOrderTrigger, value)}</span>;
    case "status":
      return <span>{label(workOrderStatus, value)}</span>;
    case "reason":
      return <span>{label(infoFailureKind, value)}</span>;
    case "rule":
      return <span>{label(watchdogRule, value)}</span>;
    case "project":
      return <ProjectName projectId={value} />;
    case "deadline":
    case "restart":
      return <Time iso={value} />;
    case "partial":
    case "handover":
      return <span>{value === "1" ? "是" : value}</span>;
    // 巡检摘要的 patrol 是处理时的 seq（加一之前），正文里写的是"第 seq+1 次"（m2-spec 5.2）。
    case "patrol":
      return <span>{/^\d+$/.test(value) ? `第 ${Number(value) + 1} 次` : value}</span>;
    case "patrols":
      return <span>{/^\d+$/.test(value) ? `连续 ${value} 次巡检` : value}</span>;
    // 里程碑 5：外部程序以你的名义发的（m5-spec 5.7）、定时任务的投递（7.5）
    case "via_client":
      return <span>「{value}」</span>;
    case "schedule":
      return <a href={links.schedule(value)}><Id id={value} /></a>;
    case "due":
      return <Time iso={value} />;
    case "next":
      return value ? <Time iso={value} /> : <span>不再触发</span>;
    case "late_min":
      return <span>{value === "0" ? "准时" : `晚了 ${value} 分钟`}</span>;
    case "missed":
      return <span>{value === "0" ? "没有" : `${value} 次`}</span>;
  }
  if (/_id$|^(request|check|merge|workspace|turn|item|mail|reply_to)$/.test(name)) return <Id id={value} />;
  return <span>{value}</span>;
}

export const ATTR_LABELS: Record<string, string> = {
  agent: "Agent",
  work_order: "任务单",
  work_orders: "受影响的任务单",
  request: "请求",
  check: "检查",
  merge: "合并",
  workspace: "工作区",
  turn: "轮次",
  path: "路径",
  // 里程碑 2
  dot: "Dot",
  from_dot: "来自",
  mail: "消息",
  mail_kind: "种类",
  reply_to: "回复",
  info: "信息搜集",
  mode: "模式",
  partial: "部分结果",
  reason: "原因",
  patrol: "巡检",
  patrols: "停滞",
  trigger: "起因",
  based_on: "原单",
  deadline: "截止",
  status: "状态",
  handover: "交接时附上",
  rule: "规则",
  project: "项目",
  restart: "重启时间",
  steps: "步骤",
  // 里程碑 5
  via_client: "经外部程序",
  schedule: "定时任务",
  due: "本该在",
  late_min: "迟到",
  missed: "错过",
  next: "下一次",
};

/** 属性名的显示。from_dot 在 source=dot 的条目里并进"来自"；别的来源（转交的报告）里它是转交这份内容的 Dot。 */
export function attrLabel(item: Pick<EnvelopeItem, "source">, name: string): string {
  if (name === "from_dot" && item.source !== "dot") return "经 Dot 转交";
  return ATTR_LABELS[name] ?? name;
}

/** 卡片头上的"来自…"：Agent、Dot 发来的写出是哪一个，其他写来源。 */
function FromLine({ item }: { item: EnvelopeItem }) {
  const fromAgent = item.source === "agent" ? item.attrs["agent"] : undefined;
  const fromDot = item.source === "dot" ? item.attrs["from_dot"] : undefined;
  if (fromAgent) {
    return (
      <>
        来自 Agent <AttrValue name="agent" value={fromAgent} />
      </>
    );
  }
  if (fromDot) {
    return (
      <>
        来自 Dot <AttrValue name="dot" value={fromDot} />
      </>
    );
  }
  const source = label(deliverySource, item.source);
  return <>{`来自${/^[A-Za-z]/.test(source) ? " " : ""}${source}`}</>;
}

export function EnvelopeItemCard({ item }: { item: EnvelopeItem }) {
  // 来自 Agent、Dot 的条目把 agent、from_dot 并进"来自"里，不重复显示。
  const merged = item.source === "agent" ? "agent" : item.source === "dot" ? "from_dot" : null;
  const attrs = Object.entries(item.attrs).filter(([k]) => !(merged && k === merged && item.attrs[merged]));
  const board = item.kind === "status_update" || item.kind === "status_board";
  return (
    <div className={`cv-env src-${item.source}${board ? " is-board" : ""}`}>
      <div className="cv-env-head">
        <span className="kind">{label(envelopeKind, item.kind)}</span>
        <span className="from">
          <FromLine item={item} />
        </span>
        {attrs.map(([k, v]) => (
          <span key={k} className="attr">
            {attrLabel(item, k)} <AttrValue name={k} value={v} />
          </span>
        ))}
      </div>
      {board ? (
        <details className="fold" open={item.kind === "status_update"}>
          <summary>{item.kind === "status_board" ? "展开完整状态板" : "状态有变化"}</summary>
          <div className="cv-env-body">{item.text}</div>
        </details>
      ) : (
        <div className="cv-env-body">{item.text}</div>
      )}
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
        <div className="cv-env-batch">
          这一批送进去的时间 <Time iso={parsed.batchAt} />
        </div>
      )}
    </>
  );
}

/** 好几段信封和信封外的文字交替出现（查询工具的结果，lib/envelope.ts 的 parseEnvelopeParts）。 */
export function EnvelopeParts({ parts }: { parts: readonly EnvelopePart[] }) {
  return (
    <>
      {parts.map((p, i) => (p.type === "text" ? <div key={i} className="msg-text">{p.text}</div> : <EnvelopeCards key={i} parsed={p.parsed} />))}
    </>
  );
}
