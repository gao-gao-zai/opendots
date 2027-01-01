// SPDX-License-Identifier: MIT
// 独立纯文本回答复用 oneshot 的受限参数；核对和发送分开，核心最后复核授权后才交付问题。
import { randomUUID } from "node:crypto";
import { resultOutcome } from "./map.ts";
import { composedUserMessage } from "./messages.ts";
import { buildOneshotOptions, checkDotInit } from "./options.ts";
import { ONESHOT_CHECK_TIMEOUT_MS, type OneshotDeps } from "./oneshot.ts";
import { RUNNER_ERRORS, type OneshotRunParams, type OneshotRunResult, type RunnerAnswerUsage } from "./protocol.ts";
import type { SdkMessage, SdkQuery, SdkResultMessage, SdkUsage } from "./sdk-types.ts";
import { errorText, MessageQueue, RunnerError, type Timers } from "./session.ts";

const NO_TOOLS: ReadonlySet<string> = new Set();
const finite = (v: unknown): number | undefined => typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : undefined;
const isInit = (m: SdkMessage): boolean => m.type === "system" && m.subtype === "init";
const isResult = (m: SdkMessage): boolean => m.type === "result";
const TOKEN_FIELDS = [
  ["inputTokens", "input_tokens"], ["outputTokens", "output_tokens"],
  ["cacheReadTokens", "cache_read_input_tokens"], ["cacheWriteTokens", "cache_creation_input_tokens"],
] as const;

export class PreparedAnswer {
  private readonly queue = new MessageQueue();
  private readonly q: SdkQuery;
  private readonly it: AsyncIterator<SdkMessage>;
  private readonly timers: Timers;
  private readonly uuid: () => string;
  private readonly sessionId: string;
  private readonly p: Omit<OneshotRunParams, "prompt">;
  private readonly onUsage: (u: RunnerAnswerUsage) => void;
  private readonly closedPromise: Promise<never>;
  private rejectClosed!: (e: unknown) => void;
  private closed = false;
  private ready = false;
  private sent = false;
  private baseCost = 0;
  private lastError: { code: string; text: string } | null = null;
  private readonly samples = new Map<string, RunnerAnswerUsage>();
  private usage: RunnerAnswerUsage = {};

  constructor(p: Omit<OneshotRunParams, "prompt">, deps: OneshotDeps, onUsage: (u: RunnerAnswerUsage) => void) {
    this.p = p;
    this.onUsage = onUsage;
    this.closedPromise = new Promise<never>((_, reject) => { this.rejectClosed = reject; });
    void this.closedPromise.catch(() => {});
    this.timers = deps.timers ?? { setTimeout, clearTimeout: (h) => clearTimeout(h as ReturnType<typeof setTimeout>) };
    this.uuid = deps.uuid ?? randomUUID;
    this.sessionId = this.uuid();
    const options = buildOneshotOptions({ ...p, prompt: "" }, { executablePath: deps.executablePath, ...(deps.stderr ? { stderr: deps.stderr } : {}) });
    // 显式覆盖 MCP 配置；strictMcpConfig、settingSources=[]、skills=[]、autoMemoryEnabled=false 由 oneshot 给出。
    options.mcpServers = {};
    options.mcpServersDelivery = "initialize";
    this.q = deps.sdk.query({ prompt: this.queue, options });
    try { this.it = this.q[Symbol.asyncIterator](); }
    catch (e) { this.queue.close(); this.q.close(); throw e; }
  }

  async prepare(): Promise<void> {
    try {
      await this.within(this.q.initializationResult());
      this.assertOpen();
      this.queue.push(composedUserMessage(this.p.checkText, this.uuid(), this.sessionId, false));
      this.check(await this.within(this.until(isInit)));
      const probe = await this.within(this.until(isResult)) as SdkResultMessage;
      if (probe.subtype !== "success" || probe.is_error || probe.num_turns !== 0) {
        throw new RunnerError(RUNNER_ERRORS.oneshotFailed, "独立回答的无查询核对没有正常完成", { data: { kind: "other" } });
      }
      this.baseCost = finite(probe.total_cost_usd) ?? 0;
      this.assertOpen();
      this.ready = true;
    } catch (e) {
      this.close();
      throw this.error(e);
    }
  }

