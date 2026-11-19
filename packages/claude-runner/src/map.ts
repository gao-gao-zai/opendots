// SPDX-License-Identifier: MIT
// SDK 消息 → 统一事件（m4-spec 5.4、5.8，claude 验证 7.2 的表）。只管条目、输出、用量和额度；
// 轮次的开始和结束由 turns.ts 决定。这里没有 I/O，夹具测试直接喂录下的消息。
import type {
  RunnerAgentEvent,
  RunnerDriverItem,
  RunnerFileChange,
  RunnerItemStatus,
  RunnerItemType,
  RunnerOutputDelta,
  RunnerTurnFailureKind,
} from "./protocol.ts";
import type {
  SdkAssistantMessage,
  SdkContentBlock,
  SdkMessage,
  SdkRateLimitEvent,
  SdkRateLimitInfo,
  SdkResultMessage,
  SdkStreamEvent,
  SdkUserMessageOut,
} from "./sdk-types.ts";

export interface MapperContext {
  agentId: string;
  generation: number;
  cwd: string;
}

export interface MapOutput {
  events: RunnerAgentEvent[];
  outputs: RunnerOutputDelta[];
}

type UsageEvent = Extract<RunnerAgentEvent, { type: "usage.updated" }>;

/** 命令类工具。 */
const COMMAND_TOOLS: ReadonlySet<string> = new Set(["Bash"]);
/** 改文件的工具。 */
const FILE_TOOLS: ReadonlySet<string> = new Set(["Edit", "Write", "NotebookEdit", "MultiEdit"]);
export const SUBAGENT_RUNNING_TEXT = "子 Agent 进行中";

interface ToolRecord {
  name: string;
  input: Record<string, unknown>;
  item: RunnerDriverItem;
  done: boolean;
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function str(v: unknown): string | null {
  return typeof v === "string" ? v : null;
}

function num(v: unknown): number {
  return typeof v === "number" && Number.isFinite(v) ? v : 0;
}

/** 文本的行数；末尾的换行不算新的一行。 */
export function countLines(text: string): number {
  if (text === "") return 0;
  const n = text.split("\n").length;
  return text.endsWith("\n") ? n - 1 : n;
}

/** structuredPatch 里增删的行数。 */
export function countPatch(patch: unknown): { added: number; removed: number } | null {
  if (!Array.isArray(patch)) return null;
  let added = 0;
  let removed = 0;
  for (const h of patch) {
    if (!isRecord(h) || !Array.isArray(h.lines)) continue;
    for (const l of h.lines) {
      if (typeof l !== "string") continue;
      if (l.startsWith("+")) added++;
      else if (l.startsWith("-")) removed++;
    }
  }
  return { added, removed };
}

/** tool_result 的文字内容。 */
export function toolResultText(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .map((c) => (isRecord(c) && c.type === "text" && typeof c.text === "string" ? c.text : ""))
    .filter((t) => t !== "")
    .join("\n");
}

/** "Exit code 3" 开头的出错结果里的退出码。 */
export function exitCodeOf(text: string): number | null {
  const m = /^(?:Error: )?Exit code (-?\d+)/.exec(text);
  return m ? Number(m[1]) : null;
}

function epochToIso(sec: number): string {
  // SDK 的 resetsAt 是 Unix 秒；万一给的是毫秒也认。
  return new Date(sec > 1e12 ? sec : sec * 1000).toISOString();
}

export class SdkMapper {
  private readonly ctx: MapperContext;
  /** 主线程当前流式消息的编号（message_start 里来）。 */
  private streamMsg: string | null = null;
  private readonly openBlocks = new Map<number, string>();
  /** 每个消息编号已经出现过几个内容块（assistant 消息一块一条）。 */
  private readonly blockCount = new Map<string, number>();
  private readonly usageSeen = new Set<string>();
  private readonly tools = new Map<string, ToolRecord>();
  private readonly denied = new Set<string>();
  private readonly subagentMarked = new Set<string>();
  private syntheticCount = 0;

  contextTokens: number | null = null;
  isEstimate = false;
  totalTokens: number | null = null;
  window: number | null = null;
  costUsd: number | null = null;
  /** 这一段 CLI 轮次里最近一条出错的 assistant 消息（authentication_failed 等）。 */
  lastError: { code: string; text: string } | null = null;
  /** 最近一次 rate_limit_event（订阅登录才有）。 */
  lastRateLimit: SdkRateLimitInfo | null = null;
  /** 正在压缩：条目原生编号和所在轮次。 */
  private compaction: { nativeId: string; turnId: string | null } | null = null;

