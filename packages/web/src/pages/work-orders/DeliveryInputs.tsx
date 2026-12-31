// SPDX-License-Identifier: GPL-3.0-or-later
import { useEffect, useState } from "react";
import { evidenceCleared, minimumDeliveryDraft, OrderControl, type ManagedOrder, type WorkOrder } from "@opendots/contracts";
import { Button } from "../../components/Button.tsx";
import { ConfirmDialog } from "../../components/Dialog.tsx";
import { FormRows, SelectRow, TextAreaRow } from "../../components/fields.tsx";
import { links } from "../../lib/router.ts";
import { DayTime } from "./WorkOrderBits.tsx";
import { scopeLabel, type Directory } from "./goalDraft.ts";

interface Props {
  wo: WorkOrder;
  m: ManagedOrder;
  siblings: WorkOrder[];
  d: Directory;
  ready: boolean;
  pending: boolean;
  send: (body: Record<string, unknown>) => void;
}

export function DeliveryInputs({ wo, m, d, siblings, ready, pending, send }: Props) {
  const [choice, setChoice] = useState("");
  const [summary, setSummary] = useState("");
  const [dialog, setDialog] = useState<"accept" | "share" | number | null>(null);
  const dot = d.dots.find(x => x.id === wo.dotId);
  const grant = { dotId: wo.dotId, generation: dot?.contextGeneration ?? 1 };
  const editable = ready && !!dot && !m.accepted && !m.agentId && m.criteria.every(c => c.status === "pending");
  const lookup = (id: string) => siblings.find(x => x.id === id)?.managed;
  const sources = siblings.flatMap(x => {
    if (!x.managed || evidenceCleared(x.managed, lookup) || x.managed.changedHead || !m.dependsOn.includes(x.id) || x.status !== "completed" || m.inputs?.some(i => i.workOrderId === x.id)) return [];
    const revision = x.managed.revision;
    return x.managed.criteria.filter(c => c.status === "passed").map(c => ({
      value: JSON.stringify({ workOrderId: x.id, revision, criterionId: c.id }),
      label: x.title + " · " + x.id + " · 第 " + revision + " 版 · " + c.title,
    }));
  });
  const selected = sources.find(x => x.value === choice);
  const sourceOrder = selected && siblings.find(x => x.id === JSON.parse(selected.value).workOrderId);
  const sourceDraft = sourceOrder ? minimumDeliveryDraft(sourceOrder) : undefined;
  useEffect(() => { setSummary(sourceDraft ?? ""); setDialog(null); }, [sourceDraft, choice]);
  const revoke = typeof dialog === "number" ? m.inputs?.[dialog] : undefined;
  const affected = new Set([wo.id]);
  for (const id of affected) for (const x of siblings) if (x.managed?.dependsOn.includes(id)) affected.add(x.id);
  const proposal = OrderControl.safeParse({ workOrderId: wo.id, revision: m.revision,
    ...(revoke ? { action: "revoke", source: { workOrderId: revoke.workOrderId, revision: revoke.revision, criterionId: revoke.criterionId } }
      : dialog === "accept" ? { action: "accept", ...grant }
      : { action: "share", source: selected && JSON.parse(selected.value), summary, confirmed: true, ...grant }),
  });
  const disabled = !proposal.success || (!revoke && !editable);
  const confirm = revoke ? "撤销分享并暂停" : dialog === "accept" ? "确认接单" : "确认分享摘要";
  return <>
    {m.changedHead && <p role="alert">工作区提交已变为 {m.changedHead}。
      {wo.status === "working" ? "旧检查点不能用于通过验收。请暂停并修订任务，重新核对当前提交。" :
        "原验收仅对应当时的检查点，不能继续分享。请为当前提交重新建单核对。"}</p>}
    {m.accepted && <p>第 {m.accepted.revision} 版接单 · {m.accepted.via === "confirm" ? "单独确认" : m.accepted.via === "review" ? "人工核对时确认" : "派发时确认"} · <DayTime iso={m.accepted.at} /></p>}
    {m.accepted?.dependencies.map(dep => <p key={dep.workOrderId}>
      前置交付 · <a className="link" href={links.workOrder(dep.workOrderId)}>{dep.workOrderId}</a> · 第 {dep.revision} 版 · {dep.criterionIds.join("、")}
    </p>)}
    {m.inputs?.map((input, i) => {
      const source = lookup(input.workOrderId);
      const unavailable = input.summaryClearedAt || !source || source.revision !== input.revision || evidenceCleared(source, lookup);
      return <details className="fold" key={input.workOrderId}>
        <summary>{unavailable ? "摘要不可用" : "获准摘要"} · {input.workOrderId} · 第 {input.revision} 版 · {input.criterionId}</summary>
        <div className="fold-body">{!unavailable && <p className="msg-text">{input.summary}</p>}
          {!unavailable && input.checkpointCommit && <p>提交 {input.checkpointCommit}</p>}
          <Button disabled={pending} onClick={() => setDialog(i)}>查看撤销影响</Button>
        </div>
      </details>;
    })}
    {editable && sources.length > 0 && <details className="fold">
      <summary>从已验收的前置项分享摘要</summary>
      <div className="fold-body">
        <FormRows>
          <SelectRow label="引用的版本与依据" value={choice} onChange={v => { setChoice(v); const sourceId = sources.find(s => s.value === v)?.value;
              const source = sourceId && siblings.find(x => x.id === JSON.parse(sourceId).workOrderId);
              setSummary(source ? minimumDeliveryDraft(source) ?? "" : ""); }}
            options={[{ value: "", label: "请选择" }, ...sources]} />
          <TextAreaRow label="允许接手者阅读的摘要" hint="已按来源端结构化验收状态起草。请删改后核对受众，最多 1500 字。原报告与聊天不会自动带入。" value={summary} onChange={setSummary} />
        </FormRows>
        <Button disabled={pending || (!choice && !summary)} onClick={() => { setChoice(""); setSummary(""); setDialog(null); }}>放弃未批准草稿</Button>
        <Button disabled={pending || !selected || !summary.trim() || summary.trim().length > 1500} onClick={() => setDialog("share")}>预览分享</Button>
      </div>
    </details>}
    {editable && <Button disabled={pending} onClick={() => setDialog("accept")}>核对负责人并接单</Button>}
    <ConfirmDialog open={dialog !== null} title={confirm} confirmLabel={confirm} confirmVariant={revoke ? "danger" : "primary"}
      pending={pending} confirmDisabled={disabled} onCancel={() => setDialog(null)}
      onConfirm={() => {
        if (disabled || !proposal.success) return;
        const { workOrderId: _id, ...body } = proposal.data;
        send(body);
        setDialog(null);
      }}>
      <p>{dot?.name} · {wo.dotId} · {scopeLabel(d, m.scope)} · {wo.title} 第 {m.revision} 版</p>
      {revoke ? <>
        <p>撤销 {revoke.workOrderId} 的第 {revoke.revision} 版摘要。以下任务将停止执行、移除共享材料并重新验收。已经发出的内容无法收回。</p>
        <ul>{siblings.filter(x => affected.has(x.id)).map(x => <li key={x.id}>{x.title} · {x.id}</li>)}</ul>
        {siblings.length !== m.members?.length && <p>部分关联项尚未加载，系统会同时处理所有相关后续项。</p>}
      </> : dialog === "accept" ? <>
        <p className="msg-text">{wo.description}</p>
        <p>平台将复核负责人的当前授权和前置验收，记录接单。不会调用模型或派发执行器。</p>
      </> : dialog === "share" && <>
        <p>{selected?.label}</p><p className="msg-text">{summary}</p>
        <p>接手者 · {dot?.name} · 仅本单第 {m.revision + 1} 版的隔离会话及获准执行器，不向其他 Dot 共享。</p>
        <p>仅向本单的隔离对话和执行器提供这段摘要。确认将创建新版本，旧会话不会转入。</p>
      </>}
    </ConfirmDialog>
  </>;
}
