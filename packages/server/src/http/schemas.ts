// SPDX-License-Identifier: GPL-3.0-or-later
// 里程碑 2 读接口和探测接口返回形状的 zod 版本（m2-spec 8.1）。contracts/routes.ts 里这些只是 TS 类型，
// 这里照着写一份：OpenAPI 用它生成结构，探测接口用它核对 D 块给回来的结果，确保返回的一定是这个形状的 JSON。
// 每个都有编译期的双向可赋值检查，和 contracts 对不上时类型检查就过不了。
import {
  Agent,
  AgentStatus,
  Dot,
  DotMail,
  DotRole,
  DotCompaction,
  DotStatus,
  InfoTask,
  McpAllowedTool,
  Memory,
  MemoryUsage,
  MemoryWrite,
  WorkOrder,
  WorkOrderOrigin,
  WorkOrderStatus,
  type DotCompactionListItem,
  type DotHierarchy,
  type DotListItem,
  type HierarchyAgent,
  type HierarchyDot,
  type InfoLogEntry,
  type InfoPage,
  type InfoPageSummary,
  type InfoSearchTestRequest,
  type InfoSearchTestResponse,
  type McpToolsResponse,
  type MemoryDetail,
  type MemoryIndexResponse,
  type MemoryListItem,
  type MemoryWriteDetail,
  type SearchHit,
  type WorkOrderDetail,
} from "@opendots/contracts";
import { z } from "zod";

/** 两个类型互相可以赋值（交叉类型和展开写法算相同）。 */
type Same<A, B> = [A] extends [B] ? ([B] extends [A] ? true : false) : false;
type Assert<T extends true> = T;

export const DotListItemSchema = Dot.extend({
  toolsetVersion: z.number().int().nullable(),
  /** 当前会话的压缩触发点（token 数），网页算百分比用（m3-spec 9）；没有会话或不知道窗口时为 null。 */
  compactionTrigger: z.number().int().nullable(),
  /**
   * 当前模型的上下文窗口（token），0 表示不知道窗口（触发点就是 usage.warnAbsoluteTokens，m3-spec 7.1）。
   * 外部大脑是对方上报的窗口（Dot 上覆盖的优先），还没上报为 null（m5-spec 2.11）。
   */
  contextWindow: z.number().int().nonnegative().nullable(),
});

// ---- 里程碑 3 读接口的返回（m3-spec 9.1） ----
export const MemoryListItemSchema = Memory.omit({ body: true }).extend({ useCount: z.number().int(), lastUsedAt: z.string().nullable() });
export const MemoryDetailSchema = z.object({ memory: Memory, usage: MemoryUsage.nullable() });
export const MemoryIndexResponseSchema = z.object({
  text: z.string(),
  total: z.number().int(),
  shown: z.number().int(),
  truncated: z.boolean(),
  bytes: z.number().int(),
});
export const MemoryWriteDetailSchema = z.object({ write: MemoryWrite, previous: MemoryWrite.nullable() });
export const DotCompactionListItemSchema = DotCompaction.omit({ summary: true });

export const HierarchyAgentSchema = z.object({
  id: z.string(),
  title: z.string(),
  status: AgentStatus,
  workOrderId: z.string().nullable(),
  untracked: z.boolean().describe("交接过来（takenOverAt 有值）、没挂任务单、没归档（m2-spec 2.3，core 的 isUntrackedAgent）"),
});

export const HierarchyDotSchema = z.object({
  id: z.string(),
  name: z.string(),
  role: DotRole,
  status: DotStatus,
  toolsetVersion: z.number().int().nullable(),
  workOrders: z
    .array(
      z.object({
        id: z.string(),
        title: z.string(),
        status: WorkOrderStatus,
        origin: WorkOrderOrigin,
        dotId: z.string(),
        issuerDotId: z.string().nullable(),
      }),
    )
    .describe("在办的任务单：专业 Dot 是它办理的，总 Dot 是它下发的"),
  agents: z.array(HierarchyAgentSchema).describe("没归档的 Agent"),
});

export const DotHierarchySchema = z.object({
  chief: HierarchyDotSchema.nullable(),
  specialists: z.array(HierarchyDotSchema),
  unownedAgents: z.array(HierarchyAgentSchema).describe("没有 Dot 的 Agent（你直接建的，还没交给 Dot）"),
});

export const WorkOrderDetailSchema = WorkOrder.extend({
  agents: z.array(Agent),
  infoTasks: z.array(InfoTask),
  dotMails: z.array(DotMail),
  cost: z.object({ totalUsd: z.number(), agentsUsd: z.number(), infoUsd: z.number(), reviewUsd: z.number().optional() }).optional(),
  goalCost: z.object({
    totalUsd: z.number(), reservedUsd: z.number(), unresolved: z.number(), unmetered: z.number(),
    pending: z.array(z.object({ turnId: z.string(), expectedSeq: z.number().nullable(), knownUsd: z.number(), startedAt: z.string() })),
  }).optional(),
  managedMerges: z.array(z.object({ id: z.string(), status: z.string(), message: z.string().nullable(), targetBranch: z.string() })).optional(),
});

