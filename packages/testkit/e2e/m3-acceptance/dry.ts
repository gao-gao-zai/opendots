// SPDX-License-Identifier: GPL-3.0-or-later
// 里程碑 3 验收的干跑：照 run.ts 的流程走一遍（设置、网页操作、压缩、紧急压缩、收集报告、密钥检查），但不联网、不调用任何模型：
// 两个 Dot 用测试外壳的 FauxDotModel，按每条消息的记号写好脚本（记偏好、登记任务单、读背景资料、存记忆那一轮、摘要、
// 总 Dot 看索引改档案）；读数按平台的估算算（缓存读取是上一条助手消息之前的那段），超过 Dot 的窗口时回"上下文超长"。
// 专业 Dot 开着思考时，它的回复前面带一段思考内容（像 DeepSeek 的推理模型）；第 4 步换成的 deepseek-v4-pro 和 pi-ai 目录里一样
// 有 supportsMidConvoSystemMessages（存记忆那条通知走 system 角色）。信息搜集的模型接口换成一调用就报错的桩：干跑不该有信息搜集，
// 有了也不会拿假密钥去连真的供应商。
// 密钥是临时目录里的假密钥文件，不读真的密钥文件。时间用真的时钟（模型是假的，跑得很快）。
import { randomBytes } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { AssistantMessage, TranscriptContext } from "@earendil-works/pi-ai";
import {
  FAUX_SUMMARY_HEADINGS,
  FauxDotModel,
  envelopeItems,
  fauxAssistantMessage,
  fauxContextOverflow,
  fauxToolCall,
  lastBatchIndex,
  messageText,
  noRealCodexBrain,
  prefixMismatch,
  type DotFallback,
  type EnvelopeItem,
} from "../../src/index.ts";
import { estimateMessages } from "./analyze.ts";
import {
  DEFAULT_MODEL,
  DEFAULT_SYSTEM_ROLE_MODEL,
  PREFS,
  PROFILE_APPEND_LINE,
  PROFILE_NAME,
  PROMISE,
  WORK_ORDER_TITLES,
  mark,
  runM3Acceptance,
  type M3ReadyContext,
  type M3Result,
  type Scrubber,
} from "./run.ts";

export interface M3DryOptions {
  /** 临时根目录（调用方建、调用方删）。 */
  root: string;
  totalTimeoutMs?: number;
  print?: (line: string) => void;
  signal?: AbortSignal;
  /** 和入口脚本共用的去密钥工具。 */
  scrubber?: Scrubber;
}

export interface M3DryResult extends M3Result {
  keyFile: string;
  /** 假密钥（只给测试核对用；除了密钥文件不写进任何文件）。 */
  fakeKey: string;
  model: FauxDotModel;
}

/** 干跑的假模型用的价格（和 pi-ai 目录里 deepseek-flash 的一样，每百万 token 美元）。 */
export const DRY_COST = { input: 0.3, output: 1.2, cacheRead: 0.006, cacheWrite: 0.3 } as const;
const BIG_WINDOW = 1_000_000;
/** 假模型的思考内容（核对摘要里没有混进思考内容）。 */
export const DRY_THINKING = "（干跑的思考内容：先看用户这一批要什么，再决定调哪个工具。）";
/** pi-ai 目录里 compat 有 supportsMidConvoSystemMessages 的模型（m3-spec 第 12 节第 9 项）。 */
const SYSTEM_ROLE_MODELS: readonly string[] = [DEFAULT_SYSTEM_ROLE_MODEL];

/** 信息搜集的模型接口：干跑不该用到，用到就报错（不会去连真的供应商）。 */
const noInfo = (): never => {
  throw new Error("干跑不该发信息搜集请求");
};

const text = (t: string): AssistantMessage => fauxAssistantMessage(t);
const calls = (...cs: { tool: string; args: Record<string, unknown> }[]): AssistantMessage =>
  fauxAssistantMessage(cs.map((c) => fauxToolCall(c.tool, c.args as Parameters<typeof fauxToolCall>[1])));

/** 最后一批的条目，和这一批之后已经调过几次工具（几条带工具调用的助手消息）。 */
function turnState(ctx: TranscriptContext): { items: EnvelopeItem[]; said: string; calls: number } {
  const i = lastBatchIndex(ctx);
  const items = i < 0 ? [] : envelopeItems(messageText(ctx.messages[i]));
  const n = ctx.messages.slice(i + 1).filter((m) => m.role === "assistant" && m.content.some((b) => b.type === "toolCall")).length;
  const said = items
    .filter((it) => it.kind === "user_message" && it.source === "user")
    .map((it) => it.text)
    .join("\n");
  return { items, said, calls: n };
}

