// SPDX-License-Identifier: GPL-3.0-or-later
// OpenAPI 3.1 文档（7.1）：路由表来自 contracts/routes.ts，结构由 contracts 的 zod 定义生成（z.toJSONSchema）。
import { SummaryResponse } from "./work-order-summary.ts";
import {
  Agent,
  AgentHostEnvironmentView,
  AgentRuntime,
  AgentTurn,
  ApiError,
  COMMAND_ROUTES,
  CheckRun,
  CommandBody,
  CommandConfig,
  CommandResponse,
  CostSource,
  Delivery,
  Dot,
  DotCompaction,
  DotMail,
  DotMessage,
  DotSession,
  DotToolCheck,
  ExternalBrain,
  InfoTask,
  Machine,
  Item,
  McpAllowedTool,
  Memory,
  MemoryRepo,
  MemoryUsage,
  MemoryWrite,
  Merge,
  Notification,
  PROBE_ROUTES,
  Project,
  READ_ROUTES,
  Report,
  Request,
  Settings,
  UserProfile,
  WorkOrder,
  Workspace,
  SkillPackage,
  ModelProfile,
  Workflow,
  WorkflowArtifact,
  type CommandRoute,
  type CommandType,
} from "@opendots/contracts";
import { z } from "zod";
import {
  AGENTS_QUERY,
  DOT_MAILS_QUERY,
  DOTS_QUERY,
  INFO_TASKS_QUERY,
  MEMORIES_QUERY,
  MEMORY_WRITES_QUERY,
  WORK_ORDERS_QUERY,
  type QueryParam,
} from "./read-filters.ts";
import { RUNTIME_ACTION_ROUTES, RUNTIME_COMMAND_ROUTES } from "./runtimes.ts";
import { BoardResponse, boardPeriods, boardTabs } from "./work-order-board.ts";
import { VAULT_ROUTE_DOCS } from "./vault.ts";
import {
  DotHierarchySchema,
  DotCompactionListItemSchema,
  DotListItemSchema,
  MemoryDetailSchema,
  MemoryIndexResponseSchema,
  MemoryListItemSchema,
  MemoryWriteDetailSchema,
  InfoLogEntrySchema,
  InfoPageSchema,
  InfoPageSummarySchema,
  InfoSearchTestRequestSchema,
  InfoSearchTestResponseSchema,
  McpToolsResponseSchema,
  SearchHitSchema,
  WorkOrderDetailSchema,
} from "./schemas.ts";

type JsonSchema = Record<string, unknown>;

/** zod → JSON Schema；生成不了的（极少数）退回空 schema。 */
export function jsonSchemaOf(schema: z.ZodType, io: "input" | "output" = "output"): JsonSchema {
  try {
    const s = z.toJSONSchema(schema, { io, unrepresentable: "any", target: "draft-2020-12" }) as JsonSchema;
    delete s.$schema;
    return s;
  } catch {
    return {};
  }
}

const COMPONENTS = {
  SkillPackage,
  ModelProfile,
  Workflow,
  WorkflowArtifact,
  AgentRuntime,
  Project,
  CommandConfig,
  Workspace,
  Dot,
  DotSession,
  DotMessage,
  Delivery,
  WorkOrder,
  DotMail,
  InfoTask,
  Agent,
  AgentTurn,
  Item,
  Report,
  Request,
  Notification,
  CheckRun,
  Merge,
  Settings,
  ApiError,
  CommandResponse,
  // ---- 里程碑 2 读接口和探测接口的返回（schemas.ts，照 contracts/routes.ts 的类型） ----
  DotListItem: DotListItemSchema,
  // ---- 里程碑 3（m3-spec 9.1） ----
  Memory,
  MemoryUsage,
  MemoryWrite,
  MemoryRepo,
  UserProfile,
  DotCompaction,
  MemoryListItem: MemoryListItemSchema,
  MemoryDetail: MemoryDetailSchema,
  MemoryIndexResponse: MemoryIndexResponseSchema,
  MemoryWriteDetail: MemoryWriteDetailSchema,
  DotCompactionListItem: DotCompactionListItemSchema,
  DotHierarchy: DotHierarchySchema,
  WorkOrderDetail: WorkOrderDetailSchema,
  InfoLogEntry: InfoLogEntrySchema,
  InfoPage: InfoPageSchema,
  InfoPageSummary: InfoPageSummarySchema,
  SearchHit: SearchHitSchema,
  InfoSearchTestResponse: InfoSearchTestResponseSchema,
  McpAllowedTool,
  McpToolsResponse: McpToolsResponseSchema,
  // ---- 里程碑 5（m5-spec 11.1） ----
  ExternalBrain,
  DotToolCheck,
  // ---- 里程碑 7（m7-spec 12.1、13.1） ----
  Machine,
} as const;
type ComponentName = keyof typeof COMPONENTS;

