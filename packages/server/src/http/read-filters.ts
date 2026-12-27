// SPDX-License-Identifier: GPL-3.0-or-later
// 读接口的查询参数（m2-spec 8.1）：reads.ts 按它校验、筛选，openapi.ts 按它写文档，两边不会对不上。
// 只覆盖里程碑 2 改过或新加的列表；M1 的其他列表照旧（reads.ts 的 whereFrom）。
import {
  AgentStatus,
  DotMailKind,
  DotRole,
  DotStatus,
  InfoMode,
  InfoTaskStatus,
  MemoryStatus,
  MemoryType,
  WorkOrderOrigin,
  WorkOrderStatus,
} from "@opendots/contracts";

export interface QueryParam {
  name: string;
  /** 允许的取值；不给时是编号之类的任意字符串。都可以用逗号写几个，表示"属于其中之一"。 */
  values?: readonly string[];
  /** 只能写一个值（不能用逗号列几个）。 */
  single?: boolean;
  description?: string;
}

export const DOTS_QUERY: readonly QueryParam[] = [
  { name: "status", values: DotStatus.options },
  { name: "role", values: DotRole.options },
];

export const WORK_ORDERS_QUERY: readonly QueryParam[] = [
  { name: "view", values: ["index", "board", "summary", "goal"], single: true, description: "index 仅返回编号、标题和创建时间；board 仅主控可用，分页返回看板摘要与计数；summary 为本人有界标量摘要；goal 为指定目标现行成员；省略时返回完整任务单" },
  { name: "dotId", description: "办理的专业 Dot" },
  { name: "status", values: WorkOrderStatus.options },
  { name: "issuerDotId", description: "下单的总 Dot" },
  { name: "origin", values: WorkOrderOrigin.options, description: "user：你交代的；dot：总 Dot 下发的" },
];

export const AGENTS_QUERY: readonly QueryParam[] = [
  { name: "dotId" },
  { name: "workOrderId" },
  { name: "workspaceId" },
  { name: "status", values: AgentStatus.options },
  { name: "owner", values: ["none"], single: true, description: "none：没有 Dot 的（你直接建的，还没交给 Dot）" },
  { name: "untracked", values: ["1"], single: true, description: "1：交接过来（takenOverAt 有值）、没挂任务单、没归档的；Dot 自己没挂单派的不算" },
];

export const DOT_MAILS_QUERY: readonly QueryParam[] = [
  { name: "dotId", description: "匹配发件方或收件方" },
  { name: "workOrderId" },
  { name: "kind", values: DotMailKind.options },
];

export const INFO_TASKS_QUERY: readonly QueryParam[] = [
  { name: "dotId", description: "发起的 Dot" },
  { name: "status", values: InfoTaskStatus.options },
  { name: "workOrderId" },
  { name: "mode", values: InfoMode.options },
];

// ---- 里程碑 3（m3-spec 9.1） ----

/** 记忆列表的排序：更新时间（新的在前）、使用次数（多的在前）、标题。 */
export const MEMORY_SORTS = ["updated", "used", "title"] as const;
export type MemorySort = (typeof MEMORY_SORTS)[number];

/** GET /dots/:id/memories。q 单独取（可以带逗号），不在这里。 */
export const MEMORIES_QUERY: readonly QueryParam[] = [
  { name: "type", values: MemoryType.options },
  { name: "status", values: MemoryStatus.options, description: "默认 live；live,deleted 连删掉的一起列" },
  { name: "sort", values: MEMORY_SORTS, single: true, description: "updated（默认，新的在前）、used（使用次数多的在前）、title" },
];

/** GET /memory-writes。before、limit 是分页，不在这里。 */
export const MEMORY_WRITES_QUERY: readonly QueryParam[] = [
  { name: "scope", single: true, description: "仓库：Dot 编号，或者 profile" },
  { name: "memoryId", single: true, description: "一条记忆的历史" },
];

/** 记忆搜索词的上限（字，和 memory_search 的 query 一样，m3-spec 5.2）。 */
export const MEMORY_QUERY_MAX = 200;

/** 编号类参数的长度上限和一次最多列几个，免得一个请求拼出很大的查询。 */
export const QUERY_VALUE_MAX = 200;
export const QUERY_VALUES_MAX = 100;
