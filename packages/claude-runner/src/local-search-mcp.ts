// SPDX-License-Identifier: MIT
// 原生 auto 断网时的进程内搜索入口。只描述/分发工具，路径、禁读与取消由受控执行器重新核对。
import type { SessionOpenParams } from "./protocol.ts";
import type { SdkMcpSdkServerConfig, SdkMcpToolResult, SdkModule, SdkZodSchema } from "./sdk-types.ts";

export const LOCAL_SEARCH_MCP_SERVER = "opendots_local_search";
export const LOCAL_SEARCH_TOOLS = ["Grep", "Glob", "LS"] as const;
export const LOCAL_SEARCH_PERMIT_FIELD = "__opendots_search_permit";
export type LocalSearchTool = typeof LOCAL_SEARCH_TOOLS[number];

export function localSearchToolName(tool: LocalSearchTool): string {
  return `mcp__${LOCAL_SEARCH_MCP_SERVER}__${tool}`;
}

export interface LocalSearchMcpExecutor {
  /** 执行前必须重新校验参数和路径，并在扫描过程中响应取消。 */
  execute(tool: LocalSearchTool, input: Record<string, unknown>, signal?: AbortSignal): Promise<string>;
}

const SUPPORTED_PARAMETERS: Readonly<Record<LocalSearchTool, readonly string[]>> = {
  Grep: ["pattern", "path", "glob", "output_mode", "-i", "head_limit"],
  Glob: ["pattern", "path"],
  LS: ["path"],
};

// 别让 SDK 的 object schema 把历史内置工具参数剥掉后变成另一种搜索；明确回报这些未实现的参数。
const UNSUPPORTED_PARAMETERS: Readonly<Record<LocalSearchTool, readonly string[]>> = {
  Grep: ["-A", "-B", "-C", "context", "-n", "type", "offset", "multiline"],
  Glob: [],
  LS: ["ignore"],
};

const DESCRIPTIONS: Readonly<Record<LocalSearchTool, string>> = {
  Grep: "搜索获准的本地文件内容，递归跳过符号链接、junction 和禁读目录。支持 pattern、path、glob、output_mode（content/files_with_matches/count）、-i、head_limit；平台会检查一次性授权字段。其他参数不支持。",
  Glob: "按 pattern 查找获准的本地文件，递归跳过符号链接、junction 和禁读目录。只支持 pattern、可选 path 和平台的一次性授权字段。",
  LS: "列出获准的本地目录内容，跳过符号链接、junction 和禁读条目。支持可选 path 和平台的一次性授权字段。",
};

function textResult(text: string, isError = false): SdkMcpToolResult {
  return { content: [{ type: "text", text }], ...(isError ? { isError: true } : {}) };
}

function signalOf(extra: unknown): AbortSignal | undefined {
  if (typeof extra !== "object" || extra === null) return undefined;
  const signal = (extra as { signal?: unknown }).signal;
  return signal instanceof AbortSignal ? signal : undefined;
}

/** 每个会话创建一份；SDK 通过现有 stdio 控制通道连接，不开启 HTTP/stdio 子服务。 */
export async function createLocalSearchServer(sdk: SdkModule, p: Pick<SessionOpenParams, "nativeAutoReview" | "network">, executor: LocalSearchMcpExecutor): Promise<SdkMcpSdkServerConfig> {
  if (!p.nativeAutoReview || p.network) throw new Error("受控本地搜索仅用于原生 auto 且未获准联网的会话");
  if (typeof sdk.tool !== "function" || typeof sdk.createSdkMcpServer !== "function" || typeof sdk.loadZod !== "function") {
    throw new Error("Claude SDK 缺少进程内 MCP 搜索接口，请安装完整的 SDK 0.3.326 或更新版本；平台拒绝回退到原生递归搜索");
  }
  const z = await sdk.loadZod();
  const schemas: Record<LocalSearchTool, Record<string, SdkZodSchema>> = {
    Grep: { pattern: z.string(), path: z.string().optional(), glob: z.string().optional(), output_mode: z.enum(["content", "files_with_matches", "count"]).optional(), "-i": z.boolean().optional(), head_limit: z.number().optional(), __opendots_search_permit: z.string().optional() },
    Glob: { pattern: z.string(), path: z.string().optional(), __opendots_search_permit: z.string().optional() },
    LS: { path: z.string().optional(), __opendots_search_permit: z.string().optional() },
  };
  const tools = LOCAL_SEARCH_TOOLS.map((name) => {
    const inputSchema = schemas[name];
    for (const key of UNSUPPORTED_PARAMETERS[name]) inputSchema[key] = z.unknown().optional();
    return sdk.tool!(name, DESCRIPTIONS[name], inputSchema, async (input, extra) => {
      const unsupported = Object.keys(input).filter((key) => key !== LOCAL_SEARCH_PERMIT_FIELD && !SUPPORTED_PARAMETERS[name].includes(key));
      if (unsupported.length) return textResult(`${name} 不支持参数：${unsupported.join("、")}；请只使用工具描述列出的参数`, true);
      try {
        const result = await executor.execute(name, input, signalOf(extra));
        return textResult(result);
      } catch (e) {
        const message = e instanceof Error ? e.message : String(e);
        return textResult(`本地搜索失败：${message.slice(0, 2000)}`, true);
      }
    }, { alwaysLoad: true, annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false } });
  });
  return sdk.createSdkMcpServer({ name: LOCAL_SEARCH_MCP_SERVER, version: "1.0.0", tools, alwaysLoad: true, timeout: 30_000 });
}