const ref = (name: ComponentName): JsonSchema => ({ $ref: `#/components/schemas/${name}` });
const listOf = (item: JsonSchema): JsonSchema => ({
  type: "object",
  required: ["items", "nextCursor"],
  properties: { items: { type: "array", items: item }, nextCursor: { type: ["string", "null"] } },
});

const SYSTEM_INFO: JsonSchema = {
  type: "object",
  required: ["version", "dataDir", "platform", "checks", "codex", "maxConcurrentAgents", "runningAgents", "runtimes"],
  properties: {
    version: { type: "string" },
    dataDir: { type: "string" },
    platform: { type: "string" },
    checks: { type: "object" },
    codex: { type: "object" },
    maxConcurrentAgents: { type: "integer" },
    runningAgents: { type: "integer" },
    // 外部智能体条目和检测结果（m4-spec 7.3、11.1）：已有的加上还没补齐的内置条目，内置的在前
    runtimes: { type: "array", items: ref("AgentRuntime") },
  },
};

/** 大脑会自己带进 Dot 上下文的用户级说明文件（m5-spec 2.16，D-314）。 */
const USER_INSTRUCTIONS: JsonSchema = {
  type: ["object", "null"],
  description: "Codex 带进 Dot 上下文、关不掉的用户级说明文件（CODEX_HOME 里生效的 AGENTS.override.md 或 AGENTS.md）；没有为 null",
  required: ["path", "file"],
  properties: { path: { type: "string" }, file: { type: "string" } },
};

/** 外部智能体条目不是命令的写接口（RUNTIME_ACTION_ROUTES）。 */
const RUNTIME_ACTION_DOCS: Record<(typeof RUNTIME_ACTION_ROUTES)[number]["path"], { summary: string; description: string; response: JsonSchema }> = {
  "/runtimes/:id/dot-tool-check": {
    summary: "重新核对 Codex 的自带工具（m5-spec 3.3）",
    description:
      "不看存着的结论，按各个 Codex 大脑的 Dot 实际用的模型各核对一次（本机模拟，不调模型），等核对完再返回存下的结论（有不过的就是不过的那一份）。" +
      "只认网页会话（令牌 403 web_only）。不是 Codex 条目 400；Codex 没启用、还不能用、没有版本 409。",
    response: {
      type: "object",
      required: ["runtimeId", "dotToolCheck"],
      properties: { runtimeId: { type: "string" }, dotToolCheck: ref("DotToolCheck") },
    },
  },
};

/** 外部智能体条目的读接口（m4-spec 11.1，路由在 runtimes.ts）。 */
const RUNTIME_READ_DOCS: Record<string, ReadDoc> = {
  "/runtimes": { summary: "外部智能体条目和检测结果", json: listOf(ref("AgentRuntime")) },
  "/runtimes/:id": { summary: "外部智能体条目", json: ref("AgentRuntime") },
  "/runtimes/:id/install": {
    summary: "外部智能体条目最近一次安装的结果",
    description:
      "安装是异步的（POST 同一路径只回命令结果）。只在内存里，平台重启后为 null。needsChecksumConfirm 为 true：注册表的二进制包没有校验和，要你确认后带 confirmNoChecksum 重新安装。",
    json: {
      type: "object",
      required: ["runtimeId", "last"],
      properties: {
        runtimeId: { type: "string" },
        last: {
          type: ["object", "null"],
          required: ["ok", "message", "needsChecksumConfirm", "finishedAt"],
          properties: {
            ok: { type: "boolean" },
            message: { type: ["string", "null"] },
            needsChecksumConfirm: { type: "boolean" },
            finishedAt: { type: "string" },
          },
        },
      },
    },
  },
  "/agents/:id/model-usage": {
    summary: "外部智能体经模型接口代理的用量",
    description: "代理从模型接口的响应里读到的 token 数（只在内存里，平台重启后从零算）；没经代理的为 null。",
    json: {
      type: "object",
      required: ["agentId", "usage"],
      properties: {
        agentId: { type: "string" },
        usage: {
          type: ["object", "null"],
          required: ["requests", "inputTokens", "outputTokens", "cacheCreationInputTokens", "cacheReadInputTokens"],
          properties: {
            requests: { type: "integer" },
            inputTokens: { type: "integer" },
            outputTokens: { type: "integer" },
            cacheCreationInputTokens: { type: "integer" },
            cacheReadInputTokens: { type: "integer" },
          },
        },
      },
    },
  },
  "/runtimes/:id/user-instructions": {
    summary: "外部智能体条目当 Dot 的大脑时会带进上下文的用户级说明文件",
    description:
      "m5-spec 2.16、D-314：Codex 条目是 CODEX_HOME 里生效的 AGENTS.override.md 或 AGENTS.md（每次现查，Codex 每一轮重新读）；别的条目、没有文件的为 null。",
    json: { type: "object", required: ["runtimeId", "userInstructions"], properties: { runtimeId: { type: "string" }, userInstructions: USER_INSTRUCTIONS } },
  },
  "/acp-registry": {
    summary: "官方 ACP 注册表",
    description: "只在打开\"从注册表添加\"时调；后台缓存 10 分钟，拉取失败不缓存。",
    json: listOf({ type: "object" }),
  },
};

