// SPDX-License-Identifier: GPL-3.0-or-later
// 里程碑 2 验收（m2-spec 第 10 节第 3 步）的主流程：真的 OpenDots，Dot 和信息搜集用 DeepSeek 的模型，搜索用 DeepSeek 的
// Search API，Agent 用本机已登录的 Codex。入口是 e2e/real-m2-acceptance.ts；干跑（e2e/m2-acceptance/dry.ts）把模型、
// Codex、搜索换成假的、走同一份流程，单元测试也用它。这里不调用 process.exit，不碰 process 的信号。
//
// 流程：读密钥文件 → 平台起来、确认 Codex 已登录 → 密钥加密存进密钥库（secret.put，之后只用名字）→ 改设置（供应商、
// 信息搜集、搜索来源、花费上限、巡检间隔）→ 建项目、总 Dot、专业 Dot → 让总 Dot 先联网查一个事实、再给专业 Dot 下单，
// 专业 Dot 派 Agent 改仓库并交回结果 → 还没巡检过的话，再下一张让 Agent 等几分钟的单，触发模型巡检 → 收集用量、
// 写报告（<根目录>/report.json）→ 关闭平台 → 检查报告、日志、数据目录、平台子进程和 Codex 的环境与命令行里都没有密钥原文。
// 请求自动处理：信息搜集批准；Agent 的审批选最保守的（拒绝，其次取消），没有这两类选项的不回、留给你；完全访问、联网的
// 派活审批和别的平台审批不批准；新建 Dot 的建议不建；Dot 问你的问题答"按你的判断办"。每条都记进报告。
// 第一步卡住（太久没动静）时不做第二步。
import { appendFileSync, existsSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { createCodexDriver } from "@opendots/adapter-codex";
import { PATROL_MIN_INTERVAL_MIN, type CommandBodyInput, type Request, type SearchSourceConfig, type StoredEvent } from "@opendots/contracts";
import { codexBaseEnv, createOpenDots, type OpenDots, type OpenDotsOptions } from "@opendots/server";
import { git, makeRepo } from "../../src/index.ts";
import {
  costByDot,
  countOccurrences,
  extractDotRequests,
  filesContainingSecret,
  infoTaskReport,
  patrolRounds,
  readInfoLog,
  round6,
  statusUpdateCacheProbes,
  summarizeDots,
  type DotRequestUsage,
} from "./analyze.ts";

// ---------------- 常量 ----------------

/** 密钥在密钥库里的名字（之后只用这个名字引用）。 */
export const SECRET_NAME = "deepseek_api_key";
/** 真跑要的 DeepSeek 密钥文件（一行密钥，权限 600）只从这个环境变量来，没有默认位置。脚本运行时才读，干跑不读。 */
export const KEY_FILE_ENV = "OPENDOTS_E2E_DEEPSEEK_KEY_FILE";
/** 真跑而没设 OPENDOTS_E2E_DEEPSEEK_KEY_FILE 时的报错（各个 real-*.ts 在建临时目录之前报，退出码 2）。 */
export const MISSING_KEY_FILE_MESSAGE =
  "真跑要 DeepSeek 的密钥文件：设环境变量 OPENDOTS_E2E_DEEPSEEK_KEY_FILE=<文件>（文件里只有一行密钥，权限 600），没有默认位置。只想干跑设 OPENDOTS_E2E_DRY=1。";
/** OPENDOTS_E2E_DEEPSEEK_KEY_FILE 给的密钥文件；没设、空的为 null。只看环境变量，不碰文件。 */
export function keyFileFromEnv(env: NodeJS.ProcessEnv): string | null {
  const v = env[KEY_FILE_ENV];
  return v === undefined || v === "" ? null : v;
}
/** Dot、信息搜集都用这个模型（pi-ai 内置目录里的 deepseek/deepseek-flash）。 */
export const DEFAULT_MODEL = { provider: "deepseek", modelId: "deepseek-flash" } as const;
/** DeepSeek Search API 的价格：每 1000 次返回了结果的请求 0.75 美元（平台不计这笔钱，报告里按次数估一个上限）。 */
export const SEARCH_USD_PER_REQUEST = 0.75 / 1000;
export const SEARCH_SOURCE_ID = "deepseek";
export const STEP1_MARKER = "[M2 验收·第一步]";
export const STEP2_MARKER = "[M2 验收·第二步]";
/** 第一张任务单要 Agent 新建的文件。 */
export const NOTE_FILE = "docs/semver-note.md";
/** Dot 问你的问题、Agent 的提问一律这样答。 */
export const ANSWER_TEXT = "按你的判断办";
/**
 * 花费保护和巡检间隔（写进设置，检查也按这一份）。dailyCostUsd 是每个 Dot 各自的日上限（含它发起的信息搜集，
 * m2-spec 3.7），两个 Dot 合计最多约 2 倍；maxCostUsd 是每个信息搜集任务的上限。巡检间隔取允许的最小值。
 */
export const LIMITS = {
  dailyCostUsdPerDot: 2,
  infoMaxCostUsd: 0.3,
  patrolIntervalMin: PATROL_MIN_INTERVAL_MIN,
} as const;
/** 报告和日志里密钥原文换成这个。 */
const KEY_PLACEHOLDER = `‹secret:${SECRET_NAME}›`;

const MIN = 60_000;

// ---------------- 配置 ----------------

export interface ReadyContext {
  app: OpenDots;
  root: string;
  dataDir: string;
  repo: string;
  projectId: string;
  chiefDotId: string;
  specialistDotId: string;
}

export interface AcceptanceConfig {
  /** real 调用真实的模型和 Codex；dry 由调用方经 `app` 换成假的（见 dry.ts）。只影响报告里的标注和默认的 Codex 驱动。 */
  mode: "real" | "dry";
  /** 临时根目录：数据目录、项目、日志、报告都在这里面，跑完不删。 */
  root: string;
  /** 密钥文件（只读一次，读进来直接加密存进密钥库）。 */
  keyFile: string;
  model?: { provider: string; modelId: string };
  /** 搜索来源的地址；为空用 DeepSeek 的默认地址（干跑时指到本机的假服务器）。 */
  searchBaseUrl?: string | null;
  /** 平台自己的环境变量（只该有 PATH、HOME、LANG、USER 和代理变量）。 */
  hostEnv: Record<string, string>;
  /** 整个流程的时间上限（不含关闭和写报告）。 */
  totalTimeoutMs: number;
  /** 这么久平台没有任何事件就不再等。 */
  idleTimeoutMs: number;
  /** 等 Codex 探测结果的上限。 */
  probeTimeoutMs?: number;
  /** 收尾时等执行器和 Dot 停下来的上限。 */
  settleTimeoutMs?: number;
  /** 第二步：没巡检过时下一张让 Agent 等 sleepSec 秒的单；巡检之后最多再等 graceMs 看那张单结束。 */
  patrol: { enabled: boolean; sleepSec: number; graceMs: number };
  /** Agent 的提问先留给 Dot 回答，过了这么久还没人答再由脚本答。 */
  agentQuestionGraceMs?: number;
  /** 合并进 createOpenDots 的选项（干跑换模型、Codex、时钟）。 */
  app?: Partial<OpenDotsOptions>;
  /** 找 Codex 会话记录（rollout）的 CODEX_HOME；为空不找。只读。 */
  codexHome: string | null;
  /** 建好项目和 Dot、发第一条消息之前调用（干跑在这里写假模型的脚本）。 */
  onReady?: (ctx: ReadyContext) => void | Promise<void>;
  /** 进度输出（每行已经去掉密钥）；默认 console.log。 */
  print?: (line: string) => void;
  /**
   * 去掉密钥原文用的（读到密钥后 setSecret）。入口脚本传进来同一个，未捕获的异常、顶层的报错打印前也过一遍它；
   * 不给就自己建一个。
   */
  scrubber?: Scrubber;
  /** 中止（Ctrl-C）：不再等，照常关闭平台、写报告。 */
  signal?: AbortSignal;
  /** 报告里附加的内容（干跑的假服务器记录）。 */
  extraReport?: () => Record<string, unknown>;
}

export interface Check {
  name: string;
  ok: boolean;
  /** 软检查：不通过只提示，不算验收失败（比如缓存命中这类取决于对方服务的）。 */
  soft?: boolean;
  detail?: string;
}

export interface AcceptanceResult {
  ok: boolean;
  root: string;
  reportFile: string;
  logFile: string;
  progressFile: string;
  checks: Check[];
  failure: string | null;
  report: Record<string, unknown>;
  /** 打印出来的中文摘要（已经去掉密钥）。 */
  summary: string;
}

// ---------------- 小工具 ----------------

/** 只挑平台需要的环境变量：PATH、HOME、LANG、USER 和代理变量（大小写两种）。 */
export function pickHostEnv(env: Readonly<Record<string, string | undefined>>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const k of ["PATH", "HOME", "LANG", "USER", "http_proxy", "https_proxy", "no_proxy", "HTTP_PROXY", "HTTPS_PROXY", "NO_PROXY"]) {
    const v = env[k];
    if (v) out[k] = v;
  }
  out.LANG ??= "C.UTF-8";
  return out;
}

