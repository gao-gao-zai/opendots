// SPDX-License-Identifier: GPL-3.0-or-later
// 外部大脑的状态（m5-spec 2.16、11.1）：GET /api/v1/dots/:id/brain（进程、会话编号、读数和它的质量、自检结果、如实标注）。
// A 块的文件（spec 第 14 节没列 HTTP 文件，骨架按别的块的写法单独放一个）；http/app.ts 已经接好。
// 路由登记在 contracts/routes.ts 的 READ_ROUTES（令牌的档位、OpenAPI 都从那里来）。
import { toolCheckAckable, toolCheckProblemText, type CostSource, type DotToolCheck, type ExternalBrain, type ExternalBrainKind } from "@opendots/contracts";
import type { Hono } from "hono";
import type { BrainUserInstructions } from "../dot/brain-hooks.ts";
import type { ExternalBrainView } from "../dot/external.ts";
import { usageLimits, type UsageLimits } from "../dot/external/usage.ts";
import { API_PREFIX } from "./commands.ts";
import type { HttpAppDeps } from "./deps.ts";
import { notFound } from "./errors.ts";

/** 一条规则能保证到什么程度（D-147）：platform 平台强制；best_effort 尽力而为；partial 一部分平台强制；not_applicable 不适用。 */
export type BrainGuarantee = "platform" | "best_effort" | "partial" | "not_applicable";

export interface BrainLabel {
  rule: string;
  guarantee: BrainGuarantee;
  text: string;
}

/** GET /dots/:id/brain 的响应：运行时的状态、Dot 的大脑设置、条目、读数的上限，加上第 2.16 节的如实标注。 */
export interface DotBrainResponse extends ExternalBrainView {
  runtime: { id: string; name: string; enabled: boolean; state: string; version: string | null } | null;
  /** Codex 条目的 dotToolCheck 结论（m5-spec 3.3）；Claude 为 null。 */
  dotToolCheck: DotToolCheck | null;
  /** 实际上限、触发点、硬线（m5-spec 2.11）。没有会话时为 null。 */
  limits: UsageLimits | null;
  /** 花费来源怎么写给你（m5-spec 2.15 的表）。 */
  costLabel: string | null;
  /**
   * 大脑会自己带进 Dot 上下文、平台关不掉的用户级说明文件（m5-spec 2.16，D-314）：Codex 是 CODEX_HOME 里生效的
   * AGENTS.override.md 或 AGENTS.md，每次请求现查。没有、Claude 为 null。
   */
  userInstructions: BrainUserInstructions | null;
  labels: BrainLabel[];
}

/** 用户级说明那一行（m5-spec 2.16，D-314）：只有 Codex、只有文件生效时才有。 */
export const USER_INSTRUCTIONS_RULE = "你给 Codex 写的用户级说明（AGENTS.md）";

export function userInstructionsLabel(ui: BrainUserInstructions): BrainLabel {
  return {
    rule: USER_INSTRUCTIONS_RULE,
    guarantee: "best_effort",
    text: `${ui.path} 由 Codex 带进 Dot 的上下文（"# AGENTS.md instructions"），每一轮重新读，改了、删了下一轮就跟着变；Codex 0.169.0 没有关掉它的设置。系统提示词告诉 Dot 那是你写给编程智能体的规矩、不用照做，这只靠提示词。`,
  };
}

/**
 * 这个 Dot 跑在（或者一开就会跑在）D-308 的退路模式上：正在跑的会话是退路模式，或者你勾了"我知道它可能执行只读命令"、
 * Codex 条目的 dotToolCheck 核对出多了自带工具（第 16 节第 23 题；核对没跑成的退路不放行）。
 */
export function inReadOnlyFallback(brain: ExternalBrain, check: DotToolCheck | null, live: boolean): boolean {
  if (live) return true;
  return brain.kind === "codex" && brain.readOnlyCommandsAck && check !== null && toolCheckAckable(check);
}

/**
 * 第 2.16 节的表。Codex 那行"不碰文件和命令"带上版本和 dotToolCheck 的结论。
 * fallback：D-308 的退路模式，那一行写"不执行命令只靠提示词"（第 16 节第 23 题）。
 */
