// SPDX-License-Identifier: GPL-3.0-or-later
// 长期运行时的热路径查询（D-03）：读模型不裁剪（D-129），已结束的任务单、已归档的 Agent、以前的 Dot 轮次会一直累积。
// 这里用 EXPLAIN QUERY PLAN 核对这些查询走索引、不整表扫描：成本只和"在办的"或"今天的"有关，不随历史线性增长。
// SQL 用 where.ts 拼，和 SqliteStore 实际执行的一模一样；表结构是跑完全部迁移的。
import { AGENT_HOLDS_SLOT, AGENT_NOT_ARCHIVED, INFO_TASK_ACTIVE, WORK_ORDER_OPEN, WORK_ORDER_TERMINAL } from "@opendots/contracts";
import type { Collection, FindOptions } from "@opendots/core";
import { afterAll, describe, expect, it } from "vitest";
import { openDatabase } from "../db/database.ts";
import { TABLES } from "./tables.ts";
import { countSql, findSql, sumSql, type SqlPart } from "./where.ts";

const db = openDatabase(":memory:");
afterAll(() => db.close());

function planOf(q: SqlPart): string {
  return db
    .all<{ detail: string }>(`EXPLAIN QUERY PLAN ${q.sql}`, ...q.params)
    .map((r) => r.detail)
    .join(" | ");
}

const find = (c: Collection, where: Record<string, unknown>, opts?: FindOptions<Record<string, unknown>>) =>
  planOf(findSql(TABLES[c], where, opts as FindOptions<unknown> | undefined));
const count = (c: Collection, where: Record<string, unknown>) => planOf(countSql(TABLES[c], where));
const sum = (c: Collection, field: string, where: Record<string, unknown>) => planOf(sumSql(TABLES[c], field, where));

/** 正则里的特殊字符按字面量对待。 */
const lit = (x: string) => x.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/**
 * 用了这个索引查找（SEARCH，不是 SCAN），而且没有整表扫描。index、constraint 按字面量比较；
 * 两个索引都合适时，index 可以给几个候选（任选其一，各带自己的条件）。
 */
function expectIndexed(plan: string, index: string | [string, string][], constraint?: string): void {
  const alts = typeof index === "string" ? [[index, constraint!] as [string, string]] : index;
  const re = alts.map(([i, c]) => `INDEX ${lit(i)} \\(${lit(c)}\\)`).join("|");
  expect(plan).toMatch(new RegExp(`SEARCH t USING (COVERING )?(${re})`));
  expect(plan).not.toMatch(/SCAN t\b/);
}

const TODAY = { gte: "2026-11-15T16:00:00.000Z", lt: "2026-11-16T16:00:00.000Z" };

it("最新 50 张单及单个 Dot 的最新 50 张单沿索引读取，不额外排序", () => {
  const opts = { orderBy: "updatedAt", desc: true, limit: 50 };
  const recent = find("workOrders", {}, opts);
  const scoped = find("workOrders", { dotId: "dot_s" }, opts);
  expect(recent).toContain("USING INDEX work_orders_by_updated");
  expectIndexed(scoped, "work_orders_by_dot_updated", "dot_id=?");
  for (const plan of [recent, scoped]) expect(plan).not.toContain("TEMP B-TREE");
});

describe("状态板（每批投递都算一次，m2-spec 3.3）只读在办的", () => {
  it("总 Dot 下发的、没结束的任务单：work_orders_by_issuer", () => {
    expectIndexed(find("workOrders", { issuerDotId: "dot_c", status: WORK_ORDER_OPEN }), "work_orders_by_issuer", "issuer_dot_id=? AND status=?");
  });
  it("专业 Dot 办理的、没结束的任务单：work_orders_by_dot", () => {
    expectIndexed(find("workOrders", { dotId: "dot_s", status: WORK_ORDER_OPEN }), "work_orders_by_dot", "dot_id=? AND status=?");
  });
  it("这个 Dot 没结束的信息搜集：info_tasks_by_dot", () => {
    expectIndexed(find("infoTasks", { dotId: "dot_s", status: INFO_TASK_ACTIVE }), "info_tasks_by_dot", "dot_id=? AND status=?");
  });
  it("专业 Dot 没归档的 Agent：agents_by_dot", () => {
    expectIndexed(find("agents", { dotId: "dot_s", status: AGENT_NOT_ARCHIVED }), "agents_by_dot", "dot_id=? AND status=?");
  });
});