/** GET /dots/:id/brain 的返回（server 的 http/dot-brain.ts 的 DotBrainResponse，m5-spec 2.16）。 */
const NULLABLE_INT = { type: ["integer", "null"] };
const DOT_BRAIN_RESPONSE: JsonSchema = {
  type: "object",
  required: [
    "dotId",
    "brain",
    "process",
    "sessionId",
    "nativeThreadId",
    "brainGeneration",
    "version",
    "costSource",
    "selfCheck",
    "contextWindow",
    "autoCompactLimit",
    "usage",
    "baseOverheadTokens",
    "readOnlyFallback",
    "turnActive",
    "lastError",
    "retrying",
    "runtime",
    "dotToolCheck",
    "limits",
    "costLabel",
    "userInstructions",
    "labels",
  ],
  properties: {
    dotId: { type: "string" },
    brain: ref("ExternalBrain"),
    process: { type: "string", enum: ["stopped", "starting", "running"] },
    sessionId: { type: ["string", "null"] },
    nativeThreadId: { type: ["string", "null"] },
    brainGeneration: NULLABLE_INT,
    version: { type: ["string", "null"] },
    costSource: { anyOf: [jsonSchemaOf(CostSource), { type: "null" }] },
    selfCheck: {
      type: ["object", "null"],
      required: ["ok", "message", "visibleTools"],
      properties: { ok: { type: "boolean" }, message: { type: ["string", "null"] }, visibleTools: { type: "array", items: { type: "string" } } },
    },
    contextWindow: NULLABLE_INT,
    autoCompactLimit: NULLABLE_INT,
    usage: {
      type: ["object", "null"],
      description: "上下文读数；quality 是 exact（对方报的）或 estimate（OpenDots 估的）",
      required: ["tokens", "quality", "at"],
      properties: { tokens: { type: "integer" }, quality: { type: "string", enum: ["exact", "estimate"] }, at: { type: "string" } },
    },
    baseOverheadTokens: { ...NULLABLE_INT, description: "固定开销（第一次真实读数减去对话记录的估算，m5-spec 2.11）" },
    readOnlyFallback: { type: "boolean", description: "正在跑的会话在 D-308 的退路模式上（自带工具只记录、不暂停）" },
    turnActive: { type: "boolean" },
    lastError: { type: ["string", "null"] },
    retrying: {
      type: ["object", "null"],
      description: "大脑正在自己重试接口错误（Claude 的 api_retry，m5-spec 4.11）：第几次、第一次重试的时间；正常读数、这一轮结束后为 null",
      required: ["attempt", "since"],
      properties: { attempt: { type: "integer" }, since: { type: "string" } },
    },
    runtime: {
      type: ["object", "null"],
      required: ["id", "name", "enabled", "state", "version"],
      properties: { id: { type: "string" }, name: { type: "string" }, enabled: { type: "boolean" }, state: { type: "string" }, version: { type: ["string", "null"] } },
    },
    dotToolCheck: { anyOf: [ref("DotToolCheck"), { type: "null" }], description: "Codex 条目的自带工具核对（m5-spec 3.3）；Claude 为 null" },
    limits: {
      type: ["object", "null"],
      description: "实际上限、触发点、硬线（m5-spec 2.11）；没有会话为 null",
      required: ["limit", "trigger", "hard"],
      properties: { limit: NULLABLE_INT, trigger: { type: "integer" }, hard: NULLABLE_INT },
    },
    costLabel: { type: ["string", "null"], description: "花费来源写给你看的话（m5-spec 2.15）" },
    userInstructions: USER_INSTRUCTIONS,
    labels: {
      type: "array",
      description: "如实标注（m5-spec 2.16 的表）",
      items: {
        type: "object",
        required: ["rule", "guarantee", "text"],
        properties: { rule: { type: "string" }, guarantee: { type: "string", enum: ["platform", "best_effort", "partial", "not_applicable"] }, text: { type: "string" } },
      },
    },
  },
};