/**
 * 读密钥文件：去掉首尾空白。权限比 600 宽时给出提醒（不拒绝）。出错的说明里不带文件内容。
 */
export function readKeyFile(file: string): { key: string; warnings: string[] } {
  let st;
  try {
    st = statSync(file);
  } catch (e) {
    throw new Error(`读不了密钥文件 ${file}：${(e as NodeJS.ErrnoException).code ?? "未知错误"}`);
  }
  if (!st.isFile()) throw new Error(`密钥文件不是普通文件：${file}`);
  if (st.size > 4096) throw new Error(`密钥文件 ${file} 超过 4 KB，不像是一个密钥`);
  const warnings: string[] = [];
  if (process.platform !== "win32" && (st.mode & 0o077) !== 0) warnings.push(`密钥文件 ${file} 的权限是 ${(st.mode & 0o777).toString(8)}，比 600 宽`);
  const key = readFileSync(file, "utf8").trim();
  if (!key) throw new Error(`密钥文件 ${file} 是空的`);
  if (/\s/.test(key)) throw new Error(`密钥文件 ${file} 里有空白字符：应该只有一行密钥`);
  if (key.length < 8) throw new Error(`密钥文件 ${file} 里的内容太短，不像是一个密钥`);
  return { key, warnings };
}

/** 把密钥原文换成占位符，按通道计数（日志、进度、报告各算各的）。 */
export class Scrubber {
  readonly hits: Record<string, number> = {};
  private secret: string | null = null;
  setSecret(secret: string): void {
    this.secret = secret;
  }
  scrub(channel: string, text: string): string {
    if (!this.secret) return text;
    const n = countOccurrences(text, this.secret);
    if (n === 0) return text;
    this.hits[channel] = (this.hits[channel] ?? 0) + n;
    return text.replaceAll(this.secret, KEY_PLACEHOLDER);
  }
  total(): number {
    return Object.values(this.hits).reduce((a, b) => a + b, 0);
  }
}

/** 日志里的数据：Error 展开成消息和堆栈，BigInt 转成字符串；序列化失败也不往外抛（日志器出错会弄坏命令总线）。 */
export function serialize(data: unknown): string {
  if (data === undefined) return "";
  try {
    return JSON.stringify(data, (_k, v: unknown) => {
      if (v instanceof Error) return { name: v.name, message: v.message, stack: v.stack, cause: v.cause };
      if (typeof v === "bigint") return v.toString();
      return v;
    });
  } catch (e) {
    return `<无法序列化：${String(e)}>`;
  }
}

const clip = (s: string | null | undefined, n: number): string => {
  const t = s ?? "";
  return t.length > n ? `${t.slice(0, n)}…` : t;
};
const oneLine = (s: string | null | undefined, n: number): string => clip((s ?? "").replace(/\s+/g, " ").trim(), n);

/** 一条请求该怎么回（不回的返回 null）。纯函数，单元测试直接测。 */
export function decideResponse(r: Pick<Request, "kind" | "options">): { optionId: string | null; text: string | null } | null {
  switch (r.kind) {
    case "info_approval":
      return { optionId: "approve", text: null };
    case "agent_approval": {
      // 最保守的：优先"拒绝"（decline、denied……），其次"取消/中止"（会结束这一轮）。两样都没有就不回，留在收件箱里，
      // 报告里记一笔：不能按位置随便挑一个，那可能正好是"批准"或"本会话内都批准"（联网、完全访问也走这里）
      const ids = r.options.map((o) => o.id);
      const pick = ids.find((id) => /^(decline|declined|denied|deny|reject|rejected)$/i.test(id)) ?? ids.find((id) => /^(cancel|abort)$/i.test(id)) ?? null;
      return pick ? { optionId: pick, text: null } : null;
    }
    case "spawn_approval":
    case "workspace_request":
    case "command_config_approval":
      return { optionId: "reject", text: "验收脚本：按最保守的处理，不批准" };
    case "dot_proposal":
      return { optionId: "decline", text: "验收脚本：这次不建新的 Dot" };
    case "dot_question":
    case "agent_question":
      return { optionId: null, text: ANSWER_TEXT };
  }
  return null;
}

/** 给总 Dot 的第一条消息：先联网查一个事实，再给专业 Dot 下一张小单。 */
export function step1Instruction(specialist: { id: string; name: string }): string {
  return [
    `${STEP1_MARKER} 这是一次平台验收，请严格按下面的步骤做，别的不要做：`,
    "1. 用 info_search（mode=web）查一个事实：Semantic Versioning 2.0.0 规范里，预发布版本号（pre-release）用什么符号接在补丁版本号后面？要给出规范原文的网址。查到之前先等结果送回来。",
    `2. 拿到结果后，用 work_order_create 给专业 Dot「${specialist.name}」（编号 ${specialist.id}）下一张任务单：标题「记录 SemVer 预发布分隔符」；` +
      `描述里写明：在仓库里新建 ${NOTE_FILE}，用一两句中文写下第 1 步查到的事实，并附上来源网址；只改这一个文件，不要运行测试，不要提交 git，不要联网；完成后用 submit_report 汇报。` +
      `验收标准：${NOTE_FILE} 存在，内容写明了分隔符和来源网址。`,
    "3. 下单后等结果送回来，看一眼结果，用一句话总结即可。不要再下别的任务单，不要建议新建 Dot，不要问我问题。",
  ].join("\n");
}

/** 第二步：让 Agent 等一段时间，触发模型巡检。 */
export function step2Instruction(specialist: { id: string; name: string }, sleepSec: number): string {
  return [
    `${STEP2_MARKER} 继续验收（模型巡检）。请再给专业 Dot「${specialist.name}」（编号 ${specialist.id}）下一张任务单，别的不要做：`,
    `标题「巡检验收：等待 ${sleepSec} 秒」；描述写明：Agent 在终端里执行 \`sleep ${sleepSec} && echo patrol-done\`，等满 ${sleepSec} 秒；` +
      "如果单条命令有时长限制，就分几次执行 sleep，直到累计等满这么久；期间不要结束这一轮，不要改任何文件，不要联网；" +
      `等完后用 submit_report 汇报"已等待 ${sleepSec} 秒"。验收标准：Agent 汇报已经等满 ${sleepSec} 秒。`,
    "下单后等结果送回来，用一句话总结即可。不要做别的。",
  ].join("\n");
}

