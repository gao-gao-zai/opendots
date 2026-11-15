// SPDX-License-Identifier: GPL-3.0-or-later
// 核对 001_init.sql 里每个 CHECK (列 IN (...)) 和 contracts 的枚举一致（m1-spec 5.7 说明第 1 条）。
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  AgentStatus,
  CheckRunKind,
  CheckRunStatus,
  CommandConfigKind,
  CommandConfigStatus,
  DeliverySource,
  DeliveryStatus,
  DotSessionStatus,
  DotStatus,
  EffectStatus,
  MergeStatus,
  NotificationStatus,
  ProcessOwnerKind,
  ProcessStatus,
  RequestKind,
  RequestStatus,
  ResponseCapability,
  WorkOrderStatus,
  WorkspaceKind,
  WorkspaceStatus,
} from "@opendots/contracts";
import { describe, expect, it } from "vitest";
import { MIGRATIONS_DIR } from "./migrate.ts";

/** 命令回执的状态没有单独的枚举，取值来自 types.ts 的 Receipt。 */
const RECEIPT_STATUS = ["accepted", "rejected"] as const;

const EXPECTED: Record<string, readonly (string | number)[]> = {
  "command_receipts.status": RECEIPT_STATUS,
  "effects.status": EffectStatus.options,
  "command_configs.kind": CommandConfigKind.options,
  "command_configs.status": CommandConfigStatus.options,
  "workspaces.kind": WorkspaceKind.options,
  "workspaces.status": WorkspaceStatus.options,
  "dots.status": DotStatus.options,
  "dot_sessions.status": DotSessionStatus.options,
  "dot_messages.excluded": [0, 1],
  "deliveries.status": DeliveryStatus.options,
  "deliveries.source": DeliverySource.options,
  "work_orders.status": WorkOrderStatus.options,
  "agents.status": AgentStatus.options,
  "requests.kind": RequestKind.options,
  "requests.status": RequestStatus.options,
  "requests.response_capability": ResponseCapability.options,
  "notifications.status": NotificationStatus.options,
  "processes.owner_kind": ProcessOwnerKind.options,
  "processes.status": ProcessStatus.options,
  "check_runs.kind": CheckRunKind.options,
  "check_runs.status": CheckRunStatus.options,
  "merges.status": MergeStatus.options,
};

function stripComments(sql: string): string {
  return sql.replace(/--[^\n]*/g, "");
}

/** 找出每张表里的 CHECK (列 IN (...))。 */
function extractChecks(sql: string): Map<string, (string | number)[]> {
  const out = new Map<string, (string | number)[]>();
  const body = stripComments(sql);
  const tableRe = /CREATE TABLE\s+(\w+)\s*\(([\s\S]*?)\)\s*STRICT\s*;/g;
  for (const t of body.matchAll(tableRe)) {
    const table = t[1]!;
    const checkRe = /CHECK\s*\(\s*(\w+)\s+IN\s*\(([^)]*)\)\s*\)/g;
    for (const c of t[2]!.matchAll(checkRe)) {
      const key = `${table}.${c[1]}`;
      if (out.has(key)) throw new Error(`重复的 CHECK：${key}`);
      const values = c[2]!.split(",").map((s) => {
        const v = s.trim();
        if (/^'.*'$/.test(v)) return v.slice(1, -1);
        if (/^-?\d+$/.test(v)) return Number(v);
        throw new Error(`看不懂的取值 ${v}（字符串必须用单引号）`);
      });
      out.set(key, values);
    }
  }
  return out;
}

describe("001_init.sql 的 CHECK 和 contracts 一致", () => {
  const sql = readFileSync(join(MIGRATIONS_DIR, "001_init.sql"), "utf8");
  const checks = extractChecks(sql);

  it("每个 CHECK 都有对应的枚举，取值和顺序都相同", () => {
    for (const [key, values] of checks) {
      expect(EXPECTED[key], `没有登记的 CHECK：${key}`).toBeDefined();
      expect(values, key).toEqual([...EXPECTED[key]!]);
    }
  });

  it("登记的枚举都在 SQL 里出现", () => {
    for (const key of Object.keys(EXPECTED)) expect(checks.has(key), key).toBe(true);
  });

  it("SQL 里没有双引号字符串（DQS=0）", () => {
    expect(stripComments(sql)).not.toMatch(/"/);
  });
});