describe("日花费（每次请求前、每次信息搜集用量更新都算，m2-spec 3.7）只对今天的求和", () => {
  it("今天开始的 Dot 轮次：dot_turns_by_dot 的范围查找", () => {
    expectIndexed(sum("dotTurns", "costUsd", { dotId: "dot_s", startedAt: TODAY }), "dot_turns_by_dot", "dot_id=? AND started_at>? AND started_at<?");
  });
  it("今天开始的信息搜集：info_tasks_by_dot_started 的范围查找，花费在索引里（覆盖索引，不回表读结果全文，第三轮审查 storage-1）", () => {
    const plan = sum("infoTasks", "usage.costUsd", { dotId: "dot_s", startedAt: TODAY });
    expectIndexed(plan, "info_tasks_by_dot_started", "dot_id=? AND started_at>? AND started_at<?");
    expect(plan).toMatch(/^SEARCH t USING COVERING INDEX info_tasks_by_dot_started /);
  });
  it("日花费检查找还有排队信息搜集的 Dot（腾出名额、改设置、启动时）：按状态查排队的（info_tasks_by_status），不扫全表", () => {
    expectIndexed(find("infoTasks", { status: "queued" }), "info_tasks_by_status", "status=?");
  });
});

describe("任务单变化时找引用它的单（manager 的 citingDots，每个 work_order.updated 都查）", () => {
  it("按原单编号查：work_orders_by_based_on", () => {
    expectIndexed(find("workOrders", { basedOnWorkOrderId: ["wo_1", "wo_2"] }), "work_orders_by_based_on", "based_on_work_order_id=?");
  });
});

describe("下单（work_order.create，决策事务里）", () => {
  it("每小时上限：按建单时间倒序取前 N 张，work_orders_by_issuer_created 整个给出次序，不排序全部历史", () => {
    const plan = find("workOrders", { issuerDotId: "dot_c" }, { orderBy: "createdAt", desc: true, limit: 20 });
    expectIndexed(plan, "work_orders_by_issuer_created", "issuer_dot_id=?");
    expect(plan).not.toContain("TEMP B-TREE");
  });

  it("去重：同一个总 Dot、同一个 dedupeKey 的单按 createdAt 排，仍走去重索引（不改走按建单时间的那个）", () => {
    const plan = find("workOrders", { issuerDotId: "dot_c", dedupeKey: "k" }, { orderBy: "createdAt" });
    expectIndexed(plan, "work_orders_by_dedupe", "issuer_dot_id=? AND dedupe_key=?");
    expect(plan).not.toContain("TEMP B-TREE");
  });
});

