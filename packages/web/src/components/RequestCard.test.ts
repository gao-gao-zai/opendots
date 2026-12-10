// SPDX-License-Identifier: GPL-3.0-or-later
// 请求卡上的按钮文字（批准 / 拒绝）、哪几个决定放按钮，以及抽屉状态行里的一句话。
// 里程碑 4（m4-spec 11.2、3.5、5.7）：派活批准的条目和理由、Claude 审批的四个选项和"本会话都允许"的规则、
// 一次问几个问题的提问（每个问题一组，一起回答，发 answers 和"q0: …"的 text）。
import { builtinSuggestionHref } from "./BuiltinSuggestionCard.tsx";
import { describe, expect, it } from "vitest";
import { createElement } from "react";
import type { ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { DEFAULT_SETTINGS } from "@opendots/contracts";
import type { Request } from "@opendots/contracts";
import { qk } from "../api/keys.ts";
import { ServicesContext } from "../api/services.ts";
import type { Services } from "../api/services.ts";
import {
  RequestCard,
  answersByGroup,
  approvalCommand,
  askQuestionsOf,
  claudeApprovalOf,
  decisionLabel,
  groupAnswer,
  groupedResponse,
  reasonOnlyNetwork,
  requestSummary,
  splitDecisions,
} from "./RequestCard.tsx";
import type { ResponseOption } from "../lib/requests.ts";
import { agent, request } from "../test/fixtures.ts";

const opt = (id: string, label: string, tone: ResponseOption["tone"]): ResponseOption => ({ id, label, tone });

describe("decisionLabel", () => {
  it("允许、授予之类统一写成批准，不批准、不允许写成拒绝", () => {
    expect(decisionLabel(opt("accept", "允许", "approve"))).toBe("批准");
    expect(decisionLabel(opt("grant", "授予（仅这一轮）", "approve"))).toBe("批准（仅这一轮）");
    expect(decisionLabel(opt("reject", "不批准", "reject"))).toBe("拒绝");
    expect(decisionLabel(opt("decline", "不允许", "reject"))).toBe("拒绝");
  });
  it("带范围的照原样", () => {
    expect(decisionLabel(opt("acceptForSession", "本会话内都批准", "approve"))).toBe("本会话内都批准");
    expect(decisionLabel(opt("cancel", "拒绝并中止这一轮", "reject"))).toBe("拒绝并中止这一轮");
    expect(decisionLabel(opt("other", "以后再说", "neutral"))).toBe("以后再说");
  });
});

describe("splitDecisions", () => {
  it("第一个批准类和第一个拒绝类放按钮，其余进菜单", () => {
    const options = [
      opt("accept", "批准", "approve"),
      opt("acceptForSession", "本会话内都批准", "approve"),
      opt("decline", "拒绝", "reject"),
      opt("cancel", "拒绝并中止这一轮", "reject"),
    ];
    const { buttons, more } = splitDecisions(options);
    expect(buttons.map((o) => o.id)).toEqual(["accept", "decline"]);
    expect(more.map((o) => o.id)).toEqual(["acceptForSession", "cancel"]);
  });
  it("认不出的选项全放按钮", () => {
    const options = [opt("a", "甲", "neutral"), opt("b", "乙", "neutral")];
    expect(splitDecisions(options)).toEqual({ buttons: options, more: [] });
  });
});

describe("requestSummary", () => {
  it("运行命令的审批写成等你批准一条命令", () => {
    expect(requestSummary(request({ title: "运行命令", body: "命令：pnpm db:migrate\n原因：加一列" }))).toBe("等你批准一条命令");
  });
  it("提问、派活", () => {
    expect(requestSummary(request({ kind: "agent_question", title: "问一下" }))).toBe("在问你一个问题");
    expect(requestSummary(request({ kind: "spawn_approval", title: "派活" }))).toBe("等你批准派出");
  });
});

// ---------- 里程碑 4 ----------

const AT = "2026-11-18T10:00:00.000Z";
const empty = { items: [], nextCursor: null };

function setup() {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity, gcTime: Infinity } } });
  qc.setQueryData(qk.settings(), DEFAULT_SETTINGS);
  qc.setQueryData(qk.dots(), empty);
  qc.setQueryData(qk.projects(), empty);
  qc.setQueryData(qk.workspaces({}), empty);
  qc.setQueryData(qk.workOrders({}), empty);
  qc.setQueryData(qk.requests({ status: "pending" }), empty);
  qc.setQueryData(qk.agent("ag_1"), agent({ id: "ag_1", title: "跑测试" }));
  const never = () => new Promise<never>(() => {});
  const services = {
    api: { url: (p: string) => p, get: never, getText: never, post: never, command: never },
    live: { isLive: () => true },
    queryClient: qc,
  } as unknown as Services;
  return (el: ReactElement) =>
    renderToStaticMarkup(createElement(ServicesContext.Provider, { value: services }, createElement(QueryClientProvider, { client: qc }, el)));
}

