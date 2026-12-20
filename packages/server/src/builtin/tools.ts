// SPDX-License-Identifier: GPL-3.0-or-later
import { guideDescription, guideInput, readGuide } from "../agent-guide/guide.ts";
import { chapters } from "../agent-guide/source.ts";
// 内置轻量助手（P0-C，D-357～D-359）：平台侧工具集构造，按档位开放工具、绑定批准、执行工具宿主 RPC 与直接实现 submit_report。
import { randomBytes } from "node:crypto";
import { mkdir, rename, writeFile } from "node:fs/promises";
import path from "node:path";
import type { AgentTool, AgentToolResult } from "@earendil-works/pi-agent-core";
import type { ToolName } from "@opendots/builtin-toolhost/protocol";
import {
  BuiltinSuggestionAction,
  PRESET_LABEL,
  Report,
  ids as cmdIds,
  type AgentPreset,
  type DriverItem,
  type OutputDelta,
  type RuntimeSandboxStatus,
} from "@opendots/contracts";
import {
  REPORT_TEXT_LIMIT,
  renderReportText,
  reportTextLength,
  truncateReport,
} from "../mcp/report-text.ts";
import { SUBMIT_REPORT_DESCRIPTION, SUBMIT_REPORT_TOOL } from "../mcp/report-server.ts";
import type { Clock, CommandSink, Paths } from "../types.ts";
import type { ManagedToolHost } from "./host-manager.ts";

export interface ToolApprovalResult {
  approved: boolean;
  approvalId?: string;
  reason?: string;
}

export interface BuiltinToolsContext {
  agentId: string;
  generation: number;
  preset: AgentPreset;
  root: string;
  host: ManagedToolHost;
  sink: CommandSink;
  clock: Clock;
  paths: Pick<Paths, "reportsDir">;
  redactText?: (text: string) => string;
  /** 返回当前进行中的轮次编号（用于 item.updated）。 */
  currentTurnId: () => string | null;
  /** args 是稍后交给 callTool 的完整参数，审批和独立审核均绑定它；不得只传路径或截断内容。 */
  requestApproval: (input: {
    tool: ToolName;
    args: Record<string, unknown>;
    title: string;
    body: string;
    itemNativeId: string;
    signal?: AbortSignal;
  }) => Promise<ToolApprovalResult>;
  emitItem: (item: DriverItem) => void;
  emitOutput: (delta: OutputDelta) => void;
  onReportSubmitted: () => void;
  /** 可选：读取平台只读状态摘要（opendots_status 工具）。 */
  beforeToolExecution?: () => Promise<void>;
  getPlatformStatus?: () => Promise<string> | string;
}

const MAX_TOOL_TEXT_CHARS = 64 * 1024;

function errMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function safeName(s: string): string {
  return s.replace(/[^A-Za-z0-9._-]/g, "_");
}

function textResult(text: string, details: Record<string, unknown> = {}): AgentToolResult<Record<string, unknown>> {
  const clipped = text.length > MAX_TOOL_TEXT_CHARS ? `${text.slice(0, MAX_TOOL_TEXT_CHARS)}\n…（输出已截断）` : text;
  return { content: [{ type: "text", text: clipped }], details };
}

function formatSandboxSummary(sandboxed: boolean, status: RuntimeSandboxStatus): string {
  if (sandboxed) return `系统沙箱：已启用（${status.mode}）。`;
  return `没有系统沙箱（${status.reason ?? "当前系统无可用沙箱"}）：这条命令能读写你能读写的任何文件、能联网。`;
}

function approvalPromptFor(
  tool: ToolName,
  args: Record<string, unknown>,
  ctx: Pick<BuiltinToolsContext, "preset" | "root" | "host">,
): { title: string; body: string } {
  const sandboxNote = formatSandboxSummary(ctx.host.sandboxed, ctx.host.sandboxStatus);
  const presetText = `${PRESET_LABEL[ctx.preset]}（${ctx.preset}）`;
  if (tool === "run") {
    const command = typeof args.command === "string" ? args.command : "";
    const cwd = typeof args.cwd === "string" && args.cwd.trim() ? args.cwd : ctx.root;
    const singleLine = command.replace(/\s+/g, " ").trim();
    const shortCmd = singleLine.length > 80 ? `${singleLine.slice(0, 77)}...` : singleLine;
    return {
      title: `允许轻量助手执行命令：${shortCmd || "(空命令)"}`,
      body: [
        `命令：${command}`,
        `目录：${cwd}`,
        `档位：${presetText}`,
        sandboxNote,
      ].join("\n"),
    };
  }
  if (tool === "patch") {
    return {
      title: "允许轻量助手应用多文件 patch",
      body: [`工具：patch`, `根目录：${ctx.root}`, `档位：${presetText}`, sandboxNote, "修改内容：", typeof args.patch === "string" ? args.patch : ""].join("\n"),
    };
  }
  const targetPath = typeof args.path === "string" ? args.path : "";
  return {
    title: `允许轻量助手${tool === "write" ? "写入" : "编辑"}文件：${targetPath || "(未指定)"}`,
    body: [
      `工具：${tool}`,
      `路径：${targetPath}`,
      `根目录：${ctx.root}`,
      `档位：${presetText}`,
      sandboxNote,
    ].join("\n"),
  };
}