/** GET /machines 的一项（contracts/machine.ts 的 MachineView）：机器加上服务端算的几样。 */
const MACHINE_VIEW: JsonSchema = {
  allOf: [
    ref("Machine"),
    {
      type: "object",
      required: ["checks", "unconfirmed", "runningProcesses", "liveAgents", "instanceId", "activity"],
      properties: {
        checks: {
          type: ["array", "null"],
          description: "检测表（m7-spec 2.3）；还没探测过为 null",
          items: {
            type: "object",
            required: ["item", "required", "status", "detail", "hint", "blocking"],
            properties: {
              item: { type: "string" },
              required: { type: "string" },
              status: { type: "string", enum: ["ok", "warn", "missing", "outdated", "unsupported", "unknown"] },
              detail: { type: "string" },
              hint: {
                type: ["object", "null"],
                required: ["item", "family", "command", "docUrl", "verified", "note"],
                properties: {
                  item: { type: "string" },
                  family: { type: "string", enum: ["apt", "dnf", "other"] },
                  command: { type: ["string", "null"] },
                  docUrl: { type: "string" },
                  verified: { type: "boolean" },
                  note: { type: ["string", "null"] },
                },
              },
              blocking: { type: "boolean" },
            },
          },
        },
        unconfirmed: {
          type: "array",
          description: "没确认清掉的进程记录，也就是放弃进程的范围（m7-spec 4.5）",
          items: {
            type: "object",
            required: ["id", "category", "ownerKind", "agentId", "agentTitle", "updatedAt"],
            properties: {
              id: { type: "string" },
              category: { type: "string", enum: ["lost", "stuck", "unknown", "unmentioned"] },
              ownerKind: { type: "string" },
              agentId: { type: ["string", "null"] },
              agentTitle: { type: ["string", "null"] },
              updatedAt: { type: "string" },
            },
          },
        },
        runningProcesses: { type: "integer" },
        liveAgents: { type: "integer" },
        instanceId: { type: ["string", "null"], description: "本机这一份 OpenDots 的实例编号（m7-spec 3.4）" },
        activity: {
          type: "object",
          required: ["probe", "connect", "installSdk"],
          properties: {
            probe: { type: ["string", "null"], enum: ["host_key", "facts", null] },
            connect: { type: ["string", "null"], enum: ["connect", "disconnect", "reconnect", null] },
            installSdk: { type: ["string", "null"], enum: ["pending", "running", null] },
          },
        },
      },
    },
  ],
};

type ReadPath = (typeof READ_ROUTES)[number];
interface ReadDoc {
  summary: string;
  description?: string;
  /** 查询参数：只写名字的是任意字符串；read-filters.ts 里的带取值范围和说明。 */
  query?: readonly (string | QueryParam)[];
  json?: JsonSchema;
  text?: boolean;
  sse?: boolean;
}

const PAGE = ["after", "limit"];

