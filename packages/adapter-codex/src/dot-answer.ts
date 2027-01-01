// SPDX-License-Identifier: GPL-3.0-or-later
// Detached text answers own a fresh process and an ephemeral thread. They never resume a
// Dot, inherit its MCP endpoint, or use its read-only fallback. Keep this path independent
// of the long-lived Dot session and its event backlog.
import type { DotBrainAnswerInput, DotBrainDetachedSummaryInput, ManagedChild } from "@opendots/contracts";
import { checkSandbox } from "./config.ts";
import { detectCodexCostSource, type CodexCostSource } from "./cost-source.ts";
import { DOT_SANDBOX_EXPECTATION, buildSummaryThreadParams, dotAppServerArgs, dotConfigProblem, readDotConfigFacts } from "./dot-config.ts";
import { CLIENT_INFO, appServerEnv } from "./driver.ts";
import type { CodexDotDriverDeps } from "./dot-driver.ts";
import { JsonRpcConnection, RpcClosedError } from "./jsonrpc.ts";
import { errorMessage } from "./logger.ts";
import { RPC_METHOD_NOT_FOUND, textInput, type ParamsOf, type ResultOf, type ThreadOpenResponse } from "./protocol.ts";

function value<T>(dep: T | (() => T)): T {
  return typeof dep === "function" ? (dep as () => T)() : dep;
}

function record(v: unknown): v is Record<string, unknown> {
  return v !== null && typeof v === "object" && !Array.isArray(v);
}

/** Verified against the published tag, not inferred from an unbounded minimum version.
 * 0.169/0.171/0.172-alpha.2 have neither the request nor its policy acknowledgement.
 * https://github.com/openai/codex/blob/rust-v0.180.0-alpha.5.1/codex-rs/app-server-protocol/src/protocol/v2/thread.rs
 */
export function supportsIsolatedCodexAnswer(version: string): boolean {
  return version === "0.180.0-alpha.5.1";
}

interface AnswerDetector {
  observe(signal: "answer" | "reasoning" | "input" | "sample_end" | "retry", itemId?: string): boolean;
}

const BASE_INSTRUCTIONS = "Answer the user's question using only the supplied text. Return a text answer. Do not use tools.";
const CANCELLED = "纯文字问答取消了";