function formatToolHostOutput(tool: ToolName, result: unknown, redact: (s: string) => string): { text: string; itemOutput: string | null; exitCode: number | null; filePath: string | null; files?: DriverItem["files"] } {
  if (tool === "read" && result && typeof result === "object") {
    const r = result as { path?: string; text?: string; startLine?: number; nextLine?: number | null; truncated?: boolean };
    const header = `文件：${r.path ?? ""}（从第 ${r.startLine ?? 1} 行起${r.truncated ? `，已截断，下一行 ${r.nextLine ?? "未知"}` : ""}）`;
    const body = redact(r.text ?? "");
    return { text: `${header}\n${body}`, itemOutput: null, exitCode: null, filePath: r.path ?? null };
  }
  if (tool === "run" && result && typeof result === "object") {
    const r = result as {
      exitCode?: number | null;
      signal?: string | null;
      reason?: string;
      output?: string;
      outputFile?: string;
      persistedOutputFile?: string;
      outputBytes?: number;
      truncated?: boolean;
    };
    const out = redact(r.output ?? "");
    const statusLine = `exitCode=${r.exitCode ?? "null"}${r.signal ? ` signal=${r.signal}` : ""} reason=${r.reason ?? "completed"}${r.truncated ? ` truncated=true outputBytes=${r.outputBytes ?? 0}` : ""}`;
    const note = r.outputFile ? `\n完整输出文件：${r.outputFile}${r.persistedOutputFile ? `\n已写入受管结果目录：${r.persistedOutputFile}` : ""}` : "";
    return {
      text: `${statusLine}${note}${out ? `\n\n${out}` : ""}`,
      itemOutput: out,
      exitCode: typeof r.exitCode === "number" ? r.exitCode : null,
      filePath: null,
    };
  }
  if ((tool === "write" || tool === "edit") && result && typeof result === "object") {
    const r = result as { path?: string; bytes?: number; diff?: string; diffTruncated?: boolean; kind?: "add" | "update" };
    const text = redact(`文件：${r.path ?? ""}（${r.bytes ?? 0} 字节）${r.diffTruncated ? "，diff 已截断" : ""}\n${r.diff ?? ""}`);
    return {
      text,
      itemOutput: text,
      exitCode: null,
      filePath: r.path ?? null,
      files: r.path ? [{ path: r.path, kind: r.kind ?? (tool === "write" ? "add" : "update"), added: null, removed: null }] : null,
    };
  }
  if (tool === "patch" && result && typeof result === "object") {
    const r = result as { files?: Array<{ path: string; kind: "add" | "update" | "delete"; diff?: string; diffTruncated?: boolean }> };
    const files = r.files ?? [];
    const text = redact(files.map(file => `文件：${file.path}（${file.kind}${file.diffTruncated ? "，diff 已截断" : ""}）\n${file.diff ?? ""}`).join("\n"));
    return { text, itemOutput: text, exitCode: null, filePath: null, files: files.map(file => ({ path: file.path, kind: file.kind, added: null, removed: null })) };
  }
  return {
    text: redact(JSON.stringify(result, null, 2)),
    itemOutput: null,
    exitCode: null,
    filePath: null,
  };
}