const READ_DOCS: Record<ReadPath, ReadDoc> = {
  "/skills": { summary: "已安装技能及保留版本", json: listOf(ref("SkillPackage")) },
  "/skills/:id": { summary: "技能完整内容及版本", json: ref("SkillPackage") },
  "/model-profiles": { summary: "模型特点、证据、价格与用户覆盖", json: listOf(ref("ModelProfile")) },
  "/workflows": { summary: "协作工作流", query: ["workOrderId", "dotId", "state"], json: listOf(ref("Workflow")) },
  "/workflows/:id": { summary: "工作流阶段、审批与操作", json: ref("Workflow") },
  "/workflows/:id/artifacts": { summary: "工作流版本化产物", json: listOf(ref("WorkflowArtifact")) },
  "/workflow-artifacts/:id": { summary: "工作流完整产物与来源", json: ref("WorkflowArtifact") },
  "/system": { summary: "版本、数据目录和自检结果", json: SYSTEM_INFO },
  "/projects": { summary: "项目列表", json: listOf(ref("Project")) },
  "/projects/:id": { summary: "项目", json: ref("Project") },
  "/projects/:id/command-configs": { summary: "检查命令和初始化命令", query: ["status", "kind"], json: listOf(ref("CommandConfig")) },
  "/workspaces": {
    summary: "工作区列表（含磁盘占用）",
    query: ["projectId", "status", "kind"],
    json: listOf({ allOf: [ref("Workspace"), { type: "object", properties: { diskUsageBytes: { type: ["integer", "null"] } } }] }),
  },
  "/dots": { summary: "Dot 列表（含当前会话的 toolsetVersion，没有会话为 null）", query: DOTS_QUERY, json: listOf(ref("DotListItem")) },
  "/dots/hierarchy": {
    summary: "层级图：总 Dot、专业 Dot、各自在办的任务单和没归档的 Agent，以及没有 Dot 的 Agent（m2-spec 8.1）",
    json: ref("DotHierarchy"),
  },
  "/dots/:id": { summary: "Dot", json: ref("Dot") },
  "/dots/:id/sessions": { summary: "Dot 的会话（含已结束的）", json: listOf(ref("DotSession")) },
  "/dots/:id/sessions/:sid/messages": { summary: "分页读 Dot 对话", query: PAGE, json: listOf(ref("DotMessage")) },
  "/dots/:id/deliveries": { summary: "投递", query: ["status", "kind", "agentId"], json: listOf(ref("Delivery")) },
  "/work-orders": {
    summary: "任务单",
    description: "默认返回完整任务单。仅主控本人 managed=1 可用 view=summary 读取有界标量摘要、view=goal 读取指定目标至多16个现行成员。summary 的 purpose 为 composer/inbox/config，owner 匹配办理人或协调者，goalId 限定目标，q 匹配编号/标题/目标；摘要按建单时间降序、编号升序稳定翻页；页内数据与总数按当前状态读取。新增或移入已翻过页面的任务请回第一页查看。筛选改变后旧游标返回409。view=index 只返回 id、title、createdAt，供全局编号及标题链接使用；保持相同筛选、可见性、编号顺序及完整条数。仅主控本人可用 managed=1&view=board 分页读取看板。筛选或相关任务变化时，旧页返回 409，请重新读取第一页。",
    query: [...WORK_ORDERS_QUERY, { name: "managed", values: ["1"], single: true, description: "仅主控，使用看板、摘要或目标读取时必填" },
      { name: "purpose", values: ["composer", "inbox", "config"], single: true, description: "仅摘要，默认 composer" },
      { name: "owner", single: true, description: "仅摘要，办理人或协调者编号" },
      { name: "goalId", single: true, description: "摘要可选；view=goal 必填，至多16个现行成员" },
      { name: "tab", values: boardTabs, single: true, description: "仅看板，默认全部" },
      { name: "closed", values: boardPeriods, single: true, description: "仅看板，默认最近 7 天的结束项" },
      { name: "q", description: "看板或摘要，标题、目标或编号；看板另支持 #序号，最多 256 字符" },
      { name: "limit", description: "看板或摘要，每页 1–100 项，默认 40 项" },
      { name: "cursor", description: "看板或摘要，沿用当前筛选和上页返回的 nextCursor" }],
    json: { anyOf: [listOf(ref("WorkOrder")), listOf({ type: "object", additionalProperties: false, required: ["id", "title", "createdAt"],
      properties: { id: { type: "string" }, title: { type: "string" }, createdAt: { type: "string" } } }), z.toJSONSchema(BoardResponse, { target: "draft-7" }), z.toJSONSchema(SummaryResponse, { target: "draft-7" })] },
  },
  "/work-orders/:id": {
    summary: "任务单详情：计划、结果、待决策问题、引用、转交的报告清单、停滞计数，加上名下的 Agent、信息搜集任务和相关的 Dot 消息",
    description: "转交报告的全文用 /agents/{id}/turns/{turnId}/report。",
    json: ref("WorkOrderDetail"),
  },
  "/agents": {
    summary: "Agent 列表",
    description: "owner=none 不能和 dotId、untracked=1 一起用；untracked=1 不能和 workOrderId 一起用。",
    query: AGENTS_QUERY,
    json: listOf(ref("Agent")),
  },
  "/agents/:id": { summary: "Agent 详情", json: ref("Agent") },
  "/agents/:id/host-environment": { summary: "电脑任务的工作环境及文件占用", json: z.toJSONSchema(AgentHostEnvironmentView, { target: "draft-7" }) },
  "/agents/:id/turns": { summary: "Agent 的轮次", json: listOf(ref("AgentTurn")) },
  "/agents/:id/items": { summary: "时间线", query: PAGE, json: listOf(ref("Item")) },
  "/agents/:id/items/:itemId/output": { summary: "一条命令的完整输出", text: true },
  "/agents/:id/turns/:turnId/report": {
    summary: "这一轮的汇报全文",
    json: {
      type: "object",
      required: ["report", "fullText"],
      properties: { report: { oneOf: [ref("Report"), { type: "null" }] }, fullText: { type: ["string", "null"] } },
    },
  },
  "/requests": { summary: "收件箱里的请求", query: ["status", "kind", "agentId", "dotId"], json: listOf(ref("Request")) },
  "/notifications": { summary: "通知", query: ["status", "kind", "agentId", "dotId"], json: listOf(ref("Notification")) },
  "/check-runs/:id": { summary: "检查结果", json: ref("CheckRun") },
  "/check-runs/:id/output": { summary: "某项检查的完整输出", query: ["index"], text: true },
  "/merges": { summary: "合并记录", query: ["projectId", "dotId", "status"], json: listOf(ref("Merge")) },
  "/merges/:id": { summary: "合并", json: ref("Merge") },
  "/settings": { summary: "设置", json: ref("Settings") },
  // ---- 里程碑 2（m2-spec 8.1） ----
  "/dot-mails": { summary: "Dot 之间的消息（求助和通知），按时间先后", query: DOT_MAILS_QUERY, json: listOf(ref("DotMail")) },
  "/info-tasks": { summary: "信息搜集任务，按登记先后", query: INFO_TASKS_QUERY, json: listOf(ref("InfoTask")) },
  "/info-tasks/:id": { summary: "信息搜集任务的详情和结果", json: ref("InfoTask") },
  "/info-tasks/:id/log": {
    summary: "信息搜集的工具调用记录（log.jsonl），按 seq 分页；外发的条目 outbound 为 true",
    description: "after 是上一页最后一条的 seq。任务还没有记录（没开始、还没调过工具）时返回空列表；任务不存在时 404。",
    query: PAGE,
    json: listOf(ref("InfoLogEntry")),
  },
  "/info-tasks/:id/pages": {
    summary: "信息搜集实际存下的网页，按编号从小到大（不含正文）",
    description:
      "抓取失败（HTTP 错误、连不上、内容类型不支持、转换失败）也计入 usage.pagesFetched、占掉一个编号，但不存网页，不在这里列：编号可能不连续。" +
      "url、title 取网页的元数据文件，没有时为空串。还没抓到网页时返回空列表；任务不存在时 404。",
    json: listOf(ref("InfoPageSummary")),
  },
  "/info-tasks/:id/pages/:n": {
    summary: "信息搜集抓到的第 n 个网页（n 从 1 开始）",
    description: "抓到的网页是外部内容，只按 JSON 返回，网页上按纯文本显示（m2-spec 8.2）。n 必须是正整数；没有这一页时 404。",
    json: ref("InfoPage"),
  },
  // ---- 里程碑 3（m3-spec 9.1） ----
  "/dots/:id/memories": {
    summary: "一个 Dot 的记忆列表（不带正文，带使用次数）",
    description:
      "status 默认 live；sort 是 updated、used、title；q 搜索标题、描述和正文（最多 200 字，按空白分词，所有词都要命中），" +
      "有 q 且不给 sort 时按相关程度排。删掉的记忆不在全文索引里，status 含 deleted 时逐条扫描。",
    query: ["q", ...MEMORIES_QUERY],
    json: listOf(ref("MemoryListItem")),
  },
  "/dots/:id/memory-index": { summary: "Dot 看到的记忆索引（现在生成的，和系统提示词里的格式一样）", json: ref("MemoryIndexResponse") },
  "/dots/:id/compactions": { summary: "一个 Dot 的压缩记录，新的在前，不带摘要全文", json: listOf(ref("DotCompactionListItem")) },
  "/memories/:id": { summary: "一条记忆的全文和使用次数", json: ref("MemoryDetail") },
  "/memory-writes": {
    summary: "记忆和用户档案的修改历史，新的在前",
    description: "scope 和 memoryId 至少给一个。按 rev 从大到小分页：before 是上一页 nextCursor（上一页最后一条的 rev），limit 默认 50、最多 500。",
    query: [...MEMORY_WRITES_QUERY, "before", "limit"],
    json: listOf(ref("MemoryWrite")),
  },
  "/memory-writes/:id": { summary: "一次写入和同一条记忆（或档案）的上一次写入，看差异用", json: ref("MemoryWriteDetail") },
  "/memory-repos": { summary: "每个记忆仓库已经记下和已经提交进 git 的版本", json: listOf(ref("MemoryRepo")) },
  "/user-profile": { summary: "用户档案", json: ref("UserProfile") },
  "/dot-compactions/:id": { summary: "一次压缩（带摘要全文）", json: ref("DotCompaction") },
  // ---- 里程碑 5 ----
  "/dots/:id/brain": {
    summary: "外部大脑的状态和如实标注（m5-spec 2.16）",
    description: "进程、会话编号和代数、上下文读数和它的质量、自检、条目的核对结论、上限、花费来源和第 2.16 节的如实标注。API 大脑的 Dot 返回 404。",
    json: DOT_BRAIN_RESPONSE,
  },
  // ---- 里程碑 7（m7-spec 13.1） ----
  "/machines": { summary: "登记的 SSH 服务器，按登记先后（带检测表、没确认清掉的进程、实例编号、排着的动作）", json: listOf(MACHINE_VIEW) },
  "/machines/:id": { summary: "一台 SSH 服务器（MachineView）", json: MACHINE_VIEW },
  "/events": { summary: "SSE 事件流（7.3）", query: ["after", "streams"], sse: true },
};

