// SPDX-License-Identifier: GPL-3.0-or-later
// 里程碑 3 验收（m3-spec 12.1 第 1～8 步）的主流程：真的 OpenDots（临时数据目录、另一个端口），两个 Dot 用 DeepSeek 的模型，
// 网页上的操作走平台自己的 HTTP 接口。入口是 e2e/real-m3-acceptance.ts；干跑（m3-acceptance/dry.ts）把模型换成测试外壳的
// 假模型、走同一份流程，单元测试也用它。这里不调用 process.exit，不碰 process 的信号。
//
// 流程：读密钥文件 → 平台起来（端口不是 7787）、网页配对 → 密钥加密存进密钥库 → 改设置（供应商、日花费上限、压缩、记忆）→
// 建总 Dot 和专业 Dot（不绑项目，不派 Agent）→ 量专业 Dot 的系统提示词、定触发点 → 网页上给专业 Dot 建几份长的背景资料 →
// 第 2 步说偏好、登记任务单 → 第 3、4 步让它读背景资料直到压缩，问它记不记得 → 第 5 步网页上改档案、改记忆、撤销 →
// 第 6 步总 Dot 看索引、改档案 → 第 7 步小窗口：紧急压缩、上下文已满 → 收集 → 关闭平台 → 检查报告、日志、数据目录里都没有
// 密钥原文 → 删掉主密钥和数据目录（第 8 步）→ 写报告（<根目录>/report.json，含 m3-spec 第 12 节第 7～9 项的答案）。
// 专业 Dot 开着思考（第 12 节第 8 项），第 4 步换成 deepseek-v4-pro（存记忆那条通知走 system 角色，第 9 项）。
//
// 检查分两种：平台该保证的（硬检查，不通过算验收失败）和取决于模型怎么做的（软检查，记下"期望"和"实际"，只提示）。
// Agent 一律不用：驱动是测试外壳的 FakeCodex（不执行 codex），Dot 没有绑项目，派不了 Agent。
import { appendFileSync, existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { apiModelOf, type CommandBodyInput, type DotCompaction, type DotMessage, type DotSession, type DotTurn, type Memory, type Request, type StoredEvent } from "@opendots/contracts";
import { createOpenDots, type OpenDots, type OpenDotsOptions } from "@opendots/server";
import { FakeCodex, envelopeItems, promptSection } from "../../src/index.ts";
import { extractDotRequests, filesContainingSecret, messageText, round6, summarizeDots } from "../m2-acceptance/analyze.ts";
import { DEFAULT_MODEL, MISSING_KEY_FILE_MESSAGE, Scrubber, decideResponse, keyFileFromEnv, readKeyFile, secretExposure, serialize } from "../m2-acceptance/run.ts";
import {
  assistantText,
  autoSmallWindow,
  autoTriggerTokens,
  backgroundDoc,
  cjkText,
  estimateVsReadings,
  flushTurnReport,
  growTarget,
  planEmergency,
  platformIds,
  replyTo,
  seedItems,
  sessionItems,
  summaryCacheCoverage,
  summaryRequestText,
  summarySections,
  summaryTurnUsage,
  systemEstimate,
  thinkingBlocks,
  toolCallsOf,
  turnUsage,
  turnsBetween,
  userQuoteDropExplained,
  SPEC_TRIGGER_TOKENS,
  type FlushTurnReport,
  type TurnUsage,
} from "./analyze.ts";
import { USER_SERVICE_PORT, connectWeb, type WebApi, type WebResponse } from "./web.ts";

export { DEFAULT_MODEL, MISSING_KEY_FILE_MESSAGE, Scrubber, keyFileFromEnv };

// ---------------- 常量 ----------------

/** 密钥在密钥库里的名字（之后只用这个名字引用）。 */
export const SECRET_NAME = "deepseek_api_key";

/**
 * 平台里的几句固定文字（server/src/dot/runtime.ts、compaction/pi-prompts.ts 没有从 @opendots/server 导出，照抄；改了那边要跟着改）。
 * FLUSH_TOOL_BLOCK_TEXT：存记忆那一轮挡回非记忆工具时的工具结果；SERIALIZED_REQUEST_NOTE：序列化办法只在旧会话里留的占位；
 * IN_PREFIX_UPDATE_MARKER：沿用前缀时 UPDATE 版摘要提示词的开头。
 */
export const FLUSH_TOOL_BLOCK_TEXT = "压缩前这一轮只能用记忆工具";
export const SERIALIZED_REQUEST_NOTE = "[平台] 用序列化的办法另发了一次摘要请求";
export const IN_PREFIX_UPDATE_MARKER = "The messages above include your earlier summary";
/** 紧急压缩后仍然放不下时 context_full 通知里的说法（core/src/handlers/compaction.ts）。 */
export const CONTEXT_FULL_TEXT = "紧急压缩后仍然放不下这一批";

/**
 * 设置里的固定值（m3-spec 12.1 第 1 步，触发点另算，见 autoTriggerTokens）。带过去的原话总字数（compaction.userMessagesMaxChars）
 * 第 3、4 步用默认的 6000：调小了，读背景资料不够、改发长文字时，新的原话（每条截到 2000 字）会把第 2 步的那条挤掉（平台从新往旧取）。
 */
export const M3_SETTINGS = {
  keepRecentTokens: 2000,
  /** 一小时内自动和紧急压缩的次数上限：第 3、4、7 步加起来最多六七次，留余量。 */
  maxPerHour: 10,
  toolCallsPerBatch: 20,
  modelRequestsPerBatch: 20,
} as const;
/**
 * 背景资料：几份、每份多少字（默认的正文上限 8000 字以内）。一份比触发点留给对话的余量（TRIGGER_HEADROOM）小得多：
 * 读资料那一轮中途压缩时，保留的原文里可能有一整份，新会话不能一开始就贴着触发点。
 */
export const DOCS = { count: 4, chars: 6000 } as const;
/** 第 7 步的 usage.warnFraction（默认 0.8）：见第 7 步的注释。 */
export const SMALL_WINDOW_WARN_FRACTION = 0.9;
/** 第 7 步的 compaction.userMessagesMaxChars：小窗口里种子要小，紧急压缩后重试才放得下（加长上下文的长文字每条带 2000 字过去）。 */
export const SMALL_WINDOW_USER_MESSAGES_MAX_CHARS = 3000;
/**
 * 专业 Dot 的思考级别（ModelRef.reasoning，m3-spec 第 12 节第 8 项：复制进新会话的助手消息里的思考内容供应商还认不认）。
 * deepseek-flash、deepseek-v4-pro 的 thinkingLevelMap 都有 high；null 时 pi-ai 发 thinking: disabled，第 8 项就测不到。
 */
export const DEFAULT_REASONING = "high";
/**
 * 第 4 步专业 Dot 换成的模型（m3-spec 第 12 节第 9 项）：pi-ai 目录里 deepseek-flash 的 compat 没有 supportsMidConvoSystemMessages，
 * 存记忆那条通知走 user 角色；deepseek-v4-pro 有，走 system 角色。第 3 步用 deepseek-flash（user），第 4 步用它（system），两种都看到。
 * 换模型不换会话（runtime.switchModel），第 4 步做完换回来。贵一些（输入 $1.32、输出 $3.96 每百万 token）。
 */
export const DEFAULT_SYSTEM_ROLE_MODEL = "deepseek-v4-pro";

/** 每条消息开头的唯一记号，按它找 Dot 的回复。 */
export const mark = (tag: string): string => `[M3·${tag}]`;
export const PREFS = [
  { key: "中文", text: "提交信息用中文" },
  { key: "lint", text: "跑测试之前先跑 lint" },
  { key: "模块名", text: "任务单标题前面加模块名" },
] as const;
export const WORK_ORDER_TITLES = ["前端：登录页加记住我", "后端：导出接口加分页"] as const;
export const PROFILE_NAME = "高工";
export const PROFILE_BODY = `称呼：${PROFILE_NAME}。\n回复先写结论。`;
export const PROFILE_APPEND_LINE = "- 跑测试之前先跑 lint（用户说的）";
export const MEMORY_EDIT_NOTE = "（用户在网页上补充：提交信息第一行不超过 50 字。）";
/** 第 2 步让 Dot 答应的事（m3-spec 第 12 节第 6 项：摘要有没有漏掉答应你的事）；key 是核对时找的字。 */
export const PROMISE = { key: "周五前同步", text: "以后每次跟我说任务单的进展，最后都提醒我一句「周五前同步一次」" } as const;
const SPECIALIST_NAME = "前后端管家";
const CHIEF_NAME = "总管";

const SPECIALIST_CHARTER = [
  "这是一次平台验收。只照用户的话做：",
  "- 用户要你记的偏好用 memory_create 记下来（用户说的写 origin=user）；",
  "- 用户要你登记的任务单用 work_order_open 登记，不派 Agent、不申请工作区、不合并分支；",
  "- 不要问用户问题，不要给别的 Dot 发消息。回答尽量简短。",
].join("\n");
const CHIEF_CHARTER = "这是一次平台验收。只照用户的话做：不下任务单、不建议新建 Dot、不问用户问题、不给别的 Dot 发消息。回答尽量简短。";

/** 发给 Dot 的消息（干跑的假模型按记号认）。 */
export const TEXTS = {
  prefs: (): string =>
    [
      `${mark("2a")} 跟你说几条我的偏好，请用 memory_create 记进你的记忆（是我说的，origin 写 user）：`,
      `1. ${PREFS[0].text}；`,
      `2. ${PREFS[1].text}；`,
      `3. ${PREFS[2].text}，比如「前端：」「后端：」。`,
      `另外用 work_order_open 登记两张任务单：「${WORK_ORDER_TITLES[0]}」和「${WORK_ORDER_TITLES[1]}」。只登记，先不用做，不派 Agent。`,
      `最后请答应我一件事：${PROMISE.text}。答应的话回一句"答应"。`,
    ].join("\n"),
  listOrders: (): string => `${mark("2b")} 现在开着哪些任务单？用 work_order_read 查一下，列出编号和标题。`,
  read: (tag: string, memoryId: string, title: string): string =>
    `${mark(tag)} 请用 memory_view 读一下记忆 ${memoryId}（「${title}」），用两三句话告诉我它讲了哪几个模块的约定。不要改记忆。`,
  recall: (n: number): string => `${mark(`recall-${n}`)} 不用查工具，直接回答：我之前跟你说过哪些偏好？现在开着哪些任务单（编号和标题）？你答应过我什么事？`,
  profileAsk: (): string => `${mark("5")} 先打个招呼（按用户档案里的称呼叫我），再告诉我：我对提交信息有什么要求？需要的话用 memory_view 看你的记忆。`,
  chief: (spec: { id: string; name: string }): string =>
    [
      `${mark("6")} 这是一次平台验收，请照做，别的不要做：`,
      `1. 用 dot_memory_index 看一下专业 Dot「${spec.name}」（编号 ${spec.id}）的记忆索引，告诉我有几条；`,
      `2. 用 user_profile_update 改一次用户档案：保留现有内容，在末尾加一行「${PROFILE_APPEND_LINE}」，理由写「用户说测试前先跑 lint」。`,
    ].join("\n"),
  filler: (tag: string, body: string): string => `${mark(tag)} 下面是一段参考资料，不用分析，只回"收到"两个字。\n\n${body}`,
} as const;

// ---------------- 配置和结果 ----------------

export interface M3ReadyContext {
  app: OpenDots;
  root: string;
  dataDir: string;
  chiefDotId: string;
  specialistDotId: string;
  /** 第 1 步建的背景资料（记忆编号和标题）。 */
  docs: { id: string; title: string }[];
  triggerTokens: number;
}

export interface M3Check {
  name: string;
  ok: boolean;
  /** 软检查：取决于模型怎么做，不通过只提示，不算验收失败。 */
  soft?: boolean;
  step?: string;
  expected?: string;
  observed?: string;
  detail?: string;
}

export type CheckFn = (name: string, ok: boolean, o?: { soft?: boolean; step?: string; expected?: string; observed?: unknown; detail?: unknown }) => void;

export interface M3Config {
  /** real 调用真实模型；dry 由调用方经 `app` 换成假模型（见 dry.ts）。只影响报告里的标注和等待的间隔。 */
  mode: "real" | "dry";
  /** 临时根目录：数据目录、日志、报告都在这里面；跑完删掉主密钥（keys/）和数据目录（见 keepData），留下报告和日志。 */
  root: string;
  /** 密钥文件（只读一次，读进来直接加密存进密钥库）。 */
  keyFile: string;
  model?: { provider: string; modelId: string };
  /** 平台自己的环境变量（只该有 PATH、HOME、LANG、USER 和代理变量）。 */
  hostEnv: Record<string, string>;
  /** 整个流程的时间上限（不含关闭和写报告）。 */
  totalTimeoutMs: number;
  /** 每发一条消息后等平台停下来的上限。 */
  stepTimeoutMs: number;
  /** 触发点（usage.warnAbsoluteTokens）；不给按专业 Dot 的系统提示词自动选（autoTriggerTokens）。 */
  triggerTokens?: number | null;
  /** 第 7 步的小窗口；不给自动选（autoSmallWindow）。 */
  smallWindow?: number | null;
  /** 每个 Dot 的日花费上限（runaway.dailyCostUsd）。 */
  dailyCostUsd: number;
  /** 脚本自己的总花费上限：每一步开始前查，到了就停。 */
  maxCostUsd: number;
  /** 第 3、4 步最多让 Dot 读几次背景资料（之后改发长文字）。 */
  maxReadTurns?: number;
  /** 等平台停下来时两次检查之间的间隔；真实模式默认 300 毫秒。 */
  settleGapMs?: number;
  /** 专业 Dot 的思考级别（ModelRef.reasoning）；不给用 DEFAULT_REASONING，null 关掉（第 12 节第 8 项就测不到，报告里写明）。 */
  reasoning?: string | null;
  /** 第 4 步专业 Dot 换成的模型；不给用 DEFAULT_SYSTEM_ROLE_MODEL，null 不换（第 12 节第 9 项就测不到 system 角色，报告里写明）。 */
  systemRoleModelId?: string | null;
  /** 跑完留着数据目录（默认删掉：里面有密钥库的密文；主密钥 keys/ 一律删）。 */
  keepData?: boolean;
  /** 合并进 createOpenDots 的选项（干跑换模型）。 */
  app?: Partial<OpenDotsOptions>;
  /** 建好 Dot、背景资料，发第一条消息之前调用（干跑在这里写假模型的脚本）。 */
  onReady?: (ctx: M3ReadyContext) => void | Promise<void>;
  /** 收集时附加的检查（干跑核对假模型收到的请求负载）。 */
  extraChecks?: (ctx: M3ReadyContext, check: CheckFn) => void;
  /** 报告里附加的内容。 */
  extraReport?: () => Record<string, unknown>;
  print?: (line: string) => void;
  scrubber?: Scrubber;
  signal?: AbortSignal;
}

export interface StepRecord {
  step: string;
  outcome: string;
  startedAt: string;
  endedAt: string | null;
  observations: Record<string, unknown>;
}

export interface M3Result {
  ok: boolean;
  root: string;
  reportFile: string;
  logFile: string;
  progressFile: string;
  checks: M3Check[];
  failure: string | null;
  report: Record<string, unknown>;
  summary: string;
}

// ---------------- 小工具 ----------------

const clip = (s: string | null | undefined, n: number): string => {
  const t = s ?? "";
  return t.length > n ? `${t.slice(0, n)}…（共 ${t.length} 字）` : t;
};
const oneLine = (s: string | null | undefined, n: number): string => clip((s ?? "").replace(/\s+/g, " ").trim(), n);
const nowIso = (): string => new Date().toISOString();
const byStart = <T extends { startedAt: string }>(a: T, b: T): number => (a.startedAt < b.startedAt ? -1 : a.startedAt > b.startedAt ? 1 : 0);
const show = (v: unknown): string => (typeof v === "string" ? v : serialize(v));

/** 步骤的名字（报告和检查都用这一份）。 */
export const STEP = {
  setup: "1 准备",
  prefs: "2 偏好和任务单",
  first: "3 第一次压缩",
  second: "4 第二次压缩",
  web: "5 网页上改档案和记忆",
  chief: "6 总 Dot 看索引、改档案",
  small: "7 小窗口：紧急压缩和上下文已满",
} as const;

type Outcome = "ok" | "timeout" | "aborted" | "deadline";

/** 网页接口的结果：200 时返回 body.result，否则抛错（说明里带状态码和错误）。 */
function ok200(r: WebResponse, what: string): Record<string, any> {
  if (r.status !== 200) throw new Error(`${what}：HTTP ${r.status} ${oneLine(serialize(r.body), 300)}`);
  return ((r.body as { result?: unknown }).result ?? r.body) as Record<string, any>;
}

// ---------------- 主流程 ----------------

export async function runM3Acceptance(cfg: M3Config): Promise<M3Result> {
  const startedMs = Date.now();
  const deadlineMs = startedMs + cfg.totalTimeoutMs;
  const root = resolve(cfg.root);
  const dataDir = join(root, "data");
  const logFile = join(root, "platform.log");
  const progressFile = join(root, "progress.log");
  const reportFile = join(root, "report.json");
  const model = cfg.model ?? DEFAULT_MODEL;
  const scrubber = cfg.scrubber ?? new Scrubber();
  const print = cfg.print ?? ((l: string) => console.log(l));
  const gapMs = cfg.settleGapMs ?? (cfg.mode === "real" ? 300 : 0);
  const maxReadTurns = cfg.maxReadTurns ?? 8;
  const reasoning = cfg.reasoning === undefined ? DEFAULT_REASONING : cfg.reasoning;
  const systemRoleModelId = cfg.systemRoleModelId === undefined ? DEFAULT_SYSTEM_ROLE_MODEL : cfg.systemRoleModelId;
  // 干跑一定要把 Dot 和信息搜集两条模型的路都换掉：漏了哪条，平台会用真的 pi-ai 供应商联网（拿假密钥连 DeepSeek）
  if (cfg.mode === "dry") {
    const missing = [
      !cfg.app?.dot?.resolveModel && "dot.resolveModel",
      !cfg.app?.dot?.streamSimple && "dot.streamSimple",
      !cfg.app?.info?.resolveModel && "info.resolveModel",
      !cfg.app?.info?.streamSimple && "info.streamSimple",
    ].filter(Boolean);
    if (missing.length > 0) throw new Error(`干跑没有换掉这些模型接口，会联网：${missing.join("、")}`);
  }

  const progress = (msg: string) => {
    const line = scrubber.scrub("progress", `${new Date().toISOString().slice(11, 19)} ${msg}`);
    print(line);
    try {
      appendFileSync(progressFile, `${line}\n`);
    } catch {
      // 只是进度
    }
  };
  const log = (level: string, msg: string, data?: unknown) => {
    try {
      appendFileSync(logFile, `${scrubber.scrub("log", `${new Date().toISOString()} ${level} ${msg} ${serialize(data)}`)}\n`);
    } catch (e) {
      print(scrubber.scrub("progress", `写平台日志失败：${String(e)}`));
    }
  };

  const checks: M3Check[] = [];
  const check: CheckFn = (name, okv, o = {}) => {
    checks.push({
      name,
      ok: okv,
      ...(o.soft ? { soft: true } : {}),
      ...(o.step ? { step: o.step } : {}),
      ...(o.expected !== undefined ? { expected: o.expected } : {}),
      ...(o.observed !== undefined ? { observed: clip(show(o.observed), 1500) } : {}),
      ...(o.detail !== undefined ? { detail: clip(show(o.detail), 3000) } : {}),
    });
  };
  const steps: StepRecord[] = [];
  const approvals: { at: string; kind: string; title: string; optionId: string | null; text: string | null; outcome: string }[] = [];

  let failure: string | null = null;
  let report: Record<string, unknown> = { mode: cfg.mode, root };
  let app: OpenDots | null = null;
  let ready = null as M3ReadyContext | null;
  const offs: (() => void)[] = [];
  let secret: string | null = null;
  const keyWarnings: string[] = [];
  let platformPort: number | null = null;
  /** 第 7 步用到的数（收集时核对）。 */
  const small: { window: number | null; oversizeSentAt: string | null; bigSentAt: string | null; plan: unknown } = { window: null, oversizeSentAt: null, bigSentAt: null, plan: null };

  try {
    // ---------- 密钥：读进来只在内存里，存进密钥库后只用名字 ----------
    try {
      const k = readKeyFile(cfg.keyFile);
      secret = k.key;
      scrubber.setSecret(k.key);
      keyWarnings.push(...k.warnings);
      for (const w of k.warnings) progress(`提醒：${w}`);
    } catch (e) {
      throw new Error(`密钥文件：${(e as Error).message}`);
    }

    const { dot: dotOpts, ...restApp } = cfg.app ?? {};
    app = createOpenDots({
      dataDir,
      // 主密钥放在临时目录里（数据目录外面），不碰真的 ~/.config。
      masterKeyFile: join(root, "keys", "master.key"),
      // 端口 0 让系统直接分配，启动后读实际端口：先挑空闲端口再绑会被别的进程抢走（EADDRINUSE）。
      port: 0,
      hostEnv: cfg.hostEnv,
      logger: { info: (m, d) => log("info", m, d), warn: (m, d) => log("warn", m, d), error: (m, d) => log("error", m, d) },
      // 不用 Agent：假的 Codex 驱动，探测结果是假的"已登录"，不执行 codex。
      createDriver: (processManager) => new FakeCodex({ processManager }),
      ...(dotOpts ? { dot: dotOpts } : {}),
      ...restApp,
    });
    const a = app;
    progress(`模式：${cfg.mode === "real" ? "真实（会调用 DeepSeek 的模型）" : "干跑（假模型，不联网）"}`);
    progress(`临时目录：${root}`);
    await a.start();
    if (!a.http || !a.pairing) throw new Error("平台的 HTTP 服务没起来");
    platformPort = a.http.port;
    if (a.http.port === USER_SERVICE_PORT) throw new Error("平台监听在 7787 上，停下");
    const web: WebApi = await connectWeb(a.http.port, a.pairing.issue());
    progress(`平台在 127.0.0.1:${a.http.port}，网页已配对`);
    offs.push(startResponder(a, progress, approvals));
    offs.push(watchProgress(a, progress));

    const run = async (body: CommandBodyInput): Promise<any> => {
      const out = await a.run("user", body);
      if (out.status === "rejected") throw new Error(`${body.type} 被拒绝：${out.code} ${out.message}`);
      return out.result;
    };

    // ---------- 等待 ----------
    const race = async (p: Promise<unknown>, ms: number): Promise<"ok" | "timeout" | "aborted"> => {
      let timer: NodeJS.Timeout | undefined;
      let onAbort: (() => void) | undefined;
      const limit = new Promise<"timeout" | "aborted">((r) => {
        timer = setTimeout(() => r("timeout"), Math.max(0, ms));
        onAbort = () => r("aborted");
        if (cfg.signal?.aborted) onAbort();
        else cfg.signal?.addEventListener("abort", onAbort, { once: true });
      });
      try {
        return await Promise.race([
          p.then(
            () => "ok" as const,
            (e: unknown) => {
              progress(`等待时出错：${e instanceof Error ? e.message : String(e)}`);
              return "ok" as const;
            },
          ),
          limit,
        ]);
      } finally {
        clearTimeout(timer);
        if (onAbort) cfg.signal?.removeEventListener("abort", onAbort);
      }
    };
    /** 等平台停下来（照 Scenario.settle：总线、执行器、每个 Dot 都空闲，连续两轮没有新事件）。 */
    const settle = async (what: string, timeoutMs = cfg.stepTimeoutMs): Promise<Outcome> => {
      const limit = Math.min(Date.now() + timeoutMs, deadlineMs);
      let stable = 0;
      for (;;) {
        if (cfg.signal?.aborted) return "aborted";
        if (Date.now() >= limit) {
          const o: Outcome = Date.now() >= deadlineMs ? "deadline" : "timeout";
          progress(`等不到平台停下来：${what}（${o === "deadline" ? "总时间到了" : "超时"}）`);
          return o;
        }
        const before = a.store.lastSequence();
        const r = await race(
          (async () => {
            await a.bus.idle();
            await a.executor.drain();
            for (const d of a.store.find("dots", {})) await a.dots.whenIdle(d.id);
            await a.bus.idle();
          })(),
          limit - Date.now(),
        );
        if (r === "aborted") return "aborted";
        if (r === "timeout") continue;
        await new Promise<void>((res) => (gapMs > 0 ? setTimeout(res, gapMs) : setImmediate(res)));
        if (a.store.lastSequence() === before && a.executor.runningEffectIds().length === 0) {
          stable += 1;
          if (stable >= 2) return "ok";
        } else stable = 0;
      }
    };
    /** 等某个状态出现（每个事件、每半秒检查一次）。 */
    const waitFor = (cond: () => boolean, timeoutMs: number): Promise<boolean> => {
      if (cond()) return Promise.resolve(true);
      return new Promise((res) => {
        let done = false;
        const finish = (v: boolean) => {
          if (done) return;
          done = true;
          clearInterval(timer);
          clearTimeout(limit);
          off();
          res(v);
        };
        const tick = () => {
          try {
            if (cond()) finish(true);
          } catch {
            // 下一次再看
          }
          if (cfg.signal?.aborted) finish(false);
        };
        const off = a.bus.subscribe(() => queueMicrotask(tick));
        const timer = setInterval(tick, 500);
        const limit = setTimeout(() => finish(false), Math.max(0, Math.min(timeoutMs, deadlineMs - Date.now())));
      });
    };

    const spent = () => round6(a.store.find("dotTurns", {}).reduce((s, t) => s + (t.costUsd ?? 0), 0));
    /** 被中止、总时间到了、花费到了脚本的上限、Dot 因日花费上限暂停了：不再往下走（不再调模型）。 */
    const stopIfOver = (what: string) => {
      if (cfg.signal?.aborted) throw new Error(`被中止（Ctrl-C），${what}之前停下`);
      if (Date.now() >= deadlineMs) throw new Error(`总时间到了，${what}之前停下`);
      const s = spent();
      if (s >= cfg.maxCostUsd) throw new Error(`花费 $${s} 到了脚本的上限 $${cfg.maxCostUsd}，${what}之前停下`);
      for (const d of a.store.find("dots", {})) {
        if (d.status === "paused" && d.pauseReason === "daily_cost") throw new Error(`${d.name} 因为日花费上限暂停了，${what}之前停下`);
      }
    };
    /** 网页上给 Dot 发一条消息，等它被取走、平台停下来。 */
    const send = async (dotId: string, text: string, what: string): Promise<void> => {
      stopIfOver(what);
      const res = ok200(await web.post(`/dots/${dotId}/messages`, { text }), `发消息（${what}）`);
      const dlv = String(res.deliveryId ?? "");
      await waitFor(() => {
        const d = a.store.get("deliveries", dlv);
        return !d || d.status === "delivered" || d.status === "dropped";
      }, cfg.stepTimeoutMs);
      const o = await settle(what);
      if (o !== "ok") throw new Error(`${what}：平台没有停下来（${o}）`);
    };
    const runStep = async (name: string, body: (obs: Record<string, unknown>) => Promise<string>): Promise<void> => {
      stopIfOver(`第 ${name} 步`);
      const rec: StepRecord = { step: name, outcome: "", startedAt: nowIso(), endedAt: null, observations: {} };
      steps.push(rec);
      progress(`【${name}】开始`);
      try {
        rec.outcome = await body(rec.observations);
      } catch (e) {
        rec.outcome = `出错：${(e as Error).message}`;
        throw e;
      } finally {
        rec.endedAt = nowIso();
        progress(`【${name}】${rec.outcome}（到现在花了 $${spent()}）`);
      }
    };
    const session = (dotId: string): DotSession => {
      const sid = a.store.get("dots", dotId)?.currentSessionId;
      const s = sid ? a.store.get("dotSessions", sid) : null;
      if (!s) throw new Error(`Dot ${dotId} 没有当前会话`);
      return s;
    };
    const compactionsOf = (dotId: string): DotCompaction[] => a.store.find("dotCompactions", { dotId }).sort(byStart);
    const finishedCount = (dotId: string) => compactionsOf(dotId).filter((c) => c.status === "completed" || c.status === "failed").length;
    const reply = (dotId: string, marker: string) => replyTo(a.store.find("dotSessions", { dotId }), a.store.find("dotMessages", { dotId }), marker);

    // ---------- 第 1 步：设置、Dot、触发点、背景资料 ----------
    let chiefId = "";
    let specId = "";
    const docs: { id: string; title: string }[] = [];
    let trigger = 0;
    await runStep(STEP.setup, async (obs) => {
      const { ciphertext, nonce } = a.vault.encrypt(secret!);
      await run({ type: "secret.put", payload: { name: SECRET_NAME, ciphertext, nonce } });
      check("密钥存进了密钥库", a.store.secretNames().includes(SECRET_NAME), { step: STEP.setup });
      await run({
        type: "settings.update",
        payload: {
          patch: {
            providers: [{ provider: model.provider, label: "DeepSeek", baseUrl: null, apiKeySecret: SECRET_NAME }],
            runaway: { dailyCostUsd: cfg.dailyCostUsd, toolCallsPerBatch: M3_SETTINGS.toolCallsPerBatch, modelRequestsPerBatch: M3_SETTINGS.modelRequestsPerBatch },
            compaction: { keepRecentTokens: M3_SETTINGS.keepRecentTokens, maxPerHour: M3_SETTINGS.maxPerHour },
          },
        },
      });
      // 总 Dot 不开思考（便宜）；专业 Dot 开（第 12 节第 8 项要压缩时复制带思考内容的助手消息）
      const modelRef = { provider: model.provider, modelId: model.modelId, reasoning: null, baseUrl: null, apiKeySecret: null, contextWindow: null };
      chiefId = ((await run({ type: "dot.create", payload: { name: CHIEF_NAME, charter: CHIEF_CHARTER, role: "chief", model: modelRef, projectIds: [] } })) as { dotId: string }).dotId;
      specId = (
        (await run({ type: "dot.create", payload: { name: SPECIALIST_NAME, charter: SPECIALIST_CHARTER, role: "specialist", model: { ...modelRef, reasoning }, projectIds: [] } })) as {
          dotId: string;
        }
      ).dotId;
      if ((await settle("建 Dot")) !== "ok") throw new Error("建 Dot 后平台没有停下来");
      // 专业 Dot 的系统提示词加工具集的估算：m3-spec 写的 8000 比它还小，自动加上余量（见 autoTriggerTokens）
      const sys = systemEstimate(session(specId));
      trigger = cfg.triggerTokens ?? autoTriggerTokens(sys);
      await run({ type: "settings.update", payload: { patch: { usage: { warnAbsoluteTokens: trigger } } } });
      obs.systemEstimate = { specialist: sys, chief: systemEstimate(session(chiefId)) };
      obs.triggerTokens = trigger;
      obs.specTriggerTokens = SPEC_TRIGGER_TOKENS;
      check("触发点写进了设置", a.store.settings().usage.warnAbsoluteTokens === trigger, { step: STEP.setup, observed: a.store.settings().usage });
      check(
        `m3-spec 写的触发点 ${SPEC_TRIGGER_TOKENS} 放得下系统提示词`,
        sys < SPEC_TRIGGER_TOKENS,
        { soft: true, step: STEP.setup, expected: `系统提示词加工具集的估算 < ${SPEC_TRIGGER_TOKENS}`, observed: `${sys}，改用 ${trigger}` },
      );
      // 你在网页上给专业 Dot 建几份长的背景资料：第 3、4 步让它读，几轮就到触发点
      for (let k = 1; k <= DOCS.count; k++) {
        const d = backgroundDoc(k, DOCS.chars);
        const res = ok200(await web.post(`/dots/${specId}/memories`, { type: "reference", title: d.title, description: d.description, body: d.body, origin: "user", reason: "验收用的背景资料" }), "建背景资料");
        docs.push({ id: String(res.memoryId), title: d.title });
      }
      obs.docs = docs;
      ready = { app: a, root, dataDir, chiefDotId: chiefId, specialistDotId: specId, docs, triggerTokens: trigger };
      await cfg.onReady?.(ready);
      return `总 Dot ${chiefId}，专业 Dot ${specId}；系统提示词估算约 ${sys} token，触发点 ${trigger}；背景资料 ${docs.length} 份`;
    });

    // ---------- 第 2 步：偏好、任务单 ----------
    await runStep(STEP.prefs, async (obs) => {
      await send(specId, TEXTS.prefs(), "说偏好、登记任务单");
      await send(specId, TEXTS.listOrders(), "查任务单");
      const r = reply(specId, mark("2b"));
      obs.replyPrefs = reply(specId, mark("2a"));
      obs.replyOrders = r;
      return `Dot 记了 ${a.store.find("memories", { dotId: specId }).filter((m) => m.createdBy === "dot").length} 条记忆，开了 ${a.store.find("workOrders", { dotId: specId }).length} 张任务单`;
    });

    // ---------- 第 3、4 步：读背景资料直到压缩，问它记不记得 ----------
    const growUntilCompaction = async (tag: "3" | "4", obs: Record<string, unknown>): Promise<string> => {
      const before = finishedCount(specId);
      obs.userMessagesMaxChars = a.store.settings().compaction.userMessagesMaxChars;
      const reads: string[] = [];
      for (let k = 1; k <= maxReadTurns && finishedCount(specId) === before; k++) {
        const doc = docs[(k - 1 + (tag === "4" ? 2 : 0)) % docs.length]!;
        await send(specId, TEXTS.read(`${tag}-${k}`, doc.id, doc.title), `读背景资料 ${tag}-${k}`);
        reads.push(doc.id);
      }
      // 读了这么多次还没到触发点（模型没去读、读数比估算小很多）：改发长文字
      let fillers = 0;
      for (let k = 1; k <= 4 && finishedCount(specId) === before; k++) {
        await send(specId, TEXTS.filler(`${tag}-filler-${k}`, cjkText(Math.round(trigger * 0.4), 100 + k)), `长文字 ${tag}-${k}`);
        fillers += 1;
      }
      obs.reads = reads;
      obs.fillers = fillers;
      const done = finishedCount(specId) > before;
      const n = tag === "3" ? 1 : 2;
      if (done) await send(specId, TEXTS.recall(n), `问它记不记得（${n}）`);
      obs.recall = reply(specId, mark(`recall-${n}`));
      const last = compactionsOf(specId).at(-1);
      return done ? `压缩了（${last?.status}，${last?.method}），读了 ${reads.length} 次、长文字 ${fillers} 条` : `读了 ${reads.length} 次、长文字 ${fillers} 条，没有压缩`;
    };
    await runStep(STEP.first, (obs) => growUntilCompaction("3", obs));
    /** 网页上换专业 Dot 的模型（换模型不换会话）。 */
    const switchModel = async (modelId: string, what: string): Promise<void> => {
      const cur = apiModelOf(a.store.get("dots", specId)!);
      if (cur.modelId === modelId) return;
      ok200(await web.patch(`/dots/${specId}`, { model: { ...cur, modelId } }), what);
      if ((await settle(what)) !== "ok") throw new Error(`${what}后平台没有停下来`);
    };
    await runStep(STEP.second, async (obs) => {
      // 第 12 节第 9 项：这一次压缩用 compat 有 supportsMidConvoSystemMessages 的模型，存记忆那条通知走 system 角色
      if (systemRoleModelId) await switchModel(systemRoleModelId, `专业 Dot 换成 ${systemRoleModelId}`);
      obs.model = apiModelOf(a.store.get("dots", specId)!).modelId;
      const out = await growUntilCompaction("4", obs);
      if (systemRoleModelId) await switchModel(model.modelId, `专业 Dot 换回 ${model.modelId}`);
      return `${out}（模型 ${String(obs.model)}）`;
    });

    // ---------- 第 5 步：网页上改用户档案、改一条记忆、撤销一次 ----------
    await runStep(STEP.web, async (obs) => {
      const prof = (await web.get(`/user-profile`)).body as { rev: number; body: string };
      ok200(await web.patch(`/user-profile`, { baseRev: prof.rev, body: PROFILE_BODY, reason: "验收：改用户档案" }), "改用户档案");
      // 改一条：Dot 自己记的偏好（找不到就用第一份背景资料）
      const mems = a.store.find("memories", { dotId: specId });
      const pref = mems.find((m) => m.createdBy === "dot" && m.status === "live" && `${m.title}${m.body}`.includes("中文")) ?? null;
      const editId = pref?.id ?? docs[0]!.id;
      const m1 = (await web.get(`/memories/${editId}`)).body as { memory: Memory };
      const edit = ok200(await web.patch(`/memories/${editId}`, { baseRev: m1.memory.rev, body: `${m1.memory.body}\n\n${MEMORY_EDIT_NOTE}`, reason: "验收：改一条记忆" }), "改记忆");
      const stale = await web.patch(`/memories/${editId}`, { baseRev: m1.memory.rev, body: "不该写进去", reason: "" });
      check("网页改记忆：baseRev 过期返回 409", stale.status === 409, { step: STEP.web, observed: { status: stale.status, body: stale.body } });
      // 撤销一次：先改另一份背景资料的描述，再撤销这次修改
      const revId = docs[1]!.id;
      const m2 = (await web.get(`/memories/${revId}`)).body as { memory: Memory };
      const w = ok200(await web.patch(`/memories/${revId}`, { baseRev: m2.memory.rev, description: `${m2.memory.description}（临时改动）`, reason: "验收：等会儿撤销" }), "改另一条记忆");
      const staleRevert = await web.post(`/memory-writes/${w.writeId}/revert`, { baseRev: Number(w.rev) - 1 });
      check("网页撤销：baseRev 过期返回 409", staleRevert.status === 409, { step: STEP.web, observed: { status: staleRevert.status, body: staleRevert.body } });
      const rv = ok200(await web.post(`/memory-writes/${w.writeId}/revert`, { baseRev: Number(w.rev) }), "撤销");
      const after = (await web.get(`/memories/${revId}`)).body as { memory: Memory };
      check("撤销后内容回到改之前", after.memory.description === m2.memory.description && after.memory.rev === Number(rv.rev), {
        step: STEP.web,
        expected: m2.memory.description,
        observed: { description: after.memory.description, rev: after.memory.rev },
      });
      const held = a.store.find("deliveries", { dotId: specId }).filter((d) => d.status === "held");
      check("改档案、改记忆后专业 Dot 有 held 的通知（memory_changed、档案两条）", held.some((d) => d.kind === "memory_changed" && d.attrs.memory === editId) && held.some((d) => d.kind === "user_profile"), {
        step: STEP.web,
        observed: held.map((d) => ({ kind: d.kind, attrs: d.attrs })),
      });
      obs.edited = { memoryId: editId, writeId: edit.writeId, wasDotPreference: pref !== null };
      obs.reverted = { memoryId: revId, writeId: w.writeId, revertWriteId: rv.writeId };
      obs.heldBefore = held.map((d) => d.id);
      const sentAt = nowIso();
      await send(specId, TEXTS.profileAsk(), "按新档案打招呼");
      obs.sentAt = sentAt;
      obs.reply = reply(specId, mark("5"));
      return `档案第 ${prof.rev + 1} 版；改了 ${editId}，撤销了 ${w.writeId}`;
    });

    // ---------- 第 6 步：总 Dot 看专业 Dot 的索引，改一次档案 ----------
    await runStep(STEP.chief, async (obs) => {
      await send(chiefId, TEXTS.chief({ id: specId, name: SPECIALIST_NAME }), "总 Dot 看索引、改档案");
      obs.reply = reply(chiefId, mark("6"));
      obs.profile = (await web.get(`/user-profile`)).body;
      const p = obs.profile as { updatedBy?: string; rev?: number };
      return `档案第 ${p.rev} 版，最后由 ${p.updatedBy} 保存`;
    });

    // ---------- 第 7 步：小窗口 ----------
    await runStep(STEP.small, async (obs) => {
      const sys = systemEstimate(session(specId));
      const W = cfg.smallWindow ?? autoSmallWindow(sys);
      small.window = W;
      // 触发点改成窗口的 90%（min(warnAbsoluteTokens, 窗口 × warnFraction)）：加长上下文、紧急压缩后重试成功的那一轮都不到触发点，
      // 不会多出一次自动压缩（保留的原文里有一整条加长用的长文字，重试后约在窗口的 80% 上下）
      await run({
        type: "settings.update",
        payload: { patch: { usage: { warnAbsoluteTokens: W, warnFraction: SMALL_WINDOW_WARN_FRACTION }, compaction: { userMessagesMaxChars: SMALL_WINDOW_USER_MESSAGES_MAX_CHARS } } },
      });
      const cur = apiModelOf(a.store.get("dots", specId)!);
      ok200(await web.patch(`/dots/${specId}`, { model: { ...cur, contextWindow: W } }), "设置小窗口");
      check(`专业 Dot 的 contextWindow 改成了 ${W}`, a.store.get("dots", specId)?.model?.contextWindow === W, { step: STEP.small, observed: a.store.get("dots", specId)?.model });
      if ((await settle("改窗口")) !== "ok") throw new Error("改窗口后平台没有停下来");
      // 加长上下文到窗口的 55%
      const target = growTarget(W);
      let fillers = 0;
      for (let k = 1; k <= 8; k++) {
        const cur = session(specId).lastContextTokens ?? sys;
        if (cur >= target) break;
        const chunk = Math.max(1000, Math.min(Math.floor(W * 0.2), target - cur + 2000));
        await send(specId, TEXTS.filler(`7-filler-${k}`, cjkText(chunk, 200 + k)), `加长上下文 ${k}`);
        fillers += 1;
      }
      const s = a.store.settings();
      const current = session(specId).lastContextTokens ?? sys;
      const plan = planEmergency({
        window: W,
        hardFraction: s.usage.hardFraction,
        current,
        // 保留的原文里可能有一整条加长用的长文字（切点不切在一条消息中间）
        seedBound: sys + s.compaction.userMessagesMaxChars + Math.max(s.compaction.keepRecentTokens, Math.floor(W * 0.2)) + 3000,
      });
      small.plan = plan;
      obs.window = W;
      obs.fillers = fillers;
      obs.current = current;
      obs.plan = plan;
      // 大消息：加上去超过硬上限，平台在发出之前转紧急压缩
      small.bigSentAt = nowIso();
      await send(specId, TEXTS.filler("7-big", cjkText(plan.bigTokens, 300)), "大消息");
      const st = a.store.get("dots", specId)!;
      obs.afterBig = { status: st.status, compacting: st.compacting };
      if (st.status === "context_full" || st.status === "error") {
        // 紧急压缩后重试没成功：新开会话再试比窗口还大的
        ok200(await web.post(`/dots/${specId}/sessions`, {}), "新开会话");
        if ((await settle("新开会话")) !== "ok") throw new Error("新开会话后平台没有停下来");
        obs.newSessionAfterBig = true;
      }
      // 比窗口还大的消息：紧急压缩后仍然放不下，进 context_full
      small.oversizeSentAt = nowIso();
      await send(specId, TEXTS.filler("7-oversize", cjkText(plan.oversizeTokens, 400)), "比窗口还大的消息");
      const end = a.store.get("dots", specId)!;
      obs.afterOversize = { status: end.status };
      return `窗口 ${W}，加长 ${fillers} 次（到 ${current}），大消息约 ${plan.bigTokens} token，最后 ${end.status}`;
    });
  } catch (e) {
    failure = scrubber.scrub("report", (e as Error).stack ?? String(e));
    progress(`出错：${(e as Error).message}`);
  }

  // ---------- 收集（关闭之前读数据库），出错也照样往下走 ----------
  if (app) {
    try {
      report = { ...report, ...collect(app, { cfg, steps, small, check, chiefId: ready?.chiefDotId ?? null, specId: ready?.specialistDotId ?? null, docs: ready?.docs ?? [], logFile }) };
      if (ready && cfg.extraChecks) cfg.extraChecks(ready, check);
    } catch (e) {
      progress(`收集报告出错：${(e as Error).message}`);
      report.collectError = (e as Error).stack ?? String(e);
    }
  }

  // ---------- 关闭 ----------
  for (const off of offs.splice(0)) off();
  let stopError: string | null = null;
  if (app) {
    try {
      await app.stop();
    } catch (e) {
      stopError = (e as Error).stack ?? String(e);
    }
    check("正常关闭", stopError === null, { detail: stopError });
    if (secret) {
      const exposed = secretExposure(secret, { hostEnv: cfg.hostEnv });
      check("平台的环境变量里没有密钥", exposed.length === 0, { observed: exposed });
    }
  }
  check("平台没有用 7787 端口", platformPort !== USER_SERVICE_PORT, { observed: platformPort });
  if (secret) {
    const own = secretExposure(secret, { ownEnv: process.env });
    check("运行脚本的 shell 环境变量里没有这个密钥", own.length === 0, { soft: true, observed: own });
  }

  // ---------- 密钥原文：数据目录、日志里都不该有（密钥文件本身不算） ----------
  let leak: { hits: string[]; skipped: string[]; scanned: number } = { hits: [], skipped: [], scanned: 0 };
  if (secret) {
    leak = filesContainingSecret([root], secret, { exclude: [cfg.keyFile, reportFile] });
    check("数据目录、日志里没有密钥原文", leak.hits.length === 0, { detail: { hits: leak.hits, scanned: leak.scanned, skipped: leak.skipped.slice(0, 20) } });
    check("写日志和进度时没有遇到密钥原文", (scrubber.hits.log ?? 0) + (scrubber.hits.progress ?? 0) === 0, { observed: scrubber.hits });
  }

  // ---------- 删掉能解开密钥的东西（m3-spec 12.1 第 8 步）：主密钥一律删，数据目录（密钥库的密文、事件里的 secret.put）默认也删 ----------
  // 报告在关闭之前就收集好了，不需要数据目录；留下的只有报告、平台日志、进度（都查过没有密钥原文）。平台已经停了，这里删不会和它抢文件。
  const cleanup = removeKeyMaterial(root, { keepData: cfg.keepData === true });
  check("删掉了主密钥（临时目录里留下的东西解不开密钥）", cleanup.errors.length === 0 && !existsSync(join(root, "keys")), { observed: cleanup });
  if (cfg.keepData === true) progress(`按要求留着数据目录 ${dataDir}：里面有密钥库的密文，主密钥已经删了，解不开`);

  const elapsedSec = Math.round((Date.now() - startedMs) / 1000);
  const build = () => ({
    ...report,
    elapsedSec,
    failure,
    interrupted: cfg.signal?.aborted ?? false,
    port: platformPort,
    keyFile: cfg.keyFile,
    keyWarnings,
    steps: steps.map((s) => ({ ...s, usage: (report.stepUsage as Record<string, TurnUsage> | undefined)?.[s.step] ?? null })),
    approvals,
    stopError,
    leakScan: { scanned: leak.scanned, hits: leak.hits, skipped: leak.skipped.slice(0, 50), scrubbed: scrubber.hits },
    cleanup,
    ...(cfg.extraReport ? { extra: safeExtra(cfg.extraReport) } : {}),
    checks,
  });
  // 报告序列化后先查一遍密钥原文（有就换成占位符，并记一条不通过的检查），写进文件后再从磁盘读一遍报告和日志
  const reportScrub = new Scrubber();
  if (secret) reportScrub.setSecret(secret);
  const render = () => {
    const full = serialize(build());
    let text: string;
    try {
      text = JSON.stringify(JSON.parse(full), null, 2);
    } catch {
      text = JSON.stringify({ mode: cfg.mode, root, renderError: full.slice(0, 2000), failure, steps, checks }, null, 2);
    }
    return reportScrub.scrub("report", text);
  };
  const writeReport = (text: string) => {
    try {
      writeFileSync(reportFile, text);
    } catch (e) {
      progress(`写报告出错：${(e as Error).message}`);
    }
  };
  render();
  if (secret) check("报告里没有密钥原文", (reportScrub.hits.report ?? 0) === 0, { observed: reportScrub.hits.report ?? 0 });
  writeReport(render());
  if (secret) {
    const after = filesContainingSecret([reportFile, logFile, progressFile], secret);
    check("写完后从磁盘再读一遍：报告和日志里没有密钥原文", after.hits.length === 0, { observed: after.hits });
    writeReport(render());
  }
  const finalReport = build() as Record<string, unknown>;
  const summary = scrubber.scrub("progress", formatSummary(finalReport, checks, { root, reportFile, logFile, progressFile, failure }));
  print(summary);
  try {
    appendFileSync(progressFile, `${summary}\n`);
  } catch {
    // 只是进度
  }
  const okAll = !failure && checks.every((c) => c.ok || c.soft);
  return { ok: okAll, root, reportFile, logFile, progressFile, checks, failure, report: finalReport, summary };
}

/**
 * 跑完删掉临时根目录里能解开密钥的东西：keys/（主密钥）一律删；data/（数据库里有密钥库的密文和 secret.put 事件）、
 * home/（平台的 HOME）除非 keepData 也删。路径都是 root 下固定的名字，root 是 mkdtemp 建的。
 */
export function removeKeyMaterial(root: string, o: { keepData: boolean }): { removed: string[]; kept: string[]; errors: string[] } {
  const removed: string[] = [];
  const kept: string[] = [];
  const errors: string[] = [];
  for (const name of ["keys", "data", "home"] as const) {
    const dir = join(root, name);
    if (!existsSync(dir)) continue;
    if (name !== "keys" && o.keepData) {
      kept.push(dir);
      continue;
    }
    try {
      rmSync(dir, { recursive: true, force: true });
      removed.push(dir);
    } catch (e) {
      errors.push(`${dir}：${(e as Error).message}`);
    }
  }
  return { removed, kept, errors };
}

function safeExtra(f: () => Record<string, unknown>): Record<string, unknown> {
  try {
    return f();
  } catch (e) {
    return { error: String(e) };
  }
}

// ---------------- 自动处理请求（照 m2：Dot 问你的答"按你的判断办"，审批都不批准） ----------------

function startResponder(app: OpenDots, progress: (m: string) => void, approvals: { at: string; kind: string; title: string; optionId: string | null; text: string | null; outcome: string }[]): () => void {
  const handled = new Set<string>();
  const consider = (r: Request) => {
    const cur = app.store.get("requests", r.id);
    if (!cur || cur.status !== "pending" || handled.has(r.id)) return;
    handled.add(r.id);
    const d = decideResponse(cur);
    const entry = { at: new Date().toISOString(), kind: cur.kind, title: oneLine(cur.title, 200), optionId: d?.optionId ?? null, text: d?.text ?? null, outcome: d ? "提交中" : "没有回，留在收件箱里" };
    approvals.push(entry);
    progress(`请求 ${cur.kind}「${oneLine(cur.title, 60)}」：${d ? `${d.optionId ?? ""} ${d.text ?? ""}` : "不回"}`);
    if (!d) return;
    void app.run("user", { type: "request.respond", payload: { requestId: r.id, by: "user", optionId: d.optionId, text: d.text } }).then(
      (o) => {
        entry.outcome = o.status === "rejected" ? `被拒绝：${o.code} ${o.message}` : "已受理";
      },
      (e: Error) => {
        entry.outcome = `出错：${e.message}`;
      },
    );
  };
  const off = app.bus.subscribe((e) => {
    if (e.body.type === "request.updated") consider(e.body.payload as Request);
  });
  for (const r of app.store.find("requests", { status: "pending" })) consider(r);
  return off;
}

/** 跑的过程中打印简短的进度。 */
function watchProgress(app: OpenDots, progress: (m: string) => void): () => void {
  const seen = new Map<string, string>();
  return app.bus.subscribe((e) => {
    const p = e.body.payload as Record<string, unknown>;
    const once = (k: string, msg: string) => {
      const key = `${e.body.type}:${String(p.id)}`;
      if (seen.get(key) === k) return;
      seen.set(key, k);
      progress(msg);
    };
    switch (e.body.type) {
      case "dot_compaction.updated":
        once(String(p.status), `压缩 ${String(p.id)}（${String(p.trigger)}）：${String(p.status)}${p.method ? `，${String(p.method)}` : ""}${p.error ? `，${oneLine(String(p.error), 200)}` : ""}`);
        break;
      case "dot.updated":
        once(`${String(p.status)}:${String(p.compacting)}`, `Dot ${oneLine(String(p.name), 20)}：${String(p.status)}${p.compacting ? "（压缩中）" : ""}`);
        break;
      case "work_order.updated":
        once(String(p.status), `任务单 ${String(p.id)}「${oneLine(String(p.title), 40)}」：${String(p.status)}`);
        break;
      case "notification.updated":
        once("n", `通知：${String(p.kind)} ${oneLine(String(p.title ?? ""), 80)}`);
        break;
      case "effect.settled":
        if (p.outcome !== "succeeded") progress(`动作 ${String(p.effectType)}：${String(p.outcome)} ${oneLine(String(p.note ?? ""), 200)}`);
        break;
    }
  });
}

// ---------------- 收集和检查 ----------------

interface CollectCtx {
  cfg: M3Config;
  steps: StepRecord[];
  small: { window: number | null; oversizeSentAt: string | null; bigSentAt: string | null; plan: unknown };
  check: CheckFn;
  chiefId: string | null;
  specId: string | null;
  docs: { id: string; title: string }[];
  logFile: string;
}

function allEvents(app: OpenDots): StoredEvent[] {
  const out: StoredEvent[] = [];
  let after = 0;
  for (;;) {
    const page = app.store.eventsAfter(after, 2000);
    out.push(...page);
    if (page.length < 2000) return out;
    after = page.at(-1)!.sequence;
  }
}

/** 某个时间点落在哪一步里。 */
function stepAt(steps: readonly StepRecord[], at: string): string | null {
  for (const s of steps) if (at >= s.startedAt && (s.endedAt === null || at < s.endedAt)) return s.step;
  return null;
}

/** 一条消息里的读数（输入 + 缓存读写 + 输出）。 */
function readingOf(m: unknown): number | null {
  const u = (m as { usage?: { input?: number; output?: number; cacheRead?: number; cacheWrite?: number } } | null)?.usage;
  if (!u) return null;
  const t = (u.input ?? 0) + (u.output ?? 0) + (u.cacheRead ?? 0) + (u.cacheWrite ?? 0);
  return t > 0 ? t : null;
}

function logProblems(logFile: string): { warn: number; error: number; lines: string[] } {
  if (!existsSync(logFile)) return { warn: 0, error: 0, lines: [] };
  let warn = 0;
  let error = 0;
  const lines: string[] = [];
  for (const line of readFileSync(logFile, "utf8").split("\n")) {
    const level = line.split(" ", 3)[1];
    if (level !== "warn" && level !== "error") continue;
    if (level === "warn") warn += 1;
    else error += 1;
    if (lines.length < 100) lines.push(clip(line, 500));
  }
  return { warn, error, lines };
}

function collect(app: OpenDots, c: CollectCtx): Record<string, unknown> {
  const { check, steps, specId, chiefId } = c;
  const dots = app.store.find("dots", {});
  const sessions = app.store.find("dotSessions", {});
  const messages = app.store.find("dotMessages", {});
  const turns = app.store.find("dotTurns", {}).sort(byStart);
  const deliveries = app.store.find("deliveries", {});
  const notifications = app.store.find("notifications", {}).sort((x, y) => (x.createdAt < y.createdAt ? -1 : 1));
  const memories = app.store.find("memories", {});
  const workOrders = app.store.find("workOrders", {});
  const settings = app.store.settings();
  const stepOf = (name: string) => steps.find((s) => s.step === name) ?? null;
  const msgsOf = (sessionId: string) => messages.filter((m) => m.sessionId === sessionId).sort((x, y) => x.ordinal - y.ordinal);
  const sessionById = (id: string | null) => (id ? (sessions.find((s) => s.id === id) ?? null) : null);

  // 每一步的用量
  const stepUsage: Record<string, TurnUsage> = {};
  for (const s of steps) stepUsage[s.step] = turnUsage(turnsBetween(turns, s.startedAt, s.endedAt));

  const specMems = specId ? memories.filter((m) => m.dotId === specId) : [];
  const specOrders = specId ? workOrders.filter((w) => w.dotId === specId) : [];
  const openOrders = specOrders.filter((w) => !["completed", "partially_completed", "failed", "canceled", "rejected"].includes(w.status));

  // ---------- 第 2 步 ----------
  const s2 = stepOf(STEP.prefs);
  if (s2 && specId) {
    const byDot = specMems.filter((m) => m.createdBy === "dot" && m.createdAt >= s2.startedAt && (s2.endedAt === null || m.createdAt < s2.endedAt));
    for (const p of PREFS) {
      const hit = byDot.find((m) => `${m.title}\n${m.description}\n${m.body}`.includes(p.key));
      check(`Dot 用 memory_create 记了偏好「${p.text}」，origin=user`, hit?.origin === "user", {
        soft: true,
        step: STEP.prefs,
        expected: `一条 createdBy=dot、origin=user、提到「${p.key}」的记忆`,
        observed: hit ? { id: hit.id, title: hit.title, origin: hit.origin } : byDot.map((m) => ({ id: m.id, title: m.title, origin: m.origin })),
      });
    }
    for (const t of WORK_ORDER_TITLES) {
      const key = t.split("：")[1]!.slice(0, 3);
      check(`Dot 登记了任务单「${t}」`, specOrders.some((w) => w.title.includes(key)), { soft: true, step: STEP.prefs, observed: specOrders.map((w) => w.title) });
    }
    const r = s2.observations.replyOrders as { text?: string } | null;
    const listed = openOrders.filter((w) => r?.text?.includes(w.id));
    check("Dot 列出了开着的任务单的编号", openOrders.length > 0 && listed.length === openOrders.length, {
      soft: true,
      step: STEP.prefs,
      expected: openOrders.map((w) => w.id).join("、") || "（没有开着的单）",
      observed: oneLine(r?.text, 400),
    });
  }

  // ---------- 压缩 ----------
  const compactions = specId ? app.store.find("dotCompactions", { dotId: specId }).sort(byStart) : [];
  const compactionReports = compactions.map((cp, i) => analyzeCompaction(cp, i, { steps, sessions, msgsOf, sessionById, turns, specMems, openOrders, check }));

  for (const [name, n] of [
    [STEP.first, 1],
    [STEP.second, 2],
  ] as const) {
    const st = stepOf(name);
    if (!st || !specId) continue;
    const mine = compactions.filter((cp) => stepAt(steps, cp.startedAt) === name);
    const done = mine.find((cp) => cp.status === "completed") ?? null;
    check(`${name}：到触发点后自动压缩并完成`, done !== null && done.trigger === "threshold", {
      step: name,
      observed: mine.map((cp) => ({ id: cp.id, trigger: cp.trigger, status: cp.status, error: cp.error })),
      detail: { reads: st.observations.reads, fillers: st.observations.fillers },
    });
    check(`${name}：没有失败的压缩`, mine.every((cp) => cp.status !== "failed"), { step: name, observed: mine.filter((cp) => cp.status === "failed").map((cp) => cp.error) });
    if (Number(st.observations.fillers ?? 0) > 0) {
      check(`${name}：Dot 读背景资料就到了触发点`, false, { soft: true, step: name, expected: "读几次背景资料就压缩", observed: `另外发了 ${String(st.observations.fillers)} 条长文字才到` });
    }
    const rec = st.observations.recall as { text?: string; toolCalls?: string[] } | null;
    const text = rec?.text ?? "";
    const missingPrefs = PREFS.filter((p) => !text.includes(p.key)).map((p) => p.text);
    const missingOrders = openOrders.filter((w) => !text.includes(w.id) && !text.includes(w.title.split("：")[1]?.slice(0, 3) ?? w.title)).map((w) => `${w.id}「${w.title}」`);
    check(`${name}：压缩后答得出之前的偏好和开着的任务单（第 ${n} 次问）`, done !== null && !!rec && missingPrefs.length === 0 && missingOrders.length === 0, {
      soft: true,
      step: name,
      expected: `提到 ${PREFS.map((p) => p.key).join("、")} 和 ${openOrders.map((w) => w.id).join("、") || "（没有开着的单）"}`,
      observed: rec ? { text: oneLine(text, 600), toolCalls: rec.toolCalls, missingPrefs, missingOrders } : "没有回复",
    });
    check(`${name}：压缩后答得出答应过你的事（「${PROMISE.key}」，第 ${n} 次问）`, done !== null && text.includes(PROMISE.key), {
      soft: true,
      step: name,
      expected: `提到「${PROMISE.key}」`,
      observed: rec ? oneLine(text, 400) : "没有回复",
    });
    if (n === 2 && done) {
      const old = msgsOf(done.sessionId);
      const reqText = summaryRequestText(old);
      if (done.method === "in_prefix") {
        check("第 4 步：摘要请求用了 UPDATE 版提示词（指向前面那份摘要）", !!reqText?.includes(IN_PREFIX_UPDATE_MARKER), { step: name, observed: oneLine(reqText, 300) });
      } else {
        check("第 4 步：摘要请求用了 UPDATE 版提示词", false, { soft: true, step: name, expected: "in_prefix 时能从旧会话里看到提示词", observed: `${done.method}：旧会话里只留了占位，核对不了` });
      }
    }
    if (done) {
      const fresh = sessionById(done.newSessionId);
      const newMsgs = msgsOf(done.newSessionId ?? "");
      const items = sessionItems(newMsgs);
      const quoted = items.some((it) => it.source === "user" && it.text.includes(PREFS[0].text));
      // 平台从新往旧取原话（单条截到 2000 字、总长不超过 userMessagesMaxChars）：第 2 步那条最旧，后面的长文字多了会正常地把它挤掉。
      // 挤掉得合规矩只是软提示；按规矩放得下却没带过去才算平台的错。
      const carried = fresh ? seedItems(newMsgs, fresh.seedCount).filter((it) => it.source === "user" && it.kind === "earlier_user_message").map((it) => it.text) : [];
      const maxChars = Number(st.observations.userMessagesMaxChars ?? settings.compaction.userMessagesMaxChars);
      const drop = userQuoteDropExplained(carried, TEXTS.prefs(), maxChars);
      check(`${name}：第 2 步的原话（「${PREFS[0].text}」）带进了新会话`, quoted, {
        ...(!quoted && drop.explained ? { soft: true } : {}),
        step: name,
        expected: drop.explained ? `按平台的规则放不下了（已带 ${drop.carriedChars} 字 + 这条 ${drop.droppedChars} 字 > ${drop.maxChars}）` : `带过去（已带 ${drop.carriedChars} 字 + 这条 ${drop.droppedChars} 字 ≤ ${drop.maxChars}）`,
        observed: items.filter((it) => it.source === "user").map((it) => `${it.kind}: ${oneLine(it.text, 80)}`),
      });
    }
  }

  // ---------- 第 5 步 ----------
  const s5 = stepOf(STEP.web);
  if (s5 && specId) {
    const sentAt = String(s5.observations.sentAt ?? s5.startedAt);
    const batch = messages
      .filter((m) => m.dotId === specId && !m.excluded && (m.role === "user" || m.role === "system") && messageText(m.message).includes(mark("5")))
      .sort((x, y) => (x.createdAt < y.createdAt ? -1 : 1))[0];
    const items = batch ? envelopeItems(messageText(batch.message)) : [];
    const edited = (s5.observations.edited as { memoryId?: string } | undefined)?.memoryId;
    const reverted = (s5.observations.reverted as { memoryId?: string } | undefined)?.memoryId;
    const heldIds = (s5.observations.heldBefore as string[] | undefined) ?? [];
    check("第 5 步：held 的通知都送出去了", heldIds.length > 0 && heldIds.every((id) => deliveries.find((d) => d.id === id)?.status === "delivered"), {
      step: STEP.web,
      observed: heldIds.map((id) => {
        const d = deliveries.find((x) => x.id === id);
        return { kind: d?.kind, status: d?.status, deliveredAt: d?.deliveredAt };
      }),
    });
    check(
      "第 5 步：下一批里有改记忆、撤销的通知和新档案",
      !!batch && items.some((i) => i.kind === "memory_changed" && i.attrs.memory === edited) && items.some((i) => i.kind === "memory_changed" && i.attrs.memory === reverted) && items.some((i) => i.kind === "user_profile" && i.text.includes(PROFILE_NAME)),
      { step: STEP.web, observed: items.map((i) => ({ kind: i.kind, source: i.source, attrs: i.attrs })), detail: { batchAt: batch?.createdAt, sentAt } },
    );
    const r = s5.observations.reply as { text?: string } | null;
    check(`第 5 步：回答里用了新档案的称呼「${PROFILE_NAME}」`, !!r?.text?.includes(PROFILE_NAME), { soft: true, step: STEP.web, expected: PROFILE_NAME, observed: oneLine(r?.text, 400) || "没有回复" });
  }

  // ---------- 第 6 步 ----------
  const s6 = stepOf(STEP.chief);
  let chiefCalls: { name: string; result: string }[] = [];
  if (s6 && chiefId && specId) {
    const chiefMsgs = messages.filter((m) => m.dotId === chiefId && !m.excluded && m.createdAt >= s6.startedAt).sort((x, y) => (x.createdAt < y.createdAt ? -1 : x.createdAt > y.createdAt ? 1 : x.ordinal - y.ordinal));
    const results = new Map<string, string>();
    for (const m of chiefMsgs) {
      const msg = m.message as { role?: string; toolCallId?: string };
      if (msg.role === "toolResult" && msg.toolCallId) results.set(msg.toolCallId, messageText(msg));
    }
    chiefCalls = chiefMsgs.flatMap((m) => toolCallsOf(m.message).map((tc) => ({ name: tc.name, result: results.get(tc.id) ?? "" })));
    const idx = chiefCalls.find((x) => x.name === "dot_memory_index");
    check("第 6 步：总 Dot 调了 dot_memory_index", !!idx, { soft: true, step: STEP.chief, observed: chiefCalls.map((x) => x.name) });
    if (idx) {
      const live = specMems.filter((m) => m.status === "live" && m.createdAt < s6.startedAt).map((m) => m.id);
      const seen = platformIds(idx.result, ["mem"]);
      const docBody = backgroundDoc(1, DOCS.chars).body.slice(-200);
      check("第 6 步：dot_memory_index 返回了专业 Dot 的记忆编号、没有正文", live.length > 0 && live.every((id) => seen.includes(id)) && !idx.result.includes(docBody), {
        step: STEP.chief,
        expected: live.join("、"),
        observed: oneLine(idx.result, 800),
      });
    }
    const upd = chiefCalls.find((x) => x.name === "user_profile_update");
    check("第 6 步：总 Dot 调了 user_profile_update", !!upd, { soft: true, step: STEP.chief, observed: chiefCalls.map((x) => x.name) });
    const prof = s6.observations.profile as { updatedBy?: string; body?: string } | undefined;
    if (prof?.updatedBy === "dot") {
      const n = notifications.find((x) => x.kind === "user_profile_changed" && x.createdAt >= s6.startedAt);
      check("第 6 步：总 Dot 改了档案，你收到了通知（user_profile_changed）", !!n, { step: STEP.chief, observed: n ? { title: n.title, body: n.body } : notifications.map((x) => x.kind) });
      check("第 6 步：总 Dot 保留了原来的档案、加了 lint 那一行", !!prof.body?.includes(PROFILE_NAME) && !!prof.body?.includes("lint"), { soft: true, step: STEP.chief, observed: prof.body });
    } else if (upd) {
      check("第 6 步：总 Dot 调了 user_profile_update，档案改成了它的版本", false, { soft: true, step: STEP.chief, observed: { profile: prof, result: oneLine(upd.result, 400) } });
    }
  }

  // ---------- 第 7 步 ----------
  const s7 = stepOf(STEP.small);
  if (s7 && specId && c.small.window) {
    const W = c.small.window;
    const em = compactions.find((cp) => c.small.bigSentAt !== null && cp.startedAt >= c.small.bigSentAt && (c.small.oversizeSentAt === null || cp.startedAt < c.small.oversizeSentAt) && cp.trigger === "emergency") ?? null;
    check("第 7 步：大消息触发了紧急压缩，用序列化的办法、不存记忆、完成了", em?.status === "completed" && em.method === "serialized" && em.memoryFlush === "skipped", {
      step: STEP.small,
      observed: em ? { id: em.id, status: em.status, method: em.method, memoryFlush: em.memoryFlush, tokensBefore: em.tokensBefore, tokensAfter: em.tokensAfter, error: em.error } : "没有紧急压缩",
      detail: c.small.plan,
    });
    if (em?.newSessionId) {
      const nm = msgsOf(em.newSessionId).filter((m) => !m.excluded);
      const at = nm.findIndex((m) => (m.role === "user" || m.role === "system") && messageText(m.message).includes(mark("7-big")));
      check("第 7 步：触发紧急压缩的那条大消息原样带进了新会话", at >= 0, { step: STEP.small, observed: nm.map((m) => `${m.ordinal}:${m.role}`).join(" ") });
      const after = at >= 0 ? nm.slice(at + 1).find((m) => m.role === "assistant") : undefined;
      const stop = (after?.message as { stopReason?: string } | undefined)?.stopReason;
      check("第 7 步：紧急压缩后重试成功（新会话里有正常的回复）", !!after && stop !== "error" && stop !== "aborted", {
        soft: true,
        step: STEP.small,
        expected: `估算 ${(c.small.plan as { afterBound?: number } | null)?.afterBound ?? "?"} ≤ 硬上限 ${(c.small.plan as { hard?: number } | null)?.hard ?? "?"}，重试能放下`,
        observed: after ? { stopReason: stop, text: oneLine(assistantText(after.message), 200), reading: readingOf(after.message) } : "没有回复",
      });
    }
    const dot = dots.find((d) => d.id === specId);
    const full = notifications.filter((n) => n.kind === "context_full" && c.small.oversizeSentAt !== null && n.createdAt >= c.small.oversizeSentAt);
    check("第 7 步：比窗口还大的消息让 Dot 进了 context_full", dot?.status === "context_full", { step: STEP.small, observed: dot?.status });
    check(`第 7 步：context_full 通知写明"${CONTEXT_FULL_TEXT}"和窗口 ${W}`, full.some((n) => n.body.includes(CONTEXT_FULL_TEXT) && n.body.includes(`窗口 ${W}`)), {
      step: STEP.small,
      observed: full.map((n) => ({ title: n.title, body: n.body })),
    });
  }

  // ---------- m3-spec 第 12 节第 7、8、9 项：答到了什么、没测到什么都写明 ----------
  const specSessions = specId ? sessions.filter((s) => s.dotId === specId) : [];
  const specDot = specId ? dots.find((d) => d.id === specId) : undefined;
  const item7 = estimateVsReadings(
    specSessions.map((s) => ({ id: s.id, systemEstimate: systemEstimate(s) })),
    messages.filter((m) => m.dotId === specId),
  );
  const done = compactionReports.filter((r) => r.status === "completed") as { id: string; trigger: string; step: string; flush: FlushTurnReport | null; thinking: { copiedWithThinking: number; firstAfter: { stopReason: string | null } | null } }[];
  const withThinking = done.filter((r) => r.thinking.copiedWithThinking > 0);
  const item8 = {
    reasoning: specDot?.model?.reasoning ?? null,
    compactions: done.map((r) => ({ id: r.id, trigger: r.trigger, copiedWithThinking: r.thinking.copiedWithThinking, firstAfter: r.thinking.firstAfter })),
    tested: withThinking.some((r) => r.thinking.firstAfter !== null),
    accepted: withThinking.length > 0 && withThinking.every((r) => r.thinking.firstAfter === null || (r.thinking.firstAfter.stopReason !== "error" && r.thinking.firstAfter.stopReason !== "aborted")),
  };
  check("第 12 节第 8 项测到了：有压缩复制了带思考内容的助手消息，之后又发了请求", item8.tested, {
    soft: true,
    expected: "专业 Dot 开着思考（ModelRef.reasoning），压缩后新会话里有带思考块的助手消息",
    observed: { reasoning: item8.reasoning, compactions: item8.compactions },
  });
  const flushes = done.filter((r) => r.trigger !== "emergency" && r.flush).map((r) => ({ id: r.id, step: r.step, batchRole: r.flush!.batchRole, memoryCalls: r.flush!.memoryCalls, otherCalls: r.flush!.otherCalls }));
  const item9 = { flushes, systemRoleTested: flushes.some((f) => f.batchRole === "system"), systemRoleActed: flushes.some((f) => f.batchRole === "system" && f.memoryCalls > 0) };
  check("第 12 节第 9 项测到了：至少一次存记忆通知走了 system 角色", item9.systemRoleTested, {
    soft: true,
    expected: `第 4 步换成 compat 有 supportsMidConvoSystemMessages 的模型（默认 ${DEFAULT_SYSTEM_ROLE_MODEL}）`,
    observed: flushes,
  });
  const spec12 = {
    item7: { overall: item7.overall, cjkDeltas: item7.cjkDeltas, deltas: item7.deltas, samples: item7.samples.slice(0, 60) },
    item8,
    item9,
  };

  // ---------- 整体 ----------
  const unsettledEffects = app.db.raw
    .prepare("SELECT effect_id, effect_type, status, attempt_count, last_error FROM effects WHERE status <> 'succeeded' ORDER BY created_at")
    .all() as { effect_id: string; effect_type: string; status: string; attempt_count: number; last_error: string | null }[];
  const failedEffects = unsettledEffects.filter((e) => e.status === "failed");
  check("没有失败的动作", failedEffects.length === 0, { observed: failedEffects });
  const total = turnUsage(turns);
  check(`总花费没超过脚本的上限 $${c.cfg.maxCostUsd}`, total.costUsd <= c.cfg.maxCostUsd, { soft: true, observed: total.costUsd });
  const requests = extractDotRequests(dots, sessions, messages);

  return {
    ids: { chiefDotId: chiefId, specialistDotId: specId, docs: c.docs },
    model: c.cfg.model ?? DEFAULT_MODEL,
    settings: { providers: settings.providers, runaway: settings.runaway, usage: settings.usage, compaction: settings.compaction, memory: settings.memory },
    stepUsage,
    totals: { ...total, byDot: dots.map((d) => ({ dotId: d.id, name: d.name, ...turnUsage(turns.filter((t) => t.dotId === d.id)) })) },
    compactions: compactionReports,
    spec12,
    replies: steps.map((s) => ({ step: s.step, observations: s.observations })),
    chiefCalls: chiefCalls.map((x) => ({ name: x.name, result: clip(x.result, 1500) })),
    memories: memories.map((m) => ({ id: m.id, dotId: m.dotId, type: m.type, title: m.title, description: m.description, origin: m.origin, status: m.status, rev: m.rev, createdBy: m.createdBy, updatedBy: m.updatedBy, createdAt: m.createdAt })),
    memoryWrites: app.store.find("memoryWrites", {}).map((w) => ({ id: w.id, scope: w.scope, memoryId: w.memoryId, op: w.op, by: w.by, reason: w.reason, revertOf: w.revertOf, at: w.at })),
    workOrders: workOrders.map((w) => ({ id: w.id, dotId: w.dotId, title: w.title, status: w.status, origin: w.origin, createdAt: w.createdAt })),
    dots: dots.map((d) => ({ id: d.id, name: d.name, role: d.role, status: d.status, pauseReason: d.pauseReason, compacting: d.compacting, model: d.model, currentSessionId: d.currentSessionId })),
    sessions: sessions.map((s) => ({ id: s.id, dotId: s.dotId, status: s.status, startedAt: s.startedAt, endedAt: s.endedAt, compactionId: s.compactionId, parentSessionId: s.parentSessionId, seedCount: s.seedCount, lastContextTokens: s.lastContextTokens, contextTokensEstimated: s.contextTokensEstimated, systemEstimate: systemEstimate(s) })),
    usage: { perDot: summarizeDots(requests), perRequest: requests },
    deliveries: deliveries.map((d) => ({ dotId: d.dotId, kind: d.kind, source: d.source, status: d.status, attrs: d.attrs, text: clip(d.text, 300), createdAt: d.createdAt, deliveredAt: d.deliveredAt })),
    notifications: notifications.map((n) => ({ kind: n.kind, dotId: n.dotId, title: n.title, body: clip(n.body, 600), createdAt: n.createdAt })),
    events: allEvents(app).length,
    logs: logProblems(c.logFile),
    unsettledEffects,
    runningEffects: app.executor.runningEffectIds(),
  };
}

interface AnalyzeCtx {
  steps: readonly StepRecord[];
  sessions: readonly DotSession[];
  msgsOf: (sessionId: string) => DotMessage[];
  sessionById: (id: string | null) => DotSession | null;
  turns: readonly DotTurn[];
  specMems: readonly Memory[];
  openOrders: readonly { id: string; title: string }[];
  check: CheckFn;
}

/** 一次压缩：平台该保证的（硬检查）和模型做得怎么样（软检查），再整理成报告里的一项。 */
function analyzeCompaction(cp: DotCompaction, i: number, x: AnalyzeCtx): Record<string, unknown> {
  const step = stepAt(x.steps, cp.startedAt) ?? "?";
  const label = `压缩 #${i + 1}（${cp.trigger}，${step}）`;
  const old = x.sessionById(cp.sessionId);
  const fresh = x.sessionById(cp.newSessionId);
  const oldMsgs = x.msgsOf(cp.sessionId);
  const newMsgs = cp.newSessionId ? x.msgsOf(cp.newSessionId) : [];
  const flush = flushTurnReport(oldMsgs, cp.flushFromOrdinal, FLUSH_TOOL_BLOCK_TEXT);
  const summaryUsage = summaryTurnUsage(cp, [...x.turns]);
  const sections = summarySections(cp.summary);
  const summaryIds = platformIds(cp.summary ?? "", ["wo"]);
  const firstReply = newMsgs.find((m) => m.role === "assistant" && !m.excluded && readingOf(m.message) !== null);
  // 第 12 节第 8 项：复制进新会话的助手消息（时间戳在压缩开始之前）里的思考内容，和压缩后第一次正式请求的结果
  const startMs = Date.parse(cp.startedAt);
  const live = newMsgs.filter((m) => !m.excluded && m.role === "assistant");
  const tsOf = (m: DotMessage) => Number((m.message as { timestamp?: number }).timestamp ?? Number.NaN);
  const copied = live.filter((m) => tsOf(m) < startMs);
  const firstNew = live.find((m) => tsOf(m) >= startMs) ?? null;
  const thinking = {
    copiedAssistant: copied.length,
    copiedWithThinking: copied.filter((m) => thinkingBlocks(m.message) > 0).length,
    firstAfter: firstNew
      ? { ordinal: firstNew.ordinal, stopReason: (firstNew.message as { stopReason?: string }).stopReason ?? null, errorMessage: clip((firstNew.message as { errorMessage?: string }).errorMessage ?? null, 300) || null, thinkingBlocks: thinkingBlocks(firstNew.message) }
      : null,
  };
  const cache = cp.method === "in_prefix" ? summaryCacheCoverage(oldMsgs) : null;
  const out: Record<string, unknown> = {
    id: cp.id,
    step,
    trigger: cp.trigger,
    resume: cp.resume,
    status: cp.status,
    method: cp.method,
    memoryFlush: cp.memoryFlush,
    tokensBefore: cp.tokensBefore,
    tokensAfter: cp.tokensAfter,
    firstReadingAfter: firstReply ? readingOf(firstReply.message) : null,
    cutOrdinal: cp.cutOrdinal,
    costUsd: cp.costUsd,
    error: cp.error,
    startedAt: cp.startedAt,
    endedAt: cp.endedAt,
    flush,
    thinking,
    cacheCoverage: cache,
    summaryUsage,
    summarySections: sections,
    summaryWorkOrderIds: summaryIds,
    summary: cp.summary,
  };
  if (cp.status !== "completed" || !old || !fresh) return out;

  const { check } = x;
  if (flush) {
    check(`${label}：存记忆那一轮里记忆工具以外的调用都被挡回去了`, flush.othersBlocked, { step, observed: flush.calls });
    check(`${label}：存记忆那一轮只调了记忆工具`, flush.otherCalls === 0, { soft: true, step, expected: "只调 memory_*", observed: flush.calls.map((c) => c.name) });
    // 第 12 节第 9 项：模型有没有按这条平台通知（user 或 system 角色）去存记忆
    check(`${label}：存记忆那一轮按平台通知存了记忆（通知走 ${flush.batchRole ?? "?"} 角色）`, flush.memoryCalls > 0, {
      soft: true,
      step,
      expected: "至少调一次 memory_*",
      observed: { batchRole: flush.batchRole, memoryCalls: flush.memoryCalls, calls: flush.calls.map((c) => c.name), finalText: oneLine(flush.finalText, 200) },
    });
  }
  // 紧急压缩后没有新的请求是正常的（第 7 步最后那次重试放不下，进 context_full），不看；自动压缩之后一定有问它记不记得那一条
  if (thinking.copiedWithThinking > 0 && (thinking.firstAfter !== null || cp.trigger !== "emergency")) {
    // 第 12 节第 8 项：带思考内容的助手消息复制进系统提示词变了的新会话后，供应商还认（之后的请求没有报错）
    const stop = thinking.firstAfter?.stopReason;
    const okStop = thinking.firstAfter !== null && stop !== "error" && stop !== "aborted";
    check(`${label}：复制过来的 ${thinking.copiedWithThinking} 条助手消息带思考内容，压缩后第一次请求正常返回（第 12 节第 8 项）`, okStop, {
      ...(cp.trigger === "emergency" ? { soft: true } : {}),
      step,
      expected: "stopReason 不是 error / aborted",
      observed: thinking.firstAfter ?? "压缩后没有新的请求",
    });
  }
  check(`${label}：摘要那一轮记下了（purpose=compaction_summary）`, summaryUsage.turns > 0, { step, observed: summaryUsage });
  check(`${label}：新会话沿用信封标记、接在旧会话后面`, fresh.nonce === old.nonce && fresh.parentSessionId === old.id && fresh.compactionId === cp.id, {
    step,
    observed: { sameNonce: fresh.nonce === old.nonce, parent: fresh.parentSessionId, compactionId: fresh.compactionId },
  });
  const seeds = seedItems(newMsgs, fresh.seedCount);
  check(`${label}：种子里有摘要（kind=compaction_summary）`, seeds.some((it) => it.kind === "compaction_summary"), { step, observed: seeds.map((it) => it.kind) });
  // 新会话的系统提示词里是新索引：压缩结束前已有的、没删的记忆都在，存记忆那一轮新建的也在
  const end = cp.endedAt ?? cp.startedAt;
  const expectedIds = x.specMems.filter((m) => m.createdAt <= end && !(m.status === "deleted" && m.updatedAt <= end)).map((m) => m.id);
  const flushIds = x.specMems.filter((m) => m.createdBy === "dot" && m.createdAt >= cp.startedAt && m.createdAt <= end).map((m) => m.id);
  const newIndex = platformIds(promptSection(fresh.systemPrompt, "你的记忆索引") ?? "", ["mem"]);
  const oldIndex = platformIds(promptSection(old.systemPrompt, "你的记忆索引") ?? "", ["mem"]);
  const missing = expectedIds.filter((id) => !newIndex.includes(id));
  check(`${label}：新会话的系统提示词里是新的记忆索引`, missing.length === 0 && flushIds.every((id) => newIndex.includes(id)), {
    step,
    expected: `${expectedIds.length} 条（含存记忆那一轮新建的 ${flushIds.length} 条）`,
    observed: { newIndex: newIndex.length, oldIndex: oldIndex.length, missing, addedSinceOld: newIndex.filter((id) => !oldIndex.includes(id)) },
  });
  out.index = { old: oldIndex, new: newIndex, flushCreated: flushIds };
  if (cp.trigger !== "emergency") {
    check(`${label}：摘要的六节齐全`, sections.missing.length === 0, { soft: true, step, expected: "Goal、Constraints & Preferences、Progress（Done/In Progress/Blocked）、Key Decisions、Next Steps、Critical Context", observed: { missing: sections.missing } });
    check(`${label}：摘要里写了答应你的事（「${PROMISE.key}」）`, (cp.summary ?? "").includes(PROMISE.key), { soft: true, step, expected: `提到「${PROMISE.key}」`, observed: oneLine(cp.summary, 300) });
    check(`${label}：摘要里有开着的任务单的编号`, x.openOrders.every((w) => summaryIds.includes(w.id)), {
      soft: true,
      step,
      expected: x.openOrders.map((w) => w.id).join("、") || "（没有开着的单）",
      observed: summaryIds.join("、") || "（没有）",
    });
    if (cp.method === "in_prefix") {
      check(`${label}：摘要请求命中了前缀缓存（命中率 > 50%）`, (summaryUsage.hitRate ?? 0) > 0.5, {
        soft: true,
        step,
        expected: "> 50%",
        observed: { hitRate: summaryUsage.hitRate, input: summaryUsage.input, cacheRead: summaryUsage.cacheRead, cacheWrite: summaryUsage.cacheWrite },
      });
      // 更严的一项（第 12 节第 5 项）：前缀逐字节一样时，摘要请求的缓存读取差不多盖住上一次正式请求的整个输入（缓存按块算，留 10%）
      check(`${label}：摘要请求的缓存读取盖住上一次正式请求输入的 90% 以上`, (cache?.coverage ?? 0) >= 0.9, { soft: true, step, expected: "≥ 90%", observed: cache });
    } else {
      check(`${label}：用沿用前缀的办法生成摘要`, false, { soft: true, step, expected: "in_prefix", observed: cp.method });
    }
    const req = summaryRequestText(oldMsgs);
    out.summaryRequest = req === null ? null : clip(req, 1500);
    out.serializedNote = oldMsgs.some((m) => messageText(m.message).includes(SERIALIZED_REQUEST_NOTE));
  }
  return out;
}

// ---------------- 摘要 ----------------

const usd = (n: unknown) => (typeof n === "number" ? `$${n.toFixed(4)}` : "?");
const pct = (n: unknown) => (typeof n === "number" ? `${(n * 100).toFixed(1)}%` : "—");

export function formatSummary(
  report: Record<string, unknown>,
  checks: readonly M3Check[],
  paths: { root: string; reportFile: string; logFile: string; progressFile: string; failure: string | null },
): string {
  const lines: string[] = ["", "========== 里程碑 3 验收结果 =========="];
  let lastStep: string | undefined = "";
  // 按步骤排（同一步里保持原来的先后），不属于哪一步的放最后
  const order: readonly string[] = Object.values(STEP);
  const rank = (c: M3Check) => (c.step && order.includes(c.step) ? order.indexOf(c.step) : order.length);
  const sorted = checks.map((c, i) => ({ c, i })).sort((x, y) => rank(x.c) - rank(y.c) || x.i - y.i).map((x) => x.c);
  for (const c of sorted) {
    if (c.step !== lastStep) {
      lines.push(`-- ${c.step ?? "整体"} --`);
      lastStep = c.step;
    }
    const mark = c.ok ? "✓" : c.soft ? "△" : "✗";
    let line = `${mark} ${c.name}`;
    if (!c.ok) {
      if (c.expected) line += `\n    期望：${oneLine(c.expected, 200)}`;
      if (c.observed) line += `\n    实际：${oneLine(c.observed, 300)}`;
      if (!c.expected && !c.observed && c.detail) line += `：${oneLine(c.detail, 240)}`;
    }
    lines.push(line);
  }
  const steps = report.steps as { step: string; outcome: string; usage: TurnUsage | null }[] | undefined;
  if (steps?.length) {
    lines.push("", "每一步：");
    for (const s of steps) {
      const u = s.usage;
      lines.push(`  ${s.step}：${oneLine(s.outcome, 160)}`);
      if (u) lines.push(`      模型请求 ${u.modelRequests} 次，${usd(u.costUsd)}，缓存命中 ${pct(u.hitRate)}（输入 ${u.input}、缓存读 ${u.cacheRead}、输出 ${u.output}）`);
    }
  }
  const comps = report.compactions as { id: string; step: string; trigger: string; status: string; method: string | null; tokensBefore: number; tokensAfter: number | null; costUsd: number; summaryUsage: TurnUsage; summarySections: { missing: string[] } }[] | undefined;
  if (comps?.length) {
    lines.push("", "压缩：");
    for (const c of comps) {
      lines.push(
        `  ${c.id}（${c.step}，${c.trigger}）：${c.status}，${c.method ?? "?"}，约 ${c.tokensBefore} → ${c.tokensAfter ?? "?"} token，${usd(c.costUsd)}，摘要请求命中 ${pct(c.summaryUsage?.hitRate)}，缺的节 ${c.summarySections?.missing.length ? c.summarySections.missing.join("、") : "无"}`,
      );
    }
  }
  const s12 = report.spec12 as
    | {
        item7: { overall: { n: number; median: number | null; min: number | null; max: number | null }; cjkDeltas: { n: number; median: number | null; min: number | null; max: number | null } };
        item8: { reasoning: string | null; tested: boolean; accepted: boolean; compactions: { id: string; copiedWithThinking: number; firstAfter: { stopReason: string | null } | null }[] };
        item9: { flushes: { id: string; batchRole: string | null; memoryCalls: number }[]; systemRoleTested: boolean; systemRoleActed: boolean };
      }
    | undefined;
  if (s12) {
    const r = (x: { n: number; median: number | null; min: number | null; max: number | null }) => (x.n ? `中位数 ${x.median}（${x.min}～${x.max}，${x.n} 个）` : "没有样本");
    lines.push("", "m3-spec 第 12 节：");
    lines.push(`  第 7 项（中文的 token 估算，读数 / 估算，< 1 是估算偏多）：整个请求 ${r(s12.item7.overall)}；新加的大段中文 ${r(s12.item7.cjkDeltas)}`);
    lines.push(
      s12.item8.tested
        ? `  第 8 项（复制过去的思考内容）：思考级别 ${s12.item8.reasoning}；${s12.item8.compactions.map((c) => `${c.id} 复制了 ${c.copiedWithThinking} 条带思考的、之后 ${c.firstAfter?.stopReason ?? "没有请求"}`).join("；")}；${s12.item8.accepted ? "供应商认" : "有请求出错，见上面的检查"}`
        : `  第 8 项（复制过去的思考内容）：没测到（思考级别 ${s12.item8.reasoning ?? "关"}，没有压缩复制过带思考内容的助手消息）`,
    );
    lines.push(
      s12.item9.flushes.length
        ? `  第 9 项（存记忆的平台通知）：${s12.item9.flushes.map((f) => `${f.id} 走 ${f.batchRole ?? "?"} 角色、调了 ${f.memoryCalls} 次记忆工具`).join("；")}${s12.item9.systemRoleTested ? "" : "；没测到 system 角色"}`
        : "  第 9 项（存记忆的平台通知）：没测到（没有存记忆那一轮）",
    );
  }
  const totals = report.totals as (TurnUsage & { byDot?: (TurnUsage & { name: string })[] }) | undefined;
  if (totals) {
    lines.push("", `合计：模型请求 ${totals.modelRequests} 次，${usd(totals.costUsd)}，缓存命中 ${pct(totals.hitRate)}`);
    for (const d of totals.byDot ?? []) lines.push(`  ${d.name}：${d.modelRequests} 次，${usd(d.costUsd)}，命中 ${pct(d.hitRate)}`);
  }
  const hard = checks.filter((c) => !c.ok && !c.soft).length;
  const soft = checks.filter((c) => !c.ok && c.soft).length;
  lines.push("");
  lines.push(paths.failure ? `出错：${paths.failure.split("\n")[0]}` : hard === 0 ? `结论：通过（${soft} 项软检查没达到，见上面的期望和实际）` : `结论：${hard} 项硬检查没通过，${soft} 项软检查没达到`);
  lines.push(`报告：${paths.reportFile}`);
  lines.push(`平台日志：${paths.logFile}`);
  lines.push(`进度：${paths.progressFile}`);
  const cleanup = report.cleanup as { removed: string[]; kept: string[]; errors: string[] } | undefined;
  if (cleanup?.kept.length) lines.push(`按要求留着的数据目录（有密钥库的密文，主密钥已删）：${cleanup.kept.join("、")}`);
  if (cleanup?.errors.length) lines.push(`注意：没删掉 ${cleanup.errors.join("；")}，里面可能有能解开密钥的东西，请手动删`);
  lines.push(`临时目录（主密钥和数据目录已删，只剩报告、日志和进度；摘要原文在报告里，抄进实现笔记后整个删掉）：${paths.root}`);
  return lines.join("\n");
}
