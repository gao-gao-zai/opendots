// SPDX-License-Identifier: GPL-3.0-or-later
import { useState } from "react";
import type { CoordinationRow, ManagedOrder, StepPlanDraft, WorkOrderDetail } from "@opendots/contracts";
import { selectChecks, evidenceCleared, evidenceUnavailable, OrderControl, OrderDispatch, OrderReview, runtimeDefaultModel, satisfied } from "@opendots/contracts";
import { PlanFields, PlanSummary, type PlanDraft } from "./ManagedPlan.tsx";
import { useCommand } from "../../api/commands.ts";
import { qk } from "../../api/keys.ts";
import { useCommandConfigs, useGoalWorkOrders } from "../../api/queries.ts";
import { useServices } from "../../api/services.ts";
import { Button } from "../../components/Button.tsx";
import { ConfirmDialog } from "../../components/Dialog.tsx";
import { ManagedSettlement } from "./ManagedSettlement.tsx";
import { FormRows, TextRow, SelectRow, TextAreaRow, PickRow } from "../../components/fields.tsx";
import { ErrorBox } from "../../components/ui.tsx";
import { links, useRoute } from "../../lib/router.ts";
import { WORK_ORDER_DONE } from "../../lib/status.ts";
import { RecoveryGuide } from "./RecoveryGuide.tsx";
import { AttemptEvidence, ProofReferences, useAttemptEvidence } from "./AcceptanceChecks.tsx";
import { Reassign } from "./Reassign.tsx";
import { EvidenceControls } from "./EvidenceControls.tsx";
import { HistoryResult } from "./HistoryResult.tsx";
import { DeliverySummary } from "./DeliverySummary.tsx";
import { DeliveryInputs } from "./DeliveryInputs.tsx";
import { GoalControls, useGoalDisconnected } from "./GoalControls.tsx";
import { ManagedConversation } from "./ManagedConversation.tsx";
import { WorkOrderWorkflows } from "./WorkflowPanel.tsx";
import { useWorkflow } from "../../api/workflows.ts";
import { GoalButton, useDirectory } from "./GoalButton.tsx";
import { candidateProblem, executionTarget, executors, lines, scopeLabel, type Directory } from "./goalDraft.ts";
import { DayTime, DotChip } from "./WorkOrderBits.tsx";
import { CoordinationPanel } from "./CoordinationPanel.tsx";
import { StepSuggestion, stepSuggestionDescription } from "./StepSuggestion.tsx";

type Criterion = ManagedOrder["criteria"][number];
type Props = { wo: WorkOrderDetail; m: ManagedOrder };

const verdict = { pending: "未检查", passed: "已通过", failed: "未通过", na: "不适用" };

function useManagedAction(wo: WorkOrderDetail, path: "control" | "dispatch" | "review", done?: () => void) {
  const { queryClient } = useServices();
  const refresh = () => {
    for (const id of wo.managed?.members ?? [wo.id]) void queryClient.invalidateQueries({ queryKey: qk.workOrder(id) });
    void queryClient.invalidateQueries({ queryKey: ["workOrders"] });
  };
  const action = useCommand((payload: Record<string, unknown>) => ({
    method: "POST", path: "/work-orders/" + encodeURIComponent(wo.id) + "/" + path, body: payload,
  }), { reuseUnknownReceipt: true, onSuccess: () => { done?.(); refresh(); } });
  return { ...action, send: (payload: Record<string, unknown>) => {
    if (!action.isPending) action.mutate(payload, { onError: refresh });
  } };
}

function Evidence({ c }: { c: Criterion }) {
  return <>
    <strong>{evidenceUnavailable(c) ? "原记录" : ""}{verdict[c.status]} · {c.title}</strong>
    {c.rule?.applicableWhen && <p>适用条件 · {c.rule.applicableWhen}</p>}
    <p className="muted">{c.rule?.checkName ? "需要平台检查 · " + c.rule.checkName : "由本人核对产物和来源"}</p>
    {c.status === "pending" && !c.evidence && !(c.evidenceClearedAt || c.evidenceExpiredAt) && <p>尚未登记核对依据</p>}
    {(c.status === "pending" || c.status === "na") && c.evidence && !(c.evidenceClearedAt || c.evidenceExpiredAt) && <p>原因 · {c.evidence}</p>}
    {c.status === "failed" && !(c.evidenceClearedAt || c.evidenceExpiredAt) && <p>未通过 · {c.evidence}。请只修正「{c.title}」涉及的问题，修订后重验{c.rule?.checkName ?? "这一项及受影响的结果"}。不会自动重派。</p>}
    {(c.evidenceClearedAt || c.evidenceExpiredAt) ? <p>{c.evidenceClearedAt ? "证据引用已清除" : "证据已标记过期"}，当前无法复核 · <DayTime iso={(c.evidenceClearedAt ?? c.evidenceExpiredAt)!} />
      {c.reviewedAt && <> · 原核对时间 <DayTime iso={c.reviewedAt} /></>}</p> : c.evidence && <details className="fold">
      <summary>查看证据 · {c.source === "check" ? "平台检查" : "用户核对"}</summary>
      <div className="fold-body msg-text">{c.evidence}{c.reviewedAt && <p><DayTime iso={c.reviewedAt} /></p>}<ProofReferences proof={c} /></div>
    </details>}
  </>;
}

