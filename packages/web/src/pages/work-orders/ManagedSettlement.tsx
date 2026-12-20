// SPDX-License-Identifier: GPL-3.0-or-later
import { useState } from "react";
import { OrderReconcileCost, type ManagedOrder, type WorkOrderDetail } from "@opendots/contracts";
import { useCommand } from "../../api/commands.ts";
import { qk } from "../../api/keys.ts";
import { Button } from "../../components/Button.tsx";
import { ConfirmDialog } from "../../components/Dialog.tsx";
import { ErrorBox } from "../../components/ui.tsx";
import { FormRows, TextRow } from "../../components/fields.tsx";
import { mergePreview, type Directory } from "./goalDraft.ts";

type Props = { wo: WorkOrderDetail; m: ManagedOrder; d: Directory; evidenceUnavailable?: boolean };
type Pending = NonNullable<WorkOrderDetail["goalCost"]>["pending"][number];

function useSettlement(id: string, path: string, close: () => void) {
  return useCommand((body: Record<string, unknown>) => ({
    method: "POST", path: "/work-orders/" + encodeURIComponent(id) + "/" + path, body,
  }), { reuseUnknownReceipt: true, invalidate: () => [qk.workOrder(id), qk.workOrders()], onSuccess: close });
}

function Bill({ wo, m, row }: Omit<Props, "d"> & { row: Pending }) {
  const [amount, setAmount] = useState("");
  const [evidence, setEvidence] = useState("");
  const [open, setOpen] = useState(false);
  const action = useSettlement(wo.id, "reconcile-cost", () => setOpen(false));
  const bill = OrderReconcileCost.safeParse({ workOrderId: wo.id, revision: m.revision, turnId: row.turnId,
    expectedSeq: row.expectedSeq, costUsd: Number(amount), evidence }).data;
  const valid = !!amount.trim() && !!bill && bill.costUsd >= row.knownUsd;
  return <details className="fold">
    <summary>核对原始账单 · {row.turnId} · {row.startedAt}</summary>
    <div className="fold-body">
      <FormRows>
        <TextRow label="该轮完整账单金额（美元）" hint={"已计入 " + row.knownUsd + " 美元。请填写总额，不要只填差额。"} value={amount} onChange={setAmount} />
        <TextRow label="核对依据" hint="填写账单出处或核对说明，勿填密钥。" maxLength={500} value={evidence} onChange={setEvidence} />
      </FormRows>
      <Button disabled={!valid} onClick={() => setOpen(true)}>核对金额</Button>
      <ConfirmDialog open={open} title="确认原轮次费用" confirmVariant="primary" confirmLabel="按原周期记账"
        confirmDisabled={!valid} pending={action.isPending} error={action.error} onCancel={() => setOpen(false)}
        onConfirm={() => {
          if (!bill || !valid) return;
          const { workOrderId: _id, ...body } = bill;
          action.mutate(body);
        }}>
        <p>{row.turnId} · 该轮总计 {bill?.costUsd} 美元。将重新核算预算，可能暂停其他执行。只有完整的实测账单能直接替换此金额。迟到的估算会保留已知金额下限，并要求再次核对。</p>
        <p className="msg-text">{evidence}</p>
      </ConfirmDialog>
    </div>
  </details>;
}