const CHIEF_CHARTER = "统筹专业 Dot。需要查资料时用 info_search；需要改仓库时用 work_order_create 给专业 Dot 下任务单。严格照用户的指示做，不额外下单、不建议新建 Dot。";
const SPECIALIST_CHARTER = [
  "负责 demo 仓库里的小改动。收到总 Dot 的任务单时：",
  "1. 先用 work_order_update 把状态改成 working，接受它；",
  "2. 用 workspace_request 申请一个 worktree（kind=worktree，带上 workOrderId）；",
  "3. 用 agent_spawn 派一个 preset=workspace_write、不联网的 Agent 去做，简报里照抄任务单的要求，并要求完成后用 submit_report 汇报，带上 workOrderId；",
  "4. Agent 汇报后，用 work_order_update 把任务单标为 completed（做不到就 failed），result 写一句结果，forwardReports 附上这个 Agent 的报告。",
  "不要问用户问题，不要派完全访问或联网的 Agent，不要合并分支。",
].join("\n");

/** Codex 的会话记录（<CODEX_HOME>/sessions/年/月/日/rollout-…-<线程编号>.jsonl）：只列文件名，不读内容。 */
export function findRollouts(codexHome: string | null, threadIds: readonly string[]): Record<string, string[]> {
  const out: Record<string, string[]> = {};
  if (!codexHome || threadIds.length === 0) return out;
  const root = join(codexHome, "sessions");
  let visited = 0;
  const walk = (dir: string, depth: number): void => {
    if (depth > 5 || visited > 50_000) return;
    let names: string[];
    try {
      names = readdirSync(dir);
    } catch {
      return;
    }
    for (const n of names) {
      visited += 1;
      const p = join(dir, n);
      if (n.endsWith(".jsonl")) {
        for (const id of threadIds) if (n.includes(id)) (out[id] ??= []).push(p);
        continue;
      }
      if (!n.includes(".")) walk(p, depth + 1);
    }
  };
  walk(root, 0);
  return out;
}

/** 平台日志里的警告和错误（最多 n 条，每条截短）。 */
function logProblems(logFile: string, n = 200): { warn: number; error: number; lines: string[] } {
  if (!existsSync(logFile)) return { warn: 0, error: 0, lines: [] };
  const buf = readFileSync(logFile);
  const text = buf.subarray(Math.max(0, buf.length - 8 * 1024 * 1024)).toString("utf8");
  let warn = 0;
  let error = 0;
  const lines: string[] = [];
  for (const line of text.split("\n")) {
    const level = line.split(" ", 3)[1];
    if (level !== "warn" && level !== "error") continue;
    if (level === "warn") warn += 1;
    else error += 1;
    if (lines.length < n) lines.push(clip(line, 600));
  }
  return { warn, error, lines };
}

/**
 * 密钥原文出现在哪些环境变量、命令行里：只返回位置（变量名、第几条命令行），不返回值。
 */
export function secretExposure(
  secret: string,
  where: {
    hostEnv?: Readonly<Record<string, string | undefined>>;
    codexEnv?: Readonly<Record<string, string | undefined>>;
    ownEnv?: Readonly<Record<string, string | undefined>>;
    commandLines?: readonly string[];
  },
): string[] {
  if (!secret) return [];
  const out: string[] = [];
  for (const [label, env] of [
    ["平台环境", where.hostEnv],
    ["Codex 的基础环境", where.codexEnv],
    ["脚本自己的环境", where.ownEnv],
  ] as const) {
    for (const [k, v] of Object.entries(env ?? {})) if (typeof v === "string" && v.includes(secret)) out.push(`${label} ${k}`);
  }
  (where.commandLines ?? []).forEach((c, i) => {
    if (c.includes(secret)) out.push(`进程命令行 #${i}`);
  });
  return out;
}

/** 进程容器里还有没有进程：cgroup 看 cgroup.procs，进程组看能不能给整组发信号 0。 */
function containerAlive(container: string): boolean {
  if (container.startsWith("cgroup:")) {
    const procs = join(container.slice("cgroup:".length), "cgroup.procs");
    try {
      return existsSync(procs) && readFileSync(procs, "utf8").trim() !== "";
    } catch {
      return false;
    }
  }
  if (container.startsWith("pgid:")) {
    const pgid = Number(container.slice("pgid:".length));
    if (!Number.isInteger(pgid) || pgid <= 1) return false;
    try {
      process.kill(-pgid, 0);
      return true;
    } catch {
      return false;
    }
  }
  return false;
}

const TERMINAL_WO = ["completed", "partially_completed", "failed", "canceled", "rejected"];

type WaitOutcome = "ok" | "timeout" | "idle" | "deadline" | "aborted";

// ---------------- 主流程 ----------------