  constructor(ctx: MapperContext) {
    this.ctx = ctx;
  }

  itemId(nativeId: string): string {
    return `itm:claude:${this.ctx.agentId}:${nativeId}`;
  }

  private item(nativeId: string, type: RunnerItemType, status: RunnerItemStatus, fields: Partial<RunnerDriverItem> = {}): RunnerDriverItem {
    return {
      id: this.itemId(nativeId),
      nativeId,
      type,
      status,
      text: null,
      command: null,
      cwd: null,
      exitCode: null,
      output: null,
      files: null,
      requestId: null,
      ...fields,
    };
  }

  private ev(turnId: string | null, item: RunnerDriverItem): RunnerAgentEvent {
    return { type: "item.updated", turnId, item };
  }

  /** canUseTool 拒绝过的工具调用，结果按 declined 记。 */
  noteDenied(toolUseId: string): void {
    this.denied.add(toolUseId);
  }

  /** 推入的消息（开新一轮、插话）记成 user_message 条目，原生编号就是 uuid。 */
  userMessage(turnId: string | null, uuid: string, text: string): RunnerAgentEvent {
    return this.ev(turnId, this.item(uuid, "user_message", "completed", { text }));
  }

  /** 平台自己记的说明，没有原生编号，按代次和计数编一个。 */
  notice(turnId: string | null, text: string, type: "notice" | "error" = "notice"): RunnerAgentEvent {
    const nativeId = `od-${type}-g${this.ctx.generation}-${++this.syntheticCount}`;
    return this.ev(turnId, this.item(nativeId, type, type === "error" ? "failed" : "completed", { text }));
  }

  /** session.compact 推入 `/compact` 时调用：先记一个进行中的压缩条目。 */
  startCompaction(turnId: string | null, uuid: string): RunnerAgentEvent {
    const nativeId = `compact-${uuid}`;
    this.compaction = { nativeId, turnId };
    return this.ev(turnId, this.item(nativeId, "compaction", "in_progress", { text: "正在压缩上下文" }));
  }

  private finishCompaction(status: "completed" | "failed", text: string): RunnerAgentEvent[] {
    const c = this.compaction;
    if (!c) return [];
    this.compaction = null;
    return [this.ev(c.turnId, this.item(c.nativeId, "compaction", status, { text }))];
  }

  usageEvent(): UsageEvent {
    return {
      type: "usage.updated",
      contextTokens: this.contextTokens,
      isEstimate: this.isEstimate,
      totalTokens: this.totalTokens,
      window: this.window,
      costUsd: this.costUsd,
    };
  }

  /** 一条 SDK 消息 → 事件和流式输出。`turnId` 是它所属的核心轮次（没有为 null）。 */
  map(msg: SdkMessage, turnId: string | null): MapOutput {
    const out: MapOutput = { events: [], outputs: [] };
    const parent = (msg as { parent_tool_use_id?: unknown }).parent_tool_use_id;
    if (typeof parent === "string" && parent !== "") {
      // 子 Agent 的内部过程不出条目，只给父工具调用条目加一行（m4-spec 5.8）。
      this.markSubagent(parent, turnId, out);
      return out;
    }
    switch (msg.type) {
      case "stream_event":
        this.onStream(msg as SdkStreamEvent, turnId, out);
        break;
      case "assistant":
        this.onAssistant(msg as SdkAssistantMessage, turnId, out);
        break;
      case "user":
        this.onUser(msg as SdkUserMessageOut, turnId, out);
        break;
      case "result":
        this.onResult(msg as SdkResultMessage, out);
        break;
      case "system":
        this.onSystem(msg, turnId, out);
        break;
      case "rate_limit_event":
        this.onRateLimit(msg as SdkRateLimitEvent, out);
        break;
      default:
        break;
    }
    return out;
  }

  private markSubagent(parent: string, turnId: string | null, out: MapOutput): void {
    const rec = this.tools.get(parent);
    if (!rec || rec.done || this.subagentMarked.has(parent)) return;
    this.subagentMarked.add(parent);
    const base = rec.item.text ? `${rec.item.text}\n` : "";
    rec.item = { ...rec.item, text: `${base}${SUBAGENT_RUNNING_TEXT}` };
    out.events.push(this.ev(turnId, rec.item));
  }