/** 探测接口（PROBE_ROUTES）：不是命令，不产生事件，但会联网、可能花钱，和写接口一样校验 Origin。 */
const PROBE_DOCS: Record<(typeof PROBE_ROUTES)[number]["path"], { summary: string; requestBody: JsonSchema | null; response: JsonSchema }> = {
  "/info/search-test": {
    summary: "用一个搜索来源试搜一次，直接返回结果（不登记任务）",
    requestBody: jsonSchemaOf(InfoSearchTestRequestSchema, "input"),
    response: ref("InfoSearchTestResponse"),
  },
  "/info/mcp-servers/:id/tools": {
    summary: "连上远程 MCP 服务，列出工具和它们的哈希，给你勾选",
    requestBody: null,
    response: ref("McpToolsResponse"),
  },
};

function queryParameter(q: string | QueryParam): JsonSchema {
  if (typeof q === "string") return { name: q, in: "query", required: false, schema: { type: "string" } };
  const base = { name: q.name, in: "query", required: false, ...(q.description ? { description: q.description } : {}) };
  if (!q.values) return { ...base, schema: { type: "string" } };
  if (q.single) return { ...base, schema: { type: "string", enum: [...q.values] } };
  // 逗号隔开的几个值
  return { ...base, style: "form", explode: false, schema: { type: "array", items: { type: "string", enum: [...q.values] } } };
}

