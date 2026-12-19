// SPDX-License-Identifier: GPL-3.0-or-later
import type { AgentEvent } from "@opendots/contracts";
import { toolShape, type ToolShape, type ToolState } from "@opendots/adapter-acp";

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

/**
 * Parse Antigravity HTTP MCP tool names.
 * Antigravity formats connected HTTP MCP tools as `mcp_${serverName}_${toolName}` (single underscore),
 * so matching against configured server names longest-first avoids ambiguity when names contain `_`.
 */
export function parseAntigravityMcpName(
  rawName: string,
  configuredServers: readonly string[],
): { server: string | null; name: string } | null {
  if (!rawName.startsWith("mcp")) return null;
  const sorted = [...configuredServers].sort((a, b) => b.length - a.length);
  for (const server of sorted) {
    const singlePrefix = `mcp_${server}_`;
    if (rawName.startsWith(singlePrefix) && rawName.length > singlePrefix.length) {
      return { server, name: rawName.slice(singlePrefix.length) };
    }
    const doublePrefix = `mcp__${server}__`;
    if (rawName.startsWith(doublePrefix) && rawName.length > doublePrefix.length) {
      return { server, name: rawName.slice(doublePrefix.length) };
    }
  }
  const doubleFallback = /^mcp__(.+?)__(.+)$/.exec(rawName);
  if (doubleFallback) return { server: doubleFallback[1]!, name: doubleFallback[2]! };
  const singleFallback = /^mcp_([^_]+)_(.+)$/.exec(rawName);
  if (singleFallback) return { server: singleFallback[1]!, name: singleFallback[2]! };
  return null;
}

const ANTIGRAVITY_COMMAND_TOOLS = new Set(["run_command", "command_status", "send_command_input"]);
const ANTIGRAVITY_FILE_TOOLS = new Set([
  "write_file",
  "write_to_file",
  "edit_file",
  "replace_file_content",
  "multi_replace_file_content",
  "delete_file",
]);

/** Determine the normalized OpenDots DriverItem shape for an Antigravity tool call. */
export function antigravityToolShape(t: ToolState, configuredServers: readonly string[]): ToolShape {
  const name = t.name ?? t.title ?? "";
  const mcp = parseAntigravityMcpName(name, configuredServers);
  if (mcp) return { type: "tool_call", command: null, files: null, tool: mcp };
  if ((ANTIGRAVITY_COMMAND_TOOLS.has(name) || t.kind === "execute") && isRecord(t.rawInput)) {
    const command = t.rawInput.CommandLine;
    if (typeof command === "string" && command !== "") {
      return { type: "command", command, files: null, tool: null };
    }
  }

  const toolMap: Record<string, "command" | "file_change"> = {};
  for (const name of ANTIGRAVITY_COMMAND_TOOLS) toolMap[name] = "command";
  for (const name of ANTIGRAVITY_FILE_TOOLS) toolMap[name] = "file_change";
  const base = toolShape(t, toolMap);
  if (base.type === "tool_call" && ANTIGRAVITY_FILE_TOOLS.has((t.name ?? t.title ?? "").toLowerCase())) {
    const raw = isRecord(t.rawInput) ? t.rawInput : null;
    const rawPath =
      raw &&
      (["Path", "TargetFile", "AbsolutePath", "path", "file_path", "filePath", "file"]
        .map((k) => raw[k])
        .find((v): v is string => typeof v === "string" && v !== "") ??
        null);
    if (rawPath) {
      return {
        type: "file_change",
        command: null,
        files: [{ path: rawPath, kind: t.kind === "delete" ? "delete" : "update", added: null, removed: null }],
        tool: null,
      };
    }
  }
  if (base.type === "tool_call" && base.tool?.server === null) {
    const mcp = parseAntigravityMcpName(base.tool.name, configuredServers);
    if (mcp) return { type: "tool_call", command: null, files: null, tool: mcp };
  }
  return base;
}

function nonNegInt(v: unknown): number {
  return typeof v === "number" && Number.isFinite(v) && v >= 0 ? Math.round(v) : 0;
}

/** Extract structured token usage from Antigravity `session/prompt` responses into an OpenDots `usage.updated` event. */
export function extractPromptUsageEvent(
  promptResult: unknown,
  turnId: string,
  window: number | null,
): Extract<AgentEvent, { type: "usage.updated" }> | null {
  if (!isRecord(promptResult) || !isRecord(promptResult.usage)) return null;
  const u = promptResult.usage;
  const inputTokens = nonNegInt(u.inputTokens);
  const outputTokens = nonNegInt(u.outputTokens);
  const cacheReadTokens = nonNegInt(u.cachedReadTokens);
  const cacheWriteTokens = nonNegInt(u.cachedWriteTokens);
  const totalTokens = typeof u.totalTokens === "number" && Number.isFinite(u.totalTokens)
    ? Math.round(u.totalTokens)
    : inputTokens + outputTokens + cacheReadTokens + cacheWriteTokens;

  return {
    type: "usage.updated",
    contextTokens: totalTokens,
    isEstimate: false,
    totalTokens,
    window,
    costUsd: null,
    sample: {
      turnId,
      inputTokens,
      cacheReadTokens,
      cacheWriteTokens,
      outputTokens,
    },
  };
}
