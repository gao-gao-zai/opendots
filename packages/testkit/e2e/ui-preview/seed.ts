// SPDX-License-Identifier: GPL-3.0-or-later
// 界面预览的数据：起一个真的 OpenDots（真数据库、真 HTTP、真 git），只把最外面的边界换成假的——
// Dot 的模型是 FauxDotModel（回复全是这里和 director.ts 里写好的），信息搜集的模型是 FauxInfoModel，搜索来源是 FakeSearchSource，
// 网页由本机的 FakeWebServer 提供，Agent 是 FakeCodex（不启动真的 codex）；里程碑 4 的外部智能体是 FakeAcp（假的 dsh）和 FakeClaudeRunner
// （假的 Claude runner），检测也走它们，不启动真的 dsh、claude。所有数据都是走命令、假 Codex 的时间线、
// 假模型的工具调用灌进去的真实状态，不手写数据库行。
//
// 故事照界面样稿（/opt/opendots-build）来：总管和三个专业 Dot（前后端管家、文档管家、测试守门员）管「记账本」。
// 按创建先后，任务单 #1–#8 是十几天前做完的（有一张部分完成、一张取消了），#9 #10 是前天的招商银行导入和文档，
// #11 是昨晚失败的依赖升级，今天的是 #12 登录页加记住我（4 步：2 步完成、1 步在等你批准命令、1 步等着依赖）、
// #13 多币种（在做）、#14 时区（待接受）、#15 发布说明（等你补充）、#16 冒烟测试（在做）。
//
// 时间：手动时钟。故事的"现在"是东八区今天 10:05，开头在 14 天前；灌完以后时钟几乎不动（只让几秒内到点的定时器照常触发，
// 看门狗、巡检、提醒不会再跑），截图里的"今天 09:14"一直是那个样子。截图时浏览器的时间也要拨到故事的"现在"（shoot.ts 会做）。
// 数据目录、主密钥（<root>/keys/master.key）、项目仓库、平台看到的 HOME 都在调用方给的 root 目录里，close() 不删 root（由调用方删）。
// 不调用任何模型、不联网：模型供应商的地址是 .invalid，检查命令要用的 codex 指到一个不存在的路径。
import { createHash, randomBytes } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { AssistantMessage } from "@earendil-works/pi-ai";
import { CLAUDE_RUNTIME_ID, DEEPSEEK_HARNESS_RUNTIME_ID, type Agent, type CommandBodyInput, type ModelRef } from "@opendots/contracts";
import {
  FakeAcp,
  FakeClaudeRunner,
  FakeSearchSource,
  FauxDotModel,
  FauxInfoModel,
  ManualClock,
  Scenario,
  dotSubmit,
  fauxAssistantMessage,
  fauxToolCall,
  hit,
  htmlPage,
  makeRepo,
  type FakeAgentSession,
  type FakeClaudeSession,
  type FakeTurn,
  type InfoStep,
  type TurnScript,
} from "../../src/index.ts";
import { AgentActor, PreviewDirector, call, has, itemOf, resultOf, say } from "./director.ts";
import { makePreviewRepo } from "./repo.ts";

const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;
const CST = 8 * HOUR;

/** 故事里的"现在"（东八区今天的这个时刻）。 */
export const STORY_NOW = "10:05";

const KEY_SECRET = "demo_cloud_api_key";
/** 假的模型供应商：地址是 .invalid（保证不存在），密钥是假的。Dot 的模型请求其实都落到 FauxDotModel。 */
const PRO: ModelRef = { provider: "demo-cloud", modelId: "demo-pro-2", reasoning: "medium", baseUrl: null, apiKeySecret: KEY_SECRET, contextWindow: 128_000 };
const LITE: ModelRef = { provider: "demo-cloud", modelId: "demo-lite-1", reasoning: null, baseUrl: null, apiKeySecret: KEY_SECRET, contextWindow: 64_000 };

/** 灌好的数据里各种东西的编号（截图的路由要用）。 */
export interface PreviewIds {
  projects: { ledger: string; site: string };
  rootWorkspaceId: string;
  dots: { chief: string; fe: string; docs: string; tester: string };
  /** 任务单：故事里的角色 → 编号。 */
  workOrders: Record<"remember" | "currency" | "timezone" | "release" | "smoke" | "cmb" | "cmbDocs" | "deps" | "indexeddb" | "partial", string>;
  /** 任务单按创建先后的序号（#1 起）→ 编号。 */
  workOrderNumbers: Record<string, string>;
  agents: Record<"remember" | "probe" | "currency" | "ecb" | "smoke" | "cmb" | "cmbDocs" | "deps" | "release" | "todo", string> &
    /** 里程碑 4：你在 dsh 上派的（请求每步审批、实际只读）、等你批准派出的 dsh、在等你批准命令的 Claude、一次问三个问题的 Claude。 */
    Record<"dsh" | "dshSpawn" | "claudeTests" | "claudeAsk", string>;
  infoTasks: Record<"cmb" | "apps" | "money" | "ecb" | "fixtures", string>;
  memories: Record<"feVitest" | "feDb" | "feCents" | "feGbk" | "feCommit" | "chiefWeekly" | "chiefRelease" | "chiefNetwork" | "docsSections" | "testerFixtures", string>;
  /** 收件箱里等你处理的请求（找不到时是 null，灌数据时会给出警告）。 */
  requests: Record<
    "agentApproval" | "spawnApproval" | "chiefQuestion" | "docsQuestion" | "infoApproval" | "dshSpawn" | "claudeApproval" | "claudeQuestion",
    string | null
  >;
  /** 合并记录：合并前的检查没有沙箱、等你点"不跑检查直接合并"的那一个（m4-spec 第 10 节）。 */
  merges: { skipChecks: string | null };
}

export interface PreviewOptions {
  /** 放数据目录、主密钥、仓库、HOME 的目录（调用方建好、调用方删）。 */
  root: string;
  /** HTTP 端口；0 随便找一个空闲的。 */
  port: number;
  /** 构建好的网页目录（packages/web/dist）；null 不提供网页。 */
  staticDir: string | null;
  log?: (line: string) => void;
}

export interface Preview {
  readonly sc: Scenario;
  readonly ids: PreviewIds;
  readonly clock: ManualClock;
  readonly baseUrl: string;
  readonly port: number;
  /** 故事里的"现在"（毫秒）。 */
  readonly storyNowMs: number;
  /** 灌数据时就建好的网页会话（不用配对），截图脚本用它。 */
  readonly cookie: { name: string; value: string };
  /** 新的一次性配对链接（旧的作废）。 */
  pairingUrl(): string;
  /** 灌完以后让时钟走起来：frozen 只触发几秒内到点的定时器（时间几乎不动），live 跟着真实时间走。 */
  startClock(mode: "frozen" | "live"): void;
  /** 关掉平台、本机网页和 MCP 服务（不删 root）。 */
  close(): Promise<void>;
  /** 没用上的规则、没有规则的批次（排查用）。 */
  readonly diagnostics: { pendingRules: string[]; unmatched: { dot: string; kinds: string[]; text: string }[]; warnings: string[] };
}

/** 东八区的时间，带 +08:00。 */
function cstIso(ms: number): string {
  return new Date(ms + CST).toISOString().replace(/\.\d{3}Z$/, "+08:00");
}

/** 东八区"今天"的零点和"第 day 天的 hh:mm"（day=0 今天，-1 昨天）。 */
function storyTimes(realNow: number): { at: (day: number, hhmm: string) => number; end: number } {
  const today0 = Math.floor((realNow + CST) / DAY) * DAY - CST;
  const at = (day: number, hhmm: string) => {
    const [h = 0, m = 0] = hhmm.split(":").map(Number);
    return today0 + day * DAY + h * HOUR + m * MIN;
  };
  return { at, end: at(0, STORY_NOW) };
}

/**
 * 记下手动时钟上每个定时器的到点时间（ManualClock 不给看），灌完以后"几乎冻结"的时钟要知道下一个定时器什么时候到。
 * 在 Scenario.create 之前装上：平台各处拿到的都是装好的 setTimeout。
 */
function trackTimers(clock: ManualClock): () => number | null {
  const due = new Map<unknown, number>();
  const set = clock.setTimeout;
  const clear = clock.clearTimeout;
  Object.defineProperty(clock, "setTimeout", {
    configurable: true,
    writable: true,
    value: (fn: () => void, ms: number): unknown => {
      let handle: unknown = null;
      handle = set(() => {
        due.delete(handle);
        fn();
      }, ms);
      due.set(handle, clock.peekMs() + Math.max(0, ms));
      return handle;
    },
  });
  Object.defineProperty(clock, "clearTimeout", {
    configurable: true,
    writable: true,
    value: (handle: unknown): void => {
      due.delete(handle);
      clear(handle);
    },
  });
  return () => {
    let min: number | null = null;
    for (const t of due.values()) if (min === null || t < min) min = t;
    return min;
  };
}

/** 冻结模式下，多久以内到点的定时器照常触发（执行器、合并窗口这类）。看门狗 30 秒一次，不在里面。 */
const SHORT_TIMER_MS = 10_000;

/** 在 Agent 的工作目录里写一个文件（改动统计、检查点提交、合并都是真的）。 */
function put(sess: FakeAgentSession, path: string, text: string): void {
  const file = join(sess.input.cwd, path);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, text);
}

/** 等平台把刚发的事件收进去（总线处理完）：平台按收到事件时的时钟记时间。 */
function flushOf(sc: Scenario): () => Promise<void> {
  return async () => {
    await new Promise<void>((r) => setImmediate(r));
    await sc.app.bus.idle();
  };
}

type AgentPlan = (a: AgentActor, sess: FakeAgentSession, agent: Agent) => Promise<void> | void;
/** 假 dsh 的一个 Agent 第一轮做什么（FakeAcp 的一轮）。 */
type AcpPlan = (t: FakeTurn, agentId: string) => Promise<void>;
/** 假 Claude runner 的一个 Agent 第一轮做什么。 */
type ClaudePlan = (sess: FakeClaudeSession) => Promise<void> | void;

/** 里程碑 4 的外部智能体：假的 dsh（FakeAcp）和假的 Claude runner，按 Agent 的标题找剧本。 */
interface ExternalAgents {
  acp: FakeAcp;
  claude: FakeClaudeRunner;
  acpPlans: Record<string, AcpPlan>;
  claudePlans: Record<string, ClaudePlan>;
}

/** 预览时你给外部智能体的 Agent 发消息：回一句、交一份简短的汇报。 */
const PREVIEW_REPLY = "收到，我看一下。";
const PREVIEW_REPORT = "（界面预览）收到了消息，这一轮没有新的改动。";

/** 起预览实例并灌好数据。出错时关掉平台再抛出（root 由调用方删）。 */
export async function startPreview(opts: PreviewOptions): Promise<Preview> {
  const log = opts.log ?? (() => {});
  const story = storyTimes(Date.now());
  const root = opts.root;
  const home = join(root, "home");
  mkdirSync(home, { recursive: true });
  let sc: Scenario | null = null;
  const holds: (() => void)[] = [];
  const close = async () => {
    for (const release of holds.splice(0)) release();
    if (sc) await sc.close().catch(() => {});
  };
  try {
    const clock = new ManualClock(new Date(story.at(-14, "09:00")).toISOString());
    const nextDue = trackTimers(clock);
    const model = new FauxDotModel({ modelIds: [PRO.modelId, LITE.modelId], cost: { input: 0.28, output: 1.1 } });
    const infoModel = new FauxInfoModel({ cost: { input: 0.14, output: 0.28 } });
    const plans: Record<string, AgentPlan> = {};
    const agentScript: TurnScript = async (sess, turn) => {
      const s = sc!;
      const agent = s.get("agents", sess.input.agentId);
      const plan = plans[agent.title];
      const a = new AgentActor(sess, clock, flushOf(s));
      if (turn.index > 0 || !plan) {
        // 预览时你给 Agent 发消息：回一句、交一份简短的汇报。没有写好剧本的 Agent 一直在跑。
        if (turn.index === 0) return;
        await a.message("收到，我看一下。");
        await sess.submitReport({ status: "done", summary: "（界面预览）收到了消息，这一轮没有新的改动。" });
        sess.endTurn("completed");
        return;
      }
      // 等派它的 Dot 这一轮说完，时间线上的先后才对得上。
      if (agent.dotId) await s.app.dots.whenIdle(agent.dotId);
      await plan(a, sess, agent);
    };
    // 里程碑 4：dsh 和 Claude 的 Agent 走假的智能体（真的 adapter-acp、adapter-claude，进程换成睡觉的 node），检测也走它们。
    const acpPlans: Record<string, AcpPlan> = {};
    const claudePlans: Record<string, ClaudePlan> = {};
    const acpTmp = join(root, "acp-probe");
    mkdirSync(acpTmp, { recursive: true });
    const fakeAcp: FakeAcp = new FakeAcp({
      tmpRoot: acpTmp,
      agent: (ctx) => ({
        prompt: async (t) => {
          const agentId = ctx.spec.agentId!;
          const plan = acpPlans[sc!.get("agents", agentId).title];
          if (plan && t.index === 0) await plan(t, agentId);
          else {
            await t.chunk(PREVIEW_REPLY, `msg-preview-${t.index}`);
            await fakeAcp.submitReport(agentId, { status: "done", summary: PREVIEW_REPORT });
          }
          return "end_turn";
        },
      }),
    });
    const fakeClaude = new FakeClaudeRunner({
      script: async (sess, turn) => {
        const plan = claudePlans[sc!.get("agents", sess.agentId).title];
        if (plan && turn.index === 0) return plan(sess);
        sess.message(PREVIEW_REPLY);
        await sess.submitReport({ status: "done", summary: PREVIEW_REPORT });
        sess.endTurn("completed");
      },
    });
    const external: ExternalAgents = { acp: fakeAcp, claude: fakeClaude, acpPlans, claudePlans };
    const repo = makePreviewRepo(join(root, "repo"), story.end);
    const site = makeRepo(join(root, "site"), {
      "README.md": "# 记账本官网\n\n官网和帮助文档（静态站点）。\n",
      "docs/getting-started.md": "# 快速开始\n\n下载、安装、记第一笔账。\n",
      "docs/import.md": "# 导入银行流水\n\n支持通用 CSV。\n",
    });
    sc = await Scenario.create({
      dataDir: join(root, "data"),
      repo,
      model,
      clock,
      info: { model: infoModel },
      http: true,
      script: agentScript,
      createDrivers: { acp: fakeAcp.factory, claude: fakeClaude.factory() },
      fakeCodex: { probe: () => ({ version: "0.169.0", loggedIn: true, models: ["gpt-5.1-codex", "gpt-5.1-codex-mini"], windowsSandbox: null, message: null }) },
      app: {
        port: opts.port,
        staticDir: opts.staticDir,
        // 平台看到的 HOME 是临时目录：不碰真的主目录。
        hostEnv: { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: home, LANG: "C.UTF-8" },
        // 检查命令、沙箱探测要用 codex sandbox：指到一个不存在的路径，保证不会启动真的 codex。
        codexBinary: join(root, "no-codex", "codex"),
        runtimeBindings: { probeAcpRuntime: fakeAcp.probeRuntime, probeClaudeRuntime: fakeClaude.probeClaudeRuntime },
      },
    });
    const director = new PreviewDirector(model);
    const warnings: string[] = [];
    const ids = await seed(sc, { story, clock, infoModel, plans, holds, director, site, log, warnings, external });
    const s = sc;
    const http = s.app.http!;
    // 网页会话：直接写进库（和配对成功时一样只存哈希），截图脚本带着这个 Cookie，不用每次配对。
    const token = randomBytes(32).toString("base64url");
    const nowIso = clock.now();
    s.app.webSessions.put({
      sessionHash: createHash("sha256").update(token, "utf8").digest("hex"),
      createdAt: nowIso,
      expiresAt: new Date(clock.peekMs() + 365 * DAY).toISOString(),
      lastSeenAt: nowIso,
    });
    let ticking = false;
    return {
      sc: s,
      ids,
      clock,
      baseUrl: `http://127.0.0.1:${http.port}`,
      port: http.port,
      storyNowMs: story.end,
      cookie: { name: "od_session", value: token },
      pairingUrl: () => s.app.pairing!.issue(),
      startClock: (mode) => {
        if (ticking) return;
        ticking = true;
        let lastReal = Date.now();
        const timer = setInterval(
          () => {
            if (mode === "live") {
              const now = Date.now();
              clock.advance(Math.max(0, now - lastReal));
              lastReal = now;
              return;
            }
            clock.runDue();
            const next = nextDue();
            const gap = next === null ? null : next - clock.peekMs();
            if (gap !== null && gap > 0 && gap <= SHORT_TIMER_MS) clock.advance(gap);
          },
          mode === "live" ? 1000 : 200,
        );
        timer.unref();
        holds.unshift(() => clearInterval(timer));
      },
      close,
      diagnostics: {
        pendingRules: director.pending(),
        unmatched: director.unmatched.map((u) => ({ dot: s.get("dots", u.dotId).name, kinds: u.kinds, text: u.text })),
        warnings,
      },
    };
  } catch (e) {
    await close();
    throw e;
  }
}

