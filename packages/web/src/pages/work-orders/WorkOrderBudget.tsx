// SPDX-License-Identifier: GPL-3.0-or-later
// 任务单的花费和预算（m5-spec 6.7、11.2）：预算多少、到了 80% / 到了预算（服务端记的），你可以设、调高调低、清掉
// （work_order.set_budget，只有你能调高）。已花多少照服务端算好的合计显示（GET /work-orders/:id 的 cost，core 的 workOrderCostParts），
// 和花费卡一样写"已花 / 预算"加进度条，再分 Agent 和信息搜集两项；网页不自己加总（不变量 17）。
// 任务单页再列这张单下每一轮 Agent 记过的花费和来源。
import { useState } from "react";
import type { AgentTurn, WorkOrderDetail } from "@opendots/contracts";
import { useQueries } from "@tanstack/react-query";
import { commands, useCommand } from "../../api/commands.ts";
import { qk } from "../../api/keys.ts";
import type { ListPage } from "../../api/keys.ts";
import { useServices } from "../../api/services.ts";
import { Button } from "../../components/Button.tsx";
import { DrawerSection } from "../../components/Drawer.tsx";
import { NumberInput } from "../../components/fields.tsx";
import { Row, Rows, Section } from "../../components/Layout.tsx";
import { Tag } from "../../components/Status.tsx";
import { ErrorBox, Fold } from "../../components/ui.tsx";
import { links } from "../../lib/router.ts";
import { WORK_ORDER_DONE } from "../../lib/status.ts";
import { SPEND_INCOMPLETE_TEXT, spendIncomplete, spendText, spendTitle } from "../dots/spend.ts";
import { WO_BUDGET_SCOPE, woBudgetEditable, woBudgetIssue, woBudgetPercent, woBudgetState, woCostPartsText, woSpendLines, woSpentText } from "./budget.ts";
import type { WoSpendLine } from "./budget.ts";
import { DayTime } from "./WorkOrderBits.tsx";

/** 预算那一行：金额（或"没设"）、到了 80% / 到了预算，"设预算"、"改预算"展开一个小表单。 */
export function BudgetEditor({ wo }: { wo: WorkOrderDetail }) {
  const cur = wo.budget?.costUsd ?? null;
  const [editing, setEditing] = useState(false);
  const [v, setV] = useState<number | null>(cur);
  const set = useCommand((usd: number | null) => commands.workOrderSetBudget(wo.id, usd), {
    invalidate: () => [qk.workOrder(wo.id), ["workOrders"]],
    onSuccess: () => setEditing(false),
  });
  const editable = woBudgetEditable(wo, WORK_ORDER_DONE);
  const st = woBudgetState(wo);
  const issue = woBudgetIssue(v);
  const open = () => {
    set.reset();
    setV(cur);
    setEditing(true);
  };
  const pct = woBudgetPercent(wo);
  return (
    <div className="wo-budget">
      <div className="wo-budget-line">
        <span className="wo-budget-val num-tab">{woSpentText(wo)}</span>
        {st && (
          <Tag tone={st.tone} title={st.detail}>
            {st.text}
          </Tag>
        )}
        {editable && !editing && (
          <Button size="sm" onClick={open}>
            {cur === null ? "设预算" : "改预算"}
          </Button>
        )}
        {!editable && <span className="muted small">任务单已经结束，不能再改</span>}
      </div>
      {pct !== null && (
        <div
          className={`progress wo-budget-bar${wo.budget?.reached ? " is-over" : wo.budget?.warned ? " is-warn" : ""}`}
          role="progressbar"
          aria-valuemin={0}
          aria-valuemax={100}
          aria-valuenow={pct}
          aria-label="已花占预算"
        >
          <span style={{ width: `${pct}%` }} />
        </div>
      )}
      {wo.cost && <p className="wo-budget-parts num-tab">{woCostPartsText(wo.cost)}</p>}
      {st && editable && <p className="wo-budget-note">{st.detail}。</p>}
      {editing && (
        <form
          className="wo-budget-form"
          noValidate
          onSubmit={(e) => {
            e.preventDefault();
            if (!issue) set.mutate(v);
          }}
        >
          <NumberInput value={v} onChange={setV} min={0.01} step="any" prefix="$" fractionDigits={2} ariaLabel="任务单的花费预算（美元）" invalid={v !== null && !!issue} />
          <Button size="sm" variant="primary" type="submit" disabled={!!issue || set.isPending}>
            保存
          </Button>
          {cur !== null && (
            <Button size="sm" disabled={set.isPending} onClick={() => set.mutate(null)} title="这个任务单不再按花费挡；排着的接着走">
              清掉预算
            </Button>
          )}
          <Button size="sm" variant="ghost" onClick={() => setEditing(false)}>
            取消
          </Button>
          {v !== null && issue && <span className="wo-budget-err">{issue}</span>}
        </form>
      )}
      <ErrorBox error={set.error} />
    </div>
  );
}

