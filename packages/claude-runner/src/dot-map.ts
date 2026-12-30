// SPDX-License-Identifier: MIT
// Dot 模式的 SDK 消息 → Dot 事件（m5-spec 2.9、4.9）：对话条目、按采样分的用量、窗口和花费、重试、额度。
// 轮次边界、压缩、钩子由 dot-session.ts 管。这里没有 I/O。
// 和 Agent 模式的 map.ts 不同：用量一次采样（一个 message.id）一条，排在这次采样的条目后面，运行时据此分出一条条 assistant 消息；
// 没有流式输出；我们推的消息不出条目（核心按 delivered 记）。
import { toolResultText } from "./map.ts";
import { DOT_TOOL_PREFIX, type RunnerDotEvent, type RunnerDotItem, type RunnerClaudeQuotaSample } from "./protocol.ts";
import type {
  SdkAssistantMessage,
  SdkContentBlock,
  SdkMessage,
  SdkRateLimitEvent,
  SdkRateLimitInfo,
  SdkResultMessage,
  SdkStreamEvent,
  SdkUsage,
  SdkUserMessageOut,
} from "./sdk-types.ts";

type UsageEvent = Extract<RunnerDotEvent, { type: "usage.updated" }>;

interface Sample {
  id: string;
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function num(v: unknown): number {
  return typeof v === "number" && Number.isFinite(v) && v > 0 ? v : 0;
}

function numOrNull(v: unknown): number | null {
  return typeof v === "number" && Number.isFinite(v) ? v : null;
}

function isDotTool(name: string): boolean {
  return name.startsWith(DOT_TOOL_PREFIX) && name.length > DOT_TOOL_PREFIX.length;
}

function epochToIso(sec: number): string {
  return new Date(sec > 1e12 ? sec : sec * 1000).toISOString();
}

export class DotMapper {
  /** 正在进行的采样（主线程当前的 message.id）。 */
  private sample: Sample | null = null;
  /** 已经发过用量的采样，后到的同编号消息不再算一次。 */
  private readonly flushed = new Set<string>();
  /** 每个 message.id 已经出现过几个内容块（CLI 一块发一条 assistant）。 */
  private readonly blockCount = new Map<string, number>();
  /** tool_use 编号 → Dot 工具的短名字（自带工具是全名）。 */
  private readonly tools = new Map<string, { name: string; builtin: boolean }>();
  /** 在 content_block_start 就报了 builtin_tool 的 tool_use 编号。 */
  private readonly early = new Set<string>();

  window: number | null = null;
  autoCompactThreshold: number | null = null;
  /** 这个 runner 里最近一次 result 的 total_cost_usd（SDK 按 query 累计）。 */
  costUsd: number | null = null;
  /** 这一段 CLI 轮次里最近一条出错的 assistant 消息。 */
  lastError: { code: string; text: string } | null = null;
  /** 最近一次 rate_limit_event（订阅登录才有）。 */
  lastRateLimit: SdkRateLimitInfo | null = null;

  /** 一条 SDK 消息 → 事件。`turnId` 是它所属的核心轮次（没有为 null）。 */
  map(msg: SdkMessage, turnId: string | null): RunnerDotEvent[] {
    const out: RunnerDotEvent[] = [];
    const parent = (msg as { parent_tool_use_id?: unknown }).parent_tool_use_id;
    // Dot 没有 Task，不该有子 Agent 的消息；有也不出条目。
    if (typeof parent === "string" && parent !== "") return out;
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
        if (msg.subtype === "init") this.lastError = null;
        else if (msg.subtype === "api_retry") out.push(this.retrying(msg));
        break;
      case "rate_limit_event": {
        const info = (msg as SdkRateLimitEvent).rate_limit_info;
        if (!isRecord(info) || !["allowed", "allowed_warning", "rejected"].includes(String(info.status))) break;
        // Only quota events feed this path; context usage remains usage.updated.
        const raw: RunnerClaudeQuotaSample = { status: info.status as RunnerClaudeQuotaSample["status"] };
        if (typeof info.utilization === "number" && Number.isFinite(info.utilization) && info.utilization >= 0) raw.utilization = info.utilization;
        if (typeof info.resetsAt === "number" && Number.isFinite(info.resetsAt) && info.resetsAt >= 0 && info.resetsAt <= 8_640_000_000_000) raw.resetsAt = info.resetsAt;
        if (typeof info.rateLimitType === "string" && /^[a-zA-Z0-9_.:-]{1,80}$/.test(info.rateLimitType)) raw.rateLimitType = info.rateLimitType;
        this.lastRateLimit = raw;
        const u = raw.utilization;
        out.push({
          type: "account.updated",
          usedPercent: u === undefined ? null : u <= 1 ? Math.round(u * 1000) / 10 : u,
          resetsAt: raw.resetsAt === undefined ? null : epochToIso(raw.resetsAt),
          raw,
        });
        break;
      }
      default:
        break;
    }
    return out;
  }