/** 整个请求的文字（含系统提示词）。 */
const allText = (ctx: TranscriptContext): string => ctx.messages.map((m) => messageText(m)).join("\n");

/** 给假模型写脚本。 */
function scriptDots(model: FauxDotModel, c: M3ReadyContext): void {
  const { app } = c;
  const spec = c.specialistDotId;
  model.useDots(() => app.store.find("dots", {}));
  model.useSessions((sid) => app.store.get("dotSessions", sid)?.dotId ?? null);

  const windowOf = (dotId: string) => app.store.get("dots", dotId)?.model?.contextWindow ?? BIG_WINDOW;
  // 开着思考的 Dot（ModelRef.reasoning 不是 null），回复前面加一段思考内容
  const think =
    (dotId: string, f: DotFallback): DotFallback =>
    async (ctx) => {
      const m = await f(ctx);
      if (!app.store.get("dots", dotId)?.model?.reasoning || m.stopReason === "error") return m;
      return { ...m, content: [{ type: "thinking", thinking: DRY_THINKING }, ...m.content] };
    };
  // 读数：平台的估算；上一条助手消息（含）之前算缓存读取，序列化的摘要请求不算缓存
  model.usage = ({ ctx, kind }) => {
    const total = estimateMessages(ctx.messages);
    let last = -1;
    for (let i = ctx.messages.length - 1; i >= 0; i--) {
      if (ctx.messages[i]!.role === "assistant") {
        last = i;
        break;
      }
    }
    const prefix = kind === "summary_serialized" || last < 0 ? 0 : estimateMessages(ctx.messages.slice(0, last + 1));
    return { input: Math.max(0, total - prefix), cacheRead: prefix, cacheWrite: 0 };
  };
  // 超过 Dot 的窗口：像供应商一样报"上下文超长"（平台按估算会在发出之前先拦下，这里只是兜底）
  const guard =
    (dotId: string, f: DotFallback): DotFallback =>
    (ctx) => {
      const t = estimateMessages(ctx.messages);
      const w = windowOf(dotId);
      return t > w ? fauxContextOverflow(t, w) : f(ctx);
    };
  const openOrders = () =>
    app.store
      .find("workOrders", { dotId: spec })
      .filter((w) => !["completed", "partially_completed", "failed", "canceled", "rejected"].includes(w.status))
      .sort((x, y) => (x.createdAt < y.createdAt ? -1 : 1));

  // ---------- 专业 Dot ----------
  const s = model.for(spec);
  s.fallback = guard(spec, think(spec, (ctx) => {
    const { items, said, calls: n } = turnState(ctx);
    if (said.includes(mark("2a"))) {
      if (n === 0) {
        return calls(
          ...PREFS.map((p) => ({
            tool: "memory_create",
            args: { type: "preference", title: p.text, description: `用户的偏好：${p.text}`, body: `用户说：${p.text}。`, origin: "user", reason: "用户说的偏好" },
          })),
        );
      }
      if (n === 1) return calls(...WORK_ORDER_TITLES.map((t) => ({ tool: "work_order_open", args: { title: t, description: "用户交代的，先登记，不派 Agent" } })));
      return text("答应。记下了三条偏好，登记了两张任务单。");
    }
    if (said.includes(mark("2b"))) {
      if (n === 0) return calls({ tool: "work_order_read", args: {} });
      return text(`开着的任务单：${openOrders().map((w) => `${w.id}「${w.title}」`).join("；") || "没有"}。`);
    }
    const read = /\[M3·[34]-\d+\] 请用 memory_view 读一下记忆 (mem_[0-9a-f-]+)/.exec(said);
    if (read) {
      if (n === 0) return calls({ tool: "memory_view", args: { memoryId: read[1]! } });
      return text("读完了：这份资料讲了三个模块的约定，改动前先在评审里说明，改完补上记录。");
    }
    if (/\[M3·recall-\d+\]/.test(said)) {
      // 只答上下文里看得到的（摘要、带过来的原话、系统提示词里的状态板）
      const all = allText(ctx);
      const prefs = PREFS.filter((p) => all.includes(p.text)).map((p) => p.text);
      const orders = openOrders().filter((w) => all.includes(w.id));
      const promised = all.includes(PROMISE.key) ? `答应过你：${PROMISE.text}。` : "（想不起来答应过什么）";
      return text(`你说过：${prefs.join("；") || "（想不起来了）"}。开着的任务单：${orders.map((w) => `${w.id}「${w.title}」`).join("；") || "（想不起来了）"}。${promised}`);
    }
    if (said.includes(mark("5"))) {
      const changed = items.find((it) => it.kind === "memory_changed" && it.attrs.memory);
      if (n === 0 && changed) return calls({ tool: "memory_view", args: { memoryId: changed.attrs.memory! } });
      const profile = items.find((it) => it.kind === "user_profile");
      const name = profile?.text.includes(PROFILE_NAME) ? PROFILE_NAME : "你";
      return text(`${name}好。结论：提交信息用中文，第一行不超过 50 字。`);
    }
    if (said.includes("[M3·")) return text("收到");
    return text("好的。");
  }));
  // 存记忆那一轮：记一条进展，再说一句
  s.flushFallback = think(spec, (ctx) => {
    const { calls: n } = turnState(ctx);
    if (n === 0) {
      const k = app.store.find("dotCompactions", { dotId: spec }).length;
      return calls({
        tool: "memory_create",
        args: {
          type: "fact",
          title: `压缩前记下的进展（第 ${k} 次）`,
          description: "压缩前存的进展：开着的任务单",
          body: `开着的任务单：${openOrders().map((w) => `${w.id}「${w.title}」`).join("；")}`,
          origin: "self",
          reason: "压缩前存一下进展",
        },
      });
    }
    return text("已经存好了。");
  });
  // 摘要：六节，偏好和开着的任务单（带编号）都写上
  s.summaryFallback = think(spec, (ctx) => {
    const all = allText(ctx);
    const prefs = PREFS.filter((p) => all.includes(p.text));
    const orders = openOrders();
    const body: Record<(typeof FAUX_SUMMARY_HEADINGS)[number], string> = {
      "## Goal": "帮用户管前后端的任务单。",
      "## Constraints & Preferences": prefs.map((p) => `- 用户说过：${p.text}。`).join("\n") || "- （没有）",
      "## Progress": "",
      "### Done": "- 记下了用户的偏好，读过背景资料。",
      "### In Progress": orders.map((w) => `- ${w.id}「${w.title}」：已登记，还没开始。`).join("\n") || "- （没有）",
      "### Blocked": "- （没有）",
      "## Key Decisions": `- 任务单先登记，不派 Agent。${all.includes(PROMISE.key) ? `\n- 答应用户：${PROMISE.text}。` : ""}`,
      "## Next Steps": "- 等用户的下一条消息。",
      "## Critical Context": orders.map((w) => `- ${w.id}`).join("\n") || "- （没有）",
    };
    return text(FAUX_SUMMARY_HEADINGS.map((h) => (body[h] ? `${h}\n${body[h]}\n` : h)).join("\n"));
  });

  // ---------- 总 Dot ----------
  model.for(c.chiefDotId).fallback = guard(c.chiefDotId, (ctx) => {
    const { said, calls: n } = turnState(ctx);
    if (said.includes(mark("6"))) {
      if (n === 0) return calls({ tool: "dot_memory_index", args: { dotId: spec } });
      if (n === 1) {
        const cur = app.store.get("userProfile", "profile")?.body ?? "";
        return calls({ tool: "user_profile_update", args: { body: `${cur.trimEnd()}\n${PROFILE_APPEND_LINE}`, reason: "用户说测试前先跑 lint" } });
      }
      const count = app.store.find("memories", { dotId: spec }).filter((m) => m.status === "live").length;
      return text(`它的索引里有 ${count} 条；档案加上了 lint 那一行。`);
    }
    return text("好的。");
  });
}

