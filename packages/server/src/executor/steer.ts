// SPDX-License-Identifier: GPL-3.0-or-later
// 插话合并（m1-spec 4.4，D-120）：队头是 agent.steer 时，连着的、已经到时间的 agent.steer 合成一次 turn/steer。
import type { EffectOf, EffectRecord } from "@opendots/contracts";

export type SteerRecord = EffectRecord & { body: EffectOf<"agent.steer"> };

/** 从队头开始取一批：队头本身，加上紧跟其后、pending、到时间、没被停止的 agent.steer。rows 是同一队列按顺序排好的。 */
export function takeSteerBatch(rows: readonly EffectRecord[], nowMs: number): EffectRecord[] {
  const head = rows[0];
  if (!head) return [];
  const out: EffectRecord[] = [head];
  if (head.body.type !== "agent.steer") return out;
  for (let i = 1; i < rows.length; i++) {
    const r = rows[i]!;
    if (r.status !== "pending" || r.body.type !== "agent.steer" || r.stopRequested) break;
    if (Date.parse(r.availableAt) > nowMs) break;
    out.push(r);
  }
  return out;
}

/** 合成一条记录交给处理函数：文本用空行连起来，outboxIds 依次拼接，agentId、turnId 和其余字段取第一条。 */
export function mergeSteers(records: readonly EffectRecord[]): SteerRecord {
  const first = records[0];
  if (!first || first.body.type !== "agent.steer") throw new Error("mergeSteers: 第一条不是 agent.steer");
  const bodies = records.map((r) => {
    if (r.body.type !== "agent.steer") throw new Error(`mergeSteers: ${r.effectId} 不是 agent.steer`);
    return r.body;
  });
  if (bodies.length === 1) return first as SteerRecord;
  return {
    ...first,
    body: {
      type: "agent.steer",
      payload: {
        agentId: first.body.payload.agentId,
        turnId: first.body.payload.turnId,
        text: bodies.map((b) => b.payload.text).join("\n\n"),
        outboxIds: bodies.flatMap((b) => b.payload.outboxIds),
      },
    },
  };
}
