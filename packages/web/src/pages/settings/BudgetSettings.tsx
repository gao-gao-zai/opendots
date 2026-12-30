// SPDX-License-Identifier: GPL-3.0-or-later
// 设置 → 预算（m5-spec 6.3～6.6、6.8、11.2）：每个 Dot 的默认日、月上限（日上限沿用 runaway.dailyCostUsd）、平台总的日、月上限、
// 提醒线、下一个周期自动恢复、到上限时打断有计量的 Agent。全都可以不设，不设时和以前一样。
// 写明单价未知的、走订阅额度的不计入，周期按平台进程的本地时区算；到了上限怎么放行。下面列本月到现在每个 Dot 花了多少、它的上限。
import { useCostsByDot } from "../../api/costs.ts";
import { useDots, useSettings } from "../../api/queries.ts";
import { FormRows, SwitchRow } from "../../components/fields.tsx";
import { Row, Rows, Section } from "../../components/Layout.tsx";
import { ErrorBox, Loading } from "../../components/ui.tsx";
import { links } from "../../lib/router.ts";
import { dotCapSummary } from "../dots/dotBudget.ts";
import { formatCost } from "../info/info.ts";
import { BUDGET_GROUPS, BUDGET_KEYS, settingsProblems } from "./settingsForm.ts";
import { GroupSections, SaveBar, useSettingsSection } from "./SettingFields.tsx";

/** 页面开头的几条说明（m5-spec 6.1、6.4、6.8、11.2）。 */
export const BUDGET_NOTES = [
  "全都可以不设；不设时和以前一样，不挡任何东西。数值最小 $0.01。",
  "单价未知的花费不计入上限（Agent 的条目里填了单价之后按它算）；走订阅额度、登录方式不明的也不计入。",
  "花费是平台按用量和单价算的，或者智能体自己估的，可能和服务商账单有出入。",
  "日、月按平台进程的本地时区算：每天 0 点、每月 1 日翻篇。",
] as const;

/** 本月到现在：平台总的，和每个 Dot 的（花了多少、上限），点进去改这个 Dot 的上限。 */
function MonthSoFar() {
  const costs = useCostsByDot({});
  const dots = useDots();
  const settings = useSettings().data;
  const byId = new Map((costs.data?.items ?? []).map((x) => [x.dotId, x] as const));
  const list = dots.data?.items ?? [];
  const unowned = byId.get(null);
  return (
    <Section title="本月到现在" desc={costs.data ? `平台总的 ${formatCost(costs.data.totalUsd)}（平台算的，不是账单）` : undefined}>
      <ErrorBox error={costs.error ?? dots.error} />
      {costs.data && costs.data.unpricedAgentTurns > 0 && (
        <p className="set-note">本月有 {costs.data.unpricedAgentTurns} 轮 Agent 单价未知，没有算进去，也不计入上限。</p>
      )}
      {(costs.data?.unpricedReviews ?? 0) > 0 && <p className="set-note">本月有 {costs.data!.unpricedReviews} 次自动审核单价未知，没有算进去，也不计入上限。</p>}
      {list.length === 0 && !(unowned && unowned.totalUsd > 0) ? (
        dots.isPending || costs.isPending ? (
          <Loading />
        ) : (
          <p className="set-note">还没有 Dot。</p>
        )
      ) : (
        <FormRows>
          <Rows>
            {list.map((d) => {
              const c = byId.get(d.id);
              return (
                <Row
                  key={d.id}
                  href={links.settings("dots", d.id)}
                  icon="message"
                  title={d.name}
                  sub={dotCapSummary(d, settings)}
                  trailing={<span className="num-tab">{c ? formatCost(c.totalUsd) : "—"}</span>}
                  chevron
                />
              );
            })}
            {unowned && unowned.totalUsd > 0 && (
              <Row icon="bot" title="你直接派的 Agent 和自动审核" sub="不属于任何 Dot，只计入平台总的上限" trailing={<span className="num-tab">{formatCost(unowned.totalUsd)}</span>} />
            )}
          </Rows>
        </FormRows>
      )}
    </Section>
  );
}

export function BudgetSettings() {
  const section = useSettingsSection(BUDGET_KEYS);
  const { settings, form, setForm, patch } = section;
  if (settings.isPending) return <Loading />;
  if (settings.error) return <ErrorBox error={settings.error} />;
  if (!form) return <Loading />;
  const problems = settingsProblems(form, BUDGET_GROUPS);
  const b = form.budget;
  return (
    <>
      <p className="set-note">查看上游平台剩余额度：<a className="link" href={links.settings("quotas")}>打开额度概览</a></p>
      <form
        className="form"
        onSubmit={(e) => {
          e.preventDefault();
          if (!problems.length && Object.keys(patch).length) section.save.mutate(patch);
        }}
      >
        <ul className="set-note set-lead budget-notes">
          {BUDGET_NOTES.map((n) => (
            <li key={n}>{n}</li>
          ))}
        </ul>
        <GroupSections groups={BUDGET_GROUPS} form={form} setForm={setForm} />
        <Section title="到了上限以后" desc="到了上限：暂停 Dot 并通知你；排着的信息搜集不启动；有计量的 Agent 的新一轮、新派出排队，不丢。投给 Dot 的消息照常存着等它恢复。">
          <FormRows>
            <SwitchRow
              label="打断正在跑的有计量的 Agent"
              hint="开着时跨过上限就打断，这一轮照常收尾、提交检查点；关掉时让这一轮跑完，下一轮排队。走订阅额度的 Agent 不受影响。"
              checked={b.interruptMetered}
              onChange={(v) => setForm({ ...form, budget: { ...b, interruptMetered: v } })}
            />
            <SwitchRow
              label="下一个周期自动恢复"
              hint="因每天的上限暂停的，第二天自动恢复；因每月的上限暂停的，下个月恢复。你手动暂停的不会自动恢复。"
              checked={b.autoResume}
              onChange={(v) => setForm({ ...form, budget: { ...b, autoResume: v } })}
            />
          </FormRows>
          <p className="set-note">
            放行：Dot 因花费上限暂停后，在它的详情里点“今天放行”或“本月放行”，这个周期不再按这种上限挡（Dot 的和平台总的都算）；也可以把上限调高后再恢复。
          </p>
        </Section>
        <SaveBar section={section} problems={problems} groups={BUDGET_GROUPS} />
      </form>
      <MonthSoFar />
    </>
  );
}
