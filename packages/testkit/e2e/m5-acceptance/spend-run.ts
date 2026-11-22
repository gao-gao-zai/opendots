// SPDX-License-Identifier: GPL-3.0-or-later
// 里程碑 5 真实验收的主流程（m5-spec 12.5 的"花费"、"外部程序令牌"、"密钥库和数据目录"三项，17.4 的 V46、V48）：
// 真的 OpenDots（临时数据目录、临时 HOME、另一个端口，不碰 7787），配置目录（XDG_CONFIG_HOME）也在临时目录的 keys/config 下，
// 主密钥、指针文件、搬家记录、外部程序的令牌文件都在那里，收尾时整个删掉。入口是 e2e/real-m5-spend.ts；干跑见 spend-dry.ts。
// 这里不调用 process.exit，不碰 process 的信号。
//
// 1. 花费（V46）：dsh 的 Agent（DeepSeek 的密钥经平台的模型接口代理）做一小轮。查这一轮的 spend 落了库、来源是 proxy_estimate、
//    代理读到的 message.model 对上了目录里的单价（priceRef 是 catalog:deepseek/…、costUsd 不是 null），GET /costs 算进去了。
// 2. 密钥库（不调模型）：网页上切到口令模式（真跑是默认的 Argon2 参数 64 MiB、3 遍、并行 4），记下耗时；重启平台：锁着、命令回 423；
//    错的口令回 403；对的口令解锁、记下耗时，关口打开；密钥还解得开，spend 还在。
// 3. 搬数据目录（第 10 节，真的 git）：项目仓库、两个 worktree 工作区都在。搬家前先直接开一个 Codex 线程（只 thread/start，
//    不发 turn）；网页上检查、开始搬；照 main.ts 的循环在新目录起新服务（端口不变，交过来的主密钥直接解锁）；查路径改写、
//    worktree、MOVED-TO.json、旧副本的 .git 改名、指针、主密钥、密钥库；dsh 的 Agent 接着做一小步（新会话，带接续说明和搬家说明，
//    原文存进 continuation-notice.txt 给你看）；Codex 线程在新起的 app-server 里带新 cwd 恢复（thread/resume）。
// 4. 外部程序令牌（V48）：网页上建令牌，照令牌页（GET /api-tokens 的 mcpShim）和 pair 打印的命令配对。
//    codex：只用 -c mcp_servers.<名字>.… 配（不跑 codex mcp add，不改 ~/.codex），codex mcp list（不调模型），
//    再跑一次 codex exec（只读沙箱、临时目录、--skip-git-repo-check、--ignore-user-config；真跑走你的 ChatGPT 订阅额度）：
//    列工具、读概况、给测试 Dot（假模型）发一句；查平台看到的是这个令牌（via_client、命令编号）、话到了。
//    claude：只在临时的 HOME、CLAUDE_CONFIG_DIR 里照 pair 打印的命令 mcp add，再 mcp list / get（健康检查），不调模型；
//    跑不了就记为没跑、写明原因。真跑前后各拍一张 CODEX_HOME 的快照：config.toml 的哈希和新增的行、sessions/ 下新的文件。
// 5. 关闭、写报告、删主密钥，查报告、日志、数据目录里没有 DeepSeek 密钥、口令、外部程序令牌、像 JWT 的字符串。
//
// 检查分四种：平台该保证的（硬检查）；要靠模型照做才测得到的（真跑里模型没照做记为"没验证到"，同样不算通过，干跑里是硬检查）；
// 只是提示的（软检查）；这台机器上跑不了的（没跑，写明原因）。
import { appendFileSync, existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { DSH_TESTED_VERSION } from "@opendots/adapter-acp";
import type { Agent, AgentRuntime, AgentTurn, CommandBodyInput, Delivery, Request } from "@opendots/contracts";
import { createOpenDots, createProcessManager, defaultMasterKeyFile, type OpenDots, type OpenDotsOptions } from "@opendots/server";
import { nextStepCommands, readTokenFile } from "../../../server/src/cli/mcp-shim.ts";
import { readMovedTo, readPointer } from "../../../server/src/runtime/data-dir/location.ts";
import { readRecord } from "../../../server/src/runtime/data-dir/records.ts";
import type { DataDirContext } from "../../../server/src/runtime/data-dir/service.ts";
import { masterKeyConfigDir } from "../../../server/src/runtime/master-key.ts";
import { FakeCodex, FauxDotModel, git, makeRepo } from "../../src/index.ts";
import { round6 } from "../m2-acceptance/analyze.ts";
import { readKeyFile, secretExposure, serialize } from "../m2-acceptance/run.ts";
import { USER_SERVICE_PORT } from "../m3-acceptance/web.ts";
import { DSH_ID, SECRET_NAME, addUsage, costOf, pickModel, priceOf, resolveDshEntry, type M4Usage } from "../m4-acceptance/run.ts";
import { WireTap, wireOf } from "../m4-acceptance/wire.ts";
import {
  CLIENT_TOKEN_RE,
  Checks,
  JWT_RE,
  SecretScrubber,
  clip,
  codexMcpOverrides,
  configHasMcpServer,
  diffCodexHome,
  formatSummary,
  oneLine,
  parseMcpAddLine,
  rand,
  removeTempMaterial,
  scanFiles,
  shellWords,
  sleep,
  snapshotCodexHome,
  webSession,
  type CheckFn,
  type CodexHomeDiff,
  type CodexHomeSnapshot,
  type M5Check,
  type WebSession,
} from "./spend-checks.ts";
import { claudeMcp, codexExec, codexMcpList, codexThread, runProcess, type CodexExecResult, type CodexThreadResult } from "./spend-codex.ts";

// ---------------- 常量 ----------------

export const STEP = {
  s1: "第 1 步：花费（V46）——dsh 一小轮，spend 落库、来源、模型名对上目录单价",
  s2: "第 2 步：密钥库切到口令模式，重启、解锁",
  s3: "第 3 步：搬数据目录，在新目录重启，dsh 接着做、Codex 线程带新 cwd 恢复",
  s4: "第 4 步：外部程序令牌（V48）——pair、codex mcp list、codex exec、claude 只看连接",
  s5: "第 5 步：关闭、报告、删主密钥、查秘密",
} as const;

export const TOKEN_NAMES = { codex: "m5-codex", claude: "m5-claude" } as const;

export const TEXTS = {
  spend: "[M5·spend] 这是一次很短的验收，请尽量少用工具：读一下工作区里的 README.md，用一句话说它是做什么的，然后调 submit_report 汇报（status 为 done，summary 就写那一句话）。不要改任何文件，不要跑命令。",
  cont: "[M5·continue] 再读一次工作区里的 README.md，确认你还能读到它，然后调 submit_report 汇报（status 为 done，summary 写一句话：你读到的第一行是什么）。不要改文件，不要跑命令。",
  thread: "[M5·thread] 只回一个字：好。不要调用任何工具。",
  codex: (o: { dotId: string; line: string; server: string }) =>
    `[M5·codex] 这是 OpenDots 的验收测试。请只用名为 ${o.server} 的 MCP 服务的工具，不要运行任何 shell 命令、不要改文件。依次做三件事：` +
    `1. 调 opendots_overview 看概况；2. 调 opendots_dot_send，dotId 是 ${o.dotId}，text 是「${o.line}」（只发「」里的原文，不加别的字）；` +
    "3. 最后用一句话回答：你能用的、名字以 opendots_ 开头的工具有哪些。",
};

/** 真跑的 Argon2id 默认参数（m5-spec 9.3）。 */
export const DEFAULT_KDF = { memoryKiB: 65536, passes: 3, parallelism: 4 } as const;

// ---------------- 配置 ----------------

export interface CodexSetup {
  bin: string;
  /** CODEX_HOME：真跑是你的 ~/.codex（或 OPENDOTS_E2E_CODEX_HOME），干跑是临时目录。 */
  codexHome: string;
  /** 跑 codex 命令（mcp list、exec）的环境：从零拼。 */
  cliEnv: Record<string, string>;
  /** 直接开线程时 app-server 的环境（再经 codexBaseEnv 挑白名单）。 */
  threadBaseEnv: Record<string, string>;
  /** exec 后面固定的参数（--ignore-user-config、模型、干跑的假模型提供方）。 */
  execArgs: string[];
  /** 搬家前开的线程先做一小轮（调一次模型）：没有 turn 的线程 Codex 不写 rollout，搬家后恢复不了。干跑总是做（假模型）。 */
  threadTurn: boolean;
  /** 线程会话的环境变量（干跑：假 Responses 的"密钥"）。 */
  threadSessionEnv?: Record<string, string>;
  execTimeoutMs: number;
  real: boolean;
}

export interface ClaudeSetup {
  bin: string;
  timeoutMs: number;
}

export interface M5SpendConfig {
  mode: "real" | "dry";
  root: string;
  keyFile: string;
  /** 平台的环境（PATH、HOME 指到临时目录、LANG、代理变量）；XDG_CONFIG_HOME 这里补。 */
  hostEnv: Record<string, string>;
  totalTimeoutMs: number;
  stepTimeoutMs: number;
  /** 脚本自己的花费上限（美元）：每一步之前、等待时都查，超过就中断 Agent、不跑后面的步骤。 */
  maxCostUsd: number;
  /** 已有的 dsh 安装（npm --prefix 的目录，或者入口文件）。 */
  dshPrefix: string;
  model?: string | null;
  reasoning?: string | null;
  /** dsh 条目的上游（干跑：本机的假 DeepSeek）；不给用条目自己的。 */
  upstreamUrl?: string | null;
  /** 干跑用的小 Argon2 参数；不给用默认的（真跑）。 */
  kdf?: NonNullable<NonNullable<OpenDotsOptions["vault"]>["kdf"]> | null;
  codex: CodexSetup | { skip: string };
  claude: ClaudeSetup | { skip: string };
  keepData?: boolean;
  app?: Partial<OpenDotsOptions>;
  signal?: AbortSignal;
  scrubber?: SecretScrubber;
  print?: (line: string) => void;
  extraChecks?: (check: CheckFn) => void;
  extraReport?: () => Record<string, unknown>;
}

export interface M5SpendResult {
  ok: boolean;
  root: string;
  reportFile: string;
  logFile: string;
  progressFile: string;
  checks: M5Check[];
  failure: string | null;
  report: Record<string, unknown>;
  summary: string;
}

class StopRun extends Error {}

const BUSY: readonly Agent["status"][] = ["queued", "starting", "running", "finishing", "stopping"];
const nowIso = () => new Date().toISOString();
const enc = encodeURIComponent;

/** 两个花费差不多（相对 1%，或者都很小）。 */
const near = (a: number, b: number) => Math.abs(a - b) <= Math.max(1e-6, 0.01 * Math.max(Math.abs(a), Math.abs(b)));

export async function runM5Spend(cfg: M5SpendConfig): Promise<M5SpendResult> {
  const startedMs = Date.now();
  const deadlineMs = startedMs + cfg.totalTimeoutMs;
  const root = resolve(cfg.root);
  const dry = cfg.mode === "dry";
  const logFile = join(root, "platform.log");
  const progressFile = join(root, "progress.log");
  const reportFile = join(root, "report.json");
  const wireFile = join(root, "acp-wire.jsonl");
  const noticeFile = join(root, "continuation-notice.txt");
  const scrubber = cfg.scrubber ?? new SecretScrubber();
  const print = cfg.print ?? ((l: string) => console.log(l));
  const pollMs = dry ? 100 : 500;
  const needModel = !dry;

  const progress = (msg: string) => {
    const line = scrubber.scrub("progress", `${nowIso().slice(11, 19)} ${msg}`);
    print(line);
    try {
      appendFileSync(progressFile, `${line}\n`);
    } catch {
      // 只是进度
    }
  };
  const log = (level: string, msg: string, data?: unknown) => {
    try {
      appendFileSync(logFile, `${scrubber.scrub("log", `${nowIso()} ${level} ${msg} ${serialize(data)}`)}\n`);
    } catch (e) {
      print(scrubber.scrub("progress", `写平台日志失败：${String(e)}`));
    }
  };

  const C = new Checks((s) => scrubber.scrub("report", s));
  const check = C.check;
  const obs: Record<string, any> = {};
  const timings: Record<string, number | null> = {};
  const steps: { step: string; startedAt: string; endedAt: string | null; outcome: string }[] = [];
  let failure: string | null = null;
  let stopped: string | null = null;
  let secret: string | null = null;
  const ports: number[] = [];
  const exits: string[] = [];
  const commandLines = new Set<string>();

  // ---------- 目录：配置目录在 keys/config 下（主密钥、指针、搬家记录、令牌文件），收尾时 keys/ 整个删掉 ----------
  const home = cfg.hostEnv.HOME ?? join(root, "home");
  const xdg = join(root, "keys", "config");
  const tmpDir = join(root, "tmp");
  for (const d of [home, xdg, tmpDir]) mkdirSync(d, { recursive: true, mode: 0o700 });
  const hostEnv: Record<string, string> = { ...cfg.hostEnv, HOME: home, XDG_CONFIG_HOME: xdg };
  const keyLoc = { env: { XDG_CONFIG_HOME: xdg }, home, platform: process.platform };
  const configDir = masterKeyConfigDir(keyLoc);
  const keyFor = (dataDir: string) => defaultMasterKeyFile(dataDir, keyLoc);
  const ctxFor = (source: DataDirContext["source"]): DataDirContext => ({
    configDir,
    source,
    masterKeyFileFor: keyFor,
    masterKeyFromEnv: false,
    requestExit: (r) => {
      exits.push(r);
      log("warn", "平台请求退出", { reason: r });
    },
  });
  const oldDir = join(root, "data");
  const movedDir = join(root, "data-moved");
  let dataDir = oldDir;
  let masterKeyFile = keyFor(oldDir);

  const tap = new WireTap({ file: wireFile, scrub: (s) => scrubber.scrub("log", s), canaryLine: null, secret: () => secret });
  const faux = new FauxDotModel();
  let app: OpenDots | null = null;
  let web: WebSession | null = null;
  let offs: (() => void)[] = [];
  let port = 0;
  let agentId: string | null = null;
  let model: string | null = cfg.model ?? null;
  let projectId: string | null = null;
  let repo = "";
  let dotId: string | null = null;
  /** 换掉的服务里代理记的用量（代理只在内存里记，重启后从零算）。 */
  let usageBefore: M4Usage | null = null;
  let lastSpendSum = 0;

  const A = (): OpenDots => {
    if (!app) throw new Error("平台没有在跑");
    return app;
  };
  const W = (): WebSession => {
    if (!web) throw new Error("网页没有配对");
    return web;
  };
  const ok200 = (r: { status: number; body: any }, what: string, want = 200): any => {
    if (r.status !== want) throw new Error(`${what}：HTTP ${r.status} ${oneLine(serialize(r.body), 600)}`);
    return r.body;
  };
  /** 命令路由回 { commandId, sequence, result }：取 result。 */
  const res200 = (r: { status: number; body: any }, what: string): any => {
    const b = ok200(r, what);
    return b && typeof b === "object" && "result" in b ? b.result : b;
  };
  const run = async (body: CommandBodyInput): Promise<any> => {
    const out = await A().run("user", body);
    if (out.status === "rejected") throw new Error(`${body.type} 被拒绝：${out.code} ${out.message}`);
    return out.result;
  };

  // ---------- 花费 ----------
  const turnsOf = (id: string): AgentTurn[] => A().store.find("agentTurns", { agentId: id }).sort((x, y) => x.ordinal - y.ordinal);
  const spendSum = (): number => {
    if (!app || !agentId) return lastSpendSum;
    lastSpendSum = turnsOf(agentId).reduce((s, t) => s + (t.spend?.costUsd ?? 0), 0);
    return lastSpendSum;
  };
  const usageTotal = (): M4Usage | null => addUsage(usageBefore, app && agentId ? (app.modelProxy.usageOf(agentId) as M4Usage | null) : null);
  const pricingModel = (): string | null => {
    const recorded = app && agentId ? turnsOf(agentId).find((t) => t.spend?.model)?.spend?.model : undefined;
    return recorded ?? model;
  };
  /** 平台记的（spend）和脚本按单价估的，取大的。 */
  const totalCost = (): number => Math.max(spendSum(), costOf(usageTotal(), pricingModel()));
  const budgetProblem = (): string | null => {
    const c = totalCost();
    return c > cfg.maxCostUsd ? `花费估算 $${c.toFixed(4)} 超过上限 $${cfg.maxCostUsd}` : null;
  };

  // ---------- 等待 ----------
  type Wait = "ok" | "timeout" | "aborted" | "deadline";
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
          .command("POST", `/agents/${enc(watchAgent)}/interrupt`, {})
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
  const waitTurn = async (id: string, afterOrdinal: number, what: string): Promise<AgentTurn> => {
    const r = await waitFor(
      what,
      () => {
        const t = turnsOf(id).find((x) => x.ordinal > afterOrdinal);
        const a = A().store.get("agents", id);
        if (!t || !a) return false;
        if (a.status === "failed" || a.status === "stopped") return t.status !== "running";
        return t.status !== "running" && !BUSY.includes(a.status);
      },
      cfg.stepTimeoutMs,
      id,
    );
    const t = turnsOf(id).find((x) => x.ordinal > afterOrdinal);
    if (r !== "ok") throw new Error(`${what}：${r}（Agent ${A().store.get("agents", id)?.status ?? "?"}，这一轮 ${t?.status ?? "没开始"}）`);
    return t!;
  };
  /** 一轮结束时代理必定再记一次 spend（complete: true），可能比这一轮的状态晚一点到。 */
  const waitSpend = async (turnId: string): Promise<AgentTurn["spend"]> => {
    await waitFor("这一轮的 spend（complete）", () => A().store.get("agentTurns", turnId)?.spend?.complete === true, 30_000);
    return A().store.get("agentTurns", turnId)?.spend ?? null;
  };
  const getRuntime = async (id: string): Promise<AgentRuntime> => ok200(await W().get(`/runtimes/${enc(id)}`), `读条目 ${id}`) as AgentRuntime;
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
  const withTimeout = async <T>(p: Promise<T>, ms: number, what: string): Promise<T> => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([p, new Promise<never>((_, rej) => (timer = setTimeout(() => rej(new Error(`${what}：超过 ${Math.round(ms / 1000)} 秒`)), ms)))]);
    } finally {
      if (timer) clearTimeout(timer);
    }
  };

  // ---------- 平台 ----------
  const startApp = async (label: string, o: { source: DataDirContext["source"]; unlockedKey?: Buffer | null }): Promise<void> => {
    // 第一次用端口 0 让系统直接分配，启动后记下实际端口，之后重启沿用它（先挑空闲端口再绑会被别的进程抢走，EADDRINUSE）。
    if (port === USER_SERVICE_PORT) throw new Error("拿到的端口是 7787，不用");
    const a = createOpenDots({
      dataDir,
      masterKeyFile,
      port,
      hostEnv,
      logger: { info: (m, d) => log("info", m, d), warn: (m, d) => log("warn", m, d), error: (m, d) => log("error", m, d) },
      // 平台自己的 Codex 用假的驱动（不执行 codex）；Codex 线程的核对另外直接开（spend-codex.ts）
      createDriver: (pm) => new FakeCodex({ processManager: pm }),
      // 进程照样由平台的进程管理器起、登记、结束；包一层只是旁听 ACP 的标准输入输出
      processManager: tap.wrap(createProcessManager),
      // 测试 Dot 用假模型（pi 的 faux provider），不调任何真模型
      dot: { resolveModel: faux.resolveModel, streamSimple: faux.streamSimple, retryDelaysMs: [0, 0, 0] },
      dataDirContext: ctxFor(o.source),
      ...(cfg.kdf ? { vault: { kdf: cfg.kdf } } : {}),
      ...(o.unlockedKey ? { unlockedKey: o.unlockedKey } : {}),
      ...cfg.app,
    });
    app = a;
    faux.useDots(() => a.store.find("dots", {}));
    await a.start();
    if (!a.http || !a.pairing) throw new Error("平台的 HTTP 服务没起来");
    if (a.http.port === USER_SERVICE_PORT) throw new Error("平台监听在 7787 上，停下");
    if (port === 0) port = a.http.port;
    ports.push(a.http.port);
    web = await webSession(a.http.port, a.pairing.issue());
    offs.push(startResponder(a, () => web, progress));
    offs.push(watchProgress(a, progress));
    progress(`平台（${label}）在 127.0.0.1:${a.http.port}，数据目录 ${dataDir}，关口 ${a.gate()}`);
  };
  const stopApp = async (): Promise<string | null> => {
    for (const off of offs.splice(0)) off();
    const a = app;
    if (!a) return null;
    for (const p of a.store.find("processes", {})) commandLines.add(p.commandLine);
    spendSum();
    usageBefore = addUsage(usageBefore, agentId ? (a.modelProxy.usageOf(agentId) as M4Usage | null) : null);
    app = null;
    web = null;
    try {
      await a.stop();
      return null;
    } catch (e) {
      return (e as Error).stack ?? String(e);
    }
  };
  const system = async (): Promise<any> => ok200(await W().get("/system"), "读 /system");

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
    const rec = { step, startedAt: nowIso(), endedAt: null as string | null, outcome: "" };
    steps.push(rec);
    progress(`== ${step}（到这里花费估算 $${totalCost().toFixed(4)}）`);
    try {
      rec.outcome = await fn();
      check("跑完了这一步", true, { step });
      progress(`   ${oneLine(rec.outcome, 400)}`);
      return true;
    } catch (e) {
      rec.outcome = `出错：${(e as Error).message}`;
      check("跑完了这一步", false, { step, detail: (e as Error).stack ?? String(e) });
      progress(`   出错：${oneLine((e as Error).message, 600)}`);
      if (e instanceof StopRun) stopped = e.message;
      return false;
    } finally {
      rec.endedAt = nowIso();
    }
  };

  const spendBrief = (s: AgentTurn["spend"]) => (s ? { ...s, costUsd: s.costUsd === null ? null : round6(s.costUsd) } : null);
  const turnBrief = (t: AgentTurn) => ({
    id: t.id,
    ordinal: t.ordinal,
    kind: t.kind,
    status: t.status,
    endKind: t.endKind,
    failure: t.failure,
    report: t.report ? { status: t.report.status, summary: clip(t.report.summary, 600) } : null,
    lastAgentMessage: clip(t.lastAgentMessage, 400),
    toolCalls: t.toolCalls,
    seconds: t.completedAt ? Math.round((Date.parse(t.completedAt) - Date.parse(t.startedAt)) / 100) / 10 : null,
    spend: spendBrief(t.spend),
  });

  // ---------- Codex：快照、线程 ----------
  const codex = "skip" in cfg.codex ? null : cfg.codex;
  const claude = "skip" in cfg.claude ? null : cfg.claude;
  let codexBefore: CodexHomeSnapshot | null = null;
  let codexDiff: CodexHomeDiff | null = null;
  let codexThreadStart: CodexThreadResult | null = null;
  let codexThreadResume: CodexThreadResult | null = null;
  // 入口已经按 codexBaseEnv 挑好（真跑）；干跑另外带假 Responses 的"密钥"（codexBaseEnv 不传它）
  const threadEnv = codex ? codex.threadBaseEnv : {};

  let stopError: string | null = null;
  try {
    // ---------- 密钥：读进来只在内存里，存进密钥库后只用名字 ----------
    try {
      const k = readKeyFile(cfg.keyFile);
      secret = k.key;
      scrubber.add("deepseek_key", k.key);
      for (const w of k.warnings) progress(`提醒：${w}`);
    } catch (e) {
      throw new Error(`密钥文件：${(e as Error).message}`);
    }
    // 口令：四五个词的一句话（m5-spec 9.4 的建议），每次随机；只在请求体里出现
    const passphrase = `m5 验收 ${rand(6)} 湖面 ${rand(6)} 白鹭`;
    scrubber.add("passphrase", passphrase);
    progress(`模式：${dry ? "干跑（假 dsh、假 DeepSeek、假 Responses，不联网；Argon2 用小参数）" : "真实（DeepSeek 的模型经代理，codex exec 走 ChatGPT 订阅额度）"}`);
    progress(`临时目录：${root}`);
    repo = makeRepo(join(root, "project"), { "README.md": "# m5 demo\n\n验收 OpenDots 里程碑 5（花费、搬家、密钥库、外部程序令牌）的小仓库。\n", "NOTES.md": "# 说明\n\n这里没有别的东西。\n" });
    if (codex) {
      codexBefore = snapshotCodexHome(codex.codexHome);
      obs.codexHomeBefore = { dir: codex.codexHome, exists: codexBefore.exists, config: codexBefore.config, topLevel: codexBefore.topLevel.length, sessions: codexBefore.sessions.length };
    }
    await startApp("第一次", { source: "default" });

    // ======================= 第 1 步：花费 =======================
    await runStep(STEP.s1, async () => {
      const step = STEP.s1;
      const a = A();
      const { ciphertext, nonce } = a.vault.encrypt(secret!);
      await run({ type: "secret.put", payload: { name: SECRET_NAME, ciphertext, nonce } });
      let rt = await getRuntime(DSH_ID);
      const modelApi = { ...rt.modelApi!, secretName: SECRET_NAME, ...(cfg.upstreamUrl ? { upstreamUrl: cfg.upstreamUrl } : {}) };
      ok200(await W().command("PATCH", `/runtimes/${enc(DSH_ID)}`, { modelApi }), "dsh 条目选密钥");
      const entry = resolveDshEntry(cfg.dshPrefix);
      ok200(await W().command("PATCH", `/runtimes/${enc(DSH_ID)}`, { launch: { ...rt.launch!, command: entry } }), "改 dsh 的启动命令");
      const enableAt = nowIso();
      ok200(await W().command("PATCH", `/runtimes/${enc(DSH_ID)}`, { enabled: true }), "启用 dsh");
      rt = await waitProbed(DSH_ID, enableAt, "启用后的检测");
      obs.dsh = { entry, version: rt.status.version, models: rt.status.models, useProxy: rt.modelApi?.useProxy ?? null };
      check("dsh 条目检测到 ready，模型接口经本机代理", rt.status.state === "ready" && rt.modelApi?.useProxy === true, { step, expected: "ready、useProxy", observed: { state: rt.status.state, message: rt.status.message, useProxy: rt.modelApi?.useProxy } });
      check(`dsh 的版本是测过的 ${DSH_TESTED_VERSION}`, rt.status.version === DSH_TESTED_VERSION, { step, soft: true, observed: rt.status.version });
      model ??= pickModel(rt.status.models);
      check("挑到了 flash 模型", dry || (model !== null && /flash/i.test(model)), { step, soft: true, observed: { model, models: rt.status.models } });

      projectId = res200(await W().command("POST", "/projects", { name: "m5-demo", rootPath: repo, defaultBranch: "main" }), "建项目").projectId as string;
      const workspaceId = res200(await W().command("POST", "/workspaces", { projectId, shortName: "m5" }), "建工作区").workspaceId as string;
      if ((await waitFor("工作区就绪", () => a.store.get("workspaces", workspaceId)?.status === "ready", 120_000)) !== "ok") throw new Error("工作区没就绪");
      obs.workspace = { id: workspaceId, path: a.store.get("workspaces", workspaceId)!.path };
      const created = res200(
        await W().command("POST", "/agents", { workspaceId, title: "M5 验收（dsh）", brief: TEXTS.spend, preset: "workspace_write", network: false, model, reasoningEffort: cfg.reasoning ?? null, runtimeId: DSH_ID }),
        "建 dsh 的 Agent",
      );
      agentId = created.agentId as string;
      const t = await waitTurn(agentId, -1, "第一轮（任务简报）");
      const spend = await waitSpend(t.id);
      const usage = usageTotal();
      obs.firstTurn = turnBrief(A().store.get("agentTurns", t.id)!);
      obs.proxyUsage1 = usage;
      check("第一轮正常结束", t.status === "completed", { step, observed: { status: t.status, failure: t.failure } });
      check("收到了汇报", t.report !== null, { step, unverified: needModel, observed: t.report ? clip(t.report.summary, 300) : clip(t.lastAgentMessage, 300) });
      check("这一轮记了 spend（agent.spend.record 落库）", spend !== null, { step, expected: "AgentTurn.spend 不是 null", observed: spendBrief(spend) });
      check("spend 的来源是 proxy_estimate（走模型接口代理的外部智能体）", spend?.source === "proxy_estimate", { step, expected: "proxy_estimate", observed: spend?.source ?? null });
      check("spend 是这一轮正常结束时记的（complete: true）", spend?.complete === true, { step, observed: spend?.complete ?? null });
      check("spend 的请求数、token 和代理在内存里记的一样", !!spend && !!usage && spend.requests === usage.requests && spend.inputTokens === usage.inputTokens && spend.outputTokens === usage.outputTokens && spend.cacheReadTokens === usage.cacheReadInputTokens, {
        step,
        observed: { spend: spend ? { requests: spend.requests, input: spend.inputTokens, output: spend.outputTokens, cacheRead: spend.cacheReadTokens, cacheWrite: spend.cacheWriteTokens } : null, proxy: usage },
      });
      check("代理读到了上游回应里的 message.model", typeof spend?.model === "string" && spend.model !== "", { step, expected: "非空的模型名", observed: { recorded: spend?.model ?? null, agentModel: model } });
      check("V46：读到的模型名对上了目录里 deepseek 的单价（priceRef 是 catalog:deepseek/…）", !!spend?.priceRef?.startsWith("catalog:deepseek/"), {
        step,
        expected: "catalog:deepseek/<模型>",
        observed: { model: spend?.model ?? null, priceRef: spend?.priceRef ?? null, unpriced: (spend as { unpriced?: unknown } | null)?.unpriced ?? null },
        detail: "目录（pi-ai）里 deepseek 只有 deepseek-flash、deepseek-v4-pro 两个；对不上时 costUsd 为 null，花费不计入上限",
      });
      check("spend 算出了美元数（costUsd 不是 null、大于 0）", typeof spend?.costUsd === "number" && spend.costUsd > 0, { step, observed: spend?.costUsd ?? null });
      const est = costOf(usage, spend?.model ?? model);
      check("平台算的 costUsd 和脚本按同一份单价估的一样", typeof spend?.costUsd === "number" && near(spend.costUsd, est), { step, soft: true, observed: { platform: spend?.costUsd ?? null, script: round6(est), prices: priceOf(spend?.model ?? model) } });
      const bySource = ok200(await W().get("/costs?groupBy=source"), "读花费（按来源）");
      const row = (bySource.items as { source: string; agents: number; totalUsd: number }[]).find((x) => x.source === "proxy_estimate") ?? null;
      obs.costsBySource1 = { totalUsd: bySource.totalUsd, items: bySource.items, unpricedAgentTurns: bySource.unpricedAgentTurns };
      check("GET /costs?groupBy=source：proxy_estimate 一行算进了这一轮", !!row && typeof spend?.costUsd === "number" && near(row.agents, spend.costUsd), { step, observed: row });
      const byDot = ok200(await W().get("/costs?groupBy=dot"), "读花费（按 Dot）");
      const unowned = (byDot.items as { dotId: string | null; agents: number }[]).find((x) => x.dotId === null) ?? null;
      check("GET /costs?groupBy=dot：你直接派的 Agent 算在不属于任何 Dot 的那一行", !!unowned && typeof spend?.costUsd === "number" && near(unowned.agents, spend.costUsd), { step, observed: unowned });
      check(`花费估算不超过上限 $${cfg.maxCostUsd}`, totalCost() <= cfg.maxCostUsd, { step, observed: `$${totalCost().toFixed(4)}` });
      return `一轮 ${t.status}，spend：${spend?.requests ?? 0} 次请求、模型 ${spend?.model ?? "?"}、${spend?.priceRef ?? "单价未知"}、$${spend?.costUsd?.toFixed(5) ?? "null"}`;
    });

    // ======================= 第 2 步：密钥库 =======================
    await runStep(STEP.s2, async () => {
      const step = STEP.s2;
      const spendBefore = agentId ? turnsOf(agentId).map((t) => t.spend) : [];
      const v0 = ok200(await W().get("/vault"), "读密钥库");
      check("切换前是默认模式、已解锁、有 1 个密钥", v0.mode === "default" && v0.state === "unlocked" && v0.secretCount === 1, { step, observed: { mode: v0.mode, state: v0.state, secretCount: v0.secretCount, argon2Supported: v0.argon2Supported } });
      let t0 = performance.now();
      const en = await W().send("POST", "/vault/passphrase", { passphrase, acknowledgeLoss: true });
      timings.enablePassphraseMs = Math.round(performance.now() - t0);
      const ev = ok200(en, "切到口令模式").vault;
      const wantKdf = cfg.kdf?.params ? { memoryKiB: cfg.kdf.params.memoryKiB, passes: cfg.kdf.params.passes, parallelism: cfg.kdf.params.parallelism } : DEFAULT_KDF;
      check("切到了口令模式", ev.mode === "passphrase" && ev.state === "unlocked", { step, observed: { mode: ev.mode, state: ev.state } });
      check(dry ? "Argon2 参数是干跑的小参数（TEST_KDF）" : "Argon2 参数是默认的 64 MiB、3 遍、并行 4（m5-spec 9.3）", ev.kdf?.memoryKiB === wantKdf.memoryKiB && ev.kdf?.passes === wantKdf.passes && ev.kdf?.parallelism === wantKdf.parallelism, {
        step,
        expected: JSON.stringify(wantKdf),
        observed: ev.kdf,
      });
      // 主密钥文件换成了包装后的 JSON（只看格式、模式、参数，不记盐和密文）
      let header: Record<string, any> | null = null;
      try {
        header = JSON.parse(readFileSync(masterKeyFile, "utf8")) as Record<string, any>;
      } catch {
        header = null;
      }
      const mode = existsSync(masterKeyFile) ? statSync(masterKeyFile).mode & 0o777 : null;
      check("主密钥文件是口令模式的格式（opendots-master-key / passphrase / argon2id），权限 0600", header?.format === "opendots-master-key" && header.mode === "passphrase" && header.kdf?.alg === "argon2id" && mode === 0o600, {
        step,
        observed: { format: header?.format ?? null, version: header?.version ?? null, mode: header?.mode ?? null, kdf: header?.kdf ? { alg: header.kdf.alg, memoryKiB: header.kdf.memoryKiB, passes: header.kdf.passes, parallelism: header.kdf.parallelism } : null, fileMode: mode?.toString(8) ?? null },
      });
      check("主密钥文件在配置目录里（D-171 的默认位置），不在数据目录里", masterKeyFile.startsWith(`${configDir}/`), { step, observed: relative(root, masterKeyFile) });
      obs.vaultAfterEnable = { mode: ev.mode, kdf: ev.kdf, keyId: ev.keyId, needReplacement: ev.replacementNeeded ?? ev.needsReplacement ?? null };

      // 重启：口令模式下启动以后锁着
      stopError = await stopApp();
      check("关闭（切换后）正常", stopError === null, { step, detail: stopError });
      t0 = performance.now();
      await startApp("口令模式重启", { source: "default" });
      timings.lockedStartMs = Math.round(performance.now() - t0);
      const sys = await system();
      check("重启后锁着：关口 locked，密钥库 passphrase / locked", sys.gate === "locked" && sys.vault?.mode === "passphrase" && sys.vault?.state === "locked", { step, observed: { gate: sys.gate, vault: sys.vault } });
      // 锁着时命令一律 423（这条命令放行了也会因为目录不存在被拒，不会建出东西）
      const blocked = await W().command("POST", "/projects", { name: "locked-probe", rootPath: join(root, "no-such-dir"), defaultBranch: "main" });
      check("锁着时命令回 423 locked", blocked.status === 423 && blocked.body?.error?.code === "locked", { step, expected: "423 locked", observed: { status: blocked.status, code: blocked.body?.error?.code ?? null } });
      t0 = performance.now();
      const bad = await W().send("POST", "/vault/unlock", { passphrase: `${passphrase}x` });
      timings.wrongUnlockMs = Math.round(performance.now() - t0);
      check("口令错回 403 wrong_passphrase", bad.status === 403 && bad.body?.error?.code === "wrong_passphrase", { step, expected: "403 wrong_passphrase", observed: { status: bad.status, code: bad.body?.error?.code ?? null } });
      t0 = performance.now();
      const un = await W().send("POST", "/vault/unlock", { passphrase });
      timings.unlockMs = Math.round(performance.now() - t0);
      check("对的口令解锁（200）", un.status === 200 && un.body?.vault?.state === "unlocked", { step, observed: { status: un.status, state: un.body?.vault?.state ?? null, code: un.body?.error?.code ?? null } });
      await withTimeout(A().whenOpen(), 120_000, "解锁后等关口打开");
      timings.unlockToOpenMs = Math.round(performance.now() - t0);
      const sys2 = await system();
      check("解锁后关口打开", sys2.gate === "open", { step, observed: sys2.gate });
      const v2 = ok200(await W().get("/vault"), "读密钥库（解锁后）");
      check("密钥还解得开（1 个密钥，没有解不开的），记下了上次的错误次数", v2.secretCount === 1 && (v2.undecryptable ?? []).length === 0 && v2.lastUnlockFailedAttempts === 1, {
        step,
        observed: { secretCount: v2.secretCount, undecryptable: v2.undecryptable, lastUnlockFailedAttempts: v2.lastUnlockFailedAttempts, failedAttempts: v2.failedAttempts },
      });
      const spendAfter = agentId ? turnsOf(agentId).map((t) => t.spend) : [];
      check("重启以后 spend 还在（从事件重放出来，和重启前一样）", spendBefore.length > 0 && serialize(spendAfter) === serialize(spendBefore), { step, observed: spendAfter.map(spendBrief) });
      return `切换 ${timings.enablePassphraseMs} 毫秒，错口令 ${timings.wrongUnlockMs} 毫秒，解锁 ${timings.unlockMs} 毫秒，到关口打开 ${timings.unlockToOpenMs} 毫秒${dry ? "（干跑的小参数）" : ""}`;
    });

    // ======================= 第 3 步：搬家 =======================
    await runStep(STEP.s3, async () => {
      const step = STEP.s3;
      if (!agentId || !projectId) throw new Error("第 1 步没建好 Agent 和项目");
      const a0 = A();
      const agent0 = a0.store.get("agents", agentId)!;
      const ws0 = a0.store.get("workspaces", agent0.workspaceId!)!;
      check("dsh 的工作区是数据目录里的 worktree", ws0.path.startsWith(`${oldDir}/`), { step, observed: ws0.path });
      obs.beforeMove = { agentNativeThreadId: agent0.nativeThreadId, workspace: ws0.path };

      // 搬家前开一个 Codex 线程：只 thread/start，不发 turn（不调模型）
      let cxWs: { id: string; path: string } | null = null;
      if (codex) {
        const id = res200(await W().command("POST", "/workspaces", { projectId, shortName: "m5cx" }), "建 Codex 用的工作区").workspaceId as string;
        if ((await waitFor("Codex 工作区就绪", () => a0.store.get("workspaces", id)?.status === "ready", 120_000)) !== "ok") throw new Error("Codex 工作区没就绪");
        cxWs = { id, path: a0.store.get("workspaces", id)!.path };
        codexThreadStart = await codexThread({ codexBin: codex.bin, codexHome: codex.codexHome, baseEnv: threadEnv, cwd: cxWs.path, agentId: "agt_m5_codex_probe", resume: null, turnText: codex.threadTurn ? TEXTS.thread : null, ...(codex.threadSessionEnv ? { sessionEnv: codex.threadSessionEnv } : {}), log });
        obs.codexThreadStart = codexThreadStart;
        check(`搬家前：Codex thread/start（${codex.threadTurn ? "再做一小轮" : "不发 turn"}），线程的 cwd 是旧位置的工作区`, codexThreadStart.ok && codexThreadStart.cwd === cxWs.path, { step, expected: cxWs.path, observed: { ok: codexThreadStart.ok, cwd: codexThreadStart.cwd, turn: codexThreadStart.turn, error: codexThreadStart.error } });
        if (codex.threadTurn) check("搬家前开的 Codex 线程做完了一小轮", codexThreadStart.turn?.status === "completed", { step, observed: codexThreadStart.turn });
      } else C.notRun("搬家前后的 Codex 线程（thread/start、thread/resume 带新 cwd）", (cfg.codex as { skip: string }).skip, { step });

      // 网页：先检查，再开始搬
      const chk = ok200(await W().send("POST", "/data-dir/check", { target: movedDir }), "检查搬家的目标");
      obs.moveCheck = { problems: chk.problems, warnings: chk.warnings, requiredBytes: chk.requiredBytes ?? chk.needBytes ?? null, freeBytes: chk.freeBytes ?? null };
      check("检查没有问题（能搬）", Array.isArray(chk.problems) && chk.problems.length === 0, { step, observed: chk.problems });
      check("检查没有警告", Array.isArray(chk.warnings) && chk.warnings.length === 0, { step, soft: true, observed: chk.warnings });
      const accept = (Array.isArray(chk.warnings) ? (chk.warnings as { code?: string }[]) : []).map((w) => String(w.code));
      const t0 = performance.now();
      const rel = ok200(await W().send("POST", "/data-dir/relocate", { target: movedDir, acceptWarnings: accept }), "开始搬", 202);
      const moveId = String(rel.moveId);
      obs.moveId = moveId;
      const phases: string[] = [];
      let req: Awaited<OpenDots["restartRequested"]> | null = null;
      void a0.restartRequested.then((r) => (req = r));
      const moved = await waitFor(
        "搬完、请求重启",
        async () => {
          if (req) return true;
          const v = await W()
            .get("/data-dir")
            .catch(() => null);
          const ph = v?.body?.relocation?.phase;
          if (typeof ph === "string" && phases.at(-1) !== ph) phases.push(ph);
          return req !== null;
        },
        10 * 60_000,
      );
      obs.movePhases = phases;
      if (moved !== "ok" || !req) throw new Error(`搬家没请求重启：${moved}（阶段 ${phases.join(" → ")}，记录 ${readRecord(configDir, moveId)?.state ?? "?"}）`);
      const rq = req as Awaited<OpenDots["restartRequested"]>;
      timings.relocateMs = Math.round(performance.now() - t0);
      check("搬完请求在新目录重启", rq.dataDir === movedDir, { step, expected: movedDir, observed: { dataDir: rq.dataDir, reason: rq.reason, masterKeyFile: rq.masterKeyFile ? relative(root, rq.masterKeyFile) : null, carriesKey: rq.unlockedKey !== null } });
      check("搬家记录是 switched，指针指向新目录", readRecord(configDir, moveId)?.state === "switched" && readPointer(configDir)?.dataDir === movedDir, { step, observed: { record: readRecord(configDir, moveId)?.state ?? null, pointer: readPointer(configDir)?.dataDir ?? null } });
      // main.ts 的循环：关掉旧服务，复制日志，在新目录起新服务（端口不变）
      stopError = await stopApp();
      check("关闭（搬家后的旧服务）正常", stopError === null, { step, detail: stopError });
      await rq.afterStop?.();
      dataDir = rq.dataDir;
      masterKeyFile = rq.masterKeyFile ?? keyFor(rq.dataDir);
      const t1 = performance.now();
      await startApp("搬家后", { source: "pointer", unlockedKey: rq.unlockedKey });
      await withTimeout(A().whenOpen(), 120_000, "新目录上等关口打开");
      timings.restartAfterMoveMs = Math.round(performance.now() - t1);
      const a = A();
      const sys = await system();
      check("新服务在新目录上，交过来的主密钥直接解锁（不用再输口令），关口打开", sys.gate === "open" && sys.vault?.state === "unlocked" && sys.dataDirInfo?.path === movedDir && sys.dataDirInfo?.source === "pointer", {
        step,
        observed: { gate: sys.gate, vault: sys.vault, dataDirInfo: sys.dataDirInfo ? { ...sys.dataDirInfo, masterKeyFile: relative(root, sys.dataDirInfo.masterKeyFile) } : null },
      });
      check("新服务的端口不变", a.http?.port === port, { step, observed: a.http?.port ?? null });
      const doneOk = await waitFor("搬家善后做完（记录 done）", () => readRecord(configDir, moveId)?.state === "done", 120_000);
      check("搬家善后做完，记录是 done", doneOk === "ok", { step, observed: readRecord(configDir, moveId)?.state ?? null });
      const st = a.store.platformState("data_dir");
      check("读模型记下了新目录和旧目录", st?.path === movedDir && st.previous.some((p) => p.moveId === moveId && p.path === oldDir), { step, observed: st ? { path: st.path, previous: st.previous.map((p) => ({ moveId: p.moveId, path: p.path, deletedAt: p.deletedAt })) } : null });
      const mv = readMovedTo(oldDir);
      check("旧目录里有 MOVED-TO.json，指向新目录", mv?.moveId === moveId && mv.to === movedDir, { step, observed: mv ? { moveId: mv.moveId, to: mv.to, gitFilesRenamed: (mv as { gitFilesRenamed?: unknown }).gitFilesRenamed ?? null } : null });
      const newKey = keyFor(movedDir);
      const oldKey = keyFor(oldDir);
      check("主密钥照 D-171 复制到了新目录对应的位置（和旧的一字不差，口令模式的包装文件）", existsSync(newKey) && existsSync(oldKey) && readFileSync(newKey).equals(readFileSync(oldKey)), { step, observed: { newKey: relative(root, newKey), exists: existsSync(newKey) } });
      const ws1 = a.store.get("workspaces", agent0.workspaceId!)!;
      const wantWs = join(movedDir, relative(oldDir, ws0.path));
      check("dsh 的工作区路径换成了新目录里的", ws1.path === wantWs && existsSync(join(ws1.path, "README.md")), { step, expected: wantWs, observed: ws1.path });
      const wtList = git(repo, "worktree", "list", "--porcelain")
        .split("\n")
        .filter((l) => l.startsWith("worktree "))
        .map((l) => l.slice("worktree ".length));
      obs.worktrees = wtList;
      check("git worktree list 是新位置（真的 git 修过了）", wtList.includes(wantWs) && !wtList.includes(ws0.path), { step, observed: wtList });
      const oldGit = readdirSync(ws0.path).filter((n) => n.startsWith(".git"));
      check("旧副本的 .git 改名成了 .git.moved-<moveId>", oldGit.includes(`.git.moved-${moveId}`) && !oldGit.includes(".git"), { step, observed: oldGit });
      check(`新位置的工作区 git status 正常`, (() => {
        try {
          git(ws1.path, "status", "--porcelain");
          return true;
        } catch {
          return false;
        }
      })(), { step });
      const agent1 = a.store.get("agents", agentId)!;
      check("dsh 的会话按工作目录存，恢复不了：nativeThreadId 清掉了", agent0.nativeThreadId !== null && agent1.nativeThreadId === null, { step, observed: { before: agent0.nativeThreadId, after: agent1.nativeThreadId } });
      const v = ok200(await W().get("/vault"), "读密钥库（搬家后）");
      check("搬家后密钥库还是口令模式、已解锁、密钥解得开", v.mode === "passphrase" && v.state === "unlocked" && v.secretCount === 1 && (v.undecryptable ?? []).length === 0, { step, observed: { mode: v.mode, state: v.state, secretCount: v.secretCount, undecryptable: v.undecryptable } });
      check("搬家后 spend 还在（新库里）", turnsOf(agentId).some((t) => t.spend?.source === "proxy_estimate"), { step, observed: turnsOf(agentId).map((t) => spendBrief(t.spend)) });

      // dsh 接着做一小步：新会话，带接续说明和搬家说明
      const before = turnsOf(agentId).at(-1)?.ordinal ?? -1;
      ok200(await W().command("POST", `/agents/${enc(agentId)}/messages`, { text: TEXTS.cont }), "给 dsh 发下一条");
      const t = await waitTurn(agentId, before, "搬家后的一轮");
      const spend = await waitSpend(t.id);
      const input = A().store.get("agentTurns", t.id)?.input ?? "";
      const moveNote = `【平台说明】工作区已从 ${ws0.path} 搬到 ${wantWs}`;
      obs.afterMoveTurn = turnBrief(A().store.get("agentTurns", t.id)!);
      obs.continuationNotice = clip(scrubber.scrub("report", input), 8000);
      try {
        writeFileSync(noticeFile, `${scrubber.scrub("report", input)}\n`);
      } catch (e) {
        log("warn", "写接续说明文件失败", e);
      }
      check("搬家后的第一条消息带接续说明（【平台的接续说明】，D-265）", input.includes("【平台的接续说明】"), { step, observed: clip(input, 400) });
      check("搬家后的第一条消息带搬家说明（旧路径 → 新路径，旧路径停用、不要用 git）", input.includes(moveNote) && input.includes("不要在那里用 git"), { step, expected: moveNote, observed: clip(input.slice(input.indexOf("【平台说明】")), 300) });
      check("接续说明在你这条消息前面", input.indexOf("【平台的接续说明】") >= 0 && input.indexOf("【平台的接续说明】") < input.indexOf("[M5·continue]"), { step });
      const news = wireOf(tap.entries, agentId, "session/new")
        .filter((e) => e.at >= t.startedAt)
        .map((e) => e.summary.cwd);
      check("dsh 开了新会话（session/new），cwd 是新位置的工作区", news.includes(wantWs), { step, expected: wantWs, observed: news });
      check("搬家后的一轮正常结束", t.status === "completed", { step, observed: { status: t.status, failure: t.failure } });
      check("搬家后的一轮交了汇报", t.report !== null, { step, unverified: needModel, observed: t.report ? clip(t.report.summary, 300) : clip(t.lastAgentMessage, 300) });
      check("搬家后的一轮也记了 spend（proxy_estimate）", spend?.source === "proxy_estimate" && spend.complete === true, { step, observed: spendBrief(spend) });

      // Codex 线程：新起的 app-server，thread/resume 带新 cwd
      if (codex && cxWs && codexThreadStart?.ok && codexThreadStart.threadId) {
        const cxNew = a.store.get("workspaces", cxWs.id)!.path;
        check("Codex 用的工作区路径也换成了新的", cxNew === join(movedDir, relative(oldDir, cxWs.path)), { step, observed: cxNew });
        codexThreadResume = await codexThread({ codexBin: codex.bin, codexHome: codex.codexHome, baseEnv: threadEnv, cwd: cxNew, agentId: "agt_m5_codex_probe", resume: codexThreadStart.threadId, ...(codex.threadSessionEnv ? { sessionEnv: codex.threadSessionEnv } : {}), log });
        obs.codexThreadResume = codexThreadResume;
        if (!codex.threadTurn && !codexThreadResume.ok && /no rollout found/i.test(codexThreadResume.error ?? ""))
          C.notRun("搬家后：Codex thread/resume 带新 cwd", "没有 turn 的线程 Codex 不写 rollout，恢复时报 no rollout found；要核对就设 OPENDOTS_E2E_M5_CODEX_THREAD_TURN=1（线程先做一小轮，调一次模型，ChatGPT 额度）", { step, observed: codexThreadResume.error });
        else check("搬家后：Codex thread/resume（新起的 app-server）恢复的是同一个线程，cwd 是新位置", codexThreadResume.ok && codexThreadResume.threadId === codexThreadStart.threadId && codexThreadResume.cwd === cxNew, {
          step,
          expected: `${codexThreadStart.threadId} @ ${cxNew}`,
          observed: { ok: codexThreadResume.ok, threadId: codexThreadResume.threadId, cwd: codexThreadResume.cwd, error: codexThreadResume.error, stderr: codexThreadResume.stderrTail },
        });
      }
      return `搬到 ${movedDir}（${timings.relocateMs} 毫秒，阶段 ${phases.join(" → ")}），新服务 ${timings.restartAfterMoveMs} 毫秒打开；dsh 接着做 ${t.status}${codexThreadResume ? `；Codex 线程恢复 cwd ${codexThreadResume.cwd}` : ""}`;
    });

    // ======================= 第 4 步：外部程序令牌 =======================
    await runStep(STEP.s4, async () => {
      const step = STEP.s4;
      const a = A();
      dotId = (await run({ type: "dot.create", payload: { name: "M5 测试 Dot", charter: "验收用：收到话就简短回一句。", model: { provider: "faux", modelId: "faux-1" }, projectIds: projectId ? [projectId] : [] } })).dotId as string;
      const base = `http://127.0.0.1:${port}`;
      const shimEnv = { PATH: hostEnv.PATH ?? "/usr/bin:/bin", HOME: home, XDG_CONFIG_HOME: xdg, TMPDIR: tmpDir, LANG: "C.UTF-8" };

      /** 网页上建令牌、照令牌页的小程序位置跑 pair，核对打印的命令和网页拼的一样，返回令牌文件和那几行命令。 */
      const issue = async (name: string, scope: "read" | "operate") => {
        const r = ok200(await W().command("POST", "/api-tokens", { name, scope, expiresAt: null }), `建令牌 ${name}`);
        const tokenId = String(r.result.tokenId);
        const list = ok200(await W().get("/api-tokens"), "读令牌页");
        const shim = list.mcpShim as { nodePath: string; scriptPath: string | null; clientsDir: string } | null;
        if (!shim?.scriptPath) throw new Error(`令牌页没给小程序的位置：${serialize(shim)}`);
        const p = await runProcess(shim.nodePath, [shim.scriptPath, "pair", String(r.pairingCode), "--url", base], { env: shimEnv, timeoutMs: 60_000, ...(cfg.signal ? { signal: cfg.signal } : {}) });
        const lines = p.stdout.split("\n").map((l) => l.trim());
        const file = /令牌文件：(.+?)（/.exec(p.stdout)?.[1] ?? null;
        const expected = file ? nextStepCommands(shim.nodePath, shim.scriptPath, file) : [];
        const printed = lines.filter((l) => /^(claude|codex) mcp (add|remove) /.test(l));
        check(`pair 领到了令牌「${name}」，写了令牌文件`, p.code === 0 && file !== null && existsSync(file), { step, observed: { code: p.code, file: file ? relative(root, file) : null, stderr: oneLine(p.stderr, 300) } });
        check(`pair 打印的四条命令和令牌页拼的一字不差（${name}）`, expected.length === 4 && serialize(printed) === serialize(expected), { step, expected: expected.join(" | "), observed: printed.join(" | ") });
        check(`令牌文件在配置目录的 clients/ 下（令牌页给的目录）`, !!file && dirname(file) === shim.clientsDir && shim.clientsDir === join(configDir, "clients"), { step, observed: { clientsDir: relative(root, shim.clientsDir), file: file ? relative(root, file) : null } });
        if (!file) throw new Error(`pair 失败：${oneLine(p.stderr || p.stdout, 400)}`);
        const tf = readTokenFile(file);
        scrubber.add(`token:${name}`, tf.token);
        const fmode = statSync(file).mode & 0o777;
        const dmode = statSync(dirname(file)).mode & 0o777;
        check(`令牌文件 0600、目录 0700，里面的令牌编号对得上（${name}）`, fmode === 0o600 && dmode === 0o700 && tf.tokenId === tokenId && tf.url === base, { step, observed: { file: fmode.toString(8), dir: dmode.toString(8), tokenId: tf.tokenId === tokenId, url: tf.url } });
        check(`pair 的输出里没有令牌原文（${name}）`, !p.stdout.includes(tf.token) && !p.stderr.includes(tf.token), { step });
        const s = await runProcess(shim.nodePath, [shim.scriptPath, "status", "--token-file", file], { env: shimEnv, timeoutMs: 60_000 });
        check(`opendots-mcp status 认得这个令牌（${name}）`, s.code === 0 && s.stdout.includes(name), { step, soft: true, observed: { code: s.code, out: oneLine(s.stdout, 200) } });
        return { tokenId, file, printed, shim };
      };
      const lastUsed = async (tokenId: string): Promise<string | null> => {
        const items = ok200(await W().get("/api-tokens"), "读令牌页").items as { id: string; lastUsedAt: string | null }[];
        return items.find((x) => x.id === tokenId)?.lastUsedAt ?? null;
      };

      // ---- Codex ----
      if (!codex) C.notRun("codex mcp list、codex exec 经 OpenDots 的 MCP 给测试 Dot 发话", (cfg.codex as { skip: string }).skip, { step });
      else {
        const tk = await issue(TOKEN_NAMES.codex, "operate");
        const addLine = tk.printed.find((l) => l.startsWith("codex mcp add "));
        if (!addLine) throw new Error("pair 没打印 codex mcp add");
        const m = parseMcpAddLine(addLine);
        // 你的 config.toml 里已经有名叫 opendots 的服务时换个名字（mcp list 会把两边按键合并）
        const clash = codexBefore ? configHasMcpServer(codexBefore, m.name) : false;
        const server = clash ? `${m.name}_m5acc` : m.name;
        obs.codexServerName = { printed: m.name, used: server, clashWithYourConfig: clash };
        // 照 pair 打印的 codex mcp add 原样换成 -c（不另加 default_tools_approval_mode：OpenDots 的工具标了
        // destructiveHint=false、openWorldHint=false，codex exec 的审批策略 never 下也直接调通；标了 destructive 的两个工具不行）
        const overrides = codexMcpOverrides(m, server, { approve: false });
        obs.codexOverrides = overrides.map((x) => scrubber.scrub("report", x));
        const ml = await codexMcpList({ bin: codex.bin, env: codex.cliEnv, overrides, name: server, timeoutMs: 60_000, ...(cfg.signal ? { signal: cfg.signal } : {}) });
        obs.codexMcpList = ml;
        check("codex mcp list（只用 -c 配，不调模型）列出了这个服务，命令和参数和 pair 打印的一样", ml.code === 0 && ml.entry?.enabled === true && ml.entry.command === m.command && serialize(ml.entry.args) === serialize(m.args), {
          step,
          expected: `${m.command} ${m.args.join(" ")}`,
          observed: ml.entry ?? ml.error,
        });
        const execBase = ["--json", "--ephemeral", "--skip-git-repo-check", "-s", "read-only", "-C", join(root, "codex-cwd"), ...codex.execArgs];
        mkdirSync(join(root, "codex-cwd"), { recursive: true });
        const marker = `M5-CODEX-${rand(10)}`;
        const since = nowIso();
        const ex: CodexExecResult = await codexExec({ bin: codex.bin, env: codex.cliEnv, args: [...execBase, ...overrides.flatMap((c) => ["-c", c])], prompt: TEXTS.codex({ dotId, line: marker, server }), timeoutMs: codex.execTimeoutMs, ...(cfg.signal ? { signal: cfg.signal } : {}) });
        obs.codexExec = { ...ex, lastMessage: ex.lastMessage };
        timings.codexExecMs = ex.ms;
        check("codex exec 正常退出（退出码 0）", ex.code === 0 && !ex.timedOut, { step, observed: { code: ex.code, signal: ex.signal, timedOut: ex.timedOut, errors: ex.errors, stderr: oneLine(ex.stderrTail, 600) } });
        const called = (tool: string) => ex.mcpCalls.some((c) => c.server === server && c.tool === tool && c.status === "completed");
        check("codex 经 OpenDots 的 MCP 调通了 opendots_overview", called("opendots_overview"), { step, unverified: needModel, observed: ex.mcpCalls.map((c) => ({ server: c.server, tool: c.tool, status: c.status, error: c.error })) });
        check("codex 经 OpenDots 的 MCP 调通了 opendots_dot_send", called("opendots_dot_send"), { step, unverified: needModel, observed: ex.mcpCalls.filter((c) => c.tool === "opendots_dot_send") });
        check("codex 没有跑命令、改文件（只调了 MCP 工具）", ex.otherItems.filter((x) => x !== "agent_message").length === 0, { step, soft: true, observed: ex.otherItems });
        if (codex.real) check("codex 最后的回答里列了 opendots_ 开头的工具", /opendots_\w+/.test(ex.lastMessage ?? ""), { step, soft: true, observed: ex.lastMessage });
        // 平台那边：话到了测试 Dot，来源是你、经这个令牌
        let dl: Delivery | null = null;
        await waitFor("测试 Dot 收到 codex 发的话", () => (dl = a.store.find("deliveries", { dotId: dotId! }).find((d) => d.text.includes(marker)) ?? null) !== null, called("opendots_dot_send") || dry ? 30_000 : 1000);
        const d = dl as Delivery | null;
        obs.codexDelivery = d ? { id: d.id, source: d.source, kind: d.kind, attrs: d.attrs, status: d.status, text: clip(d.text, 300) } : null;
        check("测试 Dot 收到了 codex 发的那句话", d !== null, { step, unverified: needModel, expected: marker, observed: obs.codexDelivery });
        if (d) {
          check(`投递的来源是你（source=user），信封带 via_client=${TOKEN_NAMES.codex}`, d.source === "user" && d.attrs.via_client === TOKEN_NAMES.codex, { step, observed: { source: d.source, attrs: d.attrs } });
          const act = ok200(await W().get(`/api-tokens/${enc(tk.tokenId)}/activity`), "读令牌的最近命令").items as Record<string, unknown>[];
          obs.codexTokenActivity = act.slice(0, 10);
          const prefix = `cmd:ext:${tk.tokenId}:mcp:`;
          check("令牌的最近命令里有这条 dot.message.send，命令编号带令牌编号（cmd:ext:<tokenId>:mcp:…）", act.some((x) => serialize(x).includes("dot.message.send") && serialize(x).includes(prefix)), { step, expected: `${prefix}…`, observed: act.slice(0, 5) });
          const delivered = await waitFor("测试 Dot 处理完这句话", () => a.store.get("deliveries", d.id)?.status === "delivered", 30_000);
          check("测试 Dot（假模型）处理了这句话", delivered === "ok", { step, soft: true, observed: a.store.get("deliveries", d.id)?.status ?? null });
        }
        const lu = await lastUsed(tk.tokenId);
        check("令牌页记下了这个令牌的最后使用时间", lu !== null && lu >= since.slice(0, 16), { step, observed: lu });
      }

      // ---- Claude Code：不调模型，只在临时配置目录里 mcp add、list、get ----
      if (!claude) C.notRun("Claude Code 经 OpenDots 的 MCP（只看连接，不调模型）", (cfg.claude as { skip: string }).skip, { step });
      else {
        const tk = await issue(TOKEN_NAMES.claude, "read");
        const addLine = tk.printed.find((l) => l.startsWith("claude mcp add "));
        const rmLine = tk.printed.find((l) => l.startsWith("claude mcp remove "));
        if (!addLine || !rmLine) throw new Error("pair 没打印 claude 的两条命令");
        const m = parseMcpAddLine(addLine);
        const chome = join(root, "claude-home");
        mkdirSync(join(chome, ".claude"), { recursive: true, mode: 0o700 });
        const env = {
          PATH: hostEnv.PATH ?? "/usr/bin:/bin",
          HOME: chome,
          CLAUDE_CONFIG_DIR: join(chome, ".claude"),
          TMPDIR: tmpDir,
          LANG: "C.UTF-8",
          DISABLE_AUTOUPDATER: "1",
          DISABLE_TELEMETRY: "1",
          DISABLE_ERROR_REPORTING: "1",
          CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
        };
        const since = nowIso();
        const r = await claudeMcp({ bin: claude.bin, env, removeArgv: shellWords(rmLine).slice(1), addArgv: m.argv, name: m.name, timeoutMs: claude.timeoutMs, ...(cfg.signal ? { signal: cfg.signal } : {}) });
        obs.claude = r;
        if (r.version === null || r.add.code !== 0 || !r.connected) {
          C.notRun("Claude Code 经 OpenDots 的 MCP（只看连接，不调模型）", `没做成：${r.error ?? (r.connected ? "" : `mcp list 没显示连上：${r.list.line ?? r.list.out}`)}`, { step, observed: r });
        } else {
          check("claude mcp add（照 pair 打印的命令，临时的 CLAUDE_CONFIG_DIR）、mcp list 的健康检查连上了 OpenDots", r.connected, { step, observed: { version: r.version, list: r.list.line, get: r.get.status } });
          const lu = await lastUsed(tk.tokenId);
          check("健康检查经 /mcp 用了这个令牌（令牌页的最后使用时间）", lu !== null && lu >= since.slice(0, 16), { step, observed: lu });
          C.notRun("Claude Code 列出 OpenDots 的工具名", "claude 的命令行不调模型时列不出 MCP 工具（mcp list、get 只做连接检查），这里不调模型", { step });
        }
      }
      return `测试 Dot ${dotId}；codex ${codex ? `exec ${obs.codexExec?.code ?? "?"}，调了 ${(obs.codexExec?.mcpCalls ?? []).map((c: { tool: string }) => c.tool).join("、") || "（无）"}` : "没跑"}；claude ${claude ? (obs.claude?.connected ? "连上了" : "没连上") : "没跑"}`;
    });

    if (app && cfg.extraChecks) {
      try {
        cfg.extraChecks(check);
      } catch (e) {
        check("干跑的额外检查", false, { detail: (e as Error).stack ?? String(e) });
      }
    }
  } catch (e) {
    failure = scrubber.scrub("report", (e as Error).stack ?? String(e));
    progress(`出错：${oneLine((e as Error).message, 600)}`);
  }

  // ======================= 第 5 步：关闭、报告、删主密钥、查秘密 =======================
  const step = STEP.s5;
  const finalCost = totalCost();
  if (app) {
    stopError = await stopApp();
    check("正常关闭", stopError === null, { step, detail: stopError });
  }
  if (codex && codexBefore) {
    codexDiff = diffCodexHome(codexBefore, snapshotCodexHome(codex.codexHome));
    obs.codexHomeDiff = { ...codexDiff, addedLines: codexDiff.addedLines.map((l) => scrubber.scrub("report", l)) };
    check("CODEX_HOME 的 config.toml 没被改（改了的话报告里列出新增的行）", !codexDiff.configChanged, { step, soft: true, observed: { changed: codexDiff.configChanged, addedLines: obs.codexHomeDiff.addedLines, removedLineCount: codexDiff.removedLineCount } });
    if (codexDiff.newSessionFiles.length > 0 || codexDiff.newTopLevel.length > 0) progress(`CODEX_HOME 新增：sessions/ 下 ${codexDiff.newSessionFiles.length} 个文件，顶层 ${codexDiff.newTopLevel.join("、") || "（无）"}`);
  }
  check("平台没有用 7787 端口", ports.length > 0 && !ports.includes(USER_SERVICE_PORT), { step, observed: [...new Set(ports)] });
  check("平台没有请求退出（requestExit）", exits.length === 0, { step, observed: exits });
  if (secret) {
    const exposed = secretExposure(secret, { hostEnv, commandLines: [...commandLines] });
    check("平台的环境变量、登记的进程命令行里没有 DeepSeek 密钥", exposed.length === 0, { step, observed: exposed });
    const bad = tap.spawns.filter((s) => s.env.anyEnvHasRealKey || s.env.argsHaveRealKey).map((s) => `${s.owner}:${s.ownerId}`);
    check("起的每个进程（检测、dsh）的环境变量和参数里都没有 DeepSeek 密钥", bad.length === 0, { step, observed: bad });
  }
  // 数据目录（新旧两个）、日志、ACP 记录、各个临时 HOME 里都不该有：DeepSeek 密钥、口令、令牌原文、像 JWT 的字符串。
  // 不扫的：密钥文件本身、令牌文件（clients/ 里本来就是令牌）、还没写的报告。
  const scanExclude = [cfg.keyFile, join(configDir, "clients"), reportFile];
  const leak = scanFiles([root], { needles: scrubber.needles(), patterns: { jwt: JWT_RE, client_token: CLIENT_TOKEN_RE }, exclude: scanExclude });
  check("临时目录里（数据目录、日志、ACP 记录、临时 HOME）没有 DeepSeek 密钥、口令、令牌原文、像 JWT 的字符串", leak.hits.length === 0, {
    step,
    observed: leak.hits.map((h) => ({ what: h.what, file: relative(root, h.file) })),
    detail: { scanned: leak.scanned, skipped: leak.skipped.slice(0, 20), secrets: scrubber.names() },
  });
  check("写日志、进度、ACP 记录时没有遇到秘密", (scrubber.hits.log ?? 0) + (scrubber.hits.progress ?? 0) === 0, { step, observed: scrubber.hits });
  const cleanup = removeTempMaterial(root, { keepData: cfg.keepData === true });
  check("删掉了主密钥、指针、搬家记录、令牌文件（keys/）", cleanup.errors.length === 0 && !existsSync(join(root, "keys")), { step, observed: { removed: cleanup.removed.map((p) => relative(root, p)), kept: cleanup.kept.map((p) => relative(root, p)), errors: cleanup.errors } });

  const elapsedSec = Math.round((Date.now() - startedMs) / 1000);
  const build = () => ({
    mode: cfg.mode,
    root,
    elapsedSec,
    failure,
    stopped,
    interrupted: cfg.signal?.aborted ?? false,
    ports: [...new Set(ports)],
    keyFile: dry ? "（干跑的假密钥）" : cfg.keyFile,
    model,
    reasoning: cfg.reasoning ?? null,
    agentId,
    dotId,
    dataDirs: { old: oldDir, moved: movedDir, configDir },
    steps,
    timings,
    observed: obs,
    usage: { proxyTotal: usageTotal(), spendSumUsd: round6(lastSpendSum), costUsd: round6(finalCost), maxCostUsd: cfg.maxCostUsd },
    codex: codex ? { real: codex.real, bin: codex.bin, codexHome: codex.codexHome, threadStart: codexThreadStart, threadResume: codexThreadResume, homeDiff: obs.codexHomeDiff ?? null } : { skip: (cfg.codex as { skip: string }).skip },
    claude: claude ? { bin: claude.bin, result: obs.claude ?? null } : { skip: (cfg.claude as { skip: string }).skip },
    spawns: tap.spawns,
    wireEntries: tap.entries.length,
    stopError,
    leakScan: { scanned: leak.scanned, hits: leak.hits.map((h) => ({ what: h.what, file: relative(root, h.file) })), skipped: leak.skipped.slice(0, 50), scrubbed: scrubber.hits },
    cleanup,
    ...(cfg.extraReport ? { extra: safe(cfg.extraReport) } : {}),
    counts: C.counts(),
    checks: C.list,
  });
  // 报告序列化后先过一遍过滤器（有秘密就换成占位符，并记一条不通过的检查），写进文件后再从磁盘读一遍报告和日志
  const render = (ch: SecretScrubber) => {
    const full = serialize(build());
    let text: string;
    try {
      text = JSON.stringify(JSON.parse(full), null, 2);
    } catch {
      text = JSON.stringify({ mode: cfg.mode, root, renderError: full.slice(0, 2000), failure, steps, checks: C.list }, null, 2);
    }
    return ch.scrub("report", text);
  };
  const writeReport = (text: string) => {
    try {
      writeFileSync(reportFile, `${text}\n`);
    } catch (e) {
      progress(`写报告出错：${(e as Error).message}`);
    }
  };
  const probe = new SecretScrubber();
  for (const [k, v] of Object.entries(scrubber.needles())) probe.add(k, v);
  render(probe);
  check("报告里没有秘密（密钥、口令、令牌、像 JWT 的字符串）", (probe.hits.report ?? 0) === 0, { step, observed: probe.hits.report ?? 0 });
  writeReport(render(scrubber));
  const after = scanFiles([reportFile, logFile, progressFile, wireFile, noticeFile], { needles: scrubber.needles(), patterns: { jwt: JWT_RE, client_token: CLIENT_TOKEN_RE } });
  check("写完后从磁盘再读一遍：报告、日志、ACP 记录、接续说明里没有秘密", after.hits.length === 0, { step, observed: after.hits.map((h) => ({ what: h.what, file: relative(root, h.file) })) });
  writeReport(render(scrubber));
  const finalReport = build() as Record<string, unknown>;
  const summary = scrubber.scrub("progress", formatSummary(C.list, { mode: cfg.mode, root, reportFile, failure, costUsd: finalCost, elapsedSec }));
  print(summary);
  try {
    appendFileSync(progressFile, `${summary}\n`);
  } catch {
    // 只是进度
  }
  return { ok: !failure && C.passed, root, reportFile, logFile, progressFile, checks: C.list, failure, report: finalReport, summary };
}