function Review({ wo, m, c, blocked }: Props & { c: Criterion; blocked: string | null }) {
  const [evidence, setEvidence] = useState("");
  const [status, setStatus] = useState<Criterion["status"] | null>(null);
  const action = useManagedAction(wo, "review", () => setStatus(null));
  const valid = !!evidence.trim() && evidence.trim().length <= 4000;
  return <details className="fold">
    <summary>人工核对</summary>
    <div className="fold-body">
      <FormRows><TextAreaRow label="核对依据" hint="填写产物、版本和来源，或暂缓、环境不支持、不适用的原因。最多 4000 字。不要写入密钥。" value={evidence} onChange={setEvidence} /></FormRows>
      <div className="goal-actions">
        <Button disabled={!valid} onClick={() => setStatus("failed")}>未通过</Button>
        <Button disabled={!valid} onClick={() => setStatus("pending")}>记录未检查</Button>
        {c.rule?.applicableWhen && <Button disabled={!valid || !!blocked} onClick={() => setStatus("na")}>不适用</Button>}
        <Button disabled={!valid || !!blocked} title={blocked ?? undefined} onClick={() => setStatus("passed")}>通过</Button>
      </div>
      <ConfirmDialog open={!!status} title={c.title} confirmVariant="primary" confirmLabel={status === "passed" ? "记录通过" : status ? "记录" + verdict[status] : "记录"}
        confirmDisabled={(status === "passed" || status === "na") && !!blocked} pending={action.isPending} error={action.error} onCancel={() => setStatus(null)}
        onConfirm={() => {
          const { workOrderId: _id, ...body } = OrderReview.parse({ workOrderId: wo.id, revision: m.revision, criterionId: c.id, status, evidence });
          action.send(body);
        }}>
        <p className="msg-text">{evidence}</p>
        {status === "passed" && blocked && <p role="alert">{blocked}</p>}
        <p>{status === "pending" ? "未检查仍需补验，不会放行下游。" : "记录后需修订才能重新验收或派发。全部必需项通过且其余项注明不适用后结束任务单。" }人工核对无法覆盖失败的平台检查。</p>
      </ConfirmDialog>
    </div>
  </details>;
}