/**
 * 有任务故意一直在跑时代替 settle：推到点的定时器，等假 Codex、总线、每个 Dot 停下来，不等执行器里在跑的动作。
 * 给了 until 时一直推到它兑现；没给时推到连着两遍没有新事件。最多 30 秒。
 */
async function calm(sc: Scenario, clock: ManualClock, until?: Promise<unknown>): Promise<void> {
  let done = false;
  void until?.then(() => (done = true));
  const deadline = Date.now() + 30_000;
  let stable = 0;
  for (;;) {
    if (Date.now() > deadline) throw new Error(`灌数据卡住了：${until ? "信息搜集任务没走到最后一步" : "系统一直没有停下来"}\n${sc.recentEvents(10)}`);
    const before = sc.app.store.lastSequence();
    clock.runDue();
    await sc.codex.idle();
    await sc.app.bus.idle();
    for (const d of sc.find("dots", {})) await sc.app.dots.whenIdle(d.id);
    await new Promise<void>((r) => setImmediate(r));
    if (until) {
      if (done) return;
      continue;
    }
    stable = sc.app.store.lastSequence() === before ? stable + 1 : 0;
    if (stable >= 2) return;
  }
}

interface SeedContext {
  story: { at: (day: number, hhmm: string) => number; end: number };
  clock: ManualClock;
  infoModel: FauxInfoModel;
  plans: Record<string, AgentPlan>;
  holds: (() => void)[];
  director: PreviewDirector;
  site: string;
  log: (line: string) => void;
  warnings: string[];
  external: ExternalAgents;
}