function safe(f: () => Record<string, unknown>): Record<string, unknown> {
  try {
    return f();
  } catch (e) {
    return { error: String(e) };
  }
}

// ---------------- 自动处理请求、进度 ----------------

/** 审批一律不批（这份验收里 Agent 不该要审批），提问答"按你的判断办"。 */
function startResponder(app: OpenDots, web: () => WebSession | null, progress: (m: string) => void): () => void {
  const handled = new Set<string>();
  const consider = (r0: Request) => {
    const r = app.store.get("requests", r0.id);
    if (!r || r.status !== "pending" || handled.has(r.id)) return;
    handled.add(r.id);
    const ids = r.options.map((o) => o.id);
    const question = r.kind === "agent_question" || r.kind === "dot_question";
    const optionId = question ? null : (ids.find((id) => /^reject[-_]?once$/i.test(id)) ?? ids.find((id) => /reject|deny|decline|cancel/i.test(id)) ?? null);
    const text = question ? "按你的判断办" : optionId ? null : "验收脚本：不批准";
    progress(`请求 ${r.kind}「${oneLine(r.title, 80)}」：${question ? "回答" : `不批（${optionId ?? "没有拒绝的选项"}）`}`);
    const w = web();
    if (!w) return;
    void w.command("POST", `/requests/${encodeURIComponent(r.id)}/respond`, { optionId, text }).catch(() => undefined);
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
      case "effect.settled":
        if (p.outcome !== "succeeded") progress(`动作 ${String(p.effectType)}：${String(p.outcome)} ${oneLine(String(p.note ?? ""), 200)}`);
        break;
    }
  });
}