describe("总 Dot 的只读工具（m2-spec 3.2）", () => {
  it("work_order_list 默认只读没结束的，已结束的只数个数（覆盖索引，不读行）", () => {
    expectIndexed(find("workOrders", { status: WORK_ORDER_OPEN }, { orderBy: "createdAt" }), "work_orders_by_status", "status=?");
    expectIndexed(count("workOrders", { status: WORK_ORDER_TERMINAL }), "work_orders_by_status", "status=?");
    expect(count("workOrders", { status: WORK_ORDER_TERMINAL })).toContain("COVERING INDEX");
    // 按办理方、下单方筛时走各自的复合索引。work_order_list 的查询不带 orderBy（取出后排）：
    // 带了的话 issuedByMe 会被规划器改走 (issuer_dot_id, created_at)，把这个总 Dot 全部的单读一遍。
    expectIndexed(find("workOrders", { dotId: "dot_s", status: WORK_ORDER_OPEN }), "work_orders_by_dot", "dot_id=? AND status=?");
    expectIndexed(find("workOrders", { issuerDotId: "dot_c", status: WORK_ORDER_OPEN }), "work_orders_by_issuer", "issuer_dot_id=? AND status=?");
    expectIndexed(find("workOrders", { issuerDotId: "dot_c", status: "working" }), "work_orders_by_issuer", "issuer_dot_id=? AND status=?");
    expectIndexed(find("workOrders", { origin: "dot", issuerDotId: "dot_c", status: WORK_ORDER_OPEN }), "work_orders_by_issuer", "issuer_dot_id=? AND status=?");
    expectIndexed(find("workOrders", { dotId: "dot_s", issuerDotId: "dot_c", status: WORK_ORDER_OPEN }), [
      ["work_orders_by_dot", "dot_id=? AND status=?"],
      ["work_orders_by_issuer", "issuer_dot_id=? AND status=?"],
    ]);
    expectIndexed(count("workOrders", { issuerDotId: "dot_c", status: WORK_ORDER_TERMINAL }), "work_orders_by_issuer", "issuer_dot_id=? AND status=?");
    // dot_status、专业 Dot 的 work_order_read 列在办的单：按办理方和状态查，按 createdAt 排的也走 work_orders_by_dot。
    expectIndexed(find("workOrders", { dotId: "dot_s", status: WORK_ORDER_OPEN }, { orderBy: "createdAt" }), "work_orders_by_dot", "dot_id=? AND status=?");
  });

  it("dot_status 的最近一轮：dot_turns_by_dot 倒着取一条，不扫全部 Dot 的轮次", () => {
    const plan = find("dotTurns", { dotId: "dot_s" }, { orderBy: "startedAt", desc: true, limit: 1 });
    expectIndexed(plan, "dot_turns_by_dot", "dot_id=?");
    expect(plan).not.toContain("TEMP B-TREE");
  });

  it("capabilities、agent_list：Agent 按状态查，不读已归档的", () => {
    expectIndexed(find("agents", { status: AGENT_HOLDS_SLOT }), "agents_by_status", "status=?");
    expectIndexed(count("agents", { status: ["starting", "running", "finishing"] }), "agents_by_status", "status=?");
    expectIndexed(count("agents", { status: "queued" }), "agents_by_status", "status=?");
    expectIndexed(find("agents", { status: AGENT_NOT_ARCHIVED }, { orderBy: "createdAt" }), "agents_by_status", "status=?");
    expectIndexed(count("agents", { dotId: "dot_s", status: ["starting", "running", "finishing"] }), "agents_by_dot", "dot_id=? AND status=?");
    // agent_list 带 workOrderId：不管 status 给不给、给的是不是 archived，都走按任务单的索引，不读全部已归档的。
    expectIndexed(find("agents", { workOrderId: "wo_1", status: AGENT_NOT_ARCHIVED }, { orderBy: "createdAt" }), "agents_by_work_order", "work_order_id=? AND status=?");
    expectIndexed(find("agents", { workOrderId: "wo_1", status: "archived" }, { orderBy: "createdAt" }), "agents_by_work_order", "work_order_id=? AND status=?");
    expectIndexed(find("agents", { dotId: "dot_s", workOrderId: "wo_1", status: "archived" }, { orderBy: "createdAt" }), [
      ["agents_by_dot", "dot_id=? AND status=?"],
      ["agents_by_work_order", "work_order_id=? AND status=?"],
    ]);
  });

  it("capabilities：信息搜集只数个数", () => {
    expectIndexed(count("infoTasks", { status: "running" }), "info_tasks_by_status", "status=?");
    expectIndexed(count("infoTasks", { status: ["queued", "awaiting_approval"] }), "info_tasks_by_status", "status=?");
    expectIndexed(count("infoTasks", { dotId: "dot_s", status: INFO_TASK_ACTIVE }), "info_tasks_by_dot", "dot_id=? AND status=?");
  });
});