describe("自动审核期间的人工处理", () => {
  const autoReview: NonNullable<Request["autoReview"]> = {
    status: "reviewing", model: { provider: "openai", modelId: "review-model", baseUrl: null, apiKeySecret: null, contextWindow: null, reasoning: null },
    policyHash: "policy", requestHash: "request", requestedAt: AT, startedAt: AT, completedAt: null,
    workOrderId: null, reason: "", usage: null,
  };

  it("审核中的请求及旧版转人工历史仍可由用户直接处理", () => {
    const render = setup();
    for (const status of ["reviewing", "manual"] as const) {
      const r = request({ autoReview: { ...autoReview, status } });
      const html = render(createElement(RequestCard, { request: r }));
      expect(html).toContain("自动审核");
      expect(html).toContain(">批准</button>");
      expect(html).toContain(">拒绝</button>");
    }
  });

  it("审核已回复的请求保留审核记录并收起决定按钮", () => {
    const render = setup();
    const r = request({ status: "resolved", answeredBy: "auto_review", autoReview: { ...autoReview, status: "allowed", completedAt: AT } });
    const html = render(createElement(RequestCard, { request: r }));
    expect(html).toContain("自动审核已批准，回复已送达");
    expect(html).toContain("审核详情");
    expect(html).not.toContain(">批准</button>");
    expect(html).not.toContain(">拒绝</button>");
  });

  it("工具被自动拒绝后收起决定按钮，按实际状态区分回复中和已送达", () => {
    const render = setup();
    for (const status of ["answered", "resolved"] as const) {
      const r = request({ status, answeredBy: "auto_review", response: { optionId: "decline", text: null }, autoReview: { ...autoReview, status: "denied", reason: "审核超时，拒绝本次", completedAt: AT } });
      const html = render(createElement(RequestCard, { request: r }));
      expect(html).toContain(status === "answered" ? "自动审核已拒绝，正在回复" : "自动审核已拒绝，回复已送达");
      expect(html).toContain("审核超时，拒绝本次");
      expect(html).not.toContain(">批准</button>");
      expect(html).not.toContain(">拒绝</button>");
      expect(html).not.toContain("等你批准");
      expect(html).not.toContain("转人工");
    }
  });

  it("派活被自动拒绝后只显示本次派活决定，不显示待批准或工具回复送达", () => {
    const render = setup();
    const reason = "目标机器未获准运行本次任务，已拒绝派活";
    const r = request({ kind: "spawn_approval", status: "resolved", responseCapability: "platform", answeredBy: "auto_review", response: { decision: "reject", note: reason }, autoReview: { ...autoReview, status: "denied", reason, completedAt: AT } });
    const html = render(createElement(RequestCard, { request: r }));
    expect(html).toContain("自动审核已拒绝本次派活");
    expect(html).toContain(reason);
    expect(html).not.toContain(">批准并派出</button>");
    expect(html).not.toContain(">拒绝</button>");
    expect(html).not.toContain("回复已送达");
    expect(html).not.toContain("等你批准");
  });

  it("没有安全拒绝选项时显示已拒绝且无法回复，关闭决定按钮", () => {
    const render = setup();
    const r = request({ status: "expired", responseCapability: "not_resumable", notResumableReason: "协议没有安全拒绝选项", autoReview: { ...autoReview, status: "denied", completedAt: AT } });
    const html = render(createElement(RequestCard, { request: r }));
    expect(html).toContain("自动审核已拒绝，无法安全回复");
    expect(html).toContain("未发送工具答复");
    expect(html).not.toContain(">批准</button>");
    expect(html).not.toContain(">拒绝</button>");
    expect(html).not.toContain("回复已送达");
    expect(html).not.toContain("等你批准");
    expect(html).not.toContain("转人工");
  });

  it("用户已先处理的请求保留用户结果，不把失效审核写成自动拒绝或自动批准", () => {
    const render = setup();
    const r = request({ status: "resolved", answeredBy: "user", response: { optionId: "accept", text: null }, autoReview: { ...autoReview, status: "stale", reason: "用户已处理，未覆盖决定", completedAt: AT } });
    const html = render(createElement(RequestCard, { request: r }));
    expect(html).toContain("自动审核已失效");
    expect(html).toContain("用户已处理，未覆盖决定");
    expect(html).not.toContain("自动审核已拒绝");
    expect(html).not.toContain("自动审核已批准");
    expect(html).not.toContain(">批准</button>");
  });
});

