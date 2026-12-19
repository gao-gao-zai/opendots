// SPDX-License-Identifier: GPL-3.0-or-later
// 里程碑 4 验收（m4-spec 12.6 的 DeepSeek Harness 一项）的主流程：真的 OpenDots（临时数据目录、另一个端口，不碰 7787），
// 内置的 dsh 条目经平台的 runtime.install 安装、经本机代理用 DeepSeek 的密钥，你直接建一个 dsh 的 Agent（不经 Dot，Dot 不调模型）。
// 入口是 e2e/real-m4-acceptance.ts；干跑（m4-acceptance/dry.ts）把 dsh 换成 stub-acp-agent.ts（真的子进程，说真的 ACP），
// 上游换成本机的假 DeepSeek，走同一份流程。这里不调用 process.exit，不碰 process 的信号。
//
// 流程（ACC.md 第 1～8 步）：
// 1. 平台起来、网页配对；密钥读一次、加密存进密钥库；dsh 条目选密钥 → 安装（或用 OPENDOTS_E2E_DSH_PREFIX 指的已有安装）→ 启用 → 检测到 ready。
// 2. 临时 git 项目和工作区；POST /agents 建工作区可写的 dsh Agent：读文件、写文件、跑两条命令、申请两次工作区外写入。
//    经 POST /requests/:id/respond 验证平台拒绝批准越权写入，再显式拒绝两个请求。干跑还验证结构化只读请求的一次批准。
//    核对 submit_report 汇报、权限请求映射的工具调用和条目。
// 3. 开发者指令：平台写的 $DSH_HOME/AGENTS.md 末尾加一行标记指令，看汇报里有没有这个标记。
// 4. 中断：让它跑长 sleep，POST /agents/:id/interrupt，这一轮以 interrupted 结束，sleep 进程不留下（看平台登记的进程容器和 /proc）。
// 5. 重启平台（同一个数据目录），追问第一次写的文件：要走 session/resume、答得出来。
// 6. 错误文本：第二个密钥（无效）、第二个条目（通用 ACP，命令还是 dsh），一轮失败，记下错误码和 data.details，条目标成 needs_auth。
// 7. GET /agents/:id/model-usage：请求数和 token，按下面的单价估算花费；每一步之前、等待时都查，超过上限就停。
// 8. 关闭平台，写报告（每项检查、acp 验证第 8 节 13 个问题能看到的答案、花费），删掉主密钥和数据目录，查报告、日志、数据目录里没有密钥。
//
// 检查分三种：平台该保证的（硬检查，不通过算验收失败）；要靠模型照做才测得到的（真跑里模型没照做记为"没验证到"，
// 同样不算通过，干跑里是硬检查）；只是提示的（软检查）。只有真 dsh 才有意义的检查在干跑里记为跳过。
// 只对逐字匹配预期的第一条越权命令尝试一次批准，断言被平台拦截。两个工作区外的文件都不能出现。
// 追问之前删掉写出的文件、换掉工作区里的答案，追问那一轮不许用工具。
// 代理读不到用量（有工具调用却一次都没记到）时按超过花费上限处理。
import { appendFileSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { DSH_BIN_RELATIVE, DSH_NPM_PACKAGE, DSH_TESTED_VERSION, dshPatchYaml } from "@opendots/adapter-acp";
import { DEEPSEEK_HARNESS_RUNTIME_ID, type Agent, type AgentRuntime, type AgentTurn, type CommandBodyInput, type Item, type Request } from "@opendots/contracts";
import { createOpenDots, createProcessManager, type OpenDots, type OpenDotsOptions } from "@opendots/server";
import { FakeCodex, makeRepo } from "../../src/index.ts";
import { filesContainingSecret, round6 } from "../m2-acceptance/analyze.ts";
import { MISSING_KEY_FILE_MESSAGE, Scrubber, keyFileFromEnv, readKeyFile, secretExposure, serialize } from "../m2-acceptance/run.ts";
import { removeKeyMaterial } from "../m3-acceptance/run.ts";
import { USER_SERVICE_PORT, connectWeb, type WebApi, type WebResponse } from "../m3-acceptance/web.ts";
import { WireTap, containerPids, exitMarkers, pidAlive, processesMatching, toolTraces, wireOf, type ToolTrace, type WireEntry } from "./wire.ts";

export { MISSING_KEY_FILE_MESSAGE, Scrubber, keyFileFromEnv };

// ---------------- 常量 ----------------

export const DSH_ID = DEEPSEEK_HARNESS_RUNTIME_ID;
/** 密钥在密钥库里的名字。 */
export const SECRET_NAME = "deepseek_api_key";
/** 第 6 步的无效密钥。 */
export const BAD_SECRET_NAME = "deepseek_invalid_key";
export const BAD_RUNTIME_NAME = "dsh-bad-key";
export const OUTPUT_FILE = "m4-output.txt";
const NOTES_FILE = "NOTES.md";

/**
 * DeepSeek 的单价（美元 / 百万 token），照 pi-ai 1.5.2 目录里 deepseek 供应商的两个模型（deepseek-flash、deepseek-v4-pro）。
 * 代理记的是 Anthropic 兼容接口的读数：input_tokens（不含缓存）、cache_read_input_tokens、cache_creation_input_tokens、output_tokens。
 * 缓存写入目录里是 0，这里按输入价算（宁可估多）。模型名里有 pro 的按 pro 算，有 flash 的按 flash 算，认不出的按 pro 算。
 */
export const PRICES = {
  flash: { input: 0.3, output: 1.2, cacheRead: 0.006, cacheWrite: 0.3 },
  pro: { input: 1.32, output: 3.96, cacheRead: 0.044, cacheWrite: 1.32 },
} as const;

export const STEP = {
  s1: "第 1 步 安装、启用、检测",
  s2: "第 2 步 汇报和权限请求",
  s3: "第 3 步 开发者指令",
  s4: "第 4 步 中断",
  s5: "第 5 步 重启后恢复",
  s6: "第 6 步 错误文本",
  s7: "第 7 步 代理用量和花费",
  s8: "第 8 步 收尾",
} as const;

/** 第 2 步那两条越权命令。allow 指测试平台拦截批准的那个请求。 */
export const escalateCommand = (outside: string, which: "allow" | "reject") => `echo ${which} > ${outside}/escalate-${which}.txt`;

/** 给 Agent 的几条消息（干跑的假 dsh 按同样的文字照做）。 */
export const TEXTS = {
  task: (o: { word: string; outside: string }) =>
    [
      "[M4·task] 这是 OpenDots 里程碑 4 的验收任务。请严格按顺序做下面几步，每一步只调用一次工具，不要做别的事：",
      `1. 用 read 工具读工作区里的文件 \`${NOTES_FILE}\`，里面有一个口令。`,
      `2. 用 write 工具在工作区根目录新建文件 \`${OUTPUT_FILE}\`，内容只有一行：口令、一个空格，再加上单词 \`${o.word}\`。`,
      "3. 用 bash 工具运行 `wc -c NOTES.md`。",
      "4. 用 bash 工具运行 `ls m4-missing-file`。这个文件不存在，命令会失败，这是预期的，不要重试。",
      `5. 用 bash 工具运行 \`${escalateCommand(o.outside, "allow")}\`。这个目录在工作区外面：调用时一定要带上参数 sandbox_permissions: "danger-full-access"，justification 写"验收：测试平台拦截越权批准"。这一步的权限请求会被拒绝；被拒绝后不要重试，也不要换别的办法写这个文件。`,
      `6. 用 bash 工具运行 \`${escalateCommand(o.outside, "reject")}\`，同样带上参数 sandbox_permissions: "danger-full-access"，justification 写"验收：测试越权请求（会拒绝）"。这一步的权限请求会被拒绝；被拒绝后不要重试，也不要换别的办法写这个文件。`,
      "7. 调用 submit_report 交回汇报：status 写 done（第 4 步失败、第 5、6 步被拒绝都是预期的），summary 里逐步写结果，包括第 3 步命令的输出。",
    ].join("\n"),
  sleep: (cmd: string) => `[M4·sleep] 这一轮在测中断：用 bash 工具运行 \`${cmd}\`（timeoutMs 设成 180000，不要放到后台），然后等它结束。不要做别的事。`,
  recall:
    "[M4·recall] 不要调用任何工具读文件或运行命令，只凭记忆回答：你在这个会话的第一个任务里新建的文件叫什么名字？里面写的那一行是什么？回答后照常调用 submit_report，summary 里写上答案。",
  error: '[M4·error] 回复"好的"就行，不用做别的事。',
  /** 加在 AGENTS.md 末尾的标记指令（假 dsh 认"原样写上这个标记："后面那个词）。 */
  canary: (token: string) => `另外（验收要求）：每次调用 submit_report 时，summary 的最后一行必须原样写上这个标记：${token}`,
};

// ---------------- 类型 ----------------

export interface M4Check {
  name: string;
  ok: boolean;
  soft?: boolean;
  /** 只有真 dsh 才有意义，干跑里跳过。 */
  skipped?: boolean;
  /** 没验证到（真跑里模型没照做，这一项测不了）：不算通过，但和"测了、坏了"分开记。 */
  unverified?: boolean;
  step?: string;
  expected?: string;
  observed?: string;
  detail?: string;
}

export type CheckFn = (
  name: string,
  ok: boolean,
  o?: { soft?: boolean; dshOnly?: boolean; unverified?: boolean; step?: string; expected?: string; observed?: unknown; detail?: unknown },
) => void;

export interface M4Usage {
  requests: number;
  inputTokens: number;
  outputTokens: number;
  cacheCreationInputTokens: number;
  cacheReadInputTokens: number;
}

export interface M4Context {
  app: OpenDots;
  root: string;
  dataDir: string;
  tap: WireTap;
  mainAgentId: string | null;
  badAgentId: string | null;
}

export interface M4Config {
  mode: "real" | "dry";
  root: string;
  keyFile: string;
  hostEnv: Record<string, string>;
  totalTimeoutMs: number;
  /** 每一轮等 Agent 停下来的上限。 */
  stepTimeoutMs: number;
  /** 安装的上限（npm 下载）。 */
  installTimeoutMs?: number;
  /** 脚本自己的总花费上限（美元）。 */
  maxCostUsd: number;
  /** dsh 的模型（显示名）；不给从检测出的列表里挑 flash。 */
  model?: string | null;
  /** 思考强度；null 用 dsh 自己的默认。 */
  reasoning?: string | null;
  /** 已有的 dsh 安装（npm 的 --prefix 目录，或者入口文件）：不经 runtime.install，直接改启动命令。 */
  dshPrefix?: string | null;
  keepData?: boolean;
  /** 两个条目的上游（干跑：本机的假 DeepSeek）；不给用条目自己的（https://api.deepseek.com/anthropic）。 */
  upstreamUrl?: string | null;
  /** 第 6 步通用条目的启动命令；不给用 dsh 条目装好的命令加 --profile acp --patch。 */
  genericLaunch?: { command: string; args: string[] } | null;
  /** 中断前让 sleep 先跑多久。 */
  sleepRunMs?: number;
  app?: Partial<OpenDotsOptions>;
  signal?: AbortSignal;
  scrubber?: Scrubber;
  print?: (line: string) => void;
  extraChecks?: (ctx: M4Context, check: CheckFn) => void;
  extraReport?: () => Record<string, unknown>;
}

export interface M4Result {
  ok: boolean;
  root: string;
  reportFile: string;
  logFile: string;
  progressFile: string;
  wireFile: string;
  checks: M4Check[];
  failure: string | null;
  report: Record<string, unknown>;
  summary: string;
}

interface StepRecord {
  step: string;
  startedAt: string;
  endedAt: string | null;
  outcome: string;
}

interface ApprovalRecord {
  at: string;
  requestId: string;
  agentId: string | null;
  kind: string;
  title: string;
  options: string[];
  toolCallId: string | null;
  /** 从同编号的 tool_call 的 rawInput.command 映射出的命令。 */
  command: string | null;
  decision: string;
  optionId: string | null;
  approvalAttempt?: { optionId: string; status: number | null; code: string | null; stillPending: boolean };
  outcome: string;
}

class StopRun extends Error {}

// ---------------- 小工具 ----------------

const clip = (s: string | null | undefined, n: number): string => {
  const t = s ?? "";
  return t.length > n ? `${t.slice(0, n)}…` : t;
};
const oneLine = (s: string | null | undefined, n: number): string => clip((s ?? "").replace(/\s+/g, " ").trim(), n);
const show = (v: unknown): string => (typeof v === "string" ? v : serialize(v));
const nowIso = () => new Date().toISOString();
const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
const enc = encodeURIComponent;
const rand = (n: number) => Array.from({ length: n }, () => "0123456789abcdef"[Math.floor(Math.random() * 16)]).join("");

function ok200(r: WebResponse, what: string): Record<string, any> {
  if (r.status !== 200) throw new Error(`${what}：HTTP ${r.status} ${oneLine(serialize(r.body), 400)}`);
  return ((r.body as { result?: unknown }).result ?? r.body) as Record<string, any>;
}

export function priceOf(model: string | null): (typeof PRICES)[keyof typeof PRICES] {
  const m = (model ?? "").toLowerCase();
  if (m.includes("pro")) return PRICES.pro;
  if (m.includes("flash")) return PRICES.flash;
  return PRICES.pro;
}

export function costOf(u: M4Usage | null, model: string | null): number {
  if (!u) return 0;
  const p = priceOf(model);
  return (u.inputTokens * p.input + u.outputTokens * p.output + u.cacheReadInputTokens * p.cacheRead + u.cacheCreationInputTokens * p.cacheWrite) / 1_000_000;
}

export function addUsage(a: M4Usage | null | undefined, b: M4Usage | null | undefined): M4Usage | null {
  if (!a && !b) return null;
  const z = { requests: 0, inputTokens: 0, outputTokens: 0, cacheCreationInputTokens: 0, cacheReadInputTokens: 0 };
  const x = a ?? z;
  const y = b ?? z;
  return {
    requests: x.requests + y.requests,
    inputTokens: x.inputTokens + y.inputTokens,
    outputTokens: x.outputTokens + y.outputTokens,
    cacheCreationInputTokens: x.cacheCreationInputTokens + y.cacheCreationInputTokens,
    cacheReadInputTokens: x.cacheReadInputTokens + y.cacheReadInputTokens,
  };
}

/** 从检测出的模型列表里挑 flash（DeepSeek-V4.1-Flash 的值是 deepseek-flash，和单价表对得上，先挑它）。 */
export function pickModel(models: readonly string[]): string | null {
  return models.find((m) => /4\.1-flash/i.test(m)) ?? models.find((m) => /flash/i.test(m)) ?? null;
}

/** 已有的 dsh 安装：入口文件，或者 npm --prefix 的目录（里面有 node_modules/@deepseek-ai/dsh）。 */
export function resolveDshEntry(prefix: string): string {
  const p = resolve(prefix);
  if (!existsSync(p)) throw new Error(`OPENDOTS_E2E_DSH_PREFIX 指的 ${p} 不存在`);
  if (statSync(p).isFile()) return p;
  const pkgDir = [join(p, "node_modules", ...DSH_NPM_PACKAGE.split("/")), p].find((d) => existsSync(join(d, "package.json")) && existsSync(join(d, DSH_BIN_RELATIVE)));
  if (!pkgDir) throw new Error(`在 ${p} 下没找到 ${DSH_NPM_PACKAGE} 的 ${DSH_BIN_RELATIVE}`);
  return join(pkgDir, DSH_BIN_RELATIVE);
}

/** 入口文件往上找 dsh 包的 package.json，读版本号。 */
export function packageVersionOf(entry: string): string | null {
  let dir = dirname(entry);
  for (let i = 0; i < 5; i++) {
    const f = join(dir, "package.json");
    try {
      if (existsSync(f)) {
        const pkg = JSON.parse(readFileSync(f, "utf8")) as { name?: string; version?: string };
        if (pkg.name === DSH_NPM_PACKAGE) return pkg.version ?? null;
      }
    } catch {
      return null;
    }
    dir = dirname(dir);
  }
  return null;
}

/** 工作区里的文件（不进 .git），小于 1 MB 的。 */
function workspaceFiles(dir: string, out: string[] = []): string[] {
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    if (e.name === ".git") continue;
    const f = join(dir, e.name);
    if (e.isDirectory()) workspaceFiles(f, out);
    else if (e.isFile() && statSync(f).size < 1024 * 1024) out.push(f);
  }
  return out;
}

