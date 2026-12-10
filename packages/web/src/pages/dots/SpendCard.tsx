// SPDX-License-Identifier: GPL-3.0-or-later
// Dot 详情里的花费卡（m5-spec 6.1、6.4～6.6、6.8、11.2）：今天和本月的花费，按"它自己 / 信息搜集 / 它派出的 Agent"拆开，
// 按来源列出（每种来源照实写怎么得到的，不把估算说成账单），设了的上限和进度条，单价未知的轮数；"今天放行"、"本月放行"。
// 数都是服务端算的（GET /dots/:id/costs，求和只在 core/cost.ts），这里只显示。
// 走订阅额度、登录方式不明的花费是 0：照"只显示它自己上报的用量"列出轮数和 token，外部大脑再写对方报的额度百分比（审查 SPEND-1）；
// 按来源今天、本月都列（审查 SPEND-2）。
import type { Dot } from "@opendots/contracts";
import { commands, useCommand } from "../../api/commands.ts";
import { useDotCosts } from "../../api/costs.ts";
import type { DotCosts, PeriodCost } from "../../api/costs.ts";
import { qk } from "../../api/keys.ts";
import { Button } from "../../components/Button.tsx";
import { DrawerSection } from "../../components/Drawer.tsx";
import { Tag } from "../../components/Status.tsx";
import { ErrorBox, Fold, Loading } from "../../components/ui.tsx";
import { links } from "../../lib/router.ts";
import { formatCost } from "../info/info.ts";
import {
  COST_SOURCE_SHORT,
  capLineState,
  capLineTitle,
  capLineValue,
  capPercent,
  overCapButtons,
  partsText,
  quotaText,
  unmeteredUsageText,
  unpricedText,
} from "./spend.ts";
import { friendlyTime } from "./time.ts";

function PeriodStat({ title, p }: { title: string; p: PeriodCost }) {
  return (
    <div className="stat" title={partsText(p)}>
      <div className="k">{title}</div>
      <div className="v">{formatCost(p.totalUsd)}</div>
      <div className="spend-parts">{partsText(p)}</div>
    </div>
  );
}

/**
 * 按来源的拆分（一个周期）：有花费的写短名、金额，悬停看"自己 / 信息搜集 / Agent"，下面一行把服务端写好的说法写全；
 * 不计量的（订阅额度、登录方式不明）写轮数和 token。
 */
function BySource({ title, p }: { title: string; p: PeriodCost }) {
  const usage = p.unmeteredUsage ?? [];
  if (!p.bySource.length && !usage.length) return null;
  return (
    <>
      <div className="spend-sources-title muted small">{title}按来源</div>
      <ul className="spend-sources">
        {p.bySource.map((r) => (
          <li key={r.source} title={partsText(r)}>
            <span className="src">{COST_SOURCE_SHORT[r.source]}</span>
            <span className="amt">{formatCost(r.totalUsd)}</span>
            <span className="lab">{r.label}</span>
          </li>
        ))}
        {usage.map((r) => (
          <li key={r.source} title={r.label}>
            <span className="src">{COST_SOURCE_SHORT[r.source]}</span>
            <span className="amt">不计费</span>
            <span className="lab">{unmeteredUsageText(r)}</span>
          </li>
        ))}
      </ul>
    </>
  );
}

function Caps({ c }: { c: DotCosts }) {
  if (!c.caps.length) {
    return (
      <p className="cv-hint">
        没有设花费上限。<a className="link" href={links.settings("dots", c.dotId)}>给这个 Dot 设</a>，或者在
        <a className="link" href={links.settings("budget")}>预算</a>里设全局的。
      </p>
    );
  }
  return (
    <div className="spend-caps">
      {c.caps.map((l) => {
        const st = capLineState(l, c.warnPercent);
        const pct = capPercent(l);
        return (
          <div key={`${l.scope}-${l.periodKind}`} className="spend-cap">
            <div className="spend-cap-head">
              <span className="t">{capLineTitle(l)}</span>
              {st && <Tag tone={st.tone}>{st.text}</Tag>}
              <span className="val">{capLineValue(l)}</span>
            </div>
            {pct !== null && (
              <div className={`progress${l.reached ? " is-over" : l.warned ? " is-warn" : ""}`}>
                <span style={{ width: `${pct}%` }} />
              </div>
            )}
          </div>
        );
      })}
    </div>
  );
}