/** /dots/:id → /dots/{id}，并列出路径参数。 */
function openApiPath(path: string): { path: string; params: string[] } {
  const params: string[] = [];
  const p = path.replace(/:([A-Za-z_][A-Za-z0-9_]*)/g, (_m, name: string) => {
    params.push(name);
    return `{${name}}`;
  });
  return { path: p, params };
}

function payloadSchema(type: CommandType): z.ZodObject | null {
  const options = CommandBody.options as readonly z.ZodObject[];
  for (const opt of options) {
    const t = opt.shape.type as z.ZodType | undefined;
    if (t && t.safeParse(type).success) {
      const p = opt.shape.payload;
      return p instanceof z.ZodObject ? p : null;
    }
  }
  return null;
}

/** 写接口的请求体：命令 payload 去掉路径参数和服务端补的字段，加上 commandId。 */
function requestBodySchema(route: CommandRoute): JsonSchema {
  const commandId = z.string().min(1).optional().describe("命令编号；也可以放在 Idempotency-Key 头里");
  if (route.command === "secret.put") {
    return jsonSchemaOf(z.object({ commandId, value: z.string().min(1) }), "input");
  }
  if (route.command === "secret.purge_leak") {
    return jsonSchemaOf(z.object({ commandId, values: z.array(z.string()).optional(), secretNames: z.array(z.string()).optional() }), "input");
  }
  const payload = payloadSchema(route.command);
  if (!payload) return { type: "object" };
  const drop: Record<string, true> = {};
  for (const k of [...Object.values(route.params), ...Object.keys(route.fixed ?? {})]) {
    if (k in payload.shape) drop[k] = true;
  }
  // 参数细化在提交时执行。生成路由文档需先取字段，Zod 不允许直接 omit 带细化的对象。
  const body = z.object(payload.shape).omit(drop).extend({ commandId });
  // 导入端接收正文/清单；记录身份、摘要、来源和时间由服务器生成。
  const schema = jsonSchemaOf(route.command === "skill.install" ? body.extend({ package: SkillPackage.omit({ id: true, contentHash: true, source: true, createdAt: true, updatedAt: true }) }) : body, "input");
  if (route.command === "agent.create" || route.command === "agent.spawn") {
    schema.oneOf = [
      { required: ["target"], not: { required: ["workspaceId"] } },
      { required: ["workspaceId"], not: { required: ["target"] } },
    ];
  }
  return schema;
}