export async function runM2Acceptance(cfg: AcceptanceConfig): Promise<AcceptanceResult> {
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
  const probeTimeoutMs = cfg.probeTimeoutMs ?? 60_000;
  const settleTimeoutMs = cfg.settleTimeoutMs ?? 60_000;
  const questionGraceMs = cfg.agentQuestionGraceMs ?? 2 * MIN;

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

  const checks: Check[] = [];
  const expectThat = (name: string, ok: boolean, detail?: unknown, soft = false) => {
    checks.push({ name, ok, ...(soft ? { soft } : {}), ...(detail === undefined ? {} : { detail: typeof detail === "string" ? detail : serialize(detail) }) });
  };
  const steps: { step: string; outcome: string; at: string }[] = [];
  const stepDone = (step: string, outcome: string) => {
    steps.push({ step, outcome, at: new Date().toISOString() });
    progress(`【${step}】${outcome}`);
  };
  const approvals: { at: string; requestId: string; kind: string; title: string; options: string[]; optionId: string | null; text: string | null; outcome: string }[] = [];

  let failure: string | null = null;
  let report: Record<string, unknown> = { mode: cfg.mode, root };
  let app: OpenDots | null = null;
  const offs: (() => void)[] = [];
  let secret: string | null = null;
  const keyWarnings: string[] = [];
  let repo = "";
  let ids = { projectId: "", chiefDotId: "", specialistDotId: "" };
  let firstOrderId: string | null = null;
  let secondOrderId: string | null = null;
  let lastActivityMs = Date.now();

  try {
    // ---------- 密钥：读进来，之后只在内存里，存进密钥库后只用名字 ----------
    try {
      const k = readKeyFile(cfg.keyFile);
      secret = k.key;
      scrubber.setSecret(k.key);
      keyWarnings.push(...k.warnings);
      for (const w of k.warnings) progress(`提醒：${w}`);
    } catch (e) {
      throw new Error(`密钥文件：${(e as Error).message}`);
    }

    repo = makeRepo(join(root, "repo"), { "README.md": "# demo\n\n一个用来验收 OpenDots 里程碑 2 的小仓库。\n" });
    const hostEnv = cfg.hostEnv;
    const { dot: dotOpts, info: infoOpts, ...restApp } = cfg.app ?? {};
    app = createOpenDots({
      dataDir,
      // 主密钥也放在临时目录里（数据目录外面），不碰真的 ~/.config。
      masterKeyFile: join(root, "keys", "master.key"),
      port: null,
      hostEnv,
      logger: { info: (m, d) => log("info", m, d), warn: (m, d) => log("warn", m, d), error: (m, d) => log("error", m, d) },
      // 和平台默认的 Codex 驱动一样（不改 Codex 的配置、不复制登录凭据），只是把 app-server 的标准错误也记进平台日志。
      createDriver: (processManager) =>
        createCodexDriver({
          machine: { kind: "local" },
          processManager,
          codexBinary: "codex",
          codexHome: null,
          platform: process.platform,
          windowsSandbox: null,
          baseEnv: codexBaseEnv(hostEnv, process.platform),
          logger: { debug: (m, d) => log("debug", `[codex] ${m}`, d), warn: (m, d) => log("warn", `[codex] ${m}`, d), error: (m, d) => log("error", `[codex] ${m}`, d) },
        }),
      ...(dotOpts ? { dot: dotOpts } : {}),
      ...(infoOpts ? { info: infoOpts } : {}),
      ...restApp,
    });
    const a = app;
    progress(`模式：${cfg.mode === "real" ? "真实（会调用 DeepSeek 和 Codex 的模型）" : "干跑（假模型、假 Codex、本机假搜索服务）"}`);
    progress(`临时目录：${root}`);
    await a.start();
    offs.push(a.bus.subscribe(() => (lastActivityMs = Date.now())));
    offs.push(watchProgress(a, progress));

    const run = async (body: CommandBodyInput): Promise<unknown> => {
      const out = await a.run("user", body);
      if (out.status === "rejected") throw new Error(`${body.type} 被拒绝：${out.code} ${out.message}`);
      return out.result;
    };

    /**
     * 等某个状态出现：每个事件、每秒检查一次；超时、太久没动静、总时间到、被中止就返回原因。
     * idleMs：这么久平台没有任何事件就算"没动静"，默认 cfg.idleTimeoutMs（第二步 Agent 一条 sleep 跑几分钟、中间可能
     * 没有事件，调用方会放宽）。
     */
    const waitUntil = (what: string, cond: () => boolean, timeoutMs: number, idleMs = cfg.idleTimeoutMs): Promise<WaitOutcome> => {
      if (cfg.signal?.aborted) return Promise.resolve("aborted");
      if (cond()) return Promise.resolve("ok");
      const limitMs = Math.min(Date.now() + timeoutMs, deadlineMs);
      return new Promise((resolveWait) => {
        let done = false;
        const finish = (o: WaitOutcome) => {
          if (done) return;
          done = true;
          clearInterval(timer);
          off();
          cfg.signal?.removeEventListener("abort", onAbort);
          if (o !== "ok") progress(`等不到：${what}（${o === "timeout" ? "超时" : o === "idle" ? `${Math.round(idleMs / 1000)} 秒没有动静` : o === "deadline" ? "总时间到了" : "被中止"}）`);
          resolveWait(o);
        };
        const check = () => {
          try {
            if (cond()) return finish("ok");
          } catch (e) {
            progress(`检查「${what}」出错：${(e as Error).message}`);
          }
          const now = Date.now();
          if (now >= deadlineMs) return finish("deadline");
          if (now >= limitMs) return finish("timeout");
          if (now - lastActivityMs >= idleMs) return finish("idle");
        };
        const onAbort = () => finish("aborted");
        cfg.signal?.addEventListener("abort", onAbort, { once: true });
        const off = a.bus.subscribe(() => queueMicrotask(check));
        const timer = setInterval(check, 1000);
      });
    };
    /** 给一个可能一直不结束的等待加上限：到时间、被中止（Ctrl-C）就不再等；出错只记一笔，接着收尾。 */
    const bounded = async (what: string, p: Promise<unknown>, ms: number): Promise<void> => {
      let timer: NodeJS.Timeout | undefined;
      let onAbort: (() => void) | undefined;
      const timeout = new Promise<"timeout" | "aborted">((r) => {
        timer = setTimeout(() => r("timeout"), ms);
        onAbort = () => r("aborted");
        if (cfg.signal?.aborted) onAbort();
        else cfg.signal?.addEventListener("abort", onAbort, { once: true });
      });
      const r = await Promise.race([
        p.then(
          () => "ok" as const,
          (e: unknown) => {
            progress(`${what} 出错：${e instanceof Error ? e.message : String(e)}`);
            return "error" as const;
          },
        ),
        timeout,
      ]);
      clearTimeout(timer);
      if (onAbort) cfg.signal?.removeEventListener("abort", onAbort);
      if (r === "timeout") progress(`${what} 超过 ${Math.round(ms / 1000)} 秒还没结束，不再等`);
      if (r === "aborted") progress(`${what}：被中止，不再等`);
    };

    // ---------- 自动处理请求 ----------
    offs.push(startResponder(a, progress, approvals, questionGraceMs));

    // ---------- Codex 装好、已登录才往下走（探测只做 --version、login status、model/list，不调模型） ----------
    /** 被中止（Ctrl-C）或者总时间到了就不再往下走：不再发消息、不再调模型。 */
    const stopIfOver = (what: string) => {
      if (cfg.signal?.aborted) throw new Error(`被中止（Ctrl-C），${what}之前停下`);
      if (Date.now() >= deadlineMs) throw new Error(`总时间到了，${what}之前停下`);
    };
    await waitUntil("Codex 探测结果", () => a.store.system()?.codex.version != null || a.store.system()?.codex.message != null, probeTimeoutMs);
    stopIfOver("存密钥");
    const codex = a.store.system()?.codex;
    progress(`Codex：${codex?.version ?? "?"}，登录：${String(codex?.loggedIn)}${codex?.message ? `，${codex.message}` : ""}`);
    expectThat("Codex 已装好、已登录", !!codex?.version && codex.loggedIn === true, codex);
    if (!codex?.version || codex.loggedIn !== true) throw new Error("Codex 没装好或没登录，不调用模型，到此为止");

    // ---------- 密钥存进密钥库（加密后经 secret.put，之后只用名字） ----------
    const { ciphertext, nonce } = a.vault.encrypt(secret);
    await run({ type: "secret.put", payload: { name: SECRET_NAME, ciphertext, nonce } });
    expectThat("密钥存进了密钥库", a.store.secretNames().includes(SECRET_NAME), a.store.secretNames());
    stepDone("密钥", `已加密存进密钥库，名字 ${SECRET_NAME}`);

    // ---------- 设置：供应商、信息搜集、搜索来源、花费上限、巡检间隔 ----------
    const modelRef = { provider: model.provider, modelId: model.modelId, reasoning: null, baseUrl: null, apiKeySecret: null, contextWindow: null };
    const source: SearchSourceConfig = {
      id: SEARCH_SOURCE_ID,
      kind: "deepseek",
      label: "DeepSeek",
      baseUrl: cfg.searchBaseUrl ?? null,
      apiKeySecret: SECRET_NAME,
      enabled: true,
    };
    await run({
      type: "settings.update",
      payload: {
        patch: {
          providers: [{ provider: model.provider, label: "DeepSeek", baseUrl: null, apiKeySecret: SECRET_NAME }],
          patrol: { intervalMin: LIMITS.patrolIntervalMin },
          runaway: { dailyCostUsd: LIMITS.dailyCostUsdPerDot, toolCallsPerBatch: 20, modelRequestsPerBatch: 20 },
          info: {
            model: modelRef,
            maxConcurrent: 1,
            maxQueuedPerDot: 2,
            maxModelRequests: 8,
            maxToolCalls: 10,
            maxPages: 3,
            maxCostUsd: LIMITS.infoMaxCostUsd,
            timeoutMin: 5,
            webRequiresApproval: true,
            searchSources: [source],
            mcpServers: [],
          },
        },
      },
    });
    const st = a.store.settings();
    progress(`设置：巡检间隔 ${st.patrol.intervalMin} 分钟，Dot 日花费上限 $${st.runaway.dailyCostUsd}，信息搜集上限 $${st.info.maxCostUsd}、${st.info.maxModelRequests} 次请求、${st.info.maxPages} 页`);

    // ---------- 项目和 Dot ----------
    const prj = (await run({ type: "project.create", payload: { name: "demo", rootPath: repo, isGitRepo: true, defaultBranch: "main" } })) as { projectId: string };
    const chief = (await run({ type: "dot.create", payload: { name: "总管", charter: CHIEF_CHARTER, role: "chief", model: modelRef, projectIds: [] } })) as { dotId: string };
    const spec = (await run({ type: "dot.create", payload: { name: "仓库管家", charter: SPECIALIST_CHARTER, role: "specialist", model: modelRef, projectIds: [prj.projectId] } })) as {
      dotId: string;
    };
    ids = { projectId: prj.projectId, chiefDotId: chief.dotId, specialistDotId: spec.dotId };
    const specialist = { id: spec.dotId, name: "仓库管家" };
    stepDone("建项目和 Dot", `项目 ${prj.projectId}，总 Dot ${chief.dotId}，专业 Dot ${spec.dotId}`);
    await cfg.onReady?.({ app: a, root, dataDir, repo, ...ids });

    const orders = () => a.store.find("workOrders", { issuerDotId: chief.dotId }).sort((x, y) => (x.createdAt < y.createdAt ? -1 : x.createdAt > y.createdAt ? 1 : 0));
    const chiefGotResult = (woId: string) =>
      a.store.find("deliveries", { dotId: chief.dotId }).some((d) => (d.kind === "work_order_result" || d.kind === "work_order_canceled") && d.status === "delivered" && d.attrs.work_order === woId);
    const orderDone = (woId: string | null) => {
      if (!woId) return false;
      const wo = a.store.get("workOrders", woId);
      if (!wo || !TERMINAL_WO.includes(wo.status)) return false;
      // 取消和拒绝时总 Dot 不一定收到 work_order_result：终态就算结束
      return wo.status === "canceled" || wo.status === "rejected" || chiefGotResult(woId);
    };

    // ---------- 第一步：查资料 → 下单 → Agent 改仓库 → 交回结果 ----------
    stopIfOver("给总 Dot 发第一步");
    await run({ type: "dot.message.send", payload: { dotId: chief.dotId, text: step1Instruction(specialist) } });
    const phase1 = await waitUntil(
      "第一张任务单结束、总 Dot 收到结果",
      () => {
        firstOrderId ??= orders()[0]?.id ?? null;
        return orderDone(firstOrderId);
      },
      cfg.totalTimeoutMs,
    );
    stepDone("第一步", phase1 === "ok" ? `任务单 ${firstOrderId} 结束：${a.store.get("workOrders", firstOrderId!)?.status}` : `没走完（${phase1}）`);

    // ---------- 第二步：还没巡检过就再下一张让 Agent 等几分钟的单 ----------
    const patrolDeliveries = () => a.store.find("deliveries", { dotId: spec.dotId, kind: "patrol" });
    const patrolAnswered = () => {
      if (!patrolDeliveries().some((d) => d.status === "delivered")) return false;
      const msgs = a.store.find("dotMessages", { dotId: spec.dotId });
      const sessions = a.store.find("dotSessions", { dotId: spec.dotId });
      return extractDotRequests(a.store.find("dots", {}), sessions, msgs).some((r) => r.patrol);
    };
    if (!cfg.patrol.enabled) stepDone("第二步（巡检）", "关掉了（OPENDOTS_E2E_PATROL=0），跳过");
    else if (patrolDeliveries().length > 0) stepDone("第二步（巡检）", "第一步里已经巡检过，不再下单");
    else if (phase1 === "aborted" || phase1 === "deadline" || cfg.signal?.aborted || Date.now() >= deadlineMs) stepDone("第二步（巡检）", "时间到了或被中止，跳过");
    // 第一步卡住了（太久没动静）：多半是有请求没人回、Dot 暂停了这类问题，再下一张单也会卡在同一处，只是多花钱
    else if (phase1 !== "ok") stepDone("第二步（巡检）", `第一步没走完（${phase1}），跳过`);
    else {
      const before = new Set(orders().map((o) => o.id));
      await run({ type: "dot.message.send", payload: { dotId: chief.dotId, text: step2Instruction(specialist, cfg.patrol.sleepSec) } });
      // Agent 一条 sleep 跑几分钟，中间平台可能一个事件都没有：没动静的上限放宽到 sleep 的时长再加 3 分钟
      const p2 = await waitUntil(
        "模型巡检送达专业 Dot、它回了这一批",
        () => {
          secondOrderId ??= orders().find((o) => !before.has(o.id))?.id ?? null;
          return patrolAnswered();
        },
        cfg.totalTimeoutMs,
        Math.max(cfg.idleTimeoutMs, cfg.patrol.sleepSec * 1000 + 3 * MIN),
      );
      stepDone("第二步（巡检）", p2 === "ok" ? `巡检了 ${patrolDeliveries().length} 次` : `没等到巡检（${p2}）`);
      if (p2 === "ok" && secondOrderId) {
        const g = await waitUntil("第二张任务单结束", () => orderDone(secondOrderId), cfg.patrol.graceMs, Math.max(cfg.idleTimeoutMs, cfg.patrol.graceMs));
        stepDone("第二张任务单", g === "ok" ? `结束：${a.store.get("workOrders", secondOrderId)?.status}` : `没有在 ${Math.round(cfg.patrol.graceMs / 1000)} 秒里结束（${g}），关闭时停下`);
      }
    }

    // ---------- 收尾：等执行器手上的动作做完、Dot 停下来 ----------
    if (!cfg.signal?.aborted) {
      await bounded("执行器收尾", a.executor.drain(), settleTimeoutMs);
      await bounded("总 Dot 停下来", a.dots.whenIdle(chief.dotId), settleTimeoutMs);
      await bounded("专业 Dot 停下来", a.dots.whenIdle(spec.dotId), settleTimeoutMs);
      await bounded("执行器收尾（第二次）", a.executor.drain(), settleTimeoutMs);
    }
  } catch (e) {
    failure = scrubber.scrub("report", (e as Error).stack ?? String(e));
    progress(`出错：${(e as Error).message}`);
  }

  // ---------- 收集（关闭之前读数据库），出错也照样往下走 ----------
  if (app) {
    try {
      report = { ...report, ...collect(app, { cfg, root, dataDir, repo, ids, firstOrderId, secondOrderId, logFile, expectThat }) };
    } catch (e) {
      progress(`收集报告出错：${(e as Error).message}`);
      report.collectError = (e as Error).stack ?? String(e);
    }
  }

  // ---------- 关闭，检查残留进程 ----------
  for (const off of offs.splice(0)) off();
  let stopError: string | null = null;
  let survivors: string[] = [];
  if (app) {
    const a = app;
    const processes = (() => {
      try {
        return a.store.find("processes", {});
      } catch {
        return [];
      }
    })();
    try {
      await a.stop();
    } catch (e) {
      stopError = (e as Error).stack ?? String(e);
    }
    survivors = processes.filter((p) => containerAlive(p.container)).map((p) => `${p.container} ${p.commandLine.slice(0, 80)}`);
    expectThat("关闭后没有残留进程", survivors.length === 0, survivors);
    expectThat("正常关闭", stopError === null, stopError);
    if (secret) {
      // 平台的子进程（Codex app-server、沙箱里的命令）的环境都从 hostEnv 来：hostEnv、Codex 的基础环境、登记过的命令行里都不该有密钥
      const exposed = secretExposure(secret, {
        hostEnv: cfg.hostEnv,
        codexEnv: codexBaseEnv(cfg.hostEnv, process.platform),
        commandLines: processes.map((p) => p.commandLine),
      });
      expectThat("平台子进程和 Codex 的环境变量、命令行里没有密钥", exposed.length === 0, exposed);
    }
  }
  if (secret) {
    // 脚本自己的环境（你的 shell 带进来的）：有的话平台进程本身能看到它（子进程不带），提醒一下，不算失败
    const own = secretExposure(secret, { ownEnv: process.env });
    expectThat("运行脚本的 shell 环境变量里没有这个密钥", own.length === 0, own, true);
  }

  // ---------- 密钥原文：数据目录、项目、日志里都不该有（密钥文件本身不算） ----------
  // Codex 自己的会话记录在 CODEX_HOME 里：只列路径，不读内容（不碰 ~/.codex），不在这里查。
  let leak: { hits: string[]; skipped: string[]; scanned: number } = { hits: [], skipped: [], scanned: 0 };
  if (secret) {
    leak = filesContainingSecret([root], secret, { exclude: [cfg.keyFile, reportFile] });
    expectThat("数据目录、项目、日志里没有密钥原文", leak.hits.length === 0, { hits: leak.hits, scanned: leak.scanned, skipped: leak.skipped.slice(0, 20) });
    expectThat("写日志和进度时没有遇到密钥原文", (scrubber.hits.log ?? 0) + (scrubber.hits.progress ?? 0) === 0, scrubber.hits);
  }

  const elapsedSec = Math.round((Date.now() - startedMs) / 1000);
  const build = () => ({
    ...report,
    elapsedSec,
    failure,
    interrupted: cfg.signal?.aborted ?? false,
    keyFile: cfg.keyFile,
    keyWarnings,
    steps,
    approvals,
    stopError,
    survivors,
    leakScan: { scanned: leak.scanned, hits: leak.hits, skipped: leak.skipped.slice(0, 50), scrubbed: scrubber.hits },
    ...(cfg.extraReport ? { extra: safeExtra(cfg.extraReport) } : {}),
    checks,
  });
  // 报告序列化后先查一遍密钥原文（有就换成占位符，并记一条不通过的检查），写进文件后再从磁盘读一遍报告和日志
  const reportScrub = new Scrubber();
  if (secret) reportScrub.setSecret(secret);
  // 序列化失败（serialize 退回成一句说明、不是 JSON）时也写出一份最小的报告：检查、步骤、出错原因
  const render = () => {
    const full = serialize(build());
    let text: string;
    try {
      text = JSON.stringify(JSON.parse(full), null, 2);
    } catch {
      text = JSON.stringify({ mode: cfg.mode, root, renderError: full.slice(0, 2000), failure, steps, approvals, checks }, null, 2);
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
  if (secret) expectThat("报告里没有密钥原文", (reportScrub.hits.report ?? 0) === 0, reportScrub.hits.report ?? 0);
  writeReport(render());
  if (secret) {
    const after = filesContainingSecret([reportFile, logFile, progressFile], secret);
    expectThat("写完后从磁盘再读一遍：报告和日志里没有密钥原文", after.hits.length === 0, after.hits);
    writeReport(render());
  }
  const finalReport = build();

  const summary = scrubber.scrub("progress", formatSummary(finalReport as Record<string, unknown>, checks, { root, reportFile, logFile, progressFile, failure }));
  print(summary);
  try {
    appendFileSync(progressFile, `${summary}\n`);
  } catch {
    // 只是进度
  }
  const ok = !failure && checks.every((c) => c.ok || c.soft);
  return { ok, root, reportFile, logFile, progressFile, checks, failure, report: finalReport as Record<string, unknown>, summary };
}

function safeExtra(f: () => Record<string, unknown>): Record<string, unknown> {
  try {
    return f();
  } catch (e) {
    return { error: String(e) };
  }
}

// ---------------- 自动处理请求 ----------------

function startResponder(app: OpenDots, progress: (m: string) => void, approvals: { at: string; requestId: string; kind: string; title: string; options: string[]; optionId: string | null; text: string | null; outcome: string }[], questionGraceMs: number): () => void {
  const handled = new Set<string>();
  const timers = new Set<NodeJS.Timeout>();
  const respond = (r: Request) => {
    const current = app.store.get("requests", r.id);
    if (!current || current.status !== "pending" || handled.has(r.id)) return;
    const d = decideResponse(current);
    if (!d) {
      // 不认识的请求、没有拒绝项的审批：不替你回，留在收件箱里（报告里记一笔，只记一次）
      handled.add(r.id);
      approvals.push({
        at: new Date().toISOString(),
        requestId: r.id,
        kind: r.kind,
        title: oneLine(current.title, 200),
        options: current.options.map((o) => o.id),
        optionId: null,
        text: null,
        outcome: "没有回：不认识这种请求，或者没有拒绝的选项（留给你处理）",
      });
      progress(`请求 ${r.kind}「${oneLine(current.title, 60)}」没有自动回（选项 ${current.options.map((o) => o.id).join("/") || "无"}），留在收件箱里`);
      return;
    }
    handled.add(r.id);
    const entry = {
      at: new Date().toISOString(),
      requestId: r.id,
      kind: r.kind,
      title: oneLine(current.title, 200),
      options: current.options.map((o) => o.id),
      optionId: d.optionId,
      text: d.text,
      outcome: "提交中",
    };
    approvals.push(entry);
    progress(`自动处理请求 ${r.kind}「${oneLine(current.title, 60)}」：${d.optionId ?? ""}${d.text ? ` ${d.text}` : ""}`);
    void app.run("user", { type: "request.respond", payload: { requestId: r.id, by: "user", optionId: d.optionId, text: d.text } }).then(
      (o) => {
        entry.outcome = o.status === "rejected" ? `被拒绝：${o.code} ${o.message}` : "已受理";
        if (o.status === "rejected") progress(`回复请求被拒绝：${o.code} ${o.message}`);
      },
      (e: Error) => {
        entry.outcome = `出错：${e.message}`;
        progress(`回复请求出错：${e.message}`);
      },
    );
  };
  const consider = (r: Request) => {
    if (r.status !== "pending" || handled.has(r.id)) return;
    if (r.kind === "agent_question") {
      // 先留给 Dot 回答；过了宽限期还没人答，脚本替你答
      const t = setTimeout(() => {
        timers.delete(t);
        respond(r);
      }, questionGraceMs);
      timers.add(t);
      return;
    }
    respond(r);
  };
  const off = app.bus.subscribe((e) => {
    if (e.body.type === "request.updated") consider(e.body.payload as Request);
  });
  for (const r of app.store.find("requests", { status: "pending" })) consider(r);
  return () => {
    off();
    for (const t of timers) clearTimeout(t);
    timers.clear();
  };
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
      case "agent.updated":
        once(String(p.status), `Agent ${oneLine(String(p.title), 40)}：${String(p.status)}${p.queuedReason ? `（${String(p.queuedReason)}）` : ""}`);
        break;
      case "agent_turn.updated":
        once(String(p.status), `  Agent 轮次 #${String(p.ordinal)}（${String(p.kind)}）：${String(p.status)}`);
        break;
      case "delivery.updated":
        once(String(p.status), `  投递给 ${String(p.dotId)}：${String(p.kind)}（${String(p.source)}）${String(p.status)}`);
        break;
      case "request.updated":
        once(String(p.status), `请求 ${String(p.kind)}：${String(p.status)} ${oneLine(String(p.title ?? ""), 60)}`);
        break;
      case "work_order.updated":
        once(String(p.status), `任务单 ${String(p.id)}「${oneLine(String(p.title), 40)}」：${String(p.status)}`);
        break;
      case "info_task.updated":
        once(String(p.status), `信息搜集 ${String(p.id)}：${String(p.status)}`);
        break;
      case "workspace.updated":
        once(String(p.status), `工作区：${String(p.status)}`);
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

// ---------------- 收集 ----------------

interface CollectCtx {
  cfg: AcceptanceConfig;
  root: string;
  dataDir: string;
  repo: string;
  ids: { projectId: string; chiefDotId: string; specialistDotId: string };
  firstOrderId: string | null;
  secondOrderId: string | null;
  logFile: string;
  expectThat: (name: string, ok: boolean, detail?: unknown, soft?: boolean) => void;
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

const safeGit = (cwd: string, ...args: string[]): string => {
  try {
    return git(cwd, ...args);
  } catch (e) {
    return `ERR ${(e as Error).message}`;
  }
};

function collect(app: OpenDots, c: CollectCtx): Record<string, unknown> {
  const { expectThat, ids } = c;
  const dots = app.store.find("dots", {});
  const sessions = app.store.find("dotSessions", {});
  const messages = app.store.find("dotMessages", {});
  const requests: DotRequestUsage[] = extractDotRequests(dots, sessions, messages);
  const deliveries = app.store.find("deliveries", {});
  const perDot = summarizeDots(requests);
  const cacheProbes = statusUpdateCacheProbes(requests);
  const patrols = patrolRounds(requests, deliveries);
  const events = allEvents(app);

  // 信息搜集
  const infoTasks = app.store.find("infoTasks", {}).map((t) => infoTaskReport(t, readInfoLog(c.dataDir, t.id)));
  const chiefWeb = infoTasks.filter((t) => t.dotId === ids.chiefDotId && t.mode === "web");

  // 任务单和时间线
  const workOrders = app.store.find("workOrders", {}).map((wo) => {
    const timeline: { at: string; status: string }[] = [];
    for (const e of events) {
      if (e.body.type !== "work_order.updated") continue;
      const p = e.body.payload as { id?: string; status?: string };
      if (p.id !== wo.id || !p.status) continue;
      if (timeline.at(-1)?.status !== p.status) timeline.push({ at: e.occurredAt, status: p.status });
    }
    return {
      id: wo.id,
      title: wo.title,
      dotId: wo.dotId,
      issuerDotId: wo.issuerDotId,
      origin: wo.origin,
      trigger: wo.trigger,
      status: wo.status,
      description: clip(wo.description, 2000),
      acceptanceCriteria: wo.acceptanceCriteria,
      result: wo.result,
      rejectReason: wo.rejectReason,
      forwardedReports: wo.forwardedReports,
      acceptedAt: wo.acceptedAt,
      closedAt: wo.closedAt,
      createdAt: wo.createdAt,
      timeline,
    };
  });

  // Agent、轮次、Codex 会话记录
  const agents = app.store.find("agents", {});
  const rollouts = findRollouts(c.cfg.codexHome, agents.map((a) => a.nativeThreadId).filter((x): x is string => !!x));
  const agentReports = agents.map((a) => {
    const ws = app.store.get("workspaces", a.workspaceId!);
    const turns = app.store.find("agentTurns", { agentId: a.id }).sort((x, y) => x.ordinal - y.ordinal);
    const items = app.store.find("items", { agentId: a.id });
    return {
      id: a.id,
      title: a.title,
      dotId: a.dotId,
      workOrderId: a.workOrderId,
      status: a.status,
      preset: a.preset,
      network: a.network,
      model: a.model,
      workspace: ws ? { id: ws.id, kind: ws.kind, path: ws.path, branch: ws.branch, status: ws.status } : null,
      nativeThreadId: a.nativeThreadId,
      codexRollouts: a.nativeThreadId ? (rollouts[a.nativeThreadId] ?? []) : [],
      turns: turns.map((t) => ({
        ordinal: t.ordinal,
        kind: t.kind,
        status: t.status,
        endKind: t.endKind,
        toolCalls: t.toolCalls,
        startedAt: t.startedAt,
        completedAt: t.completedAt,
        report: t.report ? { status: t.report.status, summary: clip(t.report.summary, 1500), changes: clip(t.report.changes, 800), openIssues: clip(t.report.openIssues, 800) } : null,
        checkpointCommit: t.checkpointCommit,
        failure: t.failure,
      })),
      commands: items
        .filter((i) => i.type === "command")
        .slice(0, 50)
        .map((i) => ({ command: oneLine(i.command, 200), status: i.status, exitCode: i.exitCode })),
      itemCount: items.length,
    };
  });

  // 第一张单的文件
  const firstAgent = agentReports.find((x) => x.workOrderId === c.firstOrderId && x.workspace) ?? null;
  // 专业 Dot 派 Agent 时可能没挂任务单：找文件时退回到它派的第一个 Agent（检查"为它派了 Agent"仍然只认挂了单的）
  const noteAgent = firstAgent ?? agentReports.find((x) => x.dotId === ids.specialistDotId && x.workspace) ?? null;
  const notePath = noteAgent?.workspace ? join(noteAgent.workspace.path, NOTE_FILE) : null;
  // worktree 已经被清掉时，从它的分支（检查点提交）里读
  const note = (() => {
    if (notePath && existsSync(notePath)) return readFileSync(notePath, "utf8").slice(0, 4000);
    const branch = noteAgent?.workspace?.branch;
    if (!branch || !c.repo) return null;
    const shown = safeGit(c.repo, "show", `${branch}:${NOTE_FILE}`);
    return shown.startsWith("ERR ") ? null : shown.slice(0, 4000);
  })();

  const inbox = app.store.find("requests", {}).map((r) => ({
    id: r.id,
    kind: r.kind,
    status: r.status,
    dotId: r.dotId,
    agentId: r.agentId,
    title: oneLine(r.title, 200),
    body: clip(r.body, 1000),
    options: r.options.map((o) => o.id),
    response: r.response,
    answeredBy: r.answeredBy,
    createdAt: r.createdAt,
  }));
  const notifications = app.store.find("notifications", {}).map((n) => ({ kind: n.kind, dotId: n.dotId, agentId: n.agentId, title: n.title, body: clip(n.body, 600), createdAt: n.createdAt }));
  const unsettledEffects = app.db.raw
    .prepare("SELECT effect_id, effect_type, status, attempt_count, last_error FROM effects WHERE status <> 'succeeded' ORDER BY created_at")
    .all() as { effect_id: string; effect_type: string; status: string; attempt_count: number; last_error: string | null }[];
  const failedEffects = unsettledEffects.filter((e) => e.status === "failed");
  const logs = logProblems(c.logFile);

  // 花费
  const dotCost = round6(requests.reduce((s, r) => s + r.costUsd, 0));
  const infoCost = round6(infoTasks.reduce((s, t) => s + t.usage.costUsd, 0));
  const searchesSent = infoTasks.reduce((s, t) => s + t.searchesSent, 0);
  const searchCostMax = round6(searchesSent * SEARCH_USD_PER_REQUEST);
  const perDotCost = costByDot(dots, requests, infoTasks);
  const totals = {
    dotCostUsd: dotCost,
    infoCostUsd: infoCost,
    perDot: perDotCost,
    limits: LIMITS,
    searchesSent,
    searchCostUsdUpperBound: searchCostMax,
    totalUsd: round6(dotCost + infoCost + searchCostMax),
    patrolCostUsd: round6(patrols.reduce((s, p) => s + p.usage.costUsd, 0)),
    note: "搜索费用平台不计：DeepSeek 按返回了结果的请求收费（每次 $0.00075），这里按发出去的搜索次数估上限。",
  };

  // ---------- 检查 ----------
  const chiefInfo = chiefWeb[0] ?? null;
  expectThat("总 Dot 发起了联网信息搜集", chiefWeb.length > 0, infoTasks.map((t) => ({ id: t.id, dotId: t.dotId, mode: t.mode, status: t.status })));
  expectThat("信息搜集正常完成", chiefInfo?.status === "completed", chiefInfo ? { status: chiefInfo.status, failure: chiefInfo.failure } : null);
  expectThat("结果里有来源网址", (chiefInfo?.sourceUrls.length ?? 0) > 0, chiefInfo?.result?.sources);
  expectThat("用了 DeepSeek 搜索（日志里有发出去的 web_search）", (chiefInfo?.searchesSent ?? 0) > 0, chiefInfo ? { searches: chiefInfo.searches, sent: chiefInfo.searchesSent, queries: chiefInfo.queries } : null);
  const first = workOrders.find((w) => w.id === c.firstOrderId) ?? null;
  expectThat("总 Dot 给专业 Dot 下了任务单", !!first && first.dotId === ids.specialistDotId && first.issuerDotId === ids.chiefDotId, first ? { dotId: first.dotId, issuer: first.issuerDotId } : null);
  expectThat("专业 Dot 接受了任务单", !!first?.acceptedAt, first?.timeline);
  expectThat("专业 Dot 为它派了 Agent", !!firstAgent, agentReports.map((x) => ({ id: x.id, workOrderId: x.workOrderId, status: x.status })));
  expectThat(
    "Agent 用 submit_report 交了汇报",
    !!firstAgent?.turns.some((t) => t.report),
    firstAgent?.turns.map((t) => ({ ordinal: t.ordinal, status: t.status, endKind: t.endKind })),
  );
  expectThat("任务单完成", first?.status === "completed", first?.status);
  expectThat(
    "总 Dot 收到了结果",
    deliveries.some((d) => d.dotId === ids.chiefDotId && d.kind === "work_order_result" && d.status === "delivered" && d.attrs.work_order === c.firstOrderId),
  );
  expectThat(`${NOTE_FILE} 写进了 worktree`, !!note, notePath);
  expectThat(`${NOTE_FILE} 里写了来源网址`, !!note && /https?:\/\//.test(note), note?.slice(0, 300), true);
  expectThat(
    "带状态更新的批次命中了前缀缓存（cacheRead > 0）",
    cacheProbes.length > 0 && cacheProbes.every((r) => r.cacheRead > 0),
    cacheProbes.map((r) => ({ dot: r.dotName, batch: r.batchIndex, kinds: r.batchKinds, input: r.input, cacheRead: r.cacheRead, hitRate: r.hitRate })),
    true,
  );
  if (c.cfg.patrol.enabled) {
    expectThat("专业 Dot 收到了模型巡检", deliveries.some((d) => d.dotId === ids.specialistDotId && d.kind === "patrol" && d.status === "delivered"));
    expectThat("巡检那一轮的用量记下了", patrols.length > 0 && patrols.every((p) => p.usage.requests > 0), patrols.map((p) => ({ seqs: p.seqs, usage: p.usage })));
  }
  expectThat("没有失败的动作", failedEffects.length === 0, failedEffects);
  expectThat("项目目录本身没被动过", c.repo ? safeGit(c.repo, "status", "--porcelain") === "" : false);
  // 平台的日花费上限是每个 Dot 各算各的（含它发起的信息搜集），到了上限才暂停，最后一次请求可能略超：软检查
  expectThat(
    `每个 Dot 的花费（含它发起的信息搜集）没超过日上限 $${LIMITS.dailyCostUsdPerDot}`,
    perDotCost.every((d) => d.totalUsd <= LIMITS.dailyCostUsdPerDot),
    perDotCost,
    true,
  );
  expectThat(
    `每个信息搜集任务的花费没超过上限 $${LIMITS.infoMaxCostUsd}`,
    infoTasks.every((t) => t.usage.costUsd <= LIMITS.infoMaxCostUsd),
    infoTasks.map((t) => ({ id: t.id, costUsd: t.usage.costUsd })),
    true,
  );

  return {
    ids,
    model: c.cfg.model ?? DEFAULT_MODEL,
    system: app.store.system(),
    settings: (() => {
      const s = app.store.settings();
      return { providers: s.providers, patrol: s.patrol, runaway: s.runaway, info: { ...s.info, allowedDirs: s.info.allowedDirs } };
    })(),
    totals,
    usage: {
      perDot: perDot,
      perRequest: requests,
      statusUpdateCacheProbes: cacheProbes,
      dotTurns: app.store.find("dotTurns", {}),
    },
    patrol: { rounds: patrols, deliveries: deliveries.filter((d) => d.kind === "patrol").map((d) => ({ dotId: d.dotId, status: d.status, attrs: d.attrs, text: clip(d.text, 1500), createdAt: d.createdAt, deliveredAt: d.deliveredAt })) },
    infoTasks,
    workOrders,
    agents: agentReports,
    codexRollouts: rollouts,
    note: { path: notePath, text: note },
    branchLog: noteAgent?.workspace?.branch && c.repo ? safeGit(c.repo, "log", "--format=%H %s", `main..${noteAgent.workspace.branch}`) : null,
    deliveries: deliveries.map((d) => ({ dotId: d.dotId, kind: d.kind, source: d.source, status: d.status, attrs: d.attrs, text: clip(d.text, 800), createdAt: d.createdAt, deliveredAt: d.deliveredAt })),
    inbox,
    notifications,
    logs,
    unsettledEffects,
    runningEffects: app.executor.runningEffectIds(),
    processesBeforeStop: app.store.find("processes", {}).map((p) => ({ id: p.id, pid: p.pid, container: p.container, commandLine: clip(p.commandLine, 200) })),
  };
}

// ---------------- 摘要 ----------------

const usd = (n: unknown) => (typeof n === "number" ? `$${n.toFixed(4)}` : "?");
const pct = (n: unknown) => (typeof n === "number" ? `${(n * 100).toFixed(1)}%` : "—");

export function formatSummary(
  report: Record<string, unknown>,
  checks: readonly Check[],
  paths: { root: string; reportFile: string; logFile: string; progressFile: string; failure: string | null },
): string {
  const lines: string[] = ["", "========== 里程碑 2 验收结果 =========="];
  for (const c of checks) lines.push(`${c.ok ? "✓" : c.soft ? "△" : "✗"} ${c.name}${c.ok || !c.detail ? "" : `：${c.detail.slice(0, 240)}`}`);
  const totals = report.totals as Record<string, unknown> | undefined;
  if (totals) {
    lines.push("");
    lines.push(
      `花费：Dot ${usd(totals.dotCostUsd)}，信息搜集 ${usd(totals.infoCostUsd)}，搜索 ${String(totals.searchesSent)} 次（估计最多 ${usd(totals.searchCostUsdUpperBound)}），合计约 ${usd(totals.totalUsd)}；巡检那几轮 ${usd(totals.patrolCostUsd)}`,
    );
  }
  const usage = report.usage as { perDot?: { dotName: string; all: { requests: number; costUsd: number; hitRate: number | null }; firstOfSession: { hitRate: number | null }; later: { hitRate: number | null } }[] } | undefined;
  for (const d of usage?.perDot ?? []) {
    lines.push(`  ${d.dotName}：模型请求 ${d.all.requests} 次，${usd(d.all.costUsd)}，缓存命中 第一次 ${pct(d.firstOfSession.hitRate)}、之后 ${pct(d.later.hitRate)}、合计 ${pct(d.all.hitRate)}`);
  }
  const info = (report.infoTasks as { status: string; usage: { modelRequests: number; costUsd: number }; searchesSent: number; pages: number; sourceUrls: string[] }[] | undefined)?.[0];
  if (info) lines.push(`信息搜集：${info.status}，模型请求 ${info.usage.modelRequests} 次，搜索 ${info.searchesSent} 次，抓取 ${info.pages} 页，${usd(info.usage.costUsd)}，来源 ${info.sourceUrls.slice(0, 3).join(" ") || "（无）"}`);
  const orders = report.workOrders as { title: string; status: string }[] | undefined;
  for (const w of orders ?? []) lines.push(`任务单「${w.title}」：${w.status}`);
  const failed = checks.filter((c) => !c.ok && !c.soft).length;
  lines.push("");
  lines.push(paths.failure ? `出错：${paths.failure.split("\n")[0]}` : failed === 0 ? "结论：通过" : `结论：${failed} 项没通过`);
  lines.push(`报告：${paths.reportFile}`);
  lines.push(`平台日志：${paths.logFile}`);
  lines.push(`进度：${paths.progressFile}`);
  lines.push(`临时目录（没有删）：${paths.root}`);
  return lines.join("\n");
}