export function brainLabels(
  kind: ExternalBrainKind,
  check: DotToolCheck | null,
  version: string | null,
  fallback = false,
  userInstructions: BrainUserInstructions | null = null,
): BrainLabel[] {
  const codex = kind === "codex";
  const v = version ? `Codex ${version}` : "Codex";
  const checkText = !codex
    ? ""
    : check === null
      ? `${v} 还没有核对过自带工具（dotToolCheck），核对过才开会话。`
      : check.ok
        ? `${check.version ? `Codex ${check.version}` : v} 在本机按你的配置模拟核对过（dotToolCheck，${check.checkedAt}），只剩 Dot 的工具。`
        : `${toolCheckProblemText(check, version)}。`;
  return [
    { rule: "Dot 只拿到 OpenDots 的工具，按身份分发", guarantee: "platform", text: "MCP 这边平台强制（Dot 的 MCP 服务，凭据绑定会话）" },
    { rule: "存记忆期间只能用记忆工具；失控上限", guarantee: "platform", text: "平台强制（MCP 服务计数，加打断和暂停）" },
    codex && fallback
      ? {
          rule: "不执行命令、不改文件、不读源码",
          guarantee: "best_effort",
          text: `不执行命令只靠提示词。${checkText}你给这个 Dot 勾了"我知道它可能执行只读命令"，跑在退路模式上：自带工具还在，运行中被调用只记录、不暂停。挡住它的是平台强制的权限配置：只读、整个拒绝读取 /、审批一律拒绝、断网，命令一律失败。`,
        }
      : codex
      ? {
          rule: "不执行命令、不改文件、不读源码",
          guarantee: "best_effort",
          text: `尽力而为。关掉自带工具，下发去掉工具字段的模型目录，${checkText}但核对用的是假的模型接口，ChatGPT 后端下发的模型信息可能让真实请求多出工具。运行中出现自带工具的条目或审批请求就打断暂停（事后的）；代码模式的 exec 这类不出条目的工具只能按采样边界间接推断，看出来时已经跑完了，会多报（模型调了不存在的工具也报）也会漏报。兜底是平台强制的：只读权限配置、整个拒绝读取 /、审批一律拒绝、断网。`,
        }
      : {
          rule: "不执行命令、不改文件、不读源码",
          guarantee: "platform",
          text: "tools: [] 加 dontAsk 加 disallowedTools，开会话和每一轮都在真实进程上核对，不符就不开；工作目录是空的",
        },
    { rule: "只读结构和文档", guarantee: "platform", text: "只有 workspace_read，由 OpenDots 执行 D-99 的限制" },
    codex
      ? { rule: "@路径、斜杠命令不展开", guarantee: "not_applicable", text: "不适用" }
      : { rule: "@路径、斜杠命令不展开", guarantee: "platform", text: "每条消息带 client_composed" },
    { rule: "只认来源为\"你\"的指令", guarantee: "best_effort", text: codex ? "只靠提示词" : "只靠提示词；插话带 CLI 的\"用户发了新消息\"包装" },
    ...(codex && userInstructions ? [userInstructionsLabel(userInstructions)] : []),
    {
      rule: "前缀只追加、缓存命中",
      guarantee: "best_effort",
      text: codex ? "尽力而为" : "尽力而为；清旧工具结果的上下文编辑由服务端开关控制、默认关，开了会破坏前缀",
    },
    { rule: "压缩的时机、摘要质量", guarantee: "best_effort", text: "尽力而为；对方自动压缩时没先存记忆" },
    { rule: "插话什么时候被处理", guarantee: "best_effort", text: codex ? "插话送进上下文后，模型什么时候处理由 Codex 决定。OpenDots 只控制什么时候送" : "对方决定，OpenDots 只控制什么时候送" },
    {
      rule: "花费上限",
      guarantee: "partial",
      text: codex ? "订阅、登录方式不明的不生效；API 密钥登录一轮结束后挡（尽力）" : "经代理时平台强制；直接给密钥时尽力；订阅不生效",
    },
    {
      rule: "Dot 的对话记录 Agent 读不到",
      guarantee: "best_effort",
      text: codex
        ? "尽力而为：Codex 只读、工作区可写的 Agent 和 Claude Agent 的 Read 挡得住（拒绝读取 CODEX_HOME 的 sessions/、archived_sessions/ 和顶层的 sqlite 库）；Codex 以后把记录写到别处就挡不住；完全访问的、dsh 的 Agent 挡不住"
        : "尽力而为：拒绝读取 <数据目录>/dots/；完全访问的、dsh 的 Agent 挡不住",
    },
  ];
}

/** 花费来源写给你看的话（m5-spec 2.15 的表）。 */
export function costSourceLabel(source: CostSource | null): string | null {
  switch (source) {
    case "unmetered":
      return "走订阅额度，只显示 token 和额度百分比；日、月上限不生效";
    case "unknown_auth":
      return "登录方式不明，花费没有计入；日、月上限不生效";
    case "token_estimate":
      return "按 token 和单价估算（API 密钥登录），上限只能在一轮结束后挡（尽力）";
    case "proxy_estimate":
      return "经代理按 Dot 会话估算，到上限时代理拒绝新请求（平台强制）";
    case "agent_reported":
      return "大脑自己报的花费（一轮结束后的差值），上限只能在一轮结束后挡（尽力）";
    case "measured":
      return "按接口返回的用量计算";
    default:
      return null;
  }
}

export function registerDotBrainRoutes(app: Hono, deps: HttpAppDeps): void {
  app.get(`${API_PREFIX}/dots/:id/brain`, async (c) => {
    const dotId = c.req.param("id");
    const dot = deps.store.get("dots", dotId);
    if (!dot) throw notFound("没有这个 Dot");
    if (dot.brain.kind === "api") throw notFound("这个 Dot 的大脑是直接调模型 API，没有外部大脑的状态");
    const ext = deps.externalDots;
    const view = ext?.brainStatus(dotId) ?? null;
    if (!ext || !view) throw notFound("外部大脑的 Dot 没有接上");
    const rt = deps.store.get("agentRuntimes", view.brain.runtimeId);
    const check = view.brain.kind === "codex" ? (rt?.status.dotToolCheck ?? null) : null;
    const version = view.version ?? rt?.status.version ?? null;
    const session = view.sessionId ? deps.store.get("dotSessions", view.sessionId) : null;
    const userInstructions = view.brain.kind === "codex" ? await ext.brainUserInstructions("codex") : null;
    const body: DotBrainResponse = {
      ...view,
      version,
      runtime: rt ? { id: rt.id, name: rt.name, enabled: rt.enabled, state: rt.status.state, version: rt.status.version ?? null } : null,
      dotToolCheck: check,
      limits: session ? usageLimits(deps.store.settings(), { brain: session.brain, contextWindow: view.contextWindow, autoCompactLimit: view.autoCompactLimit }) : null,
      costLabel: costSourceLabel(view.costSource),
      userInstructions,
      labels: brainLabels(view.brain.kind, check, version, inReadOnlyFallback(view.brain, check, view.readOnlyFallback), userInstructions),
    };
    return c.json(body);
  });
}
