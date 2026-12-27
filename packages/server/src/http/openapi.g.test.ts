// SPDX-License-Identifier: GPL-3.0-or-later
// G 块：OpenAPI 里里程碑 2 的读接口、探测接口和它们的结构（m2-spec 8.1）。
import { PROBE_ROUTES } from "@opendots/contracts";
import { describe, expect, it } from "vitest";
import { buildOpenApiDocument } from "./openapi.ts";

type Param = { name: string; in: string; description?: string; schema: { type: string; enum?: string[]; items?: { enum?: string[] } }; style?: string; explode?: boolean };
type Op = {
  summary: string;
  parameters: Param[];
  requestBody?: { content: Record<string, { schema: { properties?: Record<string, unknown>; required?: string[]; additionalProperties?: unknown } }> };
  responses: Record<string, { content?: Record<string, { schema: Record<string, unknown> }> }>;
};
type Doc = {
  paths: Record<string, Record<string, Op>>;
  components: { schemas: Record<string, { properties?: Record<string, unknown>; required?: string[] }> };
};

const doc = buildOpenApiDocument() as unknown as Doc;
const schemaOf = (op: Op | undefined) => op?.responses["200"]?.content?.["application/json"]?.schema;
const param = (op: Op | undefined, name: string) => op?.parameters.find((p) => p.name === name);

describe("G 块：OpenAPI", () => {
  it("新读接口指向各自的结构", () => {
    expect(schemaOf(doc.paths["/dots"]?.get)).toMatchObject({ properties: { items: { items: { $ref: "#/components/schemas/DotListItem" } } } });
    expect(schemaOf(doc.paths["/dots/hierarchy"]?.get)).toEqual({ $ref: "#/components/schemas/DotHierarchy" });
    expect(schemaOf(doc.paths["/work-orders/{id}"]?.get)).toEqual({ $ref: "#/components/schemas/WorkOrderDetail" });
    expect(schemaOf(doc.paths["/info-tasks/{id}/log"]?.get)).toMatchObject({ properties: { items: { items: { $ref: "#/components/schemas/InfoLogEntry" } } } });
    expect(schemaOf(doc.paths["/info-tasks/{id}/pages/{n}"]?.get)).toEqual({ $ref: "#/components/schemas/InfoPage" });
    expect(schemaOf(doc.paths["/info-tasks/{id}/pages"]?.get)).toMatchObject({ properties: { items: { items: { $ref: "#/components/schemas/InfoPageSummary" } } } });
    expect(schemaOf(doc.paths["/dot-mails"]?.get)).toMatchObject({ properties: { items: { items: { $ref: "#/components/schemas/DotMail" } } } });

    const s = doc.components.schemas;
    expect(s.DotListItem?.required).toContain("toolsetVersion");
    expect(s.DotListItem?.required).toContain("role");
    expect(Object.keys(s.DotHierarchy?.properties ?? {}).sort()).toEqual(["chief", "specialists", "unownedAgents"]);
    expect(s.WorkOrderDetail?.required).toEqual(expect.arrayContaining(["agents", "infoTasks", "dotMails", "issuerDotId", "forwardedReports", "stall"]));
    expect(Object.keys(s.InfoLogEntry?.properties ?? {}).sort()).toEqual(["at", "durationMs", "error", "outbound", "params", "resultChars", "seq", "tool"]);
    expect(Object.keys(s.InfoPage?.properties ?? {}).sort()).toEqual(["markdown", "n", "title", "url"]);
    expect(Object.keys(s.InfoPageSummary?.properties ?? {}).sort()).toEqual(["n", "title", "url"]);
  });

  it("查询参数带取值范围：能列几个的用逗号隔开，只能写一个的是枚举", () => {
    const dots = doc.paths["/dots"]?.get;
    expect(param(dots, "role")).toMatchObject({ in: "query", style: "form", explode: false, schema: { type: "array", items: { enum: ["chief", "specialist"] } } });
    const wos = doc.paths["/work-orders"]?.get;
    expect(param(wos, "view")?.schema).toEqual({ type: "string", enum: ["index", "board", "summary", "goal"] });
    expect(param(wos, "tab")?.schema.enum).toEqual(["all", "submitted", "working", "input_required", "done"]);
    for (const k of ["managed", "closed", "q", "limit", "cursor", "purpose", "owner", "goalId"]) expect(param(wos, k)).toBeDefined();
    expect(schemaOf(wos)?.anyOf).toEqual(expect.arrayContaining([expect.objectContaining({
      required: expect.arrayContaining(["items", "total", "counts", "nextCursor", "asOf"]),
    })]));
    expect(param(wos, "origin")?.schema.items?.enum).toEqual(["user", "dot"]);
    expect(param(wos, "issuerDotId")?.schema).toEqual({ type: "string" });
    const agents = doc.paths["/agents"]?.get;
    expect(param(agents, "owner")?.schema).toEqual({ type: "string", enum: ["none"] });
    expect(param(agents, "untracked")?.schema).toEqual({ type: "string", enum: ["1"] });
    // "未挂任务单"的说明和 core 的 isUntrackedAgent 一致：交接过来（takenOverAt 有值）、没挂任务单、没归档，不是"有 Dot、没挂单"。
    expect(param(agents, "untracked")?.description).toContain("交接过来（takenOverAt 有值）、没挂任务单、没归档");
    const unowned = doc.components.schemas.DotHierarchy?.properties?.unownedAgents as { items: { properties: Record<string, { description?: string }> } };
    expect(unowned.items.properties.untracked?.description).toContain("交接过来（takenOverAt 有值）、没挂任务单、没归档");
    expect(param(doc.paths["/info-tasks"]?.get, "status")?.schema.items?.enum).toContain("awaiting_approval");
    expect(param(doc.paths["/dot-mails"]?.get, "dotId")).toBeDefined();
    // M1 的参数照旧
    expect(param(doc.paths["/requests"]?.get, "status")?.schema).toEqual({ type: "string" });
  });

  it("探测接口：POST，带请求体和返回的结构", () => {
    for (const r of PROBE_ROUTES) {
      const p = r.path.replace(/:([A-Za-z]+)/g, "{$1}");
      expect(doc.paths[p]?.[r.method.toLowerCase()], r.path).toBeDefined();
    }
    const search = doc.paths["/info/search-test"]?.post;
    const body = search?.requestBody?.content["application/json"]?.schema;
    expect(body?.required?.sort()).toEqual(["query", "sourceId"]);
    expect(body?.additionalProperties).toBe(false);
    expect(schemaOf(search)).toEqual({ $ref: "#/components/schemas/InfoSearchTestResponse" });
    const tools = doc.paths["/info/mcp-servers/{id}/tools"]?.post;
    expect(tools?.requestBody).toBeUndefined();
    expect(param(tools, "id")?.in).toBe("path");
    expect(schemaOf(tools)).toEqual({ $ref: "#/components/schemas/McpToolsResponse" });
    expect(Object.keys(doc.components.schemas.McpAllowedTool?.properties ?? {}).sort()).toEqual(["description", "hash", "inputSchema", "name"]);
  });
});
