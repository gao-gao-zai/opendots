// SPDX-License-Identifier: GPL-3.0-or-later
// 演示实例的数据：起一个真的 OpenDots（真数据库、真 HTTP、真 git），只把最外面的边界换成假的——
// Dot 的模型是 FauxDotModel（回复全是 director.ts 里写好的），信息搜集的模型是 FauxInfoModel，搜索来源是 FakeSearchSource，
// 网页由本机的 FakeWebServer 提供，Agent 是 FakeCodex（不启动真的 codex）。然后照一个"记账本"项目的故事灌数据，
// 覆盖网页每一页的主要状态：总 Dot 和两个专业 Dot 的对话、各种状态的任务单和计划、各种状态的 Agent 和时间线、
// 信息搜集（完成、在跑、失败、等批准）、收件箱里的审批和提问、通知、设置里的假模型供应商。
//
// 时间：手动时钟从"现在往前 5 小时"开始，故事一段一段往前推，最后推到现在，网页上的时间看起来是几分钟到几小时前。
// 数据目录、主密钥在 Scenario 的临时目录里（scenarioMasterKeyFile），项目仓库和平台看到的 HOME 在这里另建的临时目录里，
// close() 时都删掉；不读写用户主目录。检查命令要用 `codex sandbox`，演示里不配检查命令，codexBinary 也指到一个不存在的路径，
// 不会启动真的 codex。
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { AssistantMessage } from "@earendil-works/pi-ai";
import type { Agent, ModelRef } from "@opendots/contracts";
import {
  FakeSearchSource,
  FauxDotModel,
  FauxInfoModel,
  ManualClock,
  Scenario,
  fauxAssistantMessage,
  fauxToolCall,
  hit,
  htmlPage,
  type FakeAgentSession,
  type InfoStep,
  type TurnScript,
} from "../../src/index.ts";
import { AgentActor, DotDirector, call, has, itemOf, resultOf, say } from "./director.ts";
import { makeDemoRepo } from "./repo.ts";

const MIN = 60_000;
const DAY = 24 * 60 * MIN;
/** 故事从现在往前多少分钟开始。 */
const START_MIN = 300;

const DEMO_KEY_SECRET = "demo_cloud_api_key";
/** 假的模型供应商：地址是 .invalid（保证不存在），密钥是假的。Dot 的模型请求其实都落到 FauxDotModel。 */
const PRO: ModelRef = { provider: "demo-cloud", modelId: "demo-pro-2", reasoning: "medium", baseUrl: null, apiKeySecret: DEMO_KEY_SECRET, contextWindow: 128_000 };
const LITE: ModelRef = { provider: "demo-cloud", modelId: "demo-lite-1", reasoning: null, baseUrl: null, apiKeySecret: DEMO_KEY_SECRET, contextWindow: 64_000 };

/** 灌好的数据里各种东西的编号（截图、冒烟测试用）。 */
export interface DemoIds {
  projectId: string;
  rootWorkspaceId: string;
  chief: string;
  keeper: string;
  docs: string;
  /** 任务单：标题里的关键字 → 编号。 */
  workOrders: Record<"cmb" | "cmbDocs" | "currency" | "indexeddb" | "deps" | "release" | "timezone", string>;
  /** Agent：故事里的角色 → 编号。 */
  agents: Record<"cmb" | "cmbDocs" | "currencyCrashed" | "currency" | "deps" | "release" | "todo" | "flaky" | "ecb", string>;
  /** 信息搜集任务。 */
  infoTasks: Record<"cmb" | "toFixed" | "apps" | "ecb" | "formatAmount", string>;
}

export interface DemoOptions {
  /** HTTP 端口；0 随便找一个空闲的（测试用）。 */
  port: number;
  /** 构建好的网页目录（packages/web/dist）；null 不提供网页。 */
  staticDir: string | null;
  /** 灌数据的进度。 */
  log?: (line: string) => void;
}

export interface Demo {
  readonly sc: Scenario;
  readonly ids: DemoIds;
  readonly clock: ManualClock;
  /** http://127.0.0.1:<端口> */
  readonly baseUrl: string;
  /** 新的一次性配对链接（5 分钟内有效，旧的作废）。 */
  pairingUrl(): string;
  /** 让手动时钟跟着真实时间走（演示实例一直开着时用：看门狗、巡检照常按时间触发）。 */
  followRealTime(): void;
  /** 关掉平台、本机网页和 MCP 服务，删掉临时目录。 */
  close(): Promise<void>;
}

/** 东八区的时间，带 +08:00（任务单截止时间要带时区）。 */
function cst(ms: number, time?: string): string {
  const iso = new Date(ms + 8 * 60 * MIN).toISOString().replace(/\.\d{3}Z$/, "+08:00");
  return time ? `${iso.slice(0, 10)}T${time}+08:00` : iso;
}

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

/** 起演示实例并灌好数据。出错时收拾干净再抛出。 */
export async function startDemo(opts: DemoOptions): Promise<Demo> {
  const log = opts.log ?? (() => {});
  const now = Date.now();
  const root = realpathSync(mkdtempSync(join(tmpdir(), "opendots-demo-")));
  const home = join(root, "home");
  mkdirSync(home, { recursive: true });
  let sc: Scenario | null = null;
  const holds: (() => void)[] = [];
  const close = async () => {
    for (const release of holds.splice(0)) release();
    if (sc) await sc.close().catch(() => {});
    rmSync(root, { recursive: true, force: true });
  };
  try {
    const repo = makeDemoRepo(join(root, "repo"), now);
    const clock = new ManualClock(new Date(now - START_MIN * MIN).toISOString());
    // 价格按每百万 token 算（假的），对话和 Dot 页上的花费看起来像真的。
    const model = new FauxDotModel({ modelIds: [PRO.modelId, LITE.modelId], cost: { input: 0.28, output: 1.1 } });
    const infoModel = new FauxInfoModel({ cost: { input: 0.14, output: 0.28 } });
    const plans: Record<string, AgentPlan> = {};
    const agentScript: TurnScript = async (sess, turn) => {
      const s = sc!;
      const agent = s.get("agents", sess.input.agentId);
      const plan = plans[agent.title];
      const a = new AgentActor(sess, clock, flushOf(s));
      if (turn.index > 0 || !plan) {
        // 演示时你给 Agent 发消息、或者平台追问汇报：回一句、交一份简短的汇报。
        if (turn.index === 0) return; // 没有写好剧本的 Agent 一直在跑
        await a.message("收到，我看一下。");
        await sess.submitReport({ status: "done", summary: "（演示实例）收到了消息，这一轮没有新的改动。" });
        sess.endTurn("completed");
        return;
      }
      // 等派它的 Dot 这一轮说完，时间线上的先后才对得上。
      if (agent.dotId) await s.app.dots.whenIdle(agent.dotId);
      await plan(a, sess, agent);
    };
    sc = await Scenario.create({
      bare: true,
      repo,
      model,
      clock,
      info: { model: infoModel },
      http: true,
      script: agentScript,
      fakeCodex: { probe: () => ({ version: "0.169.0", loggedIn: true, models: ["gpt-5.1-codex", "gpt-5.1-codex-mini"], windowsSandbox: null, message: null }) },
      app: {
        port: opts.port,
        staticDir: opts.staticDir,
        // 平台看到的 HOME 是临时目录：不碰真的主目录。
        hostEnv: { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: home, LANG: "C.UTF-8" },
        // 检查命令、沙箱探测要用 codex sandbox：指到一个不存在的路径，保证不会启动真的 codex。
        codexBinary: join(root, "no-codex", "codex"),
      },
    });
    const ids = await seed(sc, { now, clock, model, infoModel, plans, holds, log });
    const s = sc;
    const http = s.app.http!;
    return {
      sc: s,
      ids,
      clock,
      baseUrl: `http://127.0.0.1:${http.port}`,
      pairingUrl: () => s.app.pairing!.issue(),
      followRealTime: () => {
        const timer = setInterval(() => {
          const behind = Date.now() - clock.peekMs();
          if (behind > 0) clock.advance(behind);
        }, 1000);
        timer.unref();
        holds.push(() => clearInterval(timer));
      },
      close,
    };
  } catch (e) {
    await close();
    throw e;
  }
}

