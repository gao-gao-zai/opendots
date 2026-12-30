// SPDX-License-Identifier: GPL-3.0-or-later
import { useEffect, useRef, useState } from "react";
import { displayConfigValue, isExtraConfigField, EXTRA_CONFIG_FIELDS, type ConfigValue, CONFIG_FIELDS, type ConfigChange, ConfigField, type ConfigOperation, configRuntimeMessage, type ConfigView, WORK_ORDER_OPEN } from "@opendots/contracts";
import { useDots, useWorkOrder } from "../../api/queries.ts";
import { useServices } from "../../api/services.ts";
import { Button } from "../../components/Button.tsx";
import { SelectField, TextField } from "../../components/fields.tsx";
import { Section } from "../../components/Layout.tsx";
import { useReadOnly } from "../../lib/readOnly.ts";
import { settingMatch } from "./settingMatch.ts";
import { ImportAgentDraft } from "./AgentDrafts.tsx";
import { links } from "../../lib/router.ts";

const path = "/config-changes";
const options = ConfigField.options.map(value => ({ value, label: CONFIG_FIELDS[value].label }));
function filterOptions(text: string) {
  if (!text.trim()) return options;
  return options.flatMap(option => {
    const score = settingMatch(text, option.label, [option.value]);
    return score === null ? [] : [{ ...option, score }];
  }).sort((a, b) => b.score - a.score);
}
const labels = { expired: "已失效", rejected: "已拒绝", conflict: "配置已变化，请重新提议", pending: "等待本人批准", saved: "已保存" };
const time = (n: number) => new Date(n).toLocaleString();
type Send = (input: ConfigChange) => Promise<void>;

export function ChangeCard({ item, name, busy, canRestore, send }: {
  item: ConfigOperation; name: string; busy: boolean; canRestore: boolean; send: Send;
}) {
  const [secret, setSecret] = useState("");
  const [timedOut, expire] = useState(false);
  useEffect(() => {
    if (item.status !== "pending") return;
    const timer = setTimeout(() => { setSecret(""); expire(true); }, Math.max(0, item.expires - Date.now()));
    return () => clearTimeout(timer);
  }, [item.expires, item.status]);
  const high = item.field !== "patrolIntervalMin";
  const field = CONFIG_FIELDS[item.field];
  const expired = item.status === "pending" && (timedOut || item.expires <= Date.now());
  const format = (n: ConfigValue, effective: ConfigValue) =>
    !high && n === null ? "沿用全局值（" + effective + " 分钟）" : displayConfigValue(item.field, n);
  return <Section title={(item.restoreOf ? "恢复 · " : "") + field.label} desc={labels[expired ? "expired" : item.status]}>
    <p>{name} · {item.dotId} · <a href={links.workOrder(item.workOrderId)}>{item.workOrderId}</a> · 第 {item.revision} 版</p>
    <p><strong>{format(item.before, item.effectiveBefore)} → {format(item.after, item.effectiveAfter)}</strong></p>
    <p>{field.impact}</p>
    <p className="muted">操作编号 {item.id}{item.restoreOf && " · 恢复自 " + item.restoreOf}</p>
    {item.status === "pending" && !expired && <>
      <p>批准仅适用于以上差异，有效至 {time(item.expires)}。保存后可预览恢复原值，恢复也需再次批准。</p>
      {high && <TextField type="password" label="本机密钥库口令" value={secret} onChange={setSecret} />}
      <Button variant="primary" disabled={busy || (high && !secret)} onClick={() => {
        setSecret("");
        void send({ action: "approve", id: item.id, digest: item.digest, ...(high ? { passphrase: secret } : {}) });
      }}>批准并应用本次差异</Button>
      <Button disabled={busy} onClick={() => { setSecret(""); void send({ action: "reject", id: item.id }); }}>拒绝</Button>
    </>}
    {item.status === "conflict" && item.canRepreview && <>
      <p>此项尚未应用。仅沿用原目标值，按当前配置生成新差异，仍须单独批准。</p>
      <Button disabled={busy} onClick={() => send({ action: "repreview", id: item.id, digest: item.digest })}>重新预览此项</Button>
    </>}
    {item.status === "saved" && <><p>{item.verified
      ? "已保存，" + configRuntimeMessage(item) + "。" + (item.runtime === "waiting" ? "稍后刷新查看。" : "")
      : "尚未核实当前配置或配置已有变化。请核对后再操作。"}</p>
      <Button disabled={busy || !canRestore} onClick={() => send({ action: "restore", id: item.id })}>预览恢复差异</Button>
      {!canRestore && <p>恢复前请为同一任务版本和字段重新授权。</p>}
      {!item.verified && <p>如写后版本或当前值已改变，主控会拒绝恢复预览。</p>}
    </>}
  </Section>;
}