  async run(prompt: string): Promise<OneshotRunResult> {
    this.assertOpen();
    if (!this.ready || this.sent) throw new RunnerError(RUNNER_ERRORS.invalidRequest, "回答尚未核对或已经发送");
    this.sent = true;
    try {
      this.queue.push(composedUserMessage(prompt, this.uuid(), this.sessionId, true));
      const r = await this.until(isResult) as SdkResultMessage;
      const u = r.usage ?? {};
      const usage: RunnerAnswerUsage = {};
      for (const [key, field] of TOKEN_FIELDS) {
        const n = finite(u[field]);
        if (n !== undefined) usage[key] = n;
      }
      const total = finite(r.total_cost_usd);
      if (total !== undefined && total >= this.baseCost) usage.costUsd = Math.round((total - this.baseCost) * 1e10) / 1e10;
      // 失败的终态也可能已经收费。先报告可证实用量，再判断完成状态。
      this.publishUsage(usage);
      const outcome = resultOutcome(r, this.lastError, { auth: this.p.auth, rateLimitResetsAt: null });
      if (outcome.status !== "completed" || typeof r.result !== "string" || !r.result.trim()) {
        throw new RunnerError(RUNNER_ERRORS.oneshotFailed, outcome.failure?.message ?? "独立回答没有返回文字", { data: { kind: outcome.failure?.kind ?? "other" } });
      }
      return {
        text: r.result,
        usage: { inputTokens: this.usage.inputTokens ?? 0, outputTokens: this.usage.outputTokens ?? 0, cacheReadTokens: this.usage.cacheReadTokens ?? 0, cacheWriteTokens: this.usage.cacheWriteTokens ?? 0 },
        costUsd: this.usage.costUsd ?? null,
      };
    } catch (e) {
      throw this.error(e);
    } finally {
      this.close();
    }
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.rejectClosed(new RunnerError(RUNNER_ERRORS.notReady, "独立回答已关闭"));
    this.queue.close();
    try { this.q.close(); } catch { /* 已关闭 */ }
  }

  private assertOpen(): void {
    if (this.closed) throw new RunnerError(RUNNER_ERRORS.notReady, "独立回答已关闭");
  }

  private check(m: SdkMessage): void {
    const f = checkDotInit(m, NO_TOOLS, null);
    const noMcp = Array.isArray(m.mcp_servers) && m.mcp_servers.length === 0;
    const noSkills = m.skills === undefined || (Array.isArray(m.skills) && m.skills.length === 0);
    if (f || !noMcp || !noSkills) {
      throw new RunnerError(RUNNER_ERRORS.dotToolsNotLocked, `dot_tools_not_locked：${f?.message ?? (!noMcp ? "独立回答的 MCP 未清空" : "独立回答加载了技能")}`, { exitAfter: true });
    }
  }

  private async until(pred: (m: SdkMessage) => boolean): Promise<SdkMessage> {
    for (;;) {
      const r = await Promise.race([this.it.next(), this.closedPromise]);
      this.assertOpen();
      if (r.done) throw new Error("Claude 进程意外结束");
      const m = r.value;
      if (isInit(m)) this.check(m);
      if (m.type === "assistant") {
        const message = m.message as { id?: string; usage?: SdkUsage; content?: { type: string; text?: string }[] } | undefined;
        const content = message?.content ?? [];
        if (this.sent && typeof message?.id === "string" && message.usage) this.sampleUsage(message.id, message.usage);
        if (content.some((b) => b.type === "tool_use")) throw new RunnerError(RUNNER_ERRORS.dotToolsNotLocked, "dot_tools_not_locked：独立回答尝试调用工具", { exitAfter: true });
        if (typeof m.error === "string") this.lastError = { code: m.error, text: content.map((b) => b.text ?? "").join("\n") || `Claude 接口出错（${m.error}）` };
      }
      if (pred(m)) return m;
    }
  }

  private sampleUsage(id: string, u: SdkUsage): void {
    const sample = this.samples.get(id) ?? {};
    for (const [key, field] of TOKEN_FIELDS) {
      const n = finite(u[field]);
      if (n !== undefined) sample[key] = Math.max(sample[key] ?? 0, n);
    }
    this.samples.set(id, sample);
    const total: RunnerAnswerUsage = {};
    for (const s of this.samples.values()) {
      for (const [key] of TOKEN_FIELDS) if (s[key] !== undefined) total[key] = (total[key] ?? 0) + (s[key] ?? 0);
    }
    this.publishUsage(total);
  }

  /** 同一 message.id 的重复块不重复计数；每次发累计快照，取消前已有的可靠用量也可保留。 */
  private publishUsage(u: RunnerAnswerUsage): void {
    let changed = false;
    for (const key of [...TOKEN_FIELDS.map(([key]) => key), "costUsd"] as const) {
      const n = finite(u[key]);
      if (n !== undefined && (this.usage[key] === undefined || n > (this.usage[key] ?? 0))) {
        this.usage[key] = n;
        changed = true;
      }
    }
    if (changed) this.onUsage({ ...this.usage });
  }

  private within<T>(p: Promise<T>): Promise<T> {
    let timer: unknown;
    return Promise.race([p, this.closedPromise, new Promise<never>((_, reject) => {
      timer = this.timers.setTimeout(() => reject(new Error("独立回答核对超时")), ONESHOT_CHECK_TIMEOUT_MS);
    })]).finally(() => { if (timer !== undefined) this.timers.clearTimeout(timer); });
  }

  private error(e: unknown): RunnerError {
    return e instanceof RunnerError ? e : new RunnerError(RUNNER_ERRORS.oneshotFailed, `独立回答失败：${errorText(e)}`, { data: { kind: "other" } });
  }
}