  /** 正在进行的采样结束：发它的用量（压缩边界、轮次结束时 dot-session 也会调）。 */
  flush(out: RunnerDotEvent[]): void {
    const s = this.sample;
    if (!s) return;
    this.sample = null;
    if (this.flushed.has(s.id)) return;
    this.flushed.add(s.id);
    const ctx = s.input + s.cacheWrite + s.cacheRead + s.output;
    if (ctx <= 0) return;
    out.push(this.usage("assistant", ctx, s));
  }

  /** 压缩后 CLI 自己估的占用（compact_boundary 的 post_tokens，当估计，m5-spec 4.9）。 */
  compactEstimate(postTokens: number): UsageEvent {
    return this.usage("compact_estimate", postTokens, null);
  }

  usage(source: UsageEvent["source"], contextTokens: number | null, s: Sample | null): UsageEvent {
    return {
      type: "usage.updated",
      source,
      contextTokens,
      inputTokens: s ? s.input : null,
      outputTokens: s ? s.output : null,
      cacheReadTokens: s ? s.cacheRead : null,
      cacheWriteTokens: s ? s.cacheWrite : null,
      window: this.window,
      autoCompactThreshold: this.autoCompactThreshold,
      costUsd: this.costUsd,
    };
  }

  /** 订阅登录受限时的恢复时间。 */
  rateLimitResetsAt(): string | null {
    const info = this.lastRateLimit;
    if (!info || info.status !== "rejected" || typeof info.resetsAt !== "number") return null;
    return epochToIso(info.resetsAt);
  }

  // ---------- 内部 ----------