/**
 * 有任务故意一直在跑时代替 settle：推到点的定时器（执行器、看门狗都靠手动时钟唤醒），等假 Codex、总线、每个 Dot 停下来，
 * 不等执行器里在跑的动作。给了 until 时一直推到它兑现；没给时推到连着两遍没有新事件。最多 30 秒。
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
  now: number;
  clock: ManualClock;
  model: FauxDotModel;
  infoModel: FauxInfoModel;
  plans: Record<string, AgentPlan>;
  holds: (() => void)[];
  log: (line: string) => void;
}

async function seed(sc: Scenario, c: SeedContext): Promise<DemoIds> {
  const { now, clock, infoModel, plans, log } = c;
  const director = new DotDirector(c.model);
  const flush = flushOf(sc);
  /** 推到"现在往前 min 分钟"，中间到点的定时器照常触发，前后都等系统停下来。 */
  const at = async (min: number) => {
    const target = now - min * MIN;
    const gap = target - clock.peekMs();
    if (gap > 0) await sc.advance(gap);
    else await sc.settle();
  };
  const woByTitle = (title: string) => {
    const w = sc.find("workOrders", {}).find((x) => x.title === title);
    if (!w) throw new Error(`没有任务单「${title}」：${sc.recentEvents(10)}`);
    return w.id;
  };
  const agentByTitle = (title: string) => {
    const a = sc.find("agents", {}).find((x) => x.title === title);
    if (!a) throw new Error(`没有 Agent「${title}」`);
    return a.id;
  };
  const infoByQuestion = (part: string) => {
    const t = sc.info.tasks().find((x) => x.question.includes(part));
    if (!t) throw new Error(`没有信息搜集任务「${part}」`);
    return t.id;
  };
  /** 信息搜集的第一步：等发起它的 Dot 这一轮说完再开始，对话里的先后才对得上。 */
  const afterIdle = (dotId: string, msg: AssistantMessage): InfoStep => async () => {
    await sc.app.dots.whenIdle(dotId);
    clock.advance(4_000);
    return msg;
  };
  /** 信息搜集的一步：先让时钟走 sec 秒，任务的用时、日志里的时间才像真的。 */
  const paced =
    (msg: AssistantMessage, sec = 9): InfoStep =>
    () => {
      clock.advance(sec * 1000);
      return msg;
    };
  const toolMsg = (name: string, args: Record<string, unknown>) => fauxAssistantMessage(fauxToolCall(name, args as Parameters<typeof fauxToolCall>[1]));

  // ================= 设置、项目、Dot（5 小时前） =================
  log("设置、项目和 Dot");
  await sc.putSecret(DEMO_KEY_SECRET, "sk-demo-0000-not-a-real-key-7f3a9c2e");
  await sc.run("user", {
    type: "settings.update",
    payload: {
      patch: {
        providers: [{ provider: "demo-cloud", label: "演示云（假的供应商）", baseUrl: "https://api.demo-cloud.invalid/v1", apiKeySecret: DEMO_KEY_SECRET }],
        runaway: { dailyCostUsd: 5 },
        codex: { defaultModel: "gpt-5.1-codex" },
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

  const project = (await sc.run("user", {
    type: "project.create",
    payload: {
      name: "记账本",
      rootPath: sc.repo,
      description: "本地优先的个人记账工具（TypeScript + SQLite），命令行和网页都能用。",
      docRules: ["docs/**/*.md", "*.md"],
      isGitRepo: true,
      defaultBranch: "main",
    },
  })) as { projectId: string };
  sc.projectId = project.projectId;
  const mkDot = async (payload: Record<string, unknown>) => ((await sc.run("user", { type: "dot.create", payload } as never)) as { dotId: string }).dotId;
  const chief = await mkDot({
    name: "总管",
    role: "chief",
    model: PRO,
    charter: "统筹各个专业 Dot：把你交代的事拆成任务单分下去，盯进度、汇总结果，要你拍板的事放进收件箱。",
  });
  const keeper = await mkDot({
    name: "仓库管家",
    model: PRO,
    projectIds: [sc.projectId],
    permissionCeiling: "workspace_write",
    charter: "管「记账本」仓库的代码：拆计划、派 Agent 改代码、看汇报、合并分支。不直接写代码。",
  });
  const docs = await mkDot({
    name: "文档编辑",
    model: LITE,
    projectIds: [sc.projectId],
    permissionCeiling: "workspace_write",
    charter: "维护「记账本」的用户文档、更新日志和发布说明，保证文档和代码一致。",
  });
  sc.chiefDotId = chief;
  sc.dotId = keeper;
  sc.dots = { 总管: chief, 仓库管家: keeper, 文档编辑: docs };
  for (const d of [chief, keeper, docs]) director.direct(d);
  const rootWorkspaceId = sc.find("workspaces", { kind: "project_root" })[0]!.id;

  // 本机网页（信息搜集抓取用），主机名由假解析指到 127.0.0.1。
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

  // ================= 第一件事：招商银行 CSV 导入（4 小时 50 分前） =================
  await at(290);
  log("招商银行 CSV 导入");
  infoModel
    .when(/招商银行/)
    .script(afterIdle(chief, fauxAssistantMessage(fauxToolCall("web_search", { query: "招商银行 个人网银 交易明细 导出 CSV 字段 编码" }))))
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
      "好。我先派信息搜集查清楚招商银行导出文件的格式（字段、编码、日期写法），查完再给仓库管家下单，免得 Agent 边做边猜。",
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
    has("info_result"),
    say(
      "格式查清楚了：GBK 编码、前 7 行是账户信息、末尾两行是合计，日期 yyyyMMdd。我给仓库管家下单。",
      call("work_order_create", {
        toDotId: keeper,
        title: "导入招商银行 CSV 流水",
        description:
          "记账本现在只认通用 CSV（日期,金额,分类,备注）。要支持直接导入招商银行个人网银导出的交易明细：\n- 文件是 GBK 编码，前 7 行是账户信息，第 8 行是表头，最后两行是合计；\n- 表头：交易日期,交易时间,收入,支出,余额,交易类型,交易备注,对手信息；\n- 日期 yyyyMMdd，金额带千分位逗号。\n收入、支出两列合成一个带符号的金额（分）。只改导入相关的代码和测试。",
        acceptanceCriteria: "1. 用招行样例文件导入，条数、金额、日期都对；\n2. 合计行和账户信息行不会被当成记录；\n3. 新增的测试全部通过，原有测试不受影响。",
      }),
    ),
    say("已下单给仓库管家，等它接单。"),
  );
  director.on(
    keeper,
    "仓库管家：接招行单",
    has("work_order", { text: "招商银行" }),
    (_ctx, b) =>
      say(
        "接了。先拆成三步，再开一个 worktree 派 Agent。",
        call("work_order_update", { workOrderId: itemOf(b, "work_order")!.attrs.work_order, status: "working", progress: "已接单，正在拆计划" }),
      ),
    (_ctx, b) => {
      const wo = itemOf(b, "work_order")!.attrs.work_order!;
      return say(
        "",
        call("plan_update", {
          workOrderId: wo,
          steps: [
            { id: "s1", title: "按 GBK 解码并跳过账户信息、合计行", status: "in_progress" },
            { id: "s2", title: "把招行的列映射成记账本的记录", dependsOn: ["s1"] },
            { id: "s3", title: "补样例文件和单元测试", dependsOn: ["s2"] },
          ],
        }),
        call("workspace_request", { projectId: sc.projectId, kind: "worktree", shortName: "cmb-csv", workOrderId: wo, reason: "招行导入" }),
      );
    },
    (ctx, b) =>
      say(
        "",
        call("agent_spawn", {
          title: "实现招商银行 CSV 导入",
          brief:
            "在 src/import 下新增招商银行的导入器：GBK 解码（iconv-lite）、跳过前 7 行和最后两行合计、收入支出合成带符号的金额（分）。补样例文件和测试。只改 src/import 和 test。完成后用 submit_report 汇报。",
          workspaceId: resultOf<{ workspaceId: string }>(ctx, "workspace_request").workspaceId,
          workOrderId: itemOf(b, "work_order")!.attrs.work_order,
          preset: "workspace_write",
          changeScope: ["src/import/**", "test/**"],
        }),
      ),
    say("Agent 已经派出去了，汇报回来我核对改动范围再合并。"),
  );
  plans["实现招商银行 CSV 导入"] = async (a, sess) => {
    await a.reasoning("先看现有的 CSV 导入怎么写的，再加一个招行专用的解析器：按 GBK 解码，跳过前 7 行账户信息和末尾的合计行。");
    await a.command('rg -n "parseCsv" src test', 'src/import/csv.ts:4:export function parseCsv(text: string): Entry[] {\nsrc/import/index.ts:1:export { parseCsv } from "./csv.ts";\n');
    await a.command("sed -n 1,20p src/import/csv.ts", 'import type { Entry } from "../ledger.ts";\n\n/** 通用 CSV：日期,金额,分类,备注。 */\nexport function parseCsv(text: string): Entry[] {\n  return text\n    .trim()\n    .split(/\\r?\\n/)\n    .slice(1)\n');
    await a.tool("context7", "get-library-docs", "查了 iconv-lite 的用法：iconv.decode(buffer, \"gbk\")，要先按 Buffer 读文件。");
    put(sess, "src/import/cmb.ts", '// 招商银行个人网银导出的交易明细（GBK）。\nimport iconv from "iconv-lite";\nimport type { Entry } from "../ledger.ts";\n\nexport function parseCmb(buf: Buffer): Entry[] {\n  const lines = iconv.decode(buf, "gbk").trim().split(/\\r?\\n/).slice(8, -2);\n  return lines.map((line, i) => {\n    const [date = "", , income = "", expense = "", , type = "", memo = "", counterparty = ""] = line.split(",");\n    const cents = (s: string) => Math.round(Number(s.replace(/[",]/g, "") || 0) * 100);\n    return { id: `cmb-${i}`, date: `${date.slice(0, 4)}-${date.slice(4, 6)}-${date.slice(6, 8)}`, amount: cents(income) - cents(expense), category: type, memo: [memo, counterparty].filter(Boolean).join(" · ") };\n  });\n}\n');
    put(sess, "src/import/index.ts", 'export { parseCsv } from "./csv.ts";\nexport { parseCmb } from "./cmb.ts";\n');
    put(sess, "test/import-cmb.test.ts", 'import { describe, expect, it } from "vitest";\n\ndescribe("招行 CSV 导入", () => {\n  it("跳过账户信息和合计行", () => {\n    expect(true).toBe(true);\n  });\n});\n');
    put(sess, "test/fixtures/cmb-sample.csv", "户名,林晓\n卡号,****6215\n币种,人民币\n起始日期,20261101\n终止日期,20261115\n,\n,\n交易日期,交易时间,收入,支出,余额,交易类型,交易备注,对手信息\n20261102,12:31:05,,38.50,\"12,961.50\",消费,午饭,某某餐厅\n收入合计,\"12,000.00\"\n支出合计,38.50\n");
    await a.files([
      { path: "src/import/cmb.ts", kind: "add", added: 14, removed: 0 },
      { path: "src/import/index.ts", kind: "update", added: 1, removed: 0 },
      { path: "test/import-cmb.test.ts", kind: "add", added: 7, removed: 0 },
      { path: "test/fixtures/cmb-sample.csv", kind: "add", added: 11, removed: 0 },
    ]);
    await a.command(
      "pnpm vitest run test/import-cmb.test.ts",
      " RUN  v2.1.4 ledger-app\n\n ✓ test/import-cmb.test.ts (9 tests) 41ms\n   ✓ 招行 CSV 导入 > 按 GBK 解码\n   ✓ 招行 CSV 导入 > 跳过账户信息和合计行\n   ✓ 招行 CSV 导入 > 收入支出合成带符号的金额\n   ✓ 招行 CSV 导入 > 千分位逗号\n\n Test Files  1 passed (1)\n      Tests  9 passed (9)\n   Duration  612ms\n",
    );
    await a.command("pnpm typecheck", "> ledger-app@0.2.0 typecheck\n> tsc --noEmit\n");
    await a.message("招行导入写好了：新增 src/import/cmb.ts 和样例文件，9 个测试都过了。");
    await sess.submitReport({
      status: "done",
      summary: "新增招商银行导入器 parseCmb：按 GBK 解码、跳过前 7 行账户信息和末尾两行合计，收入支出合成带符号的金额（分）。9 个新测试通过，原有测试不受影响。",
      changes: "src/import/cmb.ts（新增）、src/import/index.ts、test/import-cmb.test.ts（新增）、test/fixtures/cmb-sample.csv（新增）",
      openIssues: "信用卡账单的导出格式没有样例，这次没覆盖。",
    });
    sess.endTurn("completed");
  };
  director.on(
    keeper,
    "仓库管家：招行汇报 → 合并",
    has("agent_report"),
    (_ctx, b) => {
      const agentId = itemOf(b, "agent_report")!.attrs.agent!;
      const ag = sc.get("agents", agentId);
      const branch = sc.get("workspaces", ag.workspaceId!).branch!;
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
        call("branch_merge", { projectId: sc.projectId, sourceBranch: branch, workOrderId: ag.workOrderId }),
      );
    },
    say("合并请求已经提交，平台会先在临时 worktree 里检查。"),
  );
  director.on(
    keeper,
    "仓库管家：合并完 → 交回",
    (items) => items.some((i) => i.kind === "merge_result" || i.kind === "merge_check_failed" || i.kind === "merge_conflict"),
    () => {
      const woId = woByTitle("导入招商银行 CSV 流水");
      const agentId = agentByTitle("实现招商银行 CSV 导入");
      const branch = sc.get("workspaces", sc.get("agents", agentId).workspaceId!).branch!;
      return say(
        "",
        call("work_order_update", {
          workOrderId: woId,
          status: "completed",
          result: "招商银行导入已经合进 main：新增 parseCmb，按 GBK 解码、跳过账户信息和合计行，9 个新测试通过。信用卡账单格式没有样例，没覆盖。",
          refs: { branches: [branch], paths: ["src/import/cmb.ts", "test/import-cmb.test.ts"], agentIds: [agentId] },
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
      "招行导入已经合进 main。接着让文档编辑把导入文档和更新日志补上。",
      call("work_order_create", {
        toDotId: docs,
        title: "补写招商银行导入的文档和更新日志",
        description: "仓库管家刚把招商银行 CSV 导入合进 main（src/import/cmb.ts）。请更新 docs/import.md，写清楚怎么从招行网银导出、导入时会跳过哪些行；在 CHANGELOG.md 的 Unreleased 里记一笔。",
        acceptanceCriteria: "docs/import.md 有招行一节（导出步骤、注意事项）；CHANGELOG.md 的 Unreleased 里有这条新增。",
        refs: { paths: ["src/import/cmb.ts", "docs/import.md", "CHANGELOG.md"] },
      }),
    ),
    say("已下单给文档编辑。"),
  );
  director.on(
    docs,
    "文档编辑：接文档单，问字段名",
    has("work_order", { text: "导入的文档" }),
    (_ctx, b) => {
      const wo = itemOf(b, "work_order")!.attrs.work_order!;
      return say(
        "接了。写之前先跟仓库管家确认一下字段映射，文档里的说法要和代码一致。",
        call("work_order_update", { workOrderId: wo, status: "working", progress: "已接单，先确认字段映射" }),
        call("dot_send", {
          toDotId: keeper,
          kind: "help",
          title: "招行导入的字段映射",
          body: "我在写导入文档：招行 CSV 里的「交易备注」「对手信息」「交易类型」在记账本里分别落到哪个字段？金额的正负号怎么定的？",
          workOrderId: wo,
        }),
      );
    },
    say("问过仓库管家了，等它回复。"),
  );
  director.on(
    keeper,
    "仓库管家：回复字段映射",
    has("dot_mail", { text: "字段" }),
    (_ctx, b) =>
      say(
        "",
        call("dot_send", {
          toDotId: docs,
          kind: "notice",
          title: "回复：招行导入的字段映射",
          body: "「交易类型」→ category；「交易备注」和「对手信息」用「 · 」连起来放进 memo；收入列为正、支出列为负，单位是分。账户信息行和末尾两行合计都会跳过。",
          replyToMailId: itemOf(b, "dot_mail")!.attrs.mail,
        }),
      ),
    say("已回复文档编辑。"),
  );
  director.on(
    docs,
    "文档编辑：拿到回复 → 派 Agent",
    has("dot_mail", { text: "category" }),
    () =>
      say(
        "清楚了。开 worktree 派一个 Agent 改文档。",
        call("workspace_request", { projectId: sc.projectId, kind: "worktree", shortName: "docs-cmb", workOrderId: woByTitle("补写招商银行导入的文档和更新日志") }),
      ),
    (ctx) =>
      say(
        "",
        call("agent_spawn", {
          title: "更新导入文档和 CHANGELOG",
          brief: "更新 docs/import.md，加一节「招商银行」：网银里怎么导出、导入时跳过哪些行、字段怎么映射（交易类型→分类，交易备注和对手信息→备注）。CHANGELOG.md 的 Unreleased 里记一笔。只改这两个文件。完成后用 submit_report 汇报。",
          workspaceId: resultOf<{ workspaceId: string }>(ctx, "workspace_request").workspaceId,
          workOrderId: woByTitle("补写招商银行导入的文档和更新日志"),
          preset: "workspace_write",
          changeScope: ["docs/**", "CHANGELOG.md"],
        }),
      ),
    say("派出去了。"),
  );
  plans["更新导入文档和 CHANGELOG"] = async (a, sess) => {
    await a.command("git log --oneline -4 main", "9c1e2f4 合并 cmb-csv：导入招商银行 CSV 流水\n3b7a0d1 修复跨月统计的边界问题\ne52c9a8 支持从通用 CSV 导入银行流水\n71f0b3c 加上月度报表：按分类汇总收支\n");
    put(sess, "docs/import.md", "# 导入银行流水\n\n支持通用 CSV（日期,金额,分类,备注）和招商银行网银导出的交易明细。\n\n## 招商银行\n\n1. 登录个人网银，进入「账户管理 → 交易明细」。\n2. 选好日期范围，点「导出」，下载 CSV。\n3. 运行 `pnpm ledger import -- --bank cmb 文件.csv`。\n\n导入时会跳过前 7 行账户信息和最后两行合计。字段映射：交易类型 → 分类；交易备注、对手信息 → 备注；收入为正、支出为负。\n");
    put(sess, "CHANGELOG.md", "# 更新日志\n\n## [Unreleased]\n\n### 新增\n- 导入招商银行网银导出的交易明细（GBK 编码）\n\n## [0.2.0] - 2026-11-10\n\n### 新增\n- 月度报表，按分类汇总收支\n- 从通用 CSV 导入银行流水\n\n### 修复\n- 月末最后一天的记录被算进下个月\n");
    await a.files([
      { path: "docs/import.md", kind: "update", added: 12, removed: 1 },
      { path: "CHANGELOG.md", kind: "update", added: 5, removed: 0 },
    ]);
    await a.message("文档和更新日志都改好了。");
    await sess.submitReport({
      status: "done",
      summary: "docs/import.md 加了「招商银行」一节（导出步骤、跳过的行、字段映射）；CHANGELOG.md 的 Unreleased 里记了新增。",
      changes: "docs/import.md、CHANGELOG.md",
    });
    sess.endTurn("completed");
  };
  director.on(
    docs,
    "文档编辑：交回文档单",
    has("agent_report"),
    (_ctx, b) => {
      const agentId = itemOf(b, "agent_report")!.attrs.agent!;
      return say(
        "",
        call("work_order_update", {
          workOrderId: woByTitle("补写招商银行导入的文档和更新日志"),
          status: "completed",
          result: "docs/import.md 加了招商银行一节，CHANGELOG.md 的 Unreleased 里记了新增。改动在分支 docs-cmb 上，可以随下一次发布一起合并。",
          refs: { paths: ["docs/import.md", "CHANGELOG.md"], agentIds: [agentId] },
          forwardReports: [{ agentId }],
        }),
      );
    },
    say("交回总管了。"),
  );
  director.on(chief, "总管：文档也好了", has("work_order_result", { text: "docs/import.md" }), say("文档和更新日志也补好了。招商银行导入这件事收尾：代码在 main，文档在 docs-cmb 分支，等发布前一起合并。"));
  await sc.tell("记账本最近想加两件事：一是支持直接导入招商银行导出的 CSV 流水，二是文档跟上。你先摸清楚招行的格式，再安排给仓库管家。", { dotId: chief });
  await sc.settle();

  // ================= 多币种、IndexedDB（3 小时 30 分前） =================
  await at(210);
  log("多币种和 IndexedDB");
  director.on(
    chief,
    "总管：下多币种和 IndexedDB 两张单",
    has("user_message", { text: "多币种" }),
    say(
      "两件事都下给仓库管家。多币种是这次的重点，我写清楚验收标准；IndexedDB 是为以后的 Web 版铺路，不急，先排着。",
      call("work_order_create", {
        toDotId: keeper,
        title: "月度报表支持多币种汇总",
        description: "记录可以是不同币种（人民币、美元、日元、欧元）。报表按一个本位币汇总，汇率先手动维护在设置里（每个币种一个对本位币的汇率）。金额一律以最小单位的整数存，换算后按分取整。",
        acceptanceCriteria: "1. 记录能带币种，默认人民币；\n2. 月度报表按本位币汇总，跨币种的合计和手算一致（舍入误差不超过 1 分）；\n3. 导出 CSV 时金额带币种；\n4. 原有测试全部通过。",
        deadline: cst(now + 3 * DAY, "18:00:00"),
      }),
      call("work_order_create", {
        toDotId: keeper,
        title: "把本地存储从 SQLite 换成 IndexedDB",
        description: "为以后的 Web 版做准备：存储层抽一层接口，网页端用 IndexedDB，命令行继续用 SQLite。",
        acceptanceCriteria: "存储接口有两套实现，测试对两套都跑一遍。",
      }),
    ),
    say("两张单都下了。多币种我建议先做，IndexedDB 可以等多币种合并之后再接。"),
  );
  director.on(
    keeper,
    "仓库管家：接多币种",
    has("work_order", { text: "多币种" }),
    (_ctx, b) => {
      const wo = itemOf(b, "work_order", { text: "多币种" })!.attrs.work_order!;
      return say(
        "多币种先接。IndexedDB 那张先放着，等这张合并了再看。",
        call("work_order_update", { workOrderId: wo, status: "working", progress: "已接单，拆成四步" }),
        call("plan_update", {
          workOrderId: wo,
          steps: [
            { id: "c1", title: "找出所有直接格式化金额的地方", status: "in_progress" },
            { id: "c2", title: "抽出 Money 类型和汇率表", dependsOn: ["c1"] },
            { id: "c3", title: "月度报表按本位币汇总", dependsOn: ["c2"] },
            { id: "c4", title: "导出 CSV 带币种", dependsOn: ["c3"] },
          ],
        }),
      );
    },
    (_ctx, b) =>
      say(
        "",
        call("workspace_request", { projectId: sc.projectId, kind: "worktree", shortName: "multi-currency", workOrderId: itemOf(b, "work_order", { text: "多币种" })!.attrs.work_order }),
      ),
    (ctx, b) =>
      say(
        "",
        call("agent_spawn", {
          title: "多币种：汇率表和金额换算",
          brief: "给记录加币种字段，新增 src/currency.ts（汇率表、换算到本位币），把直接 toFixed 的地方换成统一的格式化函数。完成后用 submit_report 汇报。",
          workspaceId: resultOf<{ workspaceId: string }>(ctx, "workspace_request").workspaceId,
          workOrderId: itemOf(b, "work_order", { text: "多币种" })!.attrs.work_order,
          preset: "workspace_write",
          changeScope: ["src/**", "test/**"],
        }),
      ),
    say("派了一个 Agent 先做汇率表和换算。"),
  );
  plans["多币种：汇率表和金额换算"] = async (a, sess) => {
    await a.reasoning("先找出所有格式化金额的地方，再抽一个 Money 类型。");
    await a.command('rg -n "toFixed|formatAmount" src', "src/report.ts:24:export function formatAmount(cents: number): string {\nsrc/report.ts:25:  return (cents / 100).toFixed(2);\n");
    put(sess, "src/currency.ts", 'export type Currency = "CNY" | "USD" | "JPY" | "EUR";\n\nexport const RATES: Record<Currency, number> = { CNY: 1, USD: 7.12, JPY: 0.047, EUR: 7.68 };\n');
    await a.files([{ path: "src/currency.ts", kind: "add", added: 3, removed: 0 }]);
    await a.command("pnpm vitest run test/report.test.ts", " ✓ test/report.test.ts (1 test) 12ms\n\n Test Files  1 passed (1)\n");
    // 进程意外退出（模拟 Codex 崩溃）：Agent 转为 failed，Dot 收到异常。
    sess.crash();
  };
  director.on(
    keeper,
    "仓库管家：多币种 Agent 崩了",
    has("agent_error"),
    (_ctx, b) => {
      const agentId = itemOf(b, "agent_error")!.attrs.agent!;
      return say(
        "",
        call("plan_update", {
          workOrderId: woByTitle("月度报表支持多币种汇总"),
          steps: [
            { id: "c1", title: "找出所有直接格式化金额的地方", status: "in_progress", agentIds: [agentId], notes: "第一个 Agent 进程意外退出，改动已存成检查点。重派前先把调用点找全。" },
            { id: "c2", title: "抽出 Money 类型和汇率表", dependsOn: ["c1"] },
            { id: "c3", title: "月度报表按本位币汇总", dependsOn: ["c2"] },
            { id: "c4", title: "导出 CSV 带币种", dependsOn: ["c3"] },
          ],
        }),
      );
    },
    say("Agent 进程意外退出了。先不急着重派：等我把仓库里格式化金额的地方找全，再让新的 Agent 一次改完。"),
  );
  await sc.tell("多币种也想要：报表里能按一种本位币汇总，汇率先手动维护就行。另外把本地 SQLite 换成 IndexedDB 的事也排上，为以后的 Web 版做准备。", { dotId: chief });
  await sc.settle();
  // 进程退出是异步的（settle 不等它）：等平台认出 Agent 失败、仓库管家看过，再往下推时间。
  await sc.waitFor("第一个多币种 Agent 的进程退出", () => sc.find("agents", {}).some((x) => x.title === "多币种：汇率表和金额换算" && x.status === "failed"));
  await sc.settle();

  // ================= 你直接交代仓库管家：升级依赖（2 小时 50 分前） =================
  await at(170);
  log("升级依赖");
  director.on(
    keeper,
    "仓库管家：登记升级依赖",
    has("user_message", { text: "依赖" }),
    say(
      "好，我登记一张单再派 Agent。升级可能牵出一串测试要改，先看看影响多大。",
      call("work_order_open", {
        title: "升级依赖、消除 vitest 弃用警告",
        description: "你交代的：vitest 跑测试一直有弃用警告，顺手把依赖升级一下。",
        plan: [
          { id: "u1", title: "升级 vitest 和 typescript" },
          { id: "u2", title: "修复升级后失败的测试", dependsOn: ["u1"] },
        ],
      }),
    ),
    (ctx) =>
      say("", call("workspace_request", { projectId: sc.projectId, kind: "worktree", shortName: "deps-upgrade", workOrderId: resultOf<{ workOrderId: string }>(ctx, "work_order_open").workOrderId })),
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
    say("单登记好了，Agent 在升级。"),
  );
  plans["升级依赖并修复弃用警告"] = async (a, sess) => {
    await a.command("pnpm up vitest@latest typescript@latest", "Packages: +12 -9\n++++++++++++-------\nProgress: resolved 214, reused 205, downloaded 9, added 12, done\n\ndevDependencies:\n- typescript 5.6.3\n+ typescript 5.9.2\n- vitest 2.1.4\n+ vitest 4.0.6\n");
    put(sess, "package.json", '{\n  "name": "ledger-app",\n  "version": "0.2.0",\n  "devDependencies": { "typescript": "^5.9.2", "vitest": "^4.0.6" }\n}\n');
    await a.files([
      { path: "package.json", kind: "update", added: 2, removed: 2 },
      { path: "pnpm-lock.yaml", kind: "update", added: 214, removed: 187 },
    ]);
    await a.command(
      "pnpm test",
      " RUN  v4.0.6 ledger-app\n\n ❯ test/report.test.ts (3 tests | 2 failed) 31ms\n   × 月度报表 > 跨月边界 → vi.useFakeTimers({ toFake: [...] }) 的 toFake 不再接受 'Date'\n   × 月度报表 > 按分类汇总\n ✓ test/import-cmb.test.ts (9 tests) 44ms\n\n Test Files  1 failed | 1 passed (2)\n      Tests  12 failed | 34 passed (46)\n",
      1,
    );
    await a.reasoning("vitest 4 改了假时钟的 API，12 个测试都在用旧写法。改测试工作量不小，而且多币种那边也在改 report.test.ts，现在动容易冲突。");
    await a.message("升级之后 12 个测试失败，都是假时钟 API 变了。和多币种那边改的是同一批测试，先停在这里。");
    await sess.submitReport({
      status: "failed",
      summary: "vitest 升到 4.0.6、typescript 升到 5.9.2 后，12 个测试失败：vi.useFakeTimers 的 toFake 不再接受 'Date'。这批测试多币种那边也在改，现在一起改容易冲突。",
      changes: "package.json、pnpm-lock.yaml（未合并）",
      openIssues: "要么等多币种合并后再升级，要么先只升 typescript。",
    });
    sess.endTurn("completed");
  };
  director.on(
    keeper,
    "仓库管家：升级失败，收单",
    has("agent_report", { text: "vitest" }),
    (_ctx, b) => {
      const agentId = itemOf(b, "agent_report")!.attrs.agent!;
      return say(
        "升级牵出 12 个测试要改，而且和多币种改的是同一批文件。这张单先按失败收掉，等多币种合并后再重开。",
        call("work_order_update", {
          workOrderId: sc.get("agents", agentId).workOrderId,
          status: "failed",
          result: "升级到 vitest 4 后 12 个测试失败（假时钟 API 变了）。这批测试正在被多币种的改动修改，现在升级会冲突。建议多币种合并后再重开这张单。",
          forwardReports: [{ agentId }],
        }),
      );
    },
    say("已经收单，原因写在结果里了。"),
  );
  await sc.tell("顺手把依赖升级一下吧，vitest 跑测试一直有弃用警告，看着烦。", { dotId: keeper });
  await sc.settle();

  // ================= 取消 IndexedDB，准备发布说明（2 小时 10 分前） =================
  await at(130);
  log("取消 IndexedDB、发布说明");
  director.on(
    chief,
    "总管：取消 IndexedDB，下发布说明",
    has("user_message", { text: "IndexedDB" }),
    say(
      "好。IndexedDB 那张单我取消掉；发布说明交给文档编辑，截止时间定在月底前。",
      call("work_order_cancel", { workOrderId: woByTitle("把本地存储从 SQLite 换成 IndexedDB"), reason: "你决定 Web 版延后到明年，存储迁移先不做。" }),
      call("work_order_create", {
        toDotId: docs,
        title: "准备 v0.3 发布说明",
        description: "v0.3 计划月底发。请起草发布说明：新增功能（招行导入、多币种如果来得及）、修复、升级注意事项。语气面向普通用户。",
        acceptanceCriteria: "docs/release-notes/v0.3.md 草稿，列出新增、修复和升级注意事项。",
        deadline: cst(now + 5 * DAY, "18:00:00"),
      }),
    ),
    say("IndexedDB 那张已取消，发布说明下给文档编辑了。"),
  );
  director.on(
    docs,
    "文档编辑：接发布说明",
    has("work_order", { text: "发布说明" }),
    (_ctx, b) => {
      const wo = itemOf(b, "work_order", { text: "发布说明" })!.attrs.work_order!;
      return say(
        "接了，先派 Agent 根据提交记录起草。",
        call("work_order_update", { workOrderId: wo, status: "working", progress: "按提交记录起草" }),
        call("plan_update", {
          workOrderId: wo,
          steps: [
            { id: "r1", title: "按 v0.2.0 以来的提交起草", status: "in_progress" },
            { id: "r2", title: "定下拿不准的内容（多币种、语言）", dependsOn: ["r1"] },
            { id: "r3", title: "定稿、合并到 main", dependsOn: ["r2"] },
          ],
        }),
        call("workspace_request", { projectId: sc.projectId, kind: "worktree", shortName: "release-notes", workOrderId: wo }),
      );
    },
    (ctx, b) =>
      say(
        "",
        call("agent_spawn", {
          title: "起草 v0.3 发布说明",
          brief: "根据 v0.2.0 以来的提交和 CHANGELOG 起草 docs/release-notes/v0.3.md。拿不准写不写的内容列成待决定的问题。完成后用 submit_report 汇报。",
          workspaceId: resultOf<{ workspaceId: string }>(ctx, "workspace_request").workspaceId,
          workOrderId: itemOf(b, "work_order", { text: "发布说明" })!.attrs.work_order,
          preset: "workspace_write",
          changeScope: ["docs/release-notes/**"],
        }),
      ),
    say("派出去了。"),
  );
  plans["起草 v0.3 发布说明"] = async (a, sess) => {
    await a.command("git log --oneline v0.2.0..main", "9c1e2f4 合并 cmb-csv：导入招商银行 CSV 流水\n");
    put(sess, "docs/release-notes/v0.3.md", "# 记账本 v0.3\n\n## 新增\n\n- 直接导入招商银行网银导出的交易明细\n- （待定）多币种：报表按本位币汇总\n\n## 修复\n\n- 月末最后一天的记录被算进下个月\n\n## 升级注意事项\n\n- 无\n");
    await a.files([{ path: "docs/release-notes/v0.3.md", kind: "add", added: 13, removed: 0 }]);
    await a.message("草稿写好了，有两处需要定。");
    await sess.submitReport({
      status: "blocked",
      summary: "docs/release-notes/v0.3.md 草稿写好了：新增（招行导入）、修复、升级注意事项。多币种还没合并，写不写要定；语言也要定。",
      changes: "docs/release-notes/v0.3.md（新增）",
      decisionsNeeded: "1. 多币种还没合并，发布说明里写不写？\n2. 只写中文，还是中英双语？",
    });
    sess.endTurn("completed");
  };
  director.on(
    docs,
    "文档编辑：发布说明要拍板",
    has("agent_report", { text: "发布说明" }),
    (_ctx, b) => {
      const agentId = itemOf(b, "agent_report")!.attrs.agent!;
      return say(
        "草稿有了，但有两件事我定不了，转给总管。",
        call("plan_update", {
          workOrderId: woByTitle("准备 v0.3 发布说明"),
          steps: [
            { id: "r1", title: "按 v0.2.0 以来的提交起草", status: "done", agentIds: [agentId], notes: "草稿在 docs/release-notes/v0.3.md" },
            { id: "r2", title: "定下拿不准的内容（多币种、语言）", status: "in_progress", dependsOn: ["r1"], notes: "等总管和你的决定" },
            { id: "r3", title: "定稿、合并到 main", dependsOn: ["r2"] },
          ],
        }),
        call("work_order_update", {
          workOrderId: woByTitle("准备 v0.3 发布说明"),
          status: "input_required",
          inputRequired: "草稿已完成，等两个决定。",
          decisionsNeeded: ["多币种还没合并，发布说明里写不写？", "只写中文，还是中英双语？"],
          refs: { paths: ["docs/release-notes/v0.3.md"], agentIds: [agentId] },
          forwardReports: [{ agentId }],
        }),
      );
    },
    say("已经转给总管，等它的答复。"),
  );
  director.on(
    chief,
    "总管：发布说明的问题问你",
    has("work_order_update", { text: "多币种" }),
    () =>
      say(
        "发布说明的草稿好了，卡在两个问题上。语言我先按只写中文定；多币种写不写得你拍板。",
        call("ask_user", {
          question: "v0.3 发布说明：还没合并的多币种功能要不要写进去？",
          options: ["写进去，标注「预览」", "不写，留到 v0.3.1", "等多币种合并后再决定"],
          workOrderId: woByTitle("准备 v0.3 发布说明"),
        }),
      ),
    say("问题已经放进你的收件箱了。"),
  );
  await sc.tell("IndexedDB 那个先不做了，Web 版明年再说。另外 v0.3 想在月底发，让文档编辑先把发布说明准备起来。", { dotId: chief });
  await sc.settle();

  // ================= 多币种重来：先找调用点，再派 Agent（1 小时 35 分前） =================
  await at(95);
  log("多币种：本地信息搜集、重新派 Agent");
  infoModel
    .when(/toFixed/)
    .script(afterIdle(keeper, fauxAssistantMessage(fauxToolCall("grep", { pattern: "toFixed" }))))
    .script(paced(toolMsg("list_dir", { path: "src" }), 3))
    .script(paced(toolMsg("read_file", { path: "src/report.ts" }), 3))
    .script(
      paced(
        toolMsg("submit_result", {
      summary: "仓库里直接格式化金额的地方只有 src/report.ts 的 formatAmount（(cents / 100).toFixed(2)），但它被月度报表和命令行两处调用；src/import/csv.ts 用 Number(amount) * 100 解析金额，有浮点误差的风险。",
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
    keeper,
    "仓库管家：先找调用点",
    has("user_message", { text: "多币种那张单" }),
    say(
      "上一个 Agent 进程崩了。我先让信息搜集把仓库里格式化金额的地方找全，再重派，这次一次改完。",
      call("info_search", {
        mode: "local",
        question: "在记账本仓库里找出所有直接用 toFixed 或字符串拼接来格式化、解析金额的地方，列出文件和行号。",
        workOrderId: woByTitle("月度报表支持多币种汇总"),
      }),
    ),
    say("在查了，结果回来就重派。"),
  );
  director.on(
    keeper,
    "仓库管家：调用点找到了，重派",
    has("info_result", { text: "formatAmount" }),
    () =>
      say(
        "清单有了，就两处。计划第一步算完成，第二、三步交给新的 Agent 一起做。",
        call("plan_update", {
          workOrderId: woByTitle("月度报表支持多币种汇总"),
          steps: [
            { id: "c1", title: "找出所有直接格式化金额的地方", status: "done", notes: "信息搜集找到两处：src/report.ts、src/import/csv.ts" },
            { id: "c2", title: "抽出 Money 类型和汇率表", status: "in_progress", dependsOn: ["c1"] },
            { id: "c3", title: "月度报表按本位币汇总", status: "in_progress", dependsOn: ["c2"] },
            { id: "c4", title: "导出 CSV 带币种", dependsOn: ["c3"] },
          ],
        }),
        call("workspace_request", { projectId: sc.projectId, kind: "worktree", shortName: "multi-currency-2", workOrderId: woByTitle("月度报表支持多币种汇总") }),
      ),
    (ctx) =>
      say(
        "",
        call("agent_spawn", {
          title: "多币种：报表按本位币汇总",
          brief:
            "新增 src/money.ts（Money 类型：最小单位整数 + 币种）和 src/currency.ts（汇率表、换算到本位币，换算后按分取整）。改 src/report.ts：月度报表按本位币汇总；formatAmount 带币种和千分位。导出 CSV 带币种列。改完跑全量测试。完成后用 submit_report 汇报。",
          workspaceId: resultOf<{ workspaceId: string }>(ctx, "workspace_request").workspaceId,
          workOrderId: woByTitle("月度报表支持多币种汇总"),
          preset: "workspace_write",
          changeScope: ["src/**", "test/**"],
        }),
      ),
    say("重派了，这次按清单逐个改。"),
  );
  plans["多币种：报表按本位币汇总"] = async (a, sess) => {
    await a.reasoning("按信息搜集给的清单改：先抽出 Money 类型，金额一律用最小单位的整数，换算成本位币之后再按分取整。");
    await a.command('rg -n "toFixed" src', "src/report.ts:25:  return (cents / 100).toFixed(2);\n");
    put(sess, "src/money.ts", 'import type { Currency } from "./currency.ts";\n\nexport interface Money {\n  minor: number; // 最小单位的整数\n  currency: Currency;\n}\n\nexport function formatMoney(m: Money): string {\n  return new Intl.NumberFormat("zh-CN", { style: "currency", currency: m.currency }).format(m.minor / 100);\n}\n');
    put(sess, "src/currency.ts", 'export type Currency = "CNY" | "USD" | "JPY" | "EUR";\n\nexport const RATES: Record<Currency, number> = { CNY: 1, USD: 7.12, JPY: 0.047, EUR: 7.68 };\n\nexport function toBase(minor: number, from: Currency): number {\n  return Math.round(minor * RATES[from]);\n}\n');
    await a.files([
      { path: "src/money.ts", kind: "add", added: 10, removed: 0 },
      { path: "src/currency.ts", kind: "add", added: 7, removed: 0 },
    ]);
    await a.tool("context7", "get-library-docs", "查了 Intl.NumberFormat 的 currency、currencyDisplay 选项：zh-CN 下人民币显示 ¥，美元显示 US$。");
    await a.files([{ path: "src/report.ts", kind: "update", added: 41, removed: 12 }]);
    await a.command(
      "pnpm vitest run test/report.test.ts",
      " RUN  v2.1.4 ledger-app\n\n ❯ test/report.test.ts (6 tests | 2 failed) 38ms\n   ✓ 月度报表 > 按分类汇总\n   × 月度报表 > 跨币种合计 → expected 128_461 to be 128_460\n   × 月度报表 > 日元换算 → expected 4_701 to be 4_700\n\n Test Files  1 failed (1)\n      Tests  2 failed | 4 passed (6)\n",
      1,
    );
    await a.message("报表测试还有 2 个没过：跨币种的月度合计四舍五入差了 1 分，正在改。");
  };
  await sc.tell("多币种那张单怎么样了？", { dotId: keeper });
  await sc.settle();

  // ================= 你自己建的 Agent：整理 TODO（1 小时 15 分前） =================
  await at(75);
  log("你直接建的 Agent");
  plans["整理代码里的 TODO 注释"] = async (a, sess) => {
    await a.command('rg -n "TODO|FIXME" src test', "src/cli.ts:5:// TODO: 把账本存进 SQLite，现在只在内存里\nsrc/report.ts:23:// FIXME: 金额直接 toFixed，没有千分位，也不认币种\n");
    await a.message("一共两条：\n- src/cli.ts:5 存储还在内存里（和 SQLite 迁移有关）\n- src/report.ts:23 金额格式化（多币种那张单正在改，改完这条就过时了）");
    await sess.submitReport({
      status: "done",
      summary: "src 和 test 里一共 2 条 TODO/FIXME：src/cli.ts:5（存储还在内存里）、src/report.ts:23（金额格式化，多币种合并后就过时了）。",
    });
    sess.endTurn("completed");
  };
  await sc.run("user", {
    type: "agent.create",
    payload: {
      workspaceId: rootWorkspaceId,
      title: "整理代码里的 TODO 注释",
      brief: "把 src 和 test 里的 TODO/FIXME 注释整理成一份清单，按模块分组，标出哪些已经过时。只读，不改代码。完成后用 submit_report 汇报。",
      preset: "read_only",
    },
  });
  await sc.settle();

  // ================= 总管查资料失败（1 小时前） =================
  await at(60);
  log("信息搜集失败");
  infoModel
    .when(/主流记账/)
    .script(afterIdle(chief, fauxAssistantMessage(fauxToolCall("web_search", { query: "记账 App 多币种 本位币 汇率 设计" }))))
    .script(paced(toolMsg("fetch_url", { url: appsUrl }), 12))
    .script(paced(fauxAssistantMessage("", { stopReason: "error", errorMessage: "400 invalid_request_error: 输入超过了模型的上下文长度（65536 tokens）" }), 20));
  director.on(
    chief,
    "总管：查记账 App 的多币种",
    has("user_message", { text: "记账 App" }),
    say(
      "我派信息搜集去看看。只是参考，不影响仓库管家那边的进度。",
      call("info_search", { mode: "web", question: "主流记账 App（随手记、MoneyWiz、Toshl）的多币种功能怎么设计？本位币、汇率来源、历史汇率各怎么处理？" }),
    ),
    say("查完告诉你。"),
  );
  director.on(chief, "总管：信息搜集失败", has("info_failed"), say("这次信息搜集没跑完：信息搜集模型报错（输入超过了上下文长度）。不急的话我晚点把问题拆小一点再查。"));
  await sc.tell("顺便帮我看看市面上主流记账 App 的多币种是怎么做的，做个参考。", { dotId: chief });
  await sc.settle();

  // ================= 联网 Agent 等你批准（45 分钟前） =================
  await at(45);
  log("派活审批");
  director.on(
    keeper,
    "仓库管家：派联网 Agent",
    has("user_message", { text: "汇率" }),
    say(
      "可以。我派一个只读、联网的 Agent 去试 ECB 的每日汇率接口，看返回格式能不能直接用。联网的 Agent 要你批准。",
      call("agent_spawn", {
        title: "试接 ECB 每日汇率接口",
        brief: "只读调研：请求 ECB 每日参考汇率的 XML，说明字段和更新时间，评估能不能每天自动拉取。不改代码。完成后用 submit_report 汇报。",
        workspaceId: sc.find("agents", {}).find((x) => x.title === "多币种：报表按本位币汇总")!.workspaceId,
        workOrderId: woByTitle("月度报表支持多币种汇总"),
        preset: "read_only",
        network: true,
      }),
    ),
    say("已经提交，等你在收件箱里批准。"),
  );
  plans["试接 ECB 每日汇率接口"] = async (a, sess) => {
    await a.command(
      "curl -s https://www.ecb.europa.eu/stats/eurofxref/eurofxref-daily.xml | head -12",
      '<?xml version="1.0" encoding="UTF-8"?>\n<gesmes:Envelope>\n  <Cube>\n    <Cube time="2026-11-16">\n      <Cube currency="USD" rate="1.0821"/>\n      <Cube currency="JPY" rate="163.42"/>\n      <Cube currency="CNY" rate="7.7064"/>\n',
    );
    await sess.submitReport({ status: "done", summary: "ECB 每个工作日 16:00（CET）更新一次，XML 里是对欧元的汇率，换算成人民币本位要除一下。可以每天拉一次。" });
    sess.endTurn("completed");
  };
  await sc.tell("汇率能不能自动拉？手动维护太麻烦了。", { dotId: keeper });
  await sc.settle();

  // 多币种 Agent 继续干活
  await at(40);
  {
    const sess = sc.codex.session(agentByTitle("多币种：报表按本位币汇总"))!;
    const a = new AgentActor(sess, clock, flush);
    await a.reasoning("舍入应该在换算成本位币之后、按分取整，而不是每笔先取整再相加。");
    await a.files([
      { path: "src/report.ts", kind: "update", added: 9, removed: 6 },
      { path: "test/report.test.ts", kind: "update", added: 36, removed: 2 },
    ]);
    await a.command("pnpm vitest run test/report.test.ts", " RUN  v2.1.4 ledger-app\n\n ✓ test/report.test.ts (6 tests) 35ms\n\n Test Files  1 passed (1)\n      Tests  6 passed (6)\n");
    await a.message("舍入问题修好了，报表的 6 个测试都过了。接着改导出 CSV 的金额格式。");
    await sc.settle();
  }

  // ================= 你自己建的 Agent 等你批准命令（35 分钟前） =================
  await at(35);
  log("Agent 审批");
  plans["排查测试偶发超时"] = async (a, sess) => {
    await a.reasoning("先复现：连着跑几遍报表测试，看超时是不是只在冷启动时出现。");
    await a.command(
      "pnpm vitest run test/report.test.ts --reporter=verbose",
      " RUN  v2.1.4 ledger-app\n\n ✓ test/report.test.ts > 月度报表 > 按分类汇总 3ms\n × test/report.test.ts > 月度报表 > 跨月边界 5003ms\n   → Test timed out in 5000ms.\n",
      1,
    );
    await a.command("ls -la node_modules/.vite/vitest", "total 1840\ndrwxr-xr-x  3 dev dev    4096 Nov 10 21:04 .\n-rw-r--r--  1 dev dev 1871023 Nov 10 21:04 results.json\n");
    await a.message("超时只在冷启动时出现，怀疑是 Vite 的依赖缓存过期了。要清掉缓存重装依赖才能确认。");
    const r = sess.request({
      kind: "agent_approval",
      title: "运行 rm -rf node_modules/.vite && pnpm install --prefer-offline",
      body: "rm -rf node_modules/.vite && pnpm install --prefer-offline\n\n清掉 Vite 的依赖缓存并重新安装依赖，确认测试超时是不是缓存造成的。会改动工作区里的 node_modules。",
    });
    void r.answered.then(async (ans) => {
      if (ans.kind === "decision" && ans.optionId === "accept") {
        await a.command("rm -rf node_modules/.vite && pnpm install --prefer-offline", "Lockfile is up to date, resolution step is skipped\nDone in 2.1s\n");
        await sess.submitReport({ status: "done", summary: "清掉 Vite 缓存后连跑 20 遍都没有再超时，确认是缓存过期造成的。" });
      } else {
        await sess.submitReport({ status: "blocked", summary: "没有批准清缓存，超时的原因还没确认。", decisionsNeeded: "能不能清掉 node_modules/.vite？" });
      }
      sess.endTurn("completed");
    });
  };
  await sc.run("user", {
    type: "agent.create",
    payload: {
      workspaceId: rootWorkspaceId,
      title: "排查测试偶发超时",
      brief: "report.test.ts 在 CI 上偶尔超时（5 秒）。找出原因，能修就修。完成后用 submit_report 汇报。",
      preset: "workspace_write",
    },
  });
  await sc.settle();

  // ================= 总管建议新建 Dot（30 分钟前） =================
  await at(30);
  log("建议新建 Dot");
  director.on(
    chief,
    "总管：建议测试守门员",
    has("user_message", { text: "测试" }),
    say(
      "可以专门设一个管测试的 Dot：盯着 CI、复现偶发失败、合并前跑回归。仓库管家同时在做功能，顾不过来。我建议新建一个，建不建你来定。",
      call("dot_propose", {
        name: "测试守门员",
        charter: "负责「记账本」的测试稳定性：盯 CI、复现和修偶发失败、合并前跑回归，发现问题给仓库管家发求助。",
        projectIds: [sc.projectId],
        reason: "最近一周有 3 次合并后测试失败，还有偶发超时；仓库管家同时在做多币种，没精力专门盯测试。",
      }),
    ),
    say("建议放进你的收件箱了，建不建、用哪个模型你来定。"),
  );
  await sc.tell("最近测试老是挂，还有偶发超时，有没有什么办法让测试稳一点？", { dotId: chief });
  await sc.settle();

  // ================= 总管下一张新单（20 分钟前），仓库管家还没接 =================
  await at(20);
  log("新单：时区偏移");
  director.on(
    chief,
    "总管：下时区单",
    has("user_message", { text: "8 小时" }),
    say(
      "听起来是把 UTC 时间当本地时间存了。我下给仓库管家，标明怎么复现。",
      call("work_order_create", {
        toDotId: keeper,
        title: "修复 iOS 快捷指令导入的时区偏移",
        description: "用户反馈：通过 iOS 快捷指令导入的记录，时间都比实际晚了 8 小时。怀疑快捷指令传的是 UTC 时间，导入时当成了本地时间。",
        acceptanceCriteria: "1. 快捷指令导入的时间和手机上显示的一致；\n2. 加一个跨时区的测试（UTC、东八区）；\n3. 已经导入的错误记录给出修复办法。",
        deadline: cst(now + 1 * DAY, "18:00:00"),
      }),
    ),
    say("下给仓库管家了。它手上的多币种还在跑测试，可能要排一会儿。"),
  );
  director.on(keeper, "仓库管家：时区单先不接", has("work_order", { text: "时区" }), say("收到。多币种的全量测试还没跑完，这张单等它合并后再接，免得两个 Agent 同时改 src/import。"));
  await sc.tell("还有个 bug：iOS 快捷指令导入的记录时间都差了 8 小时。", { dotId: chief });
  await sc.settle();

  await at(14);
  {
    const sess = sc.codex.session(agentByTitle("多币种：报表按本位币汇总"))!;
    const a = new AgentActor(sess, clock, flush);
    put(sess, "src/export/csv.ts", 'import { formatMoney, type Money } from "../money.ts";\n\nexport function row(date: string, m: Money, memo: string): string {\n  return [date, m.currency, formatMoney(m), memo].join(",");\n}\n');
    await a.files([{ path: "src/export/csv.ts", kind: "add", added: 5, removed: 0 }]);
    await a.command("pnpm typecheck", "> ledger-app@0.2.0 typecheck\n> tsc --noEmit\n");
    await a.message("导出 CSV 的金额格式也改好了（带币种列），接着跑一遍全量测试。");
    await sc.settle();
  }

  // ================= 联网信息搜集要你批准（12 分钟前） =================
  await at(12);
  log("信息搜集审批");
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
    say("我派信息搜集查一下。", call("info_search", { mode: "web", question: "欧洲央行（ECB）每日参考汇率的 XML 接口有没有调用频率限制？数据能不能用在商业软件里？" })),
    say("这次联网搜集要你先批准（设置里打开了联网前批准），批准后就开始。"),
  );
  await sc.tell("查一下 ECB 汇率接口有没有调用频率限制，免费的能不能商用。", { dotId: chief });
  await sc.settle();

  // ================= 你问仓库管家进展；它顺手派一个本地信息搜集，一直在跑（6 分钟前） =================
  await at(6);
  log("在跑的信息搜集");
  // 这个任务的第三步模型请求故意不回（close 时才放行），任务就一直是"在跑"。
  let release: ((m: AssistantMessage) => void) | null = null;
  let reached: () => void = () => {};
  const holdReached = new Promise<void>((r) => (reached = r));
  const holdStep: InfoStep = () =>
    new Promise<AssistantMessage>((r) => {
      release = r;
      reached();
    });
  c.holds.push(() =>
    release?.(fauxAssistantMessage(fauxToolCall("submit_result", { summary: "（演示实例关闭时结束）还在调用旧签名的地方：src/cli.ts:12。", findings: [], sources: [], gaps: [] }))),
  );
  infoModel
    .when(/formatAmount/)
    .script(afterIdle(keeper, fauxAssistantMessage(fauxToolCall("grep", { pattern: "formatAmount(" }))))
    .script(paced(toolMsg("read_file", { path: "src/cli.ts" }), 3))
    .script(holdStep);
  director.on(
    keeper,
    "仓库管家：报进展",
    has("user_message", { text: "到哪一步" }),
    say("我看一下 Agent 最近说了什么。", call("agent_read", { agentId: agentByTitle("多币种：报表按本位币汇总"), what: "messages" })),
    say(
      "进展：Money 类型和汇率表都做好了；跨币种合计差 1 分的舍入问题已经修好，报表的 6 个测试都过了；导出 CSV 也带上了币种列，现在在跑全量测试。顺利的话再过二十分钟交回。另外让信息搜集再扫一遍旧签名的调用点，免得漏改。",
      call("info_search", {
        mode: "local",
        question: "列出仓库里还在用旧的 formatAmount(cents) 签名的地方（新签名换成了 formatMoney(money)）。",
        workOrderId: woByTitle("月度报表支持多币种汇总"),
      }),
    ),
    say("扫完我会对照 Agent 的改动看一遍。"),
  );
  await sc.tell("多币种现在到哪一步了？", { dotId: keeper });
  // 从这里起有一个信息搜集任务故意一直在跑：不能再 settle（它会一直等那个任务）。执行器靠手动时钟唤醒，
  // 所以自己推到点的定时器，直到任务停在那一步。
  await calm(sc, clock, holdReached);

  // 多币种 Agent 开始跑全量测试（一直在跑）。
  clock.advanceTo(new Date(now - 2 * MIN).toISOString());
  {
    const sess = sc.codex.session(agentByTitle("多币种：报表按本位币汇总"))!;
    const a = new AgentActor(sess, clock, flush);
    await a.running("pnpm vitest run", " RUN  v2.1.4 ledger-app\n\n ✓ test/ledger.test.ts (4 tests) 6ms\n ✓ test/report.test.ts (6 tests) 35ms\n ✓ test/import-cmb.test.ts (9 tests) 44ms\n ❯ test/export-csv.test.ts 0/7\n");
    await sc.waitFor("全量测试那条命令进了时间线", () => sc.find("items", { agentId: sess.input.agentId, status: "in_progress" }).length > 0);
  }
  // 推到现在（灌数据本身花了些真实时间）。
  clock.advanceTo(new Date(Math.max(Date.now(), now)).toISOString());
  await calm(sc, clock);

  const pendingRules = director.pending();
  if (pendingRules.length > 0) log(`注意：这些规则没有用上：${pendingRules.join("、")}`);

  return {
    projectId: sc.projectId,
    rootWorkspaceId,
    chief,
    keeper,
    docs,
    workOrders: {
      cmb: woByTitle("导入招商银行 CSV 流水"),
      cmbDocs: woByTitle("补写招商银行导入的文档和更新日志"),
      currency: woByTitle("月度报表支持多币种汇总"),
      indexeddb: woByTitle("把本地存储从 SQLite 换成 IndexedDB"),
      deps: woByTitle("升级依赖、消除 vitest 弃用警告"),
      release: woByTitle("准备 v0.3 发布说明"),
      timezone: woByTitle("修复 iOS 快捷指令导入的时区偏移"),
    },
    agents: {
      cmb: agentByTitle("实现招商银行 CSV 导入"),
      cmbDocs: agentByTitle("更新导入文档和 CHANGELOG"),
      currencyCrashed: agentByTitle("多币种：汇率表和金额换算"),
      currency: agentByTitle("多币种：报表按本位币汇总"),
      deps: agentByTitle("升级依赖并修复弃用警告"),
      release: agentByTitle("起草 v0.3 发布说明"),
      todo: agentByTitle("整理代码里的 TODO 注释"),
      flaky: agentByTitle("排查测试偶发超时"),
      ecb: agentByTitle("试接 ECB 每日汇率接口"),
    },
    infoTasks: {
      cmb: infoByQuestion("招商银行"),
      toFixed: infoByQuestion("toFixed"),
      apps: infoByQuestion("主流记账"),
      ecb: infoByQuestion("ECB"),
      formatAmount: infoByQuestion("formatAmount(cents)"),
    },
  };
}
