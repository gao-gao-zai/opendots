// SPDX-License-Identifier: GPL-3.0-or-later
// 设置 → 信息搜集（m2-spec 4.3、4.6、8.2）的纯函数：搜索来源、远程 MCP 服务的校验，"列出工具"之后和已勾选的比对。
import type { McpAllowedTool, McpServerConfig, ModelRef, SearchSourceConfig, Settings } from "@opendots/contracts";
import { safeHref } from "../../lib/externalLink.ts";
import { splitLines } from "../../lib/format.ts";

type InfoSettings = Settings["info"];

function rand(): string {
  return Math.random().toString(36).slice(2, 10);
}

/**
 * 一行一项的输入框该显示什么。你正在打的文字（raw）拆出来和现在的值一样，就照原样显示，
 * 这样能打回车换行、能在行尾打空格；不一样（放弃改动了、服务端的设置变了）就换成现在的值。
 */
export function linesDraft(raw: string, value: readonly string[]): string {
  const joined = value.join("\n");
  return splitLines(raw).join("\n") === joined ? raw : joined;
}

export function newSourceId(): string {
  return `src_${rand()}`;
}

export function newMcpId(): string {
  return `mcp_${rand()}`;
}

/** 新加的搜索来源。model_native 标"实验"，默认不启用（m2-spec 第 12 节第 19 题）。 */
export function newSearchSource(kind: SearchSourceConfig["kind"]): SearchSourceConfig {
  const labels: Record<SearchSourceConfig["kind"], string> = {
    brave: "Brave",
    tavily: "Tavily",
    searxng: "SearXNG",
    model_native: "模型自带的搜索（实验）",
    deepseek: "DeepSeek",
  };
  return {
    id: newSourceId(),
    kind,
    label: labels[kind],
    baseUrl: kind === "searxng" ? "http://127.0.0.1:8888" : null,
    apiKeySecret: null,
    enabled: kind !== "model_native",
  };
}

export function newMcpServer(): McpServerConfig {
  return { id: newMcpId(), label: "", url: "", tokenSecret: null, allowedTools: [], enabled: true };
}

/** 新的信息搜集模型（照 Dot 的模型配置）。 */
export function emptyInfoModel(): ModelRef {
  return { provider: "anthropic", modelId: "", reasoning: null, baseUrl: null, apiKeySecret: null, contextWindow: null };
}

/** 密钥名：不能有空格和斜杠（和密钥页一样）。 */
export function secretNameOk(name: string | null | undefined): boolean {
  return !name || /^[^\s/]{1,128}$/.test(name);
}

const isHttp = (s: string | null | undefined): boolean => !!s && safeHref(s) !== null;

/** 必须有密钥才能用的来源（启用时要填密钥名）。 */
const KEYED_KINDS: readonly SearchSourceConfig["kind"][] = ["brave", "tavily", "deepseek"];

export function searchSourceProblems(s: SearchSourceConfig): string[] {
  const out: string[] = [];
  const name = s.label.trim() || s.id;
  if (!s.label.trim()) out.push(`搜索来源 ${s.id}：请填名字`);
  if (s.kind === "searxng" && !s.baseUrl?.trim()) out.push(`${name}：SearXNG 要填地址`);
  if (s.baseUrl?.trim() && !isHttp(s.baseUrl)) out.push(`${name}：地址要以 http:// 或 https:// 开头`);
  if (KEYED_KINDS.includes(s.kind) && s.enabled && !s.apiKeySecret?.trim()) out.push(`${name}：要填密钥名`);
  if (!secretNameOk(s.apiKeySecret)) out.push(`${name}：密钥名不能有空格和斜杠`);
  return out;
}

export function mcpServerProblems(m: McpServerConfig): string[] {
  const out: string[] = [];
  const name = m.label.trim() || m.id;
  if (!m.label.trim()) out.push(`MCP 服务 ${m.id}：请填名字`);
  if (!isHttp(m.url)) out.push(`${name}：地址要以 http:// 或 https:// 开头`);
  if (!secretNameOk(m.tokenSecret)) out.push(`${name}：令牌的密钥名不能有空格和斜杠`);
  return out;
}

export function infoSettingsProblems(info: InfoSettings): string[] {
  const out: string[] = [];
  if (info.model && (!info.model.provider.trim() || !info.model.modelId.trim())) out.push("信息搜集模型：请填供应商和模型编号");
  const ids = new Set<string>();
  for (const s of info.searchSources) {
    if (ids.has(s.id)) out.push(`搜索来源编号重复：${s.id}`);
    ids.add(s.id);
    out.push(...searchSourceProblems(s));
  }
  for (const m of info.mcpServers) {
    if (ids.has(m.id)) out.push(`编号重复：${m.id}`);
    ids.add(m.id);
    out.push(...mcpServerProblems(m));
  }
  for (const d of info.allowedDirs) if (!d.trim()) out.push("允许读的目录里有空行");
  return out;
}