function Merge({ wo, m, d }: Props) {
  const [targetCommit, setTargetCommit] = useState("");
  const [confirm, setConfirm] = useState("");
  const action = useSettlement(wo.id, "merge", () => setConfirm(""));
  const scope = m.scope;
  if (!m.allowMerge || wo.status !== "completed" || scope.kind !== "project" || m.paused || m.supersededBy || m.changedHead ||
      wo.managedMerges?.some(r => ["queued", "preparing", "checking", "applying", "merged"].includes(r.status))) return null;
  const project = d.projects.find(p => p.id === scope.projectId);
  const sourceBranch = d.workspaces.find(w => w.id === scope.workspaceId && w.projectId === scope.projectId)?.branch;
  const sourceCommit = m.criteria[0]?.checkpointCommit;
  if (!sourceCommit || !sourceBranch || !project || project.machineId !== null || sourceBranch === project.defaultBranch)
    return <p>没有符合合并条件的本机来源分支和验收提交。</p>;
  const targetBranch = project.defaultBranch;
  const { merge, fingerprint } = mergePreview(wo.id, m, sourceBranch, targetBranch, targetCommit, wo.plan);
  return <details className="fold">
    <summary>单独批准合并 · {sourceBranch} → {targetBranch}</summary>
    <div className="fold-body">
      <p className="msg-text">验收提交 {sourceCommit}。请核对目标分支当前的完整提交号。目标须未被签出，且项目已配置合并前检查。</p>
      <FormRows><TextRow label="目标分支预期提交号" value={targetCommit} onChange={setTargetCommit} /></FormRows>
      <Button disabled={!merge} onClick={() => setConfirm(fingerprint)}>核对合并提交</Button>
      <ConfirmDialog open={!!confirm} title="批准这一次合并" confirmVariant="primary" confirmLabel="检查通过后合并"
        confirmDisabled={!merge || fingerprint !== confirm} pending={action.isPending} error={action.error} onCancel={() => setConfirm("")}
        onConfirm={() => {
          if (!merge || fingerprint !== confirm) return;
          const { workOrderId: _id, ...body } = merge;
          action.mutate(body);
        }}>
        {fingerprint !== confirm && <p role="alert">批准状态或提交已变化，请关闭后重新核对。</p>}
        <p>{project.name} · 本机 · 第 {m.revision} 版</p>
        <p className="msg-text">来源 {sourceBranch} · {sourceCommit}</p>
        <p className="msg-text">目标 {targetBranch} · {targetCommit}</p>
        {!!merge?.checkpoints?.length && <>
          <p>本次批准的写入提交</p>
          <ul>{merge.checkpoints.map(p => <li className="msg-text" key={p.turnId}>
            {wo.plan.find(s => s.agentIds[0] === p.agentId)?.title ?? wo.title} · {p.checkpointCommit} · 轮次 {p.turnId}
          </li>)}</ul>
        </>}
        <p>运行项目检查并移动本地目标分支。任一提交发生变化需重新批准。不会推送或发布。</p>
      </ConfirmDialog>
    </div>
  </details>;
}

export function ManagedSettlement(props: Props) {
  const { wo, m } = props;
  const cost = wo.goalCost;
  const revoke = useSettlement(wo.id, "control", () => {});
  return <>
    {cost && <>
      <p>目标共享预算 {m.goalBudgetUsd === undefined ? "未设置" : m.goalBudgetUsd + " 美元"} · 已知 {cost.totalUsd} 美元 · 预留 {cost.reservedUsd} 美元 · 待对账 {cost.unresolved} 轮 · 未计量 {cost.unmetered} 轮</p>
      <p className="muted">包含原单、修订、改派的 Agent、信息搜集和自动审核费用。Dot 对话另计。未知费用不计入已知金额。</p>
      {m.strictBudget && <p>严格限额已开启，当前执行器无法保证费用上限，禁止派发。</p>}
      {cost.pending.map(row => <Bill key={row.turnId + ":" + row.expectedSeq} wo={wo} m={m} row={row} />)}
      {cost.unresolved > cost.pending.length && <p>其他交付项仍有待对账费用，请在对应原单核对。</p>}
    </>}
    {wo.managedMerges?.map(r => <div key={r.id}>
      <p className="msg-text">合并到 {r.targetBranch} · {r.message ?? "处理中"}</p>
      {["queued", "preparing", "checking", "applying"].includes(r.status) && !r.message &&
        <Button disabled={revoke.isPending} onClick={() => revoke.mutate({ revision: m.revision, action: "cancel_merge", mergeId: r.id })}>
          撤销合并批准{r.status === "applying" ? "（已发出的操作需核实）" : ""}
        </Button>}
    </div>)}
    <ErrorBox error={revoke.error} />
    {!props.evidenceUnavailable && <Merge {...props} />}
  </>;
}