/** No native thread ID or rollout is accepted or returned by this entry point. */
export async function answerCodexDot(
  deps: CodexDotDriverDeps,
  input: DotBrainDetachedSummaryInput,
  s: DotBrainAnswerInput,
  detector: AnswerDetector,
): Promise<string> {
  const timers = deps.timers ?? { setTimeout, clearTimeout };
  const ms = value(deps.summaryTimeoutMs ?? 300_000);
  let failure: Error | null = null;
  let finished = false;
  let stage = "startup";
  let authorizing = false;
  let reply: string;
  let cleanupFailed = false;
  let child: ManagedChild | null = null;
  let conn: JsonRpcConnection | null = null;
  let threadId: string | null = null;
  let turnId: string | null = null;
  let sent = false;
  let isolated = false;
  let completed = false;
  let costSource: CodexCostSource = "unknown_auth";
  let lastSampleSnapshot: string | null = null;
  let stop!: (error: Error) => void;
  const stopped = new Promise<never>((_, reject) => { stop = reject; });
  stopped.catch(() => {});
  let finish!: (outcome: Record<string, unknown>) => void;
  const done = new Promise<Record<string, unknown>>((resolve) => { finish = resolve; });
  const texts = new Map<string, string>();
  const terminations = new Map<string, Promise<void>>();

  function terminate(c: ManagedChild): Promise<void> {
    const previous = terminations.get(c.processId);
    if (previous) return previous;
    try { c.closeStdin(); } catch { /* already closed */ }
    const pending = Promise.resolve().then(() => deps.processManager.terminate(c.processId, "stop"));
    pending.catch(() => {});
    terminations.set(c.processId, pending);
    return pending;
  }

  function reject(error: Error): void {
    if (finished || failure) return;
    failure = error;
    stop(error);
    if (conn && threadId && turnId && !completed && !conn.isClosed) {
      void conn.request("turn/interrupt", { threadId, turnId }).catch(() => {});
    }
    // A malformed/unsolicited tool call must not wait for a subsequent turn/completed.
    if (child) void terminate(child).catch(() => {});
  }

  function active(): void {
    if (s.signal?.aborted && !failure) reject(new Error(CANCELLED));
    if (failure) throw failure;
    if (finished) throw new Error("纯文字问答已经结束");
  }

  async function step<T>(promise: Promise<T>): Promise<T> {
    // A dependency can synchronously trigger cancellation before returning its
    // rejected Promise; observe it even when active() refuses the continuation.
    promise.catch(() => {});
    active();
    const result = await Promise.race([promise, stopped]);
    active();
    return result;
  }

  const onAbort = () => reject(new Error(CANCELLED));
  s.signal?.addEventListener("abort", onAbort, { once: true });
  const timeout = timers.setTimeout(() => reject(new Error(`纯文字问答超时（${ms} 毫秒）`)), ms);

  function violation(name: string): void {
    reject(new Error(`纯文字问答拒绝了工具或额外上下文：${name}`));
  }

  function notification(method: string, raw: unknown): void {
    if (finished || failure) return;
    const p = record(raw) ? raw : {};
    // The process belongs only to this answer. Even an item from an unexpected thread
    // cannot be allowed to execute a tool during startup or after the final message.
    if (method === "item/started" || method === "item/completed") {
      const item = record(p.item) ? p.item : {};
      if (!["userMessage", "agentMessage", "reasoning"].includes(String(item.type))) {
        violation(String(item.type ?? "unknown item"));
        return;
      }
      if (!sent || p.threadId !== threadId) return;
      if (typeof p.turnId !== "string" || (turnId && p.turnId !== turnId)) {
        violation("unexpected turn");
        return;
      }
      turnId = p.turnId;
      const signal = item.type === "agentMessage" ? "answer" : item.type === "reasoning" ? "reasoning" : "input";
      // With the empty dynamic tool policy acknowledged, a reasoning-only
      // sample may legitimately continue. Actual tool items are still rejected.
      if (!isolated && detector.observe(signal, typeof item.id === "string" ? item.id : undefined)) violation("unseen_tool");
      if (method === "item/completed" && item.type === "agentMessage" && typeof item.id === "string" && typeof item.text === "string") {
        texts.set(item.id, item.text);
      }
      return;
    }
    if (!sent || p.threadId !== threadId) return;
    if (turnId && typeof p.turnId === "string" && p.turnId !== turnId) return;
    if (method === "thread/tokenUsage/updated") {
      const usage = record(p.tokenUsage) ? p.tokenUsage : {};
      const last = record(usage.last) ? usage.last : {};
      const total = record(usage.total) ? usage.total : {};
      const sampleSnapshot = JSON.stringify([total.inputTokens, total.outputTokens, total.cachedInputTokens, total.cacheWriteInputTokens, total.totalTokens, total.reasoningOutputTokens]);
      if (!isolated && typeof last.inputTokens === "number" && last.inputTokens > 0 && sampleSnapshot !== lastSampleSnapshot) {
        lastSampleSnapshot = sampleSnapshot;
        if (detector.observe("sample_end")) violation("unseen_tool");
      }
      const token = (n: unknown) => typeof n === "number" && Number.isSafeInteger(n) && n >= 0 ? n : null;
      // total is cumulative for this fresh, single-turn thread. Repeated snapshots
      // replace previous values upstream; last would undercount retried sampling.
      const inputTokens = token(total.inputTokens);
      const outputTokens = token(total.outputTokens);
      if (!failure && inputTokens !== null && inputTokens > 0 && outputTokens !== null) s.onUsage({
        inputTokens,
        outputTokens,
        cacheReadTokens: token(total.cachedInputTokens),
        cacheWriteTokens: token(total.cacheWriteInputTokens),
        costUsd: null,
        costSource,
      });
    } else if (method === "turn/started" && record(p.turn) && typeof p.turn.id === "string") {
      if (turnId && p.turn.id !== turnId) violation("unexpected turn");
      else turnId = p.turn.id;
    } else if (method === "turn/completed" && record(p.turn)) {
      if (typeof p.turn.id !== "string" || (turnId && p.turn.id !== turnId)) {
        violation("unexpected turn");
        return;
      }
      turnId = p.turn.id;
      completed = true;
      finish(p.turn);
    } else if (method === "error" && p.willRetry === true) {
      detector.observe("retry");
    }
  }

  try {
    active();
    if (deps.waitForProbe) await step(deps.waitForProbe());
    const version = value(deps.version);
    if (!version) throw new Error("还不知道 Codex 的版本，稍后再试");
    const sandbox = value(deps.windowsSandbox);
    if (deps.platform === "win32" && sandbox === null) throw new Error("Windows 上没有选定可用的 Codex 沙箱实现");
    isolated = supportsIsolatedCodexAnswer(version);
    active();
    const spawning = deps.processManager.spawn({
      machine: { kind: "local" }, owner: { kind: "dot", id: input.dotId }, agentId: null, generation: 0,
      command: value(deps.codexBinary), args: dotAppServerArgs(deps.platform, sandbox), cwd: input.dirs.cwd,
      env: { ...appServerEnv(deps), TMPDIR: input.dirs.tmpDir, TMP: input.dirs.tmpDir, TEMP: input.dirs.tmpDir },
    });
    // spawn itself may resolve after cancellation. Its late child still has an owner
    // and must be terminated without initializing or sending the question.
    void spawning.then((c) => {
      // Record ownership before any continuation can observe an abort. Otherwise an
      // abort between spawn's resolution and the awaited assignment loses the child.
      child = c;
      if (finished || failure) void terminate(c).catch(() => {
        deps.logger?.warn("纯文字问答取消后，晚到的 Codex 进程未能结束", { dotId: input.dotId, processId: c.processId });
      });
    }, () => {});
    child = await step(spawning);
    conn = new JsonRpcConnection(child, {
      onNotification: (n) => {
        try { notification(n.method, n.params); } catch (e) { reject(e instanceof Error ? e : new Error(errorMessage(e))); }
      },
      onRequest: (r) => {
        conn!.respondError(r.id, RPC_METHOD_NOT_FOUND, "OpenDots 纯文字问答不提供工具或交互请求");
        violation(r.method);
      },
      onProtocolError: (message) => reject(new Error(`纯文字问答的 Codex 协议错误：${message}`)),
    });
    void conn.closed.then(() => { if (!completed) reject(new RpcClosedError()); });
    await step(conn.request("initialize", { clientInfo: { ...CLIENT_INFO }, capabilities: { experimentalApi: isolated, requestAttestation: false } }));
    conn.notify("initialized");
    stage = "config";
    const facts = readDotConfigFacts(await step(conn.request("config/read", {})));
    const problem = dotConfigProblem(facts, version);
    if (problem) {
      if (!facts.reservedMcpServers.length) stage = "features";
      throw new Error(problem);
    }
    stage = "check";
    const model = s.model ?? input.model ?? value(deps.defaultModel) ?? facts.model;
    let check = await step(deps.ensureToolCheck({ version, model, fingerprint: facts.fingerprint, force: false }));
    if (check.configFingerprint !== facts.fingerprint || check.version !== version || check.model !== model) {
      check = await step(deps.ensureToolCheck({ version, model, fingerprint: facts.fingerprint, force: true }));
    }
    // Existing successful probes legitimately contain opendots_dot and the three
    // MCP resource helpers. Requiring visibleTools=[] would reject every valid Dot.
    if (!check.ok || check.configFingerprint !== facts.fingerprint || check.version !== version || check.model !== model) {
      throw new Error(`Codex ${version} 的纯文字问答工具核对未通过${check.message ? `：${check.message}` : ""}`);
    }
    stage = "catalog";
    const catalog = await step(deps.modelCatalog(version));
    const params = buildSummaryThreadParams({
      cwd: input.dirs.cwd, developerInstructions: s.systemPrompt, model, effort: s.effort ?? input.effort,
      toolTimeoutSec: value(deps.toolTimeoutSec), userMcpServers: facts.mcpServers, modelCatalogJson: catalog,
      autoCompactTokenLimit: null, tmpDir: input.dirs.tmpDir,
    });
    const config = params.config!;
    config.features = { ...(record(config.features) ? config.features : {}), hooks: false, plugin_hooks: false, shell_snapshot: false };
    config.history = { persistence: "none" };
    config.tools = { ...(record(config.tools) ? config.tools : {}), update_plan: { enabled: false } };
    // This experimental field is used only on source-verified versions. Unknown
    // fields on older Codex are ignored, so sending it everywhere is not a lock.
    const start: ParamsOf<"thread/start"> & { isolatedDynamicTools?: true; dynamicTools?: []; environments?: [] } = params;
    if (isolated) Object.assign(start, { isolatedDynamicTools: true, dynamicTools: [], environments: [], baseInstructions: BASE_INSTRUCTIONS, developerInstructions: s.systemPrompt });
    stage = "thread";
    const response = await step(conn.request("thread/start", start, { onResult: (r) => { threadId = r.thread.id; } })) as ThreadOpenResponse & { isolatedDynamicTools?: boolean };
    if (isolated && response.isolatedDynamicTools !== true) throw new Error("Codex 没有确认纯文字问答的工具隔离已生效");
    const sb = checkSandbox(response, DOT_SANDBOX_EXPECTATION);
    if (!sb.matches) {
      stage = "sandbox";
      throw new Error(`纯文字问答的沙箱核对未通过：${sb.message}`);
    }
    if (response.thread.ephemeral !== true || response.thread.path || response.thread.parentThreadId || response.thread.forkedFromId) {
      throw new Error("Codex 没有建立独立且不持久化的临时问答线程");
    }
    stage = "mcp";
    let cursor: string | null = null;
    const cursors = new Set<string>();
    for (let page = 0; ; page++) {
      const statuses: ResultOf<"mcpServerStatus/list"> = await step(conn.request("mcpServerStatus/list", cursor ? { threadId: threadId!, cursor } : { threadId: threadId! }));
      for (const server of statuses.data) {
        if (server.runtimeStatus !== "disabled" || !record(server.tools) || Object.keys(server.tools).length || !Array.isArray(server.resources) || server.resources.length || !Array.isArray(server.resourceTemplates) || server.resourceTemplates.length) {
          throw new Error(`纯文字问答的 MCP 服务 ${server.name} 没有完全关闭`);
        }
      }
      if (!statuses.nextCursor) break;
      if (page >= 49 || cursors.has(statuses.nextCursor)) throw new Error("纯文字问答的 MCP 状态清单不完整");
      cursors.add(statuses.nextCursor);
      cursor = statuses.nextCursor;
    }
    stage = "account";
    costSource = await step(detectCodexCostSource(conn, response.modelProvider ?? facts.modelProvider, {
      timers, timeoutMs: deps.accountReadTimeoutMs ?? 10_000,
    }));
    const turn = { threadId: threadId!, input: textInput(s.prompt) };
    active();
    stage = "send";
    authorizing = true;
    s.beforeSend();
    authorizing = false;
    active();
    sent = true;
    // No await between the final authorization callback and the actual question.
    await step(conn.request("turn/start", turn, { onResult: (r) => {
      if (turnId && turnId !== r.turn.id) throw new Error("纯文字问答的轮次编号不一致");
      turnId = r.turn.id;
    } }));
    stage = "response";
    const outcome = await step(done);
    if (outcome.status !== "completed") throw new Error(`纯文字问答没有完成（${String(outcome.status)}）`);
    const text = [...texts.values()].reverse().find((t) => t.trim() !== "");
    if (!text) throw new Error("Codex 没有返回问答文字");
    reply = text;
  } catch (e) {
    // Preserve the caller's typed budget or permission refusal.
    if (authorizing) throw e;
    throw Object.assign(new Error(`Codex 的纯文字问答失败：${errorMessage(e)}`), { answerStage: stage });
  } finally {
    finished = true;
    timers.clearTimeout(timeout);
    s.signal?.removeEventListener("abort", onAbort);
    if (conn && threadId && !conn.isClosed) void conn.request("thread/unsubscribe", { threadId }).catch(() => {});
    if (child) {
      try { await terminate(child); }
      catch {
        cleanupFailed = true;
        deps.logger?.warn("Codex 的纯文字问答进程未能结束", { processId: child.processId });
      }
    }
  }
  // A cleanup problem cannot replace a more specific startup failure.
  if (cleanupFailed) throw Object.assign(new Error("Codex 的纯文字问答进程未能结束"), { answerStage: "cleanup" });
  return reply;
}