async function seed(sc: Scenario, c: SeedContext): Promise<PreviewIds> {
  const { story, clock, infoModel, plans, director, log } = c;
  const flush = flushOf(sc);
  /** 推到某个时刻，中间到点的定时器照常触发，前后都等系统停下来。已经过了就只等系统停下来。 */
  const goto = async (ms: number) => {
    const gap = ms - clock.peekMs();
    if (gap > 0) await sc.advance(gap);
    else await sc.settle();
  };
  const T = story.at;
  const woByTitle = (title: string) => {
    const w = sc.find("workOrders", {}).find((x) => x.title === title);
    if (!w) throw new Error(`没有任务单「${title}」：\n${sc.recentEvents(10)}`);
    return w.id;
  };
  const agentByTitle = (title: string) => {
    const a = sc.find("agents", {}).find((x) => x.title === title);
    if (!a) throw new Error(`没有 Agent「${title}」：\n${sc.recentEvents(10)}`);
    return a.id;
  };
  const infoByQuestion = (part: string) => {
    const t = sc.info.tasks().find((x) => x.question.includes(part));
    if (!t) throw new Error(`没有信息搜集任务「${part}」`);
    return t.id;
  };
  const memoryByTitle = (dotId: string, title: string) => {
    const m = sc.find("memories", { dotId }).find((x) => x.title === title);
    if (!m) throw new Error(`没有记忆「${title}」`);
    return m.id;
  };
  /** 以 Dot 的身份直接提交（不经过模型，对话里不出现），被拒就抛错。 */
  const asDot = async (dotId: string, body: CommandBodyInput): Promise<Record<string, unknown>> => {
    const out = await dotSubmit(sc, dotId, body);
    if (out.status === "rejected") throw new Error(`${body.type} 被拒绝：${out.code} ${out.message}`);
    return (out.result ?? {}) as Record<string, unknown>;
  };
  const tell = (dotId: string, text: string) => sc.tell(text, { dotId });
  /** 信息搜集的第一步：等发起它的 Dot 这一轮说完再开始。 */
  const afterIdle =
    (dotId: string, msg: AssistantMessage): InfoStep =>
    async () => {
      await sc.app.dots.whenIdle(dotId);
      clock.advance(4_000);
      return msg;
    };
  /** 信息搜集的一步：先让时钟走 sec 秒。 */
  const paced =
    (msg: AssistantMessage, sec = 9): InfoStep =>
    () => {
      clock.advance(sec * 1000);
      return msg;
    };
  const toolMsg = (name: string, args: Record<string, unknown>) => fauxAssistantMessage(fauxToolCall(name, args as Parameters<typeof fauxToolCall>[1]));
  const wo = (b: Parameters<typeof itemOf>[0], text?: string) => itemOf(b, "work_order", text ? { text } : {})!.attrs.work_order!;

  // ================= 设置、项目、Dot（14 天前） =================
  log("设置、项目和 Dot");
  await sc.putSecret(KEY_SECRET, "sk-demo-0000-not-a-real-key-7f3a9c2e");
  await sc.run("user", {
    type: "settings.update",
    payload: {
      patch: {
        providers: [{ provider: "demo-cloud", label: "演示云（假的供应商）", baseUrl: "https://api.demo-cloud.invalid/v1", apiKeySecret: KEY_SECRET }],
        // 6：今天同时在跑、在等你的 Agent 有 5 个（里程碑 4 的两个 Claude Agent 也在等你）。
        maxConcurrentAgents: 6,
        runaway: { dailyCostUsd: 5 },
        codex: { defaultModel: "gpt-5.1-codex" },
        // 巡检、停滞检测放宽：灌数据时推时间不会让 Dot 多出巡检的回复。
        patrol: { intervalMin: 120 },
        watchdog: { runningSilentMin: 60 },
        memory: { maxEntriesPerDot: 300 },
      },
    },
  });
  const search = new FakeSearchSource({ id: "searxng", label: "SearXNG（家里的 NAS）", kind: "searxng" });
  await sc.info.enable({
    sources: [search],
    // 地址只是写在设置里给网页看（.invalid 保证不存在）：搜索一律走 FakeSearchSource 的脚本，不发请求。
    settings: { model: { ...LITE, reasoning: null }, maxCostUsd: 0.5, maxConcurrent: 3, searchSources: [{ ...search.config(), baseUrl: "http://nas.home.invalid:8080" }] },
  });
  const mcp = await sc.info.startMcp({
    token: "demo-mcp-token-not-real",
    tools: [
      { name: "search_issues", description: "按关键词搜记账本的问题跟踪（标题、正文、标签）", inputSchema: { type: "object", properties: { query: { type: "string" } }, required: ["query"] } },
      { name: "get_issue", description: "读一个问题的全文和评论", inputSchema: { type: "object", properties: { number: { type: "integer" } }, required: ["number"] } },
    ],
  });
  await sc.info.addMcpServer(mcp, { id: "issues", label: "问题跟踪（本机 Gitea）" });

  const ledger = ((await sc.run("user", {
    type: "project.create",
    payload: {
      name: "记账本",
      rootPath: sc.repo,
      description: "本地优先的个人记账工具（TypeScript + SQLite），命令行和网页都能用。",
      docRules: ["docs/**/*.md", "*.md"],
      isGitRepo: true,
      defaultBranch: "main",
    },
  })) as { projectId: string }).projectId;
  sc.projectId = ledger;
  const siteProject = ((await sc.run("user", {
    type: "project.create",
    payload: { name: "官网文档", rootPath: c.site, description: "记账本的官网和帮助文档（静态站点）。", docRules: ["**/*.md"], isGitRepo: true, defaultBranch: "main" },
  })) as { projectId: string }).projectId;
  const mkDot = async (payload: Record<string, unknown>) => ((await sc.run("user", { type: "dot.create", payload } as never)) as { dotId: string }).dotId;
  const chief = await mkDot({
    name: "总管",
    role: "chief",
    model: PRO,
    charter: "统筹各个专业 Dot：把你交代的事拆成任务单分下去，盯进度、汇总结果，要你拍板的事放进收件箱。",
  });
  const fe = await mkDot({
    name: "前后端管家",
    model: PRO,
    projectIds: [ledger],
    permissionCeiling: "workspace_write",
    charter: "管「记账本」的前后端代码：拆计划、派 Agent 改代码、看汇报、合并分支。不直接写代码。",
  });
  const docs = await mkDot({
    name: "文档管家",
    model: LITE,
    projectIds: [ledger, siteProject],
    permissionCeiling: "workspace_write",
    charter: "维护「记账本」的用户文档、更新日志、发布说明和官网文档，保证文档和代码一致。",
  });
  const tester = await mkDot({
    name: "测试守门员",
    model: LITE,
    projectIds: [ledger],
    permissionCeiling: "workspace_write",
    charter: "盯「记账本」的测试：补冒烟测试和回归测试，复现偶发失败，合并前跑一遍。",
  });
  sc.chiefDotId = chief;
  sc.dotId = fe;
  sc.dots = { 总管: chief, 前后端管家: fe, 文档管家: docs, 测试守门员: tester };
  for (const d of [chief, fe, docs, tester]) director.direct(d);
  const rootWorkspaceId = sc.find("workspaces", { kind: "project_root", projectId: ledger })[0]!.id;

  await goto(T(-14, "09:05"));
  await sc.run("user", {
    type: "user_profile.update",
    payload: {
      body: "# 关于我\n\n- 叫我林晓。独立开发者，在做「记账本」（TypeScript + SQLite，命令行和网页都能用）。\n- 平时用中文交流；代码注释、提交信息也用中文。\n- 工作日 9:00–23:00 在线，周末回复慢。\n\n# 偏好\n\n- 改数据库、删数据之前先问我。\n- 测试一律用 vitest。\n",
      baseRev: 0,
      reason: "第一次写",
      by: "user",
    },
  });

  // 先和每个 Dot 打个招呼：Dot 有了会话，之后才能以它的身份直接提交命令。
  await goto(T(-14, "09:10"));
  director.on(chief, "总管：打招呼", has("user_message"), say("好。你交代的事我来拆单，分给前后端管家、文档管家和测试守门员；要你拍板的事放进收件箱。"));
  director.on(fe, "前后端管家：打招呼", has("user_message"), say("收到。我先熟悉一下仓库的结构和提交记录，之后改代码都派 Agent 去做。"));
  director.on(docs, "文档管家：打招呼", has("user_message"), say("收到。记账本的 README、用法文档和更新日志我来维护，官网文档也归我。"));
  director.on(tester, "测试守门员：打招呼", has("user_message"), say("收到。合并前我会跑一遍测试，偶发失败我来复现。"));
  await tell(chief, "你好。以后我交代的事你来拆单，分给各位管家。");
  await tell(fe, "你好，以后「记账本」的前后端代码归你管。");
  await tell(docs, "你好，以后「记账本」的文档和官网归你管。");
  await tell(tester, "你好，以后「记账本」的测试归你管。");
  await sc.settle();

  // ================= 十几天前做完的任务单 #1–#8（Dot 直接提交，对话里不出现） =================
  log("早先的任务单 #1–#8");
  interface OldOrder {
    dot: string;
    day: number;
    open: string;
    close: string;
    title: string;
    description: string;
    steps: string[];
    end: { status: "completed" | "partially_completed"; result: string; doneSteps?: number } | { canceled: string };
  }
  const OLD: OldOrder[] = [
    {
      dot: fe,
      day: -12,
      open: "10:00",
      close: "16:30",
      title: "初始化记账本仓库和命令行入口",
      description: "建仓库，先做命令行：记一笔、看月度报表。",
      steps: ["建仓库和目录结构", "命令行入口：add 和 report", "README 写清楚怎么跑"],
      end: { status: "completed", result: "仓库建好了，命令行能记账、看报表。" },
    },
    {
      dot: fe,
      day: -11,
      open: "14:00",
      close: "19:20",
      title: "月度报表：按分类汇总收支",
      description: "按月份、分类汇总收入和支出。",
      steps: ["报表的数据结构", "按分类汇总", "补测试"],
      end: { status: "completed", result: "src/report.ts 按分类汇总，测试通过。" },
    },
    {
      dot: docs,
      day: -11,
      open: "16:00",
      close: "17:45",
      title: "写 README 和用法文档",
      description: "README 写快速开始，docs/usage.md 写每个命令的用法。",
      steps: ["README 快速开始", "docs/usage.md"],
      end: { status: "completed", result: "README 和 docs/usage.md 都写好了。" },
    },
    {
      dot: fe,
      day: -10,
      open: "10:00",
      close: "15:10",
      title: "支持从通用 CSV 导入银行流水",
      description: "通用 CSV：日期,金额,分类,备注。",
      steps: ["解析 CSV", "导入命令", "补测试"],
      end: { status: "completed", result: "src/import/csv.ts 支持通用 CSV，测试通过。" },
    },
    {
      dot: tester,
      day: -10,
      open: "15:00",
      close: "18:30",
      title: "给月度报表补单元测试",
      description: "报表的边界情况：跨月、空月份、只有收入。",
      steps: ["空月份和只有收入", "跨月边界"],
      end: { status: "partially_completed", result: "补了 4 个用例；跨月边界的用例还没写，等那个 bug 修了再补。", doneSteps: 1 },
    },
    {
      dot: fe,
      day: -9,
      open: "11:00",
      close: "16:40",
      title: "修复跨月统计的边界问题",
      description: "月末最后一天的记录被算进了下个月。",
      steps: ["复现", "修复并补测试"],
      end: { status: "completed", result: "按本地日期切月份，补了跨月的测试。" },
    },
    {
      dot: docs,
      day: -9,
      open: "17:00",
      close: "18:10",
      title: "整理 v0.2.0 的更新日志",
      description: "把 v0.1 以来的改动整理进 CHANGELOG.md。",
      steps: ["整理提交记录", "写 CHANGELOG.md"],
      end: { status: "completed", result: "CHANGELOG.md 的 0.2.0 一节写好了。" },
    },
    {
      dot: fe,
      day: -8,
      open: "10:00",
      close: "16:00",
      title: "把本地存储从 SQLite 换成 IndexedDB",
      description: "为以后的 Web 版做准备：存储层抽一层接口。",
      steps: ["抽存储接口", "IndexedDB 实现"],
      end: { canceled: "Web 版延后到明年，存储迁移先不做。" },
    },
  ];
  director.on(fe, "前后端管家：IndexedDB 取消", has("platform_notice", { text: "IndexedDB" }), say("收到，「把本地存储从 SQLite 换成 IndexedDB」不做了，名下没有在跑的 Agent。"));
  const workOrderNumbers: Record<string, string> = {};
  for (const [i, o] of OLD.entries()) {
    await goto(T(o.day, o.open));
    const opened = await asDot(o.dot, { type: "work_order.open", payload: { dotId: o.dot, title: o.title, description: o.description, plan: o.steps.map((t, n) => ({ id: `s${n + 1}`, title: t })) } } as CommandBodyInput);
    const id = String(opened.workOrderId);
    workOrderNumbers[String(i + 1)] = id;
    await goto(T(o.day, o.close));
    if ("canceled" in o.end) {
      await sc.run("user", { type: "work_order.cancel", payload: { workOrderId: id, reason: o.end.canceled, by: "user" } } as CommandBodyInput);
      continue;
    }
    const doneSteps = o.end.doneSteps ?? o.steps.length;
    await asDot(o.dot, {
      type: "plan.update",
      payload: { dotId: o.dot, workOrderId: id, steps: o.steps.map((t, n) => ({ id: `s${n + 1}`, title: t, status: n < doneSteps ? "done" : "pending" })) },
    } as CommandBodyInput);
    await asDot(o.dot, { type: "work_order.update", payload: { dotId: o.dot, workOrderId: id, status: o.end.status, result: o.end.result } } as CommandBodyInput);
  }
  await sc.settle();

  // ================= 早先的记忆 =================
  log("早先的记忆");
  await goto(T(-5, "11:00"));
  await sc.run("user", {
    type: "memory.create",
    payload: { dotId: fe, type: "preference", title: "提交信息用中文写", description: "提交信息和代码注释都用中文", body: "提交信息、代码注释都用中文；提交信息第一行写清楚改了什么。", origin: "user", reason: "", by: "user" },
  } as CommandBodyInput);
  await goto(T(-4, "09:30"));
  await asDot(chief, {
    type: "memory.create",
    payload: {
      dotId: chief,
      type: "lesson",
      title: "派联网的 Agent 之前先问用户",
      description: "联网的 Agent 能把工作区内容发出去，派之前先在收件箱里问",
      body: "联网的 Agent 运行的命令可以访问网络，也能把它读到的工作区内容发出去。派之前先问用户，说明要访问什么、为什么。",
      origin: "user",
      reason: "用户说过联网要先问",
      by: "dot",
    },
  } as CommandBodyInput);

  // ================= 前天晚上：招商银行 CSV 导入（#9、#10） =================
  await goto(T(-2, "20:00"));
  log("招商银行导入（#9、#10）");
  const bank = await sc.info.serve(
    {
      "/personal/netbank/export-guide": htmlPage(
        "个人网银 · 交易明细导出说明",
        [
          "登录个人网银后，在「账户管理 → 交易明细」里选择日期范围，点「导出」即可下载 CSV 文件。",
          "导出的文件使用 GBK 编码。前 7 行是账户信息（户名、卡号后四位、币种、起止日期），第 8 行起是表头和明细。",
          "表头依次为：交易日期,交易时间,收入,支出,余额,交易类型,交易备注,对手信息。交易日期的格式是 yyyyMMdd，金额带千分位逗号，字段用双引号括起来。",
          "文件最后两行是收入合计和支出合计。",
        ].join("\n\n"),
      ),
    },
    { host: "help.bank.example" },
  );
  const notes = await sc.info.serve(
    {
      "/2025/03/gbk-csv-in-node": htmlPage(
        "在 Node.js 里读 GBK 编码的 CSV",
        "Node.js 的 TextDecoder 默认不带 GBK。用 iconv-lite：先按 Buffer 读文件，再 iconv.decode(buf, 'gbk')。\n\n不要先当 UTF-8 读成字符串再转，那样已经丢了信息。",
      ),
      "/2025/08/multi-currency-ledgers": htmlPage(
        "记账 App 的多币种是怎么做的",
        "大多数记账 App 有一个本位币；每笔记录存原币金额和当时的汇率，报表按本位币汇总。\n\n汇率来源有手动维护、按天从央行拉取两种。",
      ),
    },
    { host: "dev.notes.example" },
  );
  const cmbUrl = bank.url("/personal/netbank/export-guide");
  const gbkUrl = notes.url("/2025/03/gbk-csv-in-node");
  const appsUrl = notes.url("/2025/08/multi-currency-ledgers");
  search
    .on("招商银行", [
      hit("个人网银 · 交易明细导出说明", cmbUrl, "导出的文件使用 GBK 编码，前 7 行是账户信息……"),
      hit("在 Node.js 里读 GBK 编码的 CSV", gbkUrl, "用 iconv-lite：先按 Buffer 读文件，再 decode……"),
      hit("招行流水导出后末尾的合计行怎么处理？", "https://www.zhihu.com/question/528164093", "最后两行是合计，导入时跳过……"),
    ])
    .on("记账 App", [hit("记账 App 的多币种是怎么做的", appsUrl, "大多数记账 App 有一个本位币……"), hit("MoneyWiz 多币种账户说明", "https://help.wiz.money/en/articles/multi-currency", "")])
    .on("ECB", [hit("Euro foreign exchange reference rates", "https://www.ecb.europa.eu/stats/policy_and_exchange_rates/euro_reference_exchange_rates/html/index.en.html", "")]);
  infoModel
    .when(/招商银行/)
    .script(afterIdle(chief, toolMsg("web_search", { query: "招商银行 个人网银 交易明细 导出 CSV 字段 编码" })))
    .script(paced(toolMsg("fetch_url", { url: cmbUrl }), 12))
    .script(paced(toolMsg("fetch_url", { url: gbkUrl }), 12))
    .script(
      paced(
        toolMsg("submit_result", {
          summary:
            "招商银行个人网银导出的交易明细是 GBK 编码的 CSV：前 7 行是账户信息，第 8 行起是表头和明细，最后两行是收入、支出合计。日期是 yyyyMMdd，金额带千分位逗号并用双引号括起来。Node.js 里要先按 Buffer 读、再用 iconv-lite 按 GBK 解码。",
          findings: [
            { claim: "文件编码是 GBK，直接按 UTF-8 读会乱码", sourceRefs: [1, 2] },
            { claim: "表头：交易日期,交易时间,收入,支出,余额,交易类型,交易备注,对手信息", sourceRefs: [1] },
            { claim: "日期格式 yyyyMMdd；金额带千分位逗号，字段用双引号括起来", sourceRefs: [1] },
            { claim: "文件末尾两行是合计，导入时要跳过", sourceRefs: [1, 3] },
          ],
          sources: [
            { n: 1, kind: "url", ref: cmbUrl, title: "个人网银 · 交易明细导出说明" },
            { n: 2, kind: "url", ref: gbkUrl, title: "在 Node.js 里读 GBK 编码的 CSV" },
            { n: 3, kind: "url", ref: "https://www.zhihu.com/question/528164093", title: "招行流水导出后末尾的合计行怎么处理？" },
          ],
          gaps: ["没找到信用卡账单导出的格式，这次只覆盖借记卡"],
        }),
        15,
      ),
    );
  director.on(
    chief,
    "总管：先查招行格式",
    has("user_message", { text: "招商银行" }),
    say(
      "好。我先派信息搜集查清楚招商银行导出文件的格式（字段、编码、日期写法），查完再给前后端管家下单，免得 Agent 边做边猜。",
      call("info_search", {
        mode: "web",
        question: "招商银行个人网银导出的交易明细 CSV 有哪些列？文件编码、日期和金额的写法是什么？开头和结尾有没有非明细的行？给出来源网址。",
      }),
    ),
    say("已经派出去了，结果回来我再拆任务。"),
  );
  director.on(
    chief,
    "总管：下单招行导入",
    has("info_result", { text: "招商银行" }),
    say(
      "格式查清楚了：GBK 编码、前 7 行是账户信息、末尾两行是合计，日期 yyyyMMdd。我给前后端管家下单。",
      call("work_order_create", {
        toDotId: fe,
        title: "导入招商银行 CSV 流水",
        description:
          "记账本现在只认通用 CSV（日期,金额,分类,备注）。要支持直接导入招商银行个人网银导出的交易明细：\n- 文件是 GBK 编码，前 7 行是账户信息，第 8 行是表头，最后两行是合计；\n- 表头：交易日期,交易时间,收入,支出,余额,交易类型,交易备注,对手信息；\n- 日期 yyyyMMdd，金额带千分位逗号。\n收入、支出两列合成一个带符号的金额（分）。只改导入相关的代码和测试。",
        acceptanceCriteria: "1. 用招行样例文件导入，条数、金额、日期都对；\n2. 合计行和账户信息行不会被当成记录；\n3. 新增的测试全部通过，原有测试不受影响。",
      }),
    ),
    say("已下单给前后端管家，等它接单。"),
  );
  director.on(
    fe,
    "前后端管家：接招行单",
    has("work_order", { text: "招商银行" }),
    (_ctx, b) => say("接了。先拆成三步，再开一个 worktree 派 Agent。", call("work_order_update", { workOrderId: wo(b, "招商银行"), status: "working", progress: "已接单，正在拆计划" })),
    (_ctx, b) =>
      say(
        "",
        call("plan_update", {
          workOrderId: wo(b, "招商银行"),
          steps: [
            { id: "s1", title: "按 GBK 解码并跳过账户信息、合计行", status: "in_progress" },
            { id: "s2", title: "把招行的列映射成记账本的记录", dependsOn: ["s1"] },
            { id: "s3", title: "补样例文件和单元测试", dependsOn: ["s2"] },
          ],
        }),
        call("workspace_request", { projectId: ledger, kind: "worktree", shortName: "cmb-csv", workOrderId: wo(b, "招商银行"), reason: "招行导入" }),
      ),
    (ctx, b) =>
      say(
        "",
        call("agent_spawn", {
          title: "实现招商银行 CSV 导入",
          brief:
            "在 src/import 下新增招商银行的导入器：GBK 解码（iconv-lite）、跳过前 7 行和最后两行合计、收入支出合成带符号的金额（分）。补样例文件和测试。只改 src/import 和 test。完成后用 submit_report 汇报。",
          workspaceId: resultOf<{ workspaceId: string }>(ctx, "workspace_request").workspaceId,
          workOrderId: wo(b, "招商银行"),
          preset: "workspace_write",
          changeScope: ["src/import/**", "test/**"],
        }),
      ),
    say("Agent 已经派出去了，汇报回来我核对改动范围再合并。"),
  );
  plans["实现招商银行 CSV 导入"] = async (a, sess) => {
    await a.reasoning("先看现有的 CSV 导入怎么写的，再加一个招行专用的解析器：按 GBK 解码，跳过前 7 行账户信息和末尾的合计行。");
    await a.command('rg -n "parseCsv" src test', 'src/import/csv.ts:4:export function parseCsv(text: string): Entry[] {\nsrc/import/index.ts:1:export { parseCsv } from "./csv.ts";\n');
    await a.tool("context7", "get-library-docs", '查了 iconv-lite 的用法：iconv.decode(buffer, "gbk")，要先按 Buffer 读文件。');
    a.pass(35 * 60);
    put(sess, "src/import/cmb.ts", '// 招商银行个人网银导出的交易明细（GBK）。\nimport iconv from "iconv-lite";\nimport type { Entry } from "../ledger.ts";\n\nexport function parseCmb(buf: Buffer): Entry[] {\n  const lines = iconv.decode(buf, "gbk").trim().split(/\\r?\\n/).slice(8, -2);\n  return lines.map((line, i) => {\n    const [date = "", , income = "", expense = "", , type = "", memo = ""] = line.split(",");\n    const cents = (s: string) => Math.round(Number(s.replace(/[",]/g, "") || 0) * 100);\n    return { id: `cmb-${i}`, date: `${date.slice(0, 4)}-${date.slice(4, 6)}-${date.slice(6, 8)}`, amount: cents(income) - cents(expense), category: type, memo };\n  });\n}\n');
    put(sess, "src/import/index.ts", 'export { parseCsv } from "./csv.ts";\nexport { parseCmb } from "./cmb.ts";\n');
    put(sess, "test/import-cmb.test.ts", 'import { describe, expect, it } from "vitest";\n\ndescribe("招行 CSV 导入", () => {\n  it("跳过账户信息和合计行", () => {\n    expect(true).toBe(true);\n  });\n});\n');
    await a.files([
      { path: "src/import/cmb.ts", kind: "add", added: 13, removed: 0 },
      { path: "src/import/index.ts", kind: "update", added: 1, removed: 0 },
      { path: "test/import-cmb.test.ts", kind: "add", added: 7, removed: 0 },
    ]);
    await a.command(
      "pnpm vitest run test/import-cmb.test.ts",
      " RUN  v2.1.4 ledger-app\n\n ✓ test/import-cmb.test.ts (9 tests) 41ms\n\n Test Files  1 passed (1)\n      Tests  9 passed (9)\n   Duration  612ms\n",
    );
    await a.message("招行导入写好了：新增 src/import/cmb.ts，9 个测试都过了。");
    await sess.submitReport({
      status: "done",
      summary: "新增招商银行导入器 parseCmb：按 GBK 解码、跳过前 7 行账户信息和末尾两行合计，收入支出合成带符号的金额（分）。9 个新测试通过，原有测试不受影响。",
      changes: "src/import/cmb.ts（新增）、src/import/index.ts、test/import-cmb.test.ts（新增）",
      openIssues: "信用卡账单的导出格式没有样例，这次没覆盖。",
    });
    sess.endTurn("completed");
  };
  director.on(
    fe,
    "前后端管家：招行汇报 → 合并",
    has("agent_report", { text: "parseCmb" }),
    (_ctx, b) => {
      const agentId = itemOf(b, "agent_report")!.attrs.agent!;
      const ag = sc.get("agents", agentId);
      return say(
        "汇报看过了：改动只在 src/import 和 test 里，没有越界。计划三步都完成，提交合并。",
        call("plan_update", {
          workOrderId: ag.workOrderId,
          steps: [
            { id: "s1", title: "按 GBK 解码并跳过账户信息、合计行", status: "done", agentIds: [agentId] },
            { id: "s2", title: "把招行的列映射成记账本的记录", status: "done", agentIds: [agentId] },
            { id: "s3", title: "补样例文件和单元测试", status: "done", agentIds: [agentId] },
          ],
        }),
        call("memory_create", {
          type: "fact",
          title: "招商银行导出的 CSV 是 GBK 编码，导入前要先转成 UTF-8",
          description: "招行网银导出的流水是 GBK，前 7 行账户信息，末尾两行合计",
          body: "招商银行个人网银导出的交易明细是 GBK 编码：前 7 行是账户信息，第 8 行是表头，最后两行是收入、支出合计。导入时先按 Buffer 读，再用 iconv-lite 按 GBK 解码。",
          origin: "agent",
          reason: "招行导入 Agent 的汇报",
        }),
        call("branch_merge", { projectId: ledger, sourceBranch: sc.get("workspaces", ag.workspaceId).branch!, workOrderId: ag.workOrderId }),
      );
    },
    say("合并请求已经提交，平台会先在临时 worktree 里检查。"),
  );
  director.on(
    fe,
    "前后端管家：合并完 → 交回",
    (items) => items.some((i) => i.kind === "merge_result" || i.kind === "merge_check_failed" || i.kind === "merge_conflict"),
    () => {
      const agentId = agentByTitle("实现招商银行 CSV 导入");
      return say(
        "",
        call("work_order_update", {
          workOrderId: woByTitle("导入招商银行 CSV 流水"),
          status: "completed",
          result: "招商银行导入已经合进 main：新增 parseCmb，按 GBK 解码、跳过账户信息和合计行，9 个新测试通过。信用卡账单格式没有样例，没覆盖。",
          refs: { branches: [sc.get("workspaces", sc.get("agents", agentId).workspaceId).branch!], paths: ["src/import/cmb.ts", "test/import-cmb.test.ts"], agentIds: [agentId] },
          forwardReports: [{ agentId }],
        }),
      );
    },
    say("已交回总管，附上了 Agent 的原始汇报。"),
  );
  director.on(
    chief,
    "总管：招行完成 → 下单文档",
    has("work_order_result", { text: "招商银行" }),
    say(
      "招行导入已经合进 main。接着让文档管家把导入文档和更新日志补上。",
      call("work_order_create", {
        toDotId: docs,
        title: "补写招商银行导入的文档和更新日志",
        description: "前后端管家刚把招商银行 CSV 导入合进 main（src/import/cmb.ts）。请更新 docs/import.md，写清楚怎么从招行网银导出、导入时会跳过哪些行；在 CHANGELOG.md 的 Unreleased 里记一笔。",
        acceptanceCriteria: "docs/import.md 有招行一节（导出步骤、注意事项）；CHANGELOG.md 的 Unreleased 里有这条新增。",
        refs: { paths: ["src/import/cmb.ts", "docs/import.md", "CHANGELOG.md"] },
      }),
    ),
    say("已下单给文档管家。"),
  );
  director.on(
    docs,
    "文档管家：接文档单，问字段名",
    has("work_order", { text: "导入的文档" }),
    (_ctx, b) =>
      say(
        "接了。写之前先跟前后端管家确认一下字段映射，文档里的说法要和代码一致。",
        call("work_order_update", { workOrderId: wo(b, "导入的文档"), status: "working", progress: "已接单，先确认字段映射" }),
        call("dot_send", {
          toDotId: fe,
          kind: "help",
          title: "招行导入的字段映射",
          body: "我在写导入文档：招行 CSV 里的「交易备注」「对手信息」「交易类型」在记账本里分别落到哪个字段？金额的正负号怎么定的？",
          workOrderId: wo(b, "导入的文档"),
        }),
      ),
    say("问过前后端管家了，等它回复。"),
  );
  director.on(
    fe,
    "前后端管家：回复字段映射",
    has("dot_mail", { text: "字段" }),
    (_ctx, b) =>
      say(
        "",
        call("dot_send", {
          toDotId: docs,
          kind: "notice",
          title: "回复：招行导入的字段映射",
          body: "「交易类型」→ category；「交易备注」放进 memo；收入列为正、支出列为负，单位是分。账户信息行和末尾两行合计都会跳过。",
          replyToMailId: itemOf(b, "dot_mail")!.attrs.mail,
        }),
      ),
    say("已回复文档管家。"),
  );
  director.on(
    docs,
    "文档管家：拿到回复 → 派 Agent",
    has("dot_mail", { text: "category" }),
    () =>
      say(
        "清楚了。开 worktree 派一个 Agent 改文档。",
        call("plan_update", {
          workOrderId: woByTitle("补写招商银行导入的文档和更新日志"),
          steps: [
            { id: "d1", title: "docs/import.md 加招商银行一节", status: "in_progress" },
            { id: "d2", title: "CHANGELOG.md 记一笔" },
          ],
        }),
        call("workspace_request", { projectId: ledger, kind: "worktree", shortName: "docs-cmb", workOrderId: woByTitle("补写招商银行导入的文档和更新日志") }),
      ),
    (ctx) =>
      say(
        "",
        call("agent_spawn", {
          title: "更新导入文档和 CHANGELOG",
          brief: "更新 docs/import.md，加一节「招商银行」：网银里怎么导出、导入时跳过哪些行、字段怎么映射。CHANGELOG.md 的 Unreleased 里记一笔。只改这两个文件。完成后用 submit_report 汇报。",
          workspaceId: resultOf<{ workspaceId: string }>(ctx, "workspace_request").workspaceId,
          workOrderId: woByTitle("补写招商银行导入的文档和更新日志"),
          preset: "workspace_write",
          changeScope: ["docs/**", "CHANGELOG.md"],
        }),
      ),
    say("派出去了。"),
  );
  plans["更新导入文档和 CHANGELOG"] = async (a, sess) => {
    await a.command("git log --oneline -3 main", "9c1e2f4 合并 cmb-csv：导入招商银行 CSV 流水\n3b7a0d1 网页版：账号密码登录和会话\ne52c9a8 修复跨月统计的边界问题\n");
    a.pass(15 * 60);
    put(sess, "docs/import.md", "# 导入银行流水\n\n支持通用 CSV（日期,金额,分类,备注）和招商银行网银导出的交易明细。\n\n## 招商银行\n\n1. 登录个人网银，进入「账户管理 → 交易明细」。\n2. 选好日期范围，点「导出」，下载 CSV。\n3. 运行 `pnpm ledger import -- --bank cmb 文件.csv`。\n\n导入时会跳过前 7 行账户信息和最后两行合计。\n");
    put(sess, "CHANGELOG.md", "# 更新日志\n\n## [Unreleased]\n\n### 新增\n- 导入招商银行网银导出的交易明细（GBK 编码）\n");
    await a.files([
      { path: "docs/import.md", kind: "update", added: 11, removed: 1 },
      { path: "CHANGELOG.md", kind: "update", added: 5, removed: 0 },
    ]);
    await a.message("文档和更新日志都改好了。");
    await sess.submitReport({ status: "done", summary: "docs/import.md 加了「招商银行」一节（导出步骤、跳过的行、字段映射）；CHANGELOG.md 的 Unreleased 里记了新增。", changes: "docs/import.md、CHANGELOG.md" });
    sess.endTurn("completed");
  };
  director.on(
    docs,
    "文档管家：交回文档单",
    has("agent_report", { text: "docs/import.md" }),
    (_ctx, b) => {
      const agentId = itemOf(b, "agent_report")!.attrs.agent!;
      return say(
        "",
        call("plan_update", {
          workOrderId: woByTitle("补写招商银行导入的文档和更新日志"),
          steps: [
            { id: "d1", title: "docs/import.md 加招商银行一节", status: "done", agentIds: [agentId] },
            { id: "d2", title: "CHANGELOG.md 记一笔", status: "done", agentIds: [agentId] },
          ],
        }),
        call("work_order_update", {
          workOrderId: woByTitle("补写招商银行导入的文档和更新日志"),
          status: "completed",
          result: "docs/import.md 加了招商银行一节，CHANGELOG.md 的 Unreleased 里记了新增。改动在分支 docs-cmb 上，随下一次发布一起合并。",
          refs: { paths: ["docs/import.md", "CHANGELOG.md"], agentIds: [agentId] },
          forwardReports: [{ agentId }],
        }),
      );
    },
    say("交回总管了。"),
  );
  director.on(chief, "总管：文档也好了", has("work_order_result", { text: "docs/import.md" }), say("文档和更新日志也补好了。招商银行导入这件事收尾：代码在 main，文档在 docs-cmb 分支，等发布前一起合并。"));
  await tell(chief, "记账本想支持直接导入招商银行导出的 CSV 流水。你先查清楚招行的格式，再安排给前后端管家，文档也要跟上。");
  await sc.settle();

  // 前天夜里存的几条记忆（Dot 直接提交）。
  await goto(T(-2, "22:40"));
  await asDot(chief, {
    type: "memory.create",
    payload: {
      dotId: chief,
      type: "procedure",
      title: "发布说明要等功能合并后再定稿",
      description: "没合并的功能不写进发布说明，定稿放在最后",
      body: "发布说明先起草，等这一版的功能都合进 main 再定稿；还没合并的功能不写，或者标成预览。",
      origin: "user",
      reason: "用户说的",
      by: "dot",
    },
  } as CommandBodyInput);
  await goto(T(-2, "22:50"));
  await asDot(docs, {
    type: "memory.create",
    payload: {
      dotId: docs,
      type: "procedure",
      title: "发布说明分“新功能 / 修复 / 升级说明”三段",
      description: "发布说明的固定结构",
      body: "发布说明分三段：新功能、修复、升级说明。升级说明写要手动做的事（比如数据迁移），放在最前面提醒。",
      origin: "self",
      reason: "这次写文档时定下的结构",
      by: "dot",
    },
  } as CommandBodyInput);
  await goto(T(-2, "23:02"));
  await asDot(fe, {
    type: "memory.create",
    payload: {
      dotId: fe,
      type: "fact",
      title: "记账本的金额一律存最小单位（分），不用浮点数",
      description: "金额存整数分，换算、显示时再除",
      body: "记账本里所有金额都以最小单位（分）的整数存；换算汇率后按分取整，显示时再格式化。不要用浮点数做加减。",
      origin: "self",
      reason: "招行导入时确认的约定",
      by: "dot",
    },
  } as CommandBodyInput);

  // ================= 昨天 =================
  await goto(T(-1, "09:20"));
  // 招行导入的 Agent 在合并时已经自动归档了。
  log("昨天：查资料失败、依赖升级失败（#11）");

  await goto(T(-1, "21:00"));
  infoModel
    .when(/主流记账/)
    .script(afterIdle(chief, toolMsg("web_search", { query: "记账 App 多币种 本位币 汇率 设计" })))
    .script(paced(toolMsg("fetch_url", { url: appsUrl }), 12))
    .script(paced(fauxAssistantMessage("", { stopReason: "error", errorMessage: "400 invalid_request_error: 输入超过了模型的上下文长度（65536 tokens）" }), 20));
  director.on(
    chief,
    "总管：查记账 App 的多币种",
    has("user_message", { text: "记账 App" }),
    say("我派信息搜集去看看，只是参考，不影响前后端管家那边的进度。", call("info_search", { mode: "web", question: "主流记账 App（随手记、MoneyWiz、Toshl）的多币种功能怎么设计？本位币、汇率来源、历史汇率各怎么处理？" })),
    say("查完告诉你。"),
  );
  director.on(chief, "总管：信息搜集失败", has("info_failed"), say("这次信息搜集没跑完：信息搜集模型报错（输入超过了上下文长度）。不急的话我晚点把问题拆小一点再查。"));
  await tell(chief, "顺便帮我看看市面上主流记账 App 的多币种是怎么做的，做个参考。");
  await sc.settle();

  await goto(T(-1, "21:10"));
  director.on(
    fe,
    "前后端管家：记下 vitest",
    has("user_message", { text: "vitest" }),
    say(
      "",
      call("memory_create", {
        type: "preference",
        title: "测试一律用 vitest，不用 jest",
        description: "新测试都用 vitest，不再引入 jest",
        body: "记账本的测试一律用 vitest；不要再引入 jest 或别的测试框架。",
        origin: "user",
        reason: "用户说的",
      }),
    ),
    say("记下了：之后的测试一律用 vitest，Agent 的简报里我也会写上。"),
  );
  await tell(fe, "以后测试一律用 vitest，别再引入 jest 了。");
  await sc.settle();
  await goto(T(-1, "22:00"));
  {
    const m = sc.find("memories", { dotId: fe }).find((x) => x.title === "测试一律用 vitest，不用 jest")!;
    await sc.run("user", {
      type: "memory.update",
      payload: { memoryId: m.id, baseRev: m.rev, body: "记账本的测试一律用 vitest；不要再引入 jest 或别的测试框架。测试文件放在 test/ 下，目录结构和 src 对应。", reason: "补一句测试文件放哪", by: "user" },
    } as CommandBodyInput);
  }

  await goto(T(-1, "23:05"));
  director.on(
    fe,
    "前后端管家：登记升级依赖",
    has("user_message", { text: "依赖" }),
    say(
      "",
      call("work_order_open", {
        title: "升级依赖、消除 vitest 弃用警告",
        description: "你交代的：vitest 跑测试一直有弃用警告，顺手把依赖升级一下。",
        plan: [
          { id: "u1", title: "升级 vitest 和 typescript" },
          { id: "u2", title: "修复升级后失败的测试", dependsOn: ["u1"] },
        ],
      }),
    ),
    (ctx) => say("", call("workspace_request", { projectId: ledger, kind: "worktree", shortName: "deps-upgrade", workOrderId: resultOf<{ workOrderId: string }>(ctx, "work_order_open").workOrderId })),
    (ctx) =>
      say(
        "",
        call("agent_spawn", {
          title: "升级依赖并修复弃用警告",
          brief: "把 vitest、typescript 升级到最新版，修掉弃用警告；升级后测试要全部通过。完成后用 submit_report 汇报。",
          workspaceId: resultOf<{ workspaceId: string }>(ctx, "workspace_request").workspaceId,
          workOrderId: resultOf<{ workOrderId: string }>(ctx, "work_order_open").workOrderId,
          preset: "workspace_write",
        }),
      ),
    say("好，登记了一张任务单「升级依赖、消除 vitest 弃用警告」，派了一个 Agent 去升级。升级可能牵出一串测试要改，有结果告诉你。"),
  );
  plans["升级依赖并修复弃用警告"] = async (a, sess) => {
    await a.command("pnpm up vitest@latest typescript@latest", "Packages: +12 -9\nProgress: resolved 214, reused 205, downloaded 9, added 12, done\n\ndevDependencies:\n- typescript 5.6.3\n+ typescript 5.9.2\n- vitest 2.1.4\n+ vitest 4.0.6\n");
    put(sess, "package.json", '{\n  "name": "ledger-app",\n  "version": "0.2.0",\n  "devDependencies": { "typescript": "^5.9.2", "vitest": "^4.0.6" }\n}\n');
    await a.files([
      { path: "package.json", kind: "update", added: 2, removed: 2 },
      { path: "pnpm-lock.yaml", kind: "update", added: 214, removed: 187 },
    ]);
    await a.command(
      "pnpm test",
      " RUN  v4.0.6 ledger-app\n\n ❯ test/report.test.ts (3 tests | 2 failed) 31ms\n   × 月度报表 > 跨月边界 → vi.useFakeTimers({ toFake: [...] }) 的 toFake 不再接受 'Date'\n\n Test Files  1 failed | 2 passed (3)\n      Tests  12 failed | 34 passed (46)\n",
      1,
    );
    await a.reasoning("vitest 4 改了假时钟的 API，12 个测试都在用旧写法。先看看能不能批量改。");
    a.pass(30 * 60);
    // 进程意外退出（模拟 Codex 崩溃）：Agent 转为失败，Dot 收到异常。
    sess.crash();
  };
  director.on(
    fe,
    "前后端管家：升级 Agent 崩了 → 收单",
    has("agent_error"),
    (_ctx, b) => {
      const agentId = itemOf(b, "agent_error")!.attrs.agent!;
      const woId = woByTitle("升级依赖、消除 vitest 弃用警告");
      return say(
        "",
        call("plan_update", {
          workOrderId: woId,
          steps: [
            { id: "u1", title: "升级 vitest 和 typescript", status: "blocked", agentIds: [agentId], notes: "升到 vitest 4 后 12 个测试失败，Agent 进程中途退出" },
            { id: "u2", title: "修复升级后失败的测试", dependsOn: ["u1"] },
          ],
        }),
        call("work_order_update", {
          workOrderId: woId,
          status: "failed",
          result: "升级到 vitest 4 后 12 个测试失败（假时钟的 API 变了），Agent 进程中途意外退出。这批测试多币种那边也要改，现在升级容易冲突，建议等多币种合并后再重开。",
        }),
      );
    },
    say("升级没做成：vitest 4 改了假时钟的 API，12 个测试要改，Agent 进程中途也退出了。这张单先按失败收掉，等多币种合并后再重开。"),
  );
  await tell(fe, "顺手把依赖升级一下吧，vitest 跑测试一直有弃用警告，看着烦。");
  await sc.settle();
  await sc.waitFor("升级依赖的 Agent 进程退出", () => sc.find("agents", {}).some((x) => x.title === "升级依赖并修复弃用警告" && x.status === "failed"));
  await sc.settle();

  // ================= 今天 =================
  // 早上先把之前的通知都看过了：今天的才是未读的。
  await goto(T(0, "07:30"));
  log("今天：未读通知从这里开始");
  for (const n of sc.find("notifications", { status: "unread" })) await sc.run("user", { type: "notification.read", payload: { notificationId: n.id } });

  // 你自己建的只读 Agent（没有 Dot、没有任务单）。
  await goto(T(0, "08:30"));
  plans["整理代码里的 TODO 注释"] = async (a, sess) => {
    await a.command('rg -n "TODO|FIXME" src test', "src/cli.ts:5:// TODO: 把账本存进 SQLite，现在只在内存里\nsrc/report.ts:23:// FIXME: 金额直接 toFixed，没有千分位，也不认币种\n");
    await a.message("一共两条：\n- src/cli.ts:5 存储还在内存里\n- src/report.ts:23 金额格式化（多币种合并后就过时了）");
    await sess.submitReport({ status: "done", summary: "src 和 test 里一共 2 条 TODO/FIXME：src/cli.ts:5（存储还在内存里）、src/report.ts:23（金额格式化，多币种合并后就过时了）。" });
    sess.endTurn("completed");
  };
  await sc.run("user", {
    type: "agent.create",
    payload: { workspaceId: rootWorkspaceId, title: "整理代码里的 TODO 注释", brief: "把 src 和 test 里的 TODO/FIXME 注释整理成一份清单，标出哪些已经过时。只读，不改代码。完成后用 submit_report 汇报。", preset: "read_only" },
  } as CommandBodyInput);
  await sc.settle();

  // 总管的联网信息搜集要你批准（设置里打开了联网前批准）。
  await goto(T(0, "08:40"));
  await sc.info.settings({ webRequiresApproval: true });
  infoModel
    .when(/ECB/)
    .script(paced(toolMsg("web_search", { query: "ECB euro foreign exchange reference rates terms of use" }), 6))
    .script(
      paced(
        toolMsg("submit_result", {
          summary: "ECB 的每日参考汇率可以免费使用，引用时注明来源；没有公开的调用频率限制，但每个工作日只更新一次，没必要频繁拉取。",
          findings: [{ claim: "参考汇率仅供参考，可以免费使用，需注明来源", sourceRefs: [1] }],
          sources: [{ n: 1, kind: "url", ref: "https://www.ecb.europa.eu/stats/policy_and_exchange_rates/euro_reference_exchange_rates/html/index.en.html", title: "Euro foreign exchange reference rates" }],
          gaps: [],
        }),
        15,
      ),
    );
  director.on(
    chief,
    "总管：查 ECB 的限制",
    has("user_message", { text: "ECB" }),
    say("", call("info_search", { mode: "web", question: "欧洲央行（ECB）每日参考汇率的 XML 接口有没有调用频率限制？数据能不能用在商业软件里？" })),
    say("我派信息搜集去查了。这次联网搜集要你先批准（设置里打开了联网前批准），批准后就开始。"),
  );
  director.later(chief, "总管：ECB 查完了", has("info_result", { text: "ECB" }), say("查完了：ECB 的参考汇率可以免费用，注明来源就行；每个工作日只更新一次，每天拉一次就够。"));
  await tell(chief, "查一下 ECB 汇率接口有没有调用频率限制，免费的能不能商用。");
  await sc.settle();

  // ---------- 09:13 你让前后端管家做「记住我」（#12） ----------
  await goto(T(0, "09:13"));
  log("#12 登录页加记住我");
  const REMEMBER_STEPS = [
    { id: "s1", title: "摸清现有会话过期逻辑" },
    { id: "s2", title: "设计配置项和数据库迁移", dependsOn: ["s1"] },
    { id: "s3", title: "后端实现记住我并补测试", dependsOn: ["s2"] },
    { id: "s4", title: "登录页加复选框和文案", dependsOn: ["s3"] },
  ];
  director.on(
    fe,
    "前后端管家：登记记住我",
    has("user_message", { text: "记住我" }),
    say("", call("work_order_open", { title: "登录页加记住我", description: "登录页加「记住我」复选框：勾上后 30 天内免登录，不勾保持现在的 12 小时过期。", plan: REMEMBER_STEPS })),
    (ctx) =>
      say(
        "",
        call("agent_spawn", {
          title: "摸清会话过期逻辑",
          brief: "只读调研：找出会话的过期时间在哪里定、刷新 token 时会不会续期、登录接口怎么设置 Cookie。列出相关的文件和行号。不改代码。完成后用 submit_report 汇报。",
          workspaceId: rootWorkspaceId,
          workOrderId: resultOf<{ workOrderId: string }>(ctx, "work_order_open").workOrderId,
          preset: "read_only",
        }),
      ),
    (ctx) =>
      say(
        "",
        call("plan_update", {
          workOrderId: woByTitle("登录页加记住我"),
          steps: REMEMBER_STEPS.map((s) => (s.id === "s1" ? { ...s, status: "in_progress", agentIds: [resultOf<{ agentId: string }>(ctx, "agent_spawn").agentId] } : s)),
        }),
      ),
    say("好，开了一张任务单「登录页加记住我」，分四步做。先派一个只读的 Agent 去读会话代码，摸清楚再动手。"),
  );
  plans["摸清会话过期逻辑"] = async (a) => {
    await a.reasoning("先找会话过期时间在哪定的，再看刷新 token 和登录接口。");
    await a.command('rg -n "SESSION_TTL|expiresAt|expires_at" src', "src/server/session.ts:6:export const SESSION_TTL = 12 * 60 * 60 * 1000;\nsrc/server/session.ts:11:  expiresAt: number;\nsrc/server/session.ts:15:  const s = { token: randomBytes(32).toString(\"base64url\"), userId, expiresAt: now + SESSION_TTL };\nsrc/server/session.ts:22:  const row = db.get<Session>(\"SELECT token, user_id AS userId, expires_at AS expiresAt FROM sessions WHERE token = ?\", token);\nsrc/server/auth.ts:7:  return { token: s.token, maxAge: SESSION_TTL / 1000 };\n");
    await a.command("sed -n 18,28p src/server/session.ts", "/** 刷新 token：换一个新令牌，过期时间不变（不续期）。 */\nexport function refreshSession(db: Db, token: string): Session | null {\n  const row = db.get<Session>(\"SELECT ...\", token);\n  if (!row || row.expiresAt <= Date.now()) return null;\n  const next = { ...row, token: randomBytes(32).toString(\"base64url\") };\n");
    // 剩下的（读登录接口、交汇报）到 09:31 再接着做，见下面。
  };
  await tell(fe, "登录页加一个“记住我”，勾上之后 30 天内不用重新登录。顺便看看现在的会话过期是怎么处理的。");
  await sc.settle();

  // ---------- 09:20 你让总管排这周的事（#13 #14 #15） ----------
  await goto(T(0, "09:20"));
  log("#13 #14 #15 总管排这周的事");
  const PROFILE_V2 =
    "# 关于我\n\n- 叫我林晓。独立开发者，在做「记账本」（TypeScript + SQLite，命令行和网页都能用）。\n- 平时用中文交流；代码注释、提交信息也用中文。\n- 工作日 9:00–23:00 在线，周末回复慢。\n\n# 偏好\n\n- 一周的事习惯一次说完，由总管拆成任务单分给各位管家。\n- 改数据库、删数据之前先问我。\n- 测试一律用 vitest。\n";
  director.on(
    chief,
    "总管：拆这周的三张单",
    has("user_message", { text: "这周" }),
    say(
      "好，我拆成三张任务单，分给两位管家：",
      call("work_order_create", {
        toDotId: fe,
        title: "月度报表支持多币种汇总",
        description: "记录可以是不同币种（人民币、美元、日元、欧元）。报表按一个本位币汇总，汇率先手动维护在设置里。金额一律以最小单位的整数存，换算后按分取整。",
        acceptanceCriteria: "1. 记录能带币种，默认人民币；\n2. 月度报表按本位币汇总，跨币种的合计和手算一致（误差不超过 1 分）；\n3. 导出 CSV 时金额带币种；\n4. 原有测试全部通过。",
        deadline: cstIso(T(2, "18:00")),
      }),
      call("work_order_create", {
        toDotId: fe,
        title: "修复 iOS 快捷指令导入的时区偏移",
        description: "通过 iOS 快捷指令导入的记录，时间都比实际晚了 8 小时。怀疑快捷指令传的是 UTC 时间，导入时当成了本地时间。",
        acceptanceCriteria: "1. 快捷指令导入的时间和手机上显示的一致；\n2. 加一个跨时区的测试（UTC、东八区）；\n3. 已经导入的错误记录给出修复办法。",
        deadline: cstIso(T(0, "18:00")),
      }),
      call("work_order_create", {
        toDotId: docs,
        title: "准备 v0.3 发布说明",
        description: "v0.3 计划这周发。请起草发布说明：新功能（招行导入、多币种）、修复、升级说明。语气面向普通用户。",
        acceptanceCriteria: "docs/release-notes/v0.3.md 草稿，分新功能、修复、升级说明三段。",
        deadline: cstIso(T(4, "18:00")),
      }),
    ),
    say(
      "",
      call("memory_create", {
        type: "preference",
        title: "用户喜欢一周的事一次说完，由总管拆单分给管家",
        description: "一周的需求一次给，总管拆单",
        body: "用户习惯每周一次把这周的事说完，由总管拆成任务单分给各位管家，不用每件事单独找管家。",
        origin: "user",
        reason: "用户这样安排了这周的事",
      }),
      call("user_profile_update", { body: PROFILE_V2, reason: "记下你一周的事一次说完的习惯" }),
    ),
    say("前后端管家手上还有「登录页加记住我」在跑，时区那张今天 18:00 到期，我让它接单后先排。发布说明等多币种合并后再定稿。"),
  );
  // 前后端管家：接多币种，时区那张先放着。
  director.on(
    fe,
    "前后端管家：接多币种",
    has("work_order", { text: "多币种" }),
    (_ctx, b) =>
      say(
        "",
        call("work_order_update", { workOrderId: wo(b, "多币种"), status: "working", progress: "已接单，拆成四步" }),
        call("plan_update", {
          workOrderId: wo(b, "多币种"),
          steps: [
            { id: "c1", title: "找出所有直接格式化金额的地方", status: "in_progress" },
            { id: "c2", title: "抽出 Money 类型和汇率表", dependsOn: ["c1"] },
            { id: "c3", title: "月度报表按本位币汇总", dependsOn: ["c2"] },
            { id: "c4", title: "导出 CSV 带币种", dependsOn: ["c3"] },
          ],
        }),
      ),
    (_ctx, b) =>
      say(
        "",
        call("info_search", { mode: "local", question: "在记账本仓库里找出所有直接用 toFixed 或字符串拼接来格式化、解析金额的地方，列出文件和行号。", workOrderId: wo(b, "多币种") }),
      ),
    say("多币种接了，拆成四步；先让信息搜集把格式化金额的地方找全。时区那张今天 18:00 到期，等「登录页加记住我」的迁移批下来就接。"),
  );
  infoModel
    .when(/toFixed/)
    .script(afterIdle(fe, toolMsg("grep", { pattern: "toFixed" })))
    .script(paced(toolMsg("list_dir", { path: "src" }), 3))
    .script(paced(toolMsg("read_file", { path: "src/report.ts" }), 3))
    .script(
      paced(
        toolMsg("submit_result", {
          summary: "仓库里直接格式化金额的地方只有 src/report.ts 的 formatAmount（(cents / 100).toFixed(2)），被月度报表和命令行两处调用；src/import/csv.ts 用 Number(amount) * 100 解析金额，有浮点误差的风险。",
          findings: [
            { claim: "src/report.ts:24 formatAmount 直接 toFixed(2)，没有千分位和币种", sourceRefs: [1] },
            { claim: "src/import/csv.ts 用 Math.round(Number(amount) * 100) 解析金额", sourceRefs: [2] },
          ],
          sources: [
            { n: 1, kind: "file", ref: "src/report.ts", title: "src/report.ts" },
            { n: 2, kind: "file", ref: "src/import/csv.ts", title: "src/import/csv.ts" },
          ],
          gaps: [],
        }),
        15,
      ),
    );
  director.on(
    fe,
    "前后端管家：清单有了 → 派多币种和联网 Agent",
    has("info_result", { text: "formatAmount" }),
    () =>
      say(
        "",
        call("plan_update", {
          workOrderId: woByTitle("月度报表支持多币种汇总"),
          steps: [
            { id: "c1", title: "找出所有直接格式化金额的地方", status: "done", notes: "信息搜集找到两处：src/report.ts、src/import/csv.ts" },
            { id: "c2", title: "抽出 Money 类型和汇率表", status: "in_progress", dependsOn: ["c1"] },
            { id: "c3", title: "月度报表按本位币汇总", dependsOn: ["c2"] },
            { id: "c4", title: "导出 CSV 带币种", dependsOn: ["c3"] },
          ],
        }),
        call("workspace_request", { projectId: ledger, kind: "worktree", shortName: "multi-currency", workOrderId: woByTitle("月度报表支持多币种汇总") }),
      ),
    (ctx) =>
      say(
        "",
        call("agent_spawn", {
          title: "多币种：汇率表和金额换算",
          brief: "新增 src/money.ts（Money 类型：最小单位整数 + 币种）和 src/currency.ts（汇率表、换算到本位币，换算后按分取整）。把直接 toFixed 的地方换成统一的格式化函数。完成后用 submit_report 汇报。",
          workspaceId: resultOf<{ workspaceId: string }>(ctx, "workspace_request").workspaceId,
          workOrderId: woByTitle("月度报表支持多币种汇总"),
          preset: "workspace_write",
          changeScope: ["src/**", "test/**"],
        }),
        call("agent_spawn", {
          title: "试接 ECB 每日汇率接口",
          brief: "只读调研：试接 ECB 每日汇率接口，看字段和更新时间，评估能不能每天自动拉取。不改代码。完成后用 submit_report 汇报。",
          workspaceId: rootWorkspaceId,
          workOrderId: woByTitle("月度报表支持多币种汇总"),
          preset: "read_only",
          network: true,
        }),
      ),
    say("清单有了，就两处。派了一个 Agent 做汇率表和换算；另外想派一个联网的 Agent 试 ECB 的每日汇率接口，要你批准。"),
  );
  plans["多币种：汇率表和金额换算"] = async (a, sess) => {
    await a.reasoning("按信息搜集给的清单改：先抽出 Money 类型，金额一律用最小单位的整数，换算成本位币之后再按分取整。");
    await a.command('rg -n "toFixed" src', "src/report.ts:25:  return (cents / 100).toFixed(2);\n");
    put(sess, "src/money.ts", 'import type { Currency } from "./currency.ts";\n\nexport interface Money {\n  minor: number; // 最小单位的整数\n  currency: Currency;\n}\n');
    put(sess, "src/currency.ts", 'export type Currency = "CNY" | "USD" | "JPY" | "EUR";\n\nexport const RATES: Record<Currency, number> = { CNY: 1, USD: 7.12, JPY: 0.047, EUR: 7.68 };\n');
    await a.files([
      { path: "src/money.ts", kind: "add", added: 6, removed: 0 },
      { path: "src/currency.ts", kind: "add", added: 3, removed: 0 },
    ]);
    sess.emit({ type: "usage.updated", contextTokens: 38_210, isEstimate: false, totalTokens: 38_210, window: 272_000, costUsd: null });
    // 一直在跑的命令：时间线上是"运行中"。
    await a.running("pnpm vitest run test/report.test.ts", " RUN  v2.1.4 ledger-app\n\n ✓ test/ledger.test.ts (4 tests) 6ms\n ❯ test/report.test.ts 3/6\n");
  };
  plans["试接 ECB 每日汇率接口"] = async (a, sess) => {
    await a.command(
      "curl -s https://www.ecb.europa.eu/stats/eurofxref/eurofxref-daily.xml | head -8",
      '<?xml version="1.0" encoding="UTF-8"?>\n<gesmes:Envelope>\n  <Cube>\n    <Cube time="2026-11-17">\n      <Cube currency="USD" rate="1.0821"/>\n      <Cube currency="CNY" rate="7.7064"/>\n',
    );
    await sess.submitReport({ status: "done", summary: "ECB 每个工作日 16:00（CET）更新一次，XML 里是对欧元的汇率，换算成人民币本位要除一下。可以每天拉一次。" });
    sess.endTurn("completed");
  };
  // 文档管家：接发布说明，Agent 起草，有拿不准的转给总管、也直接问你。
  director.on(
    docs,
    "文档管家：接发布说明",
    has("work_order", { text: "发布说明" }),
    (_ctx, b) =>
      say(
        "",
        call("work_order_update", { workOrderId: wo(b, "发布说明"), status: "working", progress: "按提交记录起草" }),
        call("plan_update", {
          workOrderId: wo(b, "发布说明"),
          steps: [
            { id: "r1", title: "按 v0.2.0 以来的提交起草", status: "in_progress" },
            { id: "r2", title: "定下拿不准的内容", dependsOn: ["r1"] },
            { id: "r3", title: "定稿、合并到 main", dependsOn: ["r2"] },
          ],
        }),
        call("workspace_request", { projectId: ledger, kind: "worktree", shortName: "release-notes", workOrderId: wo(b, "发布说明") }),
      ),
    (ctx, b) =>
      say(
        "",
        call("agent_spawn", {
          title: "起草 v0.3 发布说明",
          brief: "根据 v0.2.0 以来的提交和 CHANGELOG 起草 docs/release-notes/v0.3.md，分新功能、修复、升级说明三段。拿不准写不写的内容列成待决定的问题。完成后用 submit_report 汇报。",
          workspaceId: resultOf<{ workspaceId: string }>(ctx, "workspace_request").workspaceId,
          workOrderId: wo(b, "发布说明"),
          preset: "workspace_write",
          changeScope: ["docs/release-notes/**"],
        }),
      ),
    say("发布说明接了，派了一个 Agent 按提交记录起草。"),
  );
  plans["起草 v0.3 发布说明"] = async (a, sess) => {
    await a.command("git log --oneline v0.2.0..main", "9c1e2f4 合并 cmb-csv：导入招商银行 CSV 流水\n3b7a0d1 网页版：账号密码登录和会话\n");
    put(sess, "docs/release-notes/v0.3.md", "# 记账本 v0.3\n\n## 升级说明\n\n- （待定）数据迁移步骤\n\n## 新功能\n\n- 直接导入招商银行网银导出的交易明细\n- （待定）多币种：报表按本位币汇总\n\n## 修复\n\n- 月末最后一天的记录被算进下个月\n");
    await a.files([{ path: "docs/release-notes/v0.3.md", kind: "add", added: 13, removed: 0 }]);
    await a.message("草稿写好了，有两处需要定。");
    await sess.submitReport({
      status: "blocked",
      summary: "docs/release-notes/v0.3.md 草稿写好了：升级说明、新功能（招行导入）、修复。要不要写数据迁移步骤、只写中文还是中英双语，这两件要定。",
      changes: "docs/release-notes/v0.3.md（新增）",
      decisionsNeeded: "1. 升级说明里要不要写数据迁移步骤？\n2. 只写中文，还是中英双语？",
    });
    sess.endTurn("completed");
  };
  director.on(
    docs,
    "文档管家：发布说明要拍板",
    has("agent_report", { text: "release-notes" }),
    (_ctx, b) => {
      const agentId = itemOf(b, "agent_report")!.attrs.agent!;
      const woId = woByTitle("准备 v0.3 发布说明");
      return say(
        "",
        call("plan_update", {
          workOrderId: woId,
          steps: [
            { id: "r1", title: "按 v0.2.0 以来的提交起草", status: "done", agentIds: [agentId], notes: "草稿在 docs/release-notes/v0.3.md" },
            { id: "r2", title: "定下拿不准的内容", status: "in_progress", dependsOn: ["r1"], notes: "等总管和你的决定" },
            { id: "r3", title: "定稿、合并到 main", dependsOn: ["r2"] },
          ],
        }),
        call("work_order_update", {
          workOrderId: woId,
          status: "input_required",
          inputRequired: "草稿已完成，升级说明里要不要写数据迁移步骤要定。",
          decisionsNeeded: ["v0.3 的发布说明要不要写数据迁移步骤？上一版有人跨版本升级漏跑了迁移，我建议写在升级说明的第一段。"],
          refs: { paths: ["docs/release-notes/v0.3.md"], agentIds: [agentId] },
          forwardReports: [{ agentId }],
        }),
        call("ask_user", { question: "v0.3 的发布说明只写中文，还是中英双语？官网有不少英文用户。", workOrderId: woId }),
      );
    },
    say("草稿有了。要不要写数据迁移步骤转给总管定；只写中文还是中英双语，我直接问你了。"),
  );
  director.on(
    chief,
    "总管：发布说明的问题问你",
    has("work_order_update", { text: "迁移" }),
    () =>
      say(
        "",
        call("ask_user", {
          question: "v0.3 的发布说明要不要写数据迁移步骤？文档管家建议写在升级说明的第一段。",
          options: ["要写，放第一段", "不用写", "我直接跟文档管家说"],
          workOrderId: woByTitle("准备 v0.3 发布说明"),
        }),
      ),
    say("文档管家问：v0.3 的发布说明要不要写数据迁移步骤？上一版有人跨版本升级漏跑了迁移，它建议写在升级说明的第一段。你定："),
  );
  await tell(chief, "这周想把记账本的多币种做完，顺便出 v0.3 的发布说明。iOS 快捷指令导入时区那个 bug 也一起修了。");
  await sc.settle();

  // ---------- 09:31 摸清会话过期逻辑的 Agent 交回汇报 ----------
  await goto(T(0, "09:31"));
  log("#12 只读 Agent 交回汇报");
  {
    const sess = sc.codex.session(agentByTitle("摸清会话过期逻辑"))!;
    const a = new AgentActor(sess, clock, flush);
    await a.command('rg -n "maxAge|Set-Cookie" src', "src/server/auth.ts:7:  return { token: s.token, maxAge: SESSION_TTL / 1000 };\n");
    await a.message("查清楚了：过期时间写死在 SESSION_TTL（12 小时），刷新 token 时只换令牌、不续期，登录接口的 Cookie maxAge 也取它。");
    await sess.submitReport({
      status: "done",
      summary: "会话过期时间写死在 src/server/session.ts 的 SESSION_TTL（12 小时）；refreshSession 只换令牌，不延长 expires_at；登录接口（src/server/auth.ts）把 Cookie 的 maxAge 也设成 SESSION_TTL。要做记住我，需要在 sessions 表里记下是否勾选，并让刷新时按它续期。",
      changes: "（只读，没有改动）",
    });
    sess.endTurn("completed");
  }
  director.on(
    fe,
    "前后端管家：会话逻辑查清楚了",
    has("agent_report", { text: "SESSION_TTL" }),
    (_ctx, b) => {
      const agentId = itemOf(b, "agent_report")!.attrs.agent!;
      return say(
        "",
        call("plan_update", {
          workOrderId: woByTitle("登录页加记住我"),
          steps: REMEMBER_STEPS.map((s) =>
            s.id === "s1" ? { ...s, status: "done", agentIds: [agentId] } : s.id === "s2" ? { ...s, status: "in_progress", notes: "前后端管家自己做的" } : s,
          ),
        }),
      );
    },
    say(
      "查清楚了：过期时间写死在 `SESSION_TTL`，12 小时，刷新 token 时也不续期。我的方案是 sessions 表加一列 `remember_until`，勾选时写 30 天后，刷新时没过期就续期；不勾选的行为不变。\n\n要改数据库结构，你看这个方案行不行？",
    ),
  );
  await sc.settle();

  // ---------- 09:50 你让测试守门员加冒烟测试（#16） ----------
  await goto(T(0, "09:50"));
  log("#16 冒烟测试");
  director.on(
    tester,
    "测试守门员：登记冒烟测试",
    has("user_message", { text: "冒烟" }),
    say(
      "",
      call("work_order_open", {
        title: "给导入流程加冒烟测试",
        description: "你交代的：导入流程（通用 CSV、招商银行）加冒烟测试，只用 fixtures 里的脱敏样本。",
        plan: [
          { id: "t1", title: "整理脱敏样本" },
          { id: "t2", title: "写导入的冒烟测试", dependsOn: ["t1"] },
          { id: "t3", title: "接进 CI", dependsOn: ["t2"] },
        ],
      }),
      call("memory_create", {
        type: "procedure",
        title: "冒烟测试只用 fixtures 里的脱敏样本，不用真实流水",
        description: "测试数据一律用脱敏样本",
        body: "冒烟测试、回归测试只用 test/fixtures 里的脱敏样本；不要把真实的银行流水放进仓库或测试。",
        origin: "user",
        reason: "用户说的",
      }),
    ),
    (ctx) => say("", call("workspace_request", { projectId: ledger, kind: "worktree", shortName: "smoke-import", workOrderId: resultOf<{ workOrderId: string }>(ctx, "work_order_open").workOrderId })),
    (ctx) =>
      say(
        "",
        call("agent_spawn", {
          title: "写导入流程的冒烟测试",
          brief: "在 test/smoke 下给导入流程写冒烟测试：通用 CSV 和招商银行各一个，只用 test/fixtures 里的脱敏样本。完成后用 submit_report 汇报。",
          workspaceId: resultOf<{ workspaceId: string }>(ctx, "workspace_request").workspaceId,
          workOrderId: woByTitle("给导入流程加冒烟测试"),
          preset: "workspace_write",
          changeScope: ["test/**"],
        }),
      ),
    (ctx) =>
      say(
        "",
        call("plan_update", {
          workOrderId: woByTitle("给导入流程加冒烟测试"),
          steps: [
            { id: "t1", title: "整理脱敏样本", status: "done", notes: "test/fixtures/import 里已经有招行样本" },
            { id: "t2", title: "写导入的冒烟测试", status: "in_progress", dependsOn: ["t1"], agentIds: [resultOf<{ agentId: string }>(ctx, "agent_spawn").agentId] },
            { id: "t3", title: "接进 CI", dependsOn: ["t2"] },
          ],
        }),
      ),
    say("登记了一张任务单「给导入流程加冒烟测试」，分三步；样本已经有了，派了一个 Agent 写测试。也记下了：测试只用脱敏样本。"),
  );
  plans["写导入流程的冒烟测试"] = async (a, sess) => {
    await a.command("ls test/fixtures/import", "cmb-sample.csv\n");
    put(sess, "test/smoke/import.smoke.test.ts", 'import { describe, it } from "vitest";\n\ndescribe("导入冒烟测试", () => {\n  it.todo("通用 CSV");\n  it.todo("招商银行");\n});\n');
    await a.files([{ path: "test/smoke/import.smoke.test.ts", kind: "add", added: 6, removed: 0 }]);
    await a.running("pnpm vitest run test/smoke", " RUN  v2.1.4 ledger-app\n\n ❯ test/smoke/import.smoke.test.ts 0/2\n");
  };
  await tell(tester, "给导入流程加个冒烟测试，用 fixtures 里的脱敏样本，别用真实流水。");
  await sc.settle();

  // ---------- 09:57 你同意方案；09:58 派「实现记住我」，10:02 它要跑数据库迁移 ----------
  await goto(T(0, "09:57"));
  log("#12 实现记住我（等你批准命令）");
  director.on(
    fe,
    "前后端管家：方案通过 → 派实现",
    has("user_message", { text: "方案可以" }),
    say(
      "",
      call("memory_create", {
        type: "procedure",
        title: "改数据库之前先问用户，删数据、改表结构都算",
        description: "动数据库结构或数据前，先在对话里问用户",
        body: "改数据库之前先问用户：加列、改表结构、删数据、跑迁移都算。说明改什么、能不能回滚。",
        origin: "user",
        reason: "用户说的",
      }),
      call("plan_update", {
        workOrderId: woByTitle("登录页加记住我"),
        steps: REMEMBER_STEPS.map((s) =>
          s.id === "s1"
            ? { ...s, status: "done", agentIds: [agentByTitle("摸清会话过期逻辑")] }
            : s.id === "s2"
              ? { ...s, status: "done", notes: "前后端管家自己做的" }
              : s.id === "s3"
                ? { ...s, status: "in_progress" }
                : s,
        ),
      }),
      call("workspace_request", { projectId: ledger, kind: "worktree", shortName: "remember-me", workOrderId: woByTitle("登录页加记住我") }),
    ),
    (ctx) =>
      say(
        "",
        call("agent_spawn", {
          title: "实现记住我",
          brief: "按任务单「登录页加记住我」第 3 步：sessions 表加 remember_until，刷新 token 时在期限内续期；补上 session.test.ts 的用例。只改 src/server、migrations 和 test。跑迁移前会要批准。完成后用 submit_report 汇报。",
          workspaceId: resultOf<{ workspaceId: string }>(ctx, "workspace_request").workspaceId,
          workOrderId: woByTitle("登录页加记住我"),
          preset: "workspace_write",
          changeScope: ["src/server/**", "migrations/**", "test/**"],
        }),
      ),
    (ctx) =>
      say(
        "",
        call("plan_update", {
          workOrderId: woByTitle("登录页加记住我"),
          steps: REMEMBER_STEPS.map((s) =>
            s.id === "s1"
              ? { ...s, status: "done", agentIds: [agentByTitle("摸清会话过期逻辑")] }
              : s.id === "s2"
                ? { ...s, status: "done", notes: "前后端管家自己做的" }
                : s.id === "s3"
                  ? { ...s, status: "in_progress", agentIds: [resultOf<{ agentId: string }>(ctx, "agent_spawn").agentId] }
                  : s,
          ),
        }),
      ),
    say("好，记下了：以后改数据库之前都先问你。已经派 Agent 改后端、补测试，它要跑数据库迁移时会来请你批准。"),
  );
  plans["实现记住我"] = async (a, sess) => {
    await a.reasoning("先看 sessions 表现在的结构和 SESSION_TTL 的用法，再决定 remember_until 放在哪。");
    await a.reasoning("刷新时续期的条件：勾选过、并且 remember_until 还没到。不勾选的会话保持 12 小时。");
    await a.reasoning("迁移只加一列，可以回滚；先写迁移，再改 session.ts 和测试。");
    await a.command(
      'rg -n "SESSION_TTL" src',
      "src/server/session.ts:6:export const SESSION_TTL = 12 * 60 * 60 * 1000;\nsrc/server/session.ts:15:  const s = { token: randomBytes(32).toString(\"base64url\"), userId, expiresAt: now + SESSION_TTL };\nsrc/server/auth.ts:1:import { createSession, SESSION_TTL } from \"./session.ts\";\nsrc/server/auth.ts:7:  return { token: s.token, maxAge: SESSION_TTL / 1000 };\ntest/session.test.ts:2:import { SESSION_TTL } from \"../src/server/session.ts\";\ntest/session.test.ts:6:    expect(SESSION_TTL).toBe(12 * 60 * 60 * 1000);\n",
    );
    put(sess, "migrations/0002_remember_until.sql", "ALTER TABLE sessions ADD COLUMN remember_until INTEGER;\n");
    put(sess, "src/server/session.ts", "// 登录会话（改到一半：加 remember_until）。\nexport const SESSION_TTL = 12 * 60 * 60 * 1000;\nexport const REMEMBER_TTL = 30 * 24 * 60 * 60 * 1000;\n");
    put(sess, "test/session.test.ts", 'import { describe, expect, it } from "vitest";\nimport { REMEMBER_TTL } from "../src/server/session.ts";\n\ndescribe("会话", () => {\n  it("记住我 30 天", () => {\n    expect(REMEMBER_TTL).toBe(30 * 24 * 60 * 60 * 1000);\n  });\n});\n');
    await a.files([
      { path: "migrations/0002_remember_until.sql", kind: "add", added: 1, removed: 0 },
      { path: "src/server/session.ts", kind: "update", added: 24, removed: 6 },
      { path: "test/session.test.ts", kind: "update", added: 31, removed: 2 },
    ]);
    sess.emit({ type: "usage.updated", contextTokens: 21_604, isEstimate: false, totalTokens: 21_604, window: 272_000, costUsd: null });
    await flush();
    const r = sess.request({
      kind: "agent_approval",
      title: "运行 pnpm db:migrate --name add_remember_until",
      body: "pnpm db:migrate --name add_remember_until\n\n给 sessions 表加一列 remember_until。只改本地开发数据库，迁移可以回滚。",
    });
    // 你在网页上批准或拒绝后接着做（预览时也能点）。
    void r.answered.then(async (ans) => {
      if (ans.kind === "decision" && ans.optionId === "accept") {
        await a.command("pnpm db:migrate --name add_remember_until", "Applying migration 0002_remember_until.sql ... done\n");
        await a.command("pnpm vitest run test/session.test.ts", " ✓ test/session.test.ts (5 tests) 18ms\n\n Test Files  1 passed (1)\n      Tests  5 passed (5)\n");
        await sess.submitReport({ status: "done", summary: "sessions 表加了 remember_until，刷新 token 时在期限内续期；session.test.ts 新增 4 个用例，全部通过。", changes: "migrations/0002_remember_until.sql（新增）、src/server/session.ts、test/session.test.ts" });
      } else {
        await sess.submitReport({ status: "blocked", summary: "没有批准跑迁移，remember_until 还没加上。", decisionsNeeded: "能不能在本地开发数据库上跑这次迁移？" });
      }
      sess.endTurn("completed");
    });
  };
  // Agent 要你批准命令时，请求直接进收件箱和 Dot 的对话；过了提醒时间还没处理，Dot 才会收到提醒。
  director.later(
    fe,
    "前后端管家：Agent 要跑迁移",
    (items) => items.some((i) => i.kind === "agent_question" || (i.kind === "platform_notice" && i.text.includes("db:migrate"))),
    say("Agent「实现记住我」要跑一次数据库迁移，需要你点头：给 sessions 表加一列 remember_until，只改本地开发数据库，迁移可以回滚。"),
  );
  await tell(fe, "方案可以，就这么做。以后改数据库之前都先问我一声。");
  await sc.settle();

  // ---------- 10:00 里程碑 4：外部智能体（dsh、Claude），合并前的检查没有沙箱 ----------
  // 今天刚启用内置的 dsh 和 Claude 条目：密钥是假的，上游地址是 .invalid，智能体是假的（FakeAcp、假 Claude runner），不会调用模型。
  await goto(T(0, "10:00"));
  log("外部智能体（dsh、Claude）、不跑检查的合并");
  const ext = c.external;
  /** 连假 Claude runner 的轮次脚本一起等系统停下来（settle 只等假 Codex）。 */
  const settleAll = async () => {
    for (let i = 0; i < 50; i++) {
      const before = sc.app.store.lastSequence();
      await ext.claude.idle();
      await sc.settle();
      await ext.claude.idle();
      if (sc.app.store.lastSequence() === before) return;
    }
    throw new Error(`灌数据卡住了：假 Claude runner 的脚本一直在引出新事件\n${sc.recentEvents(10)}`);
  };
  await sc.putSecret("deepseek", "sk-demo-deepseek-0000-not-a-real-key");
  const dshRt = sc.get("agentRuntimes", DEEPSEEK_HARNESS_RUNTIME_ID);
  await sc.run("user", {
    type: "runtime.update",
    payload: { runtimeId: DEEPSEEK_HARNESS_RUNTIME_ID, enabled: true, modelApi: { ...dshRt.modelApi!, upstreamUrl: "https://api.deepseek.invalid/anthropic", secretName: "deepseek" } },
  });
  await sc.putSecret("anthropic", "sk-ant-demo-0000-not-a-real-key");
  await sc.run("user", {
    type: "runtime.update",
    payload: { runtimeId: CLAUDE_RUNTIME_ID, enabled: true, modelApi: { upstreamUrl: "https://api.anthropic.invalid", secretName: "anthropic", useProxy: true } },
  });
  await settleAll();
  for (const id of [DEEPSEEK_HARNESS_RUNTIME_ID, CLAUDE_RUNTIME_ID]) {
    const st = sc.get("agentRuntimes", id).status;
    if (st.state !== "ready") throw new Error(`${id} 检测完不可用：${st.state} ${st.message ?? ""}`);
  }

  // 你在 dsh 上派一个 Agent，要的是每步审批：dsh 不支持，降为只读（m4-spec 3.4）；dsh 关不住网，实际联网。
  ext.acpPlans["读一遍导入流程，列出边界情况"] = async (t, agentId) => {
    await t.chunk("先看导入的入口和各家银行的解析函数，再对着测试找没覆盖的边界。", "th-1", "thought");
    await t.toolCall("tc-1", "bash", { rawInput: { command: 'rg -n "export function parse" src/import' } });
    await t.toolUpdate("tc-1", {
      status: "completed",
      content: [{ type: "content", content: { type: "text", text: "src/import/csv.ts:4:export function parseCsv(text: string): Entry[] {\nsrc/import/cmb.ts:5:export function parseCmb(buf: Buffer): Entry[] {" } }],
    });
    await t.toolCall("tc-2", "bash", { rawInput: { command: "ls test" } });
    await t.toolUpdate("tc-2", { status: "completed", content: [{ type: "content", content: { type: "text", text: "fixtures\nimport-cmb.test.ts\nimport-csv.test.ts\nsession.test.ts" } }] });
    await t.chunk("看完了：两种解析都假定每行字段齐全；金额里的千分位逗号招行那边去掉了，通用 CSV 没有。", "msg-1");
    await t.usage(9_800, 128_000);
    await ext.acp.submitReport(agentId, {
      status: "done",
      summary: "列出了 5 个没有测试覆盖的边界：空行、千分位逗号（通用 CSV）、负数金额、只有表头的文件、UTF-8 带 BOM。",
      openIssues: "通用 CSV 的千分位逗号会被当成字段分隔符，金额读错。",
    });
  };
  const dshAgent = ((await sc.run("user", {
    type: "agent.create",
    payload: {
      workspaceId: rootWorkspaceId,
      title: "读一遍导入流程，列出边界情况",
      brief: "读 src/import 和 test 下导入相关的代码，列出还没有测试覆盖的边界情况（空行、千分位、负数金额、编码）。只读，不改文件。完成后用 submit_report 汇报。",
      preset: "ask",
      model: "DeepSeek-V4-Pro",
      runtimeId: DEEPSEEK_HARNESS_RUNTIME_ID,
    },
  })) as { agentId: string }).agentId;
  await sc.waitFor("dsh 的 Agent 交回汇报", () => sc.get("agents", dshAgent).status === "completed");
  await settleAll();

  // 你给记账本批准了一条合并前跑的检查（汇报后不跑）。本机没有 Codex，检查没有沙箱可用。
  await sc.run("user", {
    type: "command_config.propose",
    payload: { projectId: ledger, kind: "check", name: "单元测试", commandLine: "pnpm test", runOn: { afterReport: false, readOnlyAgents: false, beforeMerge: true } },
  });
  const checkReq = sc.find("requests", { kind: "command_config_approval", status: "pending" }).at(-1);
  if (!checkReq) throw new Error("没有待批准的检查命令");
  await sc.run("user", { type: "request.respond", payload: { requestId: checkReq.id, by: "user", optionId: "approve", text: null } });
  await settleAll();

  // 文档管家：派一个 dsh 的 Agent 核对官网文档（等你批准，带理由）；把前天的 docs-cmb 分支合进 main（检查没有沙箱，停下等你点）。
  const siteRoot = sc.find("workspaces", { kind: "project_root", projectId: siteProject })[0]!.id;
  director.on(
    docs,
    "文档管家：派 dsh 核对官网文档",
    has("user_message", { text: "deepseek-harness" }),
    say(
      "",
      call("agent_spawn", {
        title: "核对官网文档里的安装步骤",
        brief: "通读 docs/ 下的安装和快速开始，对着记账本现在的命令行用法，列出已经过时的步骤和命令。只读，不改文件。完成后用 submit_report 汇报。",
        workspaceId: siteRoot,
        preset: "read_only",
        agent: "deepseek-harness",
      }),
    ),
    say("派了，用的是 deepseek-harness。它在只读档位也关不住网、挡不住读文件，所以要你批准才会开始，在收件箱里。"),
  );
  await tell(docs, "官网的安装步骤好久没核对了，派个 Agent 用 deepseek-harness 通读一遍，列出过时的地方。");
  await settleAll();
  const docsBranch = sc.get("workspaces", sc.get("agents", agentByTitle("更新导入文档和 CHANGELOG")).workspaceId).branch!;
  director.on(
    docs,
    "文档管家：合并 docs-cmb",
    has("user_message", { text: "docs-cmb" }),
    say("", call("branch_merge", { projectId: ledger, sourceBranch: docsBranch, workOrderId: woByTitle("补写招商银行导入的文档和更新日志") })),
    say("提交合并了，平台会先跑合并前的检查。"),
  );
  director.on(
    docs,
    "文档管家：合并检查没有沙箱",
    has("merge_result", { text: "沙箱" }),
    say("没合并：本机没有装 Codex，合并前的检查（单元测试）没有沙箱可用，平台没有跑。要不跑检查直接合并只能你来点（右上角「详情」里的合并记录），我不能替你点。"),
  );
  await tell(docs, "招行文档那个 docs-cmb 分支现在可以合进 main 了。");
  await settleAll();

  // 测试守门员：派两个 Claude 的 Agent（Claude 的派活都要你批准，你批准了）。一个每步审批、在等你批准跑测试（四个选项），
  // 一个只读、一次问了三个问题（每个问题一组，一起回答）。
  const smokeWo = woByTitle("给导入流程加冒烟测试");
  ext.claudePlans["跑一遍导入的回归测试"] = (sess) => {
    sess.message("先跑一遍导入相关的测试，看看现在的基线。");
    sess.usage({ contextTokens: 18_400, totalTokens: 18_400, window: 200_000, costUsd: 0.0842, isEstimate: false });
    const r = sess.approval({
      title: "Bash：pnpm vitest run test/import",
      // 照真的 runner（claude-runner/src/permissions.ts 的 approvalRequest）写正文。
      body: [
        "跑导入相关的测试",
        "命令：pnpm vitest run test/import",
        "原因：每步审批档位下跑命令要你批准",
        '选"本会话都允许"：以后这个会话里 `Bash(pnpm vitest:*)` 都不再问',
        "工具：Bash",
        '参数：\n{\n  "command": "pnpm vitest run test/import",\n  "description": "跑导入相关的测试"\n}',
      ].join("\n"),
      toolName: "Bash",
      allowSession: true,
    });
    // 你在网页上回答以后接着做（预览时也能点）。
    void r.answered.then(async (resp) => {
      if (resp.kind === "decision" && (resp.optionId === "allow" || resp.optionId === "allow_session")) {
        sess.command("pnpm vitest run test/import", "completed", " ✓ test/import-cmb.test.ts (9 tests)\n ✓ test/import-csv.test.ts (6 tests)\n\n Test Files  2 passed (2)\n      Tests  15 passed (15)\n");
        await sess.submitReport({ status: "done", summary: "导入相关的 15 个测试都通过，基线是绿的。" });
      } else {
        await sess.submitReport({ status: "blocked", summary: "没有批准跑测试，这一轮没有结果。", decisionsNeeded: "能不能在这个 worktree 里跑 pnpm vitest？" });
      }
      sess.endTurn("completed");
    });
  };
  ext.claudePlans["整理导入的测试样本"] = (sess) => {
    sess.message("动手之前有几件事要你定。");
    sess.usage({ contextTokens: 6_200, totalTokens: 6_200, window: 200_000, costUsd: 0.0215, isEstimate: false });
    const q = sess.question([
      { header: "样本来源", question: "新的样本从哪来？", options: ["脱敏过的真实流水", "按格式手写的假数据"] },
      { header: "覆盖", question: "这次要覆盖哪几家？", multiSelect: true, options: ["招商银行", "通用 CSV", "支付宝", "微信"] },
      { header: "目录", question: "样本放在哪个目录？", options: ["test/fixtures/import", "test/fixtures/banks"] },
    ]);
    void q.answers.then(async (a) => {
      sess.message(`好，就按这个来：${Object.values(a).join("；")}。`);
      await sess.submitReport({ status: "done", summary: `（界面预览）收到回答：${Object.values(a).join("；")}。` });
      sess.endTurn("completed");
    });
  };
  director.on(
    tester,
    "测试守门员：派 Claude 跑回归、理样本",
    has("user_message", { text: "Claude" }),
    say("", call("workspace_request", { projectId: ledger, kind: "worktree", shortName: "import-regress", workOrderId: smokeWo })),
    (ctx) =>
      say(
        "",
        call("agent_spawn", {
          title: "跑一遍导入的回归测试",
          brief: "在这个 worktree 里跑一遍导入相关的测试（pnpm vitest run test/import），记下现在的基线。不改代码。完成后用 submit_report 汇报。",
          workspaceId: resultOf<{ workspaceId: string }>(ctx, "workspace_request").workspaceId,
          workOrderId: smokeWo,
          preset: "ask",
          agent: "claude",
        }),
        call("agent_spawn", {
          title: "整理导入的测试样本",
          brief: "把导入相关的测试样本理一遍：哪些在用、缺哪几家银行的。只读，不改文件；拿不准的问用户。完成后用 submit_report 汇报。",
          workspaceId: rootWorkspaceId,
          workOrderId: smokeWo,
          preset: "read_only",
          agent: "claude",
        }),
      ),
    say("派了两个 Claude 的 Agent：一个在新的 worktree 里跑导入的回归测试（每步审批），一个只读、先把测试样本理一遍。Claude 的 Agent 派出去要你批准，在收件箱里。"),
  );
  director.on(
    tester,
    "测试守门员：Claude 一次问了三个问题",
    has("agent_question", { text: "q0." }),
    say("Agent「整理导入的测试样本」一次问了三个问题（样本从哪来、覆盖哪几家、放哪个目录），这些得你来定，我不替你回答。在收件箱里，三个一起答。"),
  );
  director.on(
    tester,
    "测试守门员：你批准了跑回归的",
    has("user_reply", { text: "跑一遍导入的回归测试" }),
    say("好，跑回归的 Agent 开始了。它是每步审批，跑测试前还会来问你。"),
  );
  director.on(tester, "测试守门员：你批准了理样本的", has("user_reply", { text: "整理导入的测试样本" }), say("理样本的那个也开始了。"));
  await tell(tester, "用 Claude 跑一遍导入的回归测试，顺便把测试样本理一理。");
  await settleAll();
  for (const title of ["跑一遍导入的回归测试", "整理导入的测试样本"]) {
    const agentId = agentByTitle(title);
    const approval = sc.find("requests", { kind: "spawn_approval", status: "pending" }).find((r) => r.agentId === agentId);
    if (!approval) throw new Error(`「${title}」没有等你批准的派活：\n${sc.recentEvents(10)}`);
    await sc.run("user", { type: "request.respond", payload: { requestId: approval.id, by: "user", optionId: "approve", text: null } });
    await settleAll();
    const a = sc.get("agents", agentId);
    if (a.status === "queued") throw new Error(`「${title}」批准后还在排队：${a.queuedReason ?? ""}`);
    await ext.claude.waitSession(agentId);
    await settleAll();
  }

  // ---------- 10:03 测试守门员顺手查 fixtures：这个信息搜集一直在跑 ----------
  await goto(T(0, "10:03"));
  log("一直在跑的信息搜集");
  let release: ((m: AssistantMessage) => void) | null = null;
  let reached: () => void = () => {};
  const holdReached = new Promise<void>((r) => (reached = r));
  const holdStep: InfoStep = () =>
    new Promise<AssistantMessage>((r) => {
      release = r;
      reached();
    });
  c.holds.push(() =>
    release?.(fauxAssistantMessage(fauxToolCall("submit_result", { summary: "（预览实例关闭时结束）test/fixtures/import 里只有 cmb-sample.csv 一个样本。", findings: [], sources: [], gaps: [] }))),
  );
  infoModel
    .when(/fixtures/)
    .script(afterIdle(tester, toolMsg("list_dir", { path: "test/fixtures" })))
    .script(paced(toolMsg("grep", { pattern: "fixtures/" }), 3))
    .script(holdStep);
  director.on(
    tester,
    "测试守门员：查 fixtures",
    has("user_message", { text: "fixtures" }),
    say("", call("info_search", { mode: "local", question: "列出 test/fixtures 下所有导入相关的样本文件，以及哪些测试用到了它们。", workOrderId: woByTitle("给导入流程加冒烟测试") })),
    say("在查了，结果回来我对一下冒烟测试有没有漏掉的样本。"),
  );
  await tell(tester, "顺便看看现在导入相关的测试都用了哪些 fixtures。");
  // 从这里起有一个信息搜集任务故意一直在跑：不能再 settle（它会一直等那个任务），自己推到点的定时器。
  await calm(sc, clock, holdReached);
  clock.advanceTo(new Date(story.end).toISOString());
  await calm(sc, clock);


  // ---------- 编号 ----------
  const created = sc.find("workOrders", {}).sort((x, y) => (x.createdAt < y.createdAt ? -1 : x.createdAt > y.createdAt ? 1 : x.id < y.id ? -1 : 1));
  created.forEach((w, i) => (workOrderNumbers[String(i + 1)] = w.id));
  const pendingRequest = (kind: string, pick: (r: { title: string; body: string; dotId: string | null; nativeMethod: string | null; data: unknown }) => boolean = () => true) => {
    const r = sc.find("requests", { kind, status: "pending" }).find((x) => pick(x as never));
    if (!r) {
      c.warnings.push(`收件箱里没有预期的待处理请求（${kind}）`);
      return null;
    }
    return r.id;
  };
  return {
    projects: { ledger, site: siteProject },
    rootWorkspaceId,
    dots: { chief, fe, docs, tester },
    workOrders: {
      remember: woByTitle("登录页加记住我"),
      currency: woByTitle("月度报表支持多币种汇总"),
      timezone: woByTitle("修复 iOS 快捷指令导入的时区偏移"),
      release: woByTitle("准备 v0.3 发布说明"),
      smoke: woByTitle("给导入流程加冒烟测试"),
      cmb: woByTitle("导入招商银行 CSV 流水"),
      cmbDocs: woByTitle("补写招商银行导入的文档和更新日志"),
      deps: woByTitle("升级依赖、消除 vitest 弃用警告"),
      indexeddb: woByTitle("把本地存储从 SQLite 换成 IndexedDB"),
      partial: woByTitle("给月度报表补单元测试"),
    },
    workOrderNumbers,
    agents: {
      remember: agentByTitle("实现记住我"),
      probe: agentByTitle("摸清会话过期逻辑"),
      currency: agentByTitle("多币种：汇率表和金额换算"),
      ecb: agentByTitle("试接 ECB 每日汇率接口"),
      smoke: agentByTitle("写导入流程的冒烟测试"),
      cmb: agentByTitle("实现招商银行 CSV 导入"),
      cmbDocs: agentByTitle("更新导入文档和 CHANGELOG"),
      deps: agentByTitle("升级依赖并修复弃用警告"),
      release: agentByTitle("起草 v0.3 发布说明"),
      todo: agentByTitle("整理代码里的 TODO 注释"),
      dsh: agentByTitle("读一遍导入流程，列出边界情况"),
      dshSpawn: agentByTitle("核对官网文档里的安装步骤"),
      claudeTests: agentByTitle("跑一遍导入的回归测试"),
      claudeAsk: agentByTitle("整理导入的测试样本"),
    },
    infoTasks: {
      cmb: infoByQuestion("招商银行"),
      apps: infoByQuestion("主流记账"),
      money: infoByQuestion("toFixed"),
      ecb: infoByQuestion("ECB"),
      fixtures: infoByQuestion("fixtures"),
    },
    memories: {
      feVitest: memoryByTitle(fe, "测试一律用 vitest，不用 jest"),
      feDb: memoryByTitle(fe, "改数据库之前先问用户，删数据、改表结构都算"),
      feCents: memoryByTitle(fe, "记账本的金额一律存最小单位（分），不用浮点数"),
      feGbk: memoryByTitle(fe, "招商银行导出的 CSV 是 GBK 编码，导入前要先转成 UTF-8"),
      feCommit: memoryByTitle(fe, "提交信息用中文写"),
      chiefWeekly: memoryByTitle(chief, "用户喜欢一周的事一次说完，由总管拆单分给管家"),
      chiefRelease: memoryByTitle(chief, "发布说明要等功能合并后再定稿"),
      chiefNetwork: memoryByTitle(chief, "派联网的 Agent 之前先问用户"),
      docsSections: memoryByTitle(docs, "发布说明分“新功能 / 修复 / 升级说明”三段"),
      testerFixtures: memoryByTitle(tester, "冒烟测试只用 fixtures 里的脱敏样本，不用真实流水"),
    },
    requests: {
      agentApproval: pendingRequest("agent_approval", (r) => r.title.includes("db:migrate")),
      spawnApproval: pendingRequest("spawn_approval", (r) => r.title.includes("ECB")),
      chiefQuestion: pendingRequest("dot_question", (r) => r.dotId === chief),
      docsQuestion: pendingRequest("dot_question", (r) => r.dotId === docs),
      infoApproval: pendingRequest("info_approval"),
      dshSpawn: pendingRequest("spawn_approval", (r) => (r.data as { runtimeId?: string } | null)?.runtimeId === DEEPSEEK_HARNESS_RUNTIME_ID),
      claudeApproval: pendingRequest("agent_approval", (r) => r.nativeMethod === "can_use_tool"),
      claudeQuestion: pendingRequest("agent_question", (r) => r.nativeMethod === "can_use_tool"),
    },
    merges: { skipChecks: sc.find("merges", {}).find((m) => m.checkSkip === "awaiting_user")?.id ?? null },
  };
}
