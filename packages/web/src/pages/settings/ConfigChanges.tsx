// SPDX-License-Identifier: GPL-3.0-or-later
import { useEffect, useRef, useState } from "react";
import { displayConfigValue, isExtraConfigField, EXTRA_CONFIG_FIELDS, type ConfigValue, CONFIG_FIELDS, type ConfigChange, ConfigField, type ConfigOperation, configRuntimeMessage, type ConfigView, WORK_ORDER_OPEN } from "@opendots/contracts";
import { useDots, useWorkOrder, useWorkOrderSummary } from "../../api/queries.ts";
import { useServices } from "../../api/services.ts";
import { Button } from "../../components/Button.tsx";
import { SelectField, TextField } from "../../components/fields.tsx";
import { Section } from "../../components/Layout.tsx";
import { useReadOnly } from "../../lib/readOnly.ts";
import { ImportAgentDraft } from "./AgentDrafts.tsx";
import { links } from "../../lib/router.ts";

const path = "/config-changes";
const options = ConfigField.options.map(value => ({ value, label: CONFIG_FIELDS[value].label }));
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

export function ConfigChanges({ initialOrder }: { initialOrder: string | null }) {
  const locked = useReadOnly();
  if (locked) return <p>解锁后才能管理配置代改。</p>;
  return <Changes initialOrder={initialOrder} />;
}

