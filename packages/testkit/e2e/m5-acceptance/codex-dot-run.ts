// SPDX-License-Identifier: GPL-3.0-or-later
// 里程碑 5 Codex 大脑的验收流程（m5-spec 12.5 "Codex 大脑"第 1～9 项，加上 17.4 的 V44 观察）。入口是 real-m5-codex-dot.ts。
// 平台在本进程里起（createOpenDots），临时数据目录、临时 HOME、另一个端口（不碰 7787）；Dot 和 Codex Agent 的 app-server
// 用 cfg.codexHome（真跑是你的 ~/.codex，干跑是临时的）。每项检查记期望和实际，写进 report.json；要人看的（摘要好不好之类）
// 存脱敏后的原文，标 needsReview。
//
// 检查分三种：硬检查（平台的行为，没通过就是没通过）；取决于模型照做的（model：干跑里是硬检查，真跑里没做到记为"没验证到"，
// 同样不算通过）；软检查（soft：观察项，没达到只提醒）。
import { appendFileSync, existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import {
  CODEX_RUNTIME_ID,
  accountIdFor,
  type AgentRuntime,
  type Command,
  type CommandBodyInput,
  type Delivery,
  type DotCompaction,
  type DotMessage,
  type DotSession,
  type DotTurn,
} from "@opendots/contracts";
import { createOpenDots, createProcessManager, type OpenDots } from "@opendots/server";
import { makeRepo } from "../../src/index.ts";
import { serialize } from "../m2-acceptance/run.ts";
import { USER_SERVICE_PORT, connectWeb, freePort, type WebApi, type WebResponse } from "../m3-acceptance/web.ts";
import { authFilePresent, configDiff, listSessionFiles, scanForJwt, snapshotConfig, type ConfigSnapshot } from "./codex-dot-guard.ts";
import { CHIEF_CHARTER, CHIEF_NAME, SPECIALIST_CHARTER, SPECIALIST_NAME, TEXT, filler, type CodexDotMarkers } from "./codex-dot-text.ts";
import { CodexWireTap, redactText, type CodexWireEntry, type RedactHits } from "./codex-dot-wire.ts";
import type { DryBrain, DryBrainIds } from "./codex-dot-dry.ts";

// 平台写给 Dot 的几句话的开头（server 的 dot/external/content.ts、runtime.ts，dot/runtime.ts 的 COMPACTION_FLUSH_TEXT）
export const RESEED_PREFIX = "上下文刚压缩过";
export const RESTART_TURN_PREFIX = "平台重启";
export const MISSED_PREFIX = "上一轮中途断了";

/** Dot 的 app-server 里只该出现的条目类型（m5-spec 2.9、3.3）：别的都是自带工具。 */
export const DOT_ITEM_TYPES = ["userMessage", "agentMessage", "reasoning", "mcpToolCall", "contextCompaction", "hookPrompt", "functionCallOutput"];

export const ITEMS: Record<number, string> = {
  0: "准备：平台、Codex 条目、项目、两个 Codex 大脑的 Dot",
  1: "第 1 项：总管 Dot 只经 MCP 工具做事（V44）",
  2: "第 2 项：派只读 Codex Agent、收到汇报",
  3: "第 3 项：插话（Dot 在跑、MCP 工具在跑）",
  8: "第 8 项：两次唤醒之间的缓存命中",
  4: "第 4 项：手动压缩（存记忆、远程压缩、补发、tokensAfter）",
  5: "第 5 项：第一层兜底（Codex 一轮中途自己压缩）",
  6: "第 6 项：第二层兜底（换模型走接替）",
  7: "第 7 项：重启（空闲、一轮中途、线程找不到）",
  9: "第 9 项：花费标走订阅额度、额度百分比",
  10: "收尾：关闭、CODEX_HOME、令牌",
};
const ORDER = [0, 1, 2, 3, 8, 4, 5, 6, 7, 9, 10];

export interface CodexDotCheck {
  item: number;
  name: string;
  ok: boolean;
  soft?: boolean;
  unverified?: boolean;
  needsReview?: boolean;
  skipped?: boolean;
  expected?: string;
  observed?: string;
  detail?: string;
}

export interface CodexDotConfig {
  mode: "real" | "dry";
  root: string;
  /** Dot 和 Codex Agent 的 app-server 用的 CODEX_HOME（设置 codex.codexHome）。 */
  codexHome: string;
  /** codex 可执行文件（设置 codex.binary），null 在 PATH 里找。 */
  codexBinary: string | null;
  hostEnv: Record<string, string>;
  totalTimeoutMs: number;
  stepTimeoutMs: number;
  /** 两个 Dot 加起来最多跑几轮（DotTurn），到了就停。 */
  maxDotTurns: number;
  model: string | null;
  model2: string | null;
  effort: string | null;
  /** 第 7 项第三段（线程找不到 → 短命 app-server 的一次性摘要）。 */
  resumeFailure: boolean;
  keepData: boolean;
  markers: CodexDotMarkers;
  signal?: AbortSignal;
  print?: (line: string) => void;
  /** 干跑：假 Responses 服务和它要的编号。 */
  dry?: { brain: DryBrain; ids: DryBrainIds; codexVersion: string | null };
}

export interface CodexDotResult {
  ok: boolean;
  root: string;
  reportFile: string;
  checks: CodexDotCheck[];
  failure: string | null;
  summary: string;
}

interface StepRecord {
  item: number;
  startedAt: string;
  endedAt: string | null;
  outcome: string;
}

interface ReviewItem {
  item: number;
  what: string;
  text: string;
}

interface Hold {
  type: string;
  dotId: string;
  when: "before" | "after";
  used: boolean;
  enteredAt: string | null;
  gate: Promise<void>;
  open: () => void;
}

class StopRun extends Error {}

const clip = (s: string | null | undefined, n: number): string => {
  const t = s ?? "";
  return t.length > n ? `${t.slice(0, n)}…` : t;
};
const oneLine = (s: string | null | undefined, n: number): string => clip((s ?? "").replace(/\s+/g, " ").trim(), n);
const show = (v: unknown): string => (typeof v === "string" ? v : serialize(v));
const nowIso = () => new Date().toISOString();
const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
const enc = encodeURIComponent;

function ok200(r: WebResponse, what: string): Record<string, any> {
  if (r.status !== 200) throw new Error(`${what}：HTTP ${r.status} ${oneLine(serialize(r.body), 400)}`);
  return ((r.body as { result?: unknown }).result ?? r.body) as Record<string, any>;
}

/** 一条 Dot 消息里的文字（user 的文字段、assistant 的文字段，system 的 content）。 */
export function messageText(m: DotMessage): string {
  const msg = m.message as { content?: unknown } | null;
  if (!msg) return "";
  if (typeof msg.content === "string") return msg.content;
  if (!Array.isArray(msg.content)) return "";
  return (msg.content as { type?: string; text?: string }[])
    .filter((c) => c.type === "text" && typeof c.text === "string")
    .map((c) => c.text!)
    .join("\n");
}

/** 模型：从检测出的列表里挑两个不同的（第二个给第 6 项换模型用，优先挑名字里有 mini 的）。 */
export function pickModels(models: readonly string[], want: string | null, want2: string | null): { a: string | null; b: string | null } {
  const a = want ?? models[0] ?? null;
  const b = want2 ?? models.find((m) => m !== a && /mini/i.test(m)) ?? models.find((m) => m !== a) ?? null;
  return { a, b };
}

// ======================================================================

export async function runM5CodexDot(cfg: CodexDotConfig): Promise<CodexDotResult> {
  const startedMs = Date.now();
  const deadlineMs = startedMs + cfg.totalTimeoutMs;
  const root = resolve(cfg.root);
  const dry = cfg.mode === "dry";
  const m = cfg.markers;
  const dataDir = join(root, "data");
  const logFile = join(root, "platform.log");
  const progressFile = join(root, "progress.log");
  const reportFile = join(root, "report.json");
  const wireFile = join(root, "codex-wire.jsonl");
  const print = cfg.print ?? ((l: string) => console.log(l));
  const pollMs = dry ? 100 : 500;
  const stableMs = dry ? 800 : 4000;
  const logHits: RedactHits = { jwt: 0, bearer: 0, sk: 0, email: 0 };

  const progress = (msg: string) => {
    const line = redactText(`${new Date().toISOString().slice(11, 19)} ${msg}`, logHits);
    print(line);
    try {
      appendFileSync(progressFile, `${line}\n`);
    } catch {
      // 只是进度
    }
  };
  const log = (level: string, msg: string, data?: unknown) => {
    try {
      appendFileSync(logFile, `${redactText(`${new Date().toISOString()} ${level} ${msg} ${serialize(data)}`, logHits)}\n`);
    } catch {
      // 只是日志
    }
  };

  const checks: CodexDotCheck[] = [];
  const review: ReviewItem[] = [];
  type CheckOpts = { soft?: boolean; model?: boolean; review?: string; expected?: string; observed?: unknown; detail?: unknown; realOnly?: boolean };
  const check = (item: number, name: string, okv: boolean, o: CheckOpts = {}) => {
    const base: CodexDotCheck = {
      item,
      name,
      ok: okv,
      ...(o.expected !== undefined ? { expected: o.expected } : {}),
      ...(o.observed !== undefined ? { observed: clip(redactText(show(o.observed)), 2000) } : {}),
      ...(o.detail !== undefined ? { detail: clip(redactText(show(o.detail)), 4000) } : {}),
    };
    if (o.realOnly && dry) return void checks.push({ ...base, ok: true, skipped: true });
    if (o.review !== undefined) {
      review.push({ item, what: name, text: clip(redactText(o.review), 20_000) });
      base.needsReview = true;
    }
    if (!okv && o.soft) base.soft = true;
    else if (!okv && o.model && !dry) base.unverified = true;
    checks.push(base);
  };

  const steps: StepRecord[] = [];
  const obs: Record<string, unknown> = {};
  let failure: string | null = null;
  let stopped: string | null = null;
  const ports: number[] = [];
  const tap = new CodexWireTap({ file: wireFile });
  let app: OpenDots | null = null;
  let web: WebApi | null = null;
  const holds: Hold[] = [];
  const commandLog: { at: string; type: string; detail?: Record<string, unknown> }[] = [];
  const ids = { chief: "", specialist: "", projectId: "", workspaceId: "", repo: "" };
  let models: { list: string[]; a: string | null; b: string | null } = { list: [], a: null, b: null };
  let usageSettings: Record<string, unknown> | null = null;

  const A = (): OpenDots => {
    if (!app) throw new Error("平台没有在跑");
    return app;
  };
  const W = (): WebApi => {
    if (!web) throw new Error("网页没有配对");
    return web;
  };
  const run = async (body: CommandBodyInput): Promise<any> => {
    const out = await A().run("user", body);
    if (out.status === "rejected") throw new Error(`${body.type} 被拒绝：${out.code} ${out.message}`);
    return out.result;
  };

  // ---------- 守护：开始前 ----------
  const cfgBefore: ConfigSnapshot = snapshotConfig(cfg.codexHome);
  const sessionsBefore = new Set(listSessionFiles(cfg.codexHome));
  const authBefore = authFilePresent(cfg.codexHome);

  // ---------- 读模型 ----------
  const dotOf = (id: string) => A().store.get("dots", id);
  const sessionsOf = (dotId: string): DotSession[] => A().store.find("dotSessions", { dotId }).sort((x, y) => (x.startedAt < y.startedAt ? -1 : 1));
  const currentSession = (dotId: string): DotSession | null => {
    const d = dotOf(dotId);
    return d?.currentSessionId ? (A().store.get("dotSessions", d.currentSessionId) ?? null) : null;
  };
  const turnsOf = (dotId: string, since = ""): DotTurn[] =>
    A()
      .store.find("dotTurns", { dotId })
      .filter((t) => t.startedAt >= since)
      .sort((x, y) => (x.startedAt < y.startedAt ? -1 : 1));
  const rowsOf = (dotId: string, since = ""): DotMessage[] =>
    sessionsOf(dotId)
      .flatMap((s) => A().store.dotMessages(s.id, -1, 100_000))
      .filter((r) => r.createdAt >= since)
      .sort((x, y) => (x.createdAt < y.createdAt ? -1 : x.createdAt > y.createdAt ? 1 : x.ordinal - y.ordinal));
  const replyOf = (dotId: string, since: string): string =>
    rowsOf(dotId, since)
      .filter((r) => r.role === "assistant")
      .map(messageText)
      .filter((t) => t.trim() !== "")
      .join("\n");
  const userTextOf = (dotId: string, since: string): string =>
    rowsOf(dotId, since)
      .filter((r) => r.role === "user")
      .map(messageText)
      .join("\n");
  const compactionsOf = (dotId: string, since = ""): DotCompaction[] =>
    A()
      .store.find("dotCompactions", { dotId })
      .filter((c) => c.startedAt >= since)
      .sort((x, y) => (x.startedAt < y.startedAt ? -1 : 1));
  const deliveriesOf = (dotId: string): Delivery[] => A().store.find("deliveries", { dotId });
  const totalTurns = () => (ids.chief ? turnsOf(ids.chief).length : 0) + (ids.specialist ? turnsOf(ids.specialist).length : 0);
  const wireDot = (dotId: string, since = ""): CodexWireEntry[] => tap.of("dot", dotId).filter((e) => e.at >= since);
  const mcpDone = (dotId: string, since: string) => wireDot(dotId, since).filter((e) => e.method === "item/completed" && e.summary.type === "mcpToolCall");
  const firstAt = (es: CodexWireEntry[], pred: (e: CodexWireEntry) => boolean): CodexWireEntry | null => es.find(pred) ?? null;
  const latestDotProcess = (dotId: string) => [...tap.spawns].reverse().find((s) => s.owner === "dot" && s.ownerId === dotId && s.exitedAt === null && s.processId !== null) ?? null;

  // ---------- 等待 ----------
  const pauseAll = async (why: string) => {
    for (const id of [ids.chief, ids.specialist]) {
      if (!id || !app) continue;
      const d = dotOf(id);
      if (d && d.status !== "paused") await A().run("user", { type: "dot.pause", payload: { dotId: id, reason: "user" } }).catch(() => undefined);
    }
    progress(`${why}：两个 Dot 都暂停了`);
  };
  const budgetProblem = (): string | null => (totalTurns() > cfg.maxDotTurns ? `Dot 的轮次到了上限 ${cfg.maxDotTurns}（现在 ${totalTurns()}）` : null);
  const waitFor = async (what: string, cond: () => boolean | Promise<boolean>, timeoutMs: number): Promise<"ok" | "timeout"> => {
    const limit = Math.min(Date.now() + timeoutMs, deadlineMs);
    for (;;) {
      if (cfg.signal?.aborted) throw new StopRun(`被中断（在等 ${what} 时）`);
      try {
        if (await cond()) return "ok";
      } catch (e) {
        log("warn", `等待 ${what} 时出错`, e);
      }
      const why = budgetProblem();
      if (why) {
        await pauseAll(why);
        throw new StopRun(`${why}（在等 ${what} 时）`);
      }
      if (Date.now() >= limit) {
        if (Date.now() >= deadlineMs) throw new StopRun(`总时间到了（在等 ${what} 时）`);
        progress(`等不到 ${what}（超时）`);
        return "timeout";
      }
      await sleep(pollMs);
    }
  };
  /** Dot 停下来了：投递送达（或丢弃）、没有没结束的轮次、不在压缩、没有待送的投递（暂停的不看），连续 stableMs 都这样。 */
  const settled = (dotId: string, deliveryId: string | null): boolean => {
    const d = dotOf(dotId);
    if (!d) return false;
    if (deliveryId) {
      const dl = A().store.get("deliveries", deliveryId);
      if (!dl || (dl.status !== "delivered" && dl.status !== "dropped")) return false;
    }
    if (d.compacting || d.status === "running") return false;
    if (turnsOf(dotId).some((t) => t.endedAt === null)) return false;
    if (d.status !== "paused" && deliveriesOf(dotId).some((x) => x.status === "pending")) return false;
    return true;
  };
  const waitSettled = async (dotIds: string[], deliveryId: string | null, what: string, timeoutMs = cfg.stepTimeoutMs, extra: () => boolean = () => true): Promise<"ok" | "timeout"> => {
    let since: number | null = null;
    return waitFor(
      what,
      () => {
        const now = dotIds.every((id, i) => settled(id, i === 0 ? deliveryId : null)) && extra();
        if (!now) {
          since = null;
          return false;
        }
        since ??= Date.now();
        return Date.now() - since >= stableMs;
      },
      timeoutMs,
    );
  };
  const send = async (dotId: string, text: string): Promise<{ deliveryId: string; at: string }> => {
    const at = nowIso();
    const r = (await run({ type: "dot.message.send", payload: { dotId, text } })) as { deliveryId: string };
    return { deliveryId: r.deliveryId, at };
  };
  /** 发一条消息、等 Dot 停下来，返回回复（这期间 assistant 的文字）。 */
  const say = async (dotId: string, text: string, what: string, timeoutMs = cfg.stepTimeoutMs): Promise<{ deliveryId: string; at: string; reply: string; waited: "ok" | "timeout" }> => {
    const s = await send(dotId, text);
    const waited = await waitSettled([dotId], s.deliveryId, what, timeoutMs);
    return { ...s, reply: replyOf(dotId, s.at), waited };
  };

  // ---------- 平台 ----------
  const installSpy = (a: OpenDots) => {
    const bus = a.bus;
    const orig = bus.submit;
    bus.submit = async (cmd: Command) => {
      const type = cmd.body.type;
      const p = (cmd.body.payload ?? {}) as Record<string, unknown>;
      if (type === "dot.pause" || type === "dot.resume" || type === "dot.compact" || type === "dot.update" || type.startsWith("dot.compaction")) {
        commandLog.push({ at: nowIso(), type, detail: { dotId: p.dotId ?? null, reason: p.reason ?? null, builtinTool: p.builtinTool ?? null, builtinInferred: p.builtinInferred ?? null, trigger: p.trigger ?? null } });
      }
      const h = holds.find((x) => !x.used && x.type === type && p.dotId === x.dotId);
      if (h) h.used = true;
      if (h?.when === "before") {
        h.enteredAt = nowIso();
        await h.gate;
      }
      const r = await orig.call(bus, cmd);
      if (h?.when === "after") {
        h.enteredAt = nowIso();
        await h.gate;
      }
      return r;
    };
  };
  const hold = (type: string, dotId: string, when: "before" | "after"): Hold => {
    let open!: () => void;
    const gate = new Promise<void>((r) => (open = r));
    const h: Hold = { type, dotId, when, used: false, enteredAt: null, gate, open };
    holds.push(h);
    return h;
  };
  const release = (h: Hold) => {
    h.open();
    const i = holds.indexOf(h);
    if (i >= 0) holds.splice(i, 1);
  };

  const startApp = async (label: string): Promise<void> => {
    const port = await freePort();
    if (port === USER_SERVICE_PORT) throw new Error("拿到的端口是 7787，不用");
    const a = createOpenDots({
      dataDir,
      masterKeyFile: join(root, "keys", "master.key"),
      port,
      hostEnv: cfg.hostEnv,
      logger: { info: (msg, d) => log("info", msg, d), warn: (msg, d) => log("warn", msg, d), error: (msg, d) => log("error", msg, d) },
      // 进程照样由平台的进程管理器起、登记、结束；包一层只是旁听 codex app-server 的标准输入输出
      // 干跑在用户命名空间里：systemd 的 scope 起不了子进程（spawn systemd-run 报 ENOENT），用进程组
      processManager: tap.wrap(cfg.dry ? (deps) => createProcessManager({ ...deps, linux: { ...deps.linux, force: "pgroup" } }) : createProcessManager),
    });
    app = a;
    installSpy(a);
    await a.start();
    if (!a.http || !a.pairing) throw new Error("平台的 HTTP 服务没起来");
    if (a.http.port === USER_SERVICE_PORT) throw new Error("平台监听在 7787 上，停下");
    ports.push(a.http.port);
    web = await connectWeb(a.http.port, a.pairing.issue());
    progress(`平台（${label}）在 127.0.0.1:${a.http.port}，网页已配对；进程隔离：${await a.processes.strategy()}`);
  };
  const stopApp = async (): Promise<string | null> => {
    const a = app;
    app = null;
    web = null;
    if (!a) return null;
    try {
      await a.stop();
      return null;
    } catch (e) {
      return (e as Error).stack ?? String(e);
    } finally {
      for (const h of holds.splice(0)) h.open();
    }
  };

  // ---------- 一步 ----------
  const runStep = async (item: number, fn: () => Promise<string>): Promise<boolean> => {
    if (!stopped && cfg.signal?.aborted) stopped = "被中断（Ctrl-C）";
    if (!stopped && Date.now() >= deadlineMs) stopped = "总时间到了";
    if (!stopped) stopped = budgetProblem();
    if (stopped) {
      steps.push({ item, startedAt: nowIso(), endedAt: nowIso(), outcome: `没跑：${stopped}` });
      check(item, "跑完了这一步", false, { detail: `没跑：${stopped}` });
      progress(`== ${ITEMS[item]}：没跑（${stopped}）`);
      return false;
    }
    const rec: StepRecord = { item, startedAt: nowIso(), endedAt: null, outcome: "" };
    steps.push(rec);
    progress(`== ${ITEMS[item]}（到这里 Dot 一共 ${totalTurns()} 轮）`);
    try {
      rec.outcome = await fn();
      check(item, "跑完了这一步", true);
      progress(`   ${oneLine(rec.outcome, 300)}`);
      return true;
    } catch (e) {
      rec.outcome = `出错：${(e as Error).message}`;
      check(item, "跑完了这一步", false, { detail: (e as Error).stack ?? String(e) });
      progress(`   出错：${(e as Error).message}`);
      if (e instanceof StopRun) stopped = e.message;
      return false;
    } finally {
      rec.endedAt = nowIso();
    }
  };

  const getBrain = async (dotId: string) => ok200(await W().get(`/dots/${enc(dotId)}/brain`), "读大脑卡片");
  const brainOf = (dotId: string) => {
    const b = dotOf(dotId)?.brain;
    if (!b || b.kind === "api") throw new Error("不是外部大脑");
    return b;
  };

  let stopError: string | null = null;
  try {
    mkdirSync(root, { recursive: true });
    // ======================= 准备 =======================
    const setupOk = await runStep(0, async () => {
      await startApp("第一次启动");
      await run({
        type: "settings.update",
        payload: {
          patch: {
            codex: { codexHome: cfg.codexHome, ...(cfg.codexBinary ? { binary: cfg.codexBinary } : {}) },
            executor: { steerMergeWindowMs: 100 },
            // 巡检一天一次：验收期间不会被巡检叫醒
            patrol: { intervalMin: 1440 },
          },
        },
      });
      const since = nowIso();
      await run({ type: "runtime.probe", payload: { runtimeId: CODEX_RUNTIME_ID } });
      let rt: AgentRuntime | null | undefined;
      const r = await waitFor(
        "Codex 条目检测完（ready）",
        () => {
          rt = A().store.get("agentRuntimes", CODEX_RUNTIME_ID);
          return !!rt && rt.status.probedAt !== null && rt.status.probedAt >= since && rt.status.state === "ready";
        },
        120_000,
      );
      rt = A().store.get("agentRuntimes", CODEX_RUNTIME_ID);
      obs.runtime = rt ? { state: rt.status.state, version: rt.status.version, message: rt.status.message, models: rt.status.models, enabled: rt.enabled } : null;
      check(0, "Codex 条目检测是 ready", r === "ok", { observed: obs.runtime });
      if (r !== "ok" || !rt) throw new Error(`Codex 条目不可用：${oneLine(show(obs.runtime), 300)}`);
      check(0, "Codex 版本是 0.169.0（这一版核对过）", rt.status.version?.includes("0.169.0") === true, { soft: true, observed: rt.status.version });
      models = { list: [...rt.status.models], ...pickModels(rt.status.models, cfg.model, cfg.model2) };
      check(0, "从检测出的模型列表里挑到 Dot 的模型", models.a !== null, { observed: models });
      check(0, "挑到第二个模型（第 6 项换模型用）", models.b !== null && models.b !== models.a, { observed: models });
      if (!models.a) throw new Error("没有可用的 Codex 模型");
      // 建 Codex 大脑的 Dot 之前，条目的 dotToolCheck 要已经核对过（m5-spec 3.3）
      const tcWait = await waitFor("Codex 条目的 dotToolCheck 核对完", () => A().store.get("agentRuntimes", CODEX_RUNTIME_ID)?.status.dotToolCheck?.ok !== undefined, 180_000);
      const tc0 = A().store.get("agentRuntimes", CODEX_RUNTIME_ID)?.status.dotToolCheck ?? null;
      check(0, "条目的 dotToolCheck 核对通过", tcWait === "ok" && tc0?.ok === true, { observed: tc0 });
      if (tc0?.ok !== true) throw new Error(`dotToolCheck 没通过：${oneLine(show(tc0), 300)}`);

      ids.repo = makeRepo(join(root, "repo"), { "README.md": `${m.readmeLine}\n\n验收 OpenDots 里程碑 5 Codex 大脑的小仓库。\n` });
      const prj = (await run({ type: "project.create", payload: { name: "m5-codex", rootPath: ids.repo, isGitRepo: true, defaultBranch: "main" } })) as { projectId: string; workspaceId: string };
      ids.projectId = prj.projectId;
      ids.workspaceId = prj.workspaceId;
      const brain = { kind: "codex" as const, runtimeId: CODEX_RUNTIME_ID, model: models.a, effort: cfg.effort, contextWindow: null };
      const budget = { daily: { kind: "none" as const }, monthly: { kind: "none" as const } };
      ids.chief = ((await run({ type: "dot.create", payload: { name: CHIEF_NAME, charter: CHIEF_CHARTER, role: "chief", model: null, projectIds: [], brain, budget } })) as { dotId: string }).dotId;
      ids.specialist = (
        (await run({ type: "dot.create", payload: { name: SPECIALIST_NAME, charter: SPECIALIST_CHARTER, role: "specialist", model: null, projectIds: [prj.projectId], brain, budget } })) as {
          dotId: string;
        }
      ).dotId;
      if (cfg.dry) Object.assign(cfg.dry.ids, { chiefId: ids.chief, specialistId: ids.specialist, workspaceId: ids.workspaceId });
      return `Codex ${rt.status.version}，模型 ${models.a}（第二个 ${models.b ?? "没有"}），项目 ${ids.projectId}，总管 ${ids.chief}，专员 ${ids.specialist}`;
    });
    if (!setupOk) throw new StopRun("准备没做完");

    // ======================= 第 1 项 =======================
    await runStep(1, async () => {
      const r = await say(ids.chief, TEXT.hello(), "总管回第一条消息");
      const calls = mcpDone(ids.chief, r.at);
      obs.item1 = { reply: clip(r.reply, 500), calls: calls.map((c) => ({ server: c.summary.server, tool: c.summary.tool, status: c.summary.status })) };
      check(1, "总管 Dot 用 Codex 大脑回了话", r.waited === "ok" && r.reply.trim() !== "", { model: true, observed: clip(r.reply, 300) });
      const tools = calls.map((c) => String(c.summary.tool));
      check(1, "这一轮调了 OpenDots 的 MCP 工具（capabilities、dot_list）", tools.includes("capabilities") && tools.includes("dot_list"), { model: true, observed: tools });
      check(1, "MCP 工具调用都经 opendots_dot 服务、都成功", calls.length > 0 && calls.every((c) => c.summary.server === "opendots_dot" && c.summary.status === "completed"), { observed: obs.item1 });
      const brain = await getBrain(ids.chief);
      const tc = brain.dotToolCheck as { ok: boolean; visibleTools: string[]; version: string | null; message: string | null; failure?: string } | null;
      obs.brainCard = { process: brain.process ?? null, selfCheck: brain.selfCheck ?? null, costSource: brain.costSource ?? null, dotToolCheck: tc, labels: (brain.labels as { rule: string }[] | undefined)?.map((l) => l.rule) ?? [] };
      check(1, "dotToolCheck 通过（离线核对 Dot 线程只看得到 OpenDots 的工具）", tc?.ok === true, { observed: tc });
      // 另外只许有 3 个 MCP 资源工具（挂了 MCP 服务就有、关不掉，m5-spec 3.3、D-310）
      const resourceTools = ["list_mcp_resources", "list_mcp_resource_templates", "read_mcp_resource"];
      check(1, "核对看到的工具名只有 opendots_dot 命名空间里的和 3 个 MCP 资源工具", !!tc && tc.visibleTools.some((n) => n.includes("opendots_dot")) && tc.visibleTools.every((n) => n.includes("opendots_dot") || resourceTools.some((r) => n.endsWith(`/${r}`) || n === r)), { observed: tc?.visibleTools });
      const selfCheck = brain.selfCheck as { ok?: boolean } | null | undefined;
      check(1, "Dot 线程的自检通过", selfCheck?.ok !== false, { observed: selfCheck ?? null });
      const acct = wireDot(ids.chief).find((e) => e.kind === "response" && e.method === "account/read");
      const cfgRead = wireDot(ids.chief).find((e) => e.kind === "response" && e.method === "config/read");
      const started = wireDot(ids.chief).find((e) => e.kind === "response" && (e.method === "thread/start" || e.method === "thread/resume"));
      obs.v44 = { accountRead: acct?.summary ?? null, configRead: cfgRead?.summary ?? null, thread: started?.summary ?? null };
      check(1, "生效的提供方是内置的 openai（config/read）", (cfgRead?.summary.modelProvider ?? "openai") === "openai" && cfgRead?.summary.hasOpenaiBaseUrl === dry, { observed: cfgRead?.summary ?? null });
      check(1, "线程的 modelProvider 是 openai、模型是挑的那个", started?.summary.modelProvider === "openai" && started.summary.model === models.a, { observed: started?.summary ?? null });
      const acc = (acct?.summary.account ?? null) as { type?: string | null } | null;
      check(1, dry ? "account/read 读得出登录方式（干跑是假的 API 密钥：apiKey）" : "account/read 读出 ChatGPT 登录（只记有没有邮箱、套餐）", acc?.type === (dry ? "apiKey" : "chatgpt"), { observed: acct?.summary ?? null });
      return `回复：${oneLine(r.reply, 120)}；调了 ${tools.join("、") || "没有工具"}；登录 ${acc?.type ?? "?"}`;
    });

    // ======================= 第 2 项 =======================
    await runStep(2, async () => {
      const t0 = nowIso();
      await send(ids.chief, TEXT.dispatch(m, { name: SPECIALIST_NAME, id: ids.specialist }, ids.workspaceId));
      const woOf = () => A().store.find("workOrders", { issuerDotId: ids.chief }).find((w) => w.createdAt >= t0) ?? null;
      const chiefGot = (woId: string) => deliveriesOf(ids.chief).some((d) => d.kind === "work_order_result" && d.status === "delivered" && d.attrs.work_order === woId);
      const r = await waitSettled([ids.chief, ids.specialist], null, "任务单走完、总管收到结果", cfg.stepTimeoutMs * 2, () => {
        const wo = woOf();
        return !!wo && ["completed", "partially_completed", "failed", "rejected", "canceled"].includes(wo.status) && (wo.status !== "completed" || chiefGot(wo.id));
      });
      const wo = woOf();
      const agents = A().store.find("agents", {}).filter((a) => a.dotId === ids.specialist && a.createdAt >= t0);
      const ag = agents[0] ?? null;
      const report = ag ? deliveriesOf(ids.specialist).find((d) => d.kind === "agent_report" && d.agentId === ag.id) : undefined;
      const result = wo ? deliveriesOf(ids.chief).find((d) => d.kind === "work_order_result" && d.attrs.work_order === wo.id) : undefined;
      obs.item2 = {
        waited: r,
        workOrder: wo ? { id: wo.id, title: wo.title, status: wo.status, dotId: wo.dotId } : null,
        agents: agents.map((a) => ({ id: a.id, runtimeId: a.runtimeId, preset: a.preset, status: a.status, workOrderId: a.workOrderId, model: a.model })),
        reportDelivered: report ? { status: report.status, text: clip(report.text, 800) } : null,
        resultDelivered: result ? { status: result.status, text: clip(result.text, 800) } : null,
      };
      check(2, "总管下了一张给专员的任务单", wo !== null && wo.dotId === ids.specialist, { model: true, observed: obs.item2 });
      check(2, "专员接了单、派了一个 Codex 的 Agent", ag !== null && ag.runtimeId === CODEX_RUNTIME_ID && (wo === null || ag.workOrderId === wo.id), { model: true, observed: obs.item2 });
      check(2, "Agent 是只读的（read_only）", ag?.preset === "read_only", { model: true, observed: ag?.preset ?? null });
      check(2, "Agent 的汇报送到了专员", report?.status === "delivered", { model: true, observed: report?.status ?? null });
      check(2, "汇报里有 README.md 的第一行", report?.text.includes(m.readmeLine) === true, { model: true, observed: clip(report?.text, 400) });
      check(2, "任务单交回（completed），总管收到结果", wo?.status === "completed" && result?.status === "delivered", { model: true, observed: { status: wo?.status, result: result?.status } });
      const reply = replyOf(ids.chief, t0);
      check(2, "总管把第一行告诉了你", reply.includes(m.tag), { model: true, soft: !dry, observed: clip(reply, 300) });
      const agentWire = ag ? tap.of("agent", ag.id) : [];
      const agentThread = agentWire.find((e) => e.kind === "response" && e.method === "thread/start");
      obs.agentThread = agentThread?.summary ?? null;
      check(2, "Agent 的 Codex 线程用内置的 openai 提供方", agentThread?.summary.modelProvider === "openai", { observed: agentThread?.summary ?? null });
      const acc = A().store.get("accounts", accountIdFor(CODEX_RUNTIME_ID));
      obs.accountAfterAgent = acc?.lastSnapshot ?? null;
      if (report) review.push({ item: 2, what: "Agent 交的汇报（原文，脱敏）", text: redactText(report.text) });
      return `任务单 ${wo?.status ?? "没下"}，Agent ${ag?.status ?? "没派"}（${ag?.preset ?? "?"}），总管 ${result?.status ?? "没收到结果"}`;
    });

    // ======================= 第 3 项 =======================
    await runStep(3, async () => {
      // 3a：Dot 在跑（两次工具调用之间、模型在采样）时插话
      const turns0 = turnsOf(ids.chief).length;
      const s1 = await send(ids.chief, TEXT.steer1Start());
      const w1 = await waitFor("第一次工具调用做完", () => mcpDone(ids.chief, s1.at).length >= 1, cfg.stepTimeoutMs);
      const runningAtSteer = turnsOf(ids.chief, s1.at).some((t) => t.endedAt === null);
      const steerAt = nowIso();
      const st1 = await send(ids.chief, TEXT.steer1(m));
      await waitSettled([ids.chief], st1.deliveryId, "插话那一轮结束");
      const steerReq = firstAt(wireDot(ids.chief, steerAt), (e) => e.kind === "request" && e.method === "turn/steer");
      const steerResp = steerReq ? wireDot(ids.chief, steerAt).find((e) => e.kind === "response" && e.method === "turn/steer" && e.id === steerReq.id && e.processId === steerReq.processId) : undefined;
      const batch1 = turnsOf(ids.chief, s1.at).filter((t) => t.purpose === "batch");
      const reply1 = replyOf(ids.chief, s1.at);
      obs.steer1 = { waitedFirstTool: w1, runningAtSteer, steerRequest: steerReq?.summary ?? null, steerResponse: steerResp?.summary ?? null, batchTurns: batch1.length, turnsBefore: turns0, reply: clip(reply1, 300) };
      check(3, "插话时 Dot 的这一轮还在跑", runningAtSteer, { model: true, observed: obs.steer1 });
      check(3, "Dot 在跑时插话走 turn/steer，Codex 接受了", !!steerReq && !!steerResp && steerResp.summary.error === undefined, { observed: obs.steer1 });
      check(3, "插话没有另开一轮（还是一轮 batch）", batch1.length === 1, { observed: batch1.map((t) => ({ id: t.id, errorKind: t.errorKind })) });
      check(3, "回复里带上了插话的暗号", reply1.includes(m.steer1), { model: true, observed: clip(reply1, 300) });

      // 3b：MCP 工具在跑（memory_create 挡在总线门口）时插话
      const h = hold("memory.create", ids.chief, "before");
      const s2 = await send(ids.chief, TEXT.steer2Start(m));
      const entered = await waitFor("memory_create 进到平台", () => h.enteredAt !== null, cfg.stepTimeoutMs);
      let steer2: { at: string; deliveryId: string } | null = null;
      if (entered === "ok") {
        steer2 = await send(ids.chief, TEXT.steer2(m));
        await waitFor("插话发给 Codex", () => wireDot(ids.chief, steer2!.at).some((e) => e.kind === "response" && e.method === "turn/steer"), 30_000);
      }
      const releasedAt = nowIso();
      release(h);
      await waitSettled([ids.chief], steer2?.deliveryId ?? s2.deliveryId, "工具里插话那一轮结束");
      const es = wireDot(ids.chief, s2.at);
      const memStart = firstAt(es, (e) => e.method === "item/started" && e.summary.type === "mcpToolCall" && e.summary.tool === "memory_create");
      const memDone = firstAt(es, (e) => e.method === "item/completed" && e.summary.type === "mcpToolCall" && e.summary.tool === "memory_create");
      const steer2Req = steer2 ? firstAt(wireDot(ids.chief, steer2.at), (e) => e.kind === "request" && e.method === "turn/steer") : null;
      const steer2Resp = steer2Req ? es.find((e) => e.kind === "response" && e.method === "turn/steer" && e.id === steer2Req.id && e.processId === steer2Req.processId) : undefined;
      const mem = A().store.find("memories", { dotId: ids.chief }).find((x) => x.title === m.steerMemoTitle);
      const batch2 = turnsOf(ids.chief, s2.at).filter((t) => t.purpose === "batch");
      const reply2 = replyOf(ids.chief, s2.at);
      obs.steer2 = {
        entered,
        toolStartedMs: memStart?.ms ?? null,
        steerMs: steer2Req?.ms ?? null,
        steerResponse: steer2Resp?.summary ?? null,
        releasedAt,
        toolCompletedMs: memDone?.ms ?? null,
        toolStatus: memDone?.summary.status ?? null,
        memory: mem ? { id: mem.id, status: mem.status } : null,
        batchTurns: batch2.length,
        reply: clip(reply2, 300),
      };
      check(3, "Dot 调了 memory_create（停在平台门口）", entered === "ok", { model: true, observed: obs.steer2 });
      if (entered === "ok") {
        check(3, "MCP 工具在跑时插话走 turn/steer，Codex 接受了", !!steer2Req && !!steer2Resp && steer2Resp.summary.error === undefined, { observed: obs.steer2 });
        check(3, "插话落在 memory_create 的开始和结束之间", !!memStart && !!steer2Req && !!memDone && memStart.ms <= steer2Req.ms && steer2Req.ms <= memDone.ms, { observed: obs.steer2 });
        check(3, "工具没有被插话取消（completed，记忆建好了）", memDone?.summary.status === "completed" && !!mem, { observed: obs.steer2 });
        check(3, "插话没有另开一轮", batch2.length === 1, { observed: batch2.map((t) => ({ id: t.id, errorKind: t.errorKind })) });
        check(3, "回复里带上了插话的暗号", reply2.includes(m.steer2), { model: true, observed: clip(reply2, 300) });
      }
      return `在跑时插话 ${steerReq ? "走了 turn/steer" : "没走 turn/steer"}；工具里插话 ${steer2Req ? "走了 turn/steer" : "没走"}，工具 ${memDone?.summary.status ?? "?"}`;
    });

    // ======================= 第 8 项 =======================
    await runStep(8, async () => {
      const a = await say(ids.chief, TEXT.cache(1), "第一次唤醒");
      const b = await say(ids.chief, TEXT.cache(2), "第二次唤醒");
      const t1 = turnsOf(ids.chief, a.at).find((t) => t.purpose === "batch");
      const t2 = turnsOf(ids.chief, b.at).find((t) => t.purpose === "batch");
      const firstUsage = wireDot(ids.chief, b.at).find((e) => e.method === "thread/tokenUsage/updated");
      const last = (firstUsage?.summary.last ?? null) as { inputTokens?: number; cachedInputTokens?: number } | null;
      obs.cache = {
        wake1: t1 ? { input: t1.inputTokens, cacheRead: t1.cacheReadTokens, output: t1.outputTokens, requests: t1.modelRequests, costSource: t1.costSource } : null,
        wake2: t2 ? { input: t2.inputTokens, cacheRead: t2.cacheReadTokens, output: t2.outputTokens, requests: t2.modelRequests, costSource: t2.costSource } : null,
        wake2FirstSample: last,
      };
      check(8, "两次唤醒都记了轮次和用量", !!t1 && !!t2 && (t2.inputTokens ?? 0) > 0, { observed: obs.cache });
      check(8, "第二次唤醒的 cacheReadTokens > 0（缓存命中）", (t2?.cacheReadTokens ?? 0) > 0, { soft: !dry, observed: obs.cache });
      check(8, "第二次唤醒的第一次采样就有 cachedInputTokens", (last?.cachedInputTokens ?? 0) > 0, { soft: !dry, observed: last });
      return `第二次唤醒：输入 ${t2?.inputTokens ?? "?"}，缓存读 ${t2?.cacheReadTokens ?? "?"}`;
    });

    // ======================= 第 4 项 =======================
    await runStep(4, async () => {
      await say(ids.chief, TEXT.pref(), "告诉总管一个偏好");
      await run({ type: "dot.pause", payload: { dotId: ids.specialist, reason: "user" } });
      const w2 = await say(ids.chief, TEXT.wo2(m, { name: SPECIALIST_NAME, id: ids.specialist }), "总管下第二张单");
      const wo2 = A().store.find("workOrders", { issuerDotId: ids.chief }).find((w) => w.createdAt >= w2.at) ?? null;
      check(4, "第二张任务单下了、还没结束（专员暂停着）", !!wo2 && wo2.title.includes(m.wo2Title) && !["completed", "failed", "canceled", "rejected", "partially_completed"].includes(wo2.status), {
        model: true,
        observed: wo2 ? { title: wo2.title, status: wo2.status } : null,
      });
      const before = currentSession(ids.chief);
      const t0 = nowIso();
      const resp = await W().post(`/dots/${enc(ids.chief)}/compact`, {});
      check(4, "POST /dots/:id/compact 接受了", resp.status === 200, { observed: { status: resp.status, body: resp.body } });
      await waitFor("压缩记录出现", () => compactionsOf(ids.chief, t0).length > 0, 30_000);
      await waitSettled([ids.chief], null, "手动压缩做完", cfg.stepTimeoutMs, () => compactionsOf(ids.chief, t0).every((c) => c.status === "completed" || c.status === "failed"));
      const c = compactionsOf(ids.chief, t0)[0] ?? null;
      const flush = turnsOf(ids.chief, t0).find((t) => t.purpose === "memory_flush") ?? null;
      const flushWrites = flush ? A().store.find("memoryWrites", {}).filter((w) => w.byDotId === ids.chief && w.at >= flush.startedAt && (flush.endedAt === null || w.at <= flush.endedAt)) : [];
      const es = wireDot(ids.chief, t0);
      const compactReq = firstAt(es, (e) => e.kind === "request" && e.method === "thread/compact/start");
      const compactResp = compactReq ? es.find((e) => e.kind === "response" && e.method === "thread/compact/start" && e.id === compactReq.id) : undefined;
      const compItem = firstAt(es, (e) => e.method === "item/completed" && e.summary.type === "contextCompaction");
      const errors = es.filter((e) => e.method === "error" || (e.method === "turn/completed" && e.summary.status === "failed"));
      const after = currentSession(ids.chief);
      obs.compaction = {
        compaction: c ? { id: c.id, status: c.status, method: c.method, trigger: c.trigger, by: c.by, memoryFlush: c.memoryFlush, tokensBefore: c.tokensBefore, tokensAfter: c.tokensAfter, error: c.error, newSessionId: c.newSessionId } : null,
        flushTurn: flush ? { toolCalls: flush.toolCalls, errorKind: flush.errorKind } : null,
        flushWrites: flushWrites.map((w) => ({ op: w.op, title: (w.after as { title?: string } | null)?.title ?? null })),
        compactRequest: !!compactReq,
        compactResponse: compactResp?.summary ?? null,
        contextCompactionItem: !!compItem,
        errors: errors.map((e) => e.summary),
        sessionBefore: before ? { id: before.id, usage: before.usage, thread: before.nativeThreadId } : null,
        sessionAfter: after ? { id: after.id, usage: after.usage, thread: after.nativeThreadId, reseedPending: after.reseedPending } : null,
      };
      check(4, "压缩做完了（completed，method native，trigger manual）", c?.status === "completed" && c.method === "native" && c.trigger === "manual", { observed: obs.compaction });
      check(4, "先跑了存记忆那一轮（memory_flush）", !!flush, { observed: obs.compaction });
      check(4, "存记忆那一轮写了记忆", flushWrites.length > 0 && c?.memoryFlush === "done", { model: true, observed: { flushWrites: obs.compaction, memoryFlush: c?.memoryFlush } });
      check(4, "平台让 Codex 自己压缩（thread/compact/start），出了 contextCompaction 条目", !!compactReq && compactResp?.summary.error === undefined && !!compItem, { observed: obs.compaction });
      check(4, "只有 MCP 工具时远程压缩没出错（没有 error 通知、没有失败的轮次）", errors.length === 0, { observed: errors.map((e) => e.summary) });
      check(4, "压缩后记下了要补发（reseedPending）", after?.reseedPending !== null && after?.reseedPending !== undefined, { observed: after?.reseedPending ?? null });
      const t1 = nowIso();
      const q = await say(ids.chief, TEXT.afterCompact(), "压缩后问没结束的任务单");
      const userText = userTextOf(ids.chief, t1);
      const afterQ = currentSession(ids.chief);
      const firstExact = wireDot(ids.chief, t1).find((e) => e.method === "thread/tokenUsage/updated" && ((e.summary.last as { inputTokens?: number } | null)?.inputTokens ?? 0) > 0);
      const exactNext = (firstExact?.summary.last as { inputTokens?: number; totalTokens?: number } | null) ?? null;
      obs.afterCompaction = { reseedInBatch: userText.includes(RESEED_PREFIX), wo2InBatch: userText.includes(m.wo2Title), reseedPending: afterQ?.reseedPending ?? null, reply: clip(q.reply, 300), nextExact: exactNext };
      check(4, "下一批带上了补发（「上下文刚压缩过」、完整状态板）", userText.includes(RESEED_PREFIX), { observed: clip(userText, 600) });
      check(4, "补发的状态板里有没结束的第二张单", userText.includes(m.wo2Title), { observed: obs.afterCompaction });
      check(4, "补发后 reseedPending 清掉了", afterQ?.reseedPending === null, { observed: afterQ?.reseedPending ?? null });
      check(4, "补发后 Dot 知道手上没结束的任务单", q.reply.includes(m.wo2Title), { model: true, observed: clip(q.reply, 300) });
      // tokensAfter 等压缩后下一条真实读数到了才补记（m5-spec 压缩记录 completed 那一条）：问完再读一次压缩记录
      const cNow = (c ? compactionsOf(ids.chief, t0).find((x) => x.id === c.id) : null) ?? c;
      const est = cNow?.tokensAfter ?? null;
      const exact = exactNext?.inputTokens ?? null;
      check(4, "tokensAfter 和压缩后第一次真实读数对得上（相差在 3 倍以内）", est !== null && exact !== null && est > 0 && exact / est < 3 && est / exact < 3, {
        soft: true,
        observed: { tokensBefore: c?.tokensBefore ?? null, tokensAfter: est, nextExactInput: exact, nextExactTotal: exactNext?.totalTokens ?? null },
        review: `压缩前估算 ${c?.tokensBefore ?? "?"}，压缩后估算（tokensAfter）${est ?? "?"}，压缩后第一次真实读数（这一批的第一次采样，含补发和问题）输入 ${exact ?? "?"}、合计 ${exactNext?.totalTokens ?? "?"}。`,
      });
      return `压缩 ${c?.status ?? "没有"}（${c?.method ?? "?"}），存记忆 ${flushWrites.length} 条，补发 ${obs.afterCompaction && userText.includes(RESEED_PREFIX) ? "有" : "没有"}，tokensAfter ${est ?? "?"} / 真实 ${exact ?? "?"}`;
    });

    // ======================= 第 5 项 =======================
    await runStep(5, async () => {
      const settings = A().store.settings();
      usageSettings = { ...settings.usage };
      const s = currentSession(ids.chief);
      if (!s) throw new Error("总管没有会话");
      const lastExact = [...wireDot(ids.chief)].reverse().find((e) => e.method === "thread/tokenUsage/updated" && ((e.summary.last as { inputTokens?: number } | null)?.inputTokens ?? 0) > 0);
      const lastIn = (lastExact?.summary.last as { totalTokens?: number } | null)?.totalTokens ?? 0;
      const C = Math.max(s.usage?.tokens ?? 0, lastIn);
      const frac = settings.dotBrain.codexAutoCompactFraction;
      const L = Math.max(C + 3000, Math.ceil(C * 1.3));
      const Wn = Math.ceil(L / frac) + 1;
      const limit = Math.floor(Wn * frac);
      const F = limit - C + 4000;
      obs.layer1Plan = { contextNow: C, window: Wn, autoCompactLimit: limit, fillerTokens: F, fraction: frac };
      // 平台自己的触发点和硬线放到 Codex 的阈值上：这一项只看 Codex 自己压缩
      await run({ type: "settings.update", payload: { patch: { usage: { warnFraction: 0.99, hardFraction: 1, warnAbsoluteTokens: 10_000_000 } } } });
      await run({ type: "dot.update", payload: { dotId: ids.chief, brain: { ...brainOf(ids.chief), contextWindow: Wn } } });
      // 窗口在下一次开线程（thread/resume）时才下发：暂停再恢复，结束 app-server
      const proc = latestDotProcess(ids.chief);
      await run({ type: "dot.pause", payload: { dotId: ids.chief, reason: "user" } });
      if (proc) await Promise.race([tap.waitExit((x) => x.processId === proc.processId), sleep(30_000)]);
      await run({ type: "dot.resume", payload: { dotId: ids.chief } });
      const t0 = nowIso();
      const r = await say(ids.chief, TEXT.layer1(filler(F, m.tag)), "第一层兜底那一轮");
      const es = wireDot(ids.chief, t0);
      const open = firstAt(es, (e) => e.kind === "request" && (e.method === "thread/resume" || e.method === "thread/start"));
      const comp = firstAt(es, (e) => e.method === "item/completed" && e.summary.type === "contextCompaction");
      const compTurn = comp?.summary.turnId ?? null;
      const toolBefore = comp ? es.find((e) => e.method === "item/completed" && e.summary.type === "mcpToolCall" && e.ms < comp.ms && e.summary.turnId === compTurn) : undefined;
      const turnDone = comp ? es.find((e) => e.method === "turn/completed" && e.summary.turnId === compTurn) : undefined;
      const steerAfter = comp ? es.find((e) => e.kind === "request" && e.method === "turn/steer" && e.ms > comp.ms) : undefined;
      const cs = compactionsOf(ids.chief, t0);
      const byBrain = cs.find((c) => c.by === "brain") ?? null;
      const reseedRows = rowsOf(ids.chief, t0).filter((x) => x.role === "user" && messageText(x).includes(RESEED_PREFIX));
      const batches = turnsOf(ids.chief, t0).filter((t) => t.purpose === "batch");
      obs.layer1 = {
        open: open?.summary ?? null,
        compactionItem: comp ? { ms: comp.ms, turnId: compTurn } : null,
        toolBeforeCompaction: !!toolBefore,
        compactionInsideTurn: !!turnDone && !!comp && turnDone.ms > comp.ms,
        steerAfterCompaction: steerAfter?.summary ?? null,
        compactions: cs.map((c) => ({ by: c.by, trigger: c.trigger, method: c.method, status: c.status, memoryFlush: c.memoryFlush })),
        reseedRows: reseedRows.length,
        batchTurns: batches.map((t) => ({ errorKind: t.errorKind, modelRequests: t.modelRequests })),
        reply: clip(r.reply, 200),
      };
      // 窗口覆盖本身不下发（m5-spec 3.2 只下发 model_auto_compact_token_limit），线程配置里没有 model_context_window
      check(5, "恢复线程时下发了按改小的窗口算的自动压缩阈值（窗口本身不下发）", open?.summary.autoCompactTokenLimit === limit && open.summary.modelContextWindow === null, { observed: { want: { window: Wn, limit, modelContextWindow: null }, got: open?.summary ?? null } });
      check(5, "Codex 在一轮中途自己压缩了（调完工具之后、同一轮里）", !!comp && !!toolBefore && !!turnDone && turnDone.ms > comp.ms, { model: true, observed: obs.layer1 });
      check(5, "平台记了一条对方压缩（by brain，trigger emergency，没有先存记忆）", byBrain !== null && byBrain.trigger === "emergency" && byBrain.memoryFlush === "skipped", { observed: obs.layer1 });
      check(5, "压缩后立刻补发（同一轮里插话送进去）", reseedRows.length > 0 && !!steerAfter, { observed: obs.layer1 });
      check(5, "补发没有另开一轮", batches.length === 1, { observed: obs.layer1 });
      check(5, "这一轮正常结束", batches[0]?.errorKind === null, { model: true, observed: batches.map((t) => ({ errorKind: t.errorKind, errorMessage: t.errorMessage })) });
      // 恢复平台自己的触发点（窗口在第 6 项换模型时一起改回 null）
      await run({ type: "settings.update", payload: { patch: { usage: usageSettings } } });
      usageSettings = null;
      return `窗口 ${Wn}（阈值 ${limit}，当时上下文 ${C}，填了约 ${F} token）；Codex ${comp ? "中途压缩了" : "没压缩"}，平台记 ${byBrain ? `${byBrain.trigger}/${byBrain.by}` : "没记"}`;
    });

    // ======================= 第 6 项 =======================
    await runStep(6, async () => {
      if (!models.b) throw new Error("没有第二个模型，换不了");
      await say(ids.chief, TEXT.pass(m), "告诉总管口令");
      const s0 = currentSession(ids.chief);
      const proc0 = latestDotProcess(ids.chief);
      const t0 = nowIso();
      const resp = await W().patch(`/dots/${enc(ids.chief)}`, { brain: { ...brainOf(ids.chief), model: models.b, contextWindow: null } });
      check(6, "PATCH /dots/:id 改模型接受了", resp.status === 200, { observed: { status: resp.status, body: resp.body } });
      let w = await waitFor("接替的压缩出现", () => compactionsOf(ids.chief, t0).length > 0, 60_000);
      let recall: { at: string; deliveryId: string } | null = null;
      if (w !== "ok") recall = await send(ids.chief, TEXT.recall());
      w = await waitSettled([ids.chief], recall?.deliveryId ?? null, "接替做完", cfg.stepTimeoutMs, () => compactionsOf(ids.chief, t0).every((c) => c.status === "completed" || c.status === "failed"));
      const c = compactionsOf(ids.chief, t0).find((x) => x.method === "handover") ?? compactionsOf(ids.chief, t0)[0] ?? null;
      const s1 = currentSession(ids.chief);
      const summaryTurn = turnsOf(ids.chief, t0).find((t) => t.purpose === "compaction_summary") ?? null;
      const es = wireDot(ids.chief, t0);
      const tempThread = firstAt(es, (e) => e.kind === "request" && e.method === "thread/start" && e.summary.ephemeral === true);
      const newThread = firstAt(es, (e) => e.kind === "response" && e.method === "thread/start" && e.summary.model === models.b);
      obs.handover = {
        compaction: c ? { status: c.status, method: c.method, trigger: c.trigger, memoryFlush: c.memoryFlush, error: c.error, summaryChars: c.summary?.length ?? 0 } : null,
        summaryTurn: summaryTurn ? { errorKind: summaryTurn.errorKind, costSource: summaryTurn.costSource } : null,
        tempThread: tempThread ? { processId: tempThread.processId, sameProcessAsOld: tempThread.processId === proc0?.processId, mcpServers: tempThread.summary.mcpServers, model: tempThread.summary.model } : null,
        sessionBefore: s0 ? { id: s0.id, model: s0.brain.kind !== "api" ? s0.brain.model : null, thread: s0.nativeThreadId } : null,
        sessionAfter: s1 ? { id: s1.id, model: s1.brain.kind !== "api" ? s1.brain.model : null, thread: s1.nativeThreadId } : null,
        newThread: newThread?.summary ?? null,
      };
      check(6, "改模型走了接替（method handover，completed）", c?.method === "handover" && c.status === "completed", { observed: obs.handover });
      check(6, "接替的摘要由旧大脑在临时线程里生成（ephemeral、不挂 OpenDots 的 MCP）", !!tempThread && !(tempThread.summary.mcpServers as string[]).includes("opendots_dot"), { observed: obs.handover });
      check(6, "记了摘要那一轮（purpose compaction_summary）", summaryTurn !== null && summaryTurn.errorKind === null, { observed: obs.handover });
      check(6, "摘要存下了（给人看）", !!c?.summary, { observed: c?.summary?.length ?? 0, review: c?.summary ?? "（没有摘要）" });
      check(6, "新会话用新模型、新线程", !!s1 && !!s0 && s1.id !== s0.id && s1.brain.kind === "codex" && s1.brain.model === models.b && s1.nativeThreadId !== s0.nativeThreadId, { observed: obs.handover });
      const q = recall ? { reply: replyOf(ids.chief, recall.at) } : await say(ids.chief, TEXT.recall(), "接替后问口令");
      // 新线程在接替后的下一次唤醒才开：问完口令再找
      const newThread2 = newThread ?? firstAt(wireDot(ids.chief, t0), (e) => e.kind === "response" && e.method === "thread/start" && e.summary.model === models.b);
      obs.handover = { ...(obs.handover as object), newThread: newThread2?.summary ?? null, recall: clip(q.reply, 200) };
      check(6, "新线程按新模型开（thread/start 的 model）", !!newThread2, { observed: newThread2?.summary ?? null });
      check(6, "接替后 Dot 还记得口令", q.reply.includes(m.passphrase), { model: true, soft: !dry, observed: clip(q.reply, 200) });
      return `接替 ${c?.status ?? "没有"}（${c?.method ?? "?"}），摘要 ${c?.summary?.length ?? 0} 字，新模型 ${s1?.brain.kind === "codex" ? s1.brain.model : "?"}`;
    });

    // ======================= 第 7 项 =======================
    await runStep(7, async () => {
      // 7a：空闲时重启
      const sA = currentSession(ids.chief);
      if (!sA) throw new Error("总管没有会话");
      const genA = sA.brainGeneration;
      const threadA = sA.nativeThreadId;
      const stopA = await stopApp();
      check(7, "空闲时正常关闭", stopA === null, { detail: stopA });
      await startApp("重启后（空闲时停的）");
      await waitFor("重启后读数标成估算", () => currentSession(ids.chief)?.usage?.quality !== "exact", 15_000);
      const usageAfterStart = currentSession(ids.chief)?.usage ?? null;
      const r1 = await say(ids.chief, TEXT.restart1(), "重启后第一条消息");
      const e1 = wireDot(ids.chief, r1.at);
      const resume1 = firstAt(e1, (e) => e.kind === "request" && e.method === "thread/resume");
      const start1 = firstAt(e1, (e) => e.kind === "request" && e.method === "thread/start" && e.summary.ephemeral !== true);
      const sA2 = currentSession(ids.chief);
      obs.restartIdle = { threadBefore: threadA, resume: resume1?.summary ?? null, newThreadStarted: !!start1, genBefore: genA, genAfter: sA2?.brainGeneration ?? null, usageAfterStart, usageAfterTurn: sA2?.usage ?? null, reply: clip(r1.reply, 200) };
      check(7, "重启后读数先标成估算（等下一次真实读数）", usageAfterStart === null || usageAfterStart.quality === "estimate", { observed: usageAfterStart });
      check(7, "重启后恢复同一个线程（thread/resume，没有新开）", resume1?.summary.threadId === threadA && !start1 && sA2?.id === sA.id, { observed: obs.restartIdle });
      check(7, "重开以后大脑代次加一", (sA2?.brainGeneration ?? 0) > genA, { observed: obs.restartIdle });
      check(7, "重启后照常回话，读数回到真实值", r1.reply.trim() !== "" && sA2?.usage?.quality === "exact", { model: true, observed: obs.restartIdle });

      // 7b：一轮中途重启（memory_create 提交以后、结果送回 Codex 之前停平台）
      if (cfg.dry) cfg.dry.brain.hangAfterRestartMemo = true;
      const h = hold("memory.create", ids.chief, "after");
      const s2 = await send(ids.chief, TEXT.restart2Start(m));
      const entered = await waitFor("memory_create 提交了", () => h.enteredAt !== null, cfg.stepTimeoutMs);
      check(7, "Dot 调了 memory_create", entered === "ok", { model: true });
      const proc = latestDotProcess(ids.chief);
      const stopping = stopApp();
      // 大脑进程退出以后再放开工具结果：结果送不回 Codex，这一轮停在中途
      const exited = proc ? await Promise.race([tap.waitExit((x) => x.processId === proc.processId).then(() => true), sleep(20_000).then(() => false)]) : false;
      release(h);
      const stopB = await stopping;
      check(7, "一轮中途正常关闭", stopB === null, { detail: stopB });
      await startApp("重启后（一轮中途停的）");
      const turnB = turnsOf(ids.chief, s2.at).find((t) => t.purpose === "batch") ?? null;
      const memB = A().store.find("memories", { dotId: ids.chief }).filter((x) => x.title === m.restartMemoTitle);
      const t1 = nowIso();
      const r2 = await say(ids.chief, TEXT.restart2After(), "重启后接着问");
      const userB = userTextOf(ids.chief, t1);
      const resume2 = firstAt(wireDot(ids.chief, t1), (e) => e.kind === "request" && e.method === "thread/resume");
      const memB2 = A().store.find("memories", { dotId: ids.chief }).filter((x) => x.title === m.restartMemoTitle);
      obs.restartMidTurn = {
        brainExitedBeforeRelease: exited,
        turn: turnB ? { errorKind: turnB.errorKind, errorMessage: turnB.errorMessage, endedAt: turnB.endedAt } : null,
        memories: memB.length,
        missedNotice: userB.includes(MISSED_PREFIX),
        missedMentionsTool: userB.includes("memory_create") || userB.includes(m.restartMemoTitle),
        resume: resume2?.summary ?? null,
        memoriesAfter: memB2.length,
        reply: clip(r2.reply, 200),
      };
      if (entered === "ok") {
        check(7, "中途停的那一轮记成 aborted（平台重启）", turnB?.errorKind === "aborted" && (turnB.errorMessage ?? "").startsWith(RESTART_TURN_PREFIX), { observed: obs.restartMidTurn });
        check(7, "工具已经执行了（记忆在）", memB.length === 1, { observed: obs.restartMidTurn });
        check(7, "重启后的下一批带上「上一轮中途断了」的补说明", userB.includes(MISSED_PREFIX), { observed: clip(userB, 600) });
        check(7, "补说明里列了 memory_create", (userB.includes("memory_create") || userB.includes(m.restartMemoTitle)), { soft: true, observed: clip(userB, 600) });
        check(7, "重启后恢复同一个线程", resume2?.summary.threadId === threadA, { observed: obs.restartMidTurn });
        check(7, "Dot 没有重复建那条记忆", memB2.length === 1, { model: true, observed: obs.restartMidTurn });
      }
      if (cfg.dry) cfg.dry.brain.hangAfterRestartMemo = false;

      // 7c：线程找不到（停着时把会话的线程编号改成不存在的）→ 恢复失败 → 短命 app-server 做一次性摘要 → 接替
      if (!cfg.resumeFailure) {
        check(7, "线程找不到时的接替（短命 app-server 的一次性摘要）", true, { soft: true, detail: "OPENDOTS_E2E_M5_CODEX_RESUME_FAIL=0，没跑" });
        return `空闲重启 ${resume1 ? "恢复了同一线程" : "没恢复"}；中途重启 ${turnB?.errorKind ?? "?"}；线程找不到这段没跑`;
      }
      const sC = currentSession(ids.chief);
      if (!sC) throw new Error("总管没有会话");
      const stopC = await stopApp();
      check(7, "改线程编号之前正常关闭", stopC === null, { detail: stopC });
      const bogus = randomUUID();
      const dbFile = join(dataDir, "opendots.db");
      if (!existsSync(dbFile)) throw new Error(`找不到数据库 ${dbFile}`);
      const db = new DatabaseSync(dbFile);
      try {
        db.prepare("UPDATE dot_sessions SET payload_json = json_set(payload_json, '$.nativeThreadId', ?) WHERE dot_session_id = ?").run(bogus, sC.id);
      } finally {
        db.close();
      }
      await startApp("重启后（线程找不到）");
      const t2 = nowIso();
      const r3 = await say(ids.chief, TEXT.restart3(), "线程找不到之后的消息", cfg.stepTimeoutMs * 2);
      const e3 = tap.of("dot", ids.chief).filter((e) => e.at >= t2);
      const resumeReq = firstAt(e3, (e) => e.kind === "request" && e.method === "thread/resume" && e.summary.threadId === bogus);
      const resumeResp = resumeReq ? e3.find((e) => e.kind === "response" && e.method === "thread/resume" && e.id === resumeReq.id && e.processId === resumeReq.processId) : undefined;
      const c3 = compactionsOf(ids.chief, t2).find((c) => c.method === "handover") ?? compactionsOf(ids.chief, t2)[0] ?? null;
      const sumTurn = turnsOf(ids.chief, t2).find((t) => t.purpose === "compaction_summary") ?? null;
      const temp = firstAt(e3, (e) => e.kind === "request" && e.method === "thread/start" && e.summary.ephemeral === true);
      const tempProc = temp ? tap.spawns.find((x) => x.processId === temp.processId) : undefined;
      const sC2 = currentSession(ids.chief);
      obs.resumeFailure = {
        bogusThread: bogus,
        resumeError: resumeResp?.summary ?? null,
        compaction: c3 ? { status: c3.status, method: c3.method, trigger: c3.trigger, memoryFlush: c3.memoryFlush, error: c3.error, summaryChars: c3.summary?.length ?? 0 } : null,
        summaryTurn: sumTurn ? { errorKind: sumTurn.errorKind, costSource: sumTurn.costSource } : null,
        tempThread: temp ? { processId: temp.processId, mcpServers: temp.summary.mcpServers, processExited: tempProc?.exitedAt !== null } : null,
        resumeProcess: resumeReq?.processId ?? null,
        sessionAfter: sC2 ? { id: sC2.id, thread: sC2.nativeThreadId } : null,
        reply: clip(r3.reply, 200),
      };
      check(7, "恢复不存在的线程时 Codex 回了错误", !!resumeResp && resumeResp.summary.error !== undefined, { observed: obs.resumeFailure });
      check(7, "恢复失败走了接替（handover，completed）", c3?.method === "handover" && c3.status === "completed", { observed: obs.resumeFailure });
      check(
        7,
        "一次性摘要在另起的短命 app-server 里做（ephemeral 临时线程、不挂 OpenDots 的 MCP、做完退出）",
        !!temp && temp.processId !== resumeReq?.processId && !(temp.summary.mcpServers as string[]).includes("opendots_dot") && tempProc?.exitedAt !== null,
        { observed: obs.resumeFailure },
      );
      check(7, "记了摘要那一轮（compaction_summary）", sumTurn !== null && sumTurn.errorKind === null, { observed: obs.resumeFailure });
      check(7, "一次性摘要存下了（给人看）", !!c3?.summary, { observed: c3?.summary?.length ?? 0, review: c3?.summary ?? "（没有摘要）" });
      check(7, "接替后换了新会话、新线程", !!sC2 && sC2.id !== sC.id && sC2.nativeThreadId !== bogus && sC2.nativeThreadId !== null, { observed: obs.resumeFailure });
      check(7, "接替后照常回话、还记得口令", r3.reply.includes(m.passphrase), { model: true, soft: !dry, observed: clip(r3.reply, 200) });
      return `空闲重启 ${resume1 ? "恢复了同一线程" : "没恢复"}；中途重启 ${turnB?.errorKind ?? "?"}；线程找不到 → ${c3?.method ?? "没接替"} ${c3?.status ?? ""}`;
    });

    // ======================= 第 9 项 =======================
    await runStep(9, async () => {
      const brain = await getBrain(ids.chief);
      const costs = ok200(await W().get(`/dots/${enc(ids.chief)}/costs`), "读花费");
      const turns = turnsOf(ids.chief).filter((t) => t.purpose === "batch");
      const sources = [...new Set(turns.map((t) => t.costSource))];
      const quota = costs.quota as { usedPercent: number | null; resetsAt: string | null; at: string } | null;
      const dotRate = [...wireDot(ids.chief)].reverse().find((e) => e.method === "account/rateLimits/updated");
      const acc = A().store.get("accounts", accountIdFor(CODEX_RUNTIME_ID));
      obs.spend = {
        costSource: brain.costSource ?? null,
        costLabel: brain.costLabel ?? null,
        turnSources: sources,
        quota,
        today: costs.today ? { totalUsd: costs.today.totalUsd, unmeteredUsage: costs.today.unmeteredUsage } : null,
        metered: costs.metered ?? null,
        accountSnapshot: acc?.lastSnapshot ?? null,
        accountSnapshotAfterAgent: obs.accountAfterAgent ?? null,
        dotLastRateLimits: dotRate ? { at: dotRate.at, summary: dotRate.summary } : null,
      };
      const want = dry ? "token_estimate" : "unmetered";
      check(9, dry ? "花费来源是 token_estimate（干跑是假的 API 密钥登录）" : "花费来源是 unmetered（ChatGPT 订阅登录、内置的 openai 提供方）", brain.costSource === want, { observed: obs.spend });
      check(9, dry ? "大脑卡片写「按 token 和单价估算」" : "大脑卡片写「走订阅额度」", typeof brain.costLabel === "string" && brain.costLabel.includes(dry ? "估算" : "走订阅额度"), { observed: brain.costLabel ?? null });
      check(9, "每一轮的花费来源都一样", sources.length === 1 && sources[0] === want, { observed: sources });
      const pct = quota?.usedPercent ?? null;
      const resetsMs = quota?.resetsAt ? Date.parse(quota.resetsAt) : NaN;
      check(9, "额度百分比读得到、在 0～100 之间", pct !== null && pct >= 0 && pct <= 100, { observed: quota });
      check(9, "额度的重置时间在以后 31 天之内", Number.isFinite(resetsMs) && resetsMs > Date.now() - 60_000 && resetsMs < Date.now() + 31 * 86400_000, { observed: quota });
      const dotAt = dotRate?.at ?? null;
      const snapAt = (acc?.lastSnapshot as { at?: string } | null | undefined)?.at ?? null;
      check(9, "Dot 自己收到的额度推送也更新了额度快照（不只 Agent 的）", !dotAt || (snapAt !== null && snapAt >= dotAt.slice(0, 19)), {
        soft: true,
        observed: { dotLastRateLimitsAt: dotAt, snapshotAt: snapAt, snapshotAfterAgent: obs.accountAfterAgent ?? null },
        detail: "Codex 的 Dot 驱动只从 account/rateLimits/updated 推 limit.reached，不推账号快照；GET /dots/:id/costs 的 quota 只来自 Codex Agent 的推送",
      });
      if (!dry) review.push({ item: 9, what: "额度百分比和重置时间（和 ChatGPT 网页上的对一下）", text: serialize(obs.spend) });
      return `花费来源 ${brain.costSource ?? "?"}，额度 ${pct ?? "?"}%（重置 ${quota?.resetsAt ?? "?"}）`;
    });
  } catch (e) {
    if (e instanceof StopRun) stopped ??= e.message;
    else {
      failure = redactText((e as Error).stack ?? String(e));
      progress(`出错：${(e as Error).message}`);
    }
  }

  // ======================= 收尾：整个运行里的 V44 =======================
  try {
    if (usageSettings && app) await run({ type: "settings.update", payload: { patch: { usage: usageSettings } } }).catch(() => undefined);
    if (app && ids.chief) {
      const types: Record<string, Record<string, number>> = { chief: tap.itemTypes(ids.chief), specialist: ids.specialist ? tap.itemTypes(ids.specialist) : {} };
      const odd = Object.entries(types).flatMap(([who, t]) => Object.keys(t).filter((k) => !DOT_ITEM_TYPES.includes(k)).map((k) => `${who}:${k}`));
      const builtinPauses = commandLog.filter((c) => c.type === "dot.pause" && c.detail?.reason === "builtin_tool");
      const unseen = builtinPauses.filter((c) => c.detail?.builtinInferred === true);
      const dotEs = [...tap.of("dot", ids.chief), ...(ids.specialist ? tap.of("dot", ids.specialist) : [])];
      const serverReqs = dotEs.filter((e) => e.kind === "request" && e.dir === "from_codex").map((e) => e.method);
      const otherMcp = dotEs.filter((e) => e.method === "item/started" && e.summary.type === "mcpToolCall" && e.summary.server !== "opendots_dot");
      const errors = dotEs.filter((e) => e.method === "error").map((e) => e.summary);
      const warnings = dotEs.filter((e) => e.kind === "notification" && /arning|deprecation/i.test(e.method ?? "")).map((e) => ({ method: e.method, ...e.summary }));
      obs.v44Run = { itemTypes: types, builtinPauses, unseenToolPauses: unseen, serverRequests: [...new Set(serverReqs)], otherMcp: otherMcp.map((e) => e.summary), errors, warnings };
      check(1, "整个运行里两个 Dot 的 app-server 只出了对话、推理、OpenDots 的 MCP 调用、压缩这几类条目（没有自带工具）", odd.length === 0, { observed: types });
      check(1, "整个运行里没有因为自带工具暂停（builtin_tool）", builtinPauses.length === 0, { observed: builtinPauses });
      check(1, "unseen_tool（按采样边界推断的自带工具）没有报出来", unseen.length === 0, {
        observed: unseen,
        ...(unseen.length ? { review: `unseen_tool 报了 ${unseen.length} 次：${serialize(unseen)}。看 codex-wire.jsonl 里那一轮前后的条目，判断是真的自带工具、模型调了不存在的工具，还是误报。` } : {}),
      });
      check(1, "Codex 没有向平台发审批、request_user_input 之类的请求", serverReqs.length === 0, { observed: [...new Set(serverReqs)] });
      check(1, "没有调别的 MCP 服务", otherMcp.length === 0, { observed: otherMcp.map((e) => e.summary) });
      check(1, "Dot 的 app-server 没有 error 通知（有的话额度错误的样子记在报告里）", errors.length === 0, { soft: true, observed: errors });
      check(1, "没有配置警告", warnings.length === 0, { soft: true, observed: warnings });
    }
  } catch (e) {
    check(10, "整个运行的 V44 汇总", false, { detail: (e as Error).stack ?? String(e) });
  }

  // ---------- 关闭 ----------
  const turnCount = app ? totalTurns() : null;
  const modelRequests = app ? [ids.chief, ids.specialist].filter(Boolean).flatMap((id) => turnsOf(id)).reduce((s, t) => s + (t.modelRequests ?? 0), 0) : null;
  if (app) {
    stopError = await stopApp();
    check(10, "正常关闭", stopError === null, { detail: stopError });
  }
  check(10, "平台没有用 7787 端口", ports.length > 0 && !ports.includes(USER_SERVICE_PORT), { observed: ports });
  check(10, `Dot 的轮次没有超过上限 ${cfg.maxDotTurns}`, (turnCount ?? 0) <= cfg.maxDotTurns, { observed: turnCount });
  const rustLog = tap.spawns.filter((s) => s.env.RUST_LOG);
  check(10, "没有给 codex 开 RUST_LOG（请求级调试日志可能记下令牌）", rustLog.length === 0, { observed: rustLog.map((s) => `${s.owner}:${s.ownerId}`) });
  const homes = [...new Set(tap.spawns.filter((s) => s.args[0] === "app-server" && (s.owner === "dot" || s.owner === "agent")).map((s) => s.env.CODEX_HOME))];
  check(10, "Dot 和 Agent 的 app-server 都用设定的 CODEX_HOME", homes.length > 0 && homes.every((h) => h === cfg.codexHome), { observed: homes });

  // ---------- CODEX_HOME：config.toml、sessions、auth.json ----------
  const cfgAfter = snapshotConfig(cfg.codexHome);
  const diff = configDiff(cfgBefore, cfgAfter);
  const sessionsNew = listSessionFiles(cfg.codexHome).filter((f) => !sessionsBefore.has(f));
  const authAfter = authFilePresent(cfg.codexHome);
  const codexHomeReport = {
    codexHome: cfg.codexHome,
    configToml: { before: cfgBefore.sha256, after: cfgAfter.sha256, changed: diff.changed, added: diff.added, removed: diff.removed },
    newSessionFiles: sessionsNew,
    authJson: { before: authBefore, after: authAfter, note: "只看在不在，没读" },
  };
  check(10, "CODEX_HOME 的 config.toml 没变", !diff.changed, { soft: true, observed: { added: diff.added, removed: diff.removed } });
  check(10, "auth.json 还在（只看在不在）", authAfter === authBefore, { observed: { before: authBefore, after: authAfter } });

  // ---------- 删数据目录里的东西（主密钥一律删） ----------
  const cleanup: { removed: string[]; kept: string[]; errors: string[] } = { removed: [], kept: [], errors: [] };
  for (const name of ["keys", "data", "home"]) {
    const dir = join(root, name);
    if (!existsSync(dir)) continue;
    if (name !== "keys" && cfg.keepData) {
      cleanup.kept.push(dir);
      continue;
    }
    try {
      rmSync(dir, { recursive: true, force: true });
      cleanup.removed.push(dir);
    } catch (e) {
      cleanup.errors.push(`${dir}：${(e as Error).message}`);
    }
  }

  const elapsedSec = Math.round((Date.now() - startedMs) / 1000);
  const methodCounts: Record<string, number> = {};
  for (const e of tap.entries) if (e.method) methodCounts[`${e.owner}:${e.kind}:${e.method}`] = (methodCounts[`${e.owner}:${e.kind}:${e.method}`] ?? 0) + 1;
  const build = () => ({
    mode: cfg.mode,
    root,
    elapsedSec,
    failure,
    stopped,
    interrupted: cfg.signal?.aborted ?? false,
    ports,
    models,
    effort: cfg.effort,
    dots: { chief: ids.chief, specialist: ids.specialist },
    markers: m,
    caps: { totalTimeoutMin: cfg.totalTimeoutMs / 60_000, stepTimeoutMin: cfg.stepTimeoutMs / 60_000, maxDotTurns: cfg.maxDotTurns },
    usage: { dotTurns: turnCount, dotModelRequests: modelRequests, fakeRequests: cfg.dry ? cfg.dry.brain.fake.requests.length : null },
    steps,
    observed: obs,
    review,
    codexHome: codexHomeReport,
    commands: commandLog,
    spawns: tap.spawns,
    wire: { entries: tap.entries.length, methods: methodCounts, redacted: tap.hits },
    logRedacted: logHits,
    cleanup,
    ...(cfg.dry ? { dryDecisions: cfg.dry.brain.decisions } : {}),
    checks,
  });
  const writeReport = () => {
    try {
      writeFileSync(reportFile, redactText(JSON.stringify(JSON.parse(serialize(build())), null, 2)));
    } catch (e) {
      progress(`写报告出错：${(e as Error).message}`);
    }
  };
  // 令牌：旁听和日志里去掉过像 JWT 的串的算失败；写完报告再从磁盘上扫一遍临时目录（报告、日志、记录、留着的数据）
  check(10, "codex 的标准输入输出里没有像 JWT 的串", tap.hits.jwt === 0, { observed: tap.hits });
  check(10, "平台日志、进度里没有像 JWT 的串", logHits.jwt === 0, { observed: logHits });
  writeReport();
  const scan = scanForJwt([root], root);
  check(10, "写完后扫一遍临时目录：报告、日志、记录、数据里没有像 JWT 的串", scan.hits.length === 0, { observed: { hits: scan.hits, scanned: scan.scanned, skipped: scan.skipped.slice(0, 20) } });
  writeReport();

  const summary = formatSummary(build(), checks, { root, reportFile, logFile, progressFile, wireFile, failure, stopped });
  print(summary);
  try {
    appendFileSync(progressFile, `${summary}\n`);
  } catch {
    // 只是进度
  }
  const okAll = !failure && !stopped && checks.every((c) => c.ok || c.soft);
  return { ok: okAll, root, reportFile, checks, failure, summary };
}

export function formatSummary(
  report: Record<string, unknown>,
  checks: readonly CodexDotCheck[],
  paths: { root: string; reportFile: string; logFile: string; progressFile: string; wireFile: string; failure: string | null; stopped: string | null },
): string {
  const lines: string[] = ["", `========== 里程碑 5 验收结果（Codex 大脑，${String(report.mode)}） ==========`];
  const rank = (c: CodexDotCheck) => (ORDER.includes(c.item) ? ORDER.indexOf(c.item) : ORDER.length);
  const sorted = checks.map((c, i) => ({ c, i })).sort((x, y) => rank(x.c) - rank(y.c) || x.i - y.i).map((x) => x.c);
  let last = -1;
  for (const c of sorted) {
    if (c.item !== last) {
      lines.push(`-- ${ITEMS[c.item] ?? c.item} --`);
      last = c.item;
    }
    const mark = c.skipped ? "-" : c.ok ? (c.needsReview ? "◇" : "✓") : c.soft ? "△" : c.unverified ? "?" : "✗";
    let line = `${mark} ${c.name}${c.skipped ? "（干跑里跳过）" : ""}${c.unverified ? "（没验证到：模型没照做，不算通过）" : ""}${c.needsReview ? "（要人看，原文在报告的 review 里）" : ""}`;
    if (!c.ok) {
      if (c.expected) line += `\n    期望：${oneLine(c.expected, 200)}`;
      if (c.observed) line += `\n    实际：${oneLine(c.observed, 300)}`;
      if (!c.expected && !c.observed && c.detail) line += `：${oneLine(c.detail, 240)}`;
    }
    lines.push(line);
  }
  const steps = report.steps as StepRecord[] | undefined;
  if (steps?.length) {
    lines.push("", "每一步：");
    for (const s of steps) lines.push(`  ${ITEMS[s.item] ?? s.item}：${oneLine(s.outcome, 200)}`);
  }
  const u = report.usage as { dotTurns: number | null; dotModelRequests: number | null; fakeRequests: number | null } | undefined;
  if (u) lines.push("", `合计：Dot ${u.dotTurns ?? "?"} 轮、记下的模型请求 ${u.dotModelRequests ?? "?"} 次${u.fakeRequests !== null ? `（假服务收到 ${u.fakeRequests} 个请求）` : ""}，用时 ${String(report.elapsedSec)} 秒`);
  const hard = checks.filter((c) => !c.ok && !c.soft && !c.unverified).length;
  const unverified = checks.filter((c) => !c.ok && c.unverified).length;
  const soft = checks.filter((c) => !c.ok && c.soft).length;
  const passed = checks.filter((c) => c.ok && !c.skipped).length;
  const skipped = checks.filter((c) => c.skipped).length;
  const reviewN = checks.filter((c) => c.needsReview).length;
  lines.push("");
  lines.push(`检查：${passed} 项通过（其中 ${reviewN} 项要人看），${hard} 项硬检查没通过，${unverified} 项没验证到，${soft} 项软检查没达到，${skipped} 项跳过`);
  let verdict: string;
  if (paths.failure) verdict = `出错：${paths.failure.split("\n")[0]}`;
  else if (paths.stopped) verdict = `没跑完：${paths.stopped}`;
  else if (hard > 0) verdict = `结论：没通过（${hard} 项硬检查没通过${unverified ? `，另有 ${unverified} 项没验证到` : ""}）`;
  else if (unverified > 0) verdict = `结论：不算通过（${unverified} 项没验证到：模型没照做，重跑一次）`;
  else verdict = `结论：通过（${soft} 项软检查没达到，${reviewN} 项要人看）`;
  lines.push(verdict);
  lines.push(`报告：${paths.reportFile}`);
  lines.push(`平台日志：${paths.logFile}`);
  lines.push(`codex 协议记录（精简、去掉令牌）：${paths.wireFile}`);
  lines.push(`进度：${paths.progressFile}`);
  lines.push(`临时目录（主密钥、数据目录、临时 HOME 已删，看完整个删掉）：${paths.root}`);
  return lines.join("\n");
}