function SpendLineRow({ l }: { l: WoSpendLine }) {
  return (
    <Row
      compact
      icon="bot"
      href={links.agent(l.agentId)}
      title={`${l.agentTitle} · 第 ${l.round} 轮`}
      titleAttr={spendTitle(l.spend)}
      sub={
        <>
          {l.status === "running" ? "到现在 " : ""}
          {spendText(l.spend)}
          {spendIncomplete(l) && <span className="ag-fail"> · {SPEND_INCOMPLETE_TEXT}</span>}
        </>
      }
      time={<DayTime iso={l.startedAt} />}
    />
  );
}

/** 这张单下名下 Agent 的轮次（每个 Agent 一个查询，和 Agent 页共用缓存）。 */
function useWorkOrderTurns(wo: WorkOrderDetail): { lines: WoSpendLine[]; pending: boolean; error: unknown } {
  const { api } = useServices();
  const qs = useQueries({
    queries: wo.agents.map((a) => ({
      queryKey: qk.agentTurns(a.id),
      queryFn: () => api.get<ListPage<AgentTurn>>(`/agents/${encodeURIComponent(a.id)}/turns`),
    })),
  });
  const byAgent = new Map(wo.agents.map((a, i) => [a.id, qs[i]?.data?.items] as const));
  return {
    lines: woSpendLines(wo, (id) => byAgent.get(id)),
    pending: qs.some((q) => q.isPending),
    error: qs.find((q) => q.error)?.error ?? null,
  };
}

/** 任务单页的"花费和预算"一块。 */
export function WorkOrderSpendSection({ wo }: { wo: WorkOrderDetail }) {
  const t = useWorkOrderTurns(wo);
  const info = wo.infoTasks.filter((x) => (x.usage?.costUsd ?? 0) > 0).length;
  return (
    <Section title="花费和预算" desc={`${WO_BUDGET_SCOPE}。到了 80% 提醒办理的 Dot，到了预算会通知你。`}>
      <BudgetEditor wo={wo} />
      <p className="wo-budget-note">
        已花的是平台算的合计（含中途转到别的单的 Agent 在这里跑的轮次）。下面列现在挂在这张单下的 Agent 每一轮记过的花费
        {info > 0 ? `，信息搜集的每一笔在下面“信息搜集任务”里（${info} 个有花费）` : ""}。
      </p>
      <ErrorBox error={t.error} />
      {t.lines.length > 0 ? (
        <Fold className="cv-more" summary={<span>Agent 记过的花费（{t.lines.length} 轮）</span>}>
          <Rows>
            {t.lines.map((l) => (
              <SpendLineRow key={l.key} l={l} />
            ))}
          </Rows>
        </Fold>
      ) : (
        <p className="wo-none">{t.pending && wo.agents.length > 0 ? "…" : "这张单下的 Agent 还没有记过花费"}</p>
      )}
    </Section>
  );
}

/** 抽屉里的"预算"一块（每一笔在任务单页看）。 */
export function WorkOrderBudgetPanel({ wo }: { wo: WorkOrderDetail }) {
  return (
    <DrawerSection title="预算">
      <BudgetEditor wo={wo} />
      <p className="wo-budget-note">{WO_BUDGET_SCOPE}。每一笔在任务单页看。</p>
    </DrawerSection>
  );
}