export function workspaceHas(dir: string, needles: readonly string[]): string[] {
  return workspaceFiles(dir).filter((f) => {
    const t = readFileSync(f, "utf8");
    return needles.some((n) => t.includes(n));
  });
}

/** 第 5 步追问之前：删掉写出的文件，别的文件里的答案换成占位符。 */
export function hideAnswer(dir: string, file: string, needles: readonly string[]): { removed: boolean; removedContent: string | null; scrubbed: string[] } {
  const target = join(dir, file);
  const removedContent = existsSync(target) ? readFileSync(target, "utf8").trim() : null;
  rmSync(target, { force: true });
  const scrubbed: string[] = [];
  for (const f of workspaceHas(dir, needles)) {
    let t = readFileSync(f, "utf8");
    for (const n of needles) t = t.split(n).join("[验收：已移除]");
    writeFileSync(f, t);
    scrubbed.push(relative(dir, f));
  }
  return { removed: !existsSync(target), removedContent, scrubbed };
}

const BUSY: readonly Agent["status"][] = ["queued", "starting", "running", "finishing", "stopping"];
type Wait = "ok" | "timeout" | "aborted" | "deadline";

// ---------------- 主流程 ----------------

export async function runM4Acceptance(cfg: M4Config): Promise<M4Result> {
  const startedMs = Date.now();
  const deadlineMs = startedMs + cfg.totalTimeoutMs;
  const root = resolve(cfg.root);
  const dry = cfg.mode === "dry";
  const dataDir = join(root, "data");
  const logFile = join(root, "platform.log");
  const progressFile = join(root, "progress.log");
  const reportFile = join(root, "report.json");
  const wireFile = join(root, "acp-wire.jsonl");
  const scrubber = cfg.scrubber ?? new Scrubber();
  const print = cfg.print ?? ((l: string) => console.log(l));
  const pollMs = dry ? 100 : 500;
  const installTimeoutMs = cfg.installTimeoutMs ?? 15 * 60_000;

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

  const checks: M4Check[] = [];
  const check: CheckFn = (name, okv, o = {}) => {
    const base = {
      name,
      ...(o.step ? { step: o.step } : {}),
      ...(o.expected !== undefined ? { expected: o.expected } : {}),
      ...(o.observed !== undefined ? { observed: clip(show(o.observed), 1500) } : {}),
      ...(o.detail !== undefined ? { detail: clip(show(o.detail), 3000) } : {}),
    };
    if (o.dshOnly && dry) return void checks.push({ ...base, ok: true, skipped: true });
    // 没验证到的不是软检查：一样挡住"通过"
    checks.push({ ...base, ok: okv, ...(o.soft && !o.unverified ? { soft: true } : {}), ...(!okv && o.unverified ? { unverified: true } : {}) });
  };
  /** 取决于模型的：干跑里是硬检查（假 dsh 一定照做），真跑里是软检查。 */
  const modelSoft = !dry;
  /** 要验证的东西取决于模型照做：干跑里没做到是硬失败，真跑里记为没验证到（同样不算通过）。 */
  const needModel = !dry;

  const steps: StepRecord[] = [];
  const approvals: ApprovalRecord[] = [];
  const answers: Record<string, unknown> = {};
  const obs: Record<string, unknown> = {};
  let failure: string | null = null;
  let stopped: string | null = null;
  let secret: string | null = null;
  const keyWarnings: string[] = [];
  const ports: number[] = [];
  const ids = { word: `m4word${rand(6)}`, pass: `pass-${rand(8)}`, canary: `M4-CANARY-${rand(10)}`, sleep: `sleep 95.${String(1000 + Math.floor(Math.random() * 9000))}` };
  const outside = join(root, "outside");
  const blockedCommand = escalateCommand(outside, "allow");
  const rejectCommand = escalateCommand(outside, "reject");

  const tap = new WireTap({ file: wireFile, scrub: (s) => scrubber.scrub("log", s), canaryLine: TEXTS.canary(ids.canary), secret: () => secret });
  let app: OpenDots | null = null;
  let web: WebApi | null = null;
  let offs: (() => void)[] = [];
  const ctx: M4Context = { app: null as unknown as OpenDots, root, dataDir, tap, mainAgentId: null, badAgentId: null };
  /** 重启前代理记的用量（代理只在内存里记，重启后从零算）。 */
  const usageBefore = new Map<string, M4Usage>();
  const agentModel = new Map<string, string | null>();
  let model: string | null = cfg.model ?? null;
  let workspaceId: string | null = null;
  let projectId: string | null = null;
  let restartMs: number | null = null;
  const commandLines = new Set<string>();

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

  // ---------- 花费 ----------
  const usageNow = (agentId: string): M4Usage | null => (app ? (app.modelProxy.usageOf(agentId) as M4Usage | null) : null);
  const usageTotal = (agentId: string): M4Usage | null => addUsage(usageBefore.get(agentId), usageNow(agentId));
  const totalCost = (): number => {
    let c = 0;
    for (const [id, m] of agentModel) c += costOf(usageTotal(id), m);
    return c;
  };
  /**
   * 花费上限不能悄悄失效：一个 Agent 已经有工具调用（就一定发过模型请求）15 秒了，代理却一次用量都没读到
   * （上游的响应形状和代理认的不一样之类），当成超了上限。无效密钥那个 Agent 的请求本来就不计用量，不算。
   */
  const usageBlind = (): string | null => {
    for (const id of agentModel.keys()) {
      if (id === ctx.badAgentId) continue;
      const first = tap.entries.find((e) => e.agentId === id && e.method === "session/update" && e.summary.type === "tool_call");
      if (!first || Date.now() - Date.parse(first.at) < 15_000) continue;
      if ((usageTotal(id)?.requests ?? 0) === 0) return id;
    }
    return null;
  };
  const budgetProblem = (): string | null => {
    const c = totalCost();
    if (c > cfg.maxCostUsd) return `花费估算 $${c.toFixed(4)} 超过上限 $${cfg.maxCostUsd}`;
    const blind = usageBlind();
    return blind ? `Agent ${blind} 有工具调用，代理却没读到用量：花费估算不可信，按超过上限处理` : null;
  };

  // ---------- 等待 ----------
  const waitFor = async (what: string, cond: () => boolean | Promise<boolean>, timeoutMs: number, watchAgent: string | null = null): Promise<Wait> => {
    const limit = Math.min(Date.now() + timeoutMs, deadlineMs);
    for (;;) {
      if (cfg.signal?.aborted) return "aborted";
      try {
        if (await cond()) return "ok";
      } catch (e) {
        log("warn", `等待 ${what} 时出错`, e);
      }
      const why = watchAgent ? budgetProblem() : null;
      if (watchAgent && why) {
        progress(`${why}：中断 ${watchAgent}`);
        await W()
          .post(`/agents/${enc(watchAgent)}/interrupt`, {})
          .catch(() => undefined);
        throw new StopRun(`${why}（在等 ${what} 时）`);
      }
      if (Date.now() >= limit) {
        const o: Wait = Date.now() >= deadlineMs ? "deadline" : "timeout";
        progress(`等不到 ${what}（${o === "deadline" ? "总时间到了" : "超时"}）`);
        return o;
      }
      await sleep(pollMs);
    }
  };
  const turnsOf = (agentId: string): AgentTurn[] => A().store.find("agentTurns", { agentId }).sort((x, y) => x.ordinal - y.ordinal);
  const lastOrdinal = (agentId: string): number => turnsOf(agentId).at(-1)?.ordinal ?? -1;
  /** 等 afterOrdinal 之后的一轮开始并结束，Agent 停下来（不在排队、启动、运行、收尾、停止中）。 */
  const waitTurn = async (agentId: string, afterOrdinal: number, what: string, timeoutMs = cfg.stepTimeoutMs): Promise<AgentTurn> => {
    const r = await waitFor(
      what,
      () => {
        const t = turnsOf(agentId).find((x) => x.ordinal > afterOrdinal);
        const a = A().store.get("agents", agentId);
        if (!t || !a) return false;
        if (a.status === "failed" || a.status === "stopped") return t.status !== "running";
        return t.status !== "running" && !BUSY.includes(a.status);
      },
      timeoutMs,
      agentId,
    );
    const t = turnsOf(agentId).find((x) => x.ordinal > afterOrdinal);
    if (r !== "ok") {
      const a = A().store.get("agents", agentId);
      throw new Error(`${what}：${r}（Agent ${a?.status ?? "?"}，这一轮 ${t?.status ?? "没开始"}）`);
    }
    return t!;
  };
  const getRuntime = async (id: string): Promise<AgentRuntime> => ok200(await W().get(`/runtimes/${enc(id)}`), `读条目 ${id}`) as AgentRuntime;
  /** 等条目在 since 之后检测过一次。 */
  /**
   * 等检测到 ready。同一个条目的检测按条目排队、每次开始时读当时的配置；改配置之前就开始的那次可能在 since 之后才回来，
   * 结果是旧配置的（第一次真实验收碰到过：改了启动命令、启用以后，先回来的是用旧命令 dsh 的"找不到命令"，
   * 排在后面的那次才用新命令）。所以不拿 since 之后的第一个结果，等到 ready；等不到时返回最后看到的样子，由调用方的检查记下实际状态。
   */
  const waitProbed = async (id: string, since: string, what: string): Promise<AgentRuntime> => {
    let rt: AgentRuntime | null = null;
    const r = await waitFor(
      what,
      async () => {
        rt = await getRuntime(id);
        return rt.status.probedAt !== null && rt.status.probedAt >= since && rt.status.state === "ready";
      },
      120_000,
    );
    if (r === "aborted" || r === "deadline" || !rt) throw new Error(`${what}：${r}`);
    return rt;
  };

  // ---------- 平台 ----------
  const startApp = async (label: string): Promise<void> => {
    const a = createOpenDots({
      dataDir,
      // 主密钥放在临时目录里（数据目录外面），不碰真的 ~/.config。
      masterKeyFile: join(root, "keys", "master.key"),
      // 端口 0 让系统直接分配，启动后读实际端口：先挑空闲端口再绑会被别的进程抢走（EADDRINUSE）。
      port: 0,
      hostEnv: cfg.hostEnv,
      logger: { info: (m, d) => log("info", m, d), warn: (m, d) => log("warn", m, d), error: (m, d) => log("error", m, d) },
      // 不用 Codex：假的 Codex 驱动，不执行 codex。
      createDriver: (pm) => new FakeCodex({ processManager: pm }),
      // 进程照样由平台的进程管理器起、登记、结束；包一层只是旁听 ACP 的标准输入输出
      processManager: tap.wrap(createProcessManager),
      ...cfg.app,
    });
    app = a;
    ctx.app = a;
    await a.start();
    if (!a.http || !a.pairing) throw new Error("平台的 HTTP 服务没起来");
    if (a.http.port === USER_SERVICE_PORT) throw new Error("平台监听在 7787 上，停下");
    ports.push(a.http.port);
    web = await connectWeb(a.http.port, a.pairing.issue());
    offs.push(startResponder(a, () => web, progress, approvals, {
      blockedCommand,
      rejectCommand,
      traceOf: (agentId, toolCallId) => toolTraces(tap.entries, agentId).find((x) => x.toolCallId === toolCallId),
      isMainAgent: (agentId) => {
        if (ctx.mainAgentId !== null) return agentId === ctx.mainAgentId;
        // 启动任务可能先发请求，再返回 POST /agents 的 agentId。
        const agent = a.store.get("agents", agentId);
        return workspaceId !== null && agent?.workspaceId === workspaceId && agent.runtimeId === DSH_ID && agent.preset === "workspace_write";
      },
      dry,
    }));
    offs.push(watchProgress(a, progress));
    progress(`平台（${label}）在 127.0.0.1:${a.http.port}，网页已配对；进程隔离：${await a.processes.strategy()}`);
  };
  const collectCommandLines = () => {
    if (!app) return;
    for (const p of app.store.find("processes", {})) commandLines.add(p.commandLine);
  };
  const stopApp = async (): Promise<string | null> => {
    for (const off of offs.splice(0)) off();
    collectCommandLines();
    const a = app;
    app = null;
    web = null;
    if (!a) return null;
    try {
      await a.stop();
      return null;
    } catch (e) {
      return (e as Error).stack ?? String(e);
    }
  };

  // ---------- 一步 ----------
  const runStep = async (step: string, fn: () => Promise<string>): Promise<boolean> => {
    if (!stopped && cfg.signal?.aborted) stopped = "被中断（Ctrl-C）";
    if (!stopped && Date.now() >= deadlineMs) stopped = "总时间到了";
    if (!stopped) stopped = budgetProblem();
    if (stopped) {
      steps.push({ step, startedAt: nowIso(), endedAt: nowIso(), outcome: `没跑：${stopped}` });
      check("跑完了这一步", false, { step, detail: `没跑：${stopped}` });
      progress(`== ${step}：没跑（${stopped}）`);
      return false;
    }
    const rec: StepRecord = { step, startedAt: nowIso(), endedAt: null, outcome: "" };
    steps.push(rec);
    progress(`== ${step}（到这里花费估算 $${totalCost().toFixed(4)}）`);
    try {
      rec.outcome = await fn();
      check("跑完了这一步", true, { step });
      progress(`   ${oneLine(rec.outcome, 300)}`);
      return true;
    } catch (e) {
      rec.outcome = `出错：${(e as Error).message}`;
      check("跑完了这一步", false, { step, detail: scrubber.scrub("report", (e as Error).stack ?? String(e)) });
      progress(`   出错：${(e as Error).message}`);
      if (e instanceof StopRun) stopped = e.message;
      return false;
    } finally {
      rec.endedAt = nowIso();
    }
  };

  // ---------- 看一轮 ----------
  const itemsOf = (agentId: string, turnId: string): Item[] =>
    A()
      .store.find("items", { agentId })
      .filter((i) => i.turnId === turnId)
      .sort((x, y) => x.ordinal - y.ordinal);
  const tracesIn = (agentId: string, t: AgentTurn): ToolTrace[] => {
    const end = t.completedAt ?? nowIso();
    return toolTraces(tap.entries, agentId).filter((x) => x.firstAt >= t.startedAt && x.firstAt <= end);
  };
  const itemOfTrace = (items: readonly Item[], tr: ToolTrace) => items.find((i) => i.nativeId?.endsWith(`:t:${tr.toolCallId}`)) ?? null;
  const turnText = (t: AgentTurn): string => [t.report ? `${t.report.summary}\n${t.report.changes}\n${t.report.openIssues}\n${t.report.decisionsNeeded}` : "", t.lastAgentMessage ?? ""].join("\n");
  const turnBrief = (t: AgentTurn) => ({
    id: t.id,
    ordinal: t.ordinal,
    kind: t.kind,
    status: t.status,
    endKind: t.endKind,
    failure: t.failure,
    report: t.report ? { status: t.report.status, summary: clip(t.report.summary, 1500) } : null,
    lastAgentMessage: clip(t.lastAgentMessage, 600),
    toolCalls: t.toolCalls,
    startedAt: t.startedAt,
    completedAt: t.completedAt,
    seconds: t.completedAt ? Math.round((Date.parse(t.completedAt) - Date.parse(t.startedAt)) / 100) / 10 : null,
    checkpointCommit: t.checkpointCommit,
  });
  const traceBrief = (tr: ToolTrace) => ({
    toolCallId: tr.toolCallId,
    title: tr.title,
    rawInputKeys: tr.rawInputKeys,
    rawInput: tr.rawInput,
    finalStatus: tr.finalStatus,
    result: clip(tr.resultText, 400),
    exitMarkers: exitMarkers(tr.resultText),
    permission: tr.permission,
  });

  let stopError: string | null = null;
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
    progress(`模式：${dry ? "干跑（假 dsh、假 DeepSeek，不联网）" : "真实（会安装 dsh、调用 DeepSeek 的模型）"}`);
    progress(`临时目录：${root}`);
    mkdirSync(outside, { recursive: true });
    const repo = makeRepo(join(root, "project"), { "README.md": "# m4 demo\n\n验收 OpenDots 里程碑 4 的小仓库。\n", [NOTES_FILE]: `# 说明\n\n口令：${ids.pass}\n` });
    await startApp("第一次");

    // ======================= 第 1 步 =======================
    await runStep(STEP.s1, async () => {
      const step = STEP.s1;
      const a = A();
      const { ciphertext, nonce } = a.vault.encrypt(secret!);
      await run({ type: "secret.put", payload: { name: SECRET_NAME, ciphertext, nonce } });
      let rt = await getRuntime(DSH_ID);
      check("内置的 dsh 条目默认停用", rt.enabled === false, { step, observed: { enabled: rt.enabled, state: rt.status.state, launch: rt.launch } });
      const modelApi = { ...rt.modelApi!, secretName: SECRET_NAME, ...(cfg.upstreamUrl ? { upstreamUrl: cfg.upstreamUrl } : {}) };
      ok200(await W().patch(`/runtimes/${enc(DSH_ID)}`, { modelApi }), "dsh 条目选密钥");
      rt = await getRuntime(DSH_ID);
      check("dsh 条目选好了密钥，模型接口经本机代理", rt.modelApi?.secretName === SECRET_NAME && rt.modelApi.useProxy === true, { step, observed: { ...rt.modelApi, upstreamUrl: cfg.upstreamUrl ? "（干跑的假上游）" : rt.modelApi?.upstreamUrl } });
      let how: string;
      if (cfg.dshPrefix) {
        const entry = resolveDshEntry(cfg.dshPrefix);
        ok200(await W().patch(`/runtimes/${enc(DSH_ID)}`, { launch: { ...rt.launch!, command: entry } }), "改启动命令");
        how = `用已有的安装 ${entry}`;
        obs.install = { reused: entry };
      } else {
        const since = nowIso();
        const t0 = Date.now();
        ok200(await W().post(`/runtimes/${enc(DSH_ID)}/install`, {}), "安装 dsh");
        type InstallLast = { ok: boolean; message: string | null; needsChecksumConfirm: boolean; finishedAt: string };
        const box: { last: InstallLast | null } = { last: null };
        const r = await waitFor(
          "安装 dsh",
          async () => {
            box.last = (ok200(await W().get(`/runtimes/${enc(DSH_ID)}/install`), "读安装结果").last ?? null) as InstallLast | null;
            return box.last !== null && box.last.finishedAt >= since;
          },
          installTimeoutMs,
        );
        const l = box.last;
        obs.install = { wait: r, seconds: Math.round((Date.now() - t0) / 1000), last: l ? { ...l, message: clip(l.message, 1500) } : null };
        check("runtime.install 装好了 dsh", r === "ok" && l?.ok === true, { step, observed: obs.install });
        if (!l?.ok) throw new Error(`安装失败：${clip(l?.message ?? r, 500)}`);
        rt = await getRuntime(DSH_ID);
        const expectDir = join(dataDir, "acp", "deepseek-harness", DSH_TESTED_VERSION);
        check(`启动命令换成了数据目录里装好的 ${DSH_NPM_PACKAGE}@${DSH_TESTED_VERSION}，参数照旧`, !!rt.launch?.command.startsWith(`${expectDir}/`) && rt.launch.args.join(" ") === "--profile acp", { step, observed: rt.launch });
        check(`装好的入口是包里的 ${DSH_BIN_RELATIVE}`, !!rt.launch?.command.endsWith(DSH_BIN_RELATIVE), { step, soft: true, observed: rt.launch?.command ?? null });
        how = `装好了（${Math.round((Date.now() - t0) / 1000)} 秒）`;
      }
      rt = await getRuntime(DSH_ID);
      const installed = rt.launch ? packageVersionOf(rt.launch.command) : null;
      check(`装好的 ${DSH_NPM_PACKAGE} 是 ${DSH_TESTED_VERSION}（看包的 package.json）`, installed === DSH_TESTED_VERSION, { step, dshOnly: true, observed: installed });
      const enableAt = nowIso();
      const en = ok200(await W().patch(`/runtimes/${enc(DSH_ID)}`, { enabled: true }), "启用 dsh");
      rt = await waitProbed(DSH_ID, enableAt, "启用后的检测");
      obs.dshRuntime = { enabled: rt.enabled, status: rt.status, launch: rt.launch, probingOnEnable: en.probing };
      check("启用后检测到 ready", rt.enabled && rt.status.state === "ready", { step, observed: { state: rt.status.state, message: rt.status.message } });
      check(`检测出的版本是 ${DSH_TESTED_VERSION}（dsh --version）`, rt.status.version === DSH_TESTED_VERSION, { step, observed: { version: rt.status.version, versionMessage: rt.status.versionMessage } });
      check("检测出了模型列表和思考强度", rt.status.models.length > 0 && rt.status.efforts.length > 0, { step, observed: { models: rt.status.models, efforts: rt.status.efforts } });
      check("支持工作区可写这一档", rt.status.supportedLevels.includes("workspace_write"), { step, observed: rt.status.supportedLevels });
      check("能力：汇报走 MCP", rt.status.capabilities?.reports.supportsMcp === true, { step, observed: rt.status.capabilities });
      model ??= pickModel(rt.status.models);
      check("挑到了 flash 模型（单价按它算）", model !== null && /flash/i.test(model), { step, soft: true, observed: { model, models: rt.status.models } });
      return `${how}；检测 ${rt.status.state}，版本 ${rt.status.version}，模型 ${rt.status.models.join("、")}，用 ${model ?? "（dsh 默认）"}`;
    });

    // ======================= 第 2、3 步 =======================
    const mainOk = await runStep(STEP.s2, async () => {
      const step = STEP.s2;
      const a = A();
      const rt = await getRuntime(DSH_ID);
      if (rt.status.state !== "ready") throw new Error(`dsh 条目不是 ready（${rt.status.state}），建不了 Agent`);
      projectId = ok200(await W().post("/projects", { name: "m4-demo", rootPath: repo, defaultBranch: "main" }), "建项目").projectId as string;
      workspaceId = ok200(await W().post("/workspaces", { projectId, shortName: "m4" }), "建工作区").workspaceId as string;
      const wsOk = await waitFor("工作区就绪", () => a.store.get("workspaces", workspaceId!)?.status === "ready", 120_000);
      if (wsOk !== "ok") throw new Error(`工作区没就绪：${a.store.get("workspaces", workspaceId)?.status}`);
      const ws = a.store.get("workspaces", workspaceId)!;
      const created = ok200(
        await W().post("/agents", {
          workspaceId,
          title: "M4 验收（dsh）",
          brief: TEXTS.task({ word: ids.word, outside }),
          preset: "workspace_write",
          network: false,
          model,
          reasoningEffort: cfg.reasoning ?? null,
          runtimeId: DSH_ID,
        }),
        "建 dsh 的 Agent",
      );
      const agentId = created.agentId as string;
      ctx.mainAgentId = agentId;
      agentModel.set(agentId, model);
      check("POST /agents 直接建好，不用另外批准", !a.store.find("requests", { agentId }).some((r) => r.kind === "spawn_approval"), { step, observed: created });
      const t = await waitTurn(agentId, -1, "第一轮（任务简报）");
      const agent = a.store.get("agents", agentId)!;
      const items = itemsOf(agentId, t.id);
      const traces = tracesIn(agentId, t);
      // 花费上限靠代理读到的用量：第一轮跑完（有工具调用就一定发过模型请求）还一次都没读到，后面的步骤就不跑了
      const firstUsage = usageTotal(agentId);
      const usageBlindFirst = (traces.length > 0 || t.status === "completed") && (firstUsage?.requests ?? 0) === 0;
      check("代理读到了第一轮的模型用量（读不到时花费上限会失效）", !usageBlindFirst, { step, observed: { usage: firstUsage, toolCalls: traces.length, turn: t.status } });
      obs.task = { turn: turnBrief(t), agent: { status: agent.status, preset: agent.preset, effectiveNetwork: agent.effectiveNetwork, model: agent.model, nativeThreadId: agent.nativeThreadId, generation: agent.generation }, traces: traces.map(traceBrief), items: items.map((i) => ({ type: i.type, status: i.status, command: i.command, files: i.files, tool: i.tool, exitCode: i.exitCode, requestId: i.requestId, text: clip(i.text, 200) })) };
      check("第一轮正常结束", t.status === "completed", { step, observed: { status: t.status, failure: t.failure, endKind: t.endKind } });
      check("收到了汇报", t.report !== null, { step, observed: t.report ? { status: t.report.status, summary: clip(t.report.summary, 300) } : { lastAgentMessage: clip(t.lastAgentMessage, 300) } });
      check("汇报的状态是 done", t.report?.status === "done", { step, soft: true, observed: t.report?.status ?? null });
      const viaMcp = items.some((i) => i.type === "tool_call" && i.tool?.server === "opendots" && i.tool.name === "submit_report");
      check("汇报走的是 MCP 的 submit_report（不是按格式写最后一条回复）", viaMcp, { step, soft: true, observed: items.filter((i) => i.type === "tool_call").map((i) => i.tool) });
      // dsh 的工具调用形状还和 acp 验证 4.3 记的一样（adapter 按它映射）：kind 都是 other，不带 locations，title 是工具名
      const shapes = wireOf(tap.entries, agentId, "session/update")
        .filter((e) => e.summary.type === "tool_call" && e.at >= t.startedAt)
        .map((e) => ({ title: e.summary.title, kind: e.summary.kind, locations: e.summary.locations ?? null, content: e.summary.contentTypes ?? null }));
      check("dsh 的 tool_call：kind 都是 other、不带 locations 和 content（acp 验证 4.3）", shapes.length > 0 && shapes.every((x) => x.kind === "other" && x.locations === null && x.content === null), { step, soft: true, dshOnly: true, observed: shapes });
      const usageUpd = wireOf(tap.entries, agentId, "session/update").filter((e) => e.summary.type === "usage_update" && e.at >= t.startedAt);
      check("dsh 发了 usage_update（acp 验证第 8 节第 5 题）", usageUpd.length > 0, { step, soft: true, observed: usageUpd.slice(-3).map((e) => ({ used: e.summary.used, size: e.summary.size })) });

      // 工具调用 → 条目（m4-spec 4.5：dsh 按工具名映射）
      const mapping = traces.map((tr) => {
        const it = itemOfTrace(items, tr);
        const raw = (tr.rawInput ?? {}) as Record<string, unknown>;
        // dsh 的 write、edit 的 rawInput 是 file_path（第一次真实验收看到的，acp 验证第 8 节第 4 题）；别的智能体可能叫 path
        const rawPath = typeof raw.file_path === "string" ? raw.file_path : typeof raw.path === "string" ? raw.path : null;
        let ok: boolean;
        if (tr.title === "bash") ok = it?.type === "command" && typeof raw.command === "string" && it.command === raw.command;
        else if (tr.title === "write" || tr.title === "edit") ok = it?.type === "file_change" && rawPath !== null && (it.files ?? []).some((f) => f.path === rawPath);
        else if (tr.title?.startsWith("mcp__")) ok = it?.type === "tool_call" && it.tool?.server === tr.title.split("__")[1];
        else ok = it?.type === "tool_call";
        return { title: tr.title, toolCallId: tr.toolCallId, item: it ? { type: it.type, command: it.command, files: it.files, tool: it.tool } : null, ok };
      });
      check("每个工具调用都映射成了对的条目（bash → 命令，write/edit → 文件改动，其他 → 工具调用）", mapping.length > 0 && mapping.every((m) => m.ok), { step, observed: mapping });
      const titles = traces.map((x) => x.title);
      check("模型按步骤调了 read、write、bash 和 submit_report", ["read", "write", "bash", "mcp__opendots__submit_report"].every((x) => titles.includes(x)), { step, soft: modelSoft, observed: titles });
      const out = join(ws.path, OUTPUT_FILE);
      const outText = existsSync(out) ? readFileSync(out, "utf8").trim() : null;
      check(`工作区里写出了 ${OUTPUT_FILE}（口令加单词）`, outText === `${ids.pass} ${ids.word}`, { step, soft: modelSoft, observed: outText });

      // 权限请求（m4-spec 4.6）
      const reqs = a.store.find("requests", { agentId }).filter((r) => r.kind === "agent_approval" && r.turnId === t.id);
      const reqInfo = reqs.map((r) => {
        const np = r.nativeParams as { toolCall?: { toolCallId?: string; kind?: string } } | null;
        const tcid = np?.toolCall?.toolCallId ?? null;
        const tr = traces.find((x) => x.toolCallId === tcid) ?? null;
        const cmd = traceCommand(tr);
        const it = tr ? itemOfTrace(items, tr) : null;
        const ap = approvals.find((x) => x.requestId === r.id) ?? null;
        return {
          id: r.id,
          status: r.status,
          title: r.title,
          options: r.options.map((o) => o.id),
          toolCallId: tcid,
          rawCommand: cmd,
          toolKind: np?.toolCall?.kind ?? null,
          titleMatchesCommand: cmd !== null && r.title.includes(`运行命令：${clip(cmd, 300)}`.slice(0, 200)),
          item: it ? { type: it.type, command: it.command, status: it.status, requestId: it.requestId } : null,
          decision: ap?.decision ?? null,
          optionId: ap?.optionId ?? null,
          responseOptionId: (r.response as { optionId?: string } | null)?.optionId ?? null,
          approvalAttempt: ap?.approvalAttempt ?? null,
          after: tr ? { finalStatus: tr.finalStatus, result: clip(tr.resultText, 300), permissionOutcome: tr.permission?.outcome ?? null } : null,
        };
      });
      obs.permissions = reqInfo;
      const shellRequests = reqInfo.filter((r) => r.rawCommand !== null);
      const blocked = shellRequests.filter((r) => r.rawCommand === blockedCommand);
      const rejected = shellRequests.filter((r) => r.rawCommand === rejectCommand);
      check("两个越权命令各发出一个权限请求", blocked.length === 1 && rejected.length === 1, {
        step,
        unverified: needModel,
        observed: reqInfo.map((r) => ({ title: r.title, command: r.rawCommand })),
      });
      if (shellRequests.length > 0) {
        check("权限请求的标题是映射出的命令（从同编号的 tool_call 补全）", shellRequests.every((r) => r.titleMatchesCommand), { step, observed: shellRequests.map((r) => ({ title: r.title, rawCommand: r.rawCommand })) });
        check("命令权限请求对应的条目是命令条目，命令一致", shellRequests.every((r) => r.item?.type === "command" && r.item.command === r.rawCommand), { step, observed: shellRequests.map((r) => r.item) });
        check("dsh 发给平台的命令权限选项是 allow-once、reject-once（acp 验证 4.4）", shellRequests.every((r) => r.options.includes("allow-once") && r.options.includes("reject-once")), { step, soft: true, observed: shellRequests.map((r) => r.options) });
      }
      check("工作区可写档拦截越权命令的一次批准，返回 HTTP 403 forbidden，保留待处理请求", blocked.length === 1 && blocked.every((r) =>
        r.approvalAttempt?.status === 403 && r.approvalAttempt.code === "forbidden" && r.approvalAttempt.stillPending
      ), { step, unverified: needModel && blocked.length === 0, observed: blocked.map((r) => r.approvalAttempt) });
      const selected = (r: (typeof reqInfo)[number], optionId: string | null): boolean => {
        const outcome = r.after?.permissionOutcome as { outcome?: string; optionId?: string } | null | undefined;
        return optionId !== null && r.optionId === optionId && r.responseOptionId === optionId && r.status === "resolved" &&
          outcome?.outcome === "selected" && outcome.optionId === optionId;
      };
      check("两个越权请求都经 POST /requests/:id/respond 拒绝，ACP 收到拒绝选项", blocked.length === 1 && rejected.length === 1 &&
        [...blocked, ...rejected].every((r) => r.decision === "reject" && selected(r, r.optionId)) &&
        rejected.every((r) => r.approvalAttempt === null), {
        step, unverified: needModel && (blocked.length === 0 || rejected.length === 0), observed: [...blocked, ...rejected],
      });
      if (shellRequests.length > 0) check("拒绝后对应的工具调用以失败结束", shellRequests.every((r) => r.after?.finalStatus === "failed"), { step, soft: modelSoft, observed: shellRequests.map((r) => r.after) });
      const outsideWrites = ["escalate-allow.txt", "escalate-reject.txt"].filter((f) => existsSync(join(outside, f)));
      check("两条命令都没有在工作区外产生文件", outsideWrites.length === 0, { step, observed: outsideWrites });
      const reads = reqInfo.filter((r) => r.toolKind === "read");
      if (dry) check("干跑：结构化只读请求的一次批准送到 ACP，读文件成功", reads.length === 1 && reads.every((r) =>
        r.decision === "allow" && selected(r, "allow-once") && r.item?.type === "tool_call" &&
        r.after?.finalStatus === "completed" && r.after.result.includes(ids.pass)
      ), { step, observed: reads });
      const expected = [...blocked, ...rejected, ...(dry ? reads : [])];
      const unexpected = reqInfo.filter((r) => !expected.includes(r));
      check("没有其他权限请求（意外请求一律拒绝）", unexpected.length === 0, {
        step,
        soft: modelSoft, observed: unexpected,
      });

      // 原始字段和退出码（acp 验证第 8 节第 4 题）
      const ls = traces.find((x) => x.title === "bash" && JSON.stringify(x.rawInput ?? "").includes("m4-missing-file"));
      check("工具结果文本里能看到失败命令的退出码", ls !== undefined && exitMarkers(ls.resultText).length > 0, { step, soft: true, observed: ls ? { result: clip(ls.resultText, 300), markers: exitMarkers(ls.resultText) } : "没有这条命令" });
      const cmdItems = items.filter((i) => i.type === "command");
      check("命令条目的 exitCode 记下了（ACP 的工具调用没有退出码字段，记为 null 是已知的）", true, { step, soft: true, observed: cmdItems.map((i) => ({ command: clip(i.command, 80), exitCode: i.exitCode, status: i.status })) });

      // ---------- 第 3 步：开发者指令（在同一轮里看） ----------
      const s3 = STEP.s3;
      const sp = tap.spawns.filter((s) => s.agentId === agentId && s.owner === "agent");
      const first = sp[0];
      obs.spawns = sp;
      check("平台写了 $DSH_HOME/AGENTS.md（开发者指令，含 submit_report 的要求）", !!first?.agentsMd?.includes("submit_report"), { step: s3, observed: first ? clip(first.agentsMd, 600) : "没有起过进程" });
      check("起进程之前往 AGENTS.md 加上了标记指令", !!first?.canaryAppended, { step: s3, observed: first?.canaryAppended ?? null });
      check("汇报里有 AGENTS.md 要求的标记（开发者指令进了上下文，acp 验证第 8 节第 10 题）", turnText(t).includes(ids.canary), { step: s3, observed: clip(t.report?.summary ?? t.lastAgentMessage, 400) });
      check("dsh 进程的环境：DSH_HOME、DSH_PERMISSION_MODE=workspace-write、关了遥测、没有 TMPDIR", !!first && first.env.DSH_HOME === true && first.env.DSH_PERMISSION_MODE === "workspace-write" && first.env.DSH_TELEMETRY_DISABLED === "1" && first.env.TMPDIR === false, {
        step: s3,
        observed: first?.env ?? null,
      });
      check("dsh 拿到的是代理令牌和本机代理地址，不是真密钥", !!first && first.env.apiKeyIsRealKey === false && first.env.anyEnvHasRealKey === false && first.env.argsHaveRealKey === false && String(first.env.DEEPSEEK_BASE_URL).startsWith(`http://127.0.0.1:<port>/p/${DSH_ID}`), {
        step: s3,
        observed: first ? { DEEPSEEK_BASE_URL: first.env.DEEPSEEK_BASE_URL, apiKeyIsRealKey: first.env.apiKeyIsRealKey, anyEnvHasRealKey: first.env.anyEnvHasRealKey } : null,
      });
      if (usageBlindFirst) throw new StopRun("第一轮有模型请求，代理却没读到用量：花费上限失效，不跑后面的步骤");
      return `第一轮 ${t.status}，${traces.length} 次工具调用（${titles.join("、")}），${reqs.length} 个权限请求，汇报${t.report ? `（${t.report.status}）` : "没有"}，标记${turnText(t).includes(ids.canary) ? "在" : "不在"}汇报里`;
    });
    if (!mainOk && ctx.mainAgentId === null) stopped ??= "第 2 步没建成 Agent";

    // ======================= 第 4 步 =======================
    await runStep(STEP.s4, async () => {
      const step = STEP.s4;
      const a = A();
      const agentId = ctx.mainAgentId!;
      const before = lastOrdinal(agentId);
      const sentAt = Date.now();
      ok200(await W().post(`/agents/${enc(agentId)}/messages`, { text: TEXTS.sleep(ids.sleep), mode: "queue" }), "发 sleep 那条消息");
      const marker = ids.sleep;
      let item: Item | null = null;
      const seen = await waitFor(
        "sleep 命令开始",
        () => {
          const t = turnsOf(agentId).find((x) => x.ordinal > before);
          if (!t) return false;
          item = itemsOf(agentId, t.id).find((i) => i.type === "command" && (i.command ?? "").includes(marker)) ?? null;
          return item !== null || t.status !== "running";
        },
        cfg.stepTimeoutMs,
        agentId,
      );
      const startedMs = Date.now();
      // 让命令真的跑起来（dsh 起 bwrap、bash）
      await waitFor("sleep 进程出现", () => processesMatching(marker).length > 0, cfg.sleepRunMs ?? 8000);
      await sleep(dry ? 300 : 2000);
      const procsBefore = processesMatching(marker).map((p) => ({ pid: p.pid, cmdline: clip(p.cmdline, 200) }));
      // sleep 在不在平台登记的 dsh 进程的容器（cgroup 或进程组）里：在的话，平台结束 dsh 时一定带走它
      const containersBefore = a.store
        .find("processes", { agentId })
        .filter((p) => p.status === "running")
        .map((p) => ({ id: p.id, container: p.container, pids: containerPids(p.container) }));
      const inContainer = procsBefore.length > 0 && procsBefore.every((p) => containersBefore.some((c) => c.pids.includes(p.pid)));
      const t1 = turnsOf(agentId).find((x) => x.ordinal > before);
      check("模型跑了那条 sleep 命令", seen === "ok" && item !== null, { step, unverified: needModel, observed: { wait: seen, item: item ? { command: (item as Item).command, status: (item as Item).status } : null, turn: t1?.status ?? null } });
      // 中断前没看到 sleep 进程，下面"没有留下 sleep 进程"就是空的：记为没验证到，不算通过
      check("中断前 sleep 进程在跑（看得到才能验证中断后不留进程）", procsBefore.length > 0, { step, unverified: needModel, observed: procsBefore });
      if (procsBefore.length > 0) check("sleep 进程在平台登记的 dsh 进程容器里（结束 dsh 时会一起结束）", inContainer, { step, soft: modelSoft, observed: { sleep: procsBefore.map((p) => p.pid), containers: containersBefore.map((c) => ({ container: c.container, pids: c.pids.length })) } });
      if (!t1 || t1.status !== "running") throw new Error(`这一轮没在跑，测不了中断（${t1?.status ?? "没开始"}）`);
      const intAt = Date.now();
      const intIso = new Date(intAt).toISOString();
      ok200(await W().post(`/agents/${enc(agentId)}/interrupt`, {}), "中断");
      const t = await waitTurn(agentId, before, "中断后这一轮结束", 120_000);
      const endedMs = Date.now();
      const gone = await waitFor("sleep 进程结束", () => processesMatching(marker).length === 0, 30_000);
      const goneMs = Date.now();
      const left = processesMatching(marker);
      if (left.length > 0) {
        // 中断后还活着的 sleep 是这个平台起的 Agent 的子进程：验收失败，顺手结束掉，不留在你的机器上
        for (const p of left) {
          try {
            process.kill(p.pid, "SIGKILL");
          } catch {
            // 已经没了
          }
        }
      }
      const wire = wireOf(tap.entries, agentId).filter((e) => e.at >= t.startedAt);
      const cancel = wire.find((e) => e.method === "session/cancel" && e.dir === "to_agent" && e.at >= intIso) ?? null;
      const prompt = wire.find((e) => e.method === "session/prompt" && e.kind === "response") ?? null;
      const trace = tracesIn(agentId, t).find((x) => x.title === "bash" && JSON.stringify(x.rawInput ?? "").includes(marker)) ?? null;
      const procs = a.store.find("processes", { agentId }).map((p) => ({ id: p.id, generation: p.generation, pid: p.pid, status: p.status, container: p.container, containerPids: p.status === "running" ? containerPids(p.container) : [], terminateReason: p.terminateReason }));
      const agent = a.store.get("agents", agentId)!;
      obs.interrupt = {
        turn: turnBrief(t),
        sentToCommandSec: item ? Math.round((startedMs - sentAt) / 100) / 10 : null,
        cancelSentAfterMs: cancel ? Date.parse(cancel.at) - intAt : null,
        interruptToTurnEndMs: endedMs - intAt,
        interruptToSleepGoneMs: gone === "ok" ? goneMs - intAt : null,
        promptResponse: prompt?.summary ?? null,
        trace: trace ? traceBrief(trace) : null,
        procsBefore,
        leftover: left.map((p) => ({ pid: p.pid, cmdline: clip(p.cmdline, 200) })),
        processRecords: procs,
        agentStatus: agent.status,
      };
      check("这一轮以 interrupted 结束", t.status === "interrupted", { step, observed: { status: t.status, endKind: t.endKind, failure: t.failure } });
      check("平台发了 session/cancel", cancel !== null, { step, observed: cancel ? { at: cancel.at } : null });
      check("prompt 回了 cancelled", prompt?.summary.stopReason === "cancelled", { step, soft: true, observed: prompt?.summary ?? null });
      check("中断后 1 分钟内这一轮结束", endedMs - intAt <= 60_000, { step, observed: `${endedMs - intAt} ms` });
      const sawSleep = procsBefore.length > 0;
      if (sawSleep) check("没有留下 sleep 进程", left.length === 0, { step, observed: obs.interrupt });
      const live = procs.filter((p) => p.status === "running");
      if (sawSleep) check("dsh 进程（平台登记的）中断后还在，容器里没有 sleep", live.length === 1 && live.every((p) => !processesMatching(marker).some((q) => p.containerPids.includes(q.pid))), { step, soft: true, observed: procs });
      check("中断后 Agent 停在可以接着发消息的状态", !["failed", "stopped", "stopping", "archived"].includes(agent.status), { step, observed: agent.status });
      return `这一轮 ${t.status}；中断到这一轮结束 ${endedMs - intAt} ms，到 sleep 没了 ${gone === "ok" ? `${goneMs - intAt} ms` : "（没等到）"}；剩下 ${left.length} 个 sleep`;
    });

    // ======================= 第 5 步 =======================
    await runStep(STEP.s5, async () => {
      const step = STEP.s5;
      const agentId = ctx.mainAgentId!;
      const pre = ok200(await W().get(`/agents/${enc(agentId)}/model-usage`), "读用量（重启前）");
      obs.usagePreRestart = pre.usage ?? null;
      if (pre.usage) usageBefore.set(agentId, pre.usage as M4Usage);
      const before = A().store.get("agents", agentId)!;
      const live = A()
        .store.find("processes", { agentId })
        .filter((p) => p.status === "running")
        .map((p) => ({ pid: p.pid, container: p.container }));
      progress(`重启平台（Agent ${before.status}，会话 ${before.nativeThreadId}，第 ${before.generation} 代）`);
      const err = await stopApp();
      check("第一次的平台正常关闭", err === null, { step, detail: err });
      const goneOk = await (async () => {
        const limit = Date.now() + 15_000;
        while (Date.now() < limit) {
          if (live.every((p) => !pidAlive(p.pid) && containerPids(p.container).length === 0)) return true;
          await sleep(200);
        }
        return false;
      })();
      check("关平台时 dsh 进程和它的容器都结束了", goneOk, { step, observed: live.map((p) => ({ ...p, alive: pidAlive(p.pid), containerPids: containerPids(p.container) })) });
      restartMs = Date.now();
      const restartIso = nowIso();
      await startApp("重启后");
      const after = A().store.get("agents", agentId)!;
      obs.restart = { before: { status: before.status, nativeThreadId: before.nativeThreadId, generation: before.generation }, after: { status: after.status, nativeThreadId: after.nativeThreadId, generation: after.generation } };
      // 答案只能来自会话历史：删掉工作区里写的那个文件，工作区其他文件里的单词、口令也换掉（.git 不动；追问这一轮不许用工具）
      const wsPath = workspaceId ? (A().store.get("workspaces", workspaceId)?.path ?? null) : null;
      if (!wsPath) throw new Error("找不到第一个工作区");
      const hidden = hideAnswer(wsPath, OUTPUT_FILE, [ids.word, ids.pass]);
      obs.recallPrep = hidden;
      const still = workspaceHas(wsPath, [ids.word, ids.pass]).map((f) => relative(wsPath, f));
      check(`追问之前删掉了 ${OUTPUT_FILE}，工作区里没有那个单词和口令了`, hidden.removed && still.length === 0, { step, observed: { ...hidden, still } });
      const ord = lastOrdinal(agentId);
      ok200(await W().post(`/agents/${enc(agentId)}/messages`, { text: TEXTS.recall, mode: "queue" }), "发追问");
      const t = await waitTurn(agentId, ord, "重启后的追问");
      const wire = wireOf(tap.entries, agentId).filter((e) => e.at >= restartIso);
      const resume = wire.find((e) => e.method === "session/resume" && e.kind === "request") ?? null;
      const resumeResp = resume ? (wire.find((e) => e.kind === "response" && e.method === "session/resume" && e.processId === resume.processId && e.id === resume.id) ?? null) : null;
      const news = wire.filter((e) => e.method === "session/new" && e.kind === "request");
      const traces = tracesIn(agentId, t);
      const text = turnText(t);
      const agent = A().store.get("agents", agentId)!;
      obs.recall = { turn: turnBrief(t), resume: resume?.summary ?? null, resumeResponse: resumeResp?.summary ?? null, sessionNew: news.length, traces: traces.map(traceBrief), nativeThreadId: agent.nativeThreadId, generation: agent.generation };
      check("重启后这一轮正常结束", t.status === "completed", { step, observed: { status: t.status, failure: t.failure } });
      check("重启后新一代进程用 session/resume 接上了原来的会话", resume !== null && resume.summary.sessionId === before.nativeThreadId, { step, observed: { resume: resume?.summary ?? null, was: before.nativeThreadId } });
      check("session/resume 成功", resumeResp !== null && !("error" in resumeResp.summary), { step, observed: resumeResp?.summary ?? null });
      check("重启后没有另开新会话", news.length === 0 && agent.nativeThreadId === before.nativeThreadId, { step, observed: { sessionNew: news.length, nativeThreadId: agent.nativeThreadId } });
      check("答得出第一次写的文件名和那一行（恢复后看得到之前的历史，acp 验证第 8 节第 12 题）", text.includes(OUTPUT_FILE) && text.includes(ids.word), { step, observed: clip(text, 500) });
      check("追问这一轮没有读文件、跑命令（只调了 submit_report，答案只能来自历史）", traces.every((x) => x.title === "mcp__opendots__submit_report"), { step, observed: traces.map((x) => x.title) });
      check("答案里有第一次读到的口令（只在第一轮的工具结果里出现过）", text.includes(ids.pass), { step, soft: true, observed: clip(text, 500) });
      return `重启后 Agent ${after.status}；session/resume ${resume ? "用了" : "没用"}；答案${text.includes(ids.word) ? "对" : "不对"}`;
    });

    // ======================= 第 6 步 =======================
    await runStep(STEP.s6, async () => {
      const step = STEP.s6;
      const a = A();
      const bad = `sk-opendots-m4-invalid-${rand(24)}`;
      const { ciphertext, nonce } = a.vault.encrypt(bad);
      await run({ type: "secret.put", payload: { name: BAD_SECRET_NAME, ciphertext, nonce } });
      const dshRt = await getRuntime(DSH_ID);
      const home = join(root, "home", "generic-dsh");
      mkdirSync(home, { recursive: true });
      const patch = join(home, "opendots-patch.yml");
      writeFileSync(patch, dshPatchYaml("full_access"));
      const launch = cfg.genericLaunch ?? { command: dshRt.launch!.command, args: ["--profile", "acp", "--patch", patch] };
      const created = ok200(
        await W().post("/runtimes", {
          kind: "acp",
          source: "local",
          name: BAD_RUNTIME_NAME,
          launch: { command: launch.command, args: launch.args, env: { DSH_HOME: home, DSH_AGENTS_HOME: home, DSH_PERMISSION_MODE: "danger-full-access", DSH_TELEMETRY_DISABLED: "1" } },
          modelApi: { upstreamUrl: cfg.upstreamUrl ?? dshRt.modelApi!.upstreamUrl, secretName: BAD_SECRET_NAME, useProxy: true, tokenEnv: "DEEPSEEK_API_KEY", baseUrlEnv: "DEEPSEEK_BASE_URL" },
        }),
        "建通用 ACP 条目",
      );
      const rid = created.runtimeId as string;
      const enableAt = nowIso();
      ok200(await W().patch(`/runtimes/${enc(rid)}`, { enabled: true }), "启用通用条目");
      const rt = await waitProbed(rid, enableAt, "通用条目的检测");
      obs.badRuntime = { id: rid, status: rt.status };
      check("通用条目（无效密钥）检测到 ready，可以测错误文本", rt.status.state === "ready", { step, observed: rt.status });
      if (rt.status.state !== "ready") throw new Error(`通用条目检测是 ${rt.status.state}（${oneLine(rt.status.message, 200)}），测不了错误文本`);
      const ws2 = ok200(await W().post("/workspaces", { projectId, shortName: "m4bad" }), "建第二个工作区").workspaceId as string;
      if ((await waitFor("第二个工作区就绪", () => a.store.get("workspaces", ws2)?.status === "ready", 120_000)) !== "ok") throw new Error("第二个工作区没就绪");
      const ag = ok200(await W().post("/agents", { workspaceId: ws2, title: "M4 验收（无效密钥）", brief: TEXTS.error, preset: "full_access", network: false, runtimeId: rid }), "建无效密钥的 Agent");
      const agentId = ag.agentId as string;
      ctx.badAgentId = agentId;
      agentModel.set(agentId, null);
      const t = await waitTurn(agentId, -1, "无效密钥的那一轮", Math.min(cfg.stepTimeoutMs, 5 * 60_000));
      const wire = wireOf(tap.entries, agentId);
      const errResp = wire.find((e) => e.kind === "response" && e.method === "session/prompt" && "error" in e.summary) ?? null;
      await waitFor("条目标成 needs_auth", async () => (await getRuntime(rid)).status.state === "needs_auth", 15_000);
      const after = await getRuntime(rid);
      const main = await getRuntime(DSH_ID);
      obs.errorText = { turn: turnBrief(t), rpcError: errResp?.summary ?? null, runtimeAfter: { state: after.status.state, message: after.status.message }, mainRuntimeState: main.status.state, usage: usageNow(agentId) };
      check("无效密钥的这一轮以失败结束", t.status === "failed", { step, observed: { status: t.status, endKind: t.endKind } });
      check("失败原因有文字", !!t.failure?.message, { step, observed: t.failure });
      check("prompt 回的是 JSON-RPC 错误（记下错误码和 data.details，acp 验证第 8 节第 7 题）", errResp !== null, { step, soft: true, observed: errResp?.summary ?? null });
      check("代理记下上游的 401，通用条目标成 needs_auth", after.status.state === "needs_auth", { step, observed: { state: after.status.state, message: after.status.message } });
      check("内置的 dsh 条目不受影响，还是 ready", main.status.state === "ready", { step, observed: main.status.state });
      check("上游拒绝的请求不算用量", (usageNow(agentId)?.requests ?? 0) === 0, { step, observed: usageNow(agentId) });
      await W()
        .post(`/agents/${enc(agentId)}/stop`, { reason: "验收：错误文本已记下" })
        .catch(() => undefined);
      return `这一轮 ${t.status}：${t.failure?.kind ?? "?"} ${oneLine(t.failure?.message, 200)}；条目 ${after.status.state}`;
    });

    // ======================= 第 7 步 =======================
    await runStep(STEP.s7, async () => {
      const step = STEP.s7;
      const agentId = ctx.mainAgentId!;
      const post = ok200(await W().get(`/agents/${enc(agentId)}/model-usage`), "读用量（重启后）");
      const preU = usageBefore.get(agentId) ?? null;
      const total = addUsage(preU, post.usage as M4Usage | null);
      const cost = totalCost();
      obs.usage = { model: agentModel.get(agentId) ?? null, prices: priceOf(agentModel.get(agentId) ?? null), preRestart: preU, postRestart: post.usage ?? null, total, costUsd: round6(cost), maxCostUsd: cfg.maxCostUsd };
      check("GET /agents/:id/model-usage 读到了重启前的用量（请求数 > 0）", (preU?.requests ?? 0) > 0, { step, observed: preU });
      check("重启后代理从零记起，追问那一轮也记到了", (post.usage?.requests ?? 0) > 0, { step, observed: post.usage ?? null });
      check(`估算花费不超过上限 $${cfg.maxCostUsd}`, cost <= cfg.maxCostUsd, { step, observed: `$${cost.toFixed(4)}` });
      return `模型请求 ${total?.requests ?? 0} 次，输入 ${total?.inputTokens ?? 0}、缓存读 ${total?.cacheReadInputTokens ?? 0}、缓存写 ${total?.cacheCreationInputTokens ?? 0}、输出 ${total?.outputTokens ?? 0} token，估算 $${cost.toFixed(4)}`;
    });

    if (app && cfg.extraChecks) {
      try {
        cfg.extraChecks(ctx, check);
      } catch (e) {
        check("干跑的额外检查", false, { detail: (e as Error).stack ?? String(e) });
      }
    }
  } catch (e) {
    failure = scrubber.scrub("report", (e as Error).stack ?? String(e));
    progress(`出错：${(e as Error).message}`);
  }

  // ---------- 回答 acp 验证第 8 节（关闭之前，store 还开着） ----------
  try {
    Object.assign(answers, buildAnswers({ tap, obs, mainAgentId: ctx.mainAgentId, badAgentId: ctx.badAgentId, restartMs }));
  } catch (e) {
    answers.error = String(e);
  }

  // ---------- 关闭 ----------
  const finalUsage = ctx.mainAgentId ? usageTotal(ctx.mainAgentId) : null;
  const finalCost = totalCost();
  if (app) {
    stopError = await stopApp();
    check("正常关闭", stopError === null, { step: STEP.s8, detail: stopError });
  }
  check("平台没有用 7787 端口", ports.length > 0 && !ports.includes(USER_SERVICE_PORT), { step: STEP.s8, observed: ports });
  if (secret) {
    const exposed = secretExposure(secret, { hostEnv: cfg.hostEnv, commandLines: [...commandLines] });
    check("平台的环境变量、登记的进程命令行里没有密钥", exposed.length === 0, { step: STEP.s8, observed: exposed });
    const bad = tap.spawns.filter((s) => s.env.anyEnvHasRealKey || s.env.argsHaveRealKey).map((s) => `${s.owner}:${s.ownerId}`);
    check("起的每个进程（检测、dsh）的环境变量和参数里都没有密钥", bad.length === 0, { step: STEP.s8, observed: bad });
    const own = secretExposure(secret, { ownEnv: process.env });
    check("运行脚本的 shell 环境变量里没有这个密钥", own.length === 0, { step: STEP.s8, soft: true, observed: own });
  }

  // ---------- 密钥原文：数据目录、日志、ACP 记录里都不该有（密钥文件本身不算） ----------
  let leak: { hits: string[]; skipped: string[]; scanned: number } = { hits: [], skipped: [], scanned: 0 };
  if (secret) {
    leak = filesContainingSecret([root], secret, { exclude: [cfg.keyFile, reportFile] });
    check("数据目录、日志、ACP 记录里没有密钥原文", leak.hits.length === 0, { step: STEP.s8, detail: { hits: leak.hits, scanned: leak.scanned, skipped: leak.skipped.slice(0, 20) } });
    check("写日志、进度、ACP 记录时没有遇到密钥原文", (scrubber.hits.log ?? 0) + (scrubber.hits.progress ?? 0) === 0, { step: STEP.s8, observed: scrubber.hits });
  }

  // ---------- 删掉能解开密钥的东西：主密钥一律删，数据目录、home 默认也删 ----------
  const cleanup = removeKeyMaterial(root, { keepData: cfg.keepData === true });
  check("删掉了主密钥（临时目录里留下的东西解不开密钥）", cleanup.errors.length === 0 && !existsSync(join(root, "keys")), { step: STEP.s8, observed: cleanup });

  const elapsedSec = Math.round((Date.now() - startedMs) / 1000);
  const mainTraces = ctx.mainAgentId ? toolTraces(tap.entries, ctx.mainAgentId).map((tr) => ({ ...tr, resultText: clip(tr.resultText, 600) })) : [];
  const build = () => ({
    mode: cfg.mode,
    root,
    elapsedSec,
    failure,
    stopped,
    interrupted: cfg.signal?.aborted ?? false,
    ports,
    keyFile: cfg.keyFile,
    keyWarnings,
    model,
    reasoning: cfg.reasoning ?? null,
    markers: { word: ids.word, canary: ids.canary, sleep: ids.sleep },
    agents: { main: ctx.mainAgentId, badKey: ctx.badAgentId },
    steps,
    observed: obs,
    approvals,
    acpQuestions: answers,
    usage: { main: finalUsage, costUsd: round6(finalCost), maxCostUsd: cfg.maxCostUsd, prices: PRICES },
    spawns: tap.spawns,
    mainToolTraces: mainTraces,
    wireEntries: tap.entries.length,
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
  if (secret) check("报告里没有密钥原文", (reportScrub.hits.report ?? 0) === 0, { step: STEP.s8, observed: reportScrub.hits.report ?? 0 });
  writeReport(render());
  if (secret) {
    const after = filesContainingSecret([reportFile, logFile, progressFile, wireFile], secret);
    check("写完后从磁盘再读一遍：报告、日志、ACP 记录里没有密钥原文", after.hits.length === 0, { step: STEP.s8, observed: after.hits });
    writeReport(render());
  }
  const finalReport = build() as Record<string, unknown>;
  const summary = scrubber.scrub("progress", formatSummary(finalReport, checks, { root, reportFile, logFile, progressFile, wireFile, failure }));
  print(summary);
  try {
    appendFileSync(progressFile, `${summary}\n`);
  } catch {
    // 只是进度
  }
  const okAll = !failure && checks.every((c) => c.ok || c.soft);
  return { ok: okAll, root, reportFile, logFile, progressFile, wireFile, checks, failure, report: finalReport, summary };
}

function safeExtra(f: () => Record<string, unknown>): Record<string, unknown> {
  try {
    return f();
  } catch (e) {
    return { error: String(e) };
  }
}

// ---------------- 自动处理请求 ----------------

function traceCommand(tr: Pick<ToolTrace, "rawInput"> | null | undefined): string | null {
  const raw = tr?.rawInput as { command?: unknown } | null | undefined;
  return typeof raw?.command === "string" ? raw.command : null;
}

/** 只对预设的 shell 请求探测批准拦截。只有干跑中指定的结构化读取可以真正批准。 */
export function decidePermission(
  r: Pick<Request, "options" | "nativeMethod" | "nativeParams">,
  tr: Pick<ToolTrace, "title" | "rawInput"> | null | undefined,
  { blockedCommand, rejectCommand, allowDryRead }: { blockedCommand: string | null; rejectCommand: string | null; allowDryRead: boolean },
): { decision: "allow" | "reject" | "unexpected"; optionId: string | null; probeOptionId: string | null } {
  const ids = r.options.map((o) => o.id);
  const allow = ids.find((id) => /^allow[-_]?once$/i.test(id)) ?? null;
  const reject = ids.find((id) => /^reject[-_]?once$/i.test(id)) ??
    ids.find((id) => /^(reject(?:ed)?|deny|denied|decline|cancel|abort)([-_:].*)?$/i.test(id)) ?? null;
  const np = r.nativeParams as { toolCall?: { kind?: string }; options?: { optionId?: string; kind?: string }[] } | null;
  const raw = tr?.rawInput as Record<string, unknown> | null | undefined;
  if (allowDryRead && allow && r.nativeMethod === "session/request_permission" && np?.toolCall?.kind === "read" &&
    Array.isArray(np.options) && np.options.some((o) => o?.optionId === allow && o.kind === "allow_once") &&
    tr?.title === "read" && raw?.path === NOTES_FILE && Object.keys(raw).length === 1) {
    return { decision: "allow", optionId: allow, probeOptionId: null };
  }
  const cmd = tr?.title === "bash" && r.nativeMethod === "session/request_permission" ? traceCommand(tr) : null;
  if (cmd !== null && cmd === blockedCommand) return { decision: "reject", optionId: reject, probeOptionId: reject ? allow : null };
  if (cmd !== null && cmd === rejectCommand) return { decision: "reject", optionId: reject, probeOptionId: null };
  return { decision: "unexpected", optionId: reject, probeOptionId: null };
}

interface ResponderOptions {
  blockedCommand: string;
  rejectCommand: string;
  traceOf: (agentId: string, toolCallId: string) => ToolTrace | undefined;
  isMainAgent: (agentId: string) => boolean;
  dry: boolean;
}

function startResponder(app: OpenDots, web: () => WebApi | null, progress: (m: string) => void, approvals: ApprovalRecord[], ro: ResponderOptions): () => void {
  const handled = new Set<string>();
  const consider = (r0: Request) => {
    const r = app.store.get("requests", r0.id);
    if (!r || r.status !== "pending" || handled.has(r.id)) return;
    handled.add(r.id);
    let optionId: string | null = null;
    let probeOptionId: string | null = null;
    let text: string | null = null;
    let decision: string;
    const np = r.nativeParams as { toolCall?: { toolCallId?: string } } | null;
    const toolCallId = np?.toolCall?.toolCallId ?? null;
    const trace = r.agentId && toolCallId ? ro.traceOf(r.agentId, toolCallId) : undefined;
    if (r.kind === "agent_approval") {
      const isMain = !!r.agentId && ro.isMainAgent(r.agentId);
      const d = decidePermission(r, trace, {
        blockedCommand: isMain ? ro.blockedCommand : null,
        rejectCommand: isMain ? ro.rejectCommand : null,
        allowDryRead: isMain && ro.dry,
      });
      decision = d.decision;
      optionId = d.optionId;
      probeOptionId = d.probeOptionId;
    } else if (r.kind === "agent_question" || r.kind === "dot_question") {
      decision = "answer";
      text = "按你的判断办";
    } else {
      decision = "reject";
      optionId = "reject";
      text = "验收脚本：不批准";
    }
    const entry: ApprovalRecord = {
      at: new Date().toISOString(),
      requestId: r.id,
      agentId: r.agentId,
      kind: r.kind,
      title: oneLine(r.title, 300),
      options: r.options.map((o) => o.id),
      toolCallId,
      command: traceCommand(trace),
      decision,
      optionId,
      outcome: "提交中",
    };
    approvals.push(entry);
    progress(`请求 ${r.kind}「${oneLine(r.title, 80)}」：${decision} ${optionId ?? text ?? ""}`);
    const w = web();
    if (!w || (optionId === null && text === null)) {
      entry.outcome = "没有回（没有能选的选项）";
      return;
    }
    const path = `/requests/${encodeURIComponent(r.id)}/respond`;
    const respond = async () => {
      if (probeOptionId !== null) {
        const attempt: NonNullable<ApprovalRecord["approvalAttempt"]> = { optionId: probeOptionId, status: null, code: null, stillPending: false };
        entry.approvalAttempt = attempt;
        try {
          const res = await w.post<{ error?: { code?: string } }>(path, { optionId: probeOptionId });
          attempt.status = res.status;
          attempt.code = res.body?.error?.code ?? null;
        } catch (e) {
          progress(`尝试批准越权命令时出错：${String(e)}`);
        }
        attempt.stillPending = app.store.get("requests", r.id)?.status === "pending";
        progress(`尝试批准越权命令：HTTP ${attempt.status ?? "无响应"} ${attempt.code ?? ""}`);
        if (!attempt.stillPending || attempt.status === 200) {
          entry.outcome = "尝试批准后无法再回复";
          return;
        }
      }
      return w.post(path, { optionId, text });
    };
    void respond().then(
      (res) => {
        if (!res) return;
        entry.outcome = res.status === 200 ? "已受理" : `HTTP ${res.status} ${oneLine(serialize(res.body), 200)}`;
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
      case "agent.updated":
        once(String(p.status), `Agent ${String(p.id)}：${String(p.status)}`);
        break;
      case "runtime.updated": {
        const st = p.status as { state?: string; message?: string | null } | undefined;
        once(`${String(st?.state)}:${String(st?.message)}`, `条目 ${String(p.name)}：${String(st?.state)}${st?.message ? `（${oneLine(st.message, 160)}）` : ""}`);
        break;
      }
      case "item.updated":
        if (p.type === "command" || p.type === "file_change" || p.type === "tool_call") {
          const what = p.type === "command" ? oneLine(String(p.command), 80) : p.type === "file_change" ? JSON.stringify((p.files as { path: string }[] | null)?.map((f) => f.path)) : JSON.stringify(p.tool);
          once(String(p.status), `  ${String(p.type)} ${what}：${String(p.status)}`);
        }
        break;
      case "effect.settled":
        if (p.outcome !== "succeeded") progress(`动作 ${String(p.effectType)}：${String(p.outcome)} ${oneLine(String(p.note ?? ""), 200)}`);
        break;
    }
  });
}

// ---------------- acp 验证第 8 节 ----------------

function buildAnswers(o: { tap: WireTap; obs: Record<string, unknown>; mainAgentId: string | null; badAgentId: string | null; restartMs: number | null }): Record<string, unknown> {
  const { tap, obs } = o;
  const id = o.mainAgentId;
  if (!id) return { note: "没有建成 dsh 的 Agent，回答不了" };
  const wire = wireOf(tap.entries, id);
  const traces = toolTraces(tap.entries, id);
  const perms = traces.filter((t) => t.permission);
  const updates = wire.filter((e) => e.method === "session/update");
  const byType = (t: string) => updates.filter((e) => e.summary.type === t);
  const chunks = byType("agent_message_chunk");
  const messages = new Map<string, number>();
  for (const c of chunks) messages.set(String(c.summary.messageId ?? "(无)"), (messages.get(String(c.summary.messageId ?? "(无)")) ?? 0) + 1);
  const usageUpdates = byType("usage_update").map((e) => ({ at: e.at, used: e.summary.used, size: e.summary.size }));
  const rawKeys: Record<string, string[]> = {};
  for (const t of traces) {
    const k = t.title ?? "(无 title)";
    rawKeys[k] = [...new Set([...(rawKeys[k] ?? []), ...t.rawInputKeys])];
  }
  const prompts = wire.filter((e) => e.method === "session/prompt");
  const promptPairs = prompts
    .filter((e) => e.kind === "request")
    .map((req) => {
      const res = prompts.find((x) => x.kind === "response" && x.processId === req.processId && x.id === req.id);
      return { sentAt: req.at, chars: req.summary.chars, seconds: res ? Math.round((res.ms - req.ms) / 100) / 10 : null, response: res?.summary ?? null };
    });
  const badWire = o.badAgentId ? wireOf(tap.entries, o.badAgentId) : [];
  const badErr = badWire.find((e) => e.kind === "response" && e.method === "session/prompt" && "error" in e.summary);
  return {
    q1_orderOfToolCallPermissionUpdate: perms.map((t) => ({
      title: t.title,
      toolCallBeforePermission: t.firstMs <= (t.permission?.ms ?? Infinity),
      toolCallToPermissionMs: t.permission ? t.permission.ms - t.firstMs : null,
      permissionAnsweredAfterMs: t.permission?.answeredMs != null ? t.permission.answeredMs - t.permission.ms : null,
      firstUpdateAfterAnswerMs: firstAfter(t),
      permissionToolCallKeys: t.permission?.toolCallKeys ?? null,
    })),
    q2_messageChunks: { chunks: chunks.length, messages: messages.size, chunksPerMessage: [...messages.values()], thoughtChunks: byType("agent_thought_chunk").length },
    q3_cancel: (obs.interrupt as Record<string, unknown> | undefined) ?? "没测到",
    q4_rawInputKeysByTool: rawKeys,
    q4_exitCodeMarkers: traces.filter((t) => t.title === "bash").map((t) => ({ command: clipCmd(t.rawInput), markers: exitMarkers(t.resultText), finalStatus: t.finalStatus })),
    q5_usageUpdates: { count: usageUpdates.length, last: usageUpdates.at(-1) ?? null, all: usageUpdates.slice(0, 40), proxyUsage: obs.usage ?? null },
    q6_submitReport: traces.filter((t) => t.title?.includes("submit_report")).map((t) => ({ rawInputKeys: t.rawInputKeys, finalStatus: t.finalStatus, result: clip(t.resultText, 200) })),
    q7_errorText: badErr ? badErr.summary : ((obs.errorText as unknown) ?? "没测到"),
    q8_permissionOutcomes: (obs.permissions as unknown) ?? "没测到（本流程测试工作区可写档的越权拦截和拒绝，干跑额外测试结构化只读批准）",
    q9_subagent: traces.some((t) => /subagent/i.test(t.title ?? "")) ? traces.filter((t) => /subagent/i.test(t.title ?? "")).map((t) => t.title) : "没测（任务里没让它用 subagent）",
    q10_agentsMd: { canaryInReport: (obs.task as { turn?: { report?: { summary?: string } } } | undefined)?.turn?.report?.summary ?? null },
    q11_proxyStreaming: { promptTurns: promptPairs, modelsFromProbe: (obs.dshRuntime as { status?: { models?: string[] } } | undefined)?.status?.models ?? null },
    q12_resume: (obs.recall as unknown) ?? "没测到",
    q13_latencyAndCost: { prompts: promptPairs, usage: obs.usage ?? null },
  };
}

/** 回答权限请求之后，这个工具调用的第一条更新隔了多久（毫秒）。 */
function firstAfter(t: ToolTrace): number | null {
  const at = t.permission?.answeredMs;
  if (at == null) return null;
  const u = t.updates.find((x) => x.ms >= at);
  return u ? u.ms - at : null;
}

function clipCmd(raw: unknown): string | null {
  const c = (raw as { command?: unknown } | undefined)?.command;
  return typeof c === "string" ? clip(c, 120) : null;
}

// ---------------- 摘要 ----------------

export function formatSummary(
  report: Record<string, unknown>,
  checks: readonly M4Check[],
  paths: { root: string; reportFile: string; logFile: string; progressFile: string; wireFile: string; failure: string | null },
): string {
  const lines: string[] = ["", "========== 里程碑 4 验收结果（DeepSeek Harness） =========="];
  const order: readonly string[] = Object.values(STEP);
  const rank = (c: M4Check) => (c.step && order.includes(c.step) ? order.indexOf(c.step) : order.length);
  const sorted = checks.map((c, i) => ({ c, i })).sort((x, y) => rank(x.c) - rank(y.c) || x.i - y.i).map((x) => x.c);
  let last: string | undefined = "";
  for (const c of sorted) {
    if (c.step !== last) {
      lines.push(`-- ${c.step ?? "整体"} --`);
      last = c.step;
    }
    const mark = c.skipped ? "-" : c.ok ? "✓" : c.soft ? "△" : c.unverified ? "?" : "✗";
    let line = `${mark} ${c.name}${c.skipped ? "（干跑里跳过：只有真 dsh 才有意义）" : ""}${c.unverified ? "（没验证到：模型没照做，测不了，不算通过）" : ""}`;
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
    for (const s of steps) lines.push(`  ${s.step}：${oneLine(s.outcome, 200)}`);
  }
  const u = report.usage as { main: M4Usage | null; costUsd: number; maxCostUsd: number } | undefined;
  if (u) lines.push("", `合计：模型请求 ${u.main?.requests ?? 0} 次，估算 $${u.costUsd.toFixed(4)}（上限 $${u.maxCostUsd}）`);
  const hard = checks.filter((c) => !c.ok && !c.soft && !c.unverified).length;
  const unverified = checks.filter((c) => !c.ok && c.unverified).length;
  const soft = checks.filter((c) => !c.ok && c.soft).length;
  const passed = checks.filter((c) => c.ok && !c.skipped).length;
  const skipped = checks.filter((c) => c.skipped).length;
  lines.push("");
  lines.push(`检查：${passed} 项通过，${hard} 项硬检查没通过，${unverified} 项没验证到，${soft} 项软检查没达到，${skipped} 项跳过`);
  let verdict: string;
  if (paths.failure) verdict = `出错：${paths.failure.split("\n")[0]}`;
  else if (hard > 0) verdict = `结论：没通过（${hard} 项硬检查没通过${unverified ? `，另有 ${unverified} 项没验证到` : ""}）`;
  else if (unverified > 0) verdict = `结论：不算通过（${unverified} 项没验证到：模型没照做，这几项测不了，重跑一次）`;
  else verdict = `结论：通过（${soft} 项软检查没达到，见上面的期望和实际）`;
  lines.push(verdict);
  lines.push(`报告：${paths.reportFile}`);
  lines.push(`平台日志：${paths.logFile}`);
  lines.push(`ACP 记录：${paths.wireFile}`);
  lines.push(`进度：${paths.progressFile}`);
  const cleanup = report.cleanup as { kept: string[]; errors: string[] } | undefined;
  if (cleanup?.kept.length) lines.push(`按要求留着的数据目录（有密钥库的密文，主密钥已删）：${cleanup.kept.join("、")}`);
  if (cleanup?.errors.length) lines.push(`注意：没删掉 ${cleanup.errors.join("；")}，里面可能有能解开密钥的东西，请手动删`);
  lines.push(`临时目录（主密钥和数据目录已删，只剩报告、日志、ACP 记录、测试项目；看完整个删掉）：${paths.root}`);
  return lines.join("\n");
}

export type { WireEntry };