type ReviewProps = {
  initialOrder: string | null;
  scope?: { dotId: string; revision: number };
  suggestion?: { field: ConfigField };
  refreshKey?: string;
  onView?: (view?: ConfigView) => void;
};

export function ConfigChanges(props: ReviewProps) {
  const locked = useReadOnly();
  if (locked) return <p>解锁后才能查看授权和回执。</p>;
  return <Changes key={props.initialOrder} {...props} />;
}

// 无任务上下文时仅供查阅全局回执和导入外部方案，不提供任意任务的授权入口。
function Changes({ initialOrder: orderId, scope, suggestion, refreshKey, onView }: ReviewProps) {
  const { api } = useServices();
  const [view, show] = useState<ConfigView>();
  useEffect(() => {
    onView?.(view);
    return () => onView?.(undefined);
  }, [view, onView]);
  const [field, choose] = useState<ConfigField>(suggestion?.field ?? "patrolIntervalMin");
  const [filter, filterFields] = useState("");
  const matches = filterOptions(filter);
  const [error, report] = useState("");
  const [lookup, typeId] = useState("");
  const [busy, lock] = useState(false);
  const writing = useRef(false);
  const generation = useRef(0);
  useEffect(() => {
    if (suggestion) { choose(suggestion.field); filterFields(""); }
  }, [suggestion]);
  const current = useWorkOrder(orderId || null);
  const dots = useDots().data?.items ?? [];
  const name = (id: string) => dots.find(d => d.id === id)?.name ?? "专业 Dot";
  const order = current.error ? undefined : current.data;
  const m = order?.managed;
  const inScope = (item: ConfigView["grants"][number]) => !orderId || (item.workOrderId === orderId &&
    (!scope || (item.dotId === scope.dotId && item.revision === scope.revision)));
  const grants = view?.grants.filter(inScope) ?? [];
  const operations = view?.operations.filter(inScope) ?? [];
  const allowed = !!view?.compatible && order && order.id === orderId && m &&
    (!scope || (order.dotId === scope.dotId && m.revision === scope.revision)) && !m.paused && !m.supersededBy && !m.blockedBy && !m.originPermits?.length &&
    WORK_ORDER_OPEN.includes(order.status) && dots.some(d => d.id === order.dotId && d.brain.kind === "api" && d.model);
  useEffect(() => {
    if (writing.current) return;
    const ticket = ++generation.current;
    api.get<ConfigView>(path).then(
      v => { if (ticket === generation.current) show(v); },
      () => { if (ticket === generation.current) report("无法读取配置授权，请刷新。"); },
    );
    return () => { generation.current++; };
  }, [api, refreshKey]);
  async function send(input?: ConfigChange, findId?: string) {
    if (writing.current) return;
    generation.current++;
    writing.current = true;
    lock(true);
    report("");
    try {
      const updated = input ? await api.post<ConfigView>(path, input) : await api.get<ConfigView>(path);
      if (findId) {
        const item = await api.get<ConfigOperation>(path + "/" + encodeURIComponent(findId));
        if (!inScope(item)) {
          report("该操作不属于本次会话，请在常规设置的「AI 方案与回执」中核对。");
          show(updated);
          return;
        }
        show({ ...updated, operations: [item, ...updated.operations.filter(op => op.id !== item.id)] });
      } else show(updated);
    } catch (e) {
      show(undefined);
      report((e instanceof Error ? e.message : "无法确认结果。") + " 请先刷新核对原操作，不要重复提交。");
    } finally { lock(false); writing.current = false; }
  }
  return <>
    {!orderId && view?.compatible && <ImportAgentDraft />}
    <Section title={orderId ? "本单配置授权" : "授权记录"} actions={<Button viewOnly disabled={busy || (!view && !error)} onClick={() => send()}>刷新提议和回执</Button>}>
      {error && <p role="alert">{error}</p>}
      {view && !view.compatible && <p role="alert">手册或配置契约不匹配，已停用代改。</p>}
      {!orderId && <p>在任务对话中直接告诉 AI 想改什么。每项修改都需要你核对差异并批准。</p>}
      {orderId && <>
        <p>授权仅限本单所选字段，15 分钟内可查询和提议。发送后仍需你核对并批准差异。</p>
        <TextField label="搜索配置字段" value={filter} onChange={text => {
          filterFields(text);
          const first = filterOptions(text)[0];
          if (first && text.trim()) choose(first.value);
        }} />
        <SelectField<ConfigField> label="只允许这个字段" value={field} onChange={choose} options={matches} />
        {matches.length === 0 ? <p>没有匹配的字段。</p> : <p>单独发一条「把 {field} 设为 {isExtraConfigField(field) ?
          String(EXTRA_CONFIG_FIELDS[field].example) : "目标数字"}」，将示例换成所需值。只查询时不会生成提议。
          {isExtraConfigField(field) && EXTRA_CONFIG_FIELDS[field].hint}</p>}
        <p>{CONFIG_FIELDS[field].impact}{field !== "patrolIntervalMin" && "每次批准或恢复都需要本人验证密钥库口令。"}</p>
        {order && <p>{order.title} · {order.dotId} · 第 {m?.revision} 版</p>}
        {!allowed && view && <p>请确认本单版本仍有效、未暂停，且负责人已配置 API 大脑。远程派发许可不能用于代改。</p>}
        <Button disabled={!allowed || busy || !matches.some(o => o.value === field)} onClick={() => order && m && send({ action: "grant", workOrderId: order.id, revision: m.revision, field })}>
          限时允许查询和提议
        </Button>
      </>}
    </Section>
    {orderId && !!grants.length && <p>在本版隔离会话里发「查看刚才的配置回执」，可直接核对批准、保存和生效情况，不需要调用模型。若同时授权多个字段、重新授权或重启，请用原操作编号查询。</p>}
    {grants.map(g => <Section key={g.id} title={CONFIG_FIELDS[g.field].label} desc={"授权至 " + time(g.expires)}>
      <p>{name(g.dotId)} · {g.dotId} · <a href={links.workOrder(g.workOrderId)}>{g.workOrderId}</a> · 第 {g.revision} 版</p>
      <Button disabled={busy} onClick={() => send({ action: "revoke", id: g.id })}>撤销授权</Button>
    </Section>)}
    <Section title="提议与回执" desc={orderId ? "显示最近 100 项中属于本次会话的记录。更早的记录可按编号查询。" : "默认显示最近 100 项，也可按编号查询。"}>
      <TextField label="操作编号" value={lookup} onChange={typeId} />
      <Button viewOnly disabled={busy || (!view && !error) || !/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i.test(lookup.trim())}
        onClick={() => send(undefined, lookup.trim().toLowerCase())}>查询原操作</Button>
      {view && !operations.length && <p>暂无提议或回执。</p>}
    </Section>
    {view && operations.map(item => <ChangeCard key={item.id + item.status} item={item} name={name(item.dotId)}
      busy={busy || !view.compatible} send={send} canRestore={grants.some(g => g.workOrderId === item.workOrderId &&
        g.revision === item.revision && g.dotId === item.dotId && g.field === item.field && g.expires > Date.now())} />)}
  </>;
}
