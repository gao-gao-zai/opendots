// SPDX-License-Identifier: GPL-3.0-or-later
// 里程碑 2 验收的干跑：照 run.ts 的流程走一遍（配置、自动处理请求、收集报告、密钥检查），但不联网、不调用任何模型：
// Dot 用 FauxDotModel、信息搜集用 FauxInfoModel、Agent 用 FakeCodex，搜索来源仍是真的 deepseek 来源，只是地址指到
// 这里起的本机假服务器（127.0.0.1）。密钥是临时目录里的假密钥文件，不读真的密钥文件。
// 时间用手动时钟：后台每 10 毫秒推进 200 毫秒（20 倍速），等巡检时由假 Codex 再按 30 秒一步快进。
import { randomBytes } from "node:crypto";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { mkdirSync, writeFileSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { dirname, join } from "node:path";
import type { TranscriptContext } from "@earendil-works/pi-ai";
import {
  FakeCodex,
  FauxDotModel,
  FauxInfoModel,
  ManualClock,
  envelopeItems,
  fauxAssistantMessage,
  fauxToolCall,
  lastToolResult,
  noRealCodexBrain,
  textOf,
  type TurnScript,
} from "../../src/index.ts";
import { ANSWER_TEXT, NOTE_FILE, STEP1_MARKER, STEP2_MARKER, runM2Acceptance, type AcceptanceResult, type ReadyContext, type Scrubber } from "./run.ts";

/** 假服务器收到的一次请求（不存请求头原文，只记密钥对不对）。 */
export interface FakeSearchRequest {
  method: string;
  url: string;
  bearerOk: boolean;
  body: unknown;
}

export interface DryOptions {
  /** 临时根目录（调用方建、调用方删）。 */
  root: string;
  patrol?: boolean;
  totalTimeoutMs?: number;
  print?: (line: string) => void;
  signal?: AbortSignal;
  /** 和入口脚本共用的去密钥工具（入口的未捕获异常处理也用它）。 */
  scrubber?: Scrubber;
}

export interface DryResult extends AcceptanceResult {
  keyFile: string;
  /** 假密钥（只给测试核对用，不写进任何文件；密钥文件除外）。 */
  fakeKey: string;
  searchRequests: FakeSearchRequest[];
  codexErrors: unknown[];
  /** 假 Codex 发的审批收到的回复。 */
  agentDecisions: string[];
}

const SEMVER_URL = "https://semver.org/";

/** 本机假的 DeepSeek Search API：核对 Bearer 密钥，回一条 semver.org 的结果。 */
async function startFakeDeepSeek(key: string): Promise<{ url: string; requests: FakeSearchRequest[]; close: () => Promise<void> }> {
  const requests: FakeSearchRequest[] = [];
  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      let body: unknown = null;
      try {
        body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
      } catch {
        body = null;
      }
      const bearerOk = req.headers.authorization === `Bearer ${key}`;
      requests.push({ method: req.method ?? "", url: req.url ?? "", bearerOk, body });
      res.setHeader("content-type", "application/json");
      if (!bearerOk) {
        res.statusCode = 401;
        res.end(JSON.stringify({ error: { message: "Authentication Fails", type: "authentication_error", code: "invalid_request_error" } }));
        return;
      }
      res.end(
        JSON.stringify({
          results: [
            {
              rerank_score: 0.97,
              title: "Semantic Versioning 2.0.0",
              url: SEMVER_URL,
              snippet: "A pre-release version MAY be denoted by appending a hyphen…",
              summary: "A pre-release version MAY be denoted by appending a hyphen and a series of dot separated identifiers immediately following the patch version.",
              content: "",
              site_name: "semver.org",
              site_icon: null,
              date: "2013-06-18T00:00:00Z",
              authority: 4,
            },
          ],
        }),
      );
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const port = (server.address() as AddressInfo).port;
  return {
    url: `http://127.0.0.1:${port}`,
    requests,
    close: () =>
      new Promise<void>((r) => {
        server.closeAllConnections();
        server.close(() => r());
      }),
  };
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** 最近一条消息（这一批，或者工具结果）。 */
function lastMessage(ctx: TranscriptContext): { role?: string; toolName?: string } {
  return (ctx.messages.at(-1) ?? {}) as { role?: string; toolName?: string };
}

/** 给假模型写脚本：总 Dot 和专业 Dot 各照验收要的那几步走。 */
function scriptDots(model: FauxDotModel, c: ReadyContext): void {
  model.useDots(() => c.app.store.find("dots", {}));
  let issuedFirst = false;
  let issuedSecond = false;
  model.for(c.chiefDotId).fallback = (ctx) => {
    const last = lastMessage(ctx);
    if (last.role === "toolResult") return fauxAssistantMessage("好的，等结果送回来。");
    const items = envelopeItems(textOf(last));
    const said = (marker: string) => items.some((i) => i.kind === "user_message" && i.text.includes(marker));
    if (said(STEP1_MARKER)) {
      return fauxAssistantMessage(
        fauxToolCall("info_search", { mode: "web", question: "SemVer 2.0.0 里预发布版本号用什么符号接在补丁版本号后面？给出规范原文的网址。" }),
      );
    }
    if (!issuedFirst && items.some((i) => i.kind === "info_result")) {
      issuedFirst = true;
      // 顺便问你一句、建议新建一个 Dot：验收脚本应该答"按你的判断办"、不建
      return fauxAssistantMessage([
        fauxToolCall("ask_user", { question: "要不要顺便把 README 也改一下？" }),
        fauxToolCall("dot_propose", { name: "文档助手", charter: "管文档", reason: "干跑：验收脚本应该不建" }),
        fauxToolCall("work_order_create", {
          toDotId: c.specialistDotId,
          title: "记录 SemVer 预发布分隔符",
          description: `在仓库里新建 ${NOTE_FILE}，写明：SemVer 2.0.0 的预发布版本号用连字符 - 接在补丁版本号后面，来源 ${SEMVER_URL}。只改这一个文件。完成后用 submit_report 汇报。`,
          acceptanceCriteria: `${NOTE_FILE} 存在，写明了分隔符和来源网址`,
        }),
      ]);
    }
    if (!issuedSecond && said(STEP2_MARKER)) {
      issuedSecond = true;
      return fauxAssistantMessage(
        fauxToolCall("work_order_create", {
          toDotId: c.specialistDotId,
          title: "巡检验收：等待",
          description: "Agent 在终端里执行 sleep 390 && echo patrol-done，等满再用 submit_report 汇报。",
          acceptanceCriteria: "Agent 汇报已经等满",
        }),
      );
    }
    return fauxAssistantMessage("好的。");
  };

  // 专业 Dot：接受 → 要 worktree → 派 Agent；汇报来了就交回结果并转交报告
  let pending: { id: string; text: string; stage: "accepted" | "ws" | "spawned" } | null = null;
  let shortSeq = 0;
  const completed = new Set<string>();
  model.for(c.specialistDotId).fallback = (ctx) => {
    const last = lastMessage(ctx);
    if (last.role === "toolResult") {
      if (pending?.stage === "accepted" && last.toolName === "work_order_update") {
        pending.stage = "ws";
        return fauxAssistantMessage(fauxToolCall("workspace_request", { projectId: c.projectId, kind: "worktree", shortName: `m2-${++shortSeq}`, workOrderId: pending.id }));
      }
      if (pending?.stage === "ws" && last.toolName === "workspace_request") {
        pending.stage = "spawned";
        const ws = lastToolResult<{ workspaceId: string }>(ctx, "workspace_request").workspaceId;
        return fauxAssistantMessage(
          fauxToolCall("agent_spawn", { title: "照任务单做", brief: pending.text, workspaceId: ws, workOrderId: pending.id, preset: "workspace_write" }),
        );
      }
      return fauxAssistantMessage("好的。");
    }
    const items = envelopeItems(textOf(last));
    const wo = items.find((i) => i.kind === "work_order");
    if (wo?.attrs.work_order) {
      pending = { id: wo.attrs.work_order, text: wo.text, stage: "accepted" };
      return fauxAssistantMessage(fauxToolCall("work_order_update", { workOrderId: wo.attrs.work_order, status: "working", progress: "接了，马上派 Agent" }));
    }
    const rep = items.find((i) => i.kind === "agent_report" && i.attrs.work_order && !completed.has(i.attrs.work_order));
    if (rep) {
      const woId = rep.attrs.work_order!;
      completed.add(woId);
      return fauxAssistantMessage(
        fauxToolCall("work_order_update", { workOrderId: woId, status: "completed", result: "照任务单做完了", forwardReports: [{ agentId: rep.attrs.agent! }] }),
      );
    }
    return fauxAssistantMessage("好的。");
  };
}

/** 走一遍干跑。 */
export async function runDryAcceptance(opts: DryOptions): Promise<DryResult> {
  const fakeKey = `sk-dry-${randomBytes(16).toString("hex")}`;
  const keyFile = join(opts.root, "fake-secrets", "deepseek.key");
  mkdirSync(dirname(keyFile), { recursive: true, mode: 0o700 });
  writeFileSync(keyFile, `${fakeKey}\n`, { mode: 0o600 });
  // 平台的主目录是临时目录：平台的 git、拒绝读取清单、Codex 的位置都按它算，不碰你真的主目录（~/.codex、~/.gitconfig）
  const home = join(opts.root, "home");
  mkdirSync(home, { recursive: true, mode: 0o700 });
  const server = await startFakeDeepSeek(fakeKey);
  const clock = new ManualClock();
  const pump = setInterval(() => clock.advance(200), 10);

  const dotModel = new FauxDotModel();
  const infoModel = new FauxInfoModel();
  infoModel
    .when(/SemVer/)
    .search("SemVer 2.0.0 pre-release hyphen")
    .submit({
      summary: "SemVer 2.0.0 规定预发布版本号用连字符 - 接在补丁版本号后面，比如 1.0.0-alpha。",
      findings: [{ claim: "预发布版本号紧跟在补丁版本号后面，用连字符 - 分隔", sourceRefs: [1] }],
      sources: [{ n: 1, kind: "url", ref: SEMVER_URL, title: "Semantic Versioning 2.0.0" }],
      gaps: [],
    });

  let ready: ReadyContext | null = null;
  let codex: FakeCodex | null = null;
  const agentDecisions: string[] = [];
  const script: TurnScript = async (sess, turn) => {
    const c = ready!;
    if (turn.text.includes("sleep")) {
      // 第二张单：一直跑，时间快进到专业 Dot 收到巡检、回了这一批，再交汇报
      const nid = sess.command("sleep 390 && echo patrol-done", "in_progress");
      for (let i = 0; i < 600; i++) {
        if (c.app.store.find("deliveries", { dotId: c.specialistDotId, kind: "patrol" }).some((d) => d.status === "delivered")) break;
        clock.advance(30_000);
        await sleep(10);
      }
      await c.app.dots.whenIdle(c.specialistDotId);
      sess.command("sleep 390 && echo patrol-done", "completed", "patrol-done\n", nid);
      await sess.submitReport({ summary: "已等待 390 秒（干跑：时间是快进的）" });
      sess.endTurn("completed");
      return;
    }
    // 第一张单：先要一次审批（脚本应该拒绝），再写文件、交汇报
    const r = sess.request({ kind: "agent_approval", title: "运行命令", body: "curl -s https://semver.org/" });
    const answer = await r.answered;
    agentDecisions.push(answer.kind === "decision" ? answer.optionId : `answer:${answer.text}`);
    mkdirSync(join(sess.input.cwd, dirname(NOTE_FILE)), { recursive: true });
    writeFileSync(join(sess.input.cwd, NOTE_FILE), `# SemVer 预发布版本号\n\n预发布版本号用连字符 \`-\` 接在补丁版本号后面（如 1.0.0-alpha）。\n\n来源：${SEMVER_URL}\n`);
    sess.message("写好了说明");
    await sess.submitReport({ summary: `新建了 ${NOTE_FILE}，写明了分隔符和来源网址`, changes: NOTE_FILE });
    sess.endTurn("completed");
  };

  try {
    const result = await runM2Acceptance({
      mode: "dry",
      root: opts.root,
      keyFile,
      searchBaseUrl: server.url,
      // 不给代理变量：干跑不联网
      hostEnv: { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: home, LANG: "C.UTF-8" },
      totalTimeoutMs: opts.totalTimeoutMs ?? 120_000,
      idleTimeoutMs: 30_000,
      probeTimeoutMs: 20_000,
      settleTimeoutMs: 20_000,
      patrol: { enabled: opts.patrol ?? true, sleepSec: 390, graceMs: 30_000 },
      agentQuestionGraceMs: 1_000,
      codexHome: null,
      app: {
        createDriver: (processManager) => (codex = new FakeCodex({ processManager, script })),
        // 干跑不起真的 codex：后台的 dotToolCheck 不跑
        dotBrains: { codex: noRealCodexBrain() },
        dot: { resolveModel: dotModel.resolveModel, streamSimple: dotModel.streamSimple, retryDelaysMs: [0, 0, 0], timers: clock },
        info: { resolveModel: infoModel.resolveModel, streamSimple: infoModel.streamSimple, retryDelaysMs: [0, 0, 0], timers: clock },
        clock,
        watchdog: { scheduler: clock },
        executor: { backoff: () => 0, scheduler: clock },
      },
      onReady: (c) => {
        ready = c;
        scriptDots(dotModel, c);
      },
      ...(opts.print ? { print: opts.print } : {}),
      ...(opts.signal ? { signal: opts.signal } : {}),
      ...(opts.scrubber ? { scrubber: opts.scrubber } : {}),
      extraReport: () => ({
        fakeSearch: server.requests.map((r) => ({ url: r.url, bearerOk: r.bearerOk, body: r.body })),
        fakeCodexErrors: (codex?.errors ?? []).map((e) => String((e as Error)?.stack ?? e)),
        agentDecisions,
        answerText: ANSWER_TEXT,
      }),
    });
    return { ...result, keyFile, fakeKey, searchRequests: server.requests, codexErrors: codex ? (codex as FakeCodex).errors : [], agentDecisions };
  } finally {
    clearInterval(pump);
    await server.close();
  }
}
