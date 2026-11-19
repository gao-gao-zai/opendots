// SPDX-License-Identifier: MIT
// oneshot.run（m5-spec 4.2）：第二层兜底的一次性摘要，跑在单独的短命 runner 里。工具锁定和 Dot 模式一样，
// 不挂 MCP、不写会话记录、只跑一次请求。它的输入里有 Agent 汇报和外部内容，可能夹带指令，不能比正式会话松：
// 先推一条不发请求的核对消息拿 init，tools 为空、permissionMode 是 dontAsk 才推提示词；提示词那一段的 init 也再核对一次。
import { randomUUID } from "node:crypto";
import { isBudgetCapText, resultOutcome } from "./map.ts";
import { buildOneshotOptions, checkDotInit, type InitCheckFailure } from "./options.ts";
import { RUNNER_ERRORS, type OneshotRunParams, type OneshotRunResult, type RunnerLog } from "./protocol.ts";
import type { SdkMessage, SdkModule, SdkQuery, SdkResultMessage, SdkUserMessageIn } from "./sdk-types.ts";
import { errorText, MessageQueue, RunnerError, type Timers } from "./session.ts";

/** 等 init、等核对消息处理完的上限。 */
export const ONESHOT_CHECK_TIMEOUT_MS = 60_000;

export interface OneshotDeps {
  sdk: SdkModule;
  executablePath: string | null;
  log(l: RunnerLog): void;
  timers?: Timers;
  uuid?: () => string;
  stderr?: (data: string) => void;
}

const NO_TOOLS: ReadonlySet<string> = new Set();

function numOr0(v: unknown): number {
  return typeof v === "number" && Number.isFinite(v) && v > 0 ? v : 0;
}

/** 按顺序取 SDK 消息：等下一条满足条件的，消息流结束时报错。 */
class Reader {
  private readonly it: AsyncIterator<SdkMessage>;
  constructor(q: SdkQuery) {
    this.it = q[Symbol.asyncIterator]();
  }
  async until(pred: (m: SdkMessage) => boolean, onOther: (m: SdkMessage) => void): Promise<SdkMessage> {
    for (;;) {
      const r = await this.it.next();
      if (r.done) throw new Error("Claude 进程意外结束");
      if (pred(r.value)) return r.value;
      onOther(r.value);
    }
  }
}

export async function runOneshot(p: OneshotRunParams, deps: OneshotDeps): Promise<OneshotRunResult> {
  const timers: Timers = deps.timers ?? { setTimeout: (fn, ms) => setTimeout(fn, ms), clearTimeout: (h) => clearTimeout(h as ReturnType<typeof setTimeout>) };
  const uuid = deps.uuid ?? randomUUID;
  const queue = new MessageQueue();
  const options = buildOneshotOptions(p, { executablePath: deps.executablePath, ...(deps.stderr ? { stderr: deps.stderr } : {}) });
  let q: SdkQuery;
  try {
    q = deps.sdk.query({ prompt: queue, options });
  } catch (e) {
    throw new RunnerError(RUNNER_ERRORS.openFailed, `启动 Claude 失败：${errorText(e)}`);
  }
  const sessionId = uuid();
  const msg = (text: string, id: string, shouldQuery: boolean): SdkUserMessageIn => {
    const m: SdkUserMessageIn = { type: "user", message: { role: "user", content: text }, parent_tool_use_id: null, uuid: id, session_id: sessionId, client_composed: true };
    if (!shouldQuery) m.shouldQuery = false;
    return m;
  };
  const within = <T>(pr: Promise<T>, what: string): Promise<T> =>
    new Promise<T>((resolve, reject) => {
      const t = timers.setTimeout(() => reject(new Error(`${what}（等了 ${ONESHOT_CHECK_TIMEOUT_MS / 1000} 秒）`)), ONESHOT_CHECK_TIMEOUT_MS);
      pr.then(
        (v) => {
          timers.clearTimeout(t);
          resolve(v);
        },
        (e: unknown) => {
          timers.clearTimeout(t);
          reject(e);
        },
      );
    });
  const lockError = (f: InitCheckFailure): RunnerError => {
    deps.log({ level: "error", message: `一次性摘要的工具锁定核对不过，不发提示词：${f.message}`, data: { code: f.code, tools: f.tools } });
    return new RunnerError(RUNNER_ERRORS.dotToolsNotLocked, `dot_tools_not_locked：${f.message}`, { data: { code: "dot_tools_not_locked", tools: f.tools }, exitAfter: true });
  };
  const check = (m: SdkMessage): void => {
    // 不挂 MCP：tools 必须为空（m5-spec 4.2）。
    const f = checkDotInit(m, NO_TOOLS, null);
    if (f) throw lockError(f);
  };
  const reader = new Reader(q);
  const isInit = (m: SdkMessage): boolean => m.type === "system" && m.subtype === "init";
  const isResult = (m: SdkMessage): boolean => m.type === "result";
  let lastError: { code: string; text: string } | null = null;
  const watch = (m: SdkMessage): void => {
    if (isInit(m)) check(m);
    if (m.type === "assistant" && typeof m.error === "string") {
      const content = (m.message as { content?: { type: string; text?: string }[] } | undefined)?.content ?? [];
      lastError = { code: m.error, text: content.map((b) => (b.type === "text" ? (b.text ?? "") : "")).join("\n").trim() || `Claude 接口出错（${m.error}）` };
    }
  };
  try {
    await q.initializationResult();
    queue.push(msg(p.checkText, uuid(), false));
    check(await within(reader.until(isInit, watch), "推了核对消息以后没等到 system/init"));
    const probe = (await within(reader.until(isResult, watch), "核对消息没有处理完")) as SdkResultMessage;
    const base = typeof probe.total_cost_usd === "number" ? probe.total_cost_usd : 0;
    queue.push(msg(p.prompt, uuid(), true));
    const r = (await reader.until(isResult, watch)) as SdkResultMessage;
    const outcome = resultOutcome(r, lastError, { auth: p.auth, rateLimitResetsAt: null });
    if (outcome.status !== "completed" || typeof r.result !== "string") {
      const kind = outcome.failure?.kind ?? (isBudgetCapText(r.result) ? "budget" : "other");
      const message = outcome.failure?.message ?? `一次性摘要没有完成（${r.terminal_reason ?? r.subtype}）`;
      throw new RunnerError(RUNNER_ERRORS.oneshotFailed, message, { data: { kind } });
    }
    const u = r.usage ?? {};
    const total = typeof r.total_cost_usd === "number" ? r.total_cost_usd : null;
    return {
      text: r.result,
      usage: {
        inputTokens: numOr0(u.input_tokens),
        outputTokens: numOr0(u.output_tokens),
        cacheReadTokens: numOr0(u.cache_read_input_tokens),
        cacheWriteTokens: numOr0(u.cache_creation_input_tokens),
      },
      costUsd: total === null ? null : Math.max(0, Math.round((total - base) * 1e10) / 1e10),
    };
  } catch (e) {
    if (e instanceof RunnerError) throw e;
    throw new RunnerError(RUNNER_ERRORS.oneshotFailed, `一次性摘要失败：${errorText(e)}`, { data: { kind: "other" } });
  } finally {
    queue.close();
    try {
      q.close();
    } catch {
      // 已经关了
    }
  }
}