  private onStream(m: SdkStreamEvent, turnId: string | null, out: MapOutput): void {
    const e = m.event;
    switch (e.type) {
      case "message_start":
        this.streamMsg = e.message?.id ?? null;
        this.openBlocks.clear();
        return;
      case "content_block_start": {
        if (this.streamMsg === null || e.index === undefined || !e.content_block) return;
        const t = e.content_block.type;
        if (t !== "text" && t !== "thinking") return;
        const nativeId = `${this.streamMsg}:${e.index}`;
        this.openBlocks.set(e.index, nativeId);
        out.events.push(this.ev(turnId, this.item(nativeId, t === "text" ? "assistant_message" : "reasoning", "in_progress")));
        return;
      }
      case "content_block_delta": {
        if (e.index === undefined || !e.delta) return;
        const nativeId = this.openBlocks.get(e.index);
        if (!nativeId) return;
        if (e.delta.type === "text_delta" && e.delta.text) out.outputs.push({ itemId: this.itemId(nativeId), kind: "assistant_text", chunk: e.delta.text });
        else if (e.delta.type === "thinking_delta" && e.delta.thinking) out.outputs.push({ itemId: this.itemId(nativeId), kind: "reasoning", chunk: e.delta.thinking });
        return;
      }
      default:
        return;
    }
  }

  private onAssistant(m: SdkAssistantMessage, turnId: string | null, out: MapOutput): void {
    const msgId = m.message.id;
    if (m.error) {
      // 接口出错时 CLI 合成的消息：记成 error 条目，留着给这一轮的结束原因用。
      const text = m.message.content.map((b) => (b.type === "text" ? (b.text ?? "") : "")).join("\n").trim() || `Claude 接口出错（${m.error}）`;
      this.lastError = { code: m.error, text };
      out.events.push(this.ev(turnId, this.item(`${msgId}:error`, "error", "failed", { text })));
      return;
    }
    this.onUsage(m, out);
    for (const block of m.message.content) {
      const idx = this.blockCount.get(msgId) ?? 0;
      this.blockCount.set(msgId, idx + 1);
      this.onBlock(msgId, idx, block, turnId, out);
    }
  }

  private onUsage(m: SdkAssistantMessage, out: MapOutput): void {
    const u = m.message.usage;
    if (!u || this.usageSeen.has(m.message.id)) return;
    this.usageSeen.add(m.message.id);
    const ctx = num(u.input_tokens) + num(u.cache_creation_input_tokens) + num(u.cache_read_input_tokens) + num(u.output_tokens);
    if (ctx <= 0) return;
    this.contextTokens = ctx;
    this.isEstimate = false;
    out.events.push(this.usageEvent());
  }

  private onBlock(msgId: string, idx: number, b: SdkContentBlock, turnId: string | null, out: MapOutput): void {
    switch (b.type) {
      case "text": {
        const text = b.text ?? "";
        if (text === "") return;
        out.events.push(this.ev(turnId, this.item(`${msgId}:${idx}`, "assistant_message", "completed", { text })));
        return;
      }
      case "thinking": {
        const text = b.thinking ?? "";
        if (text === "") return;
        out.events.push(this.ev(turnId, this.item(`${msgId}:${idx}`, "reasoning", "completed", { text })));
        return;
      }
      case "tool_use": {
        if (!b.id || !b.name) return;
        const input = isRecord(b.input) ? b.input : {};
        const item = this.toolStartItem(b.id, b.name, input);
        this.tools.set(b.id, { name: b.name, input, item, done: false });
        out.events.push(this.ev(turnId, item));
        return;
      }
      default:
        return;
    }
  }

  private toolStartItem(id: string, name: string, input: Record<string, unknown>): RunnerDriverItem {
    if (COMMAND_TOOLS.has(name)) {
      return this.item(id, "command", "in_progress", { command: str(input.command) ?? "", cwd: this.ctx.cwd });
    }
    if (FILE_TOOLS.has(name)) {
      const p = str(input.file_path) ?? str(input.notebook_path);
      return this.item(id, "file_change", "in_progress", { files: p ? [{ path: p, kind: "update", added: null, removed: null }] : [] });
    }
    const mcp = /^mcp__(.+?)__(.+)$/.exec(name);
    if (mcp) {
      return this.item(id, "tool_call", "in_progress", { text: `调用 MCP 工具 ${mcp[1]}.${mcp[2]}`, tool: { server: mcp[1]!, name: mcp[2]! } });
    }
    const detail = str(input.file_path) ?? str(input.url) ?? str(input.query) ?? str(input.description) ?? str(input.pattern);
    return this.item(id, "tool_call", "in_progress", { text: detail ? `调用工具 ${name}：${detail}` : `调用工具 ${name}`, tool: { server: null, name } });
  }

