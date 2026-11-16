// SPDX-License-Identifier: GPL-3.0-or-later
// OpenAPI 3.1 文档（7.1）：路由表来自 contracts/routes.ts，结构由 contracts 的 zod 定义生成（z.toJSONSchema）。
import {
  Agent,
  AgentTurn,
  ApiError,
  COMMAND_ROUTES,
  CheckRun,
  CommandBody,
  CommandConfig,
  CommandResponse,
  Delivery,
  Dot,
  DotMail,
  DotMessage,
  DotSession,
  InfoTask,
  Item,
  Merge,
  Notification,
  Project,
  READ_ROUTES,
  Report,
  Request,
  Settings,
  WorkOrder,
  Workspace,
  type CommandRoute,
  type CommandType,
} from "@opendots/contracts";
import { z } from "zod";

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
  required: ["version", "dataDir", "platform", "checks", "codex", "maxConcurrentAgents", "runningAgents"],
  properties: {
    version: { type: "string" },
    dataDir: { type: "string" },
    platform: { type: "string" },
    checks: { type: "object" },
    codex: { type: "object" },
    maxConcurrentAgents: { type: "integer" },
    runningAgents: { type: "integer" },
  },
};

type ReadPath = (typeof READ_ROUTES)[number];
interface ReadDoc {
  summary: string;
  query?: string[];
  json?: JsonSchema;
  text?: boolean;
  sse?: boolean;
}

const PAGE = ["after", "limit"];

const READ_DOCS: Record<ReadPath, ReadDoc> = {
  "/system": { summary: "版本、数据目录和自检结果", json: SYSTEM_INFO },
  "/projects": { summary: "项目列表", json: listOf(ref("Project")) },
  "/projects/:id": { summary: "项目", json: ref("Project") },
  "/projects/:id/command-configs": { summary: "检查命令和初始化命令", query: ["status", "kind"], json: listOf(ref("CommandConfig")) },
  "/workspaces": {
    summary: "工作区列表（含磁盘占用）",
    query: ["projectId", "status", "kind"],
    json: listOf({ allOf: [ref("Workspace"), { type: "object", properties: { diskUsageBytes: { type: ["integer", "null"] } } }] }),
  },
  "/dots": { summary: "Dot 列表", query: ["status"], json: listOf(ref("Dot")) },
  "/dots/hierarchy": { summary: "总 Dot、专业 Dot 和名下 Agent 的层级（m2-spec 8.1）", json: { type: "object" } },
  "/dots/:id": { summary: "Dot", json: ref("Dot") },
  "/dots/:id/sessions": { summary: "Dot 的会话（含已结束的）", json: listOf(ref("DotSession")) },
  "/dots/:id/sessions/:sid/messages": { summary: "分页读 Dot 对话", query: PAGE, json: listOf(ref("DotMessage")) },
  "/dots/:id/deliveries": { summary: "投递", query: ["status", "kind", "agentId"], json: listOf(ref("Delivery")) },
  "/work-orders": { summary: "任务单", query: ["dotId", "status"], json: listOf(ref("WorkOrder")) },
  "/work-orders/:id": { summary: "任务单", json: ref("WorkOrder") },
  "/agents": { summary: "Agent 列表", query: ["dotId", "workOrderId", "workspaceId", "status"], json: listOf(ref("Agent")) },
  "/agents/:id": { summary: "Agent 详情", json: ref("Agent") },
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
  // ---- 里程碑 2（m2-spec 8.1）：G 块补全说明和结构 ----
  "/dot-mails": { summary: "Dot 之间的消息", query: ["dotId", "workOrderId"], json: listOf(ref("DotMail")) },
  "/info-tasks": { summary: "信息搜集任务", query: ["dotId", "status"], json: listOf(ref("InfoTask")) },
  "/info-tasks/:id": { summary: "信息搜集任务", json: ref("InfoTask") },
  "/info-tasks/:id/log": { summary: "信息搜集的过程记录", query: PAGE, json: listOf({ type: "object" }) },
  "/info-tasks/:id/pages/:n": { summary: "信息搜集读过的一页", json: { type: "object" } },
  "/events": { summary: "SSE 事件流（7.3）", query: ["after", "streams"], sse: true },
};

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
  return jsonSchemaOf(payload.omit(drop).extend({ commandId }), "input");
}

const ERROR_RESPONSE = { description: "错误", content: { "application/json": { schema: ref("ApiError") } } };

function pathParameters(params: string[]): JsonSchema[] {
  return params.map((name) => ({ name, in: "path", required: true, schema: { type: "string" } }));
}

export function buildOpenApiDocument(version = "0.1.0"): Record<string, unknown> {
  const paths: Record<string, Record<string, unknown>> = {};
  const at = (p: string) => (paths[p] ??= {});

  for (const route of READ_ROUTES) {
    const doc = READ_DOCS[route];
    const { path, params } = openApiPath(route);
    const parameters = [
      ...pathParameters(params),
      ...(doc.query ?? []).map((name) => ({ name, in: "query", required: false, schema: { type: "string" } })),
    ];
    const content = doc.sse
      ? { "text/event-stream": { schema: { type: "string" } } }
      : doc.text
        ? { "text/plain": { schema: { type: "string" } } }
        : { "application/json": { schema: doc.json ?? {} } };
    at(path).get = {
      summary: doc.summary,
      parameters,
      responses: { "200": { description: "成功", content }, default: ERROR_RESPONSE },
    };
  }

  for (const route of COMMAND_ROUTES) {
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