  /** 并进当前采样（各处给的用量取最大：message_start 有输入，message_delta 有最终的输出）。换了编号先把上一个结束。 */
  private note(id: string, u: SdkUsage | undefined, out: RunnerDotEvent[]): void {
    if (this.flushed.has(id)) return;
    if (this.sample && this.sample.id !== id) this.flush(out);
    if (!this.sample) this.sample = { id, input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
    if (!u) return;
    const s = this.sample;
    s.input = Math.max(s.input, num(u.input_tokens));
    s.output = Math.max(s.output, num(u.output_tokens));
    s.cacheRead = Math.max(s.cacheRead, num(u.cache_read_input_tokens));
    s.cacheWrite = Math.max(s.cacheWrite, num(u.cache_creation_input_tokens));
  }

  private onStream(m: SdkStreamEvent, turnId: string | null, out: RunnerDotEvent[]): void {
    const e = m.event;
    switch (e.type) {
      case "message_start":
        if (e.message?.id) this.note(e.message.id, e.message.usage, out);
        return;
      case "content_block_start": {
        // 自带工具在这次采样一开始调用就报（参数还没流完），运行时立刻打断，不等它跑起来（m5-spec 2.9）。
        const b = e.content_block;
        if (b?.type !== "tool_use" || !b.id || !b.name || isDotTool(b.name) || this.tools.has(b.id)) return;
        this.tools.set(b.id, { name: b.name, builtin: true });
        this.early.add(b.id);
        out.push({ type: "item", turnId, item: { kind: "builtin_tool", nativeId: b.id, text: null, tool: b.name, data: {} } });
        return;
      }
      case "message_delta":
        if (this.sample && e.usage) this.note(this.sample.id, e.usage, out);
        return;
      case "message_stop":
        this.flush(out);
        return;
      default:
        return;
    }
  }

  private onAssistant(m: SdkAssistantMessage, turnId: string | null, out: RunnerDotEvent[]): void {
    const msgId = m.message.id;
    if (m.error) {
      // 接口出错时 CLI 合成的消息：不是一次采样，留着给这一轮的结束原因用。
      const text = m.message.content.map((b) => (b.type === "text" ? (b.text ?? "") : "")).join("\n").trim() || `Claude 接口出错（${m.error}）`;
      this.lastError = { code: m.error, text };
      return;
    }
    this.note(msgId, m.message.usage, out);
    for (const block of m.message.content) {
      const idx = this.blockCount.get(msgId) ?? 0;
      this.blockCount.set(msgId, idx + 1);
      const item = this.blockItem(msgId, idx, block);
      if (item) out.push({ type: "item", turnId, item });
    }
  }

  private blockItem(msgId: string, idx: number, b: SdkContentBlock): RunnerDotItem | null {
    switch (b.type) {
      case "text":
        return b.text ? { kind: "assistant_text", nativeId: `${msgId}:${idx}`, text: b.text, tool: null, data: null } : null;
      case "thinking":
        // 只存摘要文字，不存加密内容（m5-spec 2.9）。
        return b.thinking ? { kind: "reasoning", nativeId: `${msgId}:${idx}`, text: b.thinking, tool: null, data: null } : null;
      case "tool_use": {
        if (!b.id || !b.name) return null;
        // 流式事件里已经报过的自带工具不再报一次。
        if (this.early.has(b.id)) return null;
        const input = isRecord(b.input) ? b.input : {};
        const dot = isDotTool(b.name);
        const name = dot ? b.name.slice(DOT_TOOL_PREFIX.length) : b.name;
        this.tools.set(b.id, { name, builtin: !dot });
        // 不是 opendots_dot 的工具都算自带工具：说明第 4.4 节没关干净，运行时打断暂停（m5-spec 2.9）。
        return { kind: dot ? "tool_call" : "builtin_tool", nativeId: b.id, text: null, tool: name, data: input };
      }
      default:
        return null;
    }
  }

  private onUser(m: SdkUserMessageOut, turnId: string | null, out: RunnerDotEvent[]): void {
    if (m.isReplay || m.isSynthetic) return;
    const content = m.message.content;
    if (!Array.isArray(content)) return;
    let flushed = false;
    for (const b of content) {
      if (b.type !== "tool_result" || !b.tool_use_id) continue;
      if (!flushed) {
        // 工具结果回来了，发起调用的那次采样一定结束了。
        this.flush(out);
        flushed = true;
      }
      const rec = this.tools.get(b.tool_use_id);
      const isError = b.is_error === true;
      out.push({
        type: "item",
        turnId,
        item: { kind: "tool_result", nativeId: b.tool_use_id, text: toolResultText(b.content), tool: rec?.name ?? null, data: { isError, content: b.content ?? null } },
      });
    }
  }

  private onResult(r: SdkResultMessage, out: RunnerDotEvent[]): void {
    this.flush(out);
    if (typeof r.total_cost_usd === "number" && Number.isFinite(r.total_cost_usd)) this.costUsd = r.total_cost_usd;
    for (const u of r.modelUsage ? Object.values(r.modelUsage) : []) {
      if (typeof u.contextWindow === "number" && u.contextWindow > 0) this.window = Math.max(this.window ?? 0, u.contextWindow);
    }
    out.push(this.usage("result", null, null));
  }

  private retrying(m: SdkMessage): RunnerDotEvent {
    return {
      type: "retrying",
      attempt: numOrNull(m.attempt) ?? 0,
      maxRetries: numOrNull(m.max_retries),
      delayMs: numOrNull(m.retry_delay_ms),
      errorStatus: numOrNull(m.error_status),
    };
  }
}
