// SPDX-License-Identifier: GPL-3.0-or-later
// Agent 时间线按轮次分组。
import type { AgentTurn, Item } from "@opendots/contracts";

export interface TurnGroup {
  turn: AgentTurn | null;
  /** 第几轮，从 1 开始；没有轮次的那一组是 0。 */
  index: number;
  items: Item[];
}

/** 按轮次分组，组内按序号排；没有轮次（或轮次还没读到）的条目放在最前面。 */
export function groupByTurn(turns: readonly AgentTurn[], items: readonly Item[]): TurnGroup[] {
  const sortedTurns = [...turns].sort((a, b) => a.ordinal - b.ordinal);
  const known = new Set(sortedTurns.map((t) => t.id));
  const byTurn = new Map<string, Item[]>();
  const loose: Item[] = [];
  for (const it of [...items].sort((a, b) => a.ordinal - b.ordinal)) {
    if (it.turnId && known.has(it.turnId)) {
      const list = byTurn.get(it.turnId) ?? [];
      list.push(it);
      byTurn.set(it.turnId, list);
    } else loose.push(it);
  }
  const groups: TurnGroup[] = loose.length ? [{ turn: null, index: 0, items: loose }] : [];
  sortedTurns.forEach((t, i) => groups.push({ turn: t, index: i + 1, items: byTurn.get(t.id) ?? [] }));
  return groups;
}