/** claude-runner 写的审批（permissions.ts 的 approvalRequest）。 */
function claudeApproval(over: Partial<Request> = {}): Request {
  return request({
    nativeMethod: "can_use_tool",
    nativeParams: { toolName: "Bash", input: { command: "npm test" }, suggestions: [], decisionReason: null, blockedPath: null },
    title: "Bash：npm test",
    body: [
      "跑一遍单元测试",
      "命令：npm test",
      "原因：工作区可写档位下跑命令要你批准",
      '选"本会话都允许"：以后这个会话里 `Bash(npm test:*)` 都不再问',
      "工具：Bash",
      '参数：\n{\n  "command": "npm test"\n}',
    ].join("\n"),
    options: [
      { id: "allow", label: "允许" },
      { id: "allow_session", label: "本会话都允许" },
      { id: "deny", label: "拒绝" },
      { id: "deny_stop", label: "拒绝并停止" },
    ],
    createdAt: AT,
    ...over,
  });
}

const QUESTIONS = [
  { question: "用哪个数据库？", header: "数据库", multiSelect: false, options: [{ label: "SQLite" }, { label: "Postgres", description: "要另起服务" }] },
  { question: "要哪些检查？", header: "检查", multiSelect: true, options: [{ label: "lint" }, { label: "test" }, { label: "build" }] },
  { question: "分支叫什么？" },
];

function claudeQuestion(over: Partial<Request> = {}): Request {
  return request({
    kind: "agent_question",
    nativeMethod: "can_use_tool",
    nativeParams: { toolName: "AskUserQuestion", input: { questions: QUESTIONS } },
    title: "数据库",
    body: "q0. 【数据库】用哪个数据库？\n- SQLite\n- Postgres：要另起服务\n\nq1. 【检查】要哪些检查？（可多选）\n\nq2. 分支叫什么？",
    options: [],
    createdAt: AT,
    ...over,
  });
}

describe("Claude 的审批", () => {
  it("按 claude-runner 的正文拆开：命令、理由、本会话都允许的规则；工具、参数不要", () => {
    const c = claudeApprovalOf(claudeApproval());
    expect(c).toEqual({
      toolName: "Bash",
      target: { label: "命令", value: "npm test" },
      reason: "跑一遍单元测试",
      why: "工作区可写档位下跑命令要你批准",
      blockedPath: null,
      sessionRules: ["Bash(npm test:*)"],
    });
    expect(approvalCommand(claudeApproval())).toEqual({ command: "npm test", cwd: null, reason: "跑一遍单元测试", rest: "" });
    expect(claudeApprovalOf(request())).toBeNull();
  });

  it("多行的命令接着读；改文件的写路径", () => {
    const multi = claudeApprovalOf(claudeApproval({ body: "命令：cat <<EOF\na\nEOF\n涉及路径：/etc/x\n工具：Bash\n参数：\n{}" }));
    expect(multi?.target).toEqual({ label: "命令", value: "cat <<EOF\na\nEOF" });
    expect(multi?.blockedPath).toBe("/etc/x");
    const edit = claudeApproval({ nativeParams: { toolName: "Edit", input: {} }, title: "Edit：src/a.ts", body: "路径：src/a.ts\n工具：Edit\n参数：\n{}" });
    expect(claudeApprovalOf(edit)?.target).toEqual({ label: "路径", value: "src/a.ts" });
    expect(requestSummary(edit)).toBe("等你批准修改文件");
    expect(requestSummary(claudeApproval())).toBe("等你批准一条命令");
  });

  it("卡片上四个选项都是按钮，本会话都允许的规则在它的悬停提示里，原因在标题行的悬停提示里，不画工具和参数", () => {
    const html = setup()(createElement(RequestCard, { request: claudeApproval() }));
    for (const text of ["批准", "本会话都允许", "拒绝", "拒绝并停止"]) expect(html).toContain(`>${text}</button>`);
    expect(html).toContain("想运行一条命令");
    expect(html).toContain('title="以后这个会话里 Bash(npm test:*) 都不再问"');
    expect(html).toMatch(/title="[^"]*原因：工作区可写档位下跑命令要你批准/);
    const body = html.replace(/title="[^"]*"/g, "");
    expect(body).toContain("跑一遍单元测试");
    expect(body).not.toContain("档位下跑命令要你批准");
    expect(body).not.toContain("本会话都允许&quot;");
    expect(html).not.toContain("工具：Bash");
    expect(html).not.toContain("&quot;command&quot;");
  });
});