function Dispatch({ wo, m, d, step }: Props & { d: Directory; step?: WorkOrderDetail["plan"][number] }) {
  const [preset, setPreset] = useState<"read_only" | "workspace_write">("read_only");
  const [defer, setDefer] = useState(false);
  const [repairMode, setRepairMode] = useState<"" | "implementation" | "compatibility">("");
  const configs = useCommandConfigs(preset === "workspace_write" && m.scope.kind === "project" && !step ? m.scope.projectId : null);
  const [runtimeId, setRuntimeId] = useState("");
  const [model, setModel] = useState("");
  const [reserve, setReserve] = useState("");
  const [confirm, setConfirm] = useState<string | null>(null);
  const action = useManagedAction(wo, "dispatch", () => setConfirm(null));
  const owner = d.dots.find((x) => x.id === wo.dotId);
  const s = m.scope;
  if (s.kind === "materials") return <p>仅限提供的资料，不启动执行器。</p>;
  if ((!step && m.agentId) || m.criteria.some(c => c.status !== "pending" && !(step && c.status === "failed" && c.source === "check")))
    return <p>本版已派发或验收。如需重做，请先修订。</p>;
  if (s.kind === "project" && !s.workspaceId) return <p>本单未固定工作区。需要执行时请新建目标并指定工作区。</p>;
  if (s.kind === "project" && !d.workspaces.some((w) => w.id === s.workspaceId && w.projectId === s.projectId && w.status === "ready"))
    return <p>指定的工作区暂不可用。</p>;
  const issue = owner ? candidateProblem(owner, s, d, "manual") : "找不到负责人";
  if (!owner || issue) return <p>{issue}</p>;
  const canWrite = s.kind === "project" && owner.permissionCeiling !== "read_only" && step?.managed?.kind !== "review" &&
    !wo.plan.some(s => s.managed?.kind === "review" && s.status === "done");
  const choices = executors(d, s, preset);
  const rt = choices.find((x) => x.id === runtimeId);
  const reserveUsd = Number(reserve);
  const defaultModel = rt ? runtimeDefaultModel(rt, d.codexDefaultModel) : null;
  const defaultIssue = rt?.kind === "codex" && d.codexDefaultModel === undefined ? "尚未读到 Codex 默认设置" :
    defaultModel && rt?.status.models.length && !rt.status.models.includes(defaultModel) ? "默认模型不在可用列表中" : null;
  const valid = !m.strictBudget && (!m.goalBudgetUsd || (Number.isFinite(reserveUsd) && reserveUsd > 0)) && !!rt &&
    (model ? rt.status.models.includes(model) : !defaultIssue) && (canWrite || preset === "read_only");
  const canDefer = (!wo.plan.length || !!step) && s.kind === "project" && !!s.workspaceId &&
    d.projects.some(p => p.id === s.projectId && (p.machineId === null || !!m.remoteTarget)) &&
    !m.strictBudget && !m.repair && !!wo.budget.costUsd && wo.budget.costUsd <= 10000;
  const requireApproval = canDefer && defer;
  const checks = selectChecks(configs.data?.items.filter(c => c.status === "approved") ?? [],
    { when: "after_report", preset });
  const check = checks.length === 1 ? checks[0] : undefined;
  const offer = !requireApproval && !step && !m.repairUsed && !m.repair && !m.allowMerge && !m.inputs?.length && !m.strictBudget &&
    !m.goalBudgetUsd && !!wo.budget.costUsd && preset === "workspace_write" && rt?.kind === "codex" &&
    s.kind === "project" && d.workspaces.some(w => w.id === s.workspaceId && w.kind === "worktree" && !w.machineId);
  const canRepair = offer && check && !configs.error && m.criteria.some(c => c.rule?.checkName === check.name && !c.rule.applicableWhen);
  const repair = canRepair && check && repairMode ? { strategy: repairMode, expectedExit: 1,
    budgetUsd: wo.budget.costUsd, checkId: check.id, checkVersion: check.updatedAt } : undefined;
  const cost = wo.goalCost;
  const remaining = cost && !cost.unresolved && !cost.unmetered && m.goalBudgetUsd !== undefined ?
    Math.max(0, Math.floor((m.goalBudgetUsd - cost.totalUsd - cost.reservedUsd) * 1e6) / 1e6) : null;
  const fingerprint = JSON.stringify([step?.id, wo.plan, wo.description, wo.acceptanceCriteria, repair, requireApproval, m.revision, m.goalBudgetUsd, wo.budget.costUsd,
    cost?.totalUsd, cost?.reservedUsd, cost?.unresolved, cost?.unmetered, reserve, owner.updatedAt, rt?.id,
    rt?.updatedAt, rt?.accountId, preset, model, defaultModel, executionTarget(d, s).version]);
  return <details className="fold">
    <summary>{step?.managed?.kind === "review" ? "选择审查执行器并只读派发" : "选择执行器并派发"}</summary>
    <div className="fold-body">
      <FormRows>
        {m.goalBudgetUsd && <TextRow label="本次预留（美元）" hint="填写正数。若有未核对费用，需先回到原单对账。" value={reserve} onChange={setReserve} />}
        <SelectRow label="本次权限" value={preset} onChange={(p) => { setPreset(p); setRuntimeId(""); setModel(""); setRepairMode(""); }}
          options={canWrite ? [{ value: "read_only", label: "只读" }, { value: "workspace_write", label: "工作区写入" }] : [{ value: "read_only", label: "只读" }]} />
        <SelectRow label="执行器" value={runtimeId} onChange={(v) => { setRuntimeId(v); setModel(""); setRepairMode(""); }}
          options={[{ value: "", label: choices.length ? "请选择" : "没有就绪的执行器" }, ...choices.map((x) => ({ value: x.id, label: x.name + " · " + x.id }))]} />
        {rt && <SelectRow label="模型" value={model} onChange={setModel}
          options={[{ value: "", label: defaultIssue ?? (defaultModel ? "默认 · " + defaultModel : "使用驱动默认模型") }, ...rt.status.models.map((v) => ({ value: v, label: v }))]} />}
      </FormRows>
      {!model && defaultIssue && <p className="notice">{defaultIssue}，请明确选择可用模型或核对设置。</p>}
      {!choices.length && <p className="notice">当前目标没有同时满足所选权限、已就绪和禁止联网条件的执行器。</p>}
      {rt && <p>已在指定机器就绪，支持所选权限并可阻止联网。使用 {rt.name} · {rt.accountId}，费用以实际计量为准。</p>}
      {canDefer && <PickRow label="先放入待办，等本人另行批准再派发" checked={defer} onChange={setDefer} />}
      {offer && <details className="fold">
        <summary>可选 · 检查失败后允许一次返工</summary>
        {canRepair && check ? <>
          <p>仅当你确认「{check.name}」退出码 1 表示需要修正的测试失败时启用。原会话将按所选策略修改并复验，可能增加费用。30 分钟内有效，暂停即撤销。</p>
          <FormRows><SelectRow label="返工策略" value={repairMode} onChange={setRepairMode}
            options={[{ value: "", label: "关闭" }, { value: "implementation", label: "按失败断言修正实现" },
              { value: "compatibility", label: "对照旧行为修复兼容问题" }]} /></FormRows>
        </> : <p>需要唯一获准的报告后检查，并在一项必需验收条件中指定其名称。</p>}
      </details>}
      <Button disabled={!valid} onClick={() => setConfirm(fingerprint)}>核对派发</Button>
      <ConfirmDialog open={confirm !== null} title={"派发第 " + m.revision + " 版"} confirmLabel={requireApproval ? "提交本人审批" : repair ? "确认派发并授权一次返工" : "确认派发一次"} confirmVariant="primary"
        confirmDisabled={!valid || confirm !== fingerprint} pending={action.isPending} error={action.error}
        onCancel={() => setConfirm(null)} onConfirm={() => {
          if (!valid || confirm !== fingerprint || !rt) return;
          const { workOrderId: _id, ...body } = OrderDispatch.parse({ workOrderId: wo.id, revision: m.revision, runtimeId, preset,
            ...(requireApproval && { requireApproval: true }), ...(repair && { repair }),
            runtimeVersion: { accountId: rt.accountId, updatedAt: rt.updatedAt, ...(!model && { defaultModel }) }, stepId: step?.id,
            ...(m.goalBudgetUsd && { reserveUsd }), ...(model && { model }) });
          action.send(body);
        }}>
        <p>{wo.title} · {scopeLabel(d, s)}</p>
        {step && <p>{step.title} · {step.managed?.kind === "review" ? "独立会话，只读审查原始产物" : "仅派发此步骤"}</p>}
        <p>账号 · {rt?.accountId}</p>
        <p>本次只启动一轮 · 可自动返工 {repair ? "1 次" : "0 次"} · 本单预算 {wo.budget.costUsd === null ? "未设置" : wo.budget.costUsd + " 美元"}。</p>
        <p>按执行器账单计量。单轮价格未知，不代表免费。预留金额不能保证单轮费用上限。</p>
        {cost && <p>目标已知 {cost.totalUsd} 美元 · 已预留 {cost.reservedUsd} 美元 · 待对账 {cost.unresolved} 轮 · 未计量 {cost.unmetered} 轮
          {m.goalBudgetUsd !== undefined && (" · 共享预算可用 " + (remaining === null ? "待核实" : remaining + " 美元"))}</p>}
        {m.goalBudgetUsd && <p>本次预留 {reserveUsd} 美元，目标共享预算 {m.goalBudgetUsd} 美元。实际费用可能超出预留。</p>}
        <p>{rt?.name} · {model || defaultModel || "驱动默认模型"} · {preset === "read_only" ? "只读" : "允许写入此工作区"} · 禁止联网</p>
        {m.inputs?.map(i => <p className="msg-text" key={i.workOrderId}>同时发送获准摘要 · {i.workOrderId} 第 {i.revision} 版 · {i.summary}</p>)}
        {repair && <p>授权 30 分钟 · {check?.name} 退出码 1 时允许一次{repair.strategy === "compatibility" ? "兼容修复" : "实现修正"}。单项预算 {repair.budgetUsd} 美元，在途费用可能超出。超时、余额不足、计量不明或执行环境变化时不返工。</p>}
        {requireApproval && <p>本次只生成待办，不启动执行器或授权返工。可在主控、获准私网设备或本人私聊核对。远程批准 SSH 执行、共享摘要、步骤、写入或单项预算超过 1 美元须独立验证。共享来源须在该入口可见，摘要与权限不能完整核对时请在主控处理。仅批准本次选定步骤，后续步骤仍需另行派发。</p>}
        <p>会将本项要求与验收清单交给执行器，可能产生费用。沿用任务单、Dot 和平台预算，仍需满足平台审批。</p>
        {confirm !== fingerprint && <p role="alert">配置已变化，请返回核对。</p>}
      </ConfirmDialog>
    </div>
  </details>;
}