  private onUser(m: SdkUserMessageOut, turnId: string | null, out: MapOutput): void {
    if (m.isReplay || m.isSynthetic) return;
    const content = m.message.content;
    if (!Array.isArray(content)) return;
    for (const b of content) {
      if (b.type !== "tool_result" || !b.tool_use_id) continue;
      const rec = this.tools.get(b.tool_use_id);
      if (!rec || rec.done) continue;
      rec.done = true;
      rec.item = this.toolDoneItem(rec, b, m.tool_use_result);
      out.events.push(this.ev(turnId, rec.item));
    }
  }

  private toolDoneItem(rec: ToolRecord, b: SdkContentBlock, result: unknown): RunnerDriverItem {
    const text = toolResultText(b.content);
    const denied = this.denied.has(rec.item.nativeId) || result === "User rejected tool use";
    const status: RunnerItemStatus = denied ? "declined" : b.is_error ? "failed" : "completed";
    const base = { ...rec.item, status };
    if (rec.item.type === "command") {
      let output = text;
      let exitCode: number | null = b.is_error ? exitCodeOf(text) : 0;
      if (isRecord(result) && (typeof result.stdout === "string" || typeof result.stderr === "string")) {
        const so = str(result.stdout) ?? "";
        const se = str(result.stderr) ?? "";
        output = so && se ? `${so}\n${se}` : so || se;
        if (result.interrupted === true) exitCode = null;
      }
      if (denied) exitCode = null;
      return { ...base, output, exitCode };
    }
    if (rec.item.type === "file_change") {
      return { ...base, files: denied || b.is_error ? rec.item.files : this.fileChanges(rec, result) };
    }
    if (rec.item.type === "tool_call") {
      const tail = b.is_error && text ? `\n${text.slice(0, 2000)}` : "";
      const head = (rec.item.text ?? "").split("\n")[0] ?? "";
      return { ...base, text: `${head}${tail}` };
    }
    return base;
  }

  private fileChanges(rec: ToolRecord, result: unknown): RunnerFileChange[] | null {
    const p = (isRecord(result) ? str(result.filePath) : null) ?? str(rec.input.file_path) ?? str(rec.input.notebook_path);
    if (!p) return rec.item.files;
    if (isRecord(result) && result.type === "create") {
      const content = str(result.content) ?? str(rec.input.content) ?? "";
      return [{ path: p, kind: "add", added: countLines(content), removed: 0 }];
    }
    const counts = isRecord(result) ? countPatch(result.structuredPatch) : null;
    return [{ path: p, kind: "update", added: counts ? counts.added : null, removed: counts ? counts.removed : null }];
  }

  private onResult(r: SdkResultMessage, out: MapOutput): void {
    if (typeof r.total_cost_usd === "number") this.costUsd = r.total_cost_usd;
    const mu = r.modelUsage ? Object.values(r.modelUsage) : [];
    if (mu.length) {
      let total = 0;
      let window: number | null = null;
      for (const u of mu) {
        total += num(u.inputTokens) + num(u.outputTokens) + num(u.cacheReadInputTokens) + num(u.cacheCreationInputTokens);
        if (typeof u.contextWindow === "number" && u.contextWindow > 0) window = Math.max(window ?? 0, u.contextWindow);
      }
      this.totalTokens = total;
      if (window !== null) this.window = window;
    }
    // 压缩那一轮的 result（没有模型请求）也在这里收尾。
    if (this.compaction) out.events.push(...this.finishCompaction(r.is_error ? "failed" : "completed", r.is_error ? "压缩上下文失败" : "上下文已压缩"));
    out.events.push(this.usageEvent());
  }

  private onSystem(m: SdkMessage, turnId: string | null, out: MapOutput): void {
    switch (m.subtype) {
      case "init":
        // 每段 CLI 轮次开头都有一次：上一段的出错不再算数。
        this.lastError = null;
        return;
      case "status": {
        if (m.status === "compacting" && !this.compaction) out.events.push(this.startCompaction(turnId, String(m.uuid ?? `auto-${++this.syntheticCount}`)));
        const cr = m.compact_result;
        if (cr === "failed" || cr === "error") out.events.push(...this.finishCompaction("failed", `压缩上下文失败${typeof m.compact_error === "string" ? `：${m.compact_error}` : ""}`));
        return;
      }
      case "compact_boundary": {
        const meta = isRecord(m.compact_metadata) ? m.compact_metadata : {};
        const post = typeof meta.post_tokens === "number" ? meta.post_tokens : null;
        if (post !== null) {
          this.contextTokens = post;
          this.isEstimate = true;
          out.events.push(this.usageEvent());
        }
        out.events.push(...this.finishCompaction("completed", "上下文已压缩"));
        return;
      }
      default:
        return;
    }
  }