describe("一次问几个问题", () => {
  it("问题按核心的数法读：Claude 的最多 4 个，Codex 的看 questions", () => {
    expect(askQuestionsOf(claudeQuestion()).map((q) => q.question)).toEqual(["用哪个数据库？", "要哪些检查？", "分支叫什么？"]);
    expect(askQuestionsOf(claudeQuestion())[0]!.options[1]).toEqual({ label: "Postgres", description: "要另起服务" });
    const five = Array.from({ length: 5 }, (_, i) => ({ question: `第 ${i} 个` }));
    expect(askQuestionsOf(claudeQuestion({ nativeParams: { toolName: "AskUserQuestion", input: { questions: five } } }))).toHaveLength(4);
    const codex = request({ kind: "agent_question", nativeMethod: "item/tool/requestUserInput", nativeParams: { questions: [{ id: "a", question: "甲？" }, { id: "b", question: "乙？" }] } });
    expect(askQuestionsOf(codex).map((q) => q.question)).toEqual(["甲？", "乙？"]);
    expect(askQuestionsOf(request())).toEqual([]);
    // 只写了名字的选项（假 runner 的写法）也认
    const named = claudeQuestion({ nativeParams: { toolName: "AskUserQuestion", input: { questions: [{ question: "放哪？", options: ["a", "b"] }, { question: "叫什么？" }] } } });
    expect(askQuestionsOf(named)[0]!.options).toEqual([
      { label: "a", description: null },
      { label: "b", description: null },
    ]);
  });

  it("几个问题的、只有一个可多选的按组回答；一个单选的照旧用快捷回答", () => {
    const qs = askQuestionsOf(claudeQuestion());
    expect(answersByGroup(qs)).toBe(true);
    expect(answersByGroup([qs[1]!])).toBe(true);
    expect(answersByGroup([qs[0]!])).toBe(false);
    expect(answersByGroup([])).toBe(false);
  });

  it("单选自己写的优先；多选用逗号连接", () => {
    expect(groupAnswer({ multiSelect: false }, ["SQLite"], "")).toBe("SQLite");
    expect(groupAnswer({ multiSelect: false }, ["SQLite"], " 都行 ")).toBe("都行");
    expect(groupAnswer({ multiSelect: true }, ["lint", "test"], "")).toBe("lint, test");
    expect(groupAnswer({ multiSelect: true }, ["lint"], "e2e")).toBe("lint, e2e");
    expect(groupAnswer({ multiSelect: true }, [], "")).toBe("");
  });

  it("发 answers（q0～q3）和一行一个的 text；有没回答的不发；只有一个问题的只发 text", () => {
    expect(groupedResponse(["SQLite", "lint, test", "feat/db"])).toEqual({
      optionId: null,
      text: "q0: SQLite\nq1: lint, test\nq2: feat/db",
      answers: { q0: "SQLite", q1: "lint, test", q2: "feat/db" },
    });
    expect(groupedResponse(["SQLite", " "])).toBeNull();
    expect(groupedResponse(["lint, test"])).toEqual({ optionId: null, text: "lint, test" });
    expect(groupedResponse(["a", "b", "c", "d", "e"])).toEqual({ optionId: null, text: "q0: a\nq1: b\nq2: c\nq3: d\nq4: e" });
  });

  it("卡片上每个问题一组，没有整段的回复框，发送回答要等每个问题都回答", () => {
    const html = setup()(createElement(RequestCard, { request: claudeQuestion() }));
    expect(html.match(/<fieldset/g)).toHaveLength(3);
    expect(html).toContain("用哪个数据库？");
    expect(html).toContain('aria-pressed="false"');
    expect(html).toContain("可多选");
    expect(html).toContain('title="要另起服务"');
    expect(html).not.toContain("q0. 【数据库】");
    expect(html).not.toContain("<textarea");
    expect(html).toMatch(/<button type="submit" class="btn btn-primary" disabled="">发送回答<\/button>/);
    expect(html).toContain("每个问题都要回答");
  });

  it("处理过的照旧显示原话", () => {
    const html = setup()(createElement(RequestCard, { request: claudeQuestion({ status: "answered" }) }));
    expect(html).toContain("q0. 【数据库】");
    expect(html).not.toContain("<fieldset");
  });
});