export function Revise({ wo, m, initialDescription, suggestion, blockedReason, onSaved }: Props & {
  initialDescription?: string; suggestion?: StepPlanDraft; blockedReason?: string | null; onSaved?: () => void;
}) {
  const [description, setDescription] = useState(initialDescription ?? (suggestion ? stepSuggestionDescription(wo, suggestion) : wo.description));
  const workflowId = wo.executionPolicy.strategy === "workflow" ? wo.executionPolicy.workflowId : null;
  const workflow = useWorkflow(workflowId).data;
  const [reuse, setReuse] = useState(false);
  const [plan, setPlan] = useState<PlanDraft>(() => ({
    steps: suggestion ? suggestion.proposal.steps.map(s => ({ title: s.title, kind: s.kind, dependsOn: s.dependsOn })) : wo.plan.map(s => ({ title: s.title, kind: s.managed?.kind ?? "execute",
      dependsOn: s.dependsOn.map(id => wo.plan.findIndex(p => p.id === id)) })),
    criterionRules: m.criteria.map(c => c.rule ?? {}),
  }));
  const [text, setText] = useState(m.criteria.map((c) => c.title).join("\n"));
  const [open, setOpen] = useState(false);
  const action = useManagedAction(wo, "control", () => { setOpen(false); onSaved?.(); });
  const canReuse = !!workflowId && workflow?.state === "completed" && !m.paused && !m.blockedBy && !m.changedHead &&
    m.accepted?.revision === m.revision && description === wo.description && !plan.steps?.length;
  const keep = canReuse && reuse;
  const parsed = OrderControl.safeParse({ workOrderId: wo.id, revision: m.revision, action: "revise", description, criteria: lines(text), ...plan,
    ...(suggestion?.sourceFingerprint && { expectedSourceFingerprint: suggestion.sourceFingerprint }),
    ...(workflowId && (keep ? { reuseWorkflowId: workflowId } : { retireWorkflowId: workflowId })) });
  return <details className="fold" open={initialDescription !== undefined || !!suggestion}>
    <summary>修订或重做</summary>
    <div className="fold-body">
      <FormRows>
        <TextAreaRow label="修订后的要求" value={description} onChange={setDescription} />
        <TextAreaRow label="修订后的验收清单" hint="每行一条，最多 20 条。更名后请重新核对该项证据规则。" value={text} onChange={v => {
          setPlan({ ...plan, criterionRules: lines(v).map(c => plan.criterionRules?.[lines(text).indexOf(c)] ?? {}) });
          setText(v);
        }} />
        <PlanFields scope={m.scope} criteria={lines(text)} {...plan} change={patch => setPlan({ ...plan, ...patch })} />
        {canReuse && <PickRow label="仅改验收清单，重新核实原分工产物并逐项重验，不新增执行" checked={reuse} onChange={setReuse} />}
      </FormRows>
      {!!m.workflowTurnsUsed && !keep && <p>已占用 {m.workflowTurnsUsed} 次专用操作。请留空通用步骤。重做需另行批准设计、实现与验证各一次。</p>}
      {suggestion && <p>已载入负责人建议，原要求和证据规则保留。你可逐项编辑。保存只修订计划，之后仍需重新接单并逐步确认。</p>}
      {blockedReason && <p role="alert">{blockedReason}</p>}
      {!parsed.success && suggestion && <p role="alert">请核对要求、步骤和清单长度；当前草案尚不能保存。</p>}
      <Button disabled={!parsed.success || !!blockedReason} onClick={() => setOpen(true)}>核对改动</Button>
      <ConfirmDialog open={open} title="确认修订" confirmLabel="保存新版本" confirmVariant="primary"
        confirmDisabled={!parsed.success || !!blockedReason} pending={action.isPending} error={action.error} onCancel={() => setOpen(false)} onConfirm={() => {
          if (!parsed.success || blockedReason) return;
          const { workOrderId: _id, ...body } = parsed.data;
          action.send(body);
        }}>
        <strong>第 {m.revision} 版</strong>
        <p className="msg-text">{wo.description}{"\n"}{m.criteria.map((c) => c.title).join("\n")}</p>
        <strong>第 {m.revision + 1} 版</strong>
        <p className="msg-text">{description}{"\n"}{text}</p>
        <PlanSummary {...plan} />
        {blockedReason && <p role="alert">{blockedReason}</p>}
        <p>{keep ? "保留原分工、授权材料与客观产物。清空人工判定，重新逐项验收。无法核实时停止修订。" :
          "保留原记录，清空接单确认与获准摘要，重新逐项验收。不会自动重派。"}</p>
        {workflowId && !keep && <p>本版将停止使用原分工。原费用和占用次数保留，没有新的付费授权。</p>}
      </ConfirmDialog>
    </div>
  </details>;
}