function Changes({ initialOrder }: { initialOrder: string | null }) {
  const { api } = useServices();
  const [view, show] = useState<ConfigView>();
  const [orderId, select] = useState(initialOrder ?? "");
  const [field, choose] = useState<ConfigField>("patrolIntervalMin");
  const [filter, filterFields] = useState("");
  const matches = options.filter(o => (o.value + o.label).toLowerCase().includes(filter.trim().toLowerCase()));
  const [error, report] = useState("");
  const [lookup, typeId] = useState("");
  const [busy, lock] = useState(false);
  const writing = useRef(false);
  const [search, setSearch] = useState("");
  const [cursor, setCursor] = useState<string>();
  const orders = useWorkOrderSummary({ purpose: "config", q: search, limit: 40, cursor });
  const current = useWorkOrder(orderId || null);
  const dots = useDots().data?.items ?? [];
  const name = (id: string) => dots.find(d => d.id === id)?.name ?? "专业 Dot";
  const order = current.error ? undefined : current.data;
  const m = order?.managed;
  const available: Array<{ id: string; title: string; dotId: string }> = (orders.error ? [] : orders.data?.items ?? []).filter(w => dots.some(d => d.id === w.dotId && d.brain.kind === "api" && d.model));
  if (order && !available.some(w => w.id === order.id)) available.push(order);
  const allowed = !!view?.compatible && order && m && !m.paused && !m.supersededBy && !m.blockedBy && !m.originPermits?.length &&
    WORK_ORDER_OPEN.includes(order.status) && dots.some(d => d.id === order.dotId && d.brain.kind === "api" && d.model);
  useEffect(() => {
    let live = true;
    api.get<ConfigView>(path).then(v => { if (live) show(v); }, () => { if (live) report("无法读取配置授权，请刷新。"); });
    return () => { live = false; };
  }, [api]);
  async function send(input?: ConfigChange, findId?: string) {
    if (writing.current) return;
    writing.current = true;
    lock(true);
    report("");
    try {
      const updated = input ? await api.post<ConfigView>(path, input) : await api.get<ConfigView>(path);
      if (findId) {
        const item = await api.get<ConfigOperation>(path + "/" + encodeURIComponent(findId));
        show({ ...updated, operations: [item, ...updated.operations.filter(op => op.id !== item.id)] });
      } else show(updated);
    } catch (e) {
      show(undefined);
      report((e instanceof Error ? e.message : "无法确认结果。") + " 请先刷新核对原操作，不要重复提交。");
    } finally { lock(false); writing.current = false; }
  }
  return <>
    {view?.compatible && <ImportAgentDraft />}
    <Section title="配置代改" actions={<Button viewOnly disabled={busy || (!view && !error)} onClick={() => send()}>刷新提议和回执</Button>}>
      <p>先允许指定任务的 API 专业 Dot 在 15 分钟内查阅一个字段并提出修改。用同一浏览器回到本单的隔离会话说明要求，再到这里刷新、核对差异。只有你在提议有效期内批准后主控才会写入。</p>
      <p>也可分别授权 2 至 4 个字段，在本单发送「分项提议：本单巡检改为 30 分钟；全局并发改为 4」。
        主控在本地生成差异，不调用模型。每项独立批准或拒绝。若上一项写入改变了版本，请重新预览其余项。</p>
      {error && <p role="alert">{error}</p>}
      {view && !view.compatible && <p role="alert">手册或配置契约不匹配，已停用代改。</p>}
      <TextField label="搜索可用任务" value={search} onChange={value => { setSearch(value); setCursor(undefined); }} />
      <p className="muted">按建单时间排列；新任务或新匹配项请回第一页查看。</p>
      {orders.error && <p role="alert">任务摘要读取失败，请返回第一页重试。</p>}
      <Button viewOnly size="sm" onClick={() => { setCursor(undefined); void orders.refetch(); }}>第一页</Button>
      {orders.data?.nextCursor && <Button viewOnly size="sm" onClick={() => setCursor(orders.data!.nextCursor!)}>下一页任务</Button>}
      <SelectField label="受管任务" value={orderId} onChange={select} options={[
        { value: "", label: "选择一张可用的任务单" },
        ...available.map(w => ({ value: w.id, label: name(w.dotId) + " · " + w.title + " · " + w.id })),
      ]} />
      <TextField label="搜索配置字段" value={filter} onChange={text => {
        filterFields(text);
        const first = options.find(o => (o.value + o.label).toLowerCase().includes(text.trim().toLowerCase()));
        if (first && text.trim()) choose(first.value);
      }} />
      <SelectField<ConfigField> label="只允许这个字段" value={field} onChange={choose} options={matches} />
      {matches.length === 0 ? <p>没有匹配的字段。</p> : <p>单独发一条「把 {field} 设为 {isExtraConfigField(field) ?
        String(EXTRA_CONFIG_FIELDS[field].example) : "目标数字"}」，将示例换成所需值。只查询时不会生成提议。
        {isExtraConfigField(field) && EXTRA_CONFIG_FIELDS[field].hint}</p>}
      <p>{CONFIG_FIELDS[field].impact}{field !== "patrolIntervalMin" && "每次批准或恢复都需要本人验证密钥库口令。"}</p>
      {order && <p><a href={links.workOrder(order.id)}>返回任务单</a> · {order.dotId} · 第 {m?.revision} 版</p>}
      {orderId && !allowed && view && <p>请选择可用的本机受管任务，确认未暂停、材料有效，且负责人已配置 API 大脑。远程派发许可不能用于代改。</p>}
      <Button disabled={!allowed || busy || !matches.some(o => o.value === field)} onClick={() => order && m && send({ action: "grant", workOrderId: order.id, revision: m.revision, field })}>
        限时允许查询和提议
      </Button>
    </Section>
    {!!view?.grants.length && <p>在本版隔离会话里发「查看刚才的配置回执」，可直接核对批准、保存和生效情况，不需要调用模型。若同时授权多个字段、重新授权或重启，请用原操作编号查询。</p>}
    {view?.grants.map(g => <Section key={g.id} title={CONFIG_FIELDS[g.field].label} desc={"授权至 " + time(g.expires)}>
      <p>{name(g.dotId)} · {g.dotId} · <a href={links.workOrder(g.workOrderId)}>{g.workOrderId}</a> · 第 {g.revision} 版</p>
      <Button disabled={busy} onClick={() => send({ action: "revoke", id: g.id })}>撤销授权</Button>
    </Section>)}
    <Section title="提议与回执" desc="默认显示最近 100 项。超过范围的操作可用原编号查询，结果会置顶。">
      <TextField label="操作编号" value={lookup} onChange={typeId} />
      <Button viewOnly disabled={busy || (!view && !error) || !/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i.test(lookup.trim())}
        onClick={() => send(undefined, lookup.trim().toLowerCase())}>查询原操作</Button>
      {view && !view.operations.length && <p>暂无提议或回执。</p>}
    </Section>
    {view?.operations.map(item => <ChangeCard key={item.id + item.status} item={item} name={name(item.dotId)}
      busy={busy || !view.compatible} send={send} canRestore={view.grants.some(g => g.workOrderId === item.workOrderId &&
        g.revision === item.revision && g.dotId === item.dotId && g.field === item.field && g.expires > Date.now())} />)}
  </>;
}