/** 按档位构造轻量助手的平台工具列表（D-147 第 1 类平台强制：模型不能修改工具集）。 */
export function createBuiltinTools(ctx: BuiltinToolsContext): AgentTool<any>[] {
  const redact = ctx.redactText ?? ((s: string) => s);
  let itemSeq = 0;
  let reportSeq = 0;

  const nextItemId = (toolCallId: string): { id: string; nativeId: string } => {
    const nativeId = toolCallId || `call_${++itemSeq}`;
    return { id: `itm:builtin:${ctx.agentId}:${ctx.generation}:${nativeId}`, nativeId };
  };

  const executeHostTool = async (
    tool: ToolName,
    toolCallId: string,
    rawArgs: Record<string, unknown>,
    signal?: AbortSignal,
  ): Promise<AgentToolResult<Record<string, unknown>>> => {
    const args: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(rawArgs ?? {})) {
      if (k !== "approved" && v !== undefined) args[k] = v;
    }

    const { id: itemId, nativeId } = nextItemId(toolCallId);
    const isCommand = tool === "run";
    const isFileChange = tool === "write" || tool === "edit" || tool === "patch";
    const commandStr = isCommand && typeof args.command === "string" ? args.command : null;
    const cwdStr = isCommand && typeof args.cwd === "string" ? args.cwd : isCommand ? ctx.root : null;
    const targetPath = typeof args.path === "string" ? args.path : null;

    const baseItem = (): DriverItem => ({
      id: itemId,
      nativeId,
      type: isCommand ? "command" : isFileChange ? "file_change" : "tool_call",
      status: "in_progress",
      text: null,
      command: commandStr,
      cwd: cwdStr,
      exitCode: null,
      output: null,
      files: isFileChange && targetPath ? [{ path: targetPath, kind: tool === "write" ? "add" : "update", added: null, removed: null }] : null,
      requestId: null,
      tool: isCommand || isFileChange ? null : { server: "builtin_toolhost", name: tool },
    });

    ctx.emitItem(baseItem());

    try {
      // Hard denies are resolved without asking a reviewer to override them.
      await ctx.host.checkTool(tool, args, { signal });
    } catch (err) {
      const msg = redact(errMessage(err));
      ctx.emitItem({ ...baseItem(), status: "failed", text: msg });
      throw new Error(msg);
    }

    let approvalId: string | undefined;
    if (ctx.host.needsApproval(tool)) {
      const prompt = approvalPromptFor(tool, args, ctx);
      const decision = await ctx.requestApproval({
        tool,
        args,
        title: prompt.title,
        body: prompt.body,
        itemNativeId: nativeId,
        signal,
      });
      if (!decision.approved || !decision.approvalId) {
        const msg = decision.reason ?? `用户拒绝了 ${tool} 工具调用`;
        ctx.emitItem({
          ...baseItem(),
          status: "declined",
          text: msg,
        });
        throw new Error(msg);
      }
      approvalId = decision.approvalId;
    }

    try {
      await ctx.beforeToolExecution?.();
      const raw = await ctx.host.callTool(tool, args, { approvalId, signal });
      const formatted = formatToolHostOutput(tool, raw, redact);
      if (isCommand && formatted.itemOutput) {
        ctx.emitOutput({ itemId, kind: "command_output", chunk: formatted.itemOutput });
      }
      ctx.emitItem({
        ...baseItem(),
        status: "completed",
        exitCode: formatted.exitCode,
        output: isCommand || isFileChange ? formatted.itemOutput : null,
        files: formatted.files ?? (isFileChange && (formatted.filePath ?? targetPath)
          ? [{ path: formatted.filePath ?? targetPath!, kind: tool === "write" ? "add" : "update", added: null, removed: null }]
          : null),
      });
      return textResult(formatted.text, { tool, ok: true });
    } catch (err) {
      const msg = redact(errMessage(err));
      ctx.emitItem({
        ...baseItem(),
        status: "failed",
        text: msg,
      });
      throw new Error(msg);
    }
  };

  const tools: AgentTool<any>[] = [
    {
      name: "read",
      label: "读文件",
      description: "读取文本文件（按行分页，单次上限 64 KB，二进制文件会被拒绝）。path 相对于工作根目录。",
      parameters: {
        type: "object",
        properties: {
          path: { type: "string", description: "文件路径（相对工作根目录或允许的绝对路径）" },
          startLine: { type: "integer", minimum: 1, maximum: 1_000_000, description: "起始行号，从 1 开始，默认 1" },
          maxLines: { type: "integer", minimum: 1, maximum: 2000, description: "最多读取行数，默认 200" },
        },
        required: ["path"],
      },
      execute: (id: string, params: Record<string, unknown>, signal?: AbortSignal) =>
        executeHostTool("read", id, params, signal),
    },
    {
      name: "list",
      label: "列目录",
      description: "列出目录中的文件和子目录（带深度与条数上限）。",
      parameters: {
        type: "object",
        properties: {
          path: { type: "string", description: "要列出的目录，默认 '.'" },
          depth: { type: "integer", minimum: 1, maximum: 16, description: "递归深度，默认 1，最多 16" },
          limit: { type: "integer", minimum: 1, maximum: 1000, description: "最多返回条目数，默认 200" },
        },
      },
      execute: (id: string, params: Record<string, unknown>, signal?: AbortSignal) =>
        executeHostTool("list", id, params, signal),
    },
    {
      name: "find",
      label: "查找文件",
      description: "按工作区相对 glob 查找文件，遵守禁读范围；跳过符号链接和 junction。默认排除隐藏文件并遵守 .gitignore。",
      parameters: {
        type: "object",
        properties: {
          pattern: { type: "string", description: "glob，例如 **/*.ts，默认 **/*" },
          path: { type: "string", description: "搜索目录，默认 '.'" },
          include: { type: "array", items: { type: "string" }, description: "允许的相对 glob" },
          exclude: { type: "array", items: { type: "string" }, description: "排除的相对 glob" },
          hidden: { type: "boolean", description: "包含隐藏文件，默认 false" },
          gitignore: { type: "boolean", description: "遵守 .gitignore，默认 true" },
          depth: { type: "integer", minimum: 1, maximum: 16 },
          limit: { type: "integer", minimum: 1, maximum: 1000 },
        },
      },
      execute: (id: string, params: Record<string, unknown>, signal?: AbortSignal) => executeHostTool("find", id, params, signal),
    },
    {
      name: "grep",
      label: "正则搜索",
      description: "在文件或目录中按 JavaScript 正则搜索匹配行（带文件数、命中数和超时上限）。",
      parameters: {
        type: "object",
        properties: {
          pattern: { type: "string", description: "JavaScript 正则表达式（最长 512 字符）" },
          path: { type: "string", description: "搜索的文件或目录，默认 '.'" },
          flags: { type: "string", description: "可选正则标志，仅支持 i、m、u 的无重复组合" },
          depth: { type: "integer", minimum: 1, maximum: 16, description: "目录遍历深度，默认 8" },
          maxFiles: { type: "integer", minimum: 1, maximum: 1000, description: "最多扫描文件数，默认 200" },
          maxMatches: { type: "integer", minimum: 1, maximum: 1000, description: "最多返回命中数，默认 100" },
          literal: { type: "boolean", description: "将 pattern 作为普通文本，默认 false" },
          contextLines: { type: "integer", minimum: 0, maximum: 5, description: "每条命中的前后上下文行数，默认 0" },
          include: { type: "array", items: { type: "string" }, description: "允许的相对 glob" },
          exclude: { type: "array", items: { type: "string" }, description: "排除的相对 glob" },
          hidden: { type: "boolean", description: "包含隐藏文件，默认 false" },
          gitignore: { type: "boolean", description: "遵守 .gitignore，默认 true" },
        },
        required: ["pattern"],
      },
      execute: (id: string, params: Record<string, unknown>, signal?: AbortSignal) =>
        executeHostTool("grep", id, params, signal),
    },
  ];

  if (ctx.preset !== "read_only") {
    tools.push(
      {
        name: "edit",
        label: "精确编辑",
        description: "对已有文本文件做精确替换；支持 oldText/newText 或 edits 批量编辑。所有匹配基于原文且必须唯一、不重叠；保留 BOM 和原行尾，返回 diff。修改前先 read。",
        parameters: {
          type: "object",
          properties: {
            path: { type: "string", description: "目标文件路径" },
            oldText: { type: "string", description: "要替换的原始精确文本（必须非空且唯一命中）" },
            newText: { type: "string", description: "替换后的新文本" },
            edits: { type: "array", minItems: 1, maxItems: 100, items: { type: "object", properties: { oldText: { type: "string" }, newText: { type: "string" } }, required: ["oldText", "newText"], additionalProperties: false }, description: "批量编辑，不能和顶层 oldText/newText 混用" },
          },
          required: ["path"],
        },
        execute: (id: string, params: Record<string, unknown>, signal?: AbortSignal) =>
          executeHostTool("edit", id, params, signal),
      },
      {
        name: "patch",
        label: "多文件修改",
        description: "应用 *** Begin Patch / *** End Patch 格式的多文件 Add/Update/Delete（Update 可带 Move to）。先全量预检、每文件原子写；不保证跨文件原子性。最多32个文件；Windows 私有工作副本仅支持 Add/Update，删除或移动整批拒绝。",
        parameters: { type: "object", properties: { patch: { type: "string", description: "完整 patch；路径必须相对工作区并用 / 分隔。Update 用 @@ 区块，原行以空格或 - 开头，新行以 + 开头。" } }, required: ["patch"] },
        execute: (id: string, params: Record<string, unknown>, signal?: AbortSignal) => executeHostTool("patch", id, params, signal),
      },
      {
        name: "write",
        label: "写入文件",
        description: "新建或完整覆盖写入文本文件（单文件上限 1 MB，采用原子写）。优先用 edit 做局部修改。",
        parameters: {
          type: "object",
          properties: {
            path: { type: "string", description: "目标文件路径（父目录必须已存在）" },
            content: { type: "string", description: "完整 UTF-8 文本内容" },
          },
          required: ["path", "content"],
        },
        execute: (id: string, params: Record<string, unknown>, signal?: AbortSignal) =>
          executeHostTool("write", id, params, signal),
      },
    );
  }

  tools.push({
    name: "run",
    label: "执行命令",
    description: "在工具宿主中执行一条短命令（默认超时 120 秒，最高 600 秒；标准输入关闭；后台子进程会在结束时被清理）。",
    parameters: {
      type: "object",
      properties: {
        command: { type: "string", description: "要执行的命令行" },
        cwd: { type: "string", description: "工作目录（默认工作根目录）" },
        timeoutMs: { type: "integer", minimum: 1, maximum: 600_000, description: "超时毫秒数（1～600000，默认 120000）" },
      },
      required: ["command"],
    },
    execute: (id: string, params: Record<string, unknown>, signal?: AbortSignal) =>
      executeHostTool("run", id, params, signal),
  });

  if (ctx.getPlatformStatus) {
    const getStatus = ctx.getPlatformStatus;
    tools.push({
      name: "opendots_status",
      label: "平台状态",
      description: "只读查看 OpenDots 当前版本、各运行时条目的检测状态、沙箱情况与本会话档位（不含密钥、令牌或其他 Dot 的消息）。",
      parameters: {
        type: "object",
        properties: {},
      },
      execute: async (id: string) => {
        const { id: itemId, nativeId } = nextItemId(id);
        const item: DriverItem = {
          id: itemId,
          nativeId,
          type: "tool_call",
          status: "in_progress",
          text: null,
          command: null,
          cwd: null,
          exitCode: null,
          output: null,
          files: null,
          requestId: null,
          tool: { server: "opendots_builtin", name: "opendots_status" },
        };
        ctx.emitItem(item);
        try {
          const text = redact(await getStatus());
          ctx.emitItem({ ...item, status: "completed" });
          return textResult(text, { tool: "opendots_status", ok: true });
        } catch (err) {
          const msg = redact(errMessage(err));
          ctx.emitItem({ ...item, status: "failed", text: msg });
          throw new Error(msg);
        }
      },
    });
  }

  tools.push({
    name: "opendots_suggest", label: "建议平台操作",
    description: "向用户收件箱提交建议，最多三条待处理。动作仅支持重新检测运行时、打开运行时或设置（可预填显示名）；必须由用户点击。密钥、机器登记、权限、费用只给说明并用 none。不会直接执行或保存设置。",
    parameters: {
      type: "object", properties: {
        title: { type: "string", maxLength: 200 }, reason: { type: "string", maxLength: 4000 },
        action: { type: "object", properties: {
          type: { type: "string", enum: ["none", "reprobe", "open_runtime", "open_settings"] },
          runtimeId: { type: "string" }, prefill: { type: "object", properties: { name: { type: "string", maxLength: 80 } }, additionalProperties: false },
        }, required: ["type"], additionalProperties: false },
      }, required: ["title", "reason", "action"], additionalProperties: false,
    },
    execute: async (id: string, params: Record<string, unknown>) => {
      const action = BuiltinSuggestionAction.parse(params.action);
      if (typeof params.title !== "string" || typeof params.reason !== "string") throw new Error("请提供建议标题和理由");
      const out = await ctx.sink.submit({
        commandId: cmdIds.mcp(ctx.agentId, ctx.generation, "suggest:" + id), actor: "mcp", issuedAt: ctx.clock.now(),
        body: { type: "builtin.suggest", payload: { agentId: ctx.agentId, generation: ctx.generation, title: redact(params.title), reason: redact(params.reason), action } },
      });
      if (out.status === "rejected") throw new Error(redact(out.message));
      return textResult("建议已进入用户收件箱，等待用户决定；没有执行操作或保存设置。", { ok: true });
    },
  });

  tools.push({
    name: "read_guide", label: "查阅 OpenDots 手册", description: guideDescription,
    parameters: {
      type: "object", properties: {
        chapter: { type: "string", enum: [...chapters] },
        query: { type: "string", maxLength: 80 },
        offset: { type: "integer", minimum: 0 },
      }, additionalProperties: false,
    },
    execute: async (_id: string, params: Record<string, unknown>) =>
      textResult(readGuide(guideInput.parse(params)), { ok: true }),
  });

  // 直接在平台内实现 submit_report（Spec 4.4、D-357），不经过 HTTP MCP
  tools.push({
    name: SUBMIT_REPORT_TOOL,
    label: "提交汇报",
    description: SUBMIT_REPORT_DESCRIPTION,
    parameters: {
      type: "object",
      properties: {
        status: { type: "string", enum: ["done", "partial", "blocked", "failed"], description: "状态：done 完成、partial 部分完成、blocked 被卡住、failed 失败" },
        summary: { type: "string", description: "做了什么" },
        changes: { type: "string", description: "改动在哪里：分支、文件" },
        openIssues: { type: "string", description: "遗留问题" },
        decisionsNeeded: { type: "string", description: "需要别人决定的事" },
      },
      required: ["status", "summary"],
    },
    execute: async (id: string, params: Record<string, unknown>) => {
      const { id: itemId, nativeId } = nextItemId(id);
      const item: DriverItem = {
        id: itemId,
        nativeId,
        type: "tool_call",
        status: "in_progress",
        text: null,
        command: null,
        cwd: null,
        exitCode: null,
        output: null,
        files: null,
        requestId: null,
        tool: { server: "opendots_builtin", name: SUBMIT_REPORT_TOOL },
      };
      ctx.emitItem(item);
      try {
        const parsed = Report.parse(params);
        const msg = await submitBuiltinReport({
          agentId: ctx.agentId,
          generation: ctx.generation,
          requestSeq: `builtin-${++reportSeq}`,
          report: parsed,
          sink: ctx.sink,
          clock: ctx.clock,
          paths: ctx.paths,
          redactText: ctx.redactText,
        });
        ctx.onReportSubmitted();
        ctx.emitItem({ ...item, status: "completed", text: msg });
        return textResult(msg, { tool: SUBMIT_REPORT_TOOL, ok: true });
      } catch (err) {
        const msg = redact(errMessage(err));
        ctx.emitItem({ ...item, status: "failed", text: msg });
        throw new Error(msg);
      }
    },
  });

  return tools;
}

