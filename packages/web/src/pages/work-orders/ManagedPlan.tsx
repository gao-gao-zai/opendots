// SPDX-License-Identifier: GPL-3.0-or-later
import type { CriterionRule, GoalScope, ManagedStep } from "@opendots/contracts";
import { Button } from "../../components/Button.tsx";
import { PickRow, TextRow } from "../../components/fields.tsx";

export type PlanDraft = { steps?: ManagedStep[]; criterionRules?: CriterionRule[] };

export function PlanFields({ scope, criteria, steps = [], criterionRules, change }: PlanDraft & {
  scope: GoalScope; criteria: string[]; change: (v: PlanDraft) => void;
}) {
  const canReview = scope.kind === "project" && !!scope.workspaceId;
  const edit = (index: number, patch: Partial<ManagedStep>) =>
    change({ steps: steps.map((s, j) => j === index ? { ...s, ...patch } : s) });
  const add = (kind: ManagedStep["kind"]) => change({ steps: [...steps, {
    title: kind === "review" ? "独立审查原始产物与验收要求" : "", kind, dependsOn: steps.length ? [steps.length - 1] : [],
  }] });
  const rule = (index: number, patch: CriterionRule) => change({
    criterionRules: criteria.map((_, j) => ({ ...criterionRules?.[j], ...(index === j && patch) })),
  });
  return <>
    {(canReview || scope.kind === "host") && <details className="fold" open={steps.length > 0 || undefined}>
      <summary>执行步骤与独立审查 · {steps.length || "默认单次执行"}</summary>
      <div className="fold-body goal-summary">
        <p>每步单独确认、计费和核对。一次只执行一步。独立审查用新会话只读检查原始产物，审查后不能再写入。</p>
        {steps.map((s, i) => <section key={i}>
          <TextRow label={`第 ${i + 1} 步 · ${s.kind === "review" ? "只读审查" : "执行"}`}
            value={s.title} maxLength={160} onChange={title => edit(i, { title })} />
          {steps.slice(0, i).map((prior, j) => <PickRow key={j} label={`等待第 ${j + 1} 步 · ${prior.title}`}
            checked={s.dependsOn.includes(j)} onChange={on => edit(i, { dependsOn: on ? [...s.dependsOn, j] : s.dependsOn.filter(n => n !== j) })} />)}
          {s.kind === "review" && !s.dependsOn.length && <p role="alert">请选择要审查的前置步骤。</p>}
        </section>)}
        <div className="goal-actions">
          <Button viewOnly size="sm" disabled={steps.length >= 16} onClick={() => add("execute")}>添加执行步骤</Button>
          {canReview && <Button viewOnly size="sm" disabled={!steps.length || steps.length >= 16} onClick={() => add("review")}>添加独立只读审查</Button>}
          {!!steps.length && <Button viewOnly size="sm" onClick={() => change({ steps: steps.slice(0, -1) })}>移除最后一步</Button>}
        </div>
      </div>
    </details>}
    {!!criteria.length && <details className="fold">
      <summary>逐项设置证据与适用条件</summary>
      <div className="fold-body goal-summary">
        <p>默认由本人核对原始产物。填写平台检查名称时，必须有本版对应检查和文件树。只有预先写明适用条件的项目可记为不适用。</p>
        {criteria.map((title, i) => <section key={i}>
          <strong>{title}</strong>
          {canReview && <TextRow label="必需的平台检查名称" value={criterionRules?.[i]?.checkName ?? ""} maxLength={256}
            onChange={v => rule(i, { checkName: v || undefined })} />}
          <TextRow label="适用条件" value={criterionRules?.[i]?.applicableWhen ?? ""} maxLength={500}
            onChange={v => rule(i, { applicableWhen: v || undefined })} />
        </section>)}
      </div>
    </details>}
  </>;
}

export function PlanSummary({ steps, criterionRules }: PlanDraft) {
  return <>
    {steps?.map((s, i) => <p key={i}>第 {i + 1} 步 · {s.kind === "review" ? "独立只读审查" : "执行"} · {s.title}
      {!!s.dependsOn.length && " · 等待步骤 " + s.dependsOn.map(j => j + 1).join("、")}</p>)}
    {criterionRules?.map((r, i) => (r.checkName || r.applicableWhen) && <p key={i}>验收项 {i + 1} · {r.checkName ? "平台检查 " + r.checkName : "人工核对"}
      {r.applicableWhen && " · 适用于 " + r.applicableWhen}</p>)}
  </>;
}