const ERROR_RESPONSE = { description: "错误", content: { "application/json": { schema: ref("ApiError") } } };

function pathParameters(params: string[]): JsonSchema[] {
  return params.map((name) => ({ name, in: "path", required: true, schema: { type: "string" } }));
}

export function buildOpenApiDocument(version = "0.1.0"): Record<string, unknown> {
  const paths: Record<string, Record<string, unknown>> = {};
  const at = (p: string) => (paths[p] ??= {});

  const readRoutes: [string, ReadDoc][] = [...READ_ROUTES.map((r): [string, ReadDoc] => [r, READ_DOCS[r]]), ...Object.entries(RUNTIME_READ_DOCS)];
  for (const [route, doc] of readRoutes) {
    const { path, params } = openApiPath(route);
    const parameters = [...pathParameters(params), ...(doc.query ?? []).map(queryParameter)];
    const content = doc.sse
      ? { "text/event-stream": { schema: { type: "string" } } }
      : doc.text
        ? { "text/plain": { schema: { type: "string" } } }
        : { "application/json": { schema: doc.json ?? {} } };
    at(path).get = {
      summary: doc.summary,
      ...(doc.description ? { description: doc.description } : {}),
      parameters,
      responses: { "200": { description: "成功", content }, default: ERROR_RESPONSE },
    };
  }

  for (const route of PROBE_ROUTES) {
    const doc = PROBE_DOCS[route.path];
    const { path, params } = openApiPath(route.path);
    at(path)[route.method.toLowerCase()] = {
      summary: doc.summary,
      description: "不是命令，不产生事件；会联网、可能花钱，和写接口一样要带对的 Origin。",
      parameters: pathParameters(params),
      ...(doc.requestBody ? { requestBody: { required: true, content: { "application/json": { schema: doc.requestBody } } } } : {}),
      responses: {
        "200": { description: "成功", content: { "application/json": { schema: doc.response } } },
        default: ERROR_RESPONSE,
      },
    };
  }

  for (const route of [...COMMAND_ROUTES, ...RUNTIME_COMMAND_ROUTES]) {
    const { path, params } = openApiPath(route.path);
    at(path)[route.method.toLowerCase()] = {
      summary: `命令 ${route.command}`,
      operationId: route.command,
      parameters: [
        ...pathParameters(params),
        { name: "Idempotency-Key", in: "header", required: false, schema: { type: "string" } },
      ],
      requestBody: { required: false, content: { "application/json": { schema: requestBodySchema(route) } } },
      responses: {
        "200": { description: "命令已接受", content: { "application/json": { schema: ref("CommandResponse") } } },
        default: ERROR_RESPONSE,
      },
    };
  }

  for (const route of RUNTIME_ACTION_ROUTES) {
    const doc = RUNTIME_ACTION_DOCS[route.path];
    const { path, params } = openApiPath(route.path);
    at(path)[route.method.toLowerCase()] = {
      summary: doc.summary,
      description: doc.description,
      parameters: pathParameters(params),
      responses: { "200": { description: "成功", content: { "application/json": { schema: doc.response } } }, default: ERROR_RESPONSE },
    };
  }

  // 密钥库（m5-spec 11.1，http/vault.ts）：只给网页会话；口令字段标 format: password，请求体不进日志
  for (const route of VAULT_ROUTE_DOCS) {
    at(route.path)[route.method.toLowerCase()] = {
      summary: route.summary,
      description: "只给网页会话（令牌 403 web_only）。",
      parameters: [],
      ...(route.body ? { requestBody: { required: true, content: { "application/json": { schema: jsonSchemaOf(route.body, "input") } } } } : {}),
      responses: { "200": { description: "成功", content: { "application/json": { schema: { type: "object" } } } }, default: ERROR_RESPONSE },
    };
  }

  const schemas: Record<string, JsonSchema> = {};
  for (const [name, schema] of Object.entries(COMPONENTS)) schemas[name] = jsonSchemaOf(schema);

  return {
    openapi: "3.1.0",
    info: { title: "OpenDots API", version, license: { name: "GPL-3.0-or-later", identifier: "GPL-3.0-or-later" } },
    servers: [{ url: "/api/v1" }],
    paths,
    components: {
      schemas,
      securitySchemes: { session: { type: "apiKey", in: "cookie", name: "od_session" } },
    },
    security: [{ session: [] }],
  };
}
