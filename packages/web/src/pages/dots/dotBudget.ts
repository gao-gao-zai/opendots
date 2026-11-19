// SPDX-License-Identifier: GPL-3.0-or-later
// 每个 Dot 的花费上限（m5-spec 6.4、11.2）：每天、每月各一项，三选一——跟设置（inherit）、不设（none）、自己定金额（usd）。
// 跟设置时：每天用 settings.runaway.dailyCostUsd，每月用 settings.budget.dotMonthlyUsd。只有你能改（dot.update 的 budget）。
import type { BudgetCap, Dot, DotBudget, Settings } from "@opendots/contracts";
import { formatCost } from "../info/info.ts";

export type CapPeriod = "daily" | "monthly";

/** 表单里的一项上限：自己定时金额可以先空着（提交前要填）。切换种类时金额留着。 */
export interface CapForm {
  kind: BudgetCap["kind"];
  usd: number | null;
}

export const INHERIT_CAP: CapForm = { kind: "inherit", usd: null };

const INHERIT: BudgetCap = { kind: "inherit" };

/** Dot 的上限；老数据（M5 之前的快照）没有 budget，两项都跟设置。 */
export function dotBudgetOf(dot: Pick<Dot, "budget">): DotBudget {
  const b = dot.budget as Partial<DotBudget> | undefined;
  return { daily: b?.daily ?? INHERIT, monthly: b?.monthly ?? INHERIT };
}

export function capFormOf(c: BudgetCap): CapForm {
  return c.kind === "usd" ? { kind: "usd", usd: c.usd } : { kind: c.kind, usd: null };
}

/** 表单的一项写成 BudgetCap；自己定却没填好金额时为 null（capIssue 会说）。 */
export function capOf(f: CapForm): BudgetCap | null {
  if (f.kind !== "usd") return { kind: f.kind };
  return f.usd !== null && Number.isFinite(f.usd) && f.usd >= 0.01 ? { kind: "usd", usd: f.usd } : null;
}

export function sameCap(a: BudgetCap, b: BudgetCap): boolean {
  return a.kind === b.kind && (a.kind !== "usd" || (b.kind === "usd" && a.usd === b.usd));
}

const PERIOD: Record<CapPeriod, string> = { daily: "每天", monthly: "每月" };

/** 自己定的金额没填、不是数、小于 $0.01（服务端 validateBudgetPatch 也这样核对）。 */
export function capIssue(f: CapForm, period: CapPeriod): string | null {
  if (f.kind !== "usd") return null;
  if (f.usd === null) return `${PERIOD[period]}的上限：填一个金额，或者选“跟设置”“不设”`;
  if (!Number.isFinite(f.usd)) return `${PERIOD[period]}的上限：金额要是数字`;
  if (f.usd < 0.01) return `${PERIOD[period]}的上限：至少 $0.01`;
  return null;
}

/** 设置里的默认值：每天是 runaway.dailyCostUsd，每月是 budget.dotMonthlyUsd。没读到设置时为 undefined。 */
export function defaultCapUsd(settings: Pick<Settings, "runaway" | "budget"> | undefined, period: CapPeriod): number | null | undefined {
  if (!settings) return undefined;
  return period === "daily" ? (settings.runaway.dailyCostUsd ?? null) : (settings.budget?.dotMonthlyUsd ?? null);
}

/** "跟设置（$5.00）"、"跟设置（不设）"、设置还没读到时"跟设置"。 */
export function inheritLabel(settings: Pick<Settings, "runaway" | "budget"> | undefined, period: CapPeriod): string {
  const v = defaultCapUsd(settings, period);
  if (v === undefined) return "跟设置";
  return `跟设置（${v === null ? "不设" : formatCost(v)}）`;
}

/** 实际生效的上限（null 是不设）。 */
export function effectiveCapUsd(cap: BudgetCap, settings: Pick<Settings, "runaway" | "budget"> | undefined, period: CapPeriod): number | null | undefined {
  if (cap.kind === "none") return null;
  if (cap.kind === "usd") return cap.usd;
  return defaultCapUsd(settings, period);
}

/** 列表里一个 Dot 的上限："每天 $5.00（跟设置）· 每月 $50.00"。 */
export function dotCapSummary(dot: Pick<Dot, "budget">, settings: Pick<Settings, "runaway" | "budget"> | undefined): string {
  const b = dotBudgetOf(dot);
  return (["daily", "monthly"] as const)
    .map((p) => {
      const cap = b[p];
      const v = effectiveCapUsd(cap, settings, p);
      const money = v === undefined ? "跟设置" : v === null ? "不设" : formatCost(v);
      return `${PERIOD[p]} ${money}${cap.kind === "inherit" && v !== undefined ? "（跟设置）" : ""}`;
    })
    .join(" · ");
}