/** 平台直接提交 agent.report.submit（供 submit_report 工具与上下文满/超限自动汇报共用）。 */
export async function submitBuiltinReport(input: {
  agentId: string;
  generation: number;
  requestSeq: string;
  report: Report;
  sink: CommandSink;
  clock: Clock;
  paths: Pick<Paths, "reportsDir">;
  redactText?: (text: string) => string;
}): Promise<string> {
  const commandId = cmdIds.mcp(input.agentId, input.generation, input.requestSeq);
  const submittedAt = input.clock.now();
  let report = input.report;
  let fullTextFile: string | null = null;
  const length = reportTextLength(input.report);
  if (length > REPORT_TEXT_LIMIT) {
    const dir = path.join(input.paths.reportsDir, safeName(input.agentId));
    await mkdir(dir, { recursive: true });
    const file = path.join(dir, `g${input.generation}-${safeName(input.requestSeq)}.md`);
    const tmp = `${file}.${randomBytes(4).toString("hex")}.tmp`;
    const rendered = renderReportText(input.report, { agentId: input.agentId, generation: input.generation, submittedAt });
    await writeFile(tmp, input.redactText ? input.redactText(rendered) : rendered, "utf8");
    await rename(tmp, file);
    fullTextFile = file;
    report = truncateReport(input.report);
  }
  const outcome = await input.sink.submit({
    commandId,
    actor: "mcp",
    issuedAt: submittedAt,
    body: {
      type: "agent.report.submit",
      payload: {
        agentId: input.agentId,
        generation: input.generation,
        report,
        fullTextFile,
      },
    },
  });
  if (outcome.status === "rejected") {
    throw new Error(`汇报没有被接受：${outcome.message}`);
  }
  const note = fullTextFile ? `全文 ${length} 字已另存，对方会先看到前面一部分。` : "";
  return `汇报已记录。${note}`;
}