/** 已保存的（服务端设置里有、配置一样）才能试搜、列出工具：这两个接口按编号读服务端的设置。 */
export function savedSame<T extends { id: string }>(saved: readonly T[], item: T): boolean {
  const s = saved.find((x) => x.id === item.id);
  return !!s && JSON.stringify(s) === JSON.stringify(item);
}

// ---------- MCP 工具的勾选（m2-spec 4.3 第 4 条） ----------

/**
 * 一行工具：allowed 已勾选、说明没变；changed 说明或 schema 变了（哈希不同），要重新确认；
 * new 没勾选过；missing 勾选过，但这次没列出来。
 */
export type McpToolState = "allowed" | "changed" | "new" | "missing";

export interface McpToolRow {
  name: string;
  state: McpToolState;
  /** 现在列出来的那一份（missing 的为 null）。 */
  listed: McpAllowedTool | null;
  /** 当初勾选的那一份。 */
  confirmed: McpAllowedTool | null;
}

export function mergeMcpTools(allowed: readonly McpAllowedTool[], listed: readonly McpAllowedTool[] | null): McpToolRow[] {
  const rows: McpToolRow[] = [];
  const seen = new Set<string>();
  for (const t of listed ?? []) {
    seen.add(t.name);
    const a = allowed.find((x) => x.name === t.name) ?? null;
    rows.push({ name: t.name, listed: t, confirmed: a, state: a ? (a.hash === t.hash ? "allowed" : "changed") : "new" });
  }
  for (const a of allowed) {
    if (seen.has(a.name)) continue;
    // 还没点"列出工具"时，已勾选的按"已勾选"显示；列过了却没有的，是 missing。
    rows.push({ name: a.name, listed: null, confirmed: a, state: listed === null ? "allowed" : "missing" });
  }
  return rows;
}

/** 勾选或取消：勾选存下现在列出来的那一份（名字、说明、schema、哈希），之后变了就不再提供。 */
export function toggleMcpTool(allowed: readonly McpAllowedTool[], row: McpToolRow, on: boolean): McpAllowedTool[] {
  const rest = allowed.filter((x) => x.name !== row.name);
  if (!on) return rest;
  const tool = row.listed ?? row.confirmed;
  return tool ? [...rest, { name: tool.name, description: tool.description, inputSchema: tool.inputSchema, hash: tool.hash }] : rest;
}

/** 工具自己报的一条提示（MCP 的 annotations）。caution：会改东西的说法（不是只读、可能删改），显示得醒目些。 */
export interface McpToolHint {
  text: string;
  caution: boolean;
}

/** 工具自己报的标题和几个提示（MCP 的 title、annotations，对方自称，只给你参考）。 */
export interface McpToolClaims {
  title: string | null;
  hints: McpToolHint[];
}

/** annotations 里的四个提示，按 [字段, 为 true 时, 为 false 时] 写；第二个布尔值是这句话算不算"会改东西"。 */
const MCP_HINT_TEXT: readonly [key: string, yes: readonly [string, boolean], no: readonly [string, boolean]][] = [
  ["readOnlyHint", ["只读", false], ["不是只读", true]],
  ["destructiveHint", ["可能删改已有的东西", true], ["不会删改已有的东西", false]],
  ["idempotentHint", ["重复调用结果一样", false], ["重复调用结果可能不同", false]],
  ["openWorldHint", ["会访问它自己以外的地方", false], ["只在它自己的范围里", false]],
];

/** 标题是对方给的：截到这么长，免得撑开表格。 */
const MCP_TITLE_MAX_CHARS = 200;

/**
 * 读列出来的工具里对方自称的标题和提示。形状照 McpToolsResponse.tools 的可选字段（server/src/info/mcp/index.ts 的
 * McpListedTool）：顶层的 title，annotations 里的 readOnlyHint、destructiveHint、idempotentHint、openWorldHint。
 * 字段缺了、类型不对的不显示，也不按 MCP 规范的默认值补（缺了就是对方没说）。什么都没有时返回 null。
 */
export function mcpToolClaimsOf(tool: unknown): McpToolClaims | null {
  if (typeof tool !== "object" || tool === null) return null;
  const t = tool as { title?: unknown; annotations?: unknown };
  const ann = typeof t.annotations === "object" && t.annotations !== null ? (t.annotations as Record<string, unknown>) : {};
  const rawTitle = typeof t.title === "string" ? t.title.trim() : "";
  const title = rawTitle ? (rawTitle.length > MCP_TITLE_MAX_CHARS ? `${rawTitle.slice(0, MCP_TITLE_MAX_CHARS)}…` : rawTitle) : null;
  const hints: McpToolHint[] = [];
  for (const [key, yes, no] of MCP_HINT_TEXT) {
    const v = ann[key];
    if (typeof v !== "boolean") continue;
    const [text, caution] = v ? yes : no;
    hints.push({ text, caution });
  }
  return title || hints.length ? { title, hints } : null;
}

export const MCP_STATE_LABEL: Record<McpToolState, string> = {
  allowed: "已勾选",
  changed: "说明变了，要重新确认",
  new: "没勾选",
  missing: "这次没列出来",
};