function WorkflowProposal({ wo, m, d }: Props & { d: Directory }) {
  const [runtimeId, setRuntime] = useState("");
  const [designModel, setDesign] = useState("");
  const [implementationModel, setImplementation] = useState("");
  const [reserve, setReserve] = useState("");
  const { queryClient } = useServices();
  const proposal = useManagedAction(wo, "control", () => {
    void queryClient.invalidateQueries({ queryKey: qk.workflows() });
    void queryClient.invalidateQueries({ queryKey: qk.requests({ status: "pending" }) });
  });
  const scope = m.scope;
  if (scope.kind !== "project" || !d.workspaces.some(ws => ws.id === scope.workspaceId &&
      ws.kind === "worktree" && ws.machineId === null && ws.status === "ready")) return null;
  const candidates = executors(d, scope, "workspace_write").filter(r => r.kind === "codex" && r.status.loginGeneration &&
    r.status.supportedLevels.includes("read_only") && new Set(r.status.models).size > 1);
  const rt = candidates.find(r => r.id === runtimeId);
  const options = [{ value: "", label: "明确选择模型" }, ...(rt?.status.models ?? []).map(value => ({ value, label: value }))];
  const reserveUsd = m.goalBudgetUsd ? Number(reserve) : undefined;
  const valid = !m.strictBudget && (!m.goalBudgetUsd || (reserveUsd && Number.isFinite(reserveUsd) && reserveUsd > 0)) &&
    designModel !== implementationModel && rt?.status.models.includes(designModel) && rt.status.models.includes(implementationModel);
  return <details className="fold">
    <summary>申请双模型工作流</summary>
    <div className="fold-body goal-summary">
      <p>仅限本机独立 Git 工作树。设计只读、实现可写、验证只读，各一次。需在收件箱单独批准，之后逐步确认。完成验证后仍需逐项验收。</p>
      <p>原 Claude 设计预设不能保证断网。本单只接受可断网的两个不同 Codex 模型。不会自动替换模型或追加返工。</p>
      {!!m.workflowTurnsUsed && <p>原分工累计占用 {m.workflowTurnsUsed} 次。这次申请追加设计、实现、验证各一次。</p>}
      {!candidates.length ? <p>请先检测本机 Codex。需要可核实登录主体、支持工作区写入和只读权限且至少有两个模型的条目。</p> : <FormRows>
        <SelectRow label="执行器与账号" value={runtimeId} onChange={id => { setRuntime(id); setDesign(""); setImplementation(""); }}
          options={[{ value: "", label: "选择本机执行器" }, ...candidates.map(r => ({ value: r.id, label: r.name + " · " + r.accountId }))]} />
        <SelectRow label="设计模型" value={designModel} onChange={setDesign} options={options} />
        <SelectRow label="实现与验证模型" value={implementationModel} onChange={setImplementation} options={options} />
        {m.goalBudgetUsd && <TextRow label="每一阶段预留（美元）" value={reserve} onChange={setReserve} />}
      </FormRows>}
      <Button disabled={!valid || proposal.isPending} onClick={() => proposal.send({ revision: m.revision,
        action: "workflow", runtimeId, designModel, implementationModel, reserveUsd, priorWorkflowTurns: m.workflowTurnsUsed })}>
        {m.workflowTurnsUsed ? "申请追加专用额度" : "申请专用审批"}</Button>
      <ErrorBox error={proposal.error} />
    </div>
  </details>;
}