describe("派活批准（m4-spec 3.5）", () => {
  const spawn = (data: Record<string, unknown>) =>
    request({
      kind: "spawn_approval",
      agentId: null,
      title: "批准派出 Agent：读代码",
      body: "看看登录逻辑",
      options: [],
      data: { preset: "read_only", network: false, workspaceId: "ws_1", title: "读代码", ...data },
    });

  it("写出条目、请求的档位和要你批准的理由，联网看实际的", () => {
    const html = setup()(
      createElement(RequestCard, {
        request: spawn({
          runtimeId: "rt:acp:deepseek-harness",
          runtimeName: "deepseek-harness",
          runtimeKind: "acp",
          levelRequested: "ask",
          effectiveNetwork: true,
          enforcementText: "写的范围有系统沙箱，能联网，挡不住读文件",
          reason: "deepseek-harness 关不住网，也挡不住读文件",
        }),
      }),
    );
    expect(html).toContain("<dt>智能体</dt><dd>deepseek-harness</dd>");
    expect(html).toContain("想派出一个联网的 ");
    expect(html).toContain(">联网</span>");
    expect(html).toContain("请求的是每步审批");
    expect(html).toContain("要你批准：deepseek-harness 关不住网，也挡不住读文件");
    expect(html).toContain("约束强度：写的范围有系统沙箱，能联网，挡不住读文件");
  });

  it("每步审批有自己的意思（PRESETS 里有 ask）", () => {
    const html = setup()(createElement(RequestCard, { request: spawn({ preset: "ask", runtimeName: "claude", effectiveNetwork: true, reason: "claude 命令联网挡不住" }) }));
    expect(html).toContain("每步审批：和只读一样");
  });

  it("理由只是联网开关打开的不另写，联网的后果写一次；批准的按钮写批准派出", () => {
    expect(reasonOnlyNetwork("codex 联网开关打开")).toBe(true);
    expect(reasonOnlyNetwork("claude 联网开关打开，也拒绝读取只拦得住一部分")).toBe(false);
    const html = setup()(
      createElement(RequestCard, {
        request: {
          ...spawn({ network: true, effectiveNetwork: true, runtimeName: "codex", reason: "codex 联网开关打开" }),
          options: [
            { id: "approve", label: "批准" },
            { id: "reject", label: "拒绝" },
          ],
        },
      }),
    );
    expect(html).not.toContain("要你批准：");
    expect(html.match(/联网：Agent 运行的命令可以访问网络/g)).toHaveLength(1);
    expect(html).toContain(">批准派出</button>");
  });

  it("老的请求没有条目和理由，照旧", () => {
    const html = setup()(createElement(RequestCard, { request: spawn({ network: true }) }));
    expect(html).not.toContain("<dt>智能体</dt>");
    expect(html).toContain("想派出一个联网的 ");
    expect(html).toContain("联网：Agent 运行的命令可以访问网络");
  });
});


describe("轻量助手建议卡", () => {
  it("只渲染白名单动作；处理或过期后没有可点击按钮，渲染不会执行动作", () => {
    const render = setup();
    const r = request({ kind: "builtin_suggestion", responseCapability: "platform", title: "检测", body: "请检查", data: { action: { type: "reprobe", runtimeId: "rt:codex" } } });
    const html = render(createElement(RequestCard, { request: r }));
    expect(html).toContain(">重新检测</button>");
    expect(html).not.toContain("本会话都允许");
    expect(requestSummary(r)).toBe("等你决定轻量助手的建议");
    for (const status of ["resolved", "expired", "cancelled"] as const) {
      const done = render(createElement(RequestCard, { request: { ...r, status } }));
      expect(done).not.toContain("<button");
    }
    const note = render(createElement(RequestCard, { request: { ...r, data: { action: { type: "none" } } } }));
    expect(note).not.toContain(">重新检测</button>");
  });
  it("只构造内部路由，模型不能注入URL；设置预填留待用户保存", () => {
    const r = request({ kind: "builtin_suggestion", data: { action: { type: "open_settings", runtimeId: "rt:builtin", prefill: { name: "轻助手" } } } });
    expect(builtinSuggestionHref(r)).toBe("#/settings/runtimes/rt%3Abuiltin?suggestion=req_1");
    expect(builtinSuggestionHref({ ...r, data: { action: { type: "open_settings", runtimeId: "rt:builtin", url: "javascript:alert(1)" } } })).toBeNull();
  });
});