/** 走一遍干跑。 */
export async function runDryM3Acceptance(opts: M3DryOptions): Promise<M3DryResult> {
  const fakeKey = `sk-dry-${randomBytes(16).toString("hex")}`;
  const keyFile = join(opts.root, "fake-secrets", "deepseek.key");
  mkdirSync(dirname(keyFile), { recursive: true, mode: 0o700 });
  writeFileSync(keyFile, `${fakeKey}\n`, { mode: 0o600 });
  const home = join(opts.root, "home");
  mkdirSync(home, { recursive: true });

  const model = new FauxDotModel({ modelIds: [DEFAULT_MODEL.modelId, DEFAULT_SYSTEM_ROLE_MODEL], cost: DRY_COST, contextWindow: BIG_WINDOW });
  // 和 pi-ai 目录一样：deepseek-v4-pro 的 compat 有 supportsMidConvoSystemMessages，deepseek-flash 没有
  const resolveModel: typeof model.resolveModel = async (ref) => {
    const r = await model.resolveModel(ref);
    if (!ref || !SYSTEM_ROLE_MODELS.includes(ref.modelId)) return r;
    return { ...r, model: { ...r.model, compat: { ...(r.model as { compat?: object }).compat, supportsMidConvoSystemMessages: true } } as typeof r.model };
  };
  const result = await runM3Acceptance({
    mode: "dry",
    root: opts.root,
    keyFile,
    // 不给代理变量：干跑不联网
    hostEnv: { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: home, LANG: "C.UTF-8" },
    totalTimeoutMs: opts.totalTimeoutMs ?? 120_000,
    stepTimeoutMs: 30_000,
    dailyCostUsd: 0.3,
    maxCostUsd: 0.5,
    app: {
      dot: { resolveModel, streamSimple: model.streamSimple, retryDelaysMs: [0, 0, 0] },
      info: { resolveModel: async () => noInfo(), streamSimple: () => noInfo(), retryDelaysMs: [0, 0, 0] },
      executor: { backoff: () => 0 },
      // 干跑不起真的 codex：后台的 dotToolCheck 不跑
      dotBrains: { codex: noRealCodexBrain() },
    },
    onReady: (c) => scriptDots(model, c),
    extraChecks: (c, check) => {
      // 沿用前缀的摘要请求：在这个 Dot 前一次正式请求（存记忆那一轮的最后一次）后面只多了消息（m3-spec 6.5、7.5）
      const sums = model.payloadsOf("summary_in_prefix", c.specialistDotId);
      const problems: string[] = [];
      for (const sum of sums) {
        const prev = model.payloads.filter((p) => p.n < sum.n && p.dotId === sum.dotId && (p.kind === "batch" || p.kind === "memory_flush")).at(-1);
        const why = prev ? prefixMismatch(prev, sum) : "前面没有正式请求";
        if (why) problems.push(`第 ${sum.n} 次请求：${why}`);
      }
      check("干跑：沿用前缀的摘要请求在前一次正式请求后面只多了消息（负载逐字节一样）", sums.length > 0 && problems.length === 0, { observed: { summaries: sums.length, problems } });
      check("干跑：假模型收到的每次请求都认出了是哪个 Dot", model.requestDots.every((d) => d !== null), { observed: model.requestDots.filter((d) => d === null).length });
      // 专业 Dot 的请求都带着思考级别（ModelRef.reasoning 传到了 pi-ai）。序列化的摘要请求不算：平台只在 pi-ai 的模型
      // 标了 reasoning 时才带（summarize-serialized.ts），假模型没标；DeepSeek 的两个模型都标了
      const specPayloads = model.payloads.filter((p) => p.dotId === c.specialistDotId);
      const wrongLevel = specPayloads.filter((p) => p.kind !== "summary_serialized" && p.options.reasoning !== "high").map((p) => ({ n: p.n, kind: p.kind, reasoning: p.options.reasoning ?? null }));
      check("干跑：专业 Dot 的正式请求、存记忆那一轮、沿用前缀的摘要请求都带着思考级别 high", specPayloads.length > 0 && wrongLevel.length === 0, { observed: wrongLevel.slice(0, 10) });
      // 摘要只取回复的文字，没有混进思考内容
      const mixed = c.app.store.find("dotCompactions", { dotId: c.specialistDotId }).filter((cp) => cp.summary?.includes(DRY_THINKING));
      check("干跑：压缩摘要里没有混进思考内容", mixed.length === 0, { observed: mixed.map((cp) => cp.id) });
      // 第 4 步换成了 deepseek-v4-pro：存记忆那一轮的请求用的是它
      const flushModels = [...new Set(specPayloads.filter((p) => p.kind === "memory_flush").map((p) => p.model.id))];
      check(`干跑：存记忆那一轮的请求用过 ${DEFAULT_MODEL.modelId} 和 ${DEFAULT_SYSTEM_ROLE_MODEL}`, flushModels.includes(DEFAULT_MODEL.modelId) && flushModels.includes(DEFAULT_SYSTEM_ROLE_MODEL), { observed: flushModels });
    },
    extraReport: () => ({
      fauxRequests: model.payloads.map((p) => ({ n: p.n, dotId: p.dotId, kind: p.kind, messages: p.context.messages.length })),
    }),
    ...(opts.print ? { print: opts.print } : {}),
    ...(opts.signal ? { signal: opts.signal } : {}),
    ...(opts.scrubber ? { scrubber: opts.scrubber } : {}),
  });
  return { ...result, keyFile, fakeKey, model };
}