function Steps({ wo, m, d, editable, attempt }: Props & {
  d: Directory; editable: boolean; attempt: ReturnType<typeof useAttemptEvidence>;
}) {
  const [failure, setFailure] = useState("");
  const action = useManagedAction(wo, "control", () => setFailure(""));
  const active = wo.plan.find(s => s.status === "in_progress");
  return <section>
    <h3>执行步骤 · {wo.plan.filter(s => s.status === "done").length} / {wo.plan.length} 已核对</h3>
    <ol>{wo.plan.map(s => {
      const missing = s.dependsOn.filter(id => !wo.plan.some(t => t.id === id && t.status === "done" && t.managed?.proof));
      const canConfirm = editable && s === active && attempt.turn && attempt.turn.agentId === s.agentIds[0];
      const confirm = (reason?: string) => {
        if (canConfirm) action.send({ revision: m.revision, action: "confirm_step", stepId: s.id, turnId: attempt.turn?.id, failure: reason });
      };
      return <li key={s.id} className="goal-summary">
        <strong>{s.title} · {s.managed?.kind === "review" ? "独立只读审查" : "执行"}</strong>
        {s.agentIds.map(id => <a className="link" key={id} href={links.agent(id)}>打开本步执行与检查记录</a>)}
        {s.managed?.proof && <><p>已核对 · <DayTime iso={s.managed.proof.verifiedAt} /></p><ProofReferences proof={s.managed.proof} /></>}
        {!!missing.length && <p>等待核对 · {missing.map(id => wo.plan.find(t => t.id === id)?.title).join("、")}</p>}
        {s.status === "blocked" && <p role="alert">未通过 · {s.notes}。请只修正本步问题，修订后重验本步和依赖项。</p>}
        {s.status === "in_progress" && <p>已派发，等待执行结束和本人核对</p>}
        {canConfirm && <>
          <Button disabled={!!attempt.blocked || action.isPending} onClick={() => confirm()}>确认本步通过</Button>
          <details className="fold"><summary>标记本步未通过</summary>
            <FormRows><TextRow label="失败原因" maxLength={1000} value={failure} onChange={setFailure} /></FormRows>
            <Button disabled={!failure.trim() || action.isPending} onClick={() => confirm(failure)}>记录失败并阻止依赖步骤</Button>
          </details>
        </>}
        {editable && !active && s.status === "pending" && !missing.length && <Dispatch wo={wo} m={m} d={d} step={s} />}
      </li>;
    })}</ol>
    <ErrorBox error={action.error} />
  </section>;
}