export const InfoLogEntrySchema = z.object({
  seq: z.number().int().positive(),
  at: z.string(),
  tool: z.string(),
  params: z.unknown(),
  resultChars: z.number().int().nonnegative(),
  durationMs: z.number().nonnegative(),
  outbound: z.boolean().describe("发出去的内容（搜索词、抓取的网址、MCP 工具的参数）"),
  error: z.string().nullable(),
});

export const InfoPageSchema = z.object({ n: z.number().int().positive(), url: z.string(), title: z.string(), markdown: z.string() });

/** GET /info-tasks/:id/pages 的一项：实际存下的网页（不含正文）。 */
export const InfoPageSummarySchema = z.object({
  n: z.number().int().positive(),
  url: z.string().describe("pages/<n>.json 里的 finalUrl（没有时 url）；没有元数据文件时为空串"),
  title: z.string(),
});

/** 试搜的关键词上限（字）。 */
export const SEARCH_TEST_QUERY_MAX = 1000;
const ID_MAX = 200;

/** POST /info/search-test 的请求体。commandId 可以带（网页的写接口客户端会自动加），不用。 */
export const InfoSearchTestRequestSchema = z
  .object({
    sourceId: z.string().trim().min(1).max(ID_MAX),
    query: z.string().trim().min(1).max(SEARCH_TEST_QUERY_MAX),
    commandId: z.string().optional(),
  })
  .strict();

export const SearchHitSchema = z.object({
  title: z.string(),
  url: z.string(),
  snippet: z.string(),
  publishedAt: z.string().optional(),
});

export const InfoSearchTestResponseSchema = z.object({ hits: z.array(SearchHitSchema) });

/**
 * 列出的工具除了 McpAllowedTool 的字段，还可以带对方自己标的 title 和 annotations（contracts 的 McpToolsResponse）：
 * 网页拿 readOnlyHint 给你参考。只放行这几个字段，别的照旧丢掉；存进设置时 McpAllowedTool 会再丢掉它们。
 */
export const McpToolsResponseSchema = z.object({
  tools: z.array(
    McpAllowedTool.extend({
      title: z.string().optional(),
      annotations: z
        .object({
          readOnlyHint: z.boolean().optional(),
          destructiveHint: z.boolean().optional(),
          idempotentHint: z.boolean().optional(),
          openWorldHint: z.boolean().optional(),
        })
        .optional(),
    }),
  ),
});

/** 和 contracts/routes.ts 的类型逐个核对：哪个对不上，这里就报类型错误。 */
export type SchemasMatchContracts = [
  Assert<Same<z.infer<typeof DotListItemSchema>, DotListItem>>,
  Assert<Same<z.infer<typeof MemoryListItemSchema>, MemoryListItem>>,
  Assert<Same<z.infer<typeof MemoryDetailSchema>, MemoryDetail>>,
  Assert<Same<z.infer<typeof MemoryIndexResponseSchema>, MemoryIndexResponse>>,
  Assert<Same<z.infer<typeof MemoryWriteDetailSchema>, MemoryWriteDetail>>,
  Assert<Same<z.infer<typeof DotCompactionListItemSchema>, DotCompactionListItem>>,
  Assert<Same<z.infer<typeof HierarchyAgentSchema>, HierarchyAgent>>,
  Assert<Same<z.infer<typeof HierarchyDotSchema>, HierarchyDot>>,
  Assert<Same<z.infer<typeof DotHierarchySchema>, DotHierarchy>>,
  Assert<Same<z.infer<typeof WorkOrderDetailSchema>, WorkOrderDetail>>,
  Assert<Same<z.infer<typeof InfoLogEntrySchema>, InfoLogEntry>>,
  Assert<Same<z.infer<typeof InfoPageSchema>, InfoPage>>,
  Assert<Same<z.infer<typeof InfoPageSummarySchema>, InfoPageSummary>>,
  Assert<Same<Omit<z.infer<typeof InfoSearchTestRequestSchema>, "commandId">, InfoSearchTestRequest>>,
  Assert<Same<z.infer<typeof SearchHitSchema>, SearchHit>>,
  Assert<Same<z.infer<typeof InfoSearchTestResponseSchema>, InfoSearchTestResponse>>,
  Assert<Same<z.infer<typeof McpToolsResponseSchema>, McpToolsResponse>>,
  // 可选字段两边多一个少一个 Same 看不出来（可选的键互相可赋值）：去掉可选再比一遍，contracts 少了 title、annotations 就报错。
  Assert<Same<Required<z.infer<typeof McpToolsResponseSchema>["tools"][number]>, Required<McpToolsResponse["tools"][number]>>>,
  Assert<Same<Required<NonNullable<z.infer<typeof McpToolsResponseSchema>["tools"][number]["annotations"]>>, Required<NonNullable<McpToolsResponse["tools"][number]["annotations"]>>>>,
];
