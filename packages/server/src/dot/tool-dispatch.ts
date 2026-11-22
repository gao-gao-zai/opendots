// SPDX-License-Identifier: GPL-3.0-or-later
// 共用的工具执行（m5-spec 2.6）：从 runtime.ts 抽出来，pi 的 DotRuntime 和 Dot 的 MCP 服务（外部大脑）共用。
// 名字必须在会话冻结的工具集里，再按身份查工具表、解析参数；改动类工具 prepareToolCommand 后以 actor=dot 提交，
// 命令编号由调用方给（pi：会话 + 消息序号 + 调用序号，D-163；MCP：会话 + 代数 + MCP 会话序号 + 请求编号的散列，m5-spec 2.5）；
// 查询工具走 runReadTool，带"没有变化"的缓存（D-140）。出错的文字一律转义信封标记（m1-spec 3.3）。
import type { CommandBody, CommandOutcome, Dot, DotRole, DotSession } from "@opendots/contracts";
import { readInfoResultText } from "../info/files.ts";
import type { Clock, ReadStore } from "../types.ts";
import type { DotRuntimeDeps } from "./deps.ts";
import { runReadTool, type ReadToolContext } from "./read-tools.ts";
import { MEMO_TOOLS, NO_CHANGE_TEXT, isDotTool, isMutatingTool, prepareToolCommand, toolErrorText, toolResultText } from "./tools.ts";

/** 工具执行要的依赖：读库、时钟、读工作区和文件的几个函数，加一个以 actor=dot 提交命令的函数。 */
export interface DotToolDeps extends Pick<DotRuntimeDeps, "workspaceRead" | "docDiff" | "readTextFile" | "dataDir" | "redactText"> {
  store: ReadStore;
  clock: Pick<Clock, "nowMs">;
  /** 以 actor=dot 提交一条命令。 */
  submit(commandId: string, body: CommandBody): Promise<CommandOutcome>;
}

/** 查询工具的"没有变化"缓存（D-140）：键是工具名加参数，值是读的时候的变化序号。 */
export interface DotToolMemo {
  readonly map: Map<string, number>;
  /** 现在的变化序号：相关的数据变了就加一（DotRuntime.noteChange）。 */
  seq(): number;
}

export interface DotToolDispatchContext {
  deps: DotToolDeps;
  dot: Dot;
  /** 当前会话：编号、信封标记、冻结的工具集。 */
  session: Pick<DotSession, "id" | "nonce" | "tools">;
  /** 调用方的身份。M1 留下的 Dot 没有 role，按专业 Dot。 */
  role: DotRole;
  /** 改动类工具的命令编号；算不出来（找不到调用位置）返回 null，这次不执行。 */
  commandId(): string | null;
  /** 没有就不缓存。 */
  memo: DotToolMemo | null;
  /** 平台的门控（存记忆期间只放行记忆工具、失控计数）：返回文字就不执行，把它当工具结果。pi 在 beforeToolCall 里另外判。 */
  gate?(name: string): string | null;
  /** memory_view 读到了一条记忆（m3-spec 4.6）。 */
  onMemoryUsed?(memoryId: string): void;
}

export interface DotToolOutcome {
  text: string;
  isError: boolean;
}

/** 参数的稳定序列化（键排序，undefined 跳过）："没有变化"缓存的键用。 */
export function stableStringify(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(stableStringify).join(",")}]`;
  if (v && typeof v === "object") {
    const o = v as Record<string, unknown>;
    return `{${Object.keys(o)
      .filter((k) => o[k] !== undefined)
      .sort()
      .map((k) => `${JSON.stringify(k)}:${stableStringify(o[k])}`)
      .join(",")}}`;
  }
  return JSON.stringify(v) ?? "null";
}

function errText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/** 执行一次工具调用（m5-spec 2.6）。不抛错：出错时 isError 为 true，text 是转义过的出错文字。 */
export async function dispatchDotTool(ctx: DotToolDispatchContext, name: string, rawArgs: unknown): Promise<DotToolOutcome> {
  try {
    if (!ctx.session.tools.some((t) => t.name === name)) throw new Error(`没有工具 ${name}`);
    const role = ctx.role;
    if (!isDotTool(role, name)) throw new Error(`没有工具 ${name}`);
    const blocked = ctx.gate?.(name) ?? null;
    if (blocked !== null) return { text: toolErrorText(blocked), isError: true };
    if (isMutatingTool(name)) {
      const commandId = ctx.commandId();
      if (commandId === null) throw new Error("内部错误：找不到这个工具调用的位置，没有执行");
      const d = ctx.deps;
      const { body, redactions, knownSecrets } = prepareToolCommand(name, ctx.dot.id, rawArgs, d.redactText ? { redactText: d.redactText } : {});
      const out = await d.submit(commandId, body);
      if (out.status === "rejected") throw new Error(out.message);
      return { text: toolResultText(name, out.result, body, redactions, knownSecrets), isError: false };
    }
    let text: string;
    const memo = ctx.memo;
    if (memo && MEMO_TOOLS.includes(name)) {
      const key = `${name}\0${stableStringify(rawArgs)}`;
      const seq = memo.seq();
      if (memo.map.get(key) === seq) text = NO_CHANGE_TEXT;
      else {
        text = await runRead(ctx, name, rawArgs);
        memo.map.set(key, seq);
      }
    } else text = await runRead(ctx, name, rawArgs);
    // memory_view 读到了（出错的已经抛出去了）：这一轮记一次使用（m3-spec 4.6）。"没有变化"也算：它在这一轮又用了这条。
    if (name === "memory_view") {
      const memoryId = (rawArgs as { memoryId?: unknown } | null)?.memoryId;
      if (typeof memoryId === "string") ctx.onMemoryUsed?.(memoryId);
    }
    return { text, isError: false };
  } catch (err) {
    return { text: toolErrorText(errText(err)), isError: true };
  }
}

/** 查询工具：转调 read-tools.ts 的 runReadTool；工具表和参数按身份核对（m2-spec 3.1、3.2）。 */
function runRead(ctx: DotToolDispatchContext, name: string, params: unknown): Promise<string> {
  const d = ctx.deps;
  const rctx: ReadToolContext = {
    store: d.store,
    dot: ctx.dot,
    role: ctx.role,
    nonce: ctx.session.nonce,
    nowMs: d.clock.nowMs(),
    sessionId: ctx.session.id,
    workspaceRead: d.workspaceRead,
    docDiff: d.docDiff,
    readTextFile: d.readTextFile,
  };
  const dataDir = d.dataDir;
  if (dataDir !== undefined) rctx.readInfoResult = (infoTaskId) => readInfoResultText(dataDir, infoTaskId);
  return runReadTool(rctx, name, params);
}