export function ManagedPanel({ wo, m, compact = false }: Props & { compact?: boolean }) {
  const route = useRoute();
  const openConfig = !compact && route.page === "workOrders" && route.workOrderId === wo.id && route.showConfig;
  const [coordinationRequest, setCoordinationRequest] = useState<{ version: string; kind: string; text: string } | null>(null);
  const d = useDirectory();
  const disconnected = useGoalDisconnected();
  const machineProblem = !d.pending && !d.error && executionTarget(d, m.scope).blocked;
  const orders = useGoalWorkOrders(m.goalId);
  const attempt = useAttemptEvidence(wo);
  const workflowId = wo.executionPolicy.strategy === "workflow" ? wo.executionPolicy.workflowId : null;
  const workflow = useWorkflow(workflowId);
  const workflowStarted = !!workflowId && (!!m.agentId || !!workflow.data?.operations.length);
  const control = useManagedAction(wo, "control");
  const owner = d.dots.find((x) => x.id === wo.dotId);
  const active = !m.supersededBy && !WORK_ORDER_DONE.includes(wo.status);
  const siblings = orders.error ? [] : orders.data?.items.filter((x) => x.managed?.goalId === m.goalId && !x.managed.supersededBy) ?? [];
  const lookup = (id: string) => siblings.find(x => x.id === id)?.managed;
  const cleared = evidenceCleared(m, lookup);
  const waiting = m.dependsOn.filter((id) => !siblings.some((x) => x.id === id && x.status === "completed" && x.managed &&
    !x.managed.changedHead && !evidenceCleared(x.managed, lookup) && x.managed.criteria.every(satisfied)));
  const settled = m.criteria.filter((c) => c.status === "passed" && !evidenceUnavailable(c)).length;
  const expired = !!m.accepted && (m.accepted.revision !== m.revision || (!!owner && m.accepted.generation !== (owner.contextGeneration ?? 1)));
  const pendingRecovery = !!m.recovery && !m.recovery.confirmedAt;
  const ready = active && !pendingRecovery && !cleared && !disconnected && !m.paused && !m.blockedBy && !expired && !waiting.length && !orders.isPending && !orders.error;
  const processing = ready && (!!m.accepted || !!m.agentId || m.criteria.some(c => c.status !== "pending"));
  const version = [wo.id, m.revision, owner?.contextGeneration ?? 1, cleared, m.agentId].join("/");
  return <section className="goal-summary">
    <h2>{m.goalTitle} · 第 {m.revision} 版</h2>
    {m.coordination?.origin && <a className="link" href={links.dot(m.coordination.origin.dotId, m.coordination.origin.sessionId)}>发起会话</a>}
    {m.previousGoal && <a className="link" href={links.workOrder(m.previousGoal.workOrderId)}>查看关联的原目标</a>}
    {!compact && !m.supersededBy && !disconnected && siblings.length === m.members?.length && siblings.length > 0 &&
      siblings.every(x => WORK_ORDER_DONE.includes(x.status)) &&
      <GoalButton followUp={{ goalId: m.goalId, revisions: siblings.map(x => ({ workOrderId: x.id, revision: x.managed!.revision })) }} />}
    {m.replaces && <a className="link" href={links.workOrder(m.replaces)}>查看被接替的原单</a>}
    {m.supersededBy ? <p className="notice">本单已改派，仅供查阅。<a href={links.workOrder(m.supersededBy)}>查看接替单</a></p> :
      <GoalControls m={m} items={siblings} compact={compact} />}
    <div className="goal-actions">
      <DotChip dotId={wo.dotId} />
      <strong>{!active ? "已结束" : pendingRecovery ? "执行结果待核实" : m.paused ? "已暂停" : waiting.length ? "等待前置项" : m.criteria.some((c) => c.status === "failed") ? "验收未通过" : m.agentId ? "已派发" : m.accepted ? "已接单" : "待接单"}</strong>
      {active && !m.blockedBy && <Button disabled={control.isPending || (m.paused && (disconnected || pendingRecovery))} onClick={() => control.send({ revision: m.revision, action: m.paused ? "resume" : "pause" })}>
        {m.paused ? "恢复任务" : "暂停并停止执行"}
      </Button>}
    </div>
    {active && m.paused && <p>已阻止新执行。请在 Agent 时间线确认停止结果，恢复不会自动重派。</p>}
    <ErrorBox error={control.error ?? d.error ?? orders.error} />
    <p>{scopeLabel(d, m.scope)}</p>
    {!compact && <CoordinationPanel orders={siblings.length ? siblings : [wo]} disconnected={disconnected || orders.isPending || !!orders.error}
      evidence={attempt.evidence} currentId={wo.id}
      onAction={(row: CoordinationRow, kind) => {
        if (row.id !== wo.id || row.revision !== m.revision || disconnected) return;
        const destination = kind === "handoff" ? "managed-inputs-" : ["revise", "retest"].includes(kind) ? "managed-revise-" : "managed-evidence-";
        const section = document.getElementById(destination + wo.id);
        section?.querySelectorAll("details").forEach(details => { details.open = true; });
        section?.scrollIntoView({ behavior: "smooth", block: "start" });
        if (["retest", "inspect", "reconcile", "revise", "resume"].includes(kind)) setCoordinationRequest({ version, kind,
          text: kind === "retest" ? "请根据本单当前失败记录生成可核对的重验步骤草案，覆盖全部原验收项，列出最小修正和重验范围。保留原范围与禁止事项，不启动执行、不重发或增加付费授权。" :
            "请核对本单当前执行与验收依据，区分已知事实、未知原因和受影响验收项，提出需要本人确认的接续动作。不要更改任务、重发或外发原始报告。" });
      }} />}
    {!compact && coordinationRequest && <section className="card goal-summary" role="status">
      <strong>已打开本项接续预览</strong>
      {coordinationRequest.version !== version ? <p>版本或授权已变化，原预览失效。请从当前协调待办重新打开。</p> : <>
        <p>先核对原依据与费用；发送给负责人可能产生模型费用，仍需本人主动发送。重验建议由本版工具生成后可在“负责人步骤建议”载入修订预览。</p>
        {owner && ready ? <ManagedConversation key={version + ":coordination:" + coordinationRequest.kind}
          dot={owner} workOrderId={wo.id} m={m} ready={ready} initialText={coordinationRequest.text} /> :
          <p>本单当前不能发起模型会话。请先通过下方原执行、暂停核实或修订入口办理；不会自动恢复。</p>}
      </>}
      <Button viewOnly size="sm" onClick={() => setCoordinationRequest(null)}>关闭接续预览</Button>
    </section>}
    {machineProblem && <p className="notice" role="status">{machineProblem}。断线期间请先核对停止回执。</p>}
    {!compact && !disconnected && <ManagedSettlement key={wo.id + ":" + m.revision} wo={wo} m={m} d={d} evidenceUnavailable={cleared} />}
    {cleared && <p role="alert">本单或前置交付的依据已清除或过期，当前无法复核。原判定仅供查阅，不能用于新的验收、共享或合并。</p>}
    {m.blockedBy && <p role="alert">{m.blockedBy}</p>}
    {expired && active && !m.paused && <p role="alert">原接单已过期，请核对当前权限和执行结果后修订。</p>}
    {!compact && !m.supersededBy && <div id={"managed-inputs-" + wo.id}><DeliveryInputs key={"DeliveryInputs:" + version} wo={wo} m={m} d={d} siblings={siblings}
      ready={ready && !d.error && !d.pending} pending={control.isPending} send={control.send} /></div>}
    {!compact && !m.supersededBy && owner && d.dots.find(dot => dot.id === m.coordination?.coordinatorId && dot.role === "chief") &&
      <DeliverySummary key={"summary:" + wo.id + ":" + m.revision + ":" + (owner.contextGeneration ?? 1)} order={wo} owner={owner}
        chief={d.dots.find(dot => dot.id === m.coordination?.coordinatorId && dot.role === "chief")!}
        evidence={attempt.evidence}
        disconnected={disconnected || d.pending || !!d.error} pending={control.isPending} send={control.send} />}
    {active && m.recovery && !m.recovery.confirmedAt && <section className="notice" role="alert">
      <h3>上次执行可能已发出，未收到确认</h3>
      <p>原轮次 <code>{m.recovery.turnId}</code> · <DayTime iso={m.recovery.detectedAt} />。核对原进程、实际产物与完整账单后再确认。此操作不会重发、恢复或判定通过。</p>
      {!compact && !disconnected && <Button disabled={control.isPending || attempt.turn?.id !== m.recovery.turnId ||
        !attempt.turn.spend || !!wo.goalCost?.pending.some(p => p.turnId === m.recovery?.turnId)}
        onClick={() => {
          const rec = m.recovery;
          if (rec && attempt.turn?.id === rec.turnId && attempt.turn.spend &&
              window.confirm("已核实原执行停止、产物、外部操作与账单？仅记录核对，不会重新执行。"))
            control.send({ action: "confirm_recovery", checked: true, revision: m.revision, turnId: rec.turnId,
              effectId: rec.effectId, expectedSeq: attempt.turn.spend.seq });
        }}>我已核实原轮次</Button>}
    </section>}
    {active && <RecoveryGuide m={m} attempt={attempt} pendingBills={wo.goalCost?.pending.length ?? 0} />}
    <div id={"managed-evidence-" + wo.id}>{m.agentId && <AttemptEvidence agentId={m.agentId} attempt={attempt} />}</div>
    {!compact && workflowId && <WorkOrderWorkflows workOrder={wo} />}
    {(workflowStarted || !!m.workflowTurnsUsed) && active && <p>原分工已占用 {m.workflowTurnsUsed ?? workflow.data?.operations.length} 次。修订或改派后仍需专用审批。改派请使用本机独立工作树，留空通用步骤。</p>}
    {workflowId && active && (expired || m.changedHead || workflow.data?.state === "blocked" ||
      workflow.data?.runtimeSnapshot.some(s => !s.loginGeneration || s.loginGeneration !== d.runtimes.find(rt => rt.id === s.runtimeId)?.status.loginGeneration)) &&
      <p role="alert">原分工授权或产物待核实。无法核对时请修订要求，重新申请分工。</p>}
    {m.changedHead && <p role="alert">工作区提交已变化，原证据失效。请修订后重新核对。</p>}
    {!!wo.plan.length && <Steps key={"Steps:" + version} wo={wo} m={m} d={d} attempt={attempt}
      editable={!compact && processing && !m.changedHead && !d.error && !d.pending} />}
    {siblings.length > 1 && <details className="fold" open={!!waiting.length}>
      <summary>同一目标与依赖 · {siblings.length} 项</summary>
      <ul>{siblings.filter((x) => x.id !== wo.id).map((x) => <li key={x.id}>
        {waiting.includes(x.id) ? "等待验收 · " : m.dependsOn.includes(x.id) ? "前置已通过 · " : ""}
        <a href={links.workOrder(x.id)}>{x.title}</a>
      </li>)}</ul>
    </details>}
    <h3>验收清单 · {settled} / {m.criteria.length} 已通过 · {m.criteria.filter(c => c.status === "na" && !evidenceUnavailable(c)).length} 不适用</h3>
    {m.criteria.some(evidenceUnavailable) && <p>依据已失效的历史判定保留在下方，不计入当前通过数。</p>}
    {m.criteria.map((c) => <div className="card goal-summary" key={c.id}>
      <Evidence c={c} />
      {!compact && <EvidenceControls order={wo} criterion={c} disconnected={disconnected} pending={control.isPending} send={control.send} />}
      {!compact && processing && c.status === "pending" && <Review key={"Review:" + version} wo={wo} m={m} c={c}
        blocked={m.changedHead ? "工作区提交已变化，请修订任务后重新核对。" : wo.plan.some(s => s.status !== "done")
          ? "请先确认所有执行步骤" : workflowId && workflow.data?.state !== "completed"
          ? "请先完成专用工作流设计、实现和验证" : attempt.blocked} />}
    </div>)}
    {compact ? <a className="link" href={links.workOrder(wo.id)}>打开详情核对与办理</a> : <>
      {!wo.plan.length && !workflowId && processing && !d.error && !d.pending && <>
        {!m.workflowTurnsUsed && <Dispatch key={"Dispatch:" + version} wo={wo} m={m} d={d} />}
        {!m.agentId && wo.executionPolicy.strategy === "undecided" && m.criteria.every(c => c.status === "pending") &&
          <WorkflowProposal wo={wo} m={m} d={d} />}
      </>}
      {active && !pendingRecovery && !disconnected && <div id={"managed-revise-" + wo.id}><Revise key={"Revise:" + version} wo={wo} m={m} /></div>}
      {active && !pendingRecovery && owner && !disconnected && <StepSuggestion key={"StepSuggestion:" + version}
        chief={d.dots.find(dot => dot.id === m.coordination?.coordinatorId)} order={wo} dot={owner} evidence={attempt.evidence} conversationId={"managed-conversation-" + wo.id}
        renderDraft={(draft, blocked, done, messageId) => <Revise key={messageId} wo={wo} m={m} suggestion={draft} blockedReason={blocked} onSaved={done} />} />}
      {active && !disconnected && m.paused && m.members?.includes(wo.id) && !d.error && !d.pending && (
        <Reassign key={"Reassign:" + version} d={d} currentId={wo.dotId} workOrderId={wo.id} revision={m.revision} />
      )}
      <HistoryResult key={"history-result:" + wo.id + ":" + m.revision} order={wo} disconnected={disconnected} />
      {/* Keep pending manual previews mounted across revisions; the conversation rechecks its actual binding. */}
      {owner && !d.error && <div id={"managed-conversation-" + wo.id}><ManagedConversation key={"ManagedConversation:" + wo.id + ":" + (owner.contextGeneration ?? 1)} dot={owner} workOrderId={wo.id} m={m} ready={ready} openConfig={openConfig} /></div>}
      {m.history.map((h) => <details className="fold" key={h.revision}>
        <summary>历史 · 第 {h.revision} 版 · <DayTime iso={h.changedAt} /></summary>
        <div className="fold-body goal-summary">
          {h.reason && <p>{h.reason}</p>}
          {h.accepted && <p>第 {h.accepted.revision} 版接单 · {h.accepted.dotId} · <DayTime iso={h.accepted.at} /></p>}
          {h.inputs?.map(i => <p key={i.workOrderId}>曾引用 {i.workOrderId} · 第 {i.revision} 版 · {i.criterionId}</p>)}
          <p className="msg-text">{h.description}</p>
          {h.steps?.map((s, i) => <p key={i}>{s.title} · {s.agentIds.map(id => <a key={id} href={links.agent(id)}>旧版步骤记录</a>)}</p>)}
          {h.criteria.map((c) => <div key={c.id}><Evidence c={c} /></div>)}
          {h.agentId && <a href={links.agent(h.agentId)}>旧版执行记录</a>}
        </div>
      </details>)}
    </>}
  </section>;
}