function OverCap({ c, dot }: { c: DotCosts; dot: Dot }) {
  const over = useCommand((kind: "daily" | "monthly") => commands.dotResumeOverCap(dot.id, kind), {
    invalidate: () => [qk.dot(dot.id), qk.dots(), qk.dotCosts(dot.id)],
  });
  const buttons = overCapButtons(c);
  if (!buttons.length) return null;
  return (
    <>
      <div className="spend-actions">
        {buttons.map((b) =>
          b.done ? (
            <span key={b.kind} className="muted small">
              {b.kind === "daily" ? "今天已放行" : "本月已放行"}
            </span>
          ) : (
            <Button
              key={b.kind}
              size="sm"
              variant={b.urgent ? "primary" : undefined}
              disabled={over.isPending}
              onClick={() => over.mutate(b.kind)}
              title={b.kind === "daily" ? "今天不再按每天的上限挡（Dot 的和平台总的）；暂停着的会恢复" : "这个月不再按每月的上限挡（Dot 的和平台总的）；暂停着的会恢复"}
            >
              {b.label}
            </Button>
          ),
        )}
      </div>
      <ErrorBox error={over.error} />
    </>
  );
}

function SpendBody({ c, dot }: { c: DotCosts; dot: Dot }) {
  const quota = quotaText(c.quota, (iso) => friendlyTime(iso));
  const unpricedToday = unpricedText(c.today.unpricedAgentTurns, "today");
  const unpricedMonth = unpricedText(c.month.unpricedAgentTurns, "month");
  return (
    <>
      <div className="stats">
        <PeriodStat title="今天" p={c.today} />
        <PeriodStat title="本月" p={c.month} />
      </div>
      {!c.metered && (
        <p className="cv-hint">
          这个 Dot 的大脑走订阅额度或登录方式不明：它自己的对话不计入花费，上限对它不生效；上面的金额包含它的信息搜集、有计量的 Agent 和自动审核，它自己用了多少 token 在下面按来源列出。
        </p>
      )}
      {quota && <p className="cv-hint spend-quota">{quota}（对方 {friendlyTime(c.quota!.at)} 报的）</p>}
      <BySource title="今天" p={c.today} />
      <BySource title="本月" p={c.month} />
      {(unpricedMonth ?? unpricedToday) && <p className="cv-hint spend-unpriced">{unpricedMonth ?? unpricedToday}</p>}
      {(c.month.unpricedReviews ?? 0) > 0 && <p className="cv-hint spend-unpriced">本月有 {c.month.unpricedReviews} 次自动审核单价未知，没有算进去，也不计入上限。</p>}
      <Caps c={c} />
      <OverCap c={c} dot={dot} />
      <Fold className="cv-more" summary={<span>怎么算的</span>}>
        <ul className="spend-notes">
          <li>{c.timeZoneNote}。</li>
          <li>{c.notes.unknownPrice}。</li>
          <li>{c.notes.unmetered}。</li>
          <li>每天、每月的上限按“它自己 + 信息搜集 + 它派出的有计量的 Agent + 自动审核”算；{c.autoResume ? "因上限暂停的，下一个周期自动恢复" : "因上限暂停的不自动恢复（预算里关了），要你放行或恢复"}。</li>
        </ul>
      </Fold>
    </>
  );
}

export function SpendCard({ dot }: { dot: Dot }) {
  const costs = useDotCosts(dot.id);
  return (
    <DrawerSection title="花费" more={<a className="link" href={links.settings("budget")}>预算</a>}>
      {costs.data ? <SpendBody c={costs.data} dot={dot} /> : costs.error ? <ErrorBox error={costs.error} /> : <Loading />}
    </DrawerSection>
  );
}