  private onRateLimit(m: SdkRateLimitEvent, out: MapOutput): void {
    const info = m.rate_limit_info;
    if (!isRecord(info)) return;
    this.lastRateLimit = info;
    const u = typeof info.utilization === "number" ? info.utilization : null;
    out.events.push({
      type: "account.updated",
      usedPercent: u === null ? null : u <= 1 ? Math.round(u * 1000) / 10 : u,
      resetsAt: typeof info.resetsAt === "number" ? epochToIso(info.resetsAt) : null,
      reached: info.status === "rejected",
      raw: info,
    });
  }

  /** 订阅登录受限时的恢复时间。 */
  rateLimitResetsAt(): string | null {
    const info = this.lastRateLimit;
    if (!info || info.status !== "rejected" || typeof info.resetsAt !== "number") return null;
    return epochToIso(info.resetsAt);
  }
}

export interface TurnOutcome {
  status: "completed" | "interrupted" | "failed";
  failure: { kind: RunnerTurnFailureKind; message: string } | null;
  /** 额度受限要另发的 limit.reached。 */
  limit: { resetsAt: string | null; message: string } | null;
}

/**
 * 模型接口代理因为花费上限拒绝请求时回的错误（m5-spec 4.11、6.5）：402、billing_error，消息以这个前缀开头。
 * CLI 把它写进 result 的文字（"API Error: 402 opendots_budget_cap: …"），assistant 的 error 是 unknown（V29）。
 */
export const BUDGET_CAP_PREFIX = "opendots_budget_cap:";

/** 文字里有花费上限的前缀。 */
export function isBudgetCapText(text: string | null | undefined): boolean {
  return typeof text === "string" && text.includes(BUDGET_CAP_PREFIX);
}

/**
 * 一段 CLI 轮次的 result 怎么算（m4-spec 5.8 的出错表）。success 但 is_error 的也按失败处理（claude 验证 4.13）。
 * 认错误看 is_error、terminal_reason、api_error_status，不看 subtype（V29）。花费上限的 402 先认（budget），
 * 不然会被下面的 402、billing_error 当成额度用完。
 */
export function resultOutcome(
  r: SdkResultMessage,
  lastError: { code: string; text: string } | null,
  opts: { auth: "api_key" | "subscription"; rateLimitResetsAt: string | null },
): TurnOutcome {
  if (r.terminal_reason === "aborted_streaming" || r.terminal_reason === "aborted_tools") return { status: "interrupted", failure: null, limit: null };
  if (r.subtype === "success" && !r.is_error) return { status: "completed", failure: null, limit: null };
  const code = lastError?.code ?? null;
  const text =
    lastError?.text ??
    (r.errors && r.errors.length ? r.errors.join("\n") : null) ??
    (typeof r.result === "string" && r.result !== "" ? r.result : null) ??
    `Claude 这一轮失败了（${r.terminal_reason ?? r.subtype}）`;
  const failed = (kind: RunnerTurnFailureKind, message: string, limit: TurnOutcome["limit"] = null): TurnOutcome => ({
    status: "failed",
    failure: { kind, message },
    limit,
  });
  const texts = [lastError?.text, ...(r.errors ?? []), typeof r.result === "string" ? r.result : null];
  if (texts.some(isBudgetCapText)) return failed("budget", texts.find(isBudgetCapText) ?? text);
  if (r.terminal_reason === "prompt_too_long" || /prompt is too long/i.test(text)) return failed("context", text);
  if (code === "billing_error" || r.api_error_type === "billing_error" || r.api_error_status === 402) {
    return failed("usage_limit", text, { resetsAt: null, message: `Claude 账户额度或计费出错：${text}` });
  }
  if (code === "rate_limit" || r.api_error_status === 429 || r.api_error_type === "rate_limit_error") {
    const resetsAt = opts.auth === "subscription" ? opts.rateLimitResetsAt : null;
    return failed("usage_limit", text, resetsAt ? { resetsAt, message: `Claude 额度已达上限：${text}` } : null);
  }
  if (code === "authentication_failed" || r.api_error_status === 401) {
    const hint = opts.auth === "subscription" ? "（订阅登录可能已失效，需要在终端里重新登录这个条目的配置目录）" : "";
    return failed("other", `Claude 认证失败：${text}${hint}`);
  }
  return failed("other", text);
}
